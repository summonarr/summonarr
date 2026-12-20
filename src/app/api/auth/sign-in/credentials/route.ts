import { NextResponse, type NextRequest } from "next/server";
import { AccountDeactivatedError, authorizeWithCredentials, MfaEnabledDuringSignInError, PasswordChangedDuringSignInError, signInAndMintSession } from "@/lib/auth";
import { buildSignInResponse, disabledAccountResponse } from "@/lib/sign-in-response";
import { readJsonCapped } from "@/lib/body-size";
import { mfaChallengeFor } from "@/lib/mfa/signin-challenge";
import { translatorForRequest } from "@/lib/i18n/server-locale";

// Summonarr-native credentials sign-in: authorize(), then mint a Summonarr JWT we own.

// Sign-in bodies carry only email/password/rememberMe — 16 KB cap protects
// this unauthenticated surface against memory-exhaustion DoS.
const MAX_SIGNIN_BODY_BYTES = 16 * 1024;

export async function POST(req: NextRequest) {
  const t = translatorForRequest(req);
  const parsed = await readJsonCapped<Record<string, unknown>>(req, MAX_SIGNIN_BODY_BYTES);
  if (parsed instanceof NextResponse) return parsed;
  const body = parsed;

  if (typeof body.email !== "string" || typeof body.password !== "string") {
    return NextResponse.json({ error: t("apiAuth.credentials.required") }, { status: 400 });
  }

  const user = await authorizeWithCredentials(
    {
      email: body.email,
      password: body.password,
      rememberMe: typeof body.rememberMe === "string" ? body.rememberMe : undefined,
    },
    req,
  );
  if (!user) {
    return NextResponse.json({ error: t("apiAuth.common.invalidCredentials") }, { status: 401 });
  }

  // Two-factor (guardrail 6d): the password alone NEVER mints a session for an
  // account with an active second factor — it earns a short-lived challenge
  // token, redeemed at POST /api/auth/sign-in/mfa. Null ⇒ no 2FA ⇒ the flow
  // below is unchanged.
  const challenge = await mfaChallengeFor(req, {
    id: user.id,
    rememberMe: user.rememberMe,
    passwordVersion: user._passwordVersion,
  });
  if (challenge) return challenge;

  let result;
  try {
    result = await signInAndMintSession({ user, providerId: "credentials" });
  } catch (err) {
    if (err instanceof AccountDeactivatedError) return disabledAccountResponse(t);
    // The password changed after it was verified: a failed sign-in, answered
    // exactly like a wrong password.
    if (err instanceof PasswordChangedDuringSignInError) {
      return NextResponse.json({ error: t("apiAuth.common.invalidCredentials") }, { status: 401 });
    }
    // Two-factor was enabled after the password step judged the account
    // factor-less. Issue the challenge the password step would have, never a
    // session (guardrail 6d). If the factor is gone again, refuse rather than
    // mint without the locked re-check.
    if (err instanceof MfaEnabledDuringSignInError) {
      const again = await mfaChallengeFor(req, {
        id: user.id,
        rememberMe: user.rememberMe,
        passwordVersion: user._passwordVersion,
      });
      if (again) return again;
      return NextResponse.json({ error: t("apiAuth.common.invalidCredentials") }, { status: 401 });
    }
    throw err;
  }
  return buildSignInResponse(req, result);
}
