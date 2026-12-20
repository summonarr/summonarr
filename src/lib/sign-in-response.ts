import { NextResponse, type NextRequest } from "next/server";
import { parseSessionCookie, serializeSessionCookie } from "@/lib/session-cookie";
import { NATIVE_CLIENT_HEADER, hasNativeClientHeader } from "@/lib/mobile-auth";
import { rememberReplacedBrowserSession } from "@/lib/session-refresh";
import type { SignInResult } from "@/lib/auth";
import type { Translator } from "@/lib/i18n/translate";

// Shown when signInAndMintSession throws AccountDeactivatedError — i.e. the
// credential was valid but the account is disabled (see account-lifecycle.ts).
// 403, not 401: retrying with different credentials for the same account will
// never help, and the client should stop offering "try again".
export function disabledAccountResponse(t: Translator): NextResponse {
  return NextResponse.json({ error: t("apiAuth.signIn.accountDisabled") }, { status: 403 });
}

// Shared response builder for the provider sign-in routes
// (/api/auth/sign-in/*). The token goes out on exactly ONE transport — the one
// it was minted for (guardrail 6h):
//   - a browser sign-in gets the HttpOnly session cookie, and the token never
//     appears in the body;
//   - a native client (X-Summonarr-Client) gets the JWT in the JSON body, which
//     it stores and presents as `Authorization: Bearer <token>`, and NO session
//     cookie. The token is bound to the bearer transport, so a cookie copy could
//     never authenticate anything; it would only be one more place a
//     never-expiring credential sits. The iOS apps keep no cookie jar anyway
//     (NetworkSession.swift: httpCookieStorage = nil).
//
// The body token is gated on the header AND on a bearer-bound token, so a
// browser login never exposes the session JWT to JavaScript — preserving the
// HttpOnly guarantee for the web app. Browsers don't send X-Summonarr-Client.
// Both conditions come from the same header in the same request
// (initializeTokenOnSignIn), so they cannot disagree in practice; if they ever
// did, nothing is delivered rather than a token on the wrong transport.
export function buildSignInResponse(
  req: NextRequest,
  result: SignInResult,
  opts?: { extraSetCookies?: string[] },
): NextResponse {
  const body: Record<string, unknown> = { ok: true, user: result.user };

  const nativeCaller = hasNativeClientHeader(req.headers.get(NATIVE_CLIENT_HEADER));
  if (nativeCaller && result.transport === "bearer") {
    body.token = result.token;
    body.tokenType = "Bearer";
    body.expiresInSeconds = result.expiresInSeconds;
  }

  // no-store: for a native caller this body carries the long-lived session JWT
  // itself, so no intermediary or service worker may ever store it — the same
  // directive the less-sensitive MFA challenge, /me and sign-out already set.
  const res = NextResponse.json(body, { headers: { "Cache-Control": "no-store" } });
  if (!nativeCaller && result.transport === "cookie") {
    res.headers.append(
      "Set-Cookie",
      serializeSessionCookie(result.token, { maxAgeSeconds: result.expiresInSeconds }),
    );
    // Only RECORDS the session this cookie replaces; it ends once the new
    // cookie comes back (session-refresh.ts). Synchronous and never throws.
    endReplacedBrowserSession(req, result);
  }
  for (const cookie of opts?.extraSetCookies ?? []) {
    res.headers.append("Set-Cookie", cookie);
  }
  return res;
}

// Signing in again in the same browser ends the session that browser held: the
// new cookie overwrites the old one, so the old session would otherwise stay
// listed (and valid for any copy of its token) until its deadline. Called only
// for a COOKIE sign-in, after the new session is minted.
//
// It does not revoke anything here. The sign-in response may never reach the
// browser, and revoking now would leave it holding the old cookie for a session
// that is gone. It records the old cookie against the new session's id, and
// verifyAndRefreshSession ends the old session on the new session's first
// successful cookie-transport request (session-refresh.ts
// rememberReplacedBrowserSession). The old token must verify as a cookie-bound
// session there (guardrail 6h) — a bearer/native session is never touched,
// whatever the request carries. Synchronous and never throws.
export function endReplacedBrowserSession(
  req: { headers: Headers },
  result: Pick<SignInResult, "sessionId" | "transport">,
): void {
  if (result.transport !== "cookie") return;
  if (hasNativeClientHeader(req.headers.get(NATIVE_CLIENT_HEADER))) return;
  try {
    const oldToken = parseSessionCookie(req.headers.get("cookie"));
    if (!oldToken) return;
    rememberReplacedBrowserSession(result.sessionId, oldToken);
  } catch (err) {
    console.warn("[auth] recording the replaced browser session failed:", err instanceof Error ? err.message : err);
  }
}
