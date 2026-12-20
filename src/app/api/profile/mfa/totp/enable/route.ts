import { NextResponse } from "next/server";
import { tooManyRequests } from "@/lib/http";
import { withAuth } from "@/lib/api-auth";
import { maintenanceGuard } from "@/lib/maintenance";
import { readJsonCapped } from "@/lib/body-size";
import { prisma } from "@/lib/prisma";
import { checkRateLimit } from "@/lib/rate-limit";
import { logAudit, auditContext } from "@/lib/audit";
import { revokeOtherUserSessionsInTx } from "@/lib/auth";
import { markSessionForceRevoked, markUserForceRevalidate } from "@/lib/session-revocation";
import { confirmTotpEnrollmentInTx, ensureRecoveryCodesInTx, getMfaStateInTx, lockUserMfaInTx, type ConfirmTotpResult } from "@/lib/mfa/mfa-store";
import { mfaEligibleUser } from "@/lib/mfa/step-up";
import { notifyMfaSecurityEvent } from "@/lib/mfa/notify";
import { translatorForRequest } from "@/lib/i18n/server-locale";

// POST /api/profile/mfa/totp/enable — confirms the pending secret from
// /totp/setup with a current code and turns the authenticator app on.
// Body: { code }. No password here: the secret only exists because the setup
// call passed the enrollment step-up (password, plus a second factor when one
// was already active), and only that response ever carried it. A secret issued
// on the password alone, before the account had any factor, is deleted when a
// passkey becomes the first factor instead (passkeys/route.ts) — so it can
// never be confirmed onto an account that has 2FA by then. The confirm runs
// under the per-user MFA lock, which that passkey transaction also holds, and
// judges "first factor" from the state re-read inside it.
//
// When this is the account's FIRST second factor the response carries ten
// one-time recovery codes (shown once) and every OTHER session is signed out.
export const POST = withAuth(async (req, _ctx, session) => {
  const t = translatorForRequest(req);
  const maint = await maintenanceGuard(session);
  if (maint) return maint;
  if (!checkRateLimit(`mfa-totp-enable:${session.user.id}`, 10, 15 * 60 * 1000)) {
    return tooManyRequests(15 * 60, t("apiAuth.common.tooManyAttempts15"));
  }
  const parsed = await readJsonCapped<{ code?: unknown }>(req, 4096);
  if (parsed instanceof NextResponse) return parsed;
  if (typeof parsed.code !== "string" || parsed.code.length === 0 || parsed.code.length > 32) {
    return NextResponse.json({ error: t("apiAuth.mfa.enterCode") }, { status: 400 });
  }
  const user = await mfaEligibleUser(session, t);
  if (user instanceof NextResponse) return user;

  const code = parsed.code;
  const outcome = await prisma.$transaction(async (tx) => {
    // Lock FIRST, then read: a passkey registration racing this confirm either
    // committed before (its delete of the pending secret is visible, and this
    // is not the first factor) or waits for this one to commit.
    await lockUserMfaInTx(tx, user.id);
    const before = await getMfaStateInTx(tx, user.id);
    const result: ConfirmTotpResult = await confirmTotpEnrollmentInTx(tx, user.id, code);
    if (result !== "ok") return { result, recoveryCodes: null as string[] | null, firstFactor: false, revokedSessionIds: [] as string[] };
    const recoveryCodes = await ensureRecoveryCodesInTx(tx, user.id);
    const firstFactor = !before.enabled;
    // The first factor signs out the OTHER sessions in this same transaction:
    // a separate one that failed would 500 an enable that already committed
    // (codes never shown) and leave those sessions live (guardrail 6d).
    const revokedSessionIds = firstFactor ? await revokeOtherUserSessionsInTx(tx, user.id, session.sessionId) : [];
    return { result, recoveryCodes, firstFactor, revokedSessionIds };
  });
  if (outcome.result === "no-pending") {
    return NextResponse.json({ error: t("apiAuth.mfa.startSetupFirst") }, { status: 400 });
  }
  if (outcome.result === "already-enabled") {
    return NextResponse.json({ error: t("apiAuth.mfa.totpAlreadySet") }, { status: 409 });
  }
  if (outcome.result === "invalid") {
    return NextResponse.json({ error: t("apiAuth.mfa.codeMismatch") }, { status: 400 });
  }

  const { firstFactor } = outcome;
  // Committed: only now mark the revoked sessions in memory (guardrail 27).
  for (const sessionId of outcome.revokedSessionIds) markSessionForceRevoked(sessionId);
  const revoked = outcome.revokedSessionIds.length;
  // A revoked row renamed by a privilege rotation mid-transaction carries an id
  // nobody marked; sending the user's next request on each session to the DB
  // check closes that, as signOutEverywhere does.
  if (revoked > 0) markUserForceRevalidate(user.id);
  void notifyMfaSecurityEvent(user.id, "totp-enabled");
  void logAudit({
    userId: user.id,
    userName: user.name ?? user.email,
    action: "MFA_CHANGE",
    target: `user:${user.id}`,
    details: { kind: "totp-enabled", firstFactor, otherSessionsRevoked: revoked },
    ...auditContext(req, session),
  });
  return NextResponse.json(
    { ok: true, ...(outcome.recoveryCodes ? { recoveryCodes: outcome.recoveryCodes } : {}) },
    { headers: { "Cache-Control": "no-store" } },
  );
});
