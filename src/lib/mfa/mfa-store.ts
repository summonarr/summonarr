import "server-only";

// Prisma-backed half of two-factor auth: reading a user's factors, verifying a
// second factor with replay-safe compare-and-swap writes, and the enrollment
// write sets. The pure rules live in totp.ts / recovery-codes.ts / webauthn.ts.
//
// The FACTOR ROWS are the only source of truth for "this account has 2FA"
// (getMfaState): there is no denormalized User flag that could drift to false
// and silently skip the second factor.
//
// Every "use once" property is a conditional UPDATE whose row count decides,
// never a read-then-write:
//   - TOTP:      UPDATE … SET lastUsedStep = s WHERE lastUsedStep IS NULL OR < s
//   - recovery:  UPDATE … SET usedAt = now   WHERE usedAt IS NULL
//   - passkey:   UPDATE … SET signCount = n  WHERE signCount = <value verified>
// so two concurrent requests presenting the same code/assertion can't both win.

import { createHash, createHmac, hkdfSync } from "node:crypto";
import { Prisma } from "@/generated/prisma";
import { prisma, type PrismaTxClient } from "@/lib/prisma";
import { verifyTotp, generateTotpSecret } from "./totp";
import { generateRecoveryCodes, hashRecoveryCode, normalizeRecoveryCode, recoveryHashesEqual } from "./recovery-codes";
import {
  assertionCredentialId,
  verifyAuthenticationResponse,
  WebAuthnError,
  type WebAuthnConfig,
} from "./webauthn";

// The extended client's interactive-tx type (prisma.ts), under its old name.
export type MfaTxClient = PrismaTxClient;

export const MAX_PASSKEYS_PER_USER = 10;
export const PASSKEY_NAME_MAX = 64;

export interface PasskeySummary {
  id: string;
  credentialId: string;
  transports: string[];
  name: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  backedUp: boolean;
}

export interface MfaState {
  totpEnabled: boolean;
  // A secret was issued by /totp/setup and not yet confirmed.
  totpPending: boolean;
  passkeys: PasskeySummary[];
  recoveryRemaining: number;
  // At least one second factor is active — the password alone is not enough.
  enabled: boolean;
}

const PASSKEY_SUMMARY_SELECT = {
  id: true,
  credentialId: true,
  transports: true,
  name: true,
  createdAt: true,
  lastUsedAt: true,
  backedUp: true,
} as const;

// On the pool, so the three reads run on three connections at once.
export async function getMfaState(userId: string): Promise<MfaState> {
  const [totp, passkeys, recoveryRemaining] = await Promise.all([
    prisma.userTotp.findUnique({ where: { userId }, select: { enabledAt: true } }),
    prisma.webAuthnCredential.findMany({ where: { userId }, select: PASSKEY_SUMMARY_SELECT, orderBy: { createdAt: "asc" } }),
    prisma.mfaRecoveryCode.count({ where: { userId, usedAt: null } }),
  ]);
  return mfaStateFrom(totp, passkeys, recoveryRemaining);
}

// The same read inside a transaction. A transaction is ONE connection, so the
// reads go one at a time (guardrail 23c).
export async function getMfaStateInTx(tx: MfaTxClient, userId: string): Promise<MfaState> {
  const totp = await tx.userTotp.findUnique({ where: { userId }, select: { enabledAt: true } });
  const passkeys = await tx.webAuthnCredential.findMany({
    where: { userId },
    select: PASSKEY_SUMMARY_SELECT,
    orderBy: { createdAt: "asc" },
  });
  const recoveryRemaining = await tx.mfaRecoveryCode.count({ where: { userId, usedAt: null } });
  return mfaStateFrom(totp, passkeys, recoveryRemaining);
}

function mfaStateFrom(
  totpRow: { enabledAt: Date | null } | null,
  passkeys: PasskeySummary[],
  recoveryRemaining: number,
): MfaState {
  const totpEnabled = !!totpRow?.enabledAt;
  return {
    totpEnabled,
    totpPending: !!totpRow && !totpRow.enabledAt,
    passkeys,
    recoveryRemaining,
    enabled: totpEnabled || passkeys.length > 0,
  };
}

// Stable, non-identifying WebAuthn user handle (§5.4.3 says it must not carry
// PII): a hash of the user id, never the email.
export function webAuthnUserHandle(userId: string): string {
  return createHash("sha256").update(`summonarr-webauthn-user:v1:${userId}`).digest("base64url");
}

// Fingerprint of the password hash a sign-in challenge was issued against.
// Keyed, so the value carried in the (client-readable) challenge token reveals
// nothing about the hash itself. A changed password ⇒ a different value ⇒ the
// pending challenge is dead.
//
// The key is an HKDF subkey of NEXTAUTH_SECRET derived here (it is an HMAC
// fingerprint, not a signer, so it is not a signing-keys.ts purpose), never
// the raw secret: that one signs session JWTs, and every use of a key outside
// its purpose is a cross-protocol risk. Changing the derivation changes every
// pwv value, so challenge tokens in flight at a deploy (5-minute TTL) die.
function pwvKey(): Uint8Array {
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) throw new Error("[mfa] NEXTAUTH_SECRET must be set");
  return new Uint8Array(hkdfSync("sha256", secret, "summonarr-pwv", "summonarr:pwv:v1", 32));
}

export function passwordVersion(passwordHash: string): string {
  return createHmac("sha256", pwvKey()).update(`summonarr-pwv:v1:${passwordHash}`).digest("base64url").slice(0, 32);
}

// ─── second-factor verification (sign-in) ────────────────────────────────────

// "replay": the code is right but for a step already spent — exactly the
// stored lastUsedStep, or a step a concurrent request with the same code just
// claimed. Producing one needs the right code, so a caller may refuse it
// without counting it as a guess; any other code is "invalid".
export type TotpCheck = "ok" | "replay" | "invalid";

export async function checkTotpForUser(userId: string, code: string, nowMs = Date.now()): Promise<TotpCheck> {
  const row = await prisma.userTotp.findUnique({ where: { userId } });
  if (!row?.enabledAt || !row.secret) return "invalid";
  const verdict = verifyTotp(row.secret, code, { nowMs, lastUsedStep: row.lastUsedStep });
  if (!verdict.ok) {
    // Only the very step last accepted is a replay. An OLDER step still inside
    // the drift window was never used here, so it reads as a wrong code.
    if (verdict.reason === "replay") {
      const matched = verifyTotp(row.secret, code, { nowMs });
      if (matched.ok && matched.step === row.lastUsedStep) return "replay";
    }
    return "invalid";
  }
  // Replay protection: the step must still be newer than the stored one AT
  // WRITE TIME. A concurrent request with the same code loses this CAS.
  const res = await prisma.userTotp.updateMany({
    where: {
      userId,
      enabledAt: { not: null },
      OR: [{ lastUsedStep: null }, { lastUsedStep: { lt: verdict.step } }],
    },
    data: { lastUsedStep: verdict.step },
  });
  return res.count === 1 ? "ok" : "replay";
}

export async function verifyTotpForUser(userId: string, code: string, nowMs = Date.now()): Promise<boolean> {
  return (await checkTotpForUser(userId, code, nowMs)) === "ok";
}

export async function consumeRecoveryCode(userId: string, input: string): Promise<boolean> {
  const normalized = normalizeRecoveryCode(input);
  if (!normalized) return false;
  const hash = hashRecoveryCode(normalized);
  const rows = await prisma.mfaRecoveryCode.findMany({
    where: { userId, usedAt: null },
    select: { id: true, codeHash: true },
  });
  // Compare against every unused code — no early exit, constant-time compares.
  let matchId: string | null = null;
  for (const row of rows) {
    if (recoveryHashesEqual(row.codeHash, hash) && matchId === null) matchId = row.id;
  }
  if (!matchId) return false;
  const res = await prisma.mfaRecoveryCode.updateMany({
    where: { id: matchId, userId, usedAt: null },
    data: { usedAt: new Date() },
  });
  return res.count === 1;
}

export type PasskeyVerdict = { ok: true } | { ok: false; code: string };

// `response` is the browser's assertion JSON as received; webauthn.ts checks
// its shape.
export async function verifyPasskeyForUser(
  userId: string,
  response: unknown,
  expectedChallenge: string,
  config: WebAuthnConfig,
): Promise<PasskeyVerdict> {
  let credentialId: string;
  try {
    credentialId = assertionCredentialId(response);
  } catch (err) {
    return { ok: false, code: err instanceof WebAuthnError ? err.code : "shape" };
  }
  // Scoped to THIS user: another account's credential id simply isn't found.
  const row = await prisma.webAuthnCredential.findFirst({ where: { credentialId, userId } });
  if (!row) return { ok: false, code: "credential" };
  let verified;
  try {
    verified = verifyAuthenticationResponse({
      response,
      expectedChallenge,
      config,
      credential: { credentialId: row.credentialId, publicKey: row.publicKey, signCount: Number(row.signCount) },
      expectedUserHandle: webAuthnUserHandle(userId),
    });
  } catch (err) {
    return { ok: false, code: err instanceof WebAuthnError ? err.code : "verify" };
  }
  const res = await prisma.webAuthnCredential.updateMany({
    where: { id: row.id, userId, signCount: row.signCount },
    data: { signCount: BigInt(verified.newSignCount), lastUsedAt: new Date(), backedUp: verified.backedUp },
  });
  // Lost the race to a concurrent assertion with the same counter.
  if (res.count !== 1) return { ok: false, code: "counter" };
  return { ok: true };
}

// verifySecondFactor's reason for a right TOTP code whose step was already
// spent: refused, but not a guess (lockout.ts counts no strike for it).
export const TOTP_REPLAY_REASON = "totp-replay";

export type SecondFactorInput =
  | { method: "totp"; code: string }
  | { method: "recovery"; code: string }
  // Unchecked browser JSON (an AuthenticationResponseJSON once webauthn.ts has
  // checked it): only its outer type is known here.
  | { method: "webauthn"; credential: unknown };

export async function verifySecondFactor(
  userId: string,
  input: SecondFactorInput,
  ctx: { webauthnChallenge?: string; webauthnConfig: WebAuthnConfig | null },
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (input.method === "totp") {
    const check = await checkTotpForUser(userId, input.code);
    if (check === "ok") return { ok: true };
    return { ok: false, reason: check === "replay" ? TOTP_REPLAY_REASON : "totp" };
  }
  if (input.method === "recovery") {
    return (await consumeRecoveryCode(userId, input.code)) ? { ok: true } : { ok: false, reason: "recovery" };
  }
  if (!ctx.webauthnChallenge || !ctx.webauthnConfig) return { ok: false, reason: "webauthn-unavailable" };
  const verdict = await verifyPasskeyForUser(userId, input.credential, ctx.webauthnChallenge, ctx.webauthnConfig);
  return verdict.ok ? { ok: true } : { ok: false, reason: `webauthn:${verdict.code}` };
}

// ─── enrollment ─────────────────────────────────────────────────────────────

// Issues (or re-issues) a PENDING TOTP secret. Refuses when TOTP is already
// enabled — replacing an active secret must go through removal first, which is
// its own step-up'd, audited change. Runs inside the caller's transaction,
// which holds lockUserMfaInTx (totp/setup).
export async function beginTotpEnrollmentInTx(tx: MfaTxClient, userId: string): Promise<{ secret: string } | "already-enabled"> {
  const existing = await tx.userTotp.findUnique({ where: { userId }, select: { enabledAt: true } });
  if (existing?.enabledAt) return "already-enabled";
  const secret = generateTotpSecret();
  if (existing) {
    // Conditional on still-pending, so a concurrent confirm can't be clobbered.
    const res = await tx.userTotp.updateMany({
      where: { userId, enabledAt: null },
      data: { secret, lastUsedStep: null },
    });
    if (res.count !== 1) return "already-enabled";
  } else {
    await tx.userTotp.create({ data: { userId, secret } });
  }
  return { secret };
}

export type ConfirmTotpResult = "ok" | "invalid" | "no-pending" | "already-enabled";

// Turns a pending secret into an active factor once the user proves their app
// generates codes for it. The step used to confirm becomes lastUsedStep, so the
// same code can't then be replayed at sign-in.
export async function confirmTotpEnrollmentInTx(
  tx: MfaTxClient,
  userId: string,
  code: string,
  nowMs = Date.now(),
): Promise<ConfirmTotpResult> {
  const row = await tx.userTotp.findUnique({ where: { userId } });
  if (!row) return "no-pending";
  if (row.enabledAt) return "already-enabled";
  const verdict = verifyTotp(row.secret, code, { nowMs, lastUsedStep: null });
  if (!verdict.ok) return "invalid";
  // updatedAt pins the exact pending secret we verified against — a setup that
  // re-issued the secret in between makes this a no-op.
  const res = await tx.userTotp.updateMany({
    where: { userId, enabledAt: null, updatedAt: row.updatedAt },
    data: { enabledAt: new Date(nowMs), lastUsedStep: verdict.step },
  });
  if (res.count === 1) return "ok";
  // Lost the race: say which way, so a correct code isn't reported wrong when a
  // concurrent confirm already enabled the factor or the pending secret is gone.
  const now = await tx.userTotp.findUnique({ where: { userId }, select: { enabledAt: true } });
  if (!now) return "no-pending";
  return now.enabledAt ? "already-enabled" : "invalid";
}

// Serializes a user's enrollment writes. Under READ COMMITTED two concurrent
// first-factor enrollments (TOTP enable + passkey registration) both counted
// zero codes, both deleted, both inserted — and the user was shown a set the
// other transaction had already deleted. A per-user transaction-scoped advisory
// lock (released at COMMIT/ROLLBACK) makes count→delete→insert atomic.
//
// The first-factor enrollment transactions (passkeys POST, totp/setup,
// totp/enable) take it FIRST and re-read the factor state (getMfaState with the
// tx) inside it. Their pre-transaction read is a request old: two password-only
// registrations racing each other both saw "no factor yet", so the second
// landed a factor with nothing but the password once the first had committed.
// Re-entrant within one transaction, so ensureRecoveryCodesInTx taking it again
// is harmless.
// Namespace 4610 is MFA's own (others in this repo: 42/43 accounts, 1001 arr,
// 2000–2021 sync/cron); the key is a 31-bit hash of the user id so the call hits
// the (int, int) overload. A collision only serializes two unrelated users.
export const MFA_USER_LOCK_NAMESPACE = 4610;

export function mfaUserLockKey(userId: string): number {
  return createHash("sha256").update(`summonarr-mfa-lock:${userId}`).digest().readUInt32BE(0) & 0x7fffffff;
}

export async function lockUserMfaInTx(tx: MfaTxClient, userId: string): Promise<void> {
  // Bound parameters, cast so the call hits the (int, int) overload.
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(${MFA_USER_LOCK_NAMESPACE}::int, ${mfaUserLockKey(userId)}::int)`);
}

// After a password-only step-up (`proved` false), re-read the factor rows under
// the same lock enrollment uses. A first factor enabled between the unlocked
// step-up and this write revokes other sessions; the in-flight handler must
// not complete on the password alone. Returns the gained state, or null when
// the write may proceed. A proved step-up already presented a factor.
export async function passwordOnlyFactorGainedInTx(
  tx: MfaTxClient,
  userId: string,
  proved: boolean,
): Promise<MfaState | null> {
  if (proved) return null;
  await lockUserMfaInTx(tx, userId);
  const now = await getMfaStateInTx(tx, userId);
  return now.enabled ? now : null;
}

// Replaces every recovery code with a fresh set; returns the plaintext (shown
// once). Runs inside the caller's transaction.
export async function replaceRecoveryCodesInTx(tx: MfaTxClient, userId: string): Promise<string[]> {
  await lockUserMfaInTx(tx, userId);
  const codes = generateRecoveryCodes();
  await tx.mfaRecoveryCode.deleteMany({ where: { userId } });
  await tx.mfaRecoveryCode.createMany({
    data: codes.map((c) => ({ userId, codeHash: hashRecoveryCode(normalizeRecoveryCode(c)!) })),
  });
  return codes;
}

// When the FIRST factor is enabled the user gets recovery codes; afterwards an
// existing unused set is left alone (regenerating is an explicit action).
export async function ensureRecoveryCodesInTx(tx: MfaTxClient, userId: string): Promise<string[] | null> {
  // Lock BEFORE the count — the count is the racy read.
  await lockUserMfaInTx(tx, userId);
  const remaining = await tx.mfaRecoveryCode.count({ where: { userId, usedAt: null } });
  if (remaining > 0) return null;
  return replaceRecoveryCodesInTx(tx, userId);
}

// After a factor is removed: if nothing is left, the recovery codes go too —
// they would otherwise be live credentials for a 2FA that no longer exists.
// Returns true when the account is left with NO active factor — the caller then
// signs out the other sessions, exactly as turning 2FA off outright does.
export async function dropRecoveryCodesIfNoFactorInTx(tx: MfaTxClient, userId: string): Promise<boolean> {
  // One at a time: a transaction is one connection (guardrail 23c).
  const totp = await tx.userTotp.findUnique({ where: { userId }, select: { enabledAt: true } });
  const passkeys = await tx.webAuthnCredential.count({ where: { userId } });
  if (!totp?.enabledAt && passkeys === 0) {
    await tx.mfaRecoveryCode.deleteMany({ where: { userId } });
    return true;
  }
  return false;
}

// Clears the persistent second-factor lockout (lockout.ts). Used by the admin
// reset — a lost phone is exactly when an owner locks themselves out — and by
// turning 2FA off.
export async function clearMfaLockoutInTx(tx: MfaTxClient, userId: string): Promise<void> {
  await tx.user.updateMany({
    where: { id: userId },
    data: { mfaFailedAttempts: 0, mfaLockoutCount: 0, mfaLockedUntil: null },
  });
}

// Removes every second factor and recovery code — disable-all, admin reset and
// account purge share this one write set.
export async function deleteAllMfaInTx(tx: MfaTxClient, userId: string): Promise<void> {
  await tx.userTotp.deleteMany({ where: { userId } });
  await tx.webAuthnCredential.deleteMany({ where: { userId } });
  await tx.mfaRecoveryCode.deleteMany({ where: { userId } });
}

// Display name for a passkey: trimmed, control characters stripped, capped.
export function sanitizePasskeyName(input: unknown, fallback = "Passkey"): string {
  if (typeof input !== "string") return fallback;
  const cleaned = input.replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, PASSKEY_NAME_MAX);
  return cleaned.length > 0 ? cleaned : fallback;
}
