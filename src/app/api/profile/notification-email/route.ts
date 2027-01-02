import { NextResponse } from "next/server";
import { withAuth } from "@/lib/api-auth";
import { maintenanceGuard } from "@/lib/maintenance";
import { readJsonCapped } from "@/lib/body-size";
import { prisma } from "@/lib/prisma";
import { normalizeEmail } from "@/lib/auth";
import { PLAUSIBLE_EMAIL_RE } from "@/lib/email-normalize";
import { checkRateLimit, peekRateLimit } from "@/lib/rate-limit";
import { isNotificationEmailEnabled, sendNotificationEmailVerification } from "@/lib/email";
import { localeForRequest } from "@/lib/i18n/server-locale";
import { tooManyRequests } from "@/lib/http";
import { liveMintingSessionInTx } from "@/lib/session-footholds";
import { isNativeSessionForStepUp, requireStepUp } from "@/lib/step-up-auth";
import {
  canSetOwnNotificationEmail,
  generateVerifyToken,
  buildVerifyIdentifier,
  verifyIdentifierPrefixFor,
  VERIFY_TTL_MS,
} from "@/lib/notification-email-verify";
import { translatorForRequest } from "@/lib/i18n/server-locale";

// One pending verification per user: the prior one is cleared and the new hash
// stored in ONE transaction that first locks the user's row, so two requests
// racing each other serialize — the second's clear sees the first's row — and
// only the latest link stays valid. Without the lock both clears ran before
// either store, and both links (for two different addresses) stayed live.
// Answers false, with nothing written, when the session was signed out since the
// request's auth check (guardrail 6g). Sequential awaits on the transaction
// (guardrail 23c).
async function replacePendingVerification(
  userId: string,
  sessionId: string | undefined,
  email: string,
  tokenHash: string,
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    if (!(await liveMintingSessionInTx(tx, userId, sessionId))) return false;
    await tx.verificationToken.deleteMany({
      where: { identifier: { startsWith: verifyIdentifierPrefixFor(userId) } },
    });
    await tx.verificationToken.create({
      data: {
        identifier: buildVerifyIdentifier(userId, email),
        token: tokenHash,
        expires: new Date(Date.now() + VERIFY_TTL_MS),
      },
    });
    return true;
  });
}

// POST { email, confirmPassword? } — begin verifying a self-service notification
// email for a Jellyfin user. A one-time link is mailed to the CANDIDATE address; the address
// is bound to the account only once that link is confirmed (proof of possession),
// which is what stops this from being a "redirect Summonarr's mail at a victim"
// vector. Jellyfin-only (Plex/OIDC emails are provider-owned + synced on sign-in).
export const POST = withAuth(async (req, _ctx, session) => {
  const t = translatorForRequest(req);
  // Fires outbound mail — blocked during maintenance like push/subscribe.
  const maint = await maintenanceGuard(session);
  if (maint) return maint;
  if (!canSetOwnNotificationEmail(session.user.provider)) {
    return NextResponse.json({ error: t("apiAuth.profile.notificationEmailReadOnly") }, { status: 403 });
  }

  const parsed = await readJsonCapped<{ email?: string; confirmPassword?: unknown }>(req, 16384);
  if (parsed instanceof NextResponse) return parsed;

  // Validated before the send budget and the step-up: a typo or a server with no
  // transport must neither burn one of the three sends nor ask for a password.
  const rawEmail = typeof parsed.email === "string" ? parsed.email.trim() : "";
  if (!rawEmail || rawEmail.length > 320 || !PLAUSIBLE_EMAIL_RE.test(rawEmail)) {
    return NextResponse.json({ error: t("apiAuth.common.invalidEmail") }, { status: 400 });
  }

  if (!(await isNotificationEmailEnabled())) {
    return NextResponse.json({ error: t("apiAuth.profile.emailNotConfigured") }, { status: 400 });
  }

  // 3 sends / 15 min per user — an authenticated user can't weaponize this into
  // an email-bombing tool against an arbitrary mailbox. PEEKED before the
  // step-up, so a spent budget refuses without a password verify: a correct
  // step-up password refunds its own hit, so nothing else stops a loop of them,
  // each a full scrypt in the 2-slot hash queue (guardrail 6i). Spent only once
  // the step-up passes, below.
  const sendKey = `notif-email-verify:${session.user.id}`;
  if (!peekRateLimit(sendKey, 3, 15 * 60_000)) {
    return tooManyRequests(900, t("apiAuth.profile.tooManyVerificationEmails"));
  }

  // Step-up (guardrail 6g): a confirmed address receives every notification and
  // security email from then on, and outlives a password change or sign out
  // everywhere, so a hijacked session must not be able to point it at the
  // hijacker's own mailbox. Ahead of spending a send, so the password prompt's
  // first round trip doesn't use one up. A native session is exempt, as on the
  // other 6g routes: the shipped iOS app calls this route and has no prompt.
  if (!(await isNativeSessionForStepUp(session, req))) {
    const denied = await requireStepUp({
      req,
      session,
      confirmPassword: parsed.confirmPassword,
      context: "notification-email",
      messages: {
        passwordRequired: t("apiAuth.stepUp.passwordRequired"),
        recentSignInRequired: t("apiAuth.stepUp.recentSignIn"),
      },
      t,
    });
    if (denied) return denied;
  }

  if (!checkRateLimit(sendKey, 3, 15 * 60_000)) {
    return tooManyRequests(900, t("apiAuth.profile.tooManyVerificationEmails"));
  }

  const email = normalizeEmail(rawEmail);
  const { raw: token, hash } = generateVerifyToken();

  if (!(await replacePendingVerification(session.user.id, session.sessionId, email, hash))) {
    return NextResponse.json({ error: t("apiAuth.common.unauthorized") }, { status: 401 });
  }

  try {
    // Written in the requesting user's language (they are the recipient).
    await sendNotificationEmailVerification(email, token, localeForRequest(req));
  } catch (err) {
    console.error("[notif-email] verification send failed:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: t("apiAuth.profile.verificationSendFailed") }, { status: 502 });
  }

  return NextResponse.json({ ok: true, email });
});
