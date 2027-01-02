import { NextResponse } from "next/server";
import { withAuth } from "@/lib/api-auth";
import { prisma } from "@/lib/prisma";
import { peekRateLimit, refundHit, reserveRateLimit } from "@/lib/rate-limit";
import { readJsonCappedOr } from "@/lib/body-size";
import { translatorForRequest } from "@/lib/i18n/server-locale";
import { requireStepUp } from "@/lib/step-up-auth";
import { requireStepUpSecondFactor } from "@/lib/step-up-second-factor";
import { passwordOnlyFactorGainedInTx } from "@/lib/mfa/mfa-store";
import { secondFactorRequiredResponse } from "@/lib/mfa/step-up";
import { logAudit, auditContext } from "@/lib/audit";
import { generateDiscordLinkToken } from "@/lib/discord-link-token";
import { liveMintingSessionInTx } from "@/lib/session-footholds";
import { isFeatureEnabled } from "@/lib/features";
import { maintenanceGuard } from "@/lib/maintenance";

const DISCORD_SNOWFLAKE = /^\d{17,20}$/;

export const POST = withAuth(async (req, _ctx, session) => {
  const t = translatorForRequest(req);
  // A code is useless with the integration off (/link is refused), so none is
  // minted. Before the rate limit, so a refusal spends nothing. Unlinking stays
  // open: a user can always remove a link.
  if (!(await isFeatureEnabled("feature.integration.discord"))) {
    return NextResponse.json({ error: t("apiUser.discord.disabled") }, { status: 403 });
  }
  // Linking writes the account (a merge, a code), so maintenance refuses it
  // like the Discord /link command; before any rate limit or step-up, so a
  // refusal spends nothing. Unlinking stays open.
  const maint = await maintenanceGuard(session);
  if (maint) return maint;
  // PEEKED here; the slot is taken only around the step-up below and kept only
  // once it passes: the web client's first request never carries the password
  // (and a 2FA account's second carries no code), so spending here cost two or
  // three hits per code.
  const limitKey = `discord-link:${session.user.id}`;
  const limitWindowMs = 10 * 60 * 1000;
  if (!peekRateLimit(limitKey, 5, limitWindowMs)) {
    return NextResponse.json({ error: t("apiUser.common.tooManyRequestsLater") }, { status: 429 });
  }

  let discordId: string | null = null;
  const body = await readJsonCappedOr<{ discordId?: unknown; confirmPassword?: unknown; secondFactor?: unknown }>(req, 16 * 1024, {});
  if (body instanceof NextResponse) return body;
  // Reject a discordId that is present but not a valid Discord id (a
  // "snowflake"), instead of quietly ignoring it. The /link command in
  // interactions/route.ts only lets that one Discord account redeem a token
  // bound to it; an unbound token can be redeemed by ANY Discord account that
  // sees it. Leaving the field out entirely is fine (the web UI sends no body)
  // and creates an unbound token on purpose.
  const rawDiscordId = body.discordId === undefined || body.discordId === null ? "" : String(body.discordId).trim();
  if (rawDiscordId.length > 0) {
    if (!DISCORD_SNOWFLAKE.test(rawDiscordId)) {
      return NextResponse.json({ error: t("apiUser.discord.invalidDiscordId") }, { status: 400 });
    }
    discordId = rawDiscordId;
  }

  // The slot is TAKEN before the step-up and given back if the step-up refuses
  // (or throws). Taking it only after the second factor let a concurrent
  // request that lost the last slot spend its recovery code (or TOTP step) and
  // then answer 429 with nothing minted.
  const hitAt = reserveRateLimit(limitKey, 5, limitWindowMs);
  if (hitAt === null) {
    return NextResponse.json({ error: t("apiUser.common.tooManyRequestsLater") }, { status: 429 });
  }
  let stepUpPassed = false;
  let factorProved = false;
  try {
    // Step-up (guardrail 6g): a redeemed link lets that Discord account request,
    // report issues and — for a request manager — approve AS this user, and it
    // survives a password change. So a hijacked session must not be able to mint
    // a code for the hijacker's own Discord account. (The iOS app never calls this
    // route; its Discord flow is initiate-merge.)
    const denied = await requireStepUp({
      req,
      session,
      confirmPassword: body.confirmPassword,
      context: "discord-link",
      messages: {
        passwordRequired: t("apiAuth.stepUp.passwordRequired"),
        recentSignInRequired: t("apiAuth.stepUp.recentSignIn"),
      },
      t,
    });
    if (denied) return denied;
    // An account with an active second factor also presents a fresh one, after
    // the password and before any code is minted (step-up-second-factor.ts).
    const factorDenied = await requireStepUpSecondFactor({ req, session, secondFactor: body.secondFactor, context: "discord-link" });
    if (factorDenied instanceof NextResponse) return factorDenied;
    factorProved = factorDenied.proved;
    stepUpPassed = true;
  } finally {
    if (!stepUpPassed) refundHit(limitKey, hitAt);
  }

  // 16 random bytes = 128 bits (32 hex characters), far too many to guess.
  // Only its SHA-256 is stored: the code itself exists only in this response
  // (discord-link-token.ts).
  const { token, tokenHash } = generateDiscordLinkToken();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

  const gained = await prisma.$transaction(async (tx) => {
    const gainedFactor = await passwordOnlyFactorGainedInTx(tx, session.user.id, factorProved);
    if (gainedFactor) return gainedFactor;
    // /link redeems the code with no session, so one stored after a sign-out
    // would outlive it (guardrail 6g).
    if (!(await liveMintingSessionInTx(tx, session.user.id, session.sessionId))) return "signed-out" as const;
    await tx.discordLinkToken.upsert({
      where: { userId: session.user.id },
      update: { token: tokenHash, expiresAt, discordId },
      create: { token: tokenHash, userId: session.user.id, expiresAt, discordId },
    });
    return null;
  });
  if (gained === "signed-out") return NextResponse.json({ error: t("apiAuth.common.unauthorized") }, { status: 401 });
  if (gained) return secondFactorRequiredResponse(t, gained);

  void logAudit({
    userId: session.user.id,
    userName: session.user.name ?? session.user.email,
    action: "SETTINGS_CHANGE",
    target: `discord-link:${session.user.id}`,
    details: { type: "discord-link-code", boundToDiscordId: discordId !== null },
    ...auditContext(req, session),
  });

  return NextResponse.json({ token, expiresAt });
});
