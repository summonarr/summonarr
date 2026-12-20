import { NextResponse, type NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { AccountDeactivatedError, buildDeviceMeta, PasswordChangedDuringSignInError, signInAndMintSession } from "@/lib/auth";
import { buildSignInResponse, disabledAccountResponse } from "@/lib/sign-in-response";
import { readJsonCapped } from "@/lib/body-size";
import { checkRateLimit, reserveRateLimit, getClientIp, ipBucketKey, refundHit } from "@/lib/rate-limit";
import { logAudit } from "@/lib/audit";
import { hasNativeClientHeader, NATIVE_CLIENT_HEADER } from "@/lib/mobile-auth";
import { commitToken, isTokenUsable, releaseToken, reserveToken, verifyMfaSigninToken } from "@/lib/mfa/mfa-token";
import { passwordVersion, type SecondFactorInput } from "@/lib/mfa/mfa-store";
import { verifySecondFactorGuarded } from "@/lib/mfa/lockout";
import { webAuthnConfigFromEnv, type AuthenticationResponseJSON } from "@/lib/mfa/webauthn";
import { translatorForRequest } from "@/lib/i18n/server-locale";
import { safeCompareStrings } from "@/lib/safe-compare";
import type { Translator } from "@/lib/i18n/translate";

// POST /api/auth/sign-in/mfa — the second half of a local-credentials sign-in
// for an account with two-factor enabled (guardrail 6d).
//
// Body: { mfaToken, method: "totp" | "recovery", code }
//    or { mfaToken, method: "webauthn", credential: <PublicKeyCredential JSON> }
//
// Only after the second factor verifies does this call signInAndMintSession +
// buildSignInResponse — EXACTLY as the password route does for an account
// without 2FA — so the cookie / native bearer semantics (guardrail 6b), the
// session lifetime (6c, rememberMe carried in the challenge token) and the
// disabled-account refusal (33) are the shared ones, not a parallel copy.
//
// Throttles: per IP (every attempt), per account for CODE methods (reserved,
// kept only for a code checked and found wrong, refunded on every other exit —
// the credentials-route pattern), per challenge token (burns after
// MAX_TOKEN_FAILURES wrong answers, consumed on success, and RESERVED for the
// duration of one verification so parallel requests can't both spend a
// factor), and the PERSISTENT per-account code lockout in src/lib/mfa/lockout.ts
// — the only bound that survives a restart and can't be dodged by minting new
// challenges (a correct password refunds the password-step limiter).

// An assertion is a few KB of base64url at most.
const MAX_MFA_BODY_BYTES = 32 * 1024;
const IP_LIMIT = 30;
const IP_WINDOW_MS = 5 * 60 * 1000;
const USER_LIMIT = 10;
const USER_WINDOW_MS = 15 * 60 * 1000;

function expired(t: Translator): NextResponse {
  return NextResponse.json({ error: t("apiAuth.mfa.expired"), mfaExpired: true }, { status: 401 });
}

function parseInput(body: Record<string, unknown>): SecondFactorInput | null {
  const method = body.method;
  if (method === "totp" || method === "recovery") {
    if (typeof body.code !== "string" || body.code.length === 0 || body.code.length > 64) return null;
    return { method, code: body.code };
  }
  if (method === "webauthn") {
    if (!body.credential || typeof body.credential !== "object" || Array.isArray(body.credential)) return null;
    return { method, credential: body.credential as AuthenticationResponseJSON };
  }
  return null;
}

export async function POST(req: NextRequest) {
  const t = translatorForRequest(req);
  const ip = getClientIp(req.headers);
  const ua = req.headers.get("user-agent")?.slice(0, 512) ?? null;
  const fail = (reason: string, userId?: string, details: Record<string, unknown> = {}) =>
    void logAudit({
      userId: userId ?? "anonymous",
      userName: "anonymous",
      action: "AUTH_LOGIN_FAILED",
      target: "auth:login",
      ipAddress: ip,
      userAgent: ua,
      provider: "credentials",
      details: { reason, ...details },
    });

  // Before the body is read: a refused request costs neither the 32 KB parse
  // nor more than one audit row per window per IP. Auditing every refusal made
  // the limiter itself the flood — one INSERT per junk request, unbounded. The
  // dedupe key bounds no secret, so it is not a protected prefix (6e).
  if (!checkRateLimit(`mfa-ip:${ipBucketKey(ip)}`, IP_LIMIT, IP_WINDOW_MS)) {
    if (checkRateLimit(`mfa-ip-audit:${ipBucketKey(ip)}`, 1, IP_WINDOW_MS)) fail("mfa_rate_limited");
    return NextResponse.json({ error: t("apiAuth.mfa.tooManyAttemptsMinutes") }, { status: 429 });
  }

  const parsed = await readJsonCapped<Record<string, unknown>>(req, MAX_MFA_BODY_BYTES);
  if (parsed instanceof NextResponse) return parsed;
  const body = parsed;

  const claims = await verifyMfaSigninToken(body.mfaToken);
  if (!claims || !isTokenUsable(claims.jti)) return expired(t);

  // The native-client header selects the session lifetime and whether the JWT
  // goes in the body (guardrails 6b/6c); it was fixed at the password step.
  if (hasNativeClientHeader(req.headers.get(NATIVE_CLIENT_HEADER)) !== claims.native) {
    return NextResponse.json({ error: t("apiAuth.mfa.clientChanged"), mfaExpired: true }, { status: 400 });
  }

  const input = parseInput(body);
  if (!input) return NextResponse.json({ error: t("apiAuth.mfa.inputRequired") }, { status: 400 });

  // The per-account bucket bounds CODE guessing only. A passkey can't be
  // guessed (it is a signature over this challenge), and guardrail 6d promises
  // it still works while someone holding the password hammers codes — so it
  // must neither be refused by this bucket nor charge it. Charging it let ten
  // junk `webauthn` bodies (which never touch the persistent code counter, so no
  // lockout email either) block the owner's real passkey for 15 minutes,
  // renewable forever. Passkey attempts stay bounded by the per-IP limit above
  // and the per-token failure cap.
  const userKey = `mfa-user:${claims.userId}`;
  const isCode = input.method === "totp" || input.method === "recovery";
  const userHitAt = isCode ? reserveRateLimit(userKey, USER_LIMIT, USER_WINDOW_MS) : 0;
  if (userHitAt === null) {
    fail("mfa_rate_limited", claims.userId);
    return NextResponse.json({ error: t("apiAuth.common.tooManyAttempts15") }, { status: 429 });
  }

  // The hit counts WRONG CODES only. Every exit that never judged a code gives
  // it back — otherwise a double-submit, an expired challenge or a database
  // fault spent the owner's ten attempts without one guess being made. A
  // passkey attempt reserved nothing (userHitAt 0 removes nothing).
  const refund = () => {
    if (isCode) refundHit(userKey, userHitAt);
  };

  // Local login switched off after the password step ⇒ no completion either.
  let disableRow;
  let user;
  try {
    disableRow = await prisma.setting.findUnique({ where: { key: "disableLocalLogin" } });
    user =
      disableRow?.value === "true"
        ? null
        : await prisma.user.findUnique({
            where: { id: claims.userId },
            select: { id: true, email: true, name: true, role: true, passwordHash: true },
          });
  } catch (err) {
    refund();
    throw err;
  }
  if (disableRow?.value === "true") {
    refund();
    return expired(t);
  }

  // A password change (or a purge, which nulls the hash) since the password
  // step kills the challenge.
  if (!user?.passwordHash || !safeCompareStrings(passwordVersion(user.passwordHash), claims.pwv)) {
    refund();
    return expired(t);
  }

  const refused = await verifyClaimedFactor(t, claims, user.id, input, ip, ua, fail, refund);
  if (refused) return refused;

  // The code was correct: the hit goes back whether or not the commit lands.
  refund();
  // One challenge, one session. Only the reservation holder gets here; this
  // fails only if the entry was evicted meanwhile.
  if (!commitToken(claims.jti)) return expired(t);

  const device = buildDeviceMeta(req.headers);
  let result;
  try {
    result = await signInAndMintSession({
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        rememberMe: claims.rememberMe,
        ...device,
        // The fingerprint the challenge was issued for: the mint re-checks it
        // under the user row's lock (guardrail 6i), so a password change that
        // commits after the unlocked check above still refuses this session.
        _passwordVersion: claims.pwv,
      },
      providerId: "credentials",
      secondFactor: input.method,
    });
  } catch (err) {
    if (err instanceof AccountDeactivatedError) return disabledAccountResponse(t);
    // The password changed while the factor was being verified: the challenge
    // is dead, answered exactly like the unlocked check above.
    if (err instanceof PasswordChangedDuringSignInError) return expired(t);
    throw err;
  }
  return buildSignInResponse(req, result);
}

type AuditFailure = (reason: string, userId?: string, details?: Record<string, unknown>) => void;
type MfaClaims = NonNullable<Awaited<ReturnType<typeof verifyMfaSigninToken>>>;

// Claim the challenge, verify the factor, settle the claim. Answers the
// refusal, or null once the factor verified (the claim is still reserved for
// the caller to commit). `refund` gives back the caller's reserved per-account
// hit; it is called on every refusal that did not judge a code wrong.
async function verifyClaimedFactor(
  t: Translator,
  claims: MfaClaims,
  userId: string,
  input: SecondFactorInput,
  ip: string,
  ua: string | null,
  fail: AuditFailure,
  refund: () => void,
): Promise<NextResponse | null> {
  // Claim the challenge BEFORE touching the factor. The factor verifiers burn
  // single-use state in the DB (a recovery code, a TOTP step, a passkey
  // counter); claiming the token only afterwards let two parallel requests on
  // one challenge both reach them, so one sign-in could spend two recovery
  // codes. reserveToken is a synchronous check-and-set: the loser is refused
  // here without verifying anything.
  if (!reserveToken(claims.jti)) {
    refund();
    if (!isTokenUsable(claims.jti)) return expired(t);
    return NextResponse.json({ error: t("apiAuth.mfa.alreadyVerifying") }, { status: 409 });
  }

  // Set by the guard the moment a code is checked and found wrong. Only then
  // is the account hit kept — including when counting that failure throws, or
  // when it is the failure that imposes the lockout.
  let judgedWrong = false;
  let verdict;
  try {
    verdict = await verifySecondFactorGuarded(userId, input, {
      webauthnChallenge: claims.webauthnChallenge,
      webauthnConfig: webAuthnConfigFromEnv(),
      context: "sign-in",
      ipAddress: ip,
      userAgent: ua,
      onWrongCode: () => {
        judgedWrong = true;
      },
    });
  } catch (err) {
    releaseToken(claims.jti, { failed: false });
    if (!judgedWrong) refund();
    throw err;
  }
  if (!verdict.ok) {
    if (verdict.locked) {
      // Persistent lockout (lockout.ts): no code was checked against this
      // account, so the token is released without a failure.
      releaseToken(claims.jti, { failed: false });
      if (!judgedWrong) refund();
      fail("mfa_locked", userId, { method: input.method });
      return NextResponse.json({ error: t("apiAuth.mfa.locked") }, { status: 429 });
    }
    if (verdict.replay) {
      // A right code for a step just spent (guardrail 6d): refused, but not a
      // strike — neither the account hit nor a failure on the challenge.
      const failures = releaseToken(claims.jti, { failed: false });
      refund();
      fail("mfa_invalid", userId, { method: input.method, check: verdict.reason, failures });
      return NextResponse.json({ error: t("apiAuth.mfa.codeAlreadyUsed") }, { status: 401 });
    }
    // The reserved account hit is KEPT (a real failed second factor), and the
    // token edges toward burning (counted synchronously at release).
    const failures = releaseToken(claims.jti, { failed: true });
    fail("mfa_invalid", userId, { method: input.method, check: verdict.reason, failures });
    return NextResponse.json({ error: t("apiAuth.mfa.invalidCode") }, { status: 401 });
  }
  return null;
}
