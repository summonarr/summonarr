import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/prisma";
import {
  signSessionJwt,
  verifySessionJwt,
  verifySessionToken,
  isTransportAllowed,
  type SessionClaims,
  type SessionTransport,
} from "@/lib/session-jwt";
import {
  cachedSessionCheckIsStale,
  markSessionForceRevoked,
  markUserForceRevalidate,
  shouldForceDbCheck,
} from "@/lib/session-revocation";
import { getCachedPlexAllowlist, getConfirmedPlexAllowlist } from "@/lib/plex-membership";
import type { PlexServerMembers } from "@/lib/plex";
import {
  MANAGEMENT_MASK,
  Permission,
  effectivePermissions,
  parsePermissions,
  serializePermissions,
} from "@/lib/permissions";
import { coalesce } from "@/lib/concurrency";
import { isPrismaErrorCode } from "@/lib/prisma-errors";
import { dropSessionPushRowsInTx, lockUserForSessionRevokeInTx } from "@/lib/push-registration";
import { processSingleton } from "@/lib/process-singleton";
import { logAudit } from "@/lib/audit";

// Verify-and-refresh for the Summonarr session JWT.
//
// Called on every authenticated request (proxy, api-auth, /api/auth/me,
// server components). On each call:
//
//   1. Cryptographically verify the JWT (sig + exp), and refuse it if it is
//      bound to the other transport (guardrail 6h): a browser cookie replayed
//      as `Authorization: Bearer`, or a native token replayed as a cookie.
//   2. Cross-replica revocation: AuthSession row deleted = logged out everywhere.
//   3. Defense-in-depth cutoff: reject any token minted before sessionsRevokedAt
//      or passwordChangedAt.
//   4. Refresh role + permissions from DB. If they changed and the caller can
//      deliver a replacement cookie, rotate sessionId so the old token cannot be
//      replayed after a privilege change.
//   5. Refresh mediaServer for credentials/oidc tokens (plex/jellyfin/jellyfin-qc
//      sessions have their mediaServer pinned at sign-in).
//   6. Enforce the session deadline (`expiresAt` claim, captured at sign-in and
//      mirrored into AuthSession.expiresAt): reject a token past it, otherwise
//      re-sign with exp = the deadline, so the cookie's Max-Age / the JWT's exp
//      always cover the session's full remaining life. There is NO inactivity
//      window and NO role-based ceiling on top of the deadline (guardrail 6c):
//      "remember me" lasts the configured sessionMaxDuration, and a native
//      session (deadline = the never-reached sentinel, see session-lifetime.ts)
//      lives until it is revoked.
//
// dbCheckedAt skip optimization keeps the hot path off the DB: if the token was
// validated against the DB within the last 60s (10s for a privileged token — see
// recheckIntervalSeconds — so demotions propagate quickly), skip the DB hit
// entirely.

export interface RefreshedToken {
  token: string;
  expiresInSeconds: number;
}

export interface VerifyAndRefreshResult {
  claims: SessionClaims;
  refreshed?: RefreshedToken;
}

const FAST_CHECK_INTERVAL_SECONDS = 10;
const SLOW_CHECK_INTERVAL_SECONDS = 60;

// The bits whose loss must propagate inside the fast window: the ADMIN superbit
// and every admin-area capability.
const PRIVILEGED_MASK = Permission.ADMIN | MANAGEMENT_MASK;

// How long a DB check vouches for this token. A token that can act on the admin
// surface gets the 10s window, so revoking that access (a demotion, a cleared
// management bit, a revoked session) bites within ~10s instead of ~60s.
//
// Keyed on the token's EFFECTIVE permissions, not just the role label: the
// bitmask is the authoritative capability check (permissions.ts), so a role=USER
// account granted MANAGE_USERS, MANAGE_REQUESTS or MANAGE_ISSUES acts as a
// delegate admin, and keying on the role alone kept those bits alive for up to
// 60s after an admin cleared them. The ADMIN/ISSUE_ADMIN labels still count too
// — requireAuth's role option and the proxy's /api/admin backstop read the
// label — so the window is never wider than it was.
export function recheckIntervalSeconds(claims: Pick<SessionClaims, "role" | "permissions">): number {
  if (claims.role === "ADMIN" || claims.role === "ISSUE_ADMIN") return FAST_CHECK_INTERVAL_SECONDS;
  const effective = effectivePermissions(claims.role, parsePermissions(claims.permissions));
  return (effective & PRIVILEGED_MASK) !== 0n ? FAST_CHECK_INTERVAL_SECONDS : SLOW_CHECK_INTERVAL_SECONDS;
}

export interface VerifyAndRefreshOptions {
  // The transport the token ARRIVED on: "bearer" when it came from the
  // Authorization header, "cookie" when it came from the session cookie. A token
  // bound to the other one is refused (guardrail 6h), and the re-sign stamps
  // this value into a token minted before the transport claim existed.
  // Required: a reader that doesn't say which transport it read is a bug.
  transport: SessionTransport;
  // Rotation renames the AuthSession row, so the token the client holds is dead
  // the moment it commits. Pass true ONLY when this caller hands the replacement
  // back as Set-Cookie: the proxy, withAuth and /api/auth/me on the COOKIE
  // transport. Everyone else passes false — a server component and requireAuth()
  // have no response to put it on, and a BEARER (native) client is never given a
  // new token (guardrail 6b), so rotating it signed the iOS app out on its next
  // request after any role/permission edit. Without rotation the claims still
  // carry the fresh role + permissions, so the authz decision is unaffected; and
  // a bearer token never carries dbCheckedAt from the client, so every bearer
  // request re-reads privileges here anyway.
  //
  // Default true is kept for callers that predate the option; new callers should
  // say which transport they are on.
  allowRotation?: boolean;
}

export async function verifyAndRefreshSession(
  token: string,
  opts: VerifyAndRefreshOptions,
): Promise<VerifyAndRefreshResult | null> {
  const allowRotation = opts.allowRotation !== false;
  const transport = opts.transport;
  const verified = await verifySessionToken(token);
  if (!verified) return null;
  const claims = verified.claims;
  const sessionId = claims.sessionId;
  if (!sessionId) return null;
  // Before anything else, fast path included: the binding is a property of the
  // token, so a mismatch is refused without a DB read.
  if (!isTransportAllowed(claims, transport)) return null;

  const now = Math.floor(Date.now() / 1000);
  if (canSkipDbCheck(claims, sessionId, verified.signedWithCurrentKey, now)) {
    // The JWT's own exp (= the session deadline, re-signed that way on every
    // slow-path check) is all the time-based enforcement the fast path needs —
    // jose already rejected an expired token above.
    if (transport === "cookie") endSessionReplacedBy(sessionId);
    return { claims };
  }

  // Slow path — ONE execution per in-flight token. A page's burst of sibling
  // fetches all carry the same cookie; once it is past the dbCheckedAt window
  // every one of them lands here, and after a privilege change every one of
  // them computes privilegeChanged. The rotation below is destructive (it
  // renames the AuthSession row and bumps sessionsRevokedAt past this token's
  // iat), so without coalescing the first sibling to commit wins and each
  // other sibling fails closed — a 401 on /api/*, or on a document navigation
  // a cookie-clearing /login redirect that also discards the Set-Cookie the
  // winner just installed. Sharing the one execution hands every sibling the
  // same rotated claims + the same refreshed token. The key carries
  // allowRotation: session-server.ts verifies with allowRotation:false because
  // a server component cannot deliver a replacement token, and sharing a result
  // across the two modes would hand the proxy an unrotated token or a server
  // component a rotated one it cannot deliver. `coalesce` drops the entry on
  // settle, so a token is held only while its verify is in flight; a request
  // that arrives after the rotation committed still dies as designed (the
  // stale cookie is dead the moment the rotation lands). The key carries the
  // transport too: a pre-claim token that is valid on both gets re-signed bound
  // to the one it arrived on, so the two results are not interchangeable.
  const result = await coalesce(`session-verify:${transport}:${allowRotation ? "r" : "n"}:${token}`, () =>
    verifyAgainstDb(claims, sessionId, { transport, allowRotation, now }),
  );
  // Keyed on the PRESENTED sessionId: a rotation in this verify renamed the row,
  // but the pending entry was recorded under the id the sign-in minted.
  if (result && transport === "cookie") endSessionReplacedBy(sessionId);
  return result;
}

// ── The session a browser sign-in replaced ─────────────────────────────────
//
// Signing in again in the same browser overwrites that browser's session
// cookie, so the session it held would otherwise stay listed, and valid for any
// copy of its token, until its deadline. It is NOT ended at sign-in: the
// sign-in response can be lost (a dropped connection, a proxy error, a closed
// tab), and the browser would then be left holding a cookie for a session that
// no longer exists — signed out by its own sign-in. Instead the sign-in records
// the cookie it is replacing here (rememberReplacedBrowserSession, called from
// sign-in-response.ts), keyed by the NEW session's id, and the old session ends
// on the new session's first successful COOKIE-transport verify — proof that
// the browser received the new cookie and is using it. A bearer verify never
// consumes an entry (guardrail 6h: the entry is about a browser's cookie).
//
// In memory only (processSingleton, guardrail 27a): an entry lost to a restart,
// or one whose new cookie never comes back within REPLACED_SESSION_TTL_MS,
// leaves the old session exactly as it was before this sign-in — listed and
// revocable by hand. Never the other way round.

type ReplacedSessionEntry = { oldToken: string; recordedAt: number };

const REPLACED_SESSION_TTL_MS = 60 * 60 * 1000;
const REPLACED_SESSION_MAX = 10_000;

const replacedSessions = processSingleton(
  "session-refresh:replacedSessions",
  () => new Map<string, ReplacedSessionEntry>(),
);

/**
 * Records that the browser session carried by `oldToken` (the request's session
 * cookie, unverified) is replaced by `newSessionId`. Synchronous, so the entry
 * exists before the sign-in response leaves. Bounded: the oldest entry is
 * dropped past REPLACED_SESSION_MAX, and expired entries are pruned on write.
 */
export function rememberReplacedBrowserSession(newSessionId: string, oldToken: string): void {
  if (!newSessionId || !oldToken) return;
  const now = Date.now();
  for (const [key, entry] of replacedSessions) {
    // Map order is insertion order, so the first live entry ends the sweep.
    if (now - entry.recordedAt < REPLACED_SESSION_TTL_MS) break;
    replacedSessions.delete(key);
  }
  replacedSessions.delete(newSessionId);
  replacedSessions.set(newSessionId, { oldToken, recordedAt: now });
  while (replacedSessions.size > REPLACED_SESSION_MAX) {
    const oldest = replacedSessions.keys().next().value;
    if (oldest === undefined) break;
    replacedSessions.delete(oldest);
  }
}

/** Test hook: how many replaced sessions are waiting for their new cookie. */
export function pendingReplacedSessionCount(): number {
  return replacedSessions.size;
}

// Never throws and is never awaited by the verify: the request in hand must
// not wait on (or fail with) the old session's delete. The entry is taken
// before any await, so a page's burst of sibling requests ends the old session
// once. A failed delete puts the entry back for the next request to retry.
function endSessionReplacedBy(newSessionId: string): void {
  if (replacedSessions.size === 0) return;
  const entry = replacedSessions.get(newSessionId);
  if (!entry) return;
  replacedSessions.delete(newSessionId);
  if (Date.now() - entry.recordedAt >= REPLACED_SESSION_TTL_MS) return;
  void revokeReplacedSession(newSessionId, entry);
}

async function revokeReplacedSession(newSessionId: string, entry: ReplacedSessionEntry): Promise<void> {
  try {
    // Only a COOKIE-bound session is a browser's session to end (guardrail
    // 6h): a native token planted as a cookie never verifies here, so a native
    // device is never signed out by a browser sign-in.
    const old = await verifySessionJwt(entry.oldToken, "cookie");
    if (!old?.sessionId || old.sessionId === newSessionId) return;
    const deleted = await prisma.authSession.deleteMany({ where: { sessionId: old.sessionId } });
    if (deleted.count === 0) return; // already revoked, rotated away or expired
    // After the delete committed (guardrail 27).
    markSessionForceRevoked(old.sessionId);
    // Post-commit, so the swallowing variant (guardrail 26). Under the owner's
    // user: target, named by id and display name only, never the email
    // (guardrail 33).
    void logAudit({
      userId: old.id,
      userName: old.name ?? null,
      action: "SESSION_REVOKE",
      target: `user:${old.id}`,
      details: {
        targetUserId: old.id,
        ...(old.name ? { targetUser: old.name } : {}),
        ...(old.deviceLabel ? { deviceLabel: old.deviceLabel } : {}),
        reason: "replaced_by_sign_in",
      },
    });
  } catch (err) {
    if (!replacedSessions.has(newSessionId)) replacedSessions.set(newSessionId, entry);
    console.warn("[auth] ending the replaced browser session failed:", err instanceof Error ? err.message : err);
  }
}

// Fast path: the token was DB-validated recently enough to skip the DB round
// trip. Honored only if this replica hasn't locally revoked the session/user
// since — otherwise force a DB hit so a "revoke this device" / "log out
// everywhere" issued here takes effect on the next request rather than up to
// the check interval later.
//
// A token signed with anything but the CURRENT session subkey (the previous
// secret during a rotation, or the legacy raw secret) never takes the fast path
// either: the slow path re-signs it with the current key, so a browser migrates
// on its very next request (guardrail 6h).
//
// A restore stamps a process-wide floor (invalidateCachedSessionChecks): every
// dbCheckedAt from before that moment misses this window, so a cookie checked
// in the last 10–60s cannot keep acting on the restored database.
function canSkipDbCheck(claims: SessionClaims, sessionId: string, signedWithCurrentKey: boolean, now: number): boolean {
  const dbCheckedAt = claims.dbCheckedAt;
  return (
    typeof dbCheckedAt === "number" &&
    now - dbCheckedAt <= recheckIntervalSeconds(claims) &&
    signedWithCurrentKey &&
    !shouldForceDbCheck(claims.id, sessionId, dbCheckedAt) &&
    !cachedSessionCheckIsStale(dbCheckedAt)
  );
}

const SESSION_USER_SELECT = {
  role: true,
  permissions: true,
  mediaServer: true,
  sessionsRevokedAt: true,
  passwordChangedAt: true,
  deactivatedAt: true,
  email: true,
  notificationEmail: true,
  plexUserId: true,
} as const;

type SessionUser = {
  role: string;
  permissions: bigint | null;
  mediaServer: string | null;
  sessionsRevokedAt: Date | null;
  passwordChangedAt: Date | null;
  deactivatedAt: Date | null;
  email: string | null;
  notificationEmail: string | null;
  plexUserId: string | null;
};

/** The device list shows "last active" coarsely; one write a minute is enough. */
export const LAST_SEEN_WRITE_INTERVAL_MS = 60_000;

// A row with no usable stamp (or one in the future) is written.
export function shouldStampLastSeen(lastSeenAt: Date | null | undefined, nowMs: number): boolean {
  if (!(lastSeenAt instanceof Date)) return true;
  const age = nowMs - lastSeenAt.getTime();
  return !(age >= 0 && age < LAST_SEEN_WRITE_INTERVAL_MS);
}

async function verifyAgainstDb(
  claims: SessionClaims,
  sessionId: string,
  ctx: { transport: SessionTransport; allowRotation: boolean; now: number },
): Promise<VerifyAndRefreshResult | null> {
  // Two reads on the pool (not a transaction), so they may run together.
  const [authSessionRow, dbUser] = await Promise.all([
    prisma.authSession.findUnique({ where: { sessionId } }),
    prisma.user.findUnique({ where: { id: claims.id }, select: SESSION_USER_SELECT }),
  ]);
  if (!authSessionRow || !dbUser) return null;
  if (isRevokedForUser(claims, dbUser)) return null;
  if (await plexMembershipRevoked(claims, dbUser, authSessionRow.createdAt)) return null;

  // A bearer token takes this path on EVERY request (it never carries
  // dbCheckedAt), so the stamp is skipped while the row just read is fresh.
  if (shouldStampLastSeen(authSessionRow.lastSeenAt, Date.now())) {
    void prisma.authSession
      .update({ where: { sessionId }, data: { lastSeenAt: new Date() } })
      .catch(() => {});
  }

  const refreshed = await refreshPrivileges(claims, sessionId, dbUser, ctx);
  if (!refreshed) return null;
  const workingClaims = refreshMediaServer(refreshed, dbUser);

  const resignExpiresIn = resignLifetimeSeconds(workingClaims, ctx.now);
  if (resignExpiresIn === null) return null;

  // Always re-sign on a DB check so dbCheckedAt advances even when nothing else
  // changed; the fast path in verifyAndRefreshSession still skips this entirely.
  // (The presented token passed the cutoff check above, so iat = now does too.)
  const newToken = await signSessionJwt(resignedClaims(workingClaims, ctx.transport, ctx.now), {
    expiresInSeconds: resignExpiresIn,
  });
  return {
    claims: workingClaims,
    refreshed: { token: newToken, expiresInSeconds: resignExpiresIn },
  };
}

// A DISABLED account can never re-authenticate, even within a still-valid JWT
// exp window — absolute, not an iat cutoff. Set by account removal, either the
// user's own (src/app/api/profile/route.ts) or an admin's
// (src/app/api/admin/users/[id]/route.ts); cleared by the reactivate route.
// The sign-in paths refuse it separately (signInAndMintSession throws
// AccountDeactivatedError) — this is the gate for tokens already minted.
//
// Then the per-user cutoffs: any token minted at or before sessionsRevokedAt
// or passwordChangedAt. `<=` (not `<`): the cutoffs are floored to whole
// seconds, and a revoked session's JWT is typically signed in the same second
// its AuthSession row was created — strict `<` would let that token's iat ==
// cutoff slip past the cross-replica backstop. `<=` closes the same-second gap;
// the only false catch is a brand-new sign-in in the same second as an
// unrelated revoke, which is vanishingly rare and simply re-authenticates.
function isRevokedForUser(claims: SessionClaims, dbUser: SessionUser): boolean {
  if (dbUser.deactivatedAt) return true;
  const revokedSec = dbUser.sessionsRevokedAt ? Math.floor(dbUser.sessionsRevokedAt.getTime() / 1000) : 0;
  const passwordSec = dbUser.passwordChangedAt ? Math.floor(dbUser.passwordChangedAt.getTime() / 1000) : 0;
  const cutoff = Math.max(revokedSec, passwordSec);
  return cutoff > 0 && typeof claims.iat === "number" && claims.iat <= cutoff;
}

// Plex server-membership re-check. A user un-shared from the Plex server keeps
// a valid session JWT until it expires, so re-verify membership here on the
// slow DB-check path (~once/60s per session). The allowlist is cached per
// replica for 30 min, so plex.tv is hit at most once per replica per window
// regardless of how many Plex users are active. ADMINs are exempt (always on
// the allowlist anyway; never lock out the operator on an email mismatch).
// getCachedPlexAllowlist() returns null when membership can't be determined
// (unconfigured / plex.tv error) — fail open and don't revoke.
//
// True when the user is no longer shared: ALL of their sessions (every device)
// are then revoked (revokeAllUserSessions: every row deleted and
// sessionsRevokedAt advanced past their tokens' iat), and this request is
// refused.
//
// A miss in the CACHED set never revokes on its own: that set can predate a
// share (sign-in asks plex.tv live, so a member invited since the last fetch
// signs in and is then absent here). The miss is confirmed against a set read
// after this session's sign-in (getConfirmedPlexAllowlist — one bounded,
// coalesced plex.tv read at most). A server that cannot be re-read keeps
// answering from its last-known set, except for a session that signed in after
// that set was read and before the server was seen failing: that fails open.
// The ADMIN role OR the ADMIN permission bit — the same rule as isAdminTarget
// (account-lifecycle.ts). Restated rather than imported: that module is
// server-only and pulls the purge/audit graph into the proxy bundle.
function isAdminAccount(dbUser: Pick<SessionUser, "role" | "permissions">): boolean {
  if (dbUser.role === "ADMIN") return true;
  return typeof dbUser.permissions === "bigint" && (dbUser.permissions & Permission.ADMIN) !== 0n;
}

async function plexMembershipRevoked(
  claims: SessionClaims,
  dbUser: SessionUser,
  sessionCreatedAt: Date | null | undefined,
): Promise<boolean> {
  if (claims.provider !== "plex" || isAdminAccount(dbUser)) return false;
  const allowlist = await getCachedPlexAllowlist();
  if (!allowlist) return false;
  const candidateEmails = [dbUser.notificationEmail, dbUser.email, claims.email]
    .filter((e): e is string => typeof e === "string" && e.length > 0)
    .map((e) => e.toLowerCase().trim());
  // Immutable plex.tv account id first — every email candidate goes stale the
  // moment the user changes their plex.tv address, and an email-only match used
  // to revoke every device of a still-shared member. Legacy rows with a null
  // plexUserId keep the email-only behavior via the fallback.
  const memberOf = (set: PlexServerMembers): boolean =>
    (dbUser.plexUserId != null && set.ids.has(dbUser.plexUserId)) ||
    candidateEmails.some((e) => set.emails.has(e));
  if (candidateEmails.length === 0 || memberOf(allowlist)) return false;
  const confirmed = await getConfirmedPlexAllowlist(
    sessionCreatedAt instanceof Date ? sessionCreatedAt.getTime() : 0,
  );
  if (!confirmed || memberOf(confirmed)) return false;
  // Every device's row goes too, not only the cutoff: a cutoff alone left the
  // rows listed as live devices (a native one forever). Best-effort as before —
  // a failed revoke still refuses this request, and the next slow-path check
  // tries again.
  await revokeAllUserSessions(claims.id).catch(() => {});
  return true;
}

// Signs `userId` out everywhere: deletes every AuthSession row and stamps
// sessionsRevokedAt = now. The read, the delete and the stamp share one
// $transaction, so either all of them land or none do. Without it, a failed
// stamp could leave the rows deleted but no cutoff set, and a JWT still inside
// its short dbCheckedAt fast-path window could keep working. The in-memory
// marks follow the commit (guardrail 27). Re-exported by auth.ts; it lives here
// because the Plex membership re-check above calls it and this module cannot
// import auth.ts (auth.ts → session-server.ts → here).
export async function revokeAllUserSessions(
  userId: string,
  guard?: (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) => Promise<void>,
): Promise<void> {
  const sessionIds = await prisma.$transaction(async (tx) => {
    if (guard) await guard(tx); // e.g. role re-read under lock 42 (admin routes)
    await lockUserForSessionRevokeInTx(tx, userId);
    const sessions = await tx.authSession.findMany({
      where: { userId },
      select: { id: true, sessionId: true },
    });
    await tx.authSession.deleteMany({ where: { userId } });
    // The push registrations made under these sessions. The wider foothold wipe
    // (session-footholds.ts) stays the caller's choice, through `guard`.
    await dropSessionPushRowsInTx(tx, userId, sessions.map((s) => s.id));
    await tx.user.update({
      where: { id: userId },
      data: { sessionsRevokedAt: new Date() },
    });
    return sessions.map((s) => s.sessionId);
  });

  for (const sessionId of sessionIds) markSessionForceRevoked(sessionId);
  markUserForceRevalidate(userId);
}

// The claims carrying the DB's current role and permissions (raw decimal;
// effectivePermissions() is applied later when building the session for
// handlers — claimsToSession / auth() — never to the stored value), with
// dbCheckedAt = now. Null when a rotation was needed and the session row is
// gone; a rotation that failed for any other reason throws.
//
// Privilege change (role OR permissions) → rotate sessionId so a leaked
// pre-change token cannot be replayed. Renaming the AuthSession row is the
// whole revocation: every copy of the old token fails the row-presence check
// on the next slow-path verify, and markSessionForceRevoked sends the next one
// on THIS process straight to the slow path.
//
// It deliberately does NOT stamp sessionsRevokedAt. That cutoff is per-USER
// (`iat <= cutoff`), so anchoring it to this token's iat also killed every
// OTHER session of the user minted earlier — every native device (a bearer
// token keeps its sign-in iat forever) and every browser not re-signed since —
// leaving their AuthSession rows listed as live. The cutoff is only read on the
// slow path, where the renamed row already rejects the old token, so the stamp
// bought nothing. revokeSessionById dropped the identical bump for the
// identical reason.
//
// No rotation for a caller that can't deliver the replacement (see
// VerifyAndRefreshOptions). The authz decision is unaffected: the fresh role
// and permissions are what this request gates on, so a demoted user gets
// nothing elevated. A browser's cookie still rotates on its next request
// through the proxy / withAuth.
async function refreshPrivileges(
  claims: SessionClaims,
  sessionId: string,
  dbUser: SessionUser,
  ctx: { allowRotation: boolean; now: number },
): Promise<SessionClaims | null> {
  const dbPermsStr = serializePermissions(dbUser.permissions ?? 0n);
  const claimPermsStr = typeof claims.permissions === "string" ? claims.permissions : "0";
  const fresh: SessionClaims = { ...claims, permissions: dbPermsStr, dbCheckedAt: ctx.now };
  const privilegeChanged = dbUser.role !== claims.role || dbPermsStr !== claimPermsStr;
  if (!privilegeChanged) return fresh;
  if (!ctx.allowRotation) return { ...fresh, role: dbUser.role };

  // Null ONLY when the row is really gone (revoked between the read and the
  // rename — P2025 is the same answer from the update). Any other failure (a
  // pool timeout, a dropped connection) PROPAGATES: the caller can't tell it
  // from an outage, and the proxy answers a protected request 503 +
  // Retry-After instead of signing the user out.
  const newSessionId = randomUUID();
  const rotated = await prisma.$transaction(async (tx) => {
    const existingRow = await tx.authSession.findUnique({ where: { sessionId }, select: { id: true } });
    if (!existingRow) return false;
    await tx.authSession.update({ where: { sessionId }, data: { sessionId: newSessionId } });
    return true;
  }).catch((err: unknown) => {
    if (isPrismaErrorCode(err, "P2025")) return false;
    throw err;
  });
  if (!rotated) return null;
  // After the rename committed (guardrail 27).
  markSessionForceRevoked(sessionId);
  return { ...fresh, sessionId: newSessionId, role: dbUser.role };
}

// mediaServer refresh for credentials/oidc — plex/jellyfin/jellyfin-qc are
// pinned at sign-in.
function refreshMediaServer(claims: SessionClaims, dbUser: SessionUser): SessionClaims {
  const provider = claims.provider;
  if (provider === "plex" || provider === "jellyfin" || provider === "jellyfin-quickconnect") return claims;
  const dbMediaServer = dbUser.mediaServer ?? null;
  return (claims.mediaServer ?? null) === dbMediaServer ? claims : { ...claims, mediaServer: dbMediaServer };
}

/**
 * Seconds the re-signed token lives, or null when the session is over.
 *
 * Session deadline (`expiresAt` claim) — the value set at sign-in by
 * initializeTokenOnSignIn, mirrored into AuthSession.expiresAt. It never
 * moves, so a session can never outlive its configured duration; and nothing
 * shortens it either: the re-sign puts exp (and so the cookie's Max-Age) at
 * EXACTLY the deadline for every role. Guardrail 6c — there is deliberately no
 * inactivity window and no role-based ceiling here. Both used to exist: a
 * 1-hour non-admin slide meant "remember me" ended after any hour-long gap no
 * matter what sessionMaxDuration promised, and a 7-day ADMIN ceiling ended
 * every admin session weekly. A native session's deadline is the never-reached
 * sentinel (session-lifetime.ts), so it passes here forever and ends only
 * through the revocation checks.
 *
 * A token without a deadline claim (pre-claim legacy mints only — every
 * current mint path sets it) keeps its own exp as a HARD ceiling: a re-sign
 * never extends it, so an actively used legacy token still dies on time. One
 * with no exp at all gets an hour, which then becomes its ceiling.
 */
export function resignLifetimeSeconds(claims: Pick<SessionClaims, "expiresAt" | "exp">, now: number): number | null {
  const sessionDeadline = claims.expiresAt;
  if (typeof sessionDeadline === "number") {
    return now >= sessionDeadline ? null : sessionDeadline - now;
  }
  const currentExp = claims.exp;
  if (typeof currentExp !== "number") return LEGACY_NO_EXP_LIFETIME_SECONDS;
  return currentExp > now ? currentExp - now : null;
}

const LEGACY_NO_EXP_LIFETIME_SECONDS = 3600;

// The re-signed token's claims, from one explicit list: anything not named here
// is dropped on purpose (the signer stamps iat, exp and the audience itself).
function resignedClaims(from: SessionClaims, transport: SessionTransport, now: number): Omit<SessionClaims, "iat" | "exp"> {
  return {
    id: from.id,
    role: from.role,
    permissions: from.permissions,
    email: from.email ?? null,
    name: from.name ?? null,
    provider: from.provider,
    mediaServer: from.mediaServer ?? null,
    sessionId: from.sessionId,
    uaFingerprint: from.uaFingerprint,
    isMobile: from.isMobile,
    deviceLabel: from.deviceLabel,
    expiresAt: from.expiresAt,
    // The binding (guardrail 6h). isTransportAllowed passed, so this is the
    // token's own claim, or — for a token minted before the claim existed — the
    // transport it arrived on, which is now pinned.
    transport,
    // Machine sessions carry their mint-time IP allowlist as a claim so
    // machineIpAllowed (api-auth.ts) re-checks the caller IP on EVERY request.
    // Dropping it here would strip the binding on the first re-sign — machine
    // tokens are minted without dbCheckedAt, so their first request always
    // re-signs — leaving the refreshed token usable from any IP.
    ...(from.machineAllowedIps ? { machineAllowedIps: from.machineAllowedIps } : {}),
    dbCheckedAt: now,
  };
}
