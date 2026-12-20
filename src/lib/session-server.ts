import { cookies } from "next/headers";
import type { NextRequest } from "next/server";
import { getSessionCookieName, parseSessionCookie } from "./session-cookie";
import { parseBearerToken } from "./mobile-auth";
import { verifySessionJwt, type SessionClaims } from "./session-jwt";
import { verifyAndRefreshSession } from "./session-refresh";

// Server-component-friendly read of the Summonarr session JWT. Returns null
// for any of: no cookie, malformed JWT, bad signature, expired token. Never
// throws.
//
// Used by the root layout to seed the initial value of the client-side
// SummonarrSessionProvider, and by auth() (the JWT-only session read) in
// src/lib/auth.ts. A token bound to the bearer transport is refused here like
// everywhere else (guardrail 6h): this read is the cookie.
export async function readSummonarrSession(): Promise<SessionClaims | null> {
  const cookieStore = await cookies();
  const token = cookieStore.get(getSessionCookieName())?.value;
  if (!token) return null;
  return verifySessionJwt(token, "cookie");
}

// DB-checked session read for AUTHORIZATION decisions on routes that proxy.ts
// does NOT gate — i.e. the public sync/cron paths in isPublicPath(). Unlike
// readSummonarrSession()/auth() (which only verify the JWT signature + exp),
// this routes through verifyAndRefreshSession so a revoked AuthSession row, a
// sessionsRevokedAt/passwordChangedAt cutoff, or a role demotion is honored
// promptly (within the same dbCheckedAt fast-path window proxy.ts uses: 10s for
// a token with admin-area access, 60s for everyone else). Returns the
// DB-reconciled claims (role refreshed) or null.
//
// It does not send back a refreshed cookie — these callers only need the authz
// decision. That is also why rotation is disabled: rotating would kill the token
// the browser still holds with no way to hand it the replacement, logging the
// user out on their next request.
//
// null means "no session" (no cookie, or one the check refused). A check that
// could not be MADE (the DB read threw) is not that: the error propagates, so a
// page render shows its error boundary instead of redirecting a signed-in user
// to /login — the same rule as the proxy, whose failed verify answers 503 and
// never a /login redirect. The page callers (authActive(), the admin layout)
// render only for a session, so a throw denies nothing a null would have
// allowed. Its callers keep their redirects OUTSIDE any try/catch (guardrail 29).
export async function readActiveSummonarrSession(): Promise<SessionClaims | null> {
  const cookieStore = await cookies();
  const token = cookieStore.get(getSessionCookieName())?.value;
  if (!token) return null;
  const result = await verifyAndRefreshSession(token, { transport: "cookie", allowRotation: false });
  return result?.claims ?? null;
}

// Request-aware counterpart of readActiveSummonarrSession() that resolves a
// bearer token (native clients) FIRST, then falls back to the session cookie —
// mirroring authenticateRequest in api-auth.ts. readActiveSummonarrSession()
// reads the cookie only (it runs in a server-component context with no request
// object), so a native admin holding ONLY a bearer JWT cannot use the
// session-authorized path on routes that funnel through isCronAuthorized.
//
// Bearer-FIRST (not cookie-first) is required per guardrail 6b: it prevents a
// forged cookie from riding a request a bearer made CSRF-exempt upstream.
//
// Returns the same shape as readActiveSummonarrSession() — the DB-reconciled
// claims (role refreshed via verifyAndRefreshSession) or null. Does not persist
// any refreshed token (callers only need the authz/attribution decision).
// Returns null if no token is present or the DB check throws, so a DB hiccup
// falls through to the caller's CRON_SECRET path rather than failing open.
export async function readActiveSummonarrSessionFromRequest(
  req: NextRequest,
): Promise<SessionClaims | null> {
  const bearer = parseBearerToken(req.headers.get("authorization"));
  const token = bearer ?? parseSessionCookie(req.headers.get("cookie"));
  if (!token) return null;
  try {
    // Never rotate: this reader has no response to hand a replacement back on,
    // and rotation renames the AuthSession row, killing the token the client
    // still holds. That holds for BOTH transports — a cookie client would be
    // signed out on its next request, and a bearer (native) client is never
    // given a new token at all (guardrail 6b), so rotating it signed the iOS
    // app out after any role or permission edit. The claims carry the fresh
    // role + permissions either way. The transport is where the token came
    // from; one bound to the other is refused (guardrail 6h).
    const result = await verifyAndRefreshSession(token, {
      transport: bearer ? "bearer" : "cookie",
      allowRotation: false,
    });
    return result?.claims ?? null;
  } catch {
    return null;
  }
}
