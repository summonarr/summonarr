import { NextResponse } from "next/server";
import { withAuth } from "@/lib/api-auth";
import { maintenanceGuard } from "@/lib/maintenance";
import { peekRateLimit, refundHit, reserveRateLimit } from "@/lib/rate-limit";
import { sanitizeForLog } from "@/lib/sanitize";
import {
  TraktRateLimitedError,
  getTraktOAuthConfig,
  startTraktDeviceAuth,
  traktUsesFor,
} from "@/lib/trakt-user";
import { translatorForRequest } from "@/lib/i18n/server-locale";
import { readJsonCappedOr } from "@/lib/body-size";
import { requireStepUp } from "@/lib/step-up-auth";
import { requireStepUpSecondFactor } from "@/lib/step-up-second-factor";
import { passwordOnlyFactorGainedInTx } from "@/lib/mfa/mfa-store";
import { secondFactorRequiredResponse } from "@/lib/mfa/step-up";
import { prisma } from "@/lib/prisma";

// Start connecting the caller's Trakt account (device-code flow, guardrail 34c).
// Answers the short code to enter at trakt.tv/activate; the device code itself
// stays on the server. The client then polls POST /api/profile/trakt/device/poll
// every `interval` seconds until it answers connected / expired / denied.
export const POST = withAuth(async (req, _ctx, session) => {
  const t = translatorForRequest(req);
  const maint = await maintenanceGuard(session);
  if (maint) return maint;
  // PEEKED here; the slot is taken only around the step-ups below and kept only
  // once they pass: the web client's first request never carries the password
  // (and a 2FA account's second carries no code), so spending here cost two or
  // three hits per connect — the generate-link pattern.
  const limitKey = `trakt-device:${session.user.id}`;
  const limitWindowMs = 10 * 60_000;
  if (!peekRateLimit(limitKey, 5, limitWindowMs)) {
    return NextResponse.json({ error: t("apiUser.common.tooManyRequestsLater") }, { status: 429 });
  }
  const [cfg, uses] = await Promise.all([getTraktOAuthConfig(), traktUsesFor(session.user.permissions)]);
  if (!cfg || (!uses.watchlist && !uses.history)) {
    return NextResponse.json({ error: t("apiAuth.profile.trakt.unavailable") }, { status: 400 });
  }
  // Step-up (guardrail 6g): a connected Trakt account files its watchlist as
  // this user's requests and survives a password change, so a hijacked session
  // must not be able to connect the hijacker's own Trakt. (No native client
  // calls this route.)
  const parsed = await readJsonCappedOr<{ confirmPassword?: unknown; secondFactor?: unknown }>(req, 16 * 1024, {});
  if (parsed instanceof NextResponse) return parsed;
  // The slot is TAKEN before the step-ups and given back if either refuses (or
  // throws). Taking it only after the second factor let a concurrent request
  // that lost the last slot spend its recovery code (or TOTP step) and then
  // answer 429 with nothing started.
  const hitAt = reserveRateLimit(limitKey, 5, limitWindowMs);
  if (hitAt === null) {
    return NextResponse.json({ error: t("apiUser.common.tooManyRequestsLater") }, { status: 429 });
  }
  let stepUpPassed = false;
  let factorProved = false;
  try {
    const denied = await requireStepUp({
      req,
      session,
      confirmPassword: parsed.confirmPassword,
      context: "trakt-connect",
      messages: {
        passwordRequired: t("apiAuth.stepUp.passwordRequired"),
        recentSignInRequired: t("apiAuth.stepUp.recentSignIn"),
      },
      t,
    });
    if (denied) return denied;
    // An account with an active second factor also presents a fresh one, after
    // the password and before Trakt is asked for a code (step-up-second-factor.ts).
    const factorDenied = await requireStepUpSecondFactor({ req, session, secondFactor: parsed.secondFactor, context: "trakt-connect" });
    if (factorDenied instanceof NextResponse) return factorDenied;
    factorProved = factorDenied.proved;
    stepUpPassed = true;
  } finally {
    if (!stepUpPassed) refundHit(limitKey, hitAt);
  }
  const gained = await prisma.$transaction(async (tx) =>
    passwordOnlyFactorGainedInTx(tx, session.user.id, factorProved),
  );
  if (gained) return secondFactorRequiredResponse(t, gained);
  try {
    return NextResponse.json(await startTraktDeviceAuth(session.user.id, cfg));
  } catch (err) {
    if (err instanceof TraktRateLimitedError) {
      return NextResponse.json({ error: t("apiAuth.profile.trakt.busy") }, { status: 429 });
    }
    console.error(`[trakt] device code for user ${session.user.id} failed: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`);
    return NextResponse.json({ error: t("apiAuth.profile.trakt.unreachable") }, { status: 502 });
  }
});
