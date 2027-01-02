// Unit tests for verifyAndRefreshSession (src/lib/session-refresh.ts) — the
// surfaces its sibling files do NOT cover. Division of labour:
//   - tests/session-refresh-rotation.test.mts owns the ROLE-change rotation
//     (the rotated token verifies, the pre-rotation token dies, no other
//     device of the user is signed out) and the deliberate `iat <= cutoff`
//     inclusivity for sessionsRevokedAt alone;
//   - tests/session-server.test.mts owns the plain rejection paths as seen
//     through the request-aware reader (expired/tampered JWT, deleted
//     AuthSession row, deactivated user, throwing DB) plus a role change
//     surfacing in the claims;
//   - tests/session-revocation.test.mts owns the in-memory force-check ledger
//     itself (marks, namespaces, FIFO bounds);
//   - tests/session-jwt.test.mts owns the crypto layer; tests/
//     plex-membership.test.mts owns getCachedPlexAllowlist's cache/fail-open
//     internals.
// What THIS file adds:
//   - the dbCheckedAt FAST PATH: a recent check skips the DB entirely (pinned
//     with THROWING model stubs) and returns the original claims un-resigned;
//     the 60s USER vs 10s ADMIN/ISSUE_ADMIN window differential (admin
//     revocations propagate faster) — keyed on the token's effective
//     permissions too, so a role=USER delegate holding a management bit gets
//     the 10s window; the window's deliberate blindness to a
//     revocation — and markSessionForceRevoked overriding it on the issuing
//     replica; an 8-day-old ADMIN session passing the fast path untouched (the
//     former 7d ceiling is gone);
//   - the SESSION-DEADLINE decision (guardrail 6c): a slow-path verify ALWAYS
//     re-signs (the refreshed token carries dbCheckedAt and rides the fast path
//     next time) with exp put EXACTLY at the sign-in `expiresAt` deadline — a
//     long-TTL (rememberMe/mobile) token is never clamped down to an
//     inactivity window, and a token whose JWT exp had drifted below the
//     deadline is re-extended back out to it; the re-sign never reaches past
//     the deadline; a token past the deadline is rejected outright for EVERY
//     role (ADMIN included — no role-specific lifetime rules: no slide skip,
//     no `expiresAt` exemption, no 7d ceiling on either path, pinned with a
//     session born 8 days ago); an idle rememberMe session survives a multi-day
//     gap and dies only at its deadline, walked under a faked Date CLASS (jose
//     reads `new Date()`, not just Date.now); and a NATIVE session — deadline =
//     the never-reached sentinel from session-lifetime.ts — re-signs to the
//     sentinel forever and ends only through revocation (row deleted);
//   - the passwordChangedAt cutoff (before/same-second/after boundaries) and
//     cutoff = max(sessionsRevokedAt, passwordChangedAt);
//   - PERMISSIONS-only privilege change (same role) rotating the sessionId
//     (without a per-user cutoff), and propagating the new mask into both the
//     returned claims and the re-signed token; a rotation whose transaction
//     loses the row or throws failing CLOSED (null, never a stale session);
//   - mediaServer refresh for credentials tokens vs the sign-in-pinned
//     jellyfin provider; the missing-sessionId guard (null, zero DB);
//   - the plex-provider membership hook failing OPEN when unconfigured (the
//     allowlist returns "no opinion" — an unreachable plex.tv must never mass
//     log out; the allowlist's own semantics live in plex-membership.test);
//   - the multi-instance membership recheck THROUGH the real plex-membership
//     module: a plex USER shared on NO instance is revoked (teeth), and — the
//     accepted Phase-2.5 trade-off — membership on ANY instance keeps the
//     session even when the sign-in-era server dropped the user (the union
//     doesn't know which server a session was signed in against).
//
// No DB or network: the model delegates are shadowed in-memory (tests/
// _helpers.mts), fetch throws, and every JWT is a REAL jose token. Cutoff and
// window boundaries are asserted with ±2s clock-drift margins where "now" is
// re-read inside the function; exact-boundary cases use values this file
// fixes on both sides (iat vs a Date it also chooses), which are drift-free.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32); // prisma.ts pulls in token-crypto
process.env.NEXTAUTH_SECRET = "session-refresh-slide-test-secret-0123456789";

// No network, ever: the plex fail-open test must fail open WITHOUT plex.tv.
// The two multi-instance membership tests at the bottom temporarily swap in a
// scripted fetch (and restore this throwing default afterwards).
globalThis.fetch = (() => {
  throw new Error("unexpected network call from session-refresh tests");
}) as unknown as typeof fetch;

// The scripted plex.tv hop resolves through safe-fetch's DNS check — stub it so
// no real DNS query leaves the process (the plex.test rationale).
const fakeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;
if ((dns as { lookup: unknown }).lookup !== fakeLookup) {
  throw new Error("could not stub dns.lookup — aborting before a real DNS query can leave the process");
}

const warns: string[] = [];
const errors: string[] = [];
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

import type { SessionClaims } from "../src/lib/session-jwt.ts";

// Dynamic imports so the env/global stubs above genuinely precede the
// module-graph load (static imports would hoist — the plex.test pattern).
const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel, shadowPrismaClientMethod } = await import("./_helpers.mts");
const { signSessionJwt } = await import("../src/lib/session-jwt.ts");
const { verifyAndRefreshSession } = await import("../src/lib/session-refresh.ts");
const { invalidateCachedSessionChecks, markSessionForceRevoked, markUserForceRevalidate, shouldForceDbCheck } = await import("../src/lib/session-revocation.ts");
const { NEVER_EXPIRES_AT_SEC } = await import("../src/lib/session-lifetime.ts");
const { Permission, PRESETS } = await import("../src/lib/permissions.ts");

const DAY = 86_400;
const SEVEN_DAYS = 7 * DAY;
// The transport each verify says the token arrived on (guardrail 6h). Every
// token this file mints is a pre-claim shape (no `transport`), so the binding
// is inferred: browser-length deadlines read as either transport, the native
// sentinel as bearer only.
const COOKIE = { transport: "cookie" } as const;
const BEARER = { transport: "bearer" } as const;

// ── in-memory DB state ──────────────────────────────────────────────────────
type DbUser = {
  role: string;
  permissions: bigint;
  mediaServer: string | null;
  sessionsRevokedAt: Date | null;
  passwordChangedAt: Date | null;
  deactivatedAt: Date | null;
  email: string | null;
  notificationEmail: string | null;
};

const usersById = new Map<string, DbUser>();
const sessionRows = new Set<string>();
// Backing AuthSession.createdAt per sessionId (session birth; defaults to the
// token's iat in mint()). The former ADMIN 7d ceiling anchored on it — the
// no-ceiling pin below mints a session born 8 days ago to prove it's gone.
const sessionCreatedAt = new Map<string, Date>();
// Owner of each AuthSession row — what a sign-out-everywhere reads and deletes by.
const sessionOwner = new Map<string, string>();
let dbReads = 0;
let settingReads = 0;
let throwOnDb = false; // fast-path proof: any model read throws
let txRowMissing = false; // rotation tx: the AuthSession row vanished mid-flight
let txThrows = false; // rotation tx: the whole transaction rejects
let txUpdateGone = false; // rotation tx: the rename finds no row (Prisma P2025)
// Sibling-race harness: when set, the AuthSession read parks on this promise so
// two verifies of ONE token can be in flight at the same time (the coalescing
// pins below release it once both have started).
let holdAuthSessionRead: Promise<void> | null = null;
let heldReads = 0; // verifies currently parked on holdAuthSessionRead
let txRenames = 0; // sessionId renames committed by the rotation tx

shadowPrismaModel(prisma, "authSession", {
  findUnique: async (args: { where: { sessionId: string } }) => {
    dbReads++;
    if (throwOnDb) throw new Error("unit-test: DB must not be touched on this path");
    if (holdAuthSessionRead) {
      heldReads++;
      await holdAuthSessionRead;
    }
    return sessionRows.has(args.where.sessionId)
      ? {
          id: `row-${args.where.sessionId}`,
          sessionId: args.where.sessionId,
          createdAt: sessionCreatedAt.get(args.where.sessionId) ?? new Date(),
        }
      : null;
  },
  // lastSeenAt fire-and-forget touch — no-op.
  update: async () => ({}),
});

shadowPrismaModel(prisma, "user", {
  findUnique: async (args: { where: { id: string } }) => {
    dbReads++;
    if (throwOnDb) throw new Error("unit-test: DB must not be touched on this path");
    const u = usersById.get(args.where.id);
    return u ? { ...u } : null;
  },
  update: async (args: { where: { id: string }; data: { sessionsRevokedAt?: Date } }) => {
    const u = usersById.get(args.where.id);
    if (u && args.data.sessionsRevokedAt) u.sessionsRevokedAt = args.data.sessionsRevokedAt;
    return {};
  },
});

// getCachedPlexAllowlist reads the plex instance registry plus each instance's
// connection settings + admin email — all via setting.findUnique ONLY (this
// stub deliberately defines nothing else, so a findMany creeping into that
// module's path fails loudly here). Default: empty map → every key reads null
// → unconfigured → the allowlist answers "no opinion" (fail open). The
// multi-instance membership tests at the bottom seed rows.
let membershipSettings: Record<string, string | undefined> = {};
shadowPrismaModel(prisma, "setting", {
  findUnique: async (args: { where: { key: string } }) => {
    settingReads++;
    const value = membershipSettings[args.where.key];
    return value === undefined ? null : { key: args.where.key, value };
  },
});

// The privilege-change rotation runs inside an interactive $transaction — hand
// the callback a tx facade over the same in-memory state, with failure knobs.
const txStub = {
  // revokeAllUserSessions' User row and push-registration locks, then the push
  // rows registered under the revoked sessions.
  $executeRaw: async () => 0,
  pushSubscription: { deleteMany: async () => ({ count: 0 }) },
  authSession: {
    findUnique: async (args: { where: { sessionId: string } }) =>
      !txRowMissing && sessionRows.has(args.where.sessionId)
        ? { id: `row-${args.where.sessionId}` }
        : null,
    update: async (args: { where: { sessionId: string }; data: { sessionId: string } }) => {
      if (txUpdateGone) {
        // The shape Prisma throws for "record to update not found" — read
        // structurally by isPrismaErrorCode (guardrail 23b).
        throw Object.assign(new Error("unit-test: record to update not found"), {
          name: "PrismaClientKnownRequestError",
          code: "P2025",
        });
      }
      txRenames++;
      // sessionId rotation preserves session identity → carry createdAt forward.
      const born = sessionCreatedAt.get(args.where.sessionId);
      sessionRows.delete(args.where.sessionId);
      sessionCreatedAt.delete(args.where.sessionId);
      sessionRows.add(args.data.sessionId);
      if (born) sessionCreatedAt.set(args.data.sessionId, born);
      const owner = sessionOwner.get(args.where.sessionId);
      if (owner) sessionOwner.set(args.data.sessionId, owner);
      return {};
    },
    // revokeAllUserSessions (the Plex membership revoke): read, then delete.
    findMany: async (args: { where: { userId: string } }) =>
      [...sessionRows].filter((sid) => sessionOwner.get(sid) === args.where.userId).map((sessionId) => ({ id: `row-${sessionId}`, sessionId })),
    deleteMany: async (args: { where: { userId: string } }) => {
      let count = 0;
      for (const sid of [...sessionRows]) {
        if (sessionOwner.get(sid) !== args.where.userId) continue;
        sessionRows.delete(sid);
        count++;
      }
      return { count };
    },
  },
  user: {
    findUnique: async (args: { where: { id: string } }) => {
      const u = usersById.get(args.where.id);
      return u ? { sessionsRevokedAt: u.sessionsRevokedAt } : null;
    },
    update: async (args: { where: { id: string }; data: { sessionsRevokedAt: Date } }) => {
      const u = usersById.get(args.where.id);
      if (u) u.sessionsRevokedAt = args.data.sessionsRevokedAt;
      return {};
    },
  },
};
shadowPrismaClientMethod(prisma, "$transaction", async (fn: (tx: typeof txStub) => Promise<unknown>) => {
  if (txThrows) throw new Error("unit-test: transaction failure");
  return fn(txStub);
});

// ── fixtures ────────────────────────────────────────────────────────────────
let seq = 0;

type MintOpts = {
  role?: string; // claim role; DB mirrors it unless dbRole is set
  dbRole?: string;
  permissions?: string; // decimal claim; DB mirrors it unless dbPermissions is set
  dbPermissions?: bigint;
  provider?: string;
  mediaServer?: string | null; // claim; omitted when undefined
  dbMediaServer?: string | null;
  sessionsRevokedAt?: Date | null;
  passwordChangedAt?: Date | null;
  iat?: number; // absolute seconds; default now
  createdAt?: Date; // AuthSession row birth; default new Date(iat * 1000)
  expiresInSeconds?: number; // JWT exp − iat; default 7200
  expiresAt?: number; // absolute session deadline claim; default iat + 1d
  dbCheckedAt?: number; // absolute; embedded as the fast-path claim when set
  omitSessionId?: boolean;
};

// Mint a REAL signed session JWT with a backing user + AuthSession row.
async function mint(opts: MintOpts = {}): Promise<{
  userId: string;
  sessionId: string;
  token: string;
  iat: number;
  expiresAt: number;
}> {
  seq++;
  const userId = `user-${seq}`;
  const sessionId = `sess-${seq}`;
  const permissions = opts.permissions ?? "0";
  usersById.set(userId, {
    role: opts.dbRole ?? opts.role ?? "USER",
    permissions: opts.dbPermissions ?? BigInt(permissions),
    mediaServer: opts.dbMediaServer ?? null,
    sessionsRevokedAt: opts.sessionsRevokedAt ?? null,
    passwordChangedAt: opts.passwordChangedAt ?? null,
    deactivatedAt: null,
    email: "u@example.com",
    notificationEmail: null,
  });
  sessionRows.add(sessionId);
  sessionOwner.set(sessionId, userId);
  const iat = opts.iat ?? Math.floor(Date.now() / 1000);
  // AuthSession.createdAt defaults to the token's iat, so a token minted with an
  // old iat models an old session (the no-ceiling pin overrides it explicitly).
  sessionCreatedAt.set(sessionId, opts.createdAt ?? new Date(iat * 1000));
  const expiresAt = opts.expiresAt ?? iat + DAY;
  const token = await signSessionJwt(
    {
      id: userId,
      role: opts.role ?? "USER",
      permissions,
      provider: opts.provider ?? "credentials",
      ...(opts.mediaServer !== undefined ? { mediaServer: opts.mediaServer } : {}),
      ...(opts.omitSessionId ? {} : { sessionId }),
      expiresAt,
      ...(typeof opts.dbCheckedAt === "number" ? { dbCheckedAt: opts.dbCheckedAt } : {}),
    } as Omit<SessionClaims, "iat" | "exp">,
    { expiresInSeconds: opts.expiresInSeconds ?? 7_200, iat },
  );
  return { userId, sessionId, token, iat, expiresAt };
}

function decodePayload(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

beforeEach(() => {
  dbReads = 0;
  settingReads = 0;
  throwOnDb = false;
  txRowMissing = false;
  txThrows = false;
  txUpdateGone = false;
  holdAuthSessionRead = null;
  heldReads = 0;
  txRenames = 0;
});

// ── guards ──────────────────────────────────────────────────────────────────

test("a token without a sessionId claim is rejected before any DB read", async () => {
  const { token } = await mint({ omitSessionId: true });
  assert.equal(await verifyAndRefreshSession(token, COOKIE), null);
  assert.equal(dbReads, 0);
});

// ── the dbCheckedAt fast path ───────────────────────────────────────────────

test("a fresh dbCheckedAt skips the DB entirely: throwing stubs, original claims back, no re-sign", async () => {
  const now0 = nowSec();
  const { userId, sessionId, token } = await mint({ dbCheckedAt: now0 - 5 });
  throwOnDb = true; // any model read on this path would reject the whole call
  const result = await verifyAndRefreshSession(token, COOKIE);
  assert.ok(result, "the cached check must be honored without a DB round trip");
  assert.equal(result.claims.id, userId);
  assert.equal(result.claims.sessionId, sessionId);
  assert.equal(result.refreshed, undefined, "the fast path must NOT mint a new token");
  assert.equal(dbReads, 0);
});

test("a stale dbCheckedAt (past the 60s USER window) hits the DB and always re-signs; the fresh token rides the fast path", async () => {
  const now0 = nowSec();
  const { userId, sessionId, token } = await mint({ dbCheckedAt: now0 - 65 });
  const result = await verifyAndRefreshSession(token, COOKIE);
  assert.ok(result);
  assert.ok(dbReads >= 2, "the stale window must force the AuthSession + User reads");
  assert.equal(result.claims.sessionId, sessionId, "no privilege change ⇒ sessionId unrotated");
  // Even with nothing changed, the slow path re-signs so dbCheckedAt advances.
  assert.ok(result.refreshed, "a DB-checked verify must hand back a re-signed token");
  const payload = decodePayload(result.refreshed.token);
  assert.equal(typeof payload.dbCheckedAt, "number");
  assert.ok((payload.dbCheckedAt as number) >= now0 - 2, "dbCheckedAt must be stamped 'now'");
  assert.equal(payload.id, userId);

  // The re-signed token is immediately fast-path eligible: DB unavailable, yet
  // it verifies — this is the optimization keeping the hot path off the DB.
  throwOnDb = true;
  const second = await verifyAndRefreshSession(result.refreshed.token, COOKIE);
  assert.ok(second, "the refreshed token must ride the fast path");
  assert.equal(second.refreshed, undefined);
});

test("the fast window is role-tiered: 30s-old check is fresh for USER but stale for ADMIN and ISSUE_ADMIN", async () => {
  const now0 = nowSec();
  // USER: 30s < 60s window — no DB needed even with throwing stubs.
  const user = await mint({ role: "USER", dbCheckedAt: now0 - 30 });
  throwOnDb = true;
  assert.ok(await verifyAndRefreshSession(user.token, COOKIE), "USER must still be inside the 60s window");
  throwOnDb = false;

  // ADMIN: 30s > 10s window — the DB IS consulted, so a revoked admin session
  // dies within ~10s instead of ~60s (demotions/revocations propagate faster).
  const admin = await mint({ role: "ADMIN", dbCheckedAt: now0 - 30 });
  sessionRows.delete(admin.sessionId);
  assert.equal(
    await verifyAndRefreshSession(admin.token, COOKIE),
    null,
    "a revoked ADMIN session must be caught once the 10s window lapses",
  );

  // ISSUE_ADMIN shares the fast 10s interval.
  const issueAdmin = await mint({ role: "ISSUE_ADMIN", dbCheckedAt: now0 - 30 });
  const before = dbReads;
  const result = await verifyAndRefreshSession(issueAdmin.token, COOKIE);
  assert.ok(result);
  assert.ok(dbReads > before, "ISSUE_ADMIN at 30s must take the slow (DB-checked) path");
});

test("PIN: the fast window follows the PERMISSIONS: a role=USER token holding ADMIN or any management bit rechecks at 10s", async () => {
  // The window used to key on the role label alone, so a USER granted a
  // management bit (a delegate admin) kept a 60s window — and with it the bit,
  // or a revoked session, for up to 60s after an admin took it away.
  const now0 = nowSec();
  for (const [name, bit] of [
    ["MANAGE_USERS", Permission.MANAGE_USERS],
    ["MANAGE_REQUESTS", Permission.MANAGE_REQUESTS],
    ["MANAGE_ISSUES", Permission.MANAGE_ISSUES],
    ["ADMIN", Permission.ADMIN],
  ] as const) {
    const mask = String(PRESETS.USER | bit);
    const revoked = await mint({ role: "USER", permissions: mask, dbCheckedAt: now0 - 30 });
    sessionRows.delete(revoked.sessionId);
    assert.equal(
      await verifyAndRefreshSession(revoked.token, COOKIE),
      null,
      `a revoked role=USER session holding ${name} must be caught once the 10s window lapses`,
    );

    // The finding itself: the admin clears the bit; 30s later the claims the
    // request gates on no longer carry it.
    const demoted = await mint({
      role: "USER",
      permissions: mask,
      dbPermissions: PRESETS.USER,
      dbCheckedAt: now0 - 30,
    });
    const result = await verifyAndRefreshSession(demoted.token, COOKIE);
    assert.ok(result, `the ${name} demotion must still verify, as an ordinary user`);
    assert.equal(
      result.claims.permissions,
      String(PRESETS.USER),
      `a cleared ${name} bit must be gone from the claims 30s after the last DB check`,
    );
  }
});

test("the role label still counts: an ISSUE_ADMIN token whose mask lacks every management bit keeps the 10s window", async () => {
  // requireAuth's role option and the proxy's /api/admin backstop read the
  // label, so keying on permissions must widen the fast window, never narrow it.
  const now0 = nowSec();
  const { sessionId, token } = await mint({
    role: "ISSUE_ADMIN",
    permissions: String(PRESETS.USER),
    dbCheckedAt: now0 - 30,
  });
  sessionRows.delete(sessionId);
  assert.equal(
    await verifyAndRefreshSession(token, COOKIE),
    null,
    "a revoked ISSUE_ADMIN session must be caught at 30s whatever its mask",
  );
});

test("a role=USER token with only non-management bits keeps the 60s window", async () => {
  // Control for the pin above: the fast window is for admin-area capability,
  // not for every non-default grant (auto-approve, on-behalf, quota, 4K, …).
  const now0 = nowSec();
  const mask =
    PRESETS.USER |
    Permission.AUTO_APPROVE |
    Permission.REQUEST_ON_BEHALF |
    Permission.QUOTA_UNLIMITED |
    Permission.REQUEST_4K |
    Permission.REQUEST_ADVANCED |
    Permission.AUTO_REQUEST;
  const { token } = await mint({ role: "USER", permissions: String(mask), dbCheckedAt: now0 - 30 });
  throwOnDb = true;
  assert.ok(await verifyAndRefreshSession(token, COOKIE), "a non-management grant stays inside the 60s window");
  assert.equal(dbReads, 0);
});

test("the cache window is deliberately blind to a revocation — and markSessionForceRevoked closes it on the issuing replica", async () => {
  const now0 = nowSec();
  const { sessionId, token } = await mint({ dbCheckedAt: now0 - 5 });
  sessionRows.delete(sessionId); // "revoke this device" lands on another surface

  // Within the window and unmarked, the replica honors the cached check: the
  // revocation is NOT seen yet (the documented ≤60s propagation trade-off).
  const blind = await verifyAndRefreshSession(token, COOKIE);
  assert.ok(blind, "inside the window an unmarked replica serves the cached validation");
  assert.equal(dbReads, 0);

  // The issuing replica marks the session; the very next verify must bypass
  // the window, hit the DB, and see the deleted row.
  markSessionForceRevoked(sessionId);
  const after = await verifyAndRefreshSession(token, COOKIE);
  assert.equal(after, null, "a locally-marked session must be re-checked and rejected");
  assert.ok(dbReads > 0, "the mark must force the DB read despite the fresh dbCheckedAt");
});

test("a user mark forces every token checked before it, on every presentation, and stops at the token re-signed after it", async () => {
  // markUserForceRevalidate runs after every role/permission edit, and the user
  // usually stays active. The mark used to force EVERY request of theirs to the
  // DB for the life of the process; it now forces only tokens whose last check
  // is not later than the mark. jose reads `new Date()`, so the whole Date class
  // is faked to step the clock past the mark's second.
  const RealDate = Date;
  let fakeNowMs = RealDate.now();
  class FakeDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(fakeNowMs);
      else super(...(args as [number]));
    }
    static now(): number {
      return fakeNowMs;
    }
  }
  globalThis.Date = FakeDate as unknown as DateConstructor;
  try {
    const t0 = Math.floor(fakeNowMs / 1000);
    const { userId, token } = await mint({ dbCheckedAt: t0 - 5 }); // inside the 60s window
    markUserForceRevalidate(userId);

    // The pre-mark token is forced to the DB — and stays forced on a replay.
    const first = await verifyAndRefreshSession(token, COOKIE);
    assert.ok(first?.refreshed);
    assert.ok(dbReads > 0, "the mark must force the DB read despite the fresh dbCheckedAt");
    const readsAfterFirst = dbReads;
    assert.ok(await verifyAndRefreshSession(token, COOKIE));
    assert.ok(dbReads > readsAfterFirst, "a mark is never consumed on read: a replayed pre-mark token goes to the DB again");

    // A token re-signed in the mark's own second may have read the row before
    // the write, so it is still forced (`<=`).
    const sameSecond = first.refreshed.token;
    assert.equal(decodePayload(sameSecond).dbCheckedAt, t0);
    fakeNowMs = (t0 + 2) * 1000;
    const readsBefore = dbReads;
    const second = await verifyAndRefreshSession(sameSecond, COOKIE);
    assert.ok(second?.refreshed);
    assert.ok(dbReads > readsBefore, "a token checked in the mark's second is still forced");

    // The token re-signed after the mark rides the fast path again.
    assert.equal(decodePayload(second.refreshed.token).dbCheckedAt, t0 + 2);
    throwOnDb = true;
    const fast = await verifyAndRefreshSession(second.refreshed.token, COOKIE);
    assert.ok(fast, "a check made after the mark must not be forced again");
    assert.equal(fast.refreshed, undefined, "the fast path does not re-sign");
  } finally {
    globalThis.Date = RealDate;
  }
});

test("a restore's check floor closes the dbCheckedAt window for every cookie, not one user", async () => {
  const now0 = nowSec();
  const { sessionId, token } = await mint({ dbCheckedAt: now0 - 5 });
  sessionRows.delete(sessionId);
  invalidateCachedSessionChecks();
  try {
    const after = await verifyAndRefreshSession(token, COOKIE);
    assert.equal(after, null, "a cookie checked before the restore must be re-read and rejected");
    assert.ok(dbReads > 0, "the floor must force the DB read despite the fresh dbCheckedAt");
  } finally {
    invalidateCachedSessionChecks(0);
  }
});

test("an 8-day-old ADMIN session with a live exp passes the fast path untouched — there is no 7d ceiling", async () => {
  // The ceiling used to fire here off `iat`, with zero DB reads. Guardrail 6c
  // removed it: an admin's session lives to its configured deadline like
  // everyone else's. Mutation-proof both ways — an iat-based re-add rejects
  // this token; a DB-based re-add trips the throwing stubs.
  const now0 = nowSec();
  const { userId, token } = await mint({
    role: "ADMIN",
    iat: now0 - (SEVEN_DAYS + DAY),
    expiresInSeconds: 9 * DAY, // exp still ~a day in the future — JWT verifies
    expiresAt: now0 + DAY,
    dbCheckedAt: now0 - 5, // inside the admin fast window
  });
  throwOnDb = true;
  const result = await verifyAndRefreshSession(token, COOKIE);
  assert.ok(result, "an old-but-unexpired ADMIN token must still ride the fast path");
  assert.equal(result.claims.id, userId);
  assert.equal(dbReads, 0);
});

// ── the session deadline (slow path) — guardrail 6c ─────────────────────────

test("a long-TTL (rememberMe/mobile) token is re-signed out to EXACTLY its sign-in deadline — never clamped to an inactivity window", async () => {
  // This is what makes "remember me" actually last sessionMaxDuration. The
  // re-sign used to clamp exp to min(now + 3600, deadline), so the cookie's
  // Max-Age was ≤1h and any hour-long gap ended the session regardless of the
  // 30-day deadline the settings form promised.
  const now0 = nowSec();
  const { token } = await mint({
    expiresInSeconds: 30 * DAY,
    expiresAt: now0 + 30 * DAY,
  });
  const result = await verifyAndRefreshSession(token, COOKIE);
  assert.ok(result?.refreshed);
  assert.ok(
    Math.abs(result.refreshed.expiresInSeconds - 30 * DAY) <= 2,
    `the re-sign must cover the whole remaining deadline (~${30 * DAY}s), got ${result.refreshed.expiresInSeconds}`,
  );
  const payload = decodePayload(result.refreshed.token);
  assert.ok(
    Math.abs((payload.exp as number) - (now0 + 30 * DAY)) <= 2,
    "the JWT exp must sit at the deadline, not an hour out",
  );
  assert.equal(payload.expiresAt, now0 + 30 * DAY, "the deadline claim itself never moves");
});

test("a token whose JWT exp drifted below its deadline is re-extended back out to the deadline", async () => {
  // A cookie minted by the pre-6c code carries exp ≤ 1h out. Its first
  // DB-checked verify after the upgrade must hand back a token good for the
  // full remaining session, not preserve the short exp.
  const now0 = nowSec();
  const { token } = await mint({
    expiresInSeconds: 1800, // the old inactivity-window exp
    expiresAt: now0 + DAY, // the deadline is a day out
  });
  const result = await verifyAndRefreshSession(token, COOKIE);
  assert.ok(result?.refreshed);
  assert.ok(
    Math.abs(result.refreshed.expiresInSeconds - DAY) <= 2,
    `the remaining life must be pushed back out to the deadline (~${DAY}s), got ${result.refreshed.expiresInSeconds}`,
  );
});

test("the re-sign never reaches past the sign-in session deadline (expiresAt cap)", async () => {
  const now0 = nowSec();
  const { token } = await mint({
    expiresInSeconds: DAY, // exp alone would allow a day
    expiresAt: now0 + 600, // …but the device session deadline is 10 min away
  });
  const result = await verifyAndRefreshSession(token, COOKIE);
  assert.ok(result?.refreshed);
  assert.ok(
    result.refreshed.expiresInSeconds <= 600 && result.refreshed.expiresInSeconds >= 500,
    `the re-sign must cap at the ~600s deadline, got ${result.refreshed.expiresInSeconds}`,
  );
});

test("a session past its expiresAt deadline is rejected for EVERY role, even though the JWT exp is still valid", async () => {
  const now0 = nowSec();
  for (const role of ["USER", "ISSUE_ADMIN", "ADMIN"]) {
    const { token } = await mint({
      role,
      expiresInSeconds: 7_200, // exp two hours out — signature/exp verify fine
      expiresAt: now0 - 10, // …but the sign-in deadline already passed
    });
    assert.equal(await verifyAndRefreshSession(token, COOKIE), null, `${role} must honour the deadline`);
  }
});

test("an IDLE rememberMe session survives a multi-day gap and dies only at its deadline — no inactivity timeout", async () => {
  // The compound outcome the single-step pins above cannot see: a 30-day
  // remember-me session is left alone for days at a time and must still be
  // there, with each DB-checked verify handing back a token good for the
  // whole remaining deadline; one second past the deadline it is gone.
  //
  // jose reads the clock via `new Date()`, not Date.now, so walking a token
  // across days needs the whole Date CLASS faked.
  const RealDate = Date;
  let fakeNowMs = RealDate.now();
  class FakeDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(fakeNowMs);
      else super(...(args as [number]));
    }
    static now(): number {
      return fakeNowMs;
    }
  }
  globalThis.Date = FakeDate as unknown as DateConstructor;
  try {
    const start = Math.floor(fakeNowMs / 1000);
    const deadline = start + 30 * DAY;
    const { token } = await mint({
      iat: start,
      expiresInSeconds: 30 * DAY, // the rememberMe TTL as minted at sign-in
      expiresAt: deadline,
    });

    // Visit at t+2h, t+3d, t+12d, t+29d — gaps far beyond the former 1h window.
    let current = token;
    for (const elapsed of [2 * 3600, 3 * DAY, 12 * DAY, 29 * DAY]) {
      fakeNowMs = (start + elapsed) * 1000;
      const step = await verifyAndRefreshSession(current, COOKIE);
      assert.ok(step?.refreshed, `an idle remember-me session must still verify at t+${elapsed}s`);
      assert.ok(
        Math.abs(step.refreshed.expiresInSeconds - (deadline - (start + elapsed))) <= 2,
        `each DB check must re-sign out to the deadline, at t+${elapsed}s (got ${step.refreshed.expiresInSeconds})`,
      );
      current = step.refreshed.token;
    }

    // …and the deadline keeps its teeth: one second past it the JWT exp (which
    // the re-sign pinned to the deadline) has lapsed, and verifySessionJwt
    // rejects the token outright.
    fakeNowMs = (deadline + 1) * 1000;
    assert.equal(
      await verifyAndRefreshSession(current, COOKIE),
      null,
      "past the sign-in deadline the session must end",
    );
  } finally {
    globalThis.Date = RealDate;
  }
});

test("ADMIN follows the same deadline rule as every other role: re-signed out to the deadline, no exemption, no 7d ceiling", async () => {
  // Admin lifetime used to be governed by a 7d ceiling anchored on the
  // AuthSession row's createdAt (with an iat-based twin on the fast path), and
  // the deadline/slide block was skipped for ADMIN entirely. Guardrail 6c:
  // one rule for everyone. This session was born 8 days ago AND its token's
  // iat is 8 days old, so re-adding either ceiling variant rejects it.
  const now0 = nowSec();
  const { token } = await mint({
    role: "ADMIN",
    iat: now0 - (SEVEN_DAYS + DAY),
    createdAt: new Date((now0 - (SEVEN_DAYS + DAY)) * 1000),
    expiresInSeconds: 9 * DAY,
    expiresAt: now0 + 20 * DAY,
  });
  const result = await verifyAndRefreshSession(token, COOKIE);
  assert.ok(result, "an 8-day-old ADMIN session with a live deadline must survive the slow path");
  assert.ok(dbReads >= 2, "…after the full DB reconciliation");
  assert.ok(result.refreshed);
  assert.ok(
    Math.abs(result.refreshed.expiresInSeconds - 20 * DAY) <= 2,
    `ADMIN must be re-signed out to its deadline (~${20 * DAY}s), got ${result.refreshed.expiresInSeconds}`,
  );
});

test("a NATIVE session (deadline = the never-expires sentinel) re-signs to the sentinel and ends only through revocation", async () => {
  // initializeTokenOnSignIn mints a native (X-Summonarr-Client) session with
  // expiresAt = NEVER_EXPIRES_AT_SEC and exp at the same instant. Nothing
  // time-based may end it: the deadline check passes, the re-sign keeps exp at
  // the sentinel, and a bearer client — which is handed no refreshed token —
  // keeps presenting the original forever. Deleting the AuthSession row (a
  // per-device revoke) is what ends it.
  const now0 = nowSec();
  const { sessionId, token } = await mint({
    expiresInSeconds: NEVER_EXPIRES_AT_SEC - now0,
    expiresAt: NEVER_EXPIRES_AT_SEC,
  });
  const result = await verifyAndRefreshSession(token, BEARER);
  assert.ok(result?.refreshed, "a native session must verify on the slow path");
  assert.ok(
    Math.abs(result.refreshed.expiresInSeconds - (NEVER_EXPIRES_AT_SEC - now0)) <= 2,
    "the re-sign must cover the whole (indefinite) remaining life",
  );
  const payload = decodePayload(result.refreshed.token);
  assert.equal(payload.expiresAt, NEVER_EXPIRES_AT_SEC, "the sentinel deadline is carried forward unchanged");
  assert.ok(
    Math.abs((payload.exp as number) - NEVER_EXPIRES_AT_SEC) <= 2,
    "the re-signed JWT exp sits at the sentinel",
  );

  // The ORIGINAL token (what a bearer client keeps presenting) still verifies
  // on a later slow-path check…
  const again = await verifyAndRefreshSession(token, BEARER);
  assert.ok(again, "the original never-expiring token must keep verifying");

  // …until the device is revoked.
  sessionRows.delete(sessionId);
  assert.equal(await verifyAndRefreshSession(token, BEARER), null, "revocation is the only end of a native session");
});

// ── sessionsRevokedAt / passwordChangedAt cutoffs ───────────────────────────

test("passwordChangedAt cutoff: tokens minted before or in the same second die; a later mint survives", async () => {
  const now0 = nowSec();
  const changedAt = new Date((now0 - 50) * 1000); // cutoff = now0 − 50 exactly

  const before = await mint({ iat: now0 - 100, passwordChangedAt: changedAt });
  assert.equal(
    await verifyAndRefreshSession(before.token, COOKIE),
    null,
    "a token minted before the password change must be rejected",
  );

  const sameSecond = await mint({ iat: now0 - 50, passwordChangedAt: changedAt });
  assert.equal(
    await verifyAndRefreshSession(sameSecond.token, COOKIE),
    null,
    "iat == cutoff must be rejected (the deliberately inclusive <=)",
  );

  const after = await mint({ iat: now0 - 49, passwordChangedAt: changedAt });
  const result = await verifyAndRefreshSession(after.token, COOKIE);
  assert.ok(result, "iat == cutoff + 1 is the smallest accepted iat");
  assert.equal(result.claims.id, after.userId);
});

test("the cutoff is max(sessionsRevokedAt, passwordChangedAt) — a newer password change catches tokens an older revoke missed", async () => {
  const now0 = nowSec();
  const revokedAt = new Date((now0 - 500) * 1000); // old revoke-all
  const changedAt = new Date((now0 - 50) * 1000); // newer password change

  // iat = now0−100: strictly after the revoke cutoff (would survive it alone),
  // but at/below the password cutoff — max() must reject it.
  const caught = await mint({
    iat: now0 - 100,
    sessionsRevokedAt: revokedAt,
    passwordChangedAt: changedAt,
  });
  assert.equal(await verifyAndRefreshSession(caught.token, COOKIE), null);

  // Control: minted after BOTH cutoffs → accepted.
  const fresh = await mint({
    iat: now0 - 49,
    sessionsRevokedAt: revokedAt,
    passwordChangedAt: changedAt,
  });
  assert.ok(await verifyAndRefreshSession(fresh.token, COOKIE));
});

// ── privilege-change rotation (the permissions leg + failure modes) ─────────

test("a permissions-only change (same role) rotates the sessionId and propagates the new mask", async () => {
  // The DB mask moved 0 → 8 (MANAGE_ISSUES) after sign-in; the role did not
  // change. Rotation must fire exactly as for a role change: new sessionId and
  // BOTH the returned claims and the re-signed token carrying the DB mask (a
  // leaked pre-grant token must not replay) — and NO per-user cutoff, which
  // would sign out the user's other devices.
  const { userId, sessionId, token } = await mint({
    role: "USER",
    permissions: "0",
    dbPermissions: 8n,
  });
  const result = await verifyAndRefreshSession(token, COOKIE);
  assert.ok(result, "the permissions change must not reject the live session");
  assert.equal(result.claims.role, "USER");
  assert.equal(result.claims.permissions, "8", "the claims must carry the DB mask");
  assert.notEqual(result.claims.sessionId, sessionId, "a privilege change must rotate the sessionId");
  assert.ok(result.refreshed);
  const payload = decodePayload(result.refreshed.token);
  assert.equal(payload.sessionId, result.claims.sessionId);
  assert.equal(payload.permissions, "8");
  assert.equal(
    usersById.get(userId)?.sessionsRevokedAt,
    null,
    "rotation must not stamp the per-user cutoff — the renamed row already kills the old token",
  );
  assert.ok(sessionRows.has(result.claims.sessionId as string), "the AuthSession row follows the new id");
  assert.ok(!sessionRows.has(sessionId), "the old sessionId row must be gone");
});

test("after a rotation, a copy of the OLD token riding a fresh dbCheckedAt is sent to the DB and dies — no fast-path grace", async () => {
  // A stolen copy of the pre-change cookie, re-signed moments ago, carries a
  // fresh dbCheckedAt and would ride the fast path with its stale privileges for
  // the rest of the window. The rotation marks the old sessionId, so the next
  // presentation goes to the DB, finds the renamed row gone, and is refused.
  const { userId, sessionId, token, iat, expiresAt } = await mint({ role: "USER", permissions: "0", dbPermissions: 8n });
  const rotated = await verifyAndRefreshSession(token, COOKIE);
  assert.ok(rotated);
  assert.notEqual(rotated.claims.sessionId, sessionId);
  const staleCopy = await signSessionJwt(
    {
      id: userId, role: "USER", permissions: "0", provider: "credentials", sessionId, expiresAt,
      dbCheckedAt: nowSec(),
    } as Omit<SessionClaims, "iat" | "exp">,
    { expiresInSeconds: 7_200, iat },
  );
  assert.equal(await verifyAndRefreshSession(staleCopy, COOKIE), null);
});

test("a rotation whose session row is gone fails CLOSED: missing row mid-transaction and a P2025 rename both yield null", async () => {
  // The rotation is the security response to a privilege change — if the row
  // it renames is gone, the session was revoked and the request is refused.
  txRowMissing = true;
  const lostRow = await mint({ role: "USER", permissions: "0", dbPermissions: 8n });
  assert.equal(
    await verifyAndRefreshSession(lostRow.token, COOKIE),
    null,
    "the row vanishing inside the tx must reject the request",
  );

  txRowMissing = false;
  txUpdateGone = true;
  const raced = await mint({ role: "USER", permissions: "0", dbPermissions: 8n });
  assert.equal(
    await verifyAndRefreshSession(raced.token, COOKIE),
    null,
    "a row deleted between the read and the rename (P2025) is the same answer: gone",
  );
});

test("a rotation transaction that FAILS (not a missing row) throws — never a sign-out, never a stale session", async () => {
  // A pool timeout during the rotation is an outage, not a revocation: the
  // throw reaches the proxy, which answers 503 + Retry-After instead of a
  // 401 / redirect to /login. Swallowed into null, it signed the user out.
  txThrows = true;
  const txFail = await mint({ role: "USER", permissions: "0", dbPermissions: 8n });
  await assert.rejects(
    verifyAndRefreshSession(txFail.token, COOKIE),
    /unit-test: transaction failure/,
    "a thrown transaction must propagate to the caller",
  );
  assert.equal(txRenames, 0, "nothing was renamed");

  // The session itself is untouched: once the DB answers, the same token
  // rotates normally (the coalesced failure is not cached).
  txThrows = false;
  const recovered = await verifyAndRefreshSession(txFail.token, COOKIE);
  assert.ok(recovered, "the session must survive the outage");
  assert.notEqual(recovered.claims.sessionId, txFail.sessionId, "and rotate once the DB is back");
});

// ── the sibling race: N in-flight verifies of ONE stale token ───────────────

// jose's signature check resolves off the event loop, so two verifies of one
// token reach the slow path on different macrotasks. Releasing the held read
// after only the first arrived lets it run its whole (in-memory,
// microtask-only) slow path before the second even starts — the sequential
// case, not the race. Spin until `expected` reads are parked, then give the
// event loop a few more turns so a sibling that JOINS an in-flight execution
// (and therefore never reaches the read itself) has finished its JWT verify.
async function parked(expected: number): Promise<void> {
  for (let i = 0; i < 1_000 && heldReads < expected; i++) {
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(heldReads, expected, `${expected} verify(ies) must be parked on the held read`);
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 2));
}

test("concurrent slow-path verifies of the same token share ONE rotation — every sibling gets the same rotated session, none fails closed", async () => {
  // A page's burst of fetches carries one cookie past its dbCheckedAt window
  // while a privilege change is pending. Un-coalesced, the first sibling to
  // commit renames the row and the rest hit a missing row inside their own tx
  // → null → a 401 (or a cookie-clearing /login redirect on a document
  // navigation that undoes the winner's Set-Cookie). Both must succeed with
  // the SAME rotated sessionId and the rotation must land exactly once.
  const { sessionId, token } = await mint({ role: "USER", permissions: "0", dbPermissions: 8n });
  let release!: () => void;
  holdAuthSessionRead = new Promise<void>((resolve) => { release = resolve; });
  const a = verifyAndRefreshSession(token, COOKIE);
  const b = verifyAndRefreshSession(token, COOKIE);
  await parked(1); // coalesced: only ONE read is ever issued; the twin joins it
  release();
  const [ra, rb] = await Promise.all([a, b]);
  assert.ok(ra, "the first sibling must survive the rotation");
  assert.ok(rb, "the second sibling must NOT fail closed behind its twin's rotation");
  assert.notEqual(ra.claims.sessionId, sessionId, "the privilege change still rotates");
  assert.equal(rb.claims.sessionId, ra.claims.sessionId, "both siblings must carry the same rotated sessionId");
  assert.equal(rb.refreshed?.token, ra.refreshed?.token, "both siblings must be handed the same refreshed token");
  assert.equal(txRenames, 1, "the rotation transaction must run exactly once for the in-flight token");
  assert.ok(!sessionRows.has(sessionId), "the old sessionId row must be gone");
});

test("a rotating and a NON-rotating verify of the same token in flight together do NOT share a result", async () => {
  // session-server.ts verifies with allowRotation:false (a server component
  // cannot deliver a replacement cookie). Sharing that execution with the
  // proxy's rotating verify would hand one side the wrong token shape, so the
  // coalescing key must carry the mode: the proxy sees the rotated id, the
  // server component sees the ORIGINAL id (with the fresh privileges), and the
  // single rotation is still the proxy's.
  const { sessionId, token } = await mint({ role: "USER", permissions: "0", dbPermissions: 8n });
  let release!: () => void;
  holdAuthSessionRead = new Promise<void>((resolve) => { release = resolve; });
  const rotating = verifyAndRefreshSession(token, COOKIE);
  const reading = verifyAndRefreshSession(token, { ...COOKIE, allowRotation: false });
  await parked(2); // different modes ⇒ two independent reads, both parked
  release();
  const [rr, rn] = await Promise.all([rotating, reading]);
  assert.ok(rr, "rotating must resolve for a live session");
  assert.ok(rn, "non-rotating must resolve for a live session");
  assert.notEqual(rr.claims.sessionId, sessionId, "the rotating caller gets the rotated id");
  assert.equal(rn.claims.sessionId, sessionId, "the non-rotating caller keeps the original id");
  assert.equal(rn.claims.permissions, "8", "the non-rotating caller still sees the fresh privileges");
  assert.notEqual(rn.refreshed?.token, rr.refreshed?.token, "the two modes must not share one refreshed token");
  assert.equal(txRenames, 1, "only the rotating caller rotates");
});

// ── mediaServer refresh + the plex membership hook ──────────────────────────

test("credentials sessions refresh mediaServer from the DB in both directions", async () => {
  // Claim says "plex", the DB link was removed → the claim must be cleared.
  const cleared = await mint({ mediaServer: "plex", dbMediaServer: null });
  const clearedResult = await verifyAndRefreshSession(cleared.token, COOKIE);
  assert.ok(clearedResult?.refreshed);
  assert.equal(clearedResult.claims.mediaServer, null);
  assert.equal(decodePayload(clearedResult.refreshed.token).mediaServer, null);

  // No claim, the DB gained a link → the claim must pick it up.
  const gained = await mint({ dbMediaServer: "jellyfin" });
  const gainedResult = await verifyAndRefreshSession(gained.token, COOKIE);
  assert.ok(gainedResult);
  assert.equal(gainedResult.claims.mediaServer, "jellyfin");
});

test("jellyfin-provider sessions keep the mediaServer pinned at sign-in, ignoring the DB", async () => {
  // plex / jellyfin / jellyfin-quickconnect providers pin mediaServer at
  // sign-in; only credentials/oidc tokens track the DB column.
  const { token } = await mint({
    provider: "jellyfin",
    mediaServer: "jellyfin",
    dbMediaServer: "plex",
  });
  const result = await verifyAndRefreshSession(token, COOKIE);
  assert.ok(result);
  assert.equal(result.claims.mediaServer, "jellyfin");
});

test("a plex-provider session fails OPEN when membership can't be determined (unconfigured plex settings)", async () => {
  // getCachedPlexAllowlist returns null with nothing configured ("no
  // opinion"); the caller must NOT lock the user out — an unreachable or
  // unconfigured plex.tv must never mass-revoke sessions. The throwing fetch
  // stub proves no network is attempted on this path.
  const { userId, token } = await mint({
    provider: "plex",
    role: "USER",
    mediaServer: "plex",
    dbMediaServer: "plex",
  });
  const result = await verifyAndRefreshSession(token, COOKIE);
  assert.ok(result, "an indeterminate allowlist must fail open");
  assert.equal(result.claims.id, userId);
  assert.ok(settingReads > 0, "the membership hook must actually have been consulted");
});

// ── multi-instance membership, through the REAL plex-membership module ──────
// These run AFTER the fail-open test above, whose attempt left the DEFAULT
// instance's slug state cold + unconfigured — so the default is skipped here
// whether or not its 5-min retry backoff has lapsed (its connection keys are
// never seeded). Each test registers its own named instance: the registry is
// re-read per call and a fresh slug starts cold, which is what lets one
// order-dependent module cache serve two different fixtures.

const AWAY_URL = "http://203.0.113.50:32400"; // IP literals: no DNS hop for /identity
const ROAM_URL = "http://203.0.113.60:32400";

// Minimal scripted fetch for one Plex server: its /identity hop plus the
// plex.tv/api/users XML listing `friendEmails` as shared on `machine` (the
// same two hops getPlexFriendEmails really makes — see plex-membership.test).
function plexFixtureFetch(serverUrl: string, machine: string, friendEmails: string[]): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith(`${serverUrl}/identity`)) {
      return new Response(JSON.stringify({ MediaContainer: { machineIdentifier: machine } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.startsWith("https://plex.tv/api/users")) {
      const blocks = friendEmails
        .map(
          (email, i) =>
            `<User id="${i + 1}" title="u${i + 1}" email="${email}">` +
            `<Server id="${i + 1}" machineIdentifier="${machine}"/></User>`,
        )
        .join("");
      return new Response(
        `<?xml version="1.0"?><MediaContainer size="${friendEmails.length}">${blocks}</MediaContainer>`,
        { status: 200, headers: { "content-type": "application/xml" } },
      );
    }
    // The server owner's own account (the admin token's), which both
    // membership gates also admit by its plex.tv account id.
    if (url.startsWith("https://plex.tv/api/v2/user")) {
      return new Response(JSON.stringify({ id: 900001, email: "owner@example.com", username: "owner" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`unexpected fetch to ${url}`);
  }) as typeof fetch;
}

test("membership TEETH: a plex USER shared on NO instance is revoked on the slow path (all devices)", async (t) => {
  const throwingFetch = globalThis.fetch;
  membershipSettings = {
    plexInstances: JSON.stringify([{ slug: "away", name: "Away" }]),
    plexAwayServerUrl: AWAY_URL,
    plexAwayAdminToken: "away-admin-token",
  };
  // The "away" instance shares with other@example.com only — never with the
  // minted user's u@example.com.
  globalThis.fetch = plexFixtureFetch(AWAY_URL, "machine-away", ["other@example.com"]);
  t.after(() => {
    globalThis.fetch = throwingFetch;
    membershipSettings = {};
  });

  const { userId, sessionId, token } = await mint({ provider: "plex", role: "USER" });
  // A second device of the same account (a native app): its row must go too.
  sessionRows.add("sess-teeth-phone");
  sessionOwner.set("sess-teeth-phone", userId);
  assert.equal(
    await verifyAndRefreshSession(token, COOKIE),
    null,
    "an email absent from every instance's set must be rejected",
  );
  // The revoke firing also proves the allowlist was a real set (a poisoned /
  // unconfigured null would have failed open instead).
  assert.ok(
    usersById.get(userId)?.sessionsRevokedAt instanceof Date,
    "the recheck must revoke ALL the user's sessions by advancing sessionsRevokedAt",
  );
  // Every device's row is deleted, not only the cutoff stamped — a row left
  // behind stays listed as a live device (a native one forever).
  assert.ok(!sessionRows.has(sessionId), "this session's row is deleted");
  assert.ok(!sessionRows.has("sess-teeth-phone"), "every other device's row is deleted");
  assert.equal(shouldForceDbCheck(userId, "any-session"), true, "the user is sent to the DB check on this process");
});

test("a plex account holding the ADMIN permission BIT (role USER) is exempt from the membership recheck", async (t) => {
  // Admin is "the ADMIN role OR the ADMIN bit" everywhere (isAdminTarget); a
  // role-only exemption revoked every device of a bit-holding operator whose
  // email didn't match the server's share list. Same fixture as the TEETH
  // test above, which revokes a plain USER on it.
  const throwingFetch = globalThis.fetch;
  membershipSettings = {
    plexInstances: JSON.stringify([{ slug: "away", name: "Away" }]),
    plexAwayServerUrl: AWAY_URL,
    plexAwayAdminToken: "away-admin-token",
  };
  globalThis.fetch = plexFixtureFetch(AWAY_URL, "machine-away", ["other@example.com"]);
  t.after(() => {
    globalThis.fetch = throwingFetch;
    membershipSettings = {};
  });

  const { userId, token } = await mint({ provider: "plex", role: "USER", permissions: "1" });
  const result = await verifyAndRefreshSession(token, COOKIE);
  assert.ok(result, "an ADMIN-bit holder must not be revoked by the membership recheck");
  assert.equal(usersById.get(userId)?.sessionsRevokedAt, null, "no revocation may be written");
});

test("ACCEPTED TRADE-OFF: membership on ANY instance keeps a plex session — even when the sign-in-era server dropped the user", async (t) => {
  // The allowlist is a UNION and a session doesn't record which server it was
  // signed in against. Stand-ins: "away" (the sign-in-era server) still holds
  // its TTL-fresh cached set from the test above, WITHOUT u@example.com; the
  // new "roam" instance shares with u. Union ∋ u ⇒ the session survives. If
  // the union ever narrowed to the sign-in-era instance (or dropped a sibling
  // instance's contribution), this user would be mass-revoked here.
  const throwingFetch = globalThis.fetch;
  membershipSettings = {
    plexInstances: JSON.stringify([
      { slug: "away", name: "Away" },
      { slug: "roam", name: "Roam" },
    ]),
    plexAwayServerUrl: AWAY_URL,
    plexAwayAdminToken: "away-admin-token",
    plexRoamServerUrl: ROAM_URL,
    plexRoamAdminToken: "roam-admin-token",
  };
  // Only roam's hops are scripted: away is inside its 30-min TTL and must not
  // refetch (an attempted away fetch would throw → poison → a vacuous
  // fail-open pass, which the no-warn assertion below rules out).
  globalThis.fetch = plexFixtureFetch(ROAM_URL, "machine-roam", ["u@example.com", "other@example.com"]);
  t.after(() => {
    globalThis.fetch = throwingFetch;
    membershipSettings = {};
  });

  const warnsBefore = warns.length;
  const { userId, token } = await mint({ provider: "plex", role: "USER" });
  const result = await verifyAndRefreshSession(token, COOKIE);
  assert.ok(result, "membership on a sibling instance must keep the session alive");
  assert.equal(result.claims.id, userId);
  assert.equal(
    usersById.get(userId)?.sessionsRevokedAt,
    null,
    "no revocation may be written when any instance still shares with the user",
  );
  assert.equal(
    warns.slice(warnsBefore).filter((w) => w.includes("[plex-membership]")).length,
    0,
    "no instance fetch may have failed — the survival must come from the union, not a poisoned fail-open",
  );
});

// ── a cached miss is confirmed before it revokes ────────────────────────────
// One more named instance ("late"), continuing the same module cache. Sign-in
// asks plex.tv live, so a member shared after the cached set was fetched holds
// a valid new session while the cached set still excludes them.
const LATE_URL = "http://203.0.113.80:32400";
const lateSettings = () => ({
  plexInstances: JSON.stringify([{ slug: "late", name: "Late" }]),
  plexLateServerUrl: LATE_URL,
  plexLateAdminToken: "late-admin-token",
});
// plexFixtureFetch, counting the plex.tv membership reads it serves.
function countingPlexFetch(friends: () => string[] | "outage"): { fetch: typeof fetch; reads: () => number } {
  let reads = 0;
  const impl = (async (input: RequestInfo | URL) => {
    const list = friends();
    if (String(input).startsWith("https://plex.tv/api/users")) {
      reads++;
      if (list === "outage") return new Response("outage", { status: 503 });
    }
    return plexFixtureFetch(LATE_URL, "machine-late", list === "outage" ? [] : list)(input);
  }) as typeof fetch;
  return { fetch: impl, reads: () => reads };
}

test("a member shared AFTER the cached set was fetched keeps the session they just signed in to", async (t) => {
  const throwingFetch = globalThis.fetch;
  const realNow = Date.now;
  let friends: string[] | "outage" = ["other@example.com"];
  const plexTv = countingPlexFetch(() => friends);
  membershipSettings = lateSettings();
  globalThis.fetch = plexTv.fetch;
  t.after(() => {
    globalThis.fetch = throwingFetch;
    Date.now = realNow;
    membershipSettings = {};
  });

  // Warm the cache while u@example.com is NOT shared.
  const { getCachedPlexAllowlist } = await import("../src/lib/plex-membership.ts");
  const warm = await getCachedPlexAllowlist();
  assert.ok(warm && !warm.emails.has("u@example.com"));
  assert.equal(plexTv.reads(), 1);

  // The admin shares the library; the friend signs in two minutes later.
  friends = ["other@example.com", "u@example.com"];
  const signedInAt = realNow() + 2 * 60_000;
  Date.now = () => signedInAt;
  const first = await mint({ provider: "plex", role: "USER", createdAt: new Date(signedInAt) });
  const second = await mint({ provider: "plex", role: "USER", createdAt: new Date(signedInAt) });
  Date.now = () => signedInAt + 1_000;

  const result = await verifyAndRefreshSession(first.token, COOKIE);
  assert.ok(result, "the stale cached set must not sign a just-shared member out");
  assert.equal(usersById.get(first.userId)?.sessionsRevokedAt, null, "no revocation may be written");
  assert.equal(plexTv.reads(), 2, "the miss was confirmed with exactly one fresh plex.tv read");

  // The confirmed set is now the cached one: no further plex.tv traffic.
  assert.ok(await verifyAndRefreshSession(second.token, COOKIE));
  assert.equal(plexTv.reads(), 2);
});

test("a member really unshared is still revoked — by the FRESH read, at most one per minute per instance", async (t) => {
  const throwingFetch = globalThis.fetch;
  const realNow = Date.now;
  const friends: string[] | "outage" = ["other@example.com"]; // u@example.com has been unshared
  const plexTv = countingPlexFetch(() => friends);
  membershipSettings = lateSettings();
  globalThis.fetch = plexTv.fetch;
  t.after(() => {
    globalThis.fetch = throwingFetch;
    Date.now = realNow;
    membershipSettings = {};
  });

  // Sessions from before the unshare; the cached set (from the test above,
  // still holding u) is past its TTL by the time they are checked.
  const a = await mint({ provider: "plex", role: "USER" });
  const b = await mint({ provider: "plex", role: "USER" });
  const c = await mint({ provider: "plex", role: "USER" });
  const later = realNow() + 40 * 60_000;
  Date.now = () => later;

  // First check past the TTL: the stale set (with u) is served, refresh runs.
  assert.ok(await verifyAndRefreshSession(a.token, COOKIE), "served stale — still a member by the last-known set");
  for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
  assert.equal(plexTv.reads(), 1, "one background refresh");

  // The refreshed set excludes u and was read after these sessions' sign-in and
  // within the window: it IS the confirmation — revoked with no extra read.
  assert.equal(await verifyAndRefreshSession(b.token, COOKIE), null);
  assert.ok(usersById.get(b.userId)?.sessionsRevokedAt instanceof Date);
  assert.equal(plexTv.reads(), 1);

  // Two minutes on, the set is no longer recent enough to revoke on its own:
  // exactly one fresh read confirms the miss.
  Date.now = () => later + 2 * 60_000;
  assert.equal(await verifyAndRefreshSession(c.token, COOKIE), null);
  assert.ok(usersById.get(c.userId)?.sessionsRevokedAt instanceof Date);
  assert.equal(plexTv.reads(), 2);
});

test("a miss plex.tv cannot confirm: a session newer than the cached set fails OPEN with no retry; an older one is still revoked by the last-known set", async (t) => {
  const throwingFetch = globalThis.fetch;
  const realNow = Date.now;
  const plexTv = countingPlexFetch(() => "outage");
  membershipSettings = lateSettings();
  globalThis.fetch = plexTv.fetch;
  t.after(() => {
    globalThis.fetch = throwingFetch;
    Date.now = realNow;
    membershipSettings = {};
  });

  const later = realNow() + 50 * 60_000; // the cached set (without u, read ~8 minutes earlier) is inside its TTL
  // Signed in AFTER the cached set was read and before plex.tv went away: the
  // set may predate their share, and nothing newer can be read.
  const a = await mint({ provider: "plex", role: "USER", createdAt: new Date(later - 60_000) });
  const b = await mint({ provider: "plex", role: "USER", createdAt: new Date(later - 60_000) });
  // Signed in BEFORE the cached set was read: that set already answers for it.
  const old = await mint({ provider: "plex", role: "USER" });
  Date.now = () => later;

  assert.ok(await verifyAndRefreshSession(a.token, COOKIE), "an unconfirmed miss must not revoke");
  assert.equal(usersById.get(a.userId)?.sessionsRevokedAt, null);
  assert.equal(plexTv.reads(), 1);
  // Two minutes on — past the confirm window, inside the failed read's backoff.
  Date.now = () => later + 2 * 60_000;
  assert.ok(await verifyAndRefreshSession(b.token, COOKIE));
  assert.equal(usersById.get(b.userId)?.sessionsRevokedAt, null);
  assert.equal(plexTv.reads(), 1, "a failed read arms the retry backoff — no second plex.tv call");

  assert.equal(
    await verifyAndRefreshSession(old.token, COOKIE),
    null,
    "an outage must not switch the lockout off: the last-known set was read after this sign-in",
  );
  assert.ok(usersById.get(old.userId)?.sessionsRevokedAt instanceof Date);
  assert.equal(plexTv.reads(), 1);
});

test("resignLifetimeSeconds: the deadline decides; a legacy token without one keeps its own exp as a hard ceiling", async () => {
  const { resignLifetimeSeconds } = await import("../src/lib/session-refresh.ts");
  const now = 1_000_000;
  assert.equal(resignLifetimeSeconds({ expiresAt: now + 600, exp: now + 30 }, now), 600);
  assert.equal(resignLifetimeSeconds({ expiresAt: now, exp: now + 30 }, now), null);
  // No deadline claim: the remaining exp, never extended — a token with 10s
  // left is re-signed with 10s, not lifted back up to a floor.
  assert.equal(resignLifetimeSeconds({ exp: now + 10 }, now), 10);
  assert.equal(resignLifetimeSeconds({ exp: now }, now), null);
  // Neither claim: an hour, which the next re-sign then treats as its ceiling.
  assert.equal(resignLifetimeSeconds({}, now), 3600);
});

test("a legacy token without a deadline claim is re-signed with its remaining exp, never more", async () => {
  const { userId, sessionId } = await mint();
  const token = await signSessionJwt(
    { id: userId, role: "USER", permissions: "0", provider: "credentials", sessionId } as Omit<SessionClaims, "iat" | "exp">,
    { expiresInSeconds: 20 },
  );
  const result = await verifyAndRefreshSession(token, COOKIE);
  assert.ok(result?.refreshed);
  assert.ok(result.refreshed.expiresInSeconds <= 20, `got ${result.refreshed.expiresInSeconds}`);
  const exp = decodePayload(result.refreshed.token).exp as number;
  assert.ok(exp <= nowSec() + 20);
});
