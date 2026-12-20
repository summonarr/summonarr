import "server-only";
import { tooManyRequests } from "@/lib/http";

// Password step-up shared by every two-factor ENROLLMENT change under
// /api/profile/mfa — the same shape as the existing step-ups on password change
// (PATCH /api/profile/password) and self-delete (DELETE /api/profile): a
// per-user throttle, then the account's current password in the body.
//
// A hijacked or borrowed session therefore can't add its own authenticator to
// the account, strip the owner's, or read out fresh recovery codes.
//
// Two-factor is offered ONLY to local-credentials accounts: Plex / Jellyfin /
// OIDC users authenticate at their provider, which owns MFA there, and a local
// password-less account has nothing for a second factor to sit behind.

import { NextResponse, type NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";
import { MAX_PASSWORD_LENGTH } from "@/lib/password-hash";
import { verifyStepUpPassword } from "@/lib/step-up-auth";
import type { SummonarrSession } from "@/lib/api-auth";
import { translatorForRequest } from "@/lib/i18n/server-locale";
import type { Translator } from "@/lib/i18n/translate";
import { getMfaState, type MfaState, type SecondFactorInput } from "./mfa-store";
import { verifySecondFactorGuarded, type GuardContext } from "./lockout";

// What a second-factor step-up confirms (everything but a sign-in).
type StepUpContext = Exclude<GuardContext["context"], "sign-in">;
import { commitToken, releaseToken, reserveToken, verifyMfaStepUpToken } from "./mfa-token";
import { webAuthnConfigFromEnv } from "./webauthn";

// English text of apiAuth.mfa.unavailable.
export const MFA_UNAVAILABLE_MESSAGE =
  "Two-factor authentication is available only for accounts that sign in with a password.";

export interface StepUpUser {
  id: string;
  name: string | null;
  email: string;
}

// The one eligibility rule (both entry points below use it, and so does the
// passkey offer in a second-factor refusal, so they can't drift): a
// local-credentials session on an account that has a password.
function isEligibleSession(session: SummonarrSession, passwordHash: string | null): passwordHash is string {
  return session.user.provider === "credentials" && !!passwordHash;
}

async function loadEligibleUser(
  session: SummonarrSession,
  t: Translator,
): Promise<(StepUpUser & { passwordHash: string }) | NextResponse> {
  const user = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: { id: true, name: true, email: true, passwordHash: true },
  });
  if (!user) return NextResponse.json({ error: t("apiAuth.common.unauthorized") }, { status: 401 });
  if (!isEligibleSession(session, user.passwordHash)) {
    return NextResponse.json({ error: t("apiAuth.mfa.unavailable") }, { status: 403 });
  }
  return { id: user.id, name: user.name, email: user.email, passwordHash: user.passwordHash };
}

// The non-password half: is this session's account eligible at all?
export async function mfaEligibleUser(session: SummonarrSession, t: Translator): Promise<StepUpUser | NextResponse> {
  const user = await loadEligibleUser(session, t);
  if (user instanceof NextResponse) return user;
  return { id: user.id, name: user.name, email: user.email };
}

export async function mfaReauthStepUp(
  session: SummonarrSession,
  password: unknown,
  t: Translator,
  req: NextRequest,
): Promise<StepUpUser | NextResponse> {
  if (!checkRateLimit(`mfa-stepup:${session.user.id}`, 10, 15 * 60 * 1000)) {
    return tooManyRequests(15 * 60, t("apiAuth.common.tooManyAttemptsWait15"));
  }
  const user = await loadEligibleUser(session, t);
  if (user instanceof NextResponse) return user;
  if (typeof password !== "string" || password.length === 0) {
    return NextResponse.json({ error: t("apiAuth.mfa.currentPasswordRequired") }, { status: 400 });
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    return NextResponse.json({ error: t("apiAuth.common.invalidPassword") }, { status: 400 });
  }
  const verdict = await verifyStepUpPassword({
    userId: user.id,
    userName: user.name ?? user.email,
    passwordHash: user.passwordHash,
    password,
    context: "mfa-change",
    req,
  });
  if (verdict === "rate-limited") return tooManyRequests(15 * 60, t("apiAuth.common.tooManyAttemptsWait15"));
  if (verdict === "invalid") {
    return NextResponse.json({ error: t("apiAuth.common.invalidPassword") }, { status: 400 });
  }
  return { id: user.id, name: user.name, email: user.email };
}

// ─── second-factor step-up ──────────────────────────────────────────────────
//
// The password alone is NOT enough to change the enrollment of an account that
// already has 2FA. A session obtained by relaying the password and one TOTP
// code through a phishing proxy would otherwise turn a one-time relay into
// durable access: regenerate recovery codes, add its own passkey, or switch 2FA
// off. So once a factor is active, every enrollment change also needs a FRESH
// second factor — a current TOTP code, an unused recovery code (consumed), or a
// passkey assertion over a single-use challenge from POST /api/profile/mfa/challenge.
// The very first factor stays password-only: there is nothing to prove yet.
//
// The verifiers are the sign-in ones (replay-safe CAS writes), wrapped in the
// same persistent lockout (lockout.ts), so a guess here spends the same budget
// as a guess at sign-in.
//
// Body field: `secondFactor`
//   { method: "totp" | "recovery", code }
//   { method: "webauthn", credential: <assertion JSON>, challengeToken }

// English text of apiAuth.mfa.secondFactorRequired.
export const SECOND_FACTOR_REQUIRED_MESSAGE =
  "Confirm this change with a code from your authenticator app, a recovery code or a passkey.";

export interface SecondFactorProof {
  // True when a factor was verified; false when the account had none to prove.
  proved: boolean;
  state: MfaState;
}

function parseStepUpFactor(raw: unknown): { input: SecondFactorInput; challengeToken?: unknown } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const body = raw as Record<string, unknown>;
  if (body.method === "totp" || body.method === "recovery") {
    if (typeof body.code !== "string" || body.code.length === 0 || body.code.length > 64) return null;
    return { input: { method: body.method, code: body.code } };
  }
  if (body.method === "webauthn") {
    if (!body.credential || typeof body.credential !== "object" || Array.isArray(body.credential)) return null;
    return {
      input: { method: "webauthn", credential: body.credential },
      challengeToken: body.challengeToken,
    };
  }
  return null;
}

// `passkeyChallenge`: whether POST /api/profile/mfa/challenge would serve this
// session. A passkey proof needs that route's single-use challenge, so offering
// "webauthn" to a session it refuses (one not signed in with the password —
// Plex, Jellyfin, OIDC — on an account that has one) sends the client to a 403.
function stepUpMethods(state: MfaState, passkeyChallenge: boolean): string[] {
  const methods: string[] = [];
  if (state.totpEnabled) methods.push("totp");
  if (passkeyChallenge && state.passkeys.length > 0 && webAuthnConfigFromEnv()) methods.push("webauthn");
  if (state.recoveryRemaining > 0) methods.push("recovery");
  return methods;
}

// Whether the challenge route serves this session: its eligibility rule (the
// account's password is read fresh, as the route does) and its sessionId check.
async function passkeyChallengeServes(session: SummonarrSession, userId: string): Promise<boolean> {
  if (session.user.provider !== "credentials" || !session.sessionId) return false;
  const row = await prisma.user.findUnique({ where: { id: userId }, select: { passwordHash: true } });
  return isEligibleSession(session, row?.passwordHash ?? null);
}

// The "a fresh second factor is required" answer. Also sent by an enrollment
// route whose in-transaction re-read finds the account gained a factor after
// its step-up judged it factor-less (totp/setup) — those routes passed the
// password step-up, so the challenge route serves them (`passkeyChallenge`
// defaults on). `requiredMessage` replaces the `error` text only — the rest of
// the shape is the same wire contract on every route.
export function secondFactorRequiredResponse(
  t: Translator,
  state: MfaState,
  requiredMessage?: string,
  passkeyChallenge = true,
): NextResponse {
  return NextResponse.json(
    {
      error: requiredMessage ?? t("apiAuth.mfa.secondFactorRequired"),
      secondFactorRequired: true,
      methods: stepUpMethods(state, passkeyChallenge),
    },
    { status: 400 },
  );
}

// A passkey step-up's single-use challenge, claimed: it must be bound to this
// user AND this session, and not already in use (reserveToken). Null ⇒ refuse.
async function claimPasskeyChallenge(
  challengeToken: unknown,
  session: SummonarrSession,
  userId: string,
): Promise<{ challenge: string; jti: string } | null> {
  const claims = await verifyMfaStepUpToken(challengeToken);
  if (!claims || claims.userId !== userId || !session.sessionId || claims.sessionId !== session.sessionId) return null;
  if (!reserveToken(claims.jti)) return null;
  return { challenge: claims.challenge, jti: claims.jti };
}

// Call AFTER mfaReauthStepUp succeeded (or the route's own password step-up).
// Returns the proof, or the response to send. `state` may be passed in when the
// route already read it. `requiredMessage` replaces the `error` text of the
// missing-proof 400.
export async function mfaSecondFactorStepUp(
  req: Request,
  session: SummonarrSession,
  user: StepUpUser,
  raw: unknown,
  state?: MfaState,
  // `context` names the action in a lockout's audit row (lockout.ts).
  opts: { requiredMessage?: string; context?: StepUpContext } = {},
): Promise<SecondFactorProof | NextResponse> {
  const t = translatorForRequest(req);
  const current = state ?? (await getMfaState(user.id));
  if (!current.enabled) return { proved: false, state: current };

  const parsed = parseStepUpFactor(raw);
  if (!parsed) {
    // Only asked when a passkey could be offered at all (no extra read otherwise).
    const passkeyChallenge = current.passkeys.length > 0 && (await passkeyChallengeServes(session, user.id));
    return secondFactorRequiredResponse(t, current, opts.requiredMessage, passkeyChallenge);
  }

  let passkey: { challenge: string; jti: string } | null = null;
  if (parsed.input.method === "webauthn") {
    passkey = await claimPasskeyChallenge(parsed.challengeToken, session, user.id);
    if (!passkey) {
      return NextResponse.json({ error: t("apiAuth.mfa.passkeyConfirmExpired"), secondFactorRequired: true }, { status: 400 });
    }
  }

  let verdict;
  try {
    verdict = await verifySecondFactorGuarded(user.id, parsed.input, {
      webauthnChallenge: passkey?.challenge,
      webauthnConfig: webAuthnConfigFromEnv(),
      context: opts.context ?? "enrollment",
      ipAddress: getClientIp(req.headers),
      userAgent: req.headers.get("user-agent")?.slice(0, 512) ?? null,
    });
  } catch (err) {
    if (passkey) releaseToken(passkey.jti, { failed: false });
    throw err;
  }
  if (passkey) {
    // Single-use on success. A failed assertion does NOT burn the challenge: it
    // counts one failure against it (releaseToken), like a wrong answer on a
    // sign-in challenge, and the challenge dies after MAX_TOKEN_FAILURES or its
    // five-minute expiry, whichever comes first.
    if (verdict.ok) commitToken(passkey.jti);
    else releaseToken(passkey.jti, { failed: true });
  }
  if (!verdict.ok) {
    if (verdict.locked) return NextResponse.json({ error: t("apiAuth.mfa.locked") }, { status: 429 });
    const message = verdict.replay ? t("apiAuth.mfa.codeAlreadyUsed") : t("apiAuth.mfa.invalidCode");
    return NextResponse.json({ error: message, secondFactorRequired: true }, { status: 400 });
  }
  return { proved: true, state: current };
}
