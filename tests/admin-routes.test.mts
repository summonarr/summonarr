// Route-level unit tests for the destructive ADMIN handlers that shipped the
// guardrail-26 / guardrail-27 / guardrail-28 regressions. This file invokes the
// exported route handlers directly with constructed NextRequests + a REAL signed
// admin session, and pins the exact post-mutation contracts CLAUDE.md enumerates.
// Division of labour with the leaf-module suites (owned elsewhere, NOT re-pinned):
//   - tests/audit.test.mts OWNS logAudit-vs-logAuditOrFail semantics (swallow vs
//     propagate, field mapping). Here we pin which VARIANT each route chose.
//   - tests/account-lifecycle.test.mts OWNS deactivateUserInTx/purgeUserDataInTx's
//     write sets + the last-admin CAS. Here we pin the ROUTES' wiring of them (run
//     inside a $transaction, LastAdminError → 400, disable is reversible and the
//     purge is gated on the account already being disabled).
//   - tests/session-revocation.test.mts OWNS the force-revoke ledger Set. Here we
//     pin the revoke ROUTE's ordering (mark lands only after the DB write commits).
//   - tests/api-auth.test.mts OWNS the withAuth/withAdmin/withPermission wrapper
//     matrix. Here we spot-check that the gate fronts these specific routes.
//
// THE HEADLINE — GUARDRAIL 26. Each of user-delete, role-change, play-history
// delete, cache clear, Plex terminate, and Jellyfin terminate calls the SWALLOWING `logAudit`
// AFTER its mutation has committed (a bare `void logAudit(...)`), NOT
// `logAuditOrFail`. We pin it behaviorally: with the audit write STUBBED TO THROW
// (auditLog.create rejects), the destructive op STILL returns success (200/204),
// the mutation is recorded as having happened, and the `[audit] Failed to write
// audit log:` swallow line is logged. Had the route used `await logAuditOrFail`,
// the throw would propagate and the handler would reject / 500 — so "returns
// success AND the swallow line fired" is the exact discriminator between the two
// variants. The regression that shipped was a 500 on a successful destructive op,
// whose retry then 404s with no audit trail or applies (and audits) twice.
//   DB-restore (/api/admin/backup/db-import) is a 6th guardrail-26 route but its
// success path runs processBackupImport (PBKDF2(600k) decrypt + a destructive
// TRUNCATE+INSERT transaction), which can't be reached without a real encrypted
// blob + BACKUP_DB_PASSWORD + a live DB, and processBackupImport is a named ESM
// import this loader can't stub. We cover its pre-import GATING instead (authz +
// the 503 config gates) and SKIP the audit-throw assertion.
//
// GUARDRAIL 27. The session-revoke route calls revokeSessionById /
// revokeAllUserSessions (auth.ts), which mark the in-memory force-revoke ledger
// only AFTER the $transaction commits. With the DB delete stubbed to throw, the
// route surfaces the failure (rejects) AND leaves NO phantom mark (shouldForceDbCheck
// stays false) — pinned via the throwing stub + the ledger read.
//
// GUARDRAIL 28 (+ 33). Admin user-delete only DISABLES the account and leaves the
// MediaServerUser link alone. Only the separate purge unlinks it (updateMany
// userId→null). The fake tx's mediaServerUser.deleteMany throws, so a green
// purge proves the link was cut by an unlink, never a hard delete that would
// take play history with it.
//
// No DB, no network, no DNS: globalThis.prisma is a recording fake seeded BEFORE
// the module graph loads (the sync-routes.test.mts idiom), fetch is scripted per
// test, and the Plex/Jellyfin server URLs are RFC1918 IP literals so
// safeFetchAdminConfigured's SSRF stack short-circuits on isIP with no lookup.
// Admin sessions are REAL jose JWTs over in-memory AuthSession/User rows; claims
// mirror the rows so the privilege-rotation path never fires.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32); // prisma.ts pulls in token-crypto at load
process.env.NEXTAUTH_SECRET = "admin-routes-test-secret-0123456789abcdef";
process.env.AUTH_URL = "http://localhost:3000"; // unprefixed cookie name + trusted origin
process.env.TRUST_PROXY = "true"; // silence rate-limit's module-load warning

// ── console capture (guardrail 7: warn/error only; the swallow logs on error) ─
const warns: string[] = [];
const errors: string[] = [];
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

// ── scripted fetch (terminate routes only) ──────────────────────────────────
type FetchCall = { url: URL; method: string };
const fetchCalls: FetchCall[] = [];
let respond: (url: URL) => Response | Promise<Response> = (url) => {
  throw new Error(`unexpected fetch ${url} — script a responder for this test`);
};
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  fetchCalls.push({ url, method: init?.method ?? "GET" });
  return respond(url);
}) as typeof fetch;

const okJson = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// ── recording fake prisma (seeded on globalThis before the module graph) ─────
type DbUser = {
  id: string; role: string; permissions: bigint; name: string | null; email: string | null;
  mediaServer: string | null; notificationEmail: string | null;
  sessionsRevokedAt: Date | null; passwordChangedAt: Date | null; deactivatedAt: Date | null;
  purgedAt: Date | null;
  // The delegate subset rule reads the CALLER's own grants/cap off its row.
  maxContentRating?: string | null; instanceGrants?: unknown; mediaServerGrants?: unknown;
};
type AuthRow = { userId: string; deviceLabel: string | null; createdAt: Date };

const usersById = new Map<string, DbUser>();
const authSessionsById = new Map<string, AuthRow>();
function txSessionKey(where: { sessionId?: string; id?: string }): string {
  if (where.sessionId !== undefined) return where.sessionId;
  return where.id?.startsWith("row-") ? where.id.slice(4) : "";
}
const settings = new Map<string, string>();
const playHistoryById = new Map<string, Record<string, unknown>>();
type ServerUserRow = {
  id: string; source: string; username: string; active: boolean;
  isServerAdmin: boolean; userId: string | null; manualUserLink: boolean;
};
const serverUsersById = new Map<string, ServerUserRow>();
const trashAppsById = new Map<string, { id: string; trashSpec: { trashId: string; kind: string } }>();

// Per-test knobs, reset in beforeEach.
let auditThrows = false;
let casRows = 1; // rows the in-tx CAS ($executeRaw) reports affected
let txAuthDeleteThrows = false; // simulate the AuthSession DB delete failing (guardrail 27)
// Runs inside the in-tx $executeRawUnsafe (the advisory lock), i.e. between a
// route's first read and its locked re-read.
let onTxLock: ((sql: string) => void) | null = null;
let counts = { requests: 0, issues: 0, votes: 0 };
let tmdbDeleteCount = 3;
// The derived tables a TMDB/ratings reset also has to reach.
let coreDeleteCount = 0;
let edgeDeleteCount = 0;
let verdictResetCount = 0;
let trashDeleteCount = 1;
// Thrown by the top-level user.update — a row deleted between a branch's read
// and its write.
let topUserUpdateError: unknown = null;

// Audit surface: attempts are recorded even on throw (proves logAudit was
// invoked); committed rows only land in auditRows (proves the write succeeded).
const auditAttempts: Array<Record<string, unknown>> = [];
const auditRows: Array<Record<string, unknown>> = [];

// Every op the in-tx callback issues, in order — lets us pin the anonymize write
// shape + the guardrail-28 "unlink, never hard-delete" property.
type TxOp = { op: string; args?: unknown };
let txOps: TxOp[] = [];
// Options passed to each interactive $transaction, in call order.
let txOptsSeen: Array<{ timeout?: number } | undefined> = [];

function makeTx() {
  const rec = (op: string) => (args?: unknown) => { txOps.push({ op, args }); return Promise.resolve({ count: 0 }); };
  return {
    $executeRawUnsafe: async (sql: string) => {
      txOps.push({ op: "$executeRawUnsafe", args: sql });
      // Lets a test land a concurrent write while this request waits for the lock.
      onTxLock?.(sql);
      return 0;
    },
    // Tagged-template form: strings array + interpolated bind values. Both the
    // role-change CAS and anonymize's last-admin CAS read the row count back.
    $executeRaw: async (strings: TemplateStringsArray | { text: string }, ...values: unknown[]) => {
      // A single Prisma.sql object: the grant edits' advisory lock.
      if (!Array.isArray(strings)) {
        txOps.push({ op: "$executeRaw", args: { sql: (strings as { text: string }).text, values: [] } });
        return 0;
      }
      // reactivateUser now runs INSIDE the lock-42 tx; route its guarded restore to
      // the same stub the top-level client used.
      if (/UPDATE "User" SET "deactivatedAt" = NULL/.test(strings.join("?"))) {
        return (fakePrisma as unknown as { $executeRaw: (s: TemplateStringsArray, ...v: unknown[]) => Promise<number> }).$executeRaw(strings as TemplateStringsArray, ...values);
      }
      txOps.push({ op: "$executeRaw", args: { sql: strings.join("?"), values } });
      return casRows;
    },
    // The grant edits read the instance registries inside their transaction:
    // the Radarr/Sonarr ones through setting.findUnique, the Plex/Jellyfin ones
    // as a row-locked raw read (one Prisma.sql object, its key the one value).
    $queryRaw: async (query: { values: unknown[] }) => {
      const value = settings.get(String(query.values[0]));
      return value === undefined ? [] : [{ value }];
    },
    setting: {
      findUnique: async (args: { where: { key: string } }) => {
        const value = settings.get(args.where.key);
        return value === undefined ? null : { key: args.where.key, value };
      },
    },
    account: { deleteMany: rec("account.deleteMany") },
    pushSubscription: { deleteMany: rec("pushSubscription.deleteMany") },
    pushSubscriptionRemoval: { deleteMany: rec("pushSubscriptionRemoval.deleteMany") },
    discordLinkToken: { deleteMany: rec("discordLinkToken.deleteMany") },
    discordMergeCode: { deleteMany: rec("discordMergeCode.deleteMany") },
    watchlistItem: { deleteMany: rec("watchlistItem.deleteMany") },
    hiddenItem: { deleteMany: rec("hiddenItem.deleteMany") },
    notification: { deleteMany: rec("notification.deleteMany") },
    outbox: { deleteMany: rec("outbox.deleteMany") },
    issue: { updateMany: rec("issue.updateMany") },
    userRecommendation: { deleteMany: rec("userRecommendation.deleteMany") },
    traktWatchedItem: { deleteMany: rec("traktWatchedItem.deleteMany") },
    traktRating: { deleteMany: rec("traktRating.deleteMany") },
    traktConnection: { deleteMany: rec("traktConnection.deleteMany") },
    autoRequestLedger: { deleteMany: rec("autoRequestLedger.deleteMany") },
    verificationToken: { deleteMany: rec("verificationToken.deleteMany") },
    plexTokenCache: { deleteMany: rec("plexTokenCache.deleteMany") },
    // Two-factor credentials — purge and the admin 2FA reset share this write set.
    userTotp: { deleteMany: rec("userTotp.deleteMany") },
    webAuthnCredential: { deleteMany: rec("webAuthnCredential.deleteMany") },
    mfaRecoveryCode: { deleteMany: rec("mfaRecoveryCode.deleteMany") },
    // The purge reads the account's own request ids for its exact moderation-row
    // scrub (audit-scrub.ts scrubOwnedRequestPii): none here.
    mediaRequest: {
      findMany: async (args?: unknown) => { txOps.push({ op: "mediaRequest.findMany", args }); return []; },
    },
    // The purge's audit-trail scrub (audit-scrub.ts): no aged rows here.
    auditLog: {
      findMany: async (args?: unknown) => { txOps.push({ op: "auditLog.findMany", args }); return []; },
      updateMany: rec("auditLog.updateMany"),
    },
    // The TMDB reset's graph half. Both live in ONE transaction so an unstamped
    // node can never be observed alongside its still-present edges (or, far
    // worse, the reverse) — see the route's comment.
    recommendationTitle: { updateMany: rec("recommendationTitle.updateMany") },
    titleSuggestion: {
      deleteMany: async (args?: unknown) => {
        txOps.push({ op: "titleSuggestion.deleteMany", args });
        return { count: edgeDeleteCount };
      },
    },
    // The co-watch edges (guardrail 40c) carry the same copied TMDB fields.
    coWatchSuggestion: {
      deleteMany: async (args?: unknown) => {
        txOps.push({ op: "coWatchSuggestion.deleteMany", args });
        return { count: 0 };
      },
    },
    mediaServerUser: {
      updateMany: rec("mediaServerUser.updateMany"),
      deleteMany: async () => {
        throw new Error("guardrail 28 violated: MediaServerUser must never be hard-deleted");
      },
      // The manual link (server-users/[id] PATCH) re-reads the row and writes it
      // inside a transaction.
      findUnique: async (args: { where: { id: string } }) => serverUsersById.get(args.where.id) ?? null,
      update: async (args: { where: { id: string }; data: Record<string, unknown> }) => {
        txOps.push({ op: "mediaServerUser.update", args });
        const row = serverUsersById.get(args.where.id);
        if (row) Object.assign(row, args.data);
        return {};
      },
    },
    authSession: {
      // By sessionId, or by the row's primary key (`row-<sessionId>`, as the
      // global findUnique below hands it out) — the single revoke deletes by id.
      findUnique: async (args: { where: { sessionId?: string; id?: string } }) => {
        const row = authSessionsById.get(txSessionKey(args.where));
        return row ? { userId: row.userId, createdAt: row.createdAt } : null;
      },
      delete: async (args: { where: { sessionId?: string; id?: string } }) => {
        if (txAuthDeleteThrows) throw new Error("AuthSession delete exploded (unit test)");
        txOps.push({ op: "authSession.delete", args });
        const key = txSessionKey(args.where);
        const existed = authSessionsById.delete(key);
        return existed ? { sessionId: key } : {};
      },
      deleteMany: async (args: { where: { userId: string } }) => {
        if (txAuthDeleteThrows) throw new Error("AuthSession deleteMany exploded (unit test)");
        txOps.push({ op: "authSession.deleteMany", args });
        return { count: 1 };
      },
      findMany: async (args: { where: { userId: string } }) =>
        [...authSessionsById.entries()]
          .filter(([, r]) => r.userId === args.where.userId)
          .map(([sessionId]) => ({ sessionId })),
    },
    user: {
      findUnique: async (args: { where: { id: string } }) => {
        const u = usersById.get(args.where.id);
        // purgeUserDataInTx re-reads the lifecycle state inside the tx to enforce
        // its "already disabled" precondition; the revoke path reads the cutoff.
        return u ? {
          sessionsRevokedAt: u.sessionsRevokedAt, deactivatedAt: u.deactivatedAt, purgedAt: u.purgedAt,
          role: u.role, permissions: u.permissions,
          // The grant edits judge a delegate against the target's STORED map,
          // read here, under the transaction's locks.
          instanceGrants: u.instanceGrants ?? null, mediaServerGrants: u.mediaServerGrants ?? null,
        } : null;
      },
      update: async (args?: unknown) => {
        if (topUserUpdateError) throw topUserUpdateError;
        txOps.push({ op: "user.update", args });
        return {};
      },
      // The manual link's admin re-check reads the current and the new owner.
      findMany: async (args: { where: { id: { in: string[] } } }) =>
        args.where.id.in.flatMap((id) => {
          const u = usersById.get(id);
          return u ? [{ role: u.role, permissions: u.permissions }] : [];
        }),
      // purgeUserDataInTx's final write — atomically re-checks deactivatedAt in
      // the SAME statement that scrubs the row, closing a race where a
      // concurrent reactivate could otherwise leave a purged-but-active zombie.
      // Mirrors the real WHERE guard against the same usersById state the
      // precondition check above reads.
      updateMany: async (args: { where: { id: string; deactivatedAt: { not: null } } }) => {
        const u = usersById.get(args.where.id);
        txOps.push({ op: "user.updateMany", args });
        return u && u.deactivatedAt != null ? { count: 1 } : { count: 0 };
      },
    },
  };
}

const fakePrisma = {
  user: {
    findUnique: async (args: { where: { id: string } }) => {
      const u = usersById.get(args.where.id);
      return u ? { ...u } : null;
    },
    update: async (args: unknown) => {
      if (topUserUpdateError) throw topUserUpdateError;
      txOps.push({ op: "user.update(top)", args });
      return {};
    },
    // reactivateUser()'s guarded restore — the WHERE is the whole contract, so
    // the stub enforces it rather than blindly reporting a hit.
    updateMany: async (args: { where: { id: string; purgedAt: null; deactivatedAt: unknown }; data: { deactivatedAt: null } }) => {
      txOps.push({ op: "user.updateMany(top)", args });
      const u = usersById.get(args.where.id);
      if (!u || u.purgedAt != null || u.deactivatedAt == null) return { count: 0 };
      u.deactivatedAt = null;
      return { count: 1 };
    },
    findMany: async () => [],
  },
  authSession: {
    findUnique: async (args: { where: { sessionId: string } }) => {
      const row = authSessionsById.get(args.where.sessionId);
      return row
        ? { id: `row-${args.where.sessionId}`, sessionId: args.where.sessionId, userId: row.userId, deviceLabel: row.deviceLabel }
        : null;
    },
    update: async () => ({}), // lastSeenAt fire-and-forget touch
    findMany: async () => [],
  },
  setting: {
    // The arr instance registry's configured-slug probe (getArrInstances) reads
    // the Url/ApiKey rows with one `key in` findMany.
    findMany: async (args: { where?: { key?: { in?: string[] } } }) =>
      (args.where?.key?.in ?? []).flatMap((key) => {
        const value = settings.get(key);
        return value === undefined ? [] : [{ key, value }];
      }),
    findUnique: async (args: { where: { key: string } }) => {
      const value = settings.get(args.where.key);
      return value === undefined ? null : { key: args.where.key, value };
    },
  },
  mediaRequest: { count: async () => counts.requests },
  // The admin 2FA reset's before-state read (getMfaState): no factors enrolled.
  userTotp: { findUnique: async () => null },
  webAuthnCredential: { findMany: async () => [] },
  mfaRecoveryCode: { count: async () => 0 },
  issue: { count: async () => counts.issues },
  deletionVote: { count: async () => counts.votes },
  mediaServerUser: {
    // A SNAPSHOT, like real Prisma — a live reference would make a stale read
    // look fresh and hide a missing in-transaction re-read.
    findUnique: async (args: { where: { id: string } }) => {
      const row = serverUsersById.get(args.where.id);
      return row ? { ...row } : null;
    },
    update: async (args: { where: { id: string }; data: Record<string, unknown> }) => {
      txOps.push({ op: "mediaServerUser.update(top)", args });
      const row = serverUsersById.get(args.where.id);
      if (row) Object.assign(row, args.data);
      return {};
    },
  },
  playHistory: {
    findUnique: async (args: { where: { id: string } }) => playHistoryById.get(args.where.id) ?? null,
    delete: async (args: { where: { id: string } }) => { txOps.push({ op: "playHistory.delete", args }); return {}; },
  },
  tmdbCache: {
    deleteMany: async (args: unknown) => { txOps.push({ op: "tmdbCache.deleteMany", args }); return { count: tmdbDeleteCount }; },
  },
  tmdbMediaCore: {
    deleteMany: async (args: unknown) => { txOps.push({ op: "tmdbMediaCore.deleteMany", args }); return { count: coreDeleteCount }; },
  },
  recommendationTitle: {
    updateMany: async (args: unknown) => { txOps.push({ op: "recommendationTitle.updateMany", args }); return { count: verdictResetCount }; },
  },
  trashApplication: {
    findUnique: async (args: { where: { id: string } }) => trashAppsById.get(args.where.id) ?? null,
    deleteMany: async (args: unknown) => { txOps.push({ op: "trashApplication.deleteMany", args }); return { count: trashDeleteCount }; },
    // The routes write with update/delete + include and read P2025 as "gone";
    // trashDeleteCount 0 stands for a row deleted concurrently.
    delete: async (args: { where: { id: string } }) => {
      txOps.push({ op: "trashApplication.delete", args });
      const row = trashAppsById.get(args.where.id);
      if (!row || trashDeleteCount === 0) throw Object.assign(new Error("Record to delete does not exist."), { name: "PrismaClientKnownRequestError", code: "P2025" });
      trashAppsById.delete(args.where.id);
      return row;
    },
    update: async (args: { where: { id: string }; data: Record<string, unknown> }) => {
      txOps.push({ op: "trashApplication.update", args });
      const row = trashAppsById.get(args.where.id);
      if (!row) throw Object.assign(new Error("Record to update not found."), { name: "PrismaClientKnownRequestError", code: "P2025" });
      return { ...row, ...args.data };
    },
  },
  auditLog: {
    create: async (args: { data: Record<string, unknown> }) => {
      auditAttempts.push(args.data);
      if (auditThrows) throw new Error("audit insert exploded (unit test)");
      auditRows.push(args.data);
      return args.data;
    },
  },
  $transaction: async (arg: unknown, opts?: { timeout?: number }) => {
    if (typeof arg === "function") txOptsSeen.push(opts);
    if (typeof arg === "function") return (arg as (t: unknown) => Promise<unknown>)(makeTx());
    return Promise.all(arg as Promise<unknown>[]);
  },
  $queryRaw: async () => { throw new Error("unexpected top-level $queryRaw"); },
  // reactivateUser's guarded restore. It is raw SQL because the guard compares
  // `email` against a value derived from the row's OWN id, which a Prisma
  // updateMany filter can't express — so the stub enforces the same three terms
  // the statement does rather than blindly reporting a hit.
  $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join("?").replace(/\s+/g, " ");
    if (!/UPDATE "User" SET "deactivatedAt" = NULL/.test(sql)) {
      throw new Error(`unexpected top-level $executeRaw: ${sql}`);
    }
    txOps.push({ op: "reactivate.$executeRaw", args: { sql, values } });
    const row = usersById.get(values[0] as string);
    if (!row) return 0;
    if (row.purgedAt != null) return 0;
    if (row.deactivatedAt == null) return 0;
    if (row.email === `deleted-${row.id}@deleted.invalid`) return 0; // pre-`purgedAt` tombstone
    row.deactivatedAt = null;
    return 1;
  },
};
(globalThis as unknown as { prisma: unknown }).prisma = fakePrisma;

// ── dynamic imports (env + globalThis stubs must precede the module graph) ───
const { NextRequest } = await import("next/server");
const { signSessionJwt } = await import("../src/lib/session-jwt.ts");
const { shouldForceDbCheck } = await import("../src/lib/session-revocation.ts");
const { Permission } = await import("../src/lib/permissions.ts");
const { purgedEmailFor, USER_ROLE_LOCK_SQL } = await import("../src/lib/account-lifecycle.ts");

const { BATCH_TX_TIMEOUT } = await import("../src/lib/batch-write.ts");
const { DELETE: clearCache } = await import("../src/app/api/admin/clear-cache/route.ts");
const { DELETE: playHistoryDelete } = await import("../src/app/api/play-history/[id]/route.ts");
const { PATCH: userPatch, DELETE: userDelete } = await import("../src/app/api/admin/users/[id]/route.ts");
const { GET: sessionsList, DELETE: sessionsRevoke } = await import("../src/app/api/admin/users/[id]/sessions/route.ts");
const { POST: userReactivate } = await import("../src/app/api/admin/users/[id]/reactivate/route.ts");
const { POST: userPurge } = await import("../src/app/api/admin/users/[id]/purge/route.ts");
const { DELETE: userMfaReset } = await import("../src/app/api/admin/users/[id]/mfa/route.ts");
const { PATCH: serverUserPatch } = await import("../src/app/api/admin/server-users/[id]/route.ts");
const { DELETE: trashDelete, PATCH: trashPatch } = await import("../src/app/api/admin/trash-guides/applications/[id]/route.ts");
const { invalidateFeatureFlagCache } = await import("../src/lib/features.ts");
const { POST: plexTerminate } = await import("../src/app/api/admin/play-history/terminate-session/route.ts");
const { POST: jellyfinTerminate } = await import("../src/app/api/admin/play-history/terminate-jellyfin-session/route.ts");
const { POST: dbImport } = await import("../src/app/api/admin/backup/db-import/route.ts");
const { GET: plexServersGet, POST: plexServersPost } = await import("../src/app/api/admin/plex/servers/route.ts");

type Req = InstanceType<typeof NextRequest>;
type Ctx = { params: Promise<{ id: string }> };

// RFC1918 literals ⇒ admin SSRF mode, isIP short-circuit, no DNS.
const PLEX_BASE = "http://10.88.0.1:32400";
const JF_BASE = "http://10.88.0.2:8096";

// ── fixtures ────────────────────────────────────────────────────────────────
let seq = 0;

// Mint a real signed session JWT backed by an in-memory User + AuthSession row.
async function mintSession(role: string, perms: bigint = 0n): Promise<{ userId: string; token: string; header: Record<string, string> }> {
  seq++;
  const userId = `actor-${seq}`;
  const sessionId = `actor-sess-${seq}`;
  usersById.set(userId, {
    id: userId, role, permissions: perms, name: `Actor ${seq}`, email: "actor@example.com",
    mediaServer: null, notificationEmail: null,
    sessionsRevokedAt: null, passwordChangedAt: null, deactivatedAt: null, purgedAt: null,
  });
  authSessionsById.set(sessionId, { userId, deviceLabel: "actor-device", createdAt: new Date() });
  const token = await signSessionJwt(
    { id: userId, role, permissions: perms.toString(), provider: "credentials", sessionId, expiresAt: Math.floor(Date.now() / 1000) + 86_400 },
    { expiresInSeconds: 7_200 },
  );
  // Bearer transport: skips the UA-fingerprint check + the sliding Set-Cookie,
  // so responses stay clean; the DB-checked auth still runs in full.
  return { userId, token, header: { authorization: `Bearer ${token}` } };
}

// Seed a target user row (the account being acted upon).
function seedUser(role: string): string {
  seq++;
  const id = `target-${seq}`;
  usersById.set(id, {
    id, role, permissions: 0n, name: `Target ${seq}`, email: `target-${seq}@example.com`,
    mediaServer: null, notificationEmail: null,
    sessionsRevokedAt: null, passwordChangedAt: null, deactivatedAt: null, purgedAt: null,
  });
  return id;
}

// A target that has already been removed (disabled). `purged` additionally marks
// its personal data as scrubbed — the state that can never be re-enabled.
function seedDisabledUser(role: string, opts: { purged?: boolean } = {}): string {
  const id = seedUser(role);
  const row = usersById.get(id)!;
  row.deactivatedAt = new Date("2026-07-20T09:00:00.000Z");
  if (opts.purged) row.purgedAt = new Date("2026-07-21T09:00:00.000Z");
  return id;
}

function req(url: string, opts: { method: string; headers?: Record<string, string>; body?: string } = { method: "GET" }): Req {
  return new NextRequest(url, {
    method: opts.method,
    headers: opts.headers,
    ...(opts.body !== undefined ? { body: opts.body } : {}),
  });
}
const ctxFor = (id: string): Ctx => ({ params: Promise.resolve({ id }) });

// Drain the microtask/macrotask queue so a `void logAudit(...)` fire-and-forget
// settles before we read auditRows / the swallow log.
const flush = () => new Promise((r) => setTimeout(r, 5));

beforeEach(() => {
  txOptsSeen = [];
  auditThrows = false;
  casRows = 1;
  txAuthDeleteThrows = false;
  onTxLock = null;
  counts = { requests: 0, issues: 0, votes: 0 };
  tmdbDeleteCount = 3;
  coreDeleteCount = 0;
  edgeDeleteCount = 0;
  verdictResetCount = 0;
  trashDeleteCount = 1;
  topUserUpdateError = null;
  auditAttempts.length = 0;
  auditRows.length = 0;
  txOps = [];
  fetchCalls.length = 0;
  warns.length = 0;
  errors.length = 0;
  respond = (url) => { throw new Error(`unexpected fetch ${url}`); };
  delete process.env.BACKUP_DB_PASSWORD;
  // Per-test seed stores keyed by shared/reused ids — clear so one test's Plex/
  // Jellyfin config (the `settings` keys) can't leak into the next (usersById /
  // authSessionsById are keyed by a unique seq and re-minted, so they don't).
  settings.clear();
  playHistoryById.clear();
  serverUsersById.clear();
  trashAppsById.clear();
});

const SWALLOW = "[audit] Failed to write audit log:";
const sawSwallow = () => errors.some((e) => e.includes(SWALLOW));

// ════════════════════════════════════════════════════════════════════════════
// Authorization fronting (guardrail 6a) — spot-checked, not re-enumerated
// ════════════════════════════════════════════════════════════════════════════

test("clear-cache: no session → 401, a plain USER → 403, and the TmdbCache wipe never runs either way", async () => {
  // Spot-check that withAdmin fronts this destructive route (the full wrapper
  // matrix is owned by tests/api-auth.test.mts). 401 = authn, 403 = wrong role.
  const anon = await clearCache(req("http://localhost:3000/api/admin/clear-cache?source=all", { method: "DELETE" }), undefined);
  assert.equal(anon.status, 401);
  const user = await mintSession("USER");
  const forbidden = await clearCache(req("http://localhost:3000/api/admin/clear-cache?source=all", { method: "DELETE", headers: user.header }), undefined);
  assert.equal(forbidden.status, 403);
  assert.deepEqual(await forbidden.json(), { error: "Forbidden" });
  assert.equal(txOps.filter((o) => o.op === "tmdbCache.deleteMany").length, 0, "the destructive wipe must never run for an unauthorized caller");
});

test("user-delete: no session → 401; a USER without MANAGE_USERS → 403; neither anonymizes", async () => {
  const targetId = seedUser("USER");
  const anon = await userDelete(req(`http://localhost:3000/api/admin/users/${targetId}`, { method: "DELETE" }), ctxFor(targetId));
  assert.equal(anon.status, 401);
  const user = await mintSession("USER");
  const forbidden = await userDelete(req(`http://localhost:3000/api/admin/users/${targetId}`, { method: "DELETE", headers: user.header }), ctxFor(targetId));
  assert.equal(forbidden.status, 403);
  assert.equal(txOps.filter((o) => o.op === "mediaServerUser.updateMany").length, 0, "the handler body must not run for an unauthorized caller");
});

// ════════════════════════════════════════════════════════════════════════════
// GUARDRAIL 26 — the audit write throws, the destructive op still succeeds
// ════════════════════════════════════════════════════════════════════════════

test("GUARDRAIL 26 (clear-cache): auditLog throws → 200 kept, the wipe already ran, swallow logged", async () => {
  const admin = await mintSession("ADMIN");
  auditThrows = true;
  tmdbDeleteCount = 7;
  const res = await clearCache(req("http://localhost:3000/api/admin/clear-cache?source=tmdb", { method: "DELETE", headers: admin.header }), undefined);
  assert.equal(res.status, 200, "a failed audit write must not 500 a successful cache clear (logAudit, not logAuditOrFail)");
  assert.deepEqual(await res.json(), { source: "tmdb", cleared: 7, coreCleared: 0, edgesCleared: 0, verdictsCleared: 0 });
  assert.equal(txOps.filter((o) => o.op === "tmdbCache.deleteMany").length, 1, "the destructive deleteMany committed before the audit");
  await flush();
  assert.equal(auditAttempts.length, 1, "logAudit WAS invoked (proves it isn't skipped)");
  assert.equal(auditRows.length, 0, "the throwing write left no committed row");
  assert.ok(sawSwallow(), "the swallowing variant must log the scoped failure line");
});

test("clear-cache: happy path writes exactly one RATINGS_CACHE_CLEAR audit row after the wipe", async () => {
  const admin = await mintSession("ADMIN");
  tmdbDeleteCount = 12;
  const res = await clearCache(req("http://localhost:3000/api/admin/clear-cache?source=all", { method: "DELETE", headers: admin.header }), undefined);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { source: "all", cleared: 12, coreCleared: 0, edgesCleared: 0, verdictsCleared: 0 });
  await flush();
  assert.equal(auditRows.length, 1);
  assert.equal(auditRows[0].action, "RATINGS_CACHE_CLEAR");
  assert.equal(auditRows[0].target, "tmdbCache");
});

test("GUARDRAIL 26 (play-history delete): auditLog throws → 204 kept, the row is already gone, swallow logged", async () => {
  const admin = await mintSession("ADMIN");
  playHistoryById.set("ph1", { id: "ph1", mediaServerUserId: "ms1", title: "The Matrix", source: "plex", tmdbId: 603, startedAt: new Date("2026-07-18T00:00:00Z"), stoppedAt: new Date("2026-07-18T02:00:00Z") });
  auditThrows = true;
  const res = await playHistoryDelete(req("http://localhost:3000/api/play-history/ph1", { method: "DELETE", headers: admin.header }), ctxFor("ph1"));
  assert.equal(res.status, 204, "a failed audit write must not 500 a successful play-history delete");
  assert.equal(txOps.filter((o) => o.op === "playHistory.delete").length, 1, "the row was deleted before the audit");
  await flush();
  assert.equal(auditAttempts.length, 1);
  assert.ok(sawSwallow());
});

test("play-history delete: unknown id → 404 with no delete and no audit", async () => {
  const admin = await mintSession("ADMIN");
  const res = await playHistoryDelete(req("http://localhost:3000/api/play-history/missing", { method: "DELETE", headers: admin.header }), ctxFor("missing"));
  assert.equal(res.status, 404);
  assert.equal(txOps.filter((o) => o.op === "playHistory.delete").length, 0);
  await flush();
  assert.equal(auditAttempts.length, 0, "a 404 must not audit a delete that didn't happen");
});

test("play-history delete: happy path → 204 and one PLAY_HISTORY_DELETE audit row", async () => {
  const admin = await mintSession("ADMIN");
  playHistoryById.set("ph2", { id: "ph2", mediaServerUserId: "ms2", title: "Dune", source: "jellyfin", tmdbId: 438631, startedAt: new Date("2026-07-01T10:00:00Z"), stoppedAt: new Date("2026-07-01T12:30:00Z") });
  const res = await playHistoryDelete(req("http://localhost:3000/api/play-history/ph2", { method: "DELETE", headers: admin.header }), ctxFor("ph2"));
  assert.equal(res.status, 204);
  await flush();
  assert.equal(auditRows.length, 1);
  assert.equal(auditRows[0].action, "PLAY_HISTORY_DELETE");
  assert.equal(auditRows[0].target, "play-history:ph2");
});

test("GUARDRAIL 26 (user-delete): auditLog throws → 200 {ok:true} kept, the anonymize ran, swallow logged", async () => {
  const admin = await mintSession("ADMIN");
  const targetId = seedUser("USER");
  auditThrows = true;
  const res = await userDelete(req(`http://localhost:3000/api/admin/users/${targetId}`, { method: "DELETE", headers: admin.header }), ctxFor(targetId));
  assert.equal(res.status, 200, "a failed audit write must not 500 an already-committed anonymize (guardrail 26)");
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(txOps.filter((o) => o.op === "user.update").length, 1, "the in-place identity scrub committed before the audit");
  await flush();
  assert.equal(auditAttempts.length, 1);
  assert.ok(sawSwallow());
});

test("user-delete: happy path → 200 and one USER_DEACTIVATE audit row", async () => {
  const admin = await mintSession("ADMIN");
  const targetId = seedUser("USER");
  counts = { requests: 4, issues: 1, votes: 2 };
  const res = await userDelete(req(`http://localhost:3000/api/admin/users/${targetId}`, { method: "DELETE", headers: admin.header }), ctxFor(targetId));
  assert.equal(res.status, 200);
  await flush();
  assert.equal(auditRows.length, 1);
  assert.equal(auditRows[0].action, "USER_DEACTIVATE");
  assert.equal(auditRows[0].target, `user:${targetId}`);
  // Named by id (+ display name), never by email.
  const details = JSON.parse(auditRows[0].details as string);
  assert.equal(details.targetUserId, targetId);
  assert.equal(details.targetUser, usersById.get(targetId)!.name);
  assert.ok(!("targetEmail" in details));
  assert.ok(!(auditRows[0].details as string).includes("@example.com"), "no email anywhere in the details");
});

test("GUARDRAIL 26 (role-change): auditLog throws → 200 kept, the demotion CAS ran, swallow logged", async () => {
  const admin = await mintSession("ADMIN");
  const targetId = seedUser("ADMIN"); // demoting an admin routes through the last-admin CAS
  casRows = 1; // another active admin remains → the CAS demoted the row
  auditThrows = true;
  const res = await userPatch(req(`http://localhost:3000/api/admin/users/${targetId}`, { method: "PATCH", headers: { ...admin.header, "content-type": "application/json" }, body: JSON.stringify({ role: "USER" }) }), ctxFor(targetId));
  assert.equal(res.status, 200, "a failed audit write must not 500 an already-committed role change (guardrail 26)");
  assert.deepEqual(await res.json(), { id: targetId, role: "USER" });
  assert.equal(txOps.filter((o) => o.op === "$executeRaw").length, 1, "the demotion CAS committed before the audit");
  await flush();
  assert.equal(auditAttempts.length, 1);
  assert.ok(sawSwallow());
});

test("role-change: happy path → 200 and exactly one USER_ROLE_CHANGE audit row (no double-audit)", async () => {
  const admin = await mintSession("ADMIN");
  const targetId = seedUser("ADMIN");
  casRows = 1;
  const res = await userPatch(req(`http://localhost:3000/api/admin/users/${targetId}`, { method: "PATCH", headers: { ...admin.header, "content-type": "application/json" }, body: JSON.stringify({ role: "USER" }) }), ctxFor(targetId));
  assert.equal(res.status, 200);
  await flush();
  assert.equal(auditRows.length, 1, "a single successful role change must audit exactly once");
  assert.equal(auditRows[0].action, "USER_ROLE_CHANGE");
  const details = JSON.parse(auditRows[0].details as string);
  assert.deepEqual(details, { targetUserId: targetId, targetUser: usersById.get(targetId)!.name, before: { role: "ADMIN" }, after: { role: "USER" } });
});

test("role-change: a target with NO display name is named by id alone — the email never stands in for it", async () => {
  const admin = await mintSession("ADMIN");
  const targetId = seedUser("ADMIN");
  usersById.get(targetId)!.name = null;
  casRows = 1;
  const res = await userPatch(req(`http://localhost:3000/api/admin/users/${targetId}`, { method: "PATCH", headers: { ...admin.header, "content-type": "application/json" }, body: JSON.stringify({ role: "USER" }) }), ctxFor(targetId));
  assert.equal(res.status, 200);
  await flush();
  const details = JSON.parse(auditRows[0].details as string);
  assert.equal(details.targetUserId, targetId);
  assert.ok(!("targetUser" in details), "no name to record — and the email is not used instead");
  assert.ok(!(auditRows[0].details as string).includes("@example.com"));
});

test("GUARDRAIL 26 (Plex terminate): auditLog throws → 200 {ok:true} kept, the terminate fired, swallow logged", async () => {
  const admin = await mintSession("ADMIN");
  settings.set("plexServerUrl", PLEX_BASE);
  settings.set("plexAdminToken", "plex-token-1");
  respond = (url) => {
    if (url.pathname === "/status/sessions") return okJson({ MediaContainer: { Metadata: [{ sessionKey: "77", Session: { id: "plex-guid-77" }, type: "movie", title: "Terminator", User: { id: 9, title: "neo" } }] } });
    if (url.pathname === "/status/sessions/terminate") return new Response(null, { status: 200 });
    throw new Error(`unexpected Plex fetch ${url}`);
  };
  auditThrows = true;
  const res = await plexTerminate(req("http://localhost:3000/api/admin/play-history/terminate-session", { method: "POST", headers: { ...admin.header, "content-type": "application/json" }, body: JSON.stringify({ sessionKey: "77" }) }), undefined);
  assert.equal(res.status, 200, "a failed audit write must not 500 an already-terminated Plex session");
  assert.deepEqual(await res.json(), { ok: true });
  assert.ok(fetchCalls.some((c) => c.url.pathname === "/status/sessions/terminate"), "the terminate POST fired before the audit");
  await flush();
  assert.equal(auditAttempts.length, 1);
  assert.ok(sawSwallow());
});

test("Plex terminate: happy path → 200 and one PLEX_SESSION_TERMINATE audit row", async () => {
  const admin = await mintSession("ADMIN");
  settings.set("plexServerUrl", PLEX_BASE);
  settings.set("plexAdminToken", "plex-token-1");
  respond = (url) => {
    if (url.pathname === "/status/sessions") return okJson({ MediaContainer: { Metadata: [{ sessionKey: "77", Session: { id: "plex-guid-77" }, type: "movie", title: "Terminator", User: { id: 9, title: "neo" } }] } });
    if (url.pathname === "/status/sessions/terminate") return new Response(null, { status: 200 });
    throw new Error(`unexpected Plex fetch ${url}`);
  };
  const res = await plexTerminate(req("http://localhost:3000/api/admin/play-history/terminate-session", { method: "POST", headers: { ...admin.header, "content-type": "application/json" }, body: JSON.stringify({ sessionKey: "77", reason: "please stop" }) }), undefined);
  assert.equal(res.status, 200);
  await flush();
  assert.equal(auditRows.length, 1);
  assert.equal(auditRows[0].action, "PLEX_SESSION_TERMINATE");
  assert.equal(auditRows[0].target, "77");
});

test("Plex terminate: unknown sessionKey → 404 (session gone) with no terminate and no audit", async () => {
  const admin = await mintSession("ADMIN");
  settings.set("plexServerUrl", PLEX_BASE);
  settings.set("plexAdminToken", "plex-token-1");
  respond = (url) => {
    if (url.pathname === "/status/sessions") return okJson({ MediaContainer: { Metadata: [] } });
    throw new Error(`unexpected Plex fetch ${url}`);
  };
  const res = await plexTerminate(req("http://localhost:3000/api/admin/play-history/terminate-session", { method: "POST", headers: { ...admin.header, "content-type": "application/json" }, body: JSON.stringify({ sessionKey: "does-not-exist" }) }), undefined);
  assert.equal(res.status, 404);
  assert.ok(!fetchCalls.some((c) => c.url.pathname === "/status/sessions/terminate"), "no terminate must be issued for a missing session");
  await flush();
  assert.equal(auditAttempts.length, 0);
});

test("GUARDRAIL 26 (Jellyfin terminate): auditLog throws → 200 {ok:true} kept, the stop fired, swallow logged", async () => {
  const admin = await mintSession("ADMIN");
  settings.set("jellyfinUrl", JF_BASE);
  settings.set("jellyfinApiKey", "jf-key-1");
  respond = (url) => {
    if (url.pathname === "/Sessions") return okJson([{ Id: "jf-uuid", PlaySessionId: "jf-play-key", NowPlayingItem: { Id: "i1", Name: "Arrival", Type: "Movie" }, PlayState: {}, UserName: "louise" }]);
    if (url.pathname.endsWith("/Playing/Stop")) return new Response(null, { status: 204 });
    if (url.pathname.endsWith("/Command")) return new Response(null, { status: 204 });
    throw new Error(`unexpected Jellyfin fetch ${url}`);
  };
  auditThrows = true;
  const res = await jellyfinTerminate(req("http://localhost:3000/api/admin/play-history/terminate-jellyfin-session", { method: "POST", headers: { ...admin.header, "content-type": "application/json" }, body: JSON.stringify({ sessionKey: "jf-play-key" }) }), undefined);
  assert.equal(res.status, 200, "a failed audit write must not 500 an already-terminated Jellyfin session");
  assert.deepEqual(await res.json(), { ok: true });
  assert.ok(fetchCalls.some((c) => c.url.pathname.endsWith("/Playing/Stop")), "the Stop POST fired before the audit");
  await flush();
  assert.equal(auditAttempts.length, 1);
  assert.ok(sawSwallow());
});

test("Jellyfin terminate: happy path → 200 and one JELLYFIN_SESSION_TERMINATE audit row", async () => {
  const admin = await mintSession("ADMIN");
  settings.set("jellyfinUrl", JF_BASE);
  settings.set("jellyfinApiKey", "jf-key-1");
  respond = (url) => {
    if (url.pathname === "/Sessions") return okJson([{ Id: "jf-uuid", PlaySessionId: "jf-play-key", NowPlayingItem: { Id: "i1", Name: "Arrival", Type: "Movie" }, PlayState: {}, UserName: "louise" }]);
    if (url.pathname.endsWith("/Playing/Stop")) return new Response(null, { status: 204 });
    if (url.pathname.endsWith("/Command")) return new Response(null, { status: 204 });
    throw new Error(`unexpected Jellyfin fetch ${url}`);
  };
  const res = await jellyfinTerminate(req("http://localhost:3000/api/admin/play-history/terminate-jellyfin-session", { method: "POST", headers: { ...admin.header, "content-type": "application/json" }, body: JSON.stringify({ sessionKey: "jf-play-key", reason: "wrap it up" }) }), undefined);
  assert.equal(res.status, 200);
  await flush();
  assert.equal(auditRows.length, 1);
  assert.equal(auditRows[0].action, "JELLYFIN_SESSION_TERMINATE");
});

test("Plex terminate: an unreachable server answers 502 with the coarse kind only, and logs the full error", async () => {
  const admin = await mintSession("ADMIN");
  settings.set("plexServerUrl", PLEX_BASE);
  settings.set("plexAdminToken", "plex-token-1");
  respond = () => {
    throw new Error("connect ECONNREFUSED 10.9.8.7:32400");
  };
  const res = await plexTerminate(req("http://localhost:3000/api/admin/play-history/terminate-session", { method: "POST", headers: { ...admin.header, "content-type": "application/json" }, body: JSON.stringify({ sessionKey: "77" }) }), undefined);
  assert.equal(res.status, 502);
  const { error } = await res.json();
  assert.ok(!String(error).includes("10.9.8.7"), `the upstream address must not reach the client: ${error}`);
  assert.ok(!String(error).includes("ECONNREFUSED"), `the raw error text must not reach the client: ${error}`);
  assert.ok(errors.some((e) => e.includes("[terminate-session]")), "the full error is logged for the operator");
  await flush();
  assert.equal(auditAttempts.length, 0);
});

test("Jellyfin terminate: a failed Stop answers 502 with the coarse kind only, and logs the full error", async () => {
  const admin = await mintSession("ADMIN");
  settings.set("jellyfinUrl", JF_BASE);
  settings.set("jellyfinApiKey", "jf-key-1");
  respond = (url) => {
    if (url.pathname === "/Sessions") return okJson([{ Id: "jf-uuid", PlaySessionId: "jf-play-key", NowPlayingItem: { Id: "i1", Name: "Arrival", Type: "Movie" }, PlayState: {}, UserName: "louise" }]);
    throw new Error("socket hang up at 10.9.8.7:8096");
  };
  const res = await jellyfinTerminate(req("http://localhost:3000/api/admin/play-history/terminate-jellyfin-session", { method: "POST", headers: { ...admin.header, "content-type": "application/json" }, body: JSON.stringify({ sessionKey: "jf-play-key" }) }), undefined);
  assert.equal(res.status, 502);
  const { error } = await res.json();
  assert.ok(!String(error).includes("10.9.8.7"), `the upstream address must not reach the client: ${error}`);
  assert.ok(errors.some((e) => e.includes("[terminate-jellyfin-session]")), "the full error is logged for the operator");
});

for (const [label, handler, path] of [
  ["Plex", () => plexTerminate, "terminate-session"],
  ["Jellyfin", () => jellyfinTerminate, "terminate-jellyfin-session"],
] as const) {
  test(`${label} terminate: an over-long or control-character sessionKey is 400 before any fetch`, async () => {
    const admin = await mintSession("ADMIN");
    settings.set("plexServerUrl", PLEX_BASE);
    settings.set("plexAdminToken", "plex-token-1");
    settings.set("jellyfinUrl", JF_BASE);
    settings.set("jellyfinApiKey", "jf-key-1");
    for (const sessionKey of ["k".repeat(257), "77\n78"]) {
      const res = await handler()(req(`http://localhost:3000/api/admin/play-history/${path}`, { method: "POST", headers: { ...admin.header, "content-type": "application/json" }, body: JSON.stringify({ sessionKey }) }), undefined);
      assert.equal(res.status, 400, JSON.stringify(sessionKey));
      assert.equal((await res.json()).error, "sessionKey is invalid");
    }
    assert.equal(fetchCalls.length, 0);
  });
}

test("Jellyfin terminate: server not configured → 400 before any fetch or audit", async () => {
  const admin = await mintSession("ADMIN");
  // No jellyfinUrl/jellyfinApiKey settings seeded.
  const res = await jellyfinTerminate(req("http://localhost:3000/api/admin/play-history/terminate-jellyfin-session", { method: "POST", headers: { ...admin.header, "content-type": "application/json" }, body: JSON.stringify({ sessionKey: "jf-play-key" }) }), undefined);
  assert.equal(res.status, 400);
  assert.equal(fetchCalls.length, 0, "an unconfigured server must short-circuit before touching the network");
  await flush();
  assert.equal(auditAttempts.length, 0);
});

// ════════════════════════════════════════════════════════════════════════════
// GUARDRAIL 27 — the force-revoke ledger mark lands only after the DB write
// ════════════════════════════════════════════════════════════════════════════

test("GUARDRAIL 27 (revoke one): the DB delete throws → route surfaces it AND leaves no phantom ledger mark", async () => {
  const admin = await mintSession("ADMIN");
  const targetId = seedUser("USER");
  const targetSession = `rev-sess-${seq}`;
  authSessionsById.set(targetSession, { userId: targetId, deviceLabel: "phone", createdAt: new Date() });
  txAuthDeleteThrows = true; // the AuthSession delete inside revokeSessionById fails

  await assert.rejects(
    () => sessionsRevoke(req(`http://localhost:3000/api/admin/users/${targetId}/sessions`, { method: "DELETE", headers: { ...admin.header, "content-type": "application/json" }, body: JSON.stringify({ sessionId: targetSession }) }), ctxFor(targetId)),
    "a failed revoke must propagate (500), not audit a phantom revocation",
  );
  assert.equal(shouldForceDbCheck(targetId, targetSession), false, "guardrail 27: the mark must NOT be set when the DB write never committed");
  await flush();
  assert.equal(auditAttempts.length, 0, "no SESSION_REVOKE audit for a revoke that failed");
});

test("GUARDRAIL 27 (revoke one): happy path → 200, the ledger mark is set (post-commit), audited once", async () => {
  const admin = await mintSession("ADMIN");
  const targetId = seedUser("USER");
  const targetSession = `rev-sess-ok-${seq}`;
  authSessionsById.set(targetSession, { userId: targetId, deviceLabel: "laptop", createdAt: new Date() });
  assert.equal(shouldForceDbCheck(targetId, targetSession), false, "precondition: unmarked before the revoke");

  const res = await sessionsRevoke(req(`http://localhost:3000/api/admin/users/${targetId}/sessions`, { method: "DELETE", headers: { ...admin.header, "content-type": "application/json" }, body: JSON.stringify({ sessionId: targetSession }) }), ctxFor(targetId));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, revoked: targetSession });
  assert.equal(shouldForceDbCheck(targetId, targetSession), true, "the mark is set only after the DB delete committed");
  await flush();
  assert.equal(auditRows.length, 1);
  assert.equal(auditRows[0].action, "SESSION_REVOKE");
});

test("revoke all: happy path → 200 {revoked:'all'}, the whole-user mark is set, audited once", async () => {
  const admin = await mintSession("ADMIN");
  const targetId = seedUser("USER");
  authSessionsById.set(`rev-all-a-${seq}`, { userId: targetId, deviceLabel: "a", createdAt: new Date() });
  const res = await sessionsRevoke(req(`http://localhost:3000/api/admin/users/${targetId}/sessions`, { method: "DELETE", headers: { ...admin.header, "content-type": "application/json" }, body: JSON.stringify({ all: true }) }), ctxFor(targetId));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, revoked: "all" });
  assert.equal(shouldForceDbCheck(targetId, "any-session-of-this-user"), true, "revoke-all force-revalidates every session of the user");
  // Same compromise-response set as POST /api/sessions/revoke-all (guardrail 6g),
  // in the SAME transaction as the session delete — not folded into
  // revokeAllUserSessions (Jellyfin offboarding uses that helper without this).
  for (const op of ["pushSubscription.deleteMany", "discordLinkToken.deleteMany", "discordMergeCode.deleteMany"]) {
    const calls = txOps.filter((o) => o.op === op);
    assert.equal(calls.length, 1, `${op} runs once in the revoke tx`);
    assert.deepEqual(calls[0].args, { where: { userId: targetId } });
  }
  const pendingEmail = txOps.filter((o) => o.op === "verificationToken.deleteMany");
  assert.equal(pendingEmail.length, 1, "pending notification-email verifications are cleared");
  assert.deepEqual(pendingEmail[0].args, { where: { identifier: { startsWith: `notif-email:${targetId}:` } } });
  const userWrites = txOps.filter((o) => o.op === "user.update").map((o) => (o.args as { data: Record<string, unknown> }).data);
  assert.ok(
    userWrites.some((d) => d.calendarTokenHash === null && d.calendarTokenCreatedAt === null),
    "the calendar feed URL is revoked too",
  );
  await flush();
  assert.equal(auditRows.length, 1);
  assert.equal(auditRows[0].action, "SESSION_REVOKE");
});

test("revoke all: an account deleted while the revoke waits for lock 42 is a 404, and nothing is written", async () => {
  const admin = await mintSession("ADMIN");
  const targetId = seedUser("USER");
  // The row is gone by the time the transaction re-reads it under the lock.
  onTxLock = (sql) => { if (sql === "SELECT pg_advisory_xact_lock(42)") usersById.delete(targetId); };
  const res = await sessionsRevoke(req(`http://localhost:3000/api/admin/users/${targetId}/sessions`, { method: "DELETE", headers: { ...admin.header, "content-type": "application/json" }, body: JSON.stringify({ all: true }) }), ctxFor(targetId));
  assert.equal(res.status, 404, "a gone account is not found, never an update against nothing (P2025 → 500)");
  assert.equal(txOps.filter((o) => o.op === "user.update").length, 0, "no write against the missing row");
  assert.equal(txOps.filter((o) => o.op === "pushSubscription.deleteMany").length, 0);
  await flush();
  assert.equal(auditRows.length, 0, "nothing committed, nothing audited");
});

// ════════════════════════════════════════════════════════════════════════════
// GUARDRAIL 28 — user-delete leaves MediaServerUser alone (no unlink, no hard delete)
// ════════════════════════════════════════════════════════════════════════════

test("user-delete DISABLES only: the MediaServerUser link and the identity both survive", async () => {
  const admin = await mintSession("ADMIN");
  const targetId = seedUser("USER");
  const res = await userDelete(req(`http://localhost:3000/api/admin/users/${targetId}`, { method: "DELETE", headers: admin.header }), ctxFor(targetId));
  assert.equal(res.status, 200);

  // The link is left ALONE — not unlinked and (guardrail 28) not hard-deleted.
  // Severing it orphans the user's Plex/Jellyfin identity, and every watch from
  // that point on stops resolving to them in the admin per-user views and in
  // getMyWatchHistory — permanently, even after the account is re-enabled.
  assert.equal(txOps.filter((o) => o.op.startsWith("mediaServerUser.")).length, 0);
  // Nothing is scrubbed either: the row is disabled, and the OAuth rows that let
  // the user sign in again after an admin re-enables them are still there.
  assert.equal(txOps.filter((o) => o.op === "account.deleteMany").length, 0);
  const update = txOps.find((o) => o.op === "user.update");
  assert.ok(update, "the row must be stamped deactivated");
  const data = (update.args as { data: Record<string, unknown> }).data;
  assert.deepEqual(Object.keys(data).sort(), ["deactivatedAt", "sessionsRevokedAt"]);
});

// ════════════════════════════════════════════════════════════════════════════
// Account lifecycle: disable → re-enable, and the separate irreversible purge
// ════════════════════════════════════════════════════════════════════════════

test("user-delete on an ALREADY disabled account is an idempotent 200 that opens no tx", async () => {
  const admin = await mintSession("ADMIN");
  const targetId = seedDisabledUser("ADMIN");
  casRows = 0; // the CAS would refuse — proving the short-circuit ran first
  const res = await userDelete(req(`http://localhost:3000/api/admin/users/${targetId}`, { method: "DELETE", headers: admin.header }), ctxFor(targetId));
  // Without the short-circuit, re-disabling a disabled ADMIN would see its own
  // row excluded from the active-admin count and 400 with "last admin".
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(txOps.length, 0);
});

test("reactivate: clears deactivatedAt via the guarded updateMany and audits USER_REACTIVATE", async () => {
  const admin = await mintSession("ADMIN");
  const targetId = seedDisabledUser("USER");
  const res = await userReactivate(req(`http://localhost:3000/api/admin/users/${targetId}/reactivate`, { method: "POST", headers: admin.header }), ctxFor(targetId));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });

  // One guarded statement, not a read-then-write: a concurrent purge landing
  // between the two would otherwise resurrect a row mid-scrub.
  const restore = txOps.find((o) => o.op === "reactivate.$executeRaw");
  assert.ok(restore, "the restore must run as a single guarded statement");
  const { sql, values } = restore.args as { sql: string; values: unknown[] };
  assert.match(sql, /"purgedAt" IS NULL/);
  assert.match(sql, /"deactivatedAt" IS NOT NULL/);
  // The legacy-tombstone guard binds purgedEmailFor(id) as a value, so it can't
  // drift from the address the purge writes.
  assert.match(sql, /email <> \?/);
  // A re-enabled account must not revive a calendar feed URL issued before it was disabled.
  assert.match(sql, /"calendarTokenHash" = NULL/);
  assert.deepEqual(values, [targetId, purgedEmailFor(targetId)]); // both travel as bind params
  assert.equal(usersById.get(targetId)?.deactivatedAt, null);
  await flush();
  assert.equal(auditRows.length, 1);
  assert.equal(auditRows[0].action, "USER_REACTIVATE");
});

test("reactivate refuses a PURGED account — there is no identity left to sign in with", async () => {
  const admin = await mintSession("ADMIN");
  const targetId = seedDisabledUser("USER", { purged: true });
  const res = await userReactivate(req(`http://localhost:3000/api/admin/users/${targetId}/reactivate`, { method: "POST", headers: admin.header }), ctxFor(targetId));
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /purged/);
  assert.equal(txOps.length, 0, "no write may be attempted for a purged row");
  await flush();
  assert.equal(auditAttempts.length, 0);
});

test("reactivate refuses a LEGACY-purged row (tombstone email, null purgedAt) — no zombie", async () => {
  // The account this shipped broken for: scrubbed by the older
  // anonymize-on-delete code, so it carries the tombstone shape but a NULL
  // purgedAt. The `purgedAt` test alone passed it through and re-enabled it into
  // an ACTIVE row nobody can sign into, which then also re-entered the Plex
  // backfill's candidate set and warned on every boot.
  const admin = await mintSession("ADMIN");
  const ghostId = seedDisabledUser("USER");
  const ghost = usersById.get(ghostId)!;
  ghost.email = `deleted-${ghostId}@deleted.invalid`;
  ghost.name = "Deleted user";
  ghost.purgedAt = null; // the column did not exist when this row was scrubbed

  const out = await userReactivate(
    req(`http://localhost:3000/api/admin/users/${ghostId}/reactivate`, { method: "POST", headers: admin.header }),
    ctxFor(ghostId),
  );
  assert.equal(out.status, 400);
  assert.match((await out.json()).error, /purged/);
  assert.ok(usersById.get(ghostId)?.deactivatedAt != null, "the tombstone must stay disabled");
  await flush();
  assert.equal(auditAttempts.length, 0);
});

test("reactivate is idempotent: an account that is already enabled → 200 with no write", async () => {
  const admin = await mintSession("ADMIN");
  const targetId = seedUser("USER"); // never disabled
  const res = await userReactivate(req(`http://localhost:3000/api/admin/users/${targetId}/reactivate`, { method: "POST", headers: admin.header }), ctxFor(targetId));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(txOps.length, 0);
  await flush();
  assert.equal(auditAttempts.length, 0, "nothing changed, so nothing is audited");
});

test("purge REFUSES an account that is still enabled — disable first, then purge", async () => {
  const admin = await mintSession("ADMIN");
  const targetId = seedUser("USER"); // active
  const res = await userPurge(req(`http://localhost:3000/api/admin/users/${targetId}/purge`, { method: "POST", headers: admin.header }), ctxFor(targetId));
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /Disable this account before purging/);
  assert.equal(txOps.length, 0, "an active user's data can never be destroyed in one step");
  await flush();
  assert.equal(auditAttempts.length, 0);
});

test("purge of an account hard-deleted after the route's read answers 404, not 'disable before purging'", async () => {
  const admin = await mintSession("ADMIN");
  const targetId = seedDisabledUser("USER");
  // A Discord merge deletes the shadow row between the first read and the tx.
  onTxLock = (sql) => { if (sql === USER_ROLE_LOCK_SQL) usersById.delete(targetId); };
  const res = await userPurge(req(`http://localhost:3000/api/admin/users/${targetId}/purge`, { method: "POST", headers: admin.header }), ctxFor(targetId));
  assert.equal(res.status, 404);
  assert.equal(txOps.filter((o) => o.op === "user.updateMany").length, 0, "nothing is scrubbed");
  await flush();
  assert.equal(auditRows.length, 0);
});

test("purge of a disabled account scrubs it, keeps the row, and audits USER_PURGE", async () => {
  const admin = await mintSession("ADMIN");
  const targetId = seedDisabledUser("USER");
  counts = { requests: 4, issues: 1, votes: 2 };
  const res = await userPurge(req(`http://localhost:3000/api/admin/users/${targetId}/purge`, { method: "POST", headers: admin.header }), ctxFor(targetId));
  assert.equal(res.status, 200);

  // This is the path that DOES sever the identity — unlinked, never hard-deleted
  // (guardrail 28: makeTx's mediaServerUser.deleteMany throws).
  const unlink = txOps.find((o) => o.op === "mediaServerUser.updateMany");
  assert.ok(unlink, "the purge must UNLINK the MediaServerUser rows");
  assert.deepEqual(unlink.args, { where: { userId: targetId }, data: { userId: null } });
  const scrub = txOps.find((o) => o.op === "user.updateMany");
  const data = (scrub!.args as { data: Record<string, unknown> }).data;
  assert.equal(data.email, `deleted-${targetId}@deleted.invalid`);
  assert.equal(data.passwordHash, null);
  assert.ok(data.purgedAt instanceof Date);
  // Guardrail 6d: an erasure removes the two-factor credentials too — the
  // encrypted TOTP secret, every passkey and every recovery-code hash.
  for (const op of ["userTotp.deleteMany", "webAuthnCredential.deleteMany", "mfaRecoveryCode.deleteMany"]) {
    const found = txOps.find((o) => o.op === op);
    assert.ok(found, `purge must issue ${op}`);
    assert.deepEqual(found.args, { where: { userId: targetId } });
  }

  await flush();
  assert.equal(auditRows.length, 1);
  assert.equal(auditRows[0].action, "USER_PURGE");
  // The audit row is the last record of who this was — captured PRE-scrub, since
  // after the purge the User row no longer carries a name or a real email.
  assert.match(JSON.stringify(auditRows[0]), /target-\d+@example\.com/);
});

test("purge runs in ONE transaction with the batch timeout, not Prisma's 5s default (guardrail 4)", async () => {
  // The audit-trail scrubs inside it rewrite matching rows one CAS write at a
  // time; on a long-lived account the default 5s aborted the irreversible
  // purge on every retry.
  const admin = await mintSession("ADMIN");
  const targetId = seedDisabledUser("USER");
  const res = await userPurge(req(`http://localhost:3000/api/admin/users/${targetId}/purge`, { method: "POST", headers: admin.header }), ctxFor(targetId));
  assert.equal(res.status, 200);
  assert.equal(txOptsSeen.length, 1, "one interactive transaction");
  assert.ok((txOptsSeen[0]?.timeout ?? 0) >= BATCH_TX_TIMEOUT, `timeout was ${txOptsSeen[0]?.timeout}`);
  await flush();
});

test("GUARDRAIL 26 (purge): auditLog throws → 200 kept, the scrub committed, swallow logged", async () => {
  const admin = await mintSession("ADMIN");
  const targetId = seedDisabledUser("USER");
  auditThrows = true;
  const res = await userPurge(req(`http://localhost:3000/api/admin/users/${targetId}/purge`, { method: "POST", headers: admin.header }), ctxFor(targetId));
  assert.equal(res.status, 200, "a failed audit write must not 500 an already-committed, irreversible scrub");
  assert.ok(txOps.some((o) => o.op === "user.updateMany"));
  await flush();
  assert.equal(auditAttempts.length, 1);
  assert.ok(sawSwallow());
});

// ════════════════════════════════════════════════════════════════════════════
// Manual media-server account linking (the automatic-resolution escape hatch)
// ════════════════════════════════════════════════════════════════════════════

function seedServerUser(over: Partial<ServerUserRow> = {}): string {
  seq++;
  const id = `msu-${seq}`;
  serverUsersById.set(id, {
    id, source: "jellyfin", username: `srv-${seq}`, active: true,
    isServerAdmin: false, userId: null, manualUserLink: false, ...over,
  });
  return id;
}

const linkReq = (id: string, body: unknown, header: Record<string, string>) =>
  req(`http://localhost:3000/api/admin/server-users/${id}`, {
    method: "PATCH",
    headers: { ...header, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

test("link: binds the identity to an account AND pins it so the auto-linkers skip the row", async () => {
  const admin = await mintSession("ADMIN");
  const targetId = seedUser("USER");
  const msuId = seedServerUser();
  const res = await serverUserPatch(linkReq(msuId, { userId: targetId }, admin.header), ctxFor(msuId));
  assert.equal(res.status, 200);

  // manualUserLink is the load-bearing half: resolveMediaServerUser re-derives
  // userId every 5s, so without the pin this correction would be overwritten
  // almost immediately.
  assert.deepEqual(serverUsersById.get(msuId)?.userId, targetId);
  assert.equal(serverUsersById.get(msuId)?.manualUserLink, true);
  await flush();
  assert.equal(auditRows.length, 1);
  assert.equal(auditRows[0].action, "SERVER_USER_LINK");
});

test("unlink: clears the binding and STILL pins, so automatic linking can't re-bind it", async () => {
  const admin = await mintSession("ADMIN");
  const msuId = seedServerUser({ userId: "someone", manualUserLink: false });
  const res = await serverUserPatch(linkReq(msuId, { userId: null }, admin.header), ctxFor(msuId));
  assert.equal(res.status, 200);
  assert.equal(serverUsersById.get(msuId)?.userId, null);
  assert.equal(serverUsersById.get(msuId)?.manualUserLink, true, "an unpinned unlink would be undone on the next poll");
});

test("autoLink: releases the pin without clobbering the current binding", async () => {
  const admin = await mintSession("ADMIN");
  const msuId = seedServerUser({ userId: "user-x", manualUserLink: true });
  const res = await serverUserPatch(linkReq(msuId, { autoLink: true }, admin.header), ctxFor(msuId));
  assert.equal(res.status, 200);
  assert.equal(serverUsersById.get(msuId)?.manualUserLink, false);
  // Left as-is — the next poll/sync re-derives it.
  assert.equal(serverUsersById.get(msuId)?.userId, "user-x");
});

test("link refuses a PURGED account — no identity left to attribute history to", async () => {
  const admin = await mintSession("ADMIN");
  const purgedId = seedDisabledUser("USER", { purged: true });
  const msuId = seedServerUser();
  const res = await serverUserPatch(linkReq(msuId, { userId: purgedId }, admin.header), ctxFor(msuId));
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /purged/);
  assert.equal(serverUsersById.get(msuId)?.userId, null);
});

test("link ACCEPTS a disabled account — a disabled user still owns their watch history", async () => {
  const admin = await mintSession("ADMIN");
  const disabledId = seedDisabledUser("USER");
  const msuId = seedServerUser();
  const res = await serverUserPatch(linkReq(msuId, { userId: disabledId }, admin.header), ctxFor(msuId));
  assert.equal(res.status, 200);
  assert.equal(serverUsersById.get(msuId)?.userId, disabledId);
});

test("link works for a PLEX row and for a server admin — the download-policy guards don't apply", async () => {
  const admin = await mintSession("ADMIN");
  const targetId = seedUser("USER");
  // Both of these are hard-refused for { downloadsEnabled }, but every identity
  // owns watch history that has to land on the right account.
  const plexAdminMsu = seedServerUser({ source: "plex", isServerAdmin: true });
  const linked = await serverUserPatch(linkReq(plexAdminMsu, { userId: targetId }, admin.header), ctxFor(plexAdminMsu));
  assert.equal(linked.status, 200);
  assert.equal(serverUsersById.get(plexAdminMsu)?.userId, targetId);

  const policy = await serverUserPatch(linkReq(plexAdminMsu, { downloadsEnabled: true }, admin.header), ctxFor(plexAdminMsu));
  assert.equal(policy.status, 400, "download policy is still refused for a server admin");
});

test("link: unknown target → 404, unknown server user → 404, empty body → 400", async () => {
  const admin = await mintSession("ADMIN");
  const msuId = seedServerUser();
  const unknown = await serverUserPatch(linkReq(msuId, { userId: "nope" }, admin.header), ctxFor(msuId));
  assert.equal(unknown.status, 404);

  const missing = await serverUserPatch(linkReq("no-such-msu", { userId: seedUser("USER") }, admin.header), ctxFor("no-such-msu"));
  assert.equal(missing.status, 404);

  const empty = await serverUserPatch(linkReq(msuId, {}, admin.header), ctxFor(msuId));
  assert.equal(empty.status, 400);
  await flush();
  assert.equal(auditAttempts.length, 0, "no rejected request may audit a link that didn't happen");
});

test("link + download policy in ONE body is refused whole — the policy is never silently dropped", async () => {
  const admin = await mintSession("ADMIN");
  const targetId = seedUser("USER");
  const msuId = seedServerUser({ source: "jellyfin" });
  for (const body of [
    { userId: targetId, downloadsEnabled: false },
    { userId: null, downloadsEnabled: true },
    { autoLink: true, downloadsEnabled: false },
  ]) {
    const res = await serverUserPatch(linkReq(msuId, body, admin.header), ctxFor(msuId));
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  assert.equal(serverUsersById.get(msuId)?.userId, null);
  assert.equal(serverUsersById.get(msuId)?.manualUserLink, false);
  assert.ok(!txOps.some((o) => o.op.startsWith("mediaServerUser.update")), "nothing may be written");
  await flush();
  assert.equal(auditAttempts.length, 0, "a refused body must not audit a link");
});

test("a DEPARTED server user can still be linked — its history outlives the account", async () => {
  // The likeliest row to need a hand-set binding: the person left the media
  // server (or was pruned), their MediaServerUser was soft-deleted, and their
  // play history is still here (guardrail 28) with no automatic path back to an
  // account. Refusing to link it would strand that history permanently.
  const admin = await mintSession("ADMIN");
  const targetId = seedUser("USER");
  const departed = seedServerUser({ active: false });

  const linked = await serverUserPatch(linkReq(departed, { userId: targetId }, admin.header), ctxFor(departed));
  assert.equal(linked.status, 200);
  assert.equal(serverUsersById.get(departed)?.userId, targetId);
  assert.equal(serverUsersById.get(departed)?.manualUserLink, true);

  // Download policy is still refused — that account no longer exists on the
  // server, so there is nothing to push a policy to.
  const policy = await serverUserPatch(linkReq(departed, { downloadsEnabled: false }, admin.header), ctxFor(departed));
  assert.equal(policy.status, 404);
});

// ── a MANAGE_USERS delegate (no ADMIN bit) — guardrail 34d ─────────────────
//
// Linking an identity is what makes its watch history readable by its new owner
// (/api/play-history/mine*). A delegate can create local accounts with a
// password they choose, so ANY link a delegate could make was a way to read a
// member's history: create a puppet account, point the member's identity at it,
// sign in as the puppet. The older self/admin/server-owner checks didn't stop
// that, so link, unlink and auto-link are ADMIN-only. Delegates keep the
// download-policy half of the route.

test("delegate link: every link, unlink and auto-link is refused — linking is ADMIN-only", async () => {
  const delegate = await mintSession("USER", Permission.MANAGE_USERS);
  const memberAccount = seedUser("USER");
  const puppet = seedUser("USER"); // an ordinary account the delegate could have created
  const msuId = seedServerUser({ userId: memberAccount, manualUserLink: false });
  for (const body of [
    { userId: puppet },
    { userId: delegate.userId },
    { userId: null },
    { autoLink: true },
    // The policy half riding along must not smuggle a link through.
    { downloadsEnabled: false, userId: puppet },
  ]) {
    const res = await serverUserPatch(linkReq(msuId, body, delegate.header), ctxFor(msuId));
    assert.equal(res.status, 403, `${JSON.stringify(body)} from a delegate`);
    assert.match((await res.json()).error, /Only an admin can link or unlink/);
  }
  assert.equal(serverUsersById.get(msuId)?.userId, memberAccount, "the binding must be untouched");
  assert.equal(serverUsersById.get(msuId)?.manualUserLink, false, "the pin must be untouched");
  assert.ok(!txOps.some((o) => o.op.startsWith("mediaServerUser.update")), "nothing may be written");
  await flush();
  assert.equal(auditRows.filter((r) => r.action === "SERVER_USER_LINK").length, 0);
});

test("delegate link: refused before the identity is read — an unknown id is 403, not 404", async () => {
  const delegate = await mintSession("USER", Permission.MANAGE_USERS);
  const res = await serverUserPatch(linkReq("no-such-msu", { userId: seedUser("USER") }, delegate.header), ctxFor("no-such-msu"));
  assert.equal(res.status, 403);
});

test("delegate policy: a MANAGE_USERS delegate still sets a member's Jellyfin download policy", async () => {
  const delegate = await mintSession("USER", Permission.MANAGE_USERS);
  const msuId = seedServerUser({ source: "jellyfin", userId: seedUser("USER") });
  const res = await serverUserPatch(linkReq(msuId, { downloadsEnabled: false }, delegate.header), ctxFor(msuId));
  assert.equal(res.status, 200);
  assert.equal((serverUsersById.get(msuId) as ServerUserRow & { downloadsEnabled?: boolean }).downloadsEnabled, false);
});

test("a single user's download-policy change is audited with its before and after", async () => {
  const delegate = await mintSession("USER", Permission.MANAGE_USERS);
  const msuId = seedServerUser({ source: "jellyfin" });
  (serverUsersById.get(msuId) as ServerUserRow & { downloadsEnabled?: boolean }).downloadsEnabled = true;
  const res = await serverUserPatch(linkReq(msuId, { downloadsEnabled: false }, delegate.header), ctxFor(msuId));
  assert.equal(res.status, 200);
  await flush();
  const row = auditRows.find((r) => r.target === `mediaServerUser:${msuId}`);
  assert.ok(row, "the policy change must leave an audit row");
  assert.equal(row.action, "SERVER_USERS_BULK");
  const details = JSON.parse(row.details as string) as Record<string, unknown>;
  assert.equal(details.before, true);
  assert.equal(details.downloadsEnabled, false);
  assert.equal(details.targetCount, 1);
});

test("a policy change on a Jellyfin server with no URL or API key answers pushed: false with the warning, and audits no push", async () => {
  const admin = await mintSession("ADMIN");
  const msuId = seedServerUser({ source: "jellyfin" });
  Object.assign(serverUsersById.get(msuId)!, { downloadsEnabled: true, serverInstance: "", sourceUserId: "jf-u1" });
  // No jellyfinUrl/jellyfinApiKey settings seeded: nothing can be sent.
  const res = await serverUserPatch(linkReq(msuId, { downloadsEnabled: false }, admin.header), ctxFor(msuId));
  assert.equal(res.status, 200);
  const body = await res.json() as { ok: boolean; pushed: boolean; warning?: string };
  assert.equal(body.ok, true);
  assert.equal(body.pushed, false, "nothing reached a server, so the answer must not say it was pushed");
  assert.equal(typeof body.warning, "string");
  assert.deepEqual(fetchCalls, []);
  // The stored value is still saved.
  assert.equal((serverUsersById.get(msuId) as ServerUserRow & { downloadsEnabled?: boolean }).downloadsEnabled, false);
  await flush();
  const row = auditRows.find((r) => r.target === `mediaServerUser:${msuId}`);
  assert.ok(row);
  assert.equal((JSON.parse(row.details as string) as Record<string, unknown>).pushed, 0);
});

test("a policy change on a configured Jellyfin server answers pushed: true once the policy POST went out", async () => {
  const admin = await mintSession("ADMIN");
  settings.set("jellyfinUrl", JF_BASE);
  settings.set("jellyfinApiKey", "jf-key-1");
  const msuId = seedServerUser({ source: "jellyfin" });
  Object.assign(serverUsersById.get(msuId)!, { downloadsEnabled: true, serverInstance: "", sourceUserId: "jf-u1" });
  respond = (url) => {
    if (url.pathname === "/Users/jf-u1") return okJson({ Id: "jf-u1", Policy: { IsAdministrator: false, EnableContentDownloading: true } });
    if (url.pathname === "/Users/jf-u1/Policy") return new Response(null, { status: 204 });
    throw new Error(`unexpected Jellyfin fetch ${url}`);
  };
  const res = await serverUserPatch(linkReq(msuId, { downloadsEnabled: false }, admin.header), ctxFor(msuId));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, pushed: true });
  assert.ok(fetchCalls.some((c) => c.method === "POST" && c.url.pathname === "/Users/jf-u1/Policy"));
  await flush();
  const row = auditRows.find((r) => r.target === `mediaServerUser:${msuId}`);
  assert.equal((JSON.parse(row!.details as string) as Record<string, unknown>).pushed, 1);
});

test("an ADMIN may still link anything, including to themselves and the server owner's identity", async () => {
  const admin = await mintSession("ADMIN");
  const owner = seedServerUser({ source: "plex", isServerAdmin: true });
  const res = await serverUserPatch(linkReq(owner, { userId: admin.userId }, admin.header), ctxFor(owner));
  assert.equal(res.status, 200);
  assert.equal(serverUsersById.get(owner)?.userId, admin.userId);
});

test("link: no session → 401, non-admin → 403, and the binding is untouched", async () => {
  const msuId = seedServerUser();
  const targetId = seedUser("USER");
  const anon = await serverUserPatch(
    req(`http://localhost:3000/api/admin/server-users/${msuId}`, {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ userId: targetId }),
    }),
    ctxFor(msuId),
  );
  assert.equal(anon.status, 401);

  const user = await mintSession("USER");
  const forbidden = await serverUserPatch(linkReq(msuId, { userId: targetId }, user.header), ctxFor(msuId));
  assert.equal(forbidden.status, 403);
  assert.equal(serverUsersById.get(msuId)?.userId, null);
});

// ════════════════════════════════════════════════════════════════════════════
// Last-admin protection + self-guard (no lockout, no double-audit)
// ════════════════════════════════════════════════════════════════════════════

test("role-change: demoting the LAST admin → 400 (CAS matched 0 rows) with no audit", async () => {
  const admin = await mintSession("ADMIN");
  const targetId = seedUser("ADMIN");
  casRows = 0; // no other active admin remains → the CAS refuses the demotion
  const res = await userPatch(req(`http://localhost:3000/api/admin/users/${targetId}`, { method: "PATCH", headers: { ...admin.header, "content-type": "application/json" }, body: JSON.stringify({ role: "USER" }) }), ctxFor(targetId));
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: "Cannot demote the last admin" });
  await flush();
  assert.equal(auditAttempts.length, 0, "a refused demotion must not audit a role change that didn't happen");
});

test("role-change: a purged account is refused 400 and nothing changes; a merely disabled one still can be re-roled", async () => {
  const admin = await mintSession("ADMIN");
  const patchRole = (id: string) =>
    userPatch(req(`http://localhost:3000/api/admin/users/${id}`, { method: "PATCH", headers: { ...admin.header, "content-type": "application/json" }, body: JSON.stringify({ role: "ISSUE_ADMIN" }) }), ctxFor(id));
  const purged = seedDisabledUser("USER", { purged: true });
  assert.equal((await patchRole(purged)).status, 400);
  assert.equal(usersById.get(purged)?.role, "USER");
  const disabled = seedDisabledUser("USER");
  assert.equal((await patchRole(disabled)).status, 200);
});

test("session revoke is rate limited per admin: the 31st call in a minute is 429 and revokes nothing", async () => {
  const admin = await mintSession("ADMIN");
  const targetId = seedUser("USER");
  const call = () => sessionsRevoke(req(`http://localhost:3000/api/admin/users/${targetId}/sessions`, { method: "DELETE", headers: { ...admin.header, "content-type": "application/json" }, body: JSON.stringify({}) }), ctxFor(targetId));
  for (let i = 0; i < 30; i++) assert.equal((await call()).status, 400);
  assert.equal((await call()).status, 429);
});

test("user-delete: deleting the LAST admin → 400 (LastAdminError) with no audit", async () => {
  const admin = await mintSession("ADMIN");
  const targetId = seedUser("ADMIN");
  casRows = 0; // deactivateUserInTx's last-admin CAS throws LastAdminError
  const res = await userDelete(req(`http://localhost:3000/api/admin/users/${targetId}`, { method: "DELETE", headers: admin.header }), ctxFor(targetId));
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: "Cannot disable the last admin" });
  await flush();
  assert.equal(auditAttempts.length, 0);
});

test("an account removed while the request waits for lock 42 → 404 for a promotion, a demotion, a disable and a 2FA reset — never a 500 or a false 'last admin'", async () => {
  const admin = await mintSession("ADMIN");
  const patch = (id: string, role: string) =>
    userPatch(req(`http://localhost:3000/api/admin/users/${id}`, { method: "PATCH", headers: { ...admin.header, "content-type": "application/json" }, body: JSON.stringify({ role }) }), ctxFor(id));
  const vanishUnderLock = (id: string) => {
    onTxLock = (sql) => { if (sql === USER_ROLE_LOCK_SQL) usersById.delete(id); };
  };

  const promoted = seedUser("USER");
  vanishUnderLock(promoted);
  const promote = await patch(promoted, "ADMIN");
  assert.equal(promote.status, 404);
  assert.deepEqual(await promote.json(), { error: "Not found" });

  const demoted = seedUser("ADMIN");
  vanishUnderLock(demoted);
  casRows = 0; // the CAS would match nothing for a vanished row
  const demote = await patch(demoted, "USER");
  assert.equal(demote.status, 404, "a vanished admin is not 'the last admin'");

  const disabled = seedUser("USER");
  vanishUnderLock(disabled);
  const del = await userDelete(req(`http://localhost:3000/api/admin/users/${disabled}`, { method: "DELETE", headers: admin.header }), ctxFor(disabled));
  assert.equal(del.status, 404);

  const reset = seedUser("USER");
  vanishUnderLock(reset);
  const mfa = await userMfaReset(req(`http://localhost:3000/api/admin/users/${reset}/mfa`, { method: "DELETE", headers: admin.header }), ctxFor(reset));
  assert.equal(mfa.status, 404);

  assert.deepEqual(
    txOps.filter((o) => o.op === "user.update" || o.op === "$executeRaw" || o.op === "authSession.deleteMany" || o.op.endsWith(".deleteMany")).map((o) => o.op),
    [],
    "nothing is written for a row that is gone",
  );
  await flush();
  assert.equal(auditAttempts.length, 0);
});

test("user-delete racing another disable of the same ADMIN: the locked re-read sees it disabled → 200 {ok:true}, no second deactivate, no audit", async () => {
  const admin = await mintSession("ADMIN");
  const targetId = seedUser("ADMIN");
  // A double submit: the first disable commits while this one waits for lock 42.
  onTxLock = (sql) => { if (sql === USER_ROLE_LOCK_SQL) usersById.get(targetId)!.deactivatedAt = new Date(); };
  casRows = 0; // re-running the CAS on the disabled row would match nothing → LastAdminError
  const res = await userDelete(req(`http://localhost:3000/api/admin/users/${targetId}`, { method: "DELETE", headers: admin.header }), ctxFor(targetId));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(txOps.filter((o) => o.op === "$executeRaw" || o.op === "authSession.deleteMany").length, 0);
  assert.equal(shouldForceDbCheck(targetId, "no-session"), false, "this request changed nothing, so it marks nothing");
  await flush();
  assert.equal(auditAttempts.length, 0, "the disable that did it wrote its own audit row");
});

test("user-delete: a MANAGE_USERS delegate is refused for a role-USER target carrying the ADMIN bit", async () => {
  const delegate = await mintSession("USER", Permission.MANAGE_USERS);
  const targetId = seedUser("USER");
  usersById.get(targetId)!.permissions = Permission.ADMIN;
  const res = await userDelete(req(`http://localhost:3000/api/admin/users/${targetId}`, { method: "DELETE", headers: delegate.header }), ctxFor(targetId));
  assert.equal(res.status, 403);
  assert.equal(usersById.get(targetId)!.deactivatedAt, null);
  assert.equal(txOps.filter((o) => o.op === "authSession.deleteMany").length, 0);
});

test("role-change: changing your OWN role → 400, no update, no audit", async () => {
  const admin = await mintSession("ADMIN");
  const res = await userPatch(req(`http://localhost:3000/api/admin/users/${admin.userId}`, { method: "PATCH", headers: { ...admin.header, "content-type": "application/json" }, body: JSON.stringify({ role: "USER" }) }), ctxFor(admin.userId));
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: "Cannot change your own role" });
  assert.equal(txOps.filter((o) => o.op === "$executeRaw" || o.op === "user.update(top)").length, 0);
  await flush();
  assert.equal(auditAttempts.length, 0);
});

// ── every single-field PATCH branch shares one write/audit/answer tail ──────

const FIELD_BRANCHES: Array<{ body: Record<string, unknown>; field: string; action: string; resigns: boolean }> = [
  { body: { mediaServer: "plex" }, field: "mediaServer", action: "SETTINGS_CHANGE", resigns: true },
  { body: { maxContentRating: "PG-13" }, field: "maxContentRating", action: "SETTINGS_CHANGE", resigns: true },
  { body: { permissions: "16" }, field: "permissions", action: "USER_PERMISSIONS_CHANGE", resigns: true },
  { body: { instanceGrants: {} }, field: "instanceGrants", action: "USER_PERMISSIONS_CHANGE", resigns: true },
  { body: { mediaServerGrants: {} }, field: "mediaServerGrants", action: "USER_PERMISSIONS_CHANGE", resigns: true },
  { body: { movieQuotaLimit: 5 }, field: "movieQuotaLimit", action: "SETTINGS_CHANGE", resigns: true },
  // Notification preferences don't ride the session token.
  { body: { notifyOnApproved: false }, field: "notifyOnApproved", action: "SETTINGS_CHANGE", resigns: false },
];

// The grant edits write inside a transaction (they read the instance registries
// under a lock first); every other field writes on the top-level client.
const isUserWrite = (o: TxOp) => o.op === "user.update(top)" || o.op === "user.update";
const registerNamed = (key: "plexInstances" | "jellyfinInstances" | "arrRadarrInstances" | "arrSonarrInstances", ...slugs: string[]) =>
  settings.set(key, JSON.stringify(slugs.map((slug) => ({ slug, name: slug, restricted: true }))));

const fieldPatch = (header: Record<string, string>, id: string, body: unknown) =>
  userPatch(req(`http://localhost:3000/api/admin/users/${id}`, { method: "PATCH", headers: { ...header, "content-type": "application/json" }, body: JSON.stringify(body) }), ctxFor(id));

test("field PATCH: each branch answers { id, <field> }, writes once, audits once and re-signs only token fields", async () => {
  for (const c of FIELD_BRANCHES) {
    auditRows.length = 0;
    txOps = [];
    const admin = await mintSession("ADMIN", Permission.ADMIN);
    const targetId = seedUser("USER");
    const res = await fieldPatch(admin.header, targetId, c.body);
    assert.equal(res.status, 200, c.field);
    const json = await res.json();
    assert.deepEqual(Object.keys(json).sort(), ["id", c.field].sort(), c.field);
    assert.equal(json.id, targetId);
    assert.equal(txOps.filter(isUserWrite).length, 1, `${c.field}: one write`);
    await flush();
    assert.equal(auditRows.length, 1, `${c.field}: one audit row`);
    assert.equal(auditRows[0].action, c.action, c.field);
    assert.equal(auditRows[0].target, `user:${targetId}`, c.field);
    assert.equal(shouldForceDbCheck(targetId, "no-session"), c.resigns, `${c.field}: session re-sign`);
  }
});

test("field PATCH: a body naming two fields is refused whole — nothing written, nothing audited", async () => {
  const admin = await mintSession("ADMIN", Permission.ADMIN);
  const targetId = seedUser("USER");
  txOps = [];
  auditRows.length = 0;
  for (const body of [{ mediaServer: "plex", role: "ADMIN" }, { movieQuotaLimit: 5, movieQuotaDays: 30 }, { notifyOnApproved: false, emailOnApproved: false }]) {
    const res = await fieldPatch(admin.header, targetId, body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match((await res.json()).error, /one field per request/);
  }
  assert.equal(txOps.filter((o) => o.op === "user.update(top)").length, 0);
  await flush();
  assert.equal(auditRows.length, 0);
});

test("field PATCH: a quota window of 0 days is stored as no value — both mean the 7-day default", async () => {
  const admin = await mintSession("ADMIN", Permission.ADMIN);
  const targetId = seedUser("USER");
  txOps = [];
  const res = await fieldPatch(admin.header, targetId, { movieQuotaDays: 0 });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { id: targetId, movieQuotaDays: null });
  const write = txOps.find((o) => o.op === "user.update(top)");
  assert.deepEqual((write?.args as { data: unknown }).data, { movieQuotaDays: null });
});

test("field PATCH: the grant-map audits record what the map held BEFORE, so a removed grant is visible", async () => {
  const admin = await mintSession("ADMIN", Permission.ADMIN);
  const targetId = seedUser("USER");
  usersById.get(targetId)!.instanceGrants = { anime: { request: true } };
  usersById.get(targetId)!.mediaServerGrants = { plex: { remote: { view: true } } };
  auditRows.length = 0;
  assert.equal((await fieldPatch(admin.header, targetId, { instanceGrants: {} })).status, 200);
  assert.equal((await fieldPatch(admin.header, targetId, { mediaServerGrants: {} })).status, 200);
  await flush();
  const [instance, media] = auditRows.map((r) => JSON.parse(r.details as string) as Record<string, unknown>);
  assert.deepEqual(instance.before, { anime: { request: true } });
  assert.deepEqual(media.before, { plex: { remote: { view: true } } });
});

test("field PATCH: a delegate may not edit a role-USER account that carries the ADMIN bit", async () => {
  const delegate = await mintSession("USER", Permission.MANAGE_USERS);
  const targetId = seedUser("USER");
  usersById.get(targetId)!.permissions = Permission.ADMIN;
  txOps = [];
  const res = await fieldPatch(delegate.header, targetId, { notifyOnApproved: false });
  assert.equal(res.status, 403);
  assert.equal(txOps.filter((o) => o.op === "user.update(top)").length, 0);
});

test("field PATCH: a row deleted between a branch's read and its write is 404, never a P2025 500, and audits nothing", async () => {
  topUserUpdateError = Object.assign(new Error("Record to update not found."), { name: "PrismaClientKnownRequestError", code: "P2025" });
  for (const c of FIELD_BRANCHES) {
    const admin = await mintSession("ADMIN", Permission.ADMIN);
    const targetId = seedUser("USER");
    const res = await fieldPatch(admin.header, targetId, c.body);
    assert.equal(res.status, 404, c.field);
    assert.equal(shouldForceDbCheck(targetId, "no-session"), false, `${c.field}: nothing changed, nothing to re-sign`);
  }
  await flush();
  assert.equal(auditAttempts.length, 0);
});

// ════════════════════════════════════════════════════════════════════════════
// Concurrent-delete race → 404 not 500 (trash-application delete)
// ════════════════════════════════════════════════════════════════════════════

function enableTrash(on: boolean): void {
  if (on) settings.set("trashGuidesEnabled", "true");
  else settings.delete("trashGuidesEnabled");
  invalidateFeatureFlagCache();
}

test("trash-application: both verbs answer 403 while the TRaSH integration is off, and change nothing", async () => {
  const admin = await mintSession("ADMIN");
  enableTrash(false);
  trashAppsById.set("ta0", { id: "ta0", trashSpec: { trashId: "off", kind: "cf" } });
  const del = await trashDelete(req("http://localhost:3000/api/admin/trash-guides/applications/ta0", { method: "DELETE", headers: admin.header }), ctxFor("ta0"));
  const patch = await trashPatch(req("http://localhost:3000/api/admin/trash-guides/applications/ta0", { method: "PATCH", headers: { ...admin.header, "content-type": "application/json" }, body: JSON.stringify({ enabled: false }) }), ctxFor("ta0"));
  assert.equal(del.status, 403);
  assert.equal(patch.status, 403);
  assert.ok(trashAppsById.has("ta0"));
  assert.equal(txOps.filter((o) => o.op.startsWith("trashApplication.")).length, 0);
});

test("trash-application toggle: an unknown id is a 404 from the write itself, and a known one is audited", async () => {
  const admin = await mintSession("ADMIN");
  enableTrash(true);
  const patch = (id: string) => trashPatch(req(`http://localhost:3000/api/admin/trash-guides/applications/${id}`, { method: "PATCH", headers: { ...admin.header, "content-type": "application/json" }, body: JSON.stringify({ enabled: false }) }), ctxFor(id));
  assert.equal((await patch("nope")).status, 404);
  trashAppsById.set("ta3", { id: "ta3", trashSpec: { trashId: "t3", kind: "cf" } });
  assert.equal((await patch("ta3")).status, 200);
  await flush();
  assert.equal(auditRows.at(-1)?.target, "trash:application-toggle");
});

test("trash-application delete: a concurrent delete (P2025) → 404, not a 500", async () => {
  const admin = await mintSession("ADMIN");
  enableTrash(true);
  trashAppsById.set("ta1", { id: "ta1", trashSpec: { trashId: "abc", kind: "quality" } });
  trashDeleteCount = 0; // the row vanished before the delete reached it
  const res = await trashDelete(req("http://localhost:3000/api/admin/trash-guides/applications/ta1", { method: "DELETE", headers: admin.header }), ctxFor("ta1"));
  assert.equal(res.status, 404, "a lost race must map to 404, never surface an unhandled P2025 as 500");
  await flush();
  assert.equal(auditAttempts.length, 0, "nothing was deleted, so nothing is audited");
});

test("trash-application delete: happy path → 200 and an audit row (this route awaits logAudit inside the request)", async () => {
  const admin = await mintSession("ADMIN");
  enableTrash(true);
  trashAppsById.set("ta2", { id: "ta2", trashSpec: { trashId: "xyz", kind: "cf" } });
  trashDeleteCount = 1;
  const res = await trashDelete(req("http://localhost:3000/api/admin/trash-guides/applications/ta2", { method: "DELETE", headers: admin.header }), ctxFor("ta2"));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  await flush();
  assert.equal(auditRows.length, 1);
  assert.equal(auditRows[0].target, "trash:application-delete");
});

// ════════════════════════════════════════════════════════════════════════════
// Body caps (guardrail 30)
// ════════════════════════════════════════════════════════════════════════════

test("GUARDRAIL 30 (Plex terminate): an over-cap Content-Length → 413 before any fetch", async () => {
  const admin = await mintSession("ADMIN");
  settings.set("plexServerUrl", PLEX_BASE);
  settings.set("plexAdminToken", "plex-token-1");
  const res = await plexTerminate(req("http://localhost:3000/api/admin/play-history/terminate-session", {
    method: "POST",
    headers: { ...admin.header, "content-type": "application/json", "content-length": String(16384 + 1) },
    body: JSON.stringify({ sessionKey: "77" }),
  }), undefined);
  assert.equal(res.status, 413, "readJsonCapped must reject an over-cap body");
  assert.equal(fetchCalls.length, 0, "the cap fires before the handler touches Plex");
});

test("GUARDRAIL 30 (role-change): malformed JSON → 400 before any mutation", async () => {
  const admin = await mintSession("ADMIN");
  const targetId = seedUser("USER");
  const res = await userPatch(req(`http://localhost:3000/api/admin/users/${targetId}`, { method: "PATCH", headers: { ...admin.header, "content-type": "application/json" }, body: "{not json" }), ctxFor(targetId));
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: "Invalid request body" });
  assert.equal(txOps.filter((o) => o.op === "$executeRaw" || o.op === "user.update(top)").length, 0);
});

// ════════════════════════════════════════════════════════════════════════════
// DB restore (/api/admin/backup/db-import) — pre-import GATING only.
// The guardrail-26 audit-throw path is SKIPPED: reaching it needs a real
// PBKDF2-decryptable blob + a live DB (processBackupImport), un-stubbable here.
// ════════════════════════════════════════════════════════════════════════════

test("db-import: no session → 401 (withAdmin fronts the destructive restore)", async () => {
  const res = await dbImport(req("http://localhost:3000/api/admin/backup/db-import", { method: "POST", body: "x" }), undefined);
  assert.equal(res.status, 401);
});

test("db-import: BACKUP_DB_PASSWORD unset OR too short → 503 before touching the body", async () => {
  const admin = await mintSession("ADMIN");
  // beforeEach deletes BACKUP_DB_PASSWORD → the "not configured" gate.
  const unset = await dbImport(req("http://localhost:3000/api/admin/backup/db-import", { method: "POST", headers: admin.header, body: "x" }), undefined);
  assert.equal(unset.status, 503);
  process.env.BACKUP_DB_PASSWORD = "short"; // < 12 chars → the "too short" gate
  const short = await dbImport(req("http://localhost:3000/api/admin/backup/db-import", { method: "POST", headers: admin.header, body: "x" }), undefined);
  assert.equal(short.status, 503);
});

// ── privilege-bearing PATCH branches ────────────────────────────────────────

test("a permissions mask of 0 is refused — storing it silently RESTORES the role preset", async () => {
  // effectivePermissions() treats 0 as the "row was never seeded" sentinel and
  // maps it back to the role's default preset. So unchecking the last box in the
  // permissions editor (which PATCHes "0") read as a total revocation everywhere
  // an operator can see — modal, DB column, audit row — while the user silently
  // kept REQUEST/REQUEST_MOVIE/REQUEST_TV on their very next request.
  const admin = await mintSession("ADMIN", 1n); // ADMIN superbit
  const targetId = seedUser("USER");
  const res = await userPatch(
    req(`http://localhost:3000/api/admin/users/${targetId}`, {
      method: "PATCH",
      headers: { ...admin.header, "content-type": "application/json" },
      body: JSON.stringify({ permissions: "0" }),
    }),
    ctxFor(targetId),
  );
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /resolves back to the role's default preset/);
  assert.equal(usersById.get(targetId)!.permissions, 0n, "the row must be left untouched");

  // A non-zero mask still writes normally.
  const ok = await userPatch(
    req(`http://localhost:3000/api/admin/users/${targetId}`, {
      method: "PATCH",
      headers: { ...admin.header, "content-type": "application/json" },
      body: JSON.stringify({ permissions: "16" }),
    }),
    ctxFor(targetId),
  );
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { id: targetId, permissions: "16" });
});

test("a MANAGE_USERS delegate cannot grant ITSELF instance access, quota, or a content-rating cap", async () => {
  // `role` and `permissions` each carry an isSelf gate; these three branches had
  // none, and every one ends in invalidateUserSession(id) — which re-signs the
  // JWT from the DB column, so a self-grant lands on the delegate's next request.
  const MANAGE_USERS = 1n << 1n;
  const delegate = await mintSession("USER", MANAGE_USERS);
  usersById.set(delegate.userId, {
    id: delegate.userId, role: "USER", permissions: MANAGE_USERS, name: "Delegate",
    email: "delegate@example.com", mediaServer: null, notificationEmail: null,
    sessionsRevokedAt: null, passwordChangedAt: null, deactivatedAt: null, purgedAt: null,
  });

  for (const body of [
    { instanceGrants: { anime: { request: true, autoApprove: true } } },
    // Visibility on a RESTRICTED media server is privilege-bearing for the same
    // reason: it decides whether that server's library is available to them.
    { mediaServerGrants: { plex: { remote: { view: true } } } },
    { movieQuotaLimit: 100000 },
    { maxContentRating: null },
  ]) {
    const res = await userPatch(
      req(`http://localhost:3000/api/admin/users/${delegate.userId}`, {
        method: "PATCH",
        headers: { ...delegate.header, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      ctxFor(delegate.userId),
    );
    assert.equal(res.status, 403, `self-edit of ${Object.keys(body)[0]} must be refused`);
  }

  // The same delegate may still edit SOMEONE ELSE — this gate is about self-service only.
  const targetId = seedUser("USER");
  const other = await userPatch(
    req(`http://localhost:3000/api/admin/users/${targetId}`, {
      method: "PATCH",
      headers: { ...delegate.header, "content-type": "application/json" },
      body: JSON.stringify({ maxContentRating: null }),
    }),
    ctxFor(targetId),
  );
  assert.equal(other.status, 200);
});

test("delegate SUBSET rule: a MANAGE_USERS delegate cannot hand ANOTHER account bits, grants or a cap it does not hold itself", async () => {
  // The self gate above is defeated in two requests by a sock-puppet (POST
  // /api/admin/users) or an accomplice — the target is not "self". So a non-ADMIN
  // caller may grant only what it holds: permission bits inside its own effective
  // mask, instance access / server visibility it can itself use, and a content
  // cap no looser than its own.
  const MANAGE_USERS = 1n << 1n;
  const MANAGE_REQUESTS = 1n << 2n;
  const delegate = await mintSession("USER", MANAGE_USERS);
  usersById.get(delegate.userId)!.maxContentRating = "PG-13";
  const targetId = seedUser("USER");
  const patch = (body: unknown) => userPatch(
    req(`http://localhost:3000/api/admin/users/${targetId}`, {
      method: "PATCH",
      headers: { ...delegate.header, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    ctxFor(targetId),
  );

  for (const body of [
    { permissions: (MANAGE_USERS | MANAGE_REQUESTS).toString() }, // a bit the caller lacks
    { instanceGrants: { anime: { request: true } } },             // no REQUEST bits ⇒ can't request anywhere
    { instanceGrants: { anime: { autoApprove: true } } },         // no AUTO_APPROVE ⇒ can't auto-approve
    { mediaServerGrants: { plex: { remote: { view: true } } } },  // unregistered slug ⇒ judged restricted, no grant held
    { maxContentRating: "R" },                                    // looser than the caller's PG-13
    { maxContentRating: null },                                   // clearing the cap is the loosest value of all
  ]) {
    const res = await patch(body);
    assert.equal(res.status, 403, `${JSON.stringify(body)} must be refused`);
    assert.equal(usersById.get(targetId)!.permissions, 0n, "the row must be left untouched");
  }
  assert.equal(txOps.filter((o) => o.op === "user.update(top)").length, 0, "no write landed for any refused grant");

  // Inside the caller's own envelope the same delegate still manages the account.
  assert.equal((await patch({ permissions: MANAGE_USERS.toString() })).status, 200);
  assert.equal((await patch({ maxContentRating: "PG" })).status, 200);
  assert.equal((await patch({ instanceGrants: { anime: { request: false, autoApprove: false } } })).status, 200, "a no-op entry grants nothing");

  // An ADMIN caller is never subset-bounded.
  const admin = await mintSession("ADMIN", 1n);
  const adminRes = await userPatch(
    req(`http://localhost:3000/api/admin/users/${targetId}`, {
      method: "PATCH",
      headers: { ...admin.header, "content-type": "application/json" },
      body: JSON.stringify({ permissions: (MANAGE_USERS | MANAGE_REQUESTS).toString() }),
    }),
    ctxFor(targetId),
  );
  assert.equal(adminRes.status, 200);
});

test("delegate SUBSET rule judges only what a grant edit ADDS: a delegate may keep or remove a grant it lacks, never add or widen one", async () => {
  // The editor sends the whole map back on every change. Judging every entry
  // meant a delegate could not touch the grants of anyone an ADMIN had given a
  // grant the delegate lacks — not even to take it away.
  const MANAGE_USERS = 1n << 1n;
  const delegate = await mintSession("USER", MANAGE_USERS);
  const targetId = seedUser("USER");
  usersById.get(targetId)!.instanceGrants = { anime: { request: true } };
  usersById.get(targetId)!.mediaServerGrants = { plex: { remote: { view: true } } };
  const patch = (body: unknown) => userPatch(
    req(`http://localhost:3000/api/admin/users/${targetId}`, {
      method: "PATCH",
      headers: { ...delegate.header, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    ctxFor(targetId),
  );

  assert.equal((await patch({ instanceGrants: { anime: { request: true } } })).status, 200, "an unchanged entry hands out nothing");
  assert.equal((await patch({ instanceGrants: { anime: { request: false } } })).status, 200, "narrowing is allowed");
  assert.equal((await patch({ instanceGrants: {} })).status, 200, "removing is allowed");
  assert.equal((await patch({ mediaServerGrants: { plex: { remote: { view: true } } } })).status, 200, "an unchanged view hands out nothing");
  assert.equal((await patch({ mediaServerGrants: {} })).status, 200, "removing a view is allowed");

  const writesBefore = txOps.filter((o) => o.op === "user.update").length;
  assert.equal((await patch({ instanceGrants: { anime: { request: true, autoApprove: true } } })).status, 403, "widening an entry is judged");
  assert.equal((await patch({ instanceGrants: { anime: { request: true }, kids: { request: true } } })).status, 403, "a new entry is judged");
  assert.equal((await patch({ mediaServerGrants: { plex: { remote: { view: true } }, jellyfin: { remote: { view: true } } } })).status, 403, "a view on another server is judged");
  assert.equal(txOps.filter((o) => o.op === "user.update").length, writesBefore, "a refused edit writes nothing");
});

test("delegate SUBSET rule reads the target's stored grants inside the write's transaction, never a copy from before the lock", async () => {
  // An ADMIN revokes the target's grant while the delegate's edit waits for
  // the lock. The delegate's map still carries it; judged against the stale
  // copy it would read as "unchanged" and quietly hand the grant back.
  const MANAGE_USERS = 1n << 1n;
  const delegate = await mintSession("USER", MANAGE_USERS);
  const targetId = seedUser("USER");
  usersById.get(targetId)!.instanceGrants = { anime: { request: true } };
  usersById.get(targetId)!.mediaServerGrants = { plex: { remote: { view: true } } };
  onTxLock = (sql) => {
    if (sql !== USER_ROLE_LOCK_SQL) return;
    usersById.get(targetId)!.instanceGrants = {};
    usersById.get(targetId)!.mediaServerGrants = {};
  };
  for (const body of [
    { instanceGrants: { anime: { request: true } } },
    { mediaServerGrants: { plex: { remote: { view: true } } } },
  ]) {
    usersById.get(targetId)!.instanceGrants = { anime: { request: true } };
    usersById.get(targetId)!.mediaServerGrants = { plex: { remote: { view: true } } };
    const res = await userPatch(
      req(`http://localhost:3000/api/admin/users/${targetId}`, {
        method: "PATCH",
        headers: { ...delegate.header, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      ctxFor(targetId),
    );
    assert.equal(res.status, 403, `${Object.keys(body)[0]}: a grant revoked meanwhile is a new grant`);
  }
  assert.equal(txOps.filter((o) => o.op === "user.update").length, 0, "nothing was written back");
});

test("delegate SUBSET rule judges only what a permissions edit ADDS: a delegate may toggle a bit on an account holding a bit it lacks, never add one", async () => {
  // The editor sends the target's whole mask back with one box toggled. Judged
  // on the whole mask, any change to an account an ADMIN had given AUTO_APPROVE
  // was refused for a delegate without it.
  const baseline = Permission.REQUEST | Permission.REQUEST_MOVIE | Permission.REQUEST_TV;
  const delegate = await mintSession("USER", Permission.MANAGE_USERS | baseline | Permission.QUOTA_UNLIMITED);
  const targetId = seedUser("USER");
  usersById.get(targetId)!.permissions = baseline | Permission.AUTO_APPROVE | Permission.QUOTA_UNLIMITED;
  const patch = (mask: bigint) => userPatch(
    req(`http://localhost:3000/api/admin/users/${targetId}`, {
      method: "PATCH",
      headers: { ...delegate.header, "content-type": "application/json" },
      body: JSON.stringify({ permissions: mask.toString() }),
    }),
    ctxFor(targetId),
  );
  txOps = [];
  assert.equal((await patch(baseline | Permission.AUTO_APPROVE)).status, 200, "QUOTA_UNLIMITED off, AUTO_APPROVE kept");
  assert.equal((await patch(baseline)).status, 200, "removing a bit the delegate lacks is allowed");
  assert.equal(txOps.filter((o) => o.op === "user.update").length, 2);

  const plain = seedUser("USER");
  usersById.get(plain)!.permissions = baseline;
  txOps = [];
  const added = await userPatch(
    req(`http://localhost:3000/api/admin/users/${plain}`, {
      method: "PATCH",
      headers: { ...delegate.header, "content-type": "application/json" },
      body: JSON.stringify({ permissions: (baseline | Permission.AUTO_APPROVE).toString() }),
    }),
    ctxFor(plain),
  );
  assert.equal(added.status, 403, "adding a bit the delegate lacks is refused");
  assert.equal(txOps.filter((o) => o.op.startsWith("user.update")).length, 0, "nothing written");

  // An ADMIN removes AUTO_APPROVE while the delegate's edit waits for lock 42:
  // the mask it sends back still carries it, which now ADDS it.
  usersById.get(targetId)!.permissions = baseline | Permission.AUTO_APPROVE | Permission.QUOTA_UNLIMITED;
  onTxLock = (sql) => { if (sql === USER_ROLE_LOCK_SQL) usersById.get(targetId)!.permissions = baseline | Permission.QUOTA_UNLIMITED; };
  txOps = [];
  assert.equal((await patch(baseline | Permission.AUTO_APPROVE)).status, 403, "a bit revoked meanwhile is a new grant");
  assert.equal(txOps.filter((o) => o.op === "user.update").length, 0);
});

test("maintenance: a MANAGE_USERS delegate's account writes are refused 503, an ADMIN's are not, and the reads stay open", async () => {
  const { PATCH: serverUsersSettingsPatch } = await import("../src/app/api/admin/server-users/route.ts");
  const { POST: serverUsersBulk } = await import("../src/app/api/admin/server-users/bulk/route.ts");
  const { POST: userCreate } = await import("../src/app/api/admin/users/route.ts");
  const MANAGE_USERS = 1n << 1n;
  settings.set("maintenanceEnabled", "true");
  settings.set("maintenanceMessage", "Back soon");
  const delegate = await mintSession("USER", MANAGE_USERS);
  const admin = await mintSession("ADMIN", 1n);
  const targetId = seedUser("USER");
  const sessionHolder = await mintSession("USER", 0n);
  serverUsersById.set("su-maint", { id: "su-maint", source: "jellyfin", username: "u", active: true, isServerAdmin: false, userId: null, manualUserLink: false });

  const json = (h: Record<string, string>, method: string, url: string, body?: unknown) => req(url, {
    method, headers: { ...h, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const writes = (h: Record<string, string>) => [
    ["users PATCH", () => userPatch(json(h, "PATCH", `http://localhost:3000/api/admin/users/${targetId}`, { movieQuotaLimit: 5 }), ctxFor(targetId))],
    ["users DELETE", () => userDelete(json(h, "DELETE", `http://localhost:3000/api/admin/users/${targetId}`), ctxFor(targetId))],
    ["sessions DELETE", () => sessionsRevoke(json(h, "DELETE", `http://localhost:3000/api/admin/users/${sessionHolder.userId}/sessions`), ctxFor(sessionHolder.userId))],
    ["reactivate POST", () => userReactivate(json(h, "POST", `http://localhost:3000/api/admin/users/${targetId}/reactivate`), ctxFor(targetId))],
    ["purge POST", () => userPurge(json(h, "POST", `http://localhost:3000/api/admin/users/${targetId}/purge`, {}), ctxFor(targetId))],
    ["mfa DELETE", () => userMfaReset(json(h, "DELETE", `http://localhost:3000/api/admin/users/${targetId}/mfa`), ctxFor(targetId))],
    ["server-users PATCH", () => serverUserPatch(json(h, "PATCH", "http://localhost:3000/api/admin/server-users/su-maint", { downloadsEnabled: false }), ctxFor("su-maint"))],
    ["server-users settings PATCH", () => serverUsersSettingsPatch(json(h, "PATCH", "http://localhost:3000/api/admin/server-users", { autoDisableNew: true }), undefined)],
    ["server-users bulk POST", () => serverUsersBulk(json(h, "POST", "http://localhost:3000/api/admin/server-users/bulk", { source: "jellyfin", downloadsEnabled: false }), undefined)],
    ["users POST", () => userCreate(json(h, "POST", "http://localhost:3000/api/admin/users", { email: "new@example.com", password: "correct horse battery" }), undefined)],
  ] as const;

  for (const [name, call] of writes(delegate.header)) {
    const res = await call();
    assert.equal(res.status, 503, `${name}: a delegate is paused by maintenance`);
    assert.equal((await res.json()).message, "Back soon");
  }
  assert.equal(txOps.length, 0, "no delegate write reached a transaction");

  // An ADMIN is never paused: the edit lands.
  const adminEdit = await userPatch(json(admin.header, "PATCH", `http://localhost:3000/api/admin/users/${targetId}`, { movieQuotaLimit: 5 }), ctxFor(targetId));
  assert.equal(adminEdit.status, 200);

  // Reads are not writes.
  const list = await sessionsList(json(delegate.header, "GET", `http://localhost:3000/api/admin/users/${sessionHolder.userId}/sessions`), ctxFor(sessionHolder.userId));
  assert.notEqual(list.status, 503);
});

test("admin sessions route: MANAGE_USERS may list/revoke a USER's sessions; an ADMIN target needs the ADMIN bit", async () => {
  // The Users page admits delegates and shows them the Sessions menu item, so
  // the route takes the same bit as purge/reactivate/mfa — with their
  // ADMIN-target gate, so a delegate can't read an admin's devices or sign one out.
  const MANAGE_USERS = 1n << 1n;
  const delegate = await mintSession("USER", MANAGE_USERS);
  const userTarget = seedUser("USER");
  const adminTarget = seedUser("ADMIN");
  const list = (id: string) => sessionsList(req(`http://localhost:3000/api/admin/users/${id}/sessions`, { method: "GET", headers: delegate.header }), ctxFor(id));
  const revokeAll = (id: string) => sessionsRevoke(req(`http://localhost:3000/api/admin/users/${id}/sessions`, { method: "DELETE", headers: { ...delegate.header, "content-type": "application/json" }, body: JSON.stringify({ all: true }) }), ctxFor(id));

  assert.equal((await list(userTarget)).status, 200);
  assert.equal((await list(adminTarget)).status, 403);
  assert.equal((await revokeAll(adminTarget)).status, 403);
  assert.equal(shouldForceDbCheck(adminTarget, "any"), false, "a refused revoke must not mark the admin's ledger");
  assert.equal((await revokeAll(userTarget)).status, 200);

  // A plain USER (no management bit) is still refused outright.
  const plain = await mintSession("USER");
  assert.equal((await sessionsList(req(`http://localhost:3000/api/admin/users/${userTarget}/sessions`, { method: "GET", headers: plain.header }), ctxFor(userTarget))).status, 403);
});

// ── mediaServerGrants: per-user VISIBILITY on a RESTRICTED media server ──────
// A restricted Plex/Jellyfin server's library contributes availability only for
// users granted `view` on it (canViewMediaInstance). The map is SERVICE-
// NAMESPACED — { plex: { "<slug>": { view } }, jellyfin: {…} } — deliberately
// unlike instanceGrants' flat slug map, because plex "remote" and jellyfin
// "remote" are different servers holding different content.

const grantsBody = (grants: unknown) => JSON.stringify({ mediaServerGrants: grants });
const patchGrants = (id: string, header: Record<string, string>, body: string) =>
  userPatch(
    req(`http://localhost:3000/api/admin/users/${id}`, {
      method: "PATCH",
      headers: { ...header, "content-type": "application/json" },
      body,
    }),
    ctxFor(id),
  );

test("account actions judge an ADMIN target by role OR the ADMIN bit before any work, and answer a delegate's burst with Retry-After", async () => {
  const delegate = await mintSession("USER", Permission.MANAGE_USERS);
  const bitAdmin = seedUser("USER");
  usersById.get(bitAdmin)!.permissions = Permission.ADMIN;
  usersById.get(bitAdmin)!.deactivatedAt = new Date();
  const post = (path: string) => req(`http://localhost:3000/api/admin/users/${bitAdmin}/${path}`, { method: "POST", headers: delegate.header });
  assert.equal((await sessionsList(req(`http://localhost:3000/api/admin/users/${bitAdmin}/sessions`, { method: "GET", headers: delegate.header }), ctxFor(bitAdmin))).status, 403);
  assert.equal((await userReactivate(post("reactivate"), ctxFor(bitAdmin))).status, 403);
  assert.equal((await userPurge(post("purge"), ctxFor(bitAdmin))).status, 403);
  assert.equal(txOps.length, 0, "refused before any transaction");

  // The purge limiter is 5 a minute per caller; the sixth answers with Retry-After.
  let limited: Response | undefined;
  for (let i = 0; i < 6; i++) limited = await userPurge(post("purge"), ctxFor(bitAdmin));
  assert.equal(limited!.status, 429);
  assert.equal(limited!.headers.get("Retry-After"), "60");
});

test("mediaServerGrants: the map is normalized, written, echoed and audited — and a plex slug never leaks into the identically-named jellyfin one", async () => {
  const admin = await mintSession("ADMIN", 1n);
  const targetId = seedUser("USER");
  registerNamed("plexInstances", "remote", "attic");
  registerNamed("jellyfinInstances", "remote");
  const res = await patchGrants(
    targetId,
    admin.header,
    grantsBody({
      plex: { remote: { view: true }, attic: { view: false } },
      jellyfin: { remote: { view: false } },
      emby: { remote: { view: true } }, // not a known service → dropped whole
    }),
  );
  assert.equal(res.status, 200);

  // serializeMediaServerGrants drops view:false entries, then drops any service
  // left empty — so this stores {plex:{remote:…}}, not {plex:…,jellyfin:{}}.
  const expected = { plex: { remote: { view: true } } };
  assert.deepEqual(await res.json(), { id: targetId, mediaServerGrants: expected });

  const writes = txOps.filter(isUserWrite);
  assert.equal(writes.length, 1, "exactly one row write");
  assert.deepEqual(
    (writes[0].args as { where: { id: string }; data: unknown }).data,
    { mediaServerGrants: expected },
    "only the grants column may be touched",
  );
  // THE namespacing pin: granting plex "remote" must leave jellyfin untouched.
  // A flat slug map (instanceGrants' shape) would have made these one key, so
  // the grant would silently expose a completely different server's library.
  assert.equal(Object.hasOwn(expected, "jellyfin"), false);

  await flush();
  assert.equal(auditRows.length, 1, "a grants change is audited like a permission change");
  assert.equal(auditRows[0].action, "USER_PERMISSIONS_CHANGE");
  assert.equal(auditRows[0].target, `user:${targetId}`);
  // logAudit serializes `details` to a JSON string before the insert. The
  // target is named by id (+ display name), never by email (audit-scrub.ts).
  assert.deepEqual(JSON.parse(auditRows[0].details as string), {
    field: "mediaServerGrants",
    targetUserId: targetId,
    targetUser: usersById.get(targetId)!.name,
    after: expected,
  });
});

test("mediaServerGrants: an ARRAY is rejected 400 with ZERO writes — typeof [] is \"object\", so it would otherwise serialize to {} and silently clear every grant", async () => {
  const admin = await mintSession("ADMIN", 1n);
  const targetId = seedUser("USER");
  const res = await patchGrants(targetId, admin.header, grantsBody([{ plex: { remote: { view: true } } }]));
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: "mediaServerGrants must be an object map or null" });
  assert.equal(txOps.filter((o) => o.op === "user.update(top)").length, 0);

  // `null` IS accepted — it is how the editor clears every grant — and lands as
  // an empty map rather than a JSON null.
  const cleared = await patchGrants(targetId, admin.header, grantsBody(null));
  assert.equal(cleared.status, 200);
  assert.deepEqual(await cleared.json(), { id: targetId, mediaServerGrants: {} });
});

// A grant holds no identity of the server it was made for, so an entry stored
// for a slug nothing registers is inherited by whatever is registered under it
// later. The Users editor sends the WHOLE map it loaded, so a tab opened before
// an instance was removed sends the removed slug back.
test("grant maps: an entry for a slug that is no longer registered is not stored, echoed or audited", async () => {
  const admin = await mintSession("ADMIN", Permission.ADMIN);
  const targetId = seedUser("USER");
  // "remote" was removed after the editor loaded; "keep" is still registered.
  // Jellyfin still has its own "remote": the services are separate namespaces.
  registerNamed("plexInstances", "keep");
  registerNamed("jellyfinInstances", "remote");
  auditRows.length = 0;
  txOps = [];
  const media = await fieldPatch(admin.header, targetId, {
    mediaServerGrants: { plex: { remote: { view: true }, keep: { view: true } }, jellyfin: { remote: { view: true }, gone: { view: true } } },
  });
  assert.equal(media.status, 200);
  const keptMedia = { plex: { keep: { view: true } }, jellyfin: { remote: { view: true } } };
  assert.deepEqual(await media.json(), { id: targetId, mediaServerGrants: keptMedia });

  // instanceGrants has ONE entry per slug for both services: a slug either
  // still registers is kept.
  registerNamed("arrRadarrInstances", "anime");
  registerNamed("arrSonarrInstances", "kids");
  const arr = await fieldPatch(admin.header, targetId, {
    instanceGrants: { anime: { request: true }, kids: { autoApprove: true }, gone: { request: true, autoApprove: true } },
  });
  assert.equal(arr.status, 200);
  const keptArr = { anime: { request: true }, kids: { autoApprove: true } };
  assert.deepEqual(await arr.json(), { id: targetId, instanceGrants: keptArr });

  assert.deepEqual(
    txOps.filter(isUserWrite).map((o) => (o.args as { data: unknown }).data),
    [{ mediaServerGrants: keptMedia }, { instanceGrants: keptArr }],
  );
  // The registry is read under a lock, before the write, in the write's own
  // transaction — the lock a removal's revoke takes.
  const arrOps = txOps.slice(txOps.findIndex((o) => o.op === "user.update") + 1).map((o) => o.op);
  assert.deepEqual(arrOps, ["$executeRaw", "user.update"]);
  assert.match((txOps.find((o) => o.op === "$executeRaw")!.args as { sql: string }).sql, /pg_advisory_xact_lock\(2101, 5\)/);

  await flush();
  const after = auditRows.map((r) => (JSON.parse(r.details as string) as { after: unknown }).after);
  assert.deepEqual(after, [keptMedia, keptArr]);

  // With nothing registered, nothing is stored.
  settings.clear();
  const none = await fieldPatch(admin.header, targetId, { mediaServerGrants: { plex: { remote: { view: true } } } });
  assert.deepEqual(await none.json(), { id: targetId, mediaServerGrants: {} });
});

test("mediaServerGrants: prototype-pollution keys are dropped at BOTH nesting levels, and Object.prototype is left untouched", async () => {
  const admin = await mintSession("ADMIN", 1n);
  const targetId = seedUser("USER");
  // Hand-built JSON, not JSON.stringify: an object literal's `__proto__:` sets
  // the prototype instead of creating an own key, so only a parsed body can
  // reproduce what an attacker actually sends. JSON.parse makes it OWN.
  registerNamed("plexInstances", "remote");
  const raw =
    '{"mediaServerGrants":{' +
    '"__proto__":{"remote":{"view":true}},' +
    '"constructor":{"remote":{"view":true}},' +
    '"plex":{"__proto__":{"view":true},"constructor":{"view":true},"prototype":{"view":true},"remote":{"view":true}}' +
    "}}";
  const res = await patchGrants(targetId, admin.header, raw);
  assert.equal(res.status, 200);
  assert.deepEqual(
    await res.json(),
    { id: targetId, mediaServerGrants: { plex: { remote: { view: true } } } },
    "every unsafe key must be dropped at the service level AND inside the slug map",
  );

  const proto = Object.prototype as unknown as Record<string, unknown>;
  assert.equal(proto.remote, undefined, "Object.prototype must not have gained a slug key");
  assert.equal(proto.view, undefined);
  assert.equal(({} as Record<string, unknown>).remote, undefined);
});

// ════════════════════════════════════════════════════════════════════════════
// clear-cache: a reset has to reach the DERIVED copies, not just TmdbCache
// ════════════════════════════════════════════════════════════════════════════

test("clear-cache source=tmdb also resets grid metadata and the suggestion graph, unstamping BEFORE it deletes", async () => {
  const admin = await mintSession("ADMIN");
  tmdbDeleteCount = 11;
  coreDeleteCount = 22;
  edgeDeleteCount = 33;

  const res = await clearCache(
    req("http://localhost:3000/api/admin/clear-cache?source=tmdb", { method: "DELETE", headers: admin.header }),
    undefined,
  );

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    source: "tmdb",
    cleared: 11,
    coreCleared: 22,
    edgesCleared: 33,
    verdictsCleared: 0,
  });

  const ops = txOps.map((o) => o.op);
  assert.ok(ops.includes("tmdbMediaCore.deleteMany"), "the normalized grid table is read INSTEAD of the blob — leaving it keeps every grid stale");
  // Order is the load-bearing part. An edge set deleted while its node still
  // says "refreshed" reads as COVERED WITH NO SUGGESTIONS — an authoritative
  // answer that would replace every user's shelf with a fallback one.
  const unstamp = ops.indexOf("recommendationTitle.updateMany");
  const del = ops.indexOf("titleSuggestion.deleteMany");
  assert.ok(unstamp >= 0 && del >= 0, "both halves of the graph reset ran");
  assert.ok(unstamp < del, "the node must be unstamped BEFORE its edges are deleted");

  // …and a TMDB reset must NOT touch the verdicts: they have no TMDB input.
  const unstampArgs = txOps[unstamp].args as { data?: Record<string, unknown> };
  assert.deepEqual(
    unstampArgs.data,
    { suggestionsRefreshedAt: null, suggestionCount: 0 },
    "a TMDB clear resets suggestion bookkeeping only — quality verdicts come from MDBList/OMDB",
  );
});

test("clear-cache graph reset passes BATCH_TX_TIMEOUT — a large graph must not hit Prisma's 5s default", async () => {
  const admin = await mintSession("ADMIN");
  const res = await clearCache(
    req("http://localhost:3000/api/admin/clear-cache?source=tmdb", { method: "DELETE", headers: admin.header }),
    undefined,
  );
  assert.equal(res.status, 200);
  assert.equal(txOptsSeen.length, 1, "exactly one interactive transaction (the graph unstamp+delete)");
  assert.equal(
    txOptsSeen[0]?.timeout,
    BATCH_TX_TIMEOUT,
    "an unbounded updateMany + deleteMany over ~800k edge rows needs the library-sized timeout (guardrail 4)",
  );
});

test("clear-cache source=mdblist resets the stored quality verdicts, and leaves the suggestion graph alone", async () => {
  const admin = await mintSession("ADMIN");
  tmdbDeleteCount = 4;
  verdictResetCount = 55;

  const res = await clearCache(
    req("http://localhost:3000/api/admin/clear-cache?source=mdblist", { method: "DELETE", headers: admin.header }),
    undefined,
  );

  assert.deepEqual(await res.json(), {
    source: "mdblist",
    cleared: 4,
    coreCleared: 0,
    edgesCleared: 0,
    verdictsCleared: 55,
  });
  const ops = txOps.map((o) => o.op);
  assert.ok(!ops.includes("titleSuggestion.deleteMany"), "ratings have no bearing on which titles are similar");
  assert.ok(!ops.includes("tmdbMediaCore.deleteMany"), "nor on TMDB's own metadata");
  // Without this, re-fetched ratings would not move a single For You ranking
  // until the verdict's own 7-day TTL rolled.
  const reset = txOps.find((o) => o.op === "recommendationTitle.updateMany")!.args as { data?: Record<string, unknown> };
  assert.deepEqual(reset.data, { quality: null, evidence: 0, qualityRatedAt: null });
});

test("clear-cache never wipes a user's shelf — UserRecommendation is left for the next warm run to rebuild", async () => {
  const admin = await mintSession("ADMIN");
  await clearCache(
    req("http://localhost:3000/api/admin/clear-cache?source=all", { method: "DELETE", headers: admin.header }),
    undefined,
  );
  assert.equal(
    txOps.filter((o) => o.op === "userRecommendation.deleteMany").length,
    0,
    "clearing them would blank every For You page for up to 12h to save the same staleness window",
  );
});

// ════════════════════════════════════════════════════════════════════════════
// i18n — admin API messages follow the requester's language; no hints = English
// ════════════════════════════════════════════════════════════════════════════

test("i18n (user-delete self): the locale cookie or Accept-Language → Spanish; no hints → the English literal", async () => {
  const admin = await mintSession("ADMIN");
  const self = async (extra: Record<string, string>) => {
    const res = await userDelete(
      req(`http://localhost:3000/api/admin/users/${admin.userId}`, { method: "DELETE", headers: { ...admin.header, ...extra } }),
      ctxFor(admin.userId),
    );
    assert.equal(res.status, 400);
    return (await res.json()) as { error: string };
  };
  assert.deepEqual(await self({}), { error: "Cannot delete your own account" });
  assert.deepEqual(await self({ cookie: "summonarr-locale=es" }), { error: "No puedes eliminar tu propia cuenta" });
  assert.deepEqual(await self({ "accept-language": "es-MX,es;q=0.9" }), { error: "No puedes eliminar tu propia cuenta" });
  // A native client keeps the instance default even with a Spanish phone.
  assert.deepEqual(await self({ "accept-language": "es", "x-summonarr-client": "ios; build=40" }), { error: "Cannot delete your own account" });
});

test("i18n (Jellyfin terminate, unconfigured): Spanish error, same status, still no fetch or audit", async () => {
  const admin = await mintSession("ADMIN");
  const res = await jellyfinTerminate(req("http://localhost:3000/api/admin/play-history/terminate-jellyfin-session", { method: "POST", headers: { ...admin.header, "content-type": "application/json", cookie: "summonarr-locale=es" }, body: JSON.stringify({ sessionKey: "jf-play-key" }) }), undefined);
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: "El servidor Jellyfin no está configurado" });
  assert.equal(fetchCalls.length, 0);
  await flush();
  assert.equal(auditAttempts.length, 0);
});

test("i18n (Plex server picker): its errors follow the requester's language, same status, no upstream call", async () => {
  const admin = await mintSession("ADMIN");
  const pick = (extra: Record<string, string>) => plexServersPost(
    req("http://localhost:3000/api/admin/plex/servers", { method: "POST", headers: { ...admin.header, "content-type": "application/json", ...extra }, body: JSON.stringify({ fallback: true }) }),
    undefined,
  );
  const en = await pick({});
  assert.equal(en.status, 400);
  assert.deepEqual(await en.json(), { error: "machineId is required" });
  const es = await pick({ "accept-language": "es" });
  assert.equal(es.status, 400);
  assert.deepEqual(await es.json(), { error: "machineId es obligatorio" });

  // No Plex account connected (no admin token): the listing says so in Spanish too.
  const list = await plexServersGet(req("http://localhost:3000/api/admin/plex/servers", { method: "GET", headers: { ...admin.header, "accept-language": "es" } }), undefined);
  assert.equal(list.status, 400);
  assert.deepEqual(await list.json(), { error: "Conecta primero tu cuenta de Plex" });
  assert.equal(fetchCalls.length, 0);
});

test("i18n (role-change validation): a templated message keeps its dynamic part in Spanish", async () => {
  const admin = await mintSession("ADMIN");
  const targetId = seedUser("USER");
  const patch = (extra: Record<string, string>) => userPatch(
    req(`http://localhost:3000/api/admin/users/${targetId}`, { method: "PATCH", headers: { ...admin.header, "content-type": "application/json", ...extra }, body: JSON.stringify({ movieQuotaLimit: -1 }) }),
    ctxFor(targetId),
  );
  const en = await patch({});
  assert.equal(en.status, 400);
  assert.deepEqual(await en.json(), { error: "movieQuotaLimit must be a non-negative integer or null" });
  const es = await patch({ "accept-language": "es" });
  assert.equal(es.status, 400);
  assert.deepEqual(await es.json(), { error: "movieQuotaLimit debe ser un número entero no negativo o null" });
});

test("delegate SUBSET rule: a MANAGE_USERS delegate cannot promote an account to ISSUE_ADMIN without holding MANAGE_ISSUES", async () => {
  const MANAGE_USERS = 1n << 1n;
  const MANAGE_ISSUES = 1n << 3n;
  const delegate = await mintSession("USER", MANAGE_USERS);
  const targetId = seedUser("USER");
  const patch = (d: { header: Record<string, string> }) => userPatch(
    req(`http://localhost:3000/api/admin/users/${targetId}`, {
      method: "PATCH",
      headers: { ...d.header, "content-type": "application/json" },
      body: JSON.stringify({ role: "ISSUE_ADMIN" }),
    }),
    ctxFor(targetId),
  );
  assert.equal((await patch(delegate)).status, 403);
  // Holding the role's WHOLE preset (its request bits too) is what allows it.
  const holder = await mintSession("USER", MANAGE_USERS | Permission.REQUEST | Permission.REQUEST_MOVIE | Permission.REQUEST_TV | MANAGE_ISSUES);
  assert.equal((await patch(holder)).status, 200);
});

test("delegate SUBSET rule: (re-)setting a role can't hand out REQUEST bits the delegate doesn't hold", async () => {
  // An admin restricted the target to movie requests. A delegate WITHOUT
  // REQUEST_TV "re-set" them to USER — a same-role PATCH is accepted and
  // re-seeds the whole preset — and handed them TV requests. Account creation
  // already refused this (presetExceeds); the role branch only checked
  // management bits.
  const delegate = await mintSession("USER", Permission.MANAGE_USERS | Permission.REQUEST | Permission.REQUEST_MOVIE);
  const targetId = seedUser("USER");
  usersById.get(targetId)!.permissions = Permission.REQUEST | Permission.REQUEST_MOVIE;
  const res = await userPatch(
    req(`http://localhost:3000/api/admin/users/${targetId}`, {
      method: "PATCH",
      headers: { ...delegate.header, "content-type": "application/json" },
      body: JSON.stringify({ role: "USER" }),
    }),
    ctxFor(targetId),
  );
  assert.equal(res.status, 403);
  assert.equal(txOps.filter((o) => o.op === "user.update").length, 0, "no re-seed was written");
});

// ════════════════════════════════════════════════════════════════════════════
// USER-TARGET AUDIT ROWS NAME THE ACCOUNT BY ID. Every `user:<id>` row these
// routes write carries `targetUserId` (+ `targetUser` only when the account has
// a display name), never the email — not as a `targetUser` fallback for an
// unnamed account (a typical OIDC or Jellyfin user), and not as `targetEmail`.
// Audit details outlive everything but the retention scrub (audit-scrub.ts).
// USER_PURGE is the documented exception and is pinned above.
// ════════════════════════════════════════════════════════════════════════════

test("user-target audit rows (permissions, both grant maps, reactivate, 2FA reset) name the account by targetUserId, never by email", async () => {
  for (const name of ["Named Person", null]) {
    const named = name ? { targetUser: name } : {};
    const admin = await mintSession("ADMIN", Permission.ADMIN);
    const onlyRow = (action: string): Record<string, unknown> => {
      assert.equal(auditRows.length, 1, `${action}: one audit row`);
      assert.equal(auditRows[0].action, action);
      const raw = auditRows[0].details as string;
      assert.ok(!raw.includes("@example.com"), `${action} (${name ?? "no name"}): no email anywhere in the details`);
      auditRows.length = 0;
      return JSON.parse(raw) as Record<string, unknown>;
    };
    const patch = async (targetId: string, body: unknown) => {
      const res = await userPatch(
        req(`http://localhost:3000/api/admin/users/${targetId}`, {
          method: "PATCH",
          headers: { ...admin.header, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        ctxFor(targetId),
      );
      assert.equal(res.status, 200);
      await flush();
      return res.json() as Promise<Record<string, unknown>>;
    };

    const targetId = seedUser("USER");
    usersById.get(targetId)!.name = name;

    await patch(targetId, { permissions: "16" });
    assert.deepEqual(onlyRow("USER_PERMISSIONS_CHANGE"), { targetUserId: targetId, ...named, before: "0", after: "16" });

    const inst = await patch(targetId, { instanceGrants: { anime: { request: true } } });
    assert.deepEqual(onlyRow("USER_PERMISSIONS_CHANGE"), { field: "instanceGrants", targetUserId: targetId, ...named, after: inst.instanceGrants });

    const media = await patch(targetId, { mediaServerGrants: { plex: { remote: { view: true } } } });
    assert.deepEqual(onlyRow("USER_PERMISSIONS_CHANGE"), { field: "mediaServerGrants", targetUserId: targetId, ...named, after: media.mediaServerGrants });

    const resetRes = await userMfaReset(req(`http://localhost:3000/api/admin/users/${targetId}/mfa`, { method: "DELETE", headers: admin.header }), ctxFor(targetId));
    assert.equal(resetRes.status, 200);
    assert.deepEqual(await resetRes.json(), { ok: true }, "wire contract unchanged");
    await flush();
    assert.deepEqual(onlyRow("MFA_RESET"), {
      targetUserId: targetId, ...named, role: "USER", before: { totp: false, passkeys: 0, recoveryCodes: 0 },
    });

    const disabledId = seedDisabledUser("USER");
    usersById.get(disabledId)!.name = name;
    const reRes = await userReactivate(req(`http://localhost:3000/api/admin/users/${disabledId}/reactivate`, { method: "POST", headers: admin.header }), ctxFor(disabledId));
    assert.equal(reRes.status, 200);
    assert.deepEqual(await reRes.json(), { ok: true }, "wire contract unchanged");
    await flush();
    assert.deepEqual(onlyRow("USER_REACTIVATE"), { targetUserId: disabledId, ...named, role: "USER" }, "no targetEmail either");
  }
});

test("admin 2FA reset: factors, sessions, footholds and calendar land in ONE transaction", async () => {
  const admin = await mintSession("ADMIN");
  const targetId = seedUser("USER");
  authSessionsById.set(`mfa-sess-${seq}`, { userId: targetId, deviceLabel: "phone", createdAt: new Date() });
  const res = await userMfaReset(
    req(`http://localhost:3000/api/admin/users/${targetId}/mfa`, { method: "DELETE", headers: admin.header }),
    ctxFor(targetId),
  );
  assert.equal(res.status, 200);
  assert.equal(txOptsSeen.length, 1, "factor delete must not commit before the revoke");
  for (const op of [
    "userTotp.deleteMany", "webAuthnCredential.deleteMany", "mfaRecoveryCode.deleteMany",
    "authSession.deleteMany",
    "pushSubscription.deleteMany", "discordLinkToken.deleteMany", "discordMergeCode.deleteMany",
    "verificationToken.deleteMany",
  ]) {
    assert.ok(txOps.some((o) => o.op === op), op);
  }
  assert.ok(
    txOps.some((o) => o.op === "user.update" && JSON.stringify(o.args).includes("calendarTokenHash")),
    "calendar token cleared in the same tx",
  );
});

test("field PATCH by a delegate: a target promoted to ADMIN after the unlocked read is refused under lock 42, with nothing written", async () => {
  const delegate = await mintSession("USER", Permission.MANAGE_USERS);
  const targetId = seedUser("USER");
  txOps = [];
  auditRows.length = 0;
  onTxLock = (sql) => { if (sql === USER_ROLE_LOCK_SQL) usersById.get(targetId)!.role = "ADMIN"; };
  const res = await fieldPatch(delegate.header, targetId, { movieQuotaLimit: 5 });
  assert.equal(res.status, 403);
  assert.equal(txOps.filter((o) => o.op.startsWith("user.update")).length, 0, "no write");
  await flush();
  assert.equal(auditRows.length, 0);
});

// ── a delegate may not act on a peer holding management permissions it lacks ──
//
// MANAGE_USERS delegates the management of accounts at or below the delegate's
// own level. Only ADMIN targets used to be protected, so a MANAGE_USERS-only
// delegate could demote, disable, purge, strip the second factor of, or sign out
// an ISSUE_ADMIN or a request manager (targetOutranksCaller, account-lifecycle.ts).

const USERS_DELEGATE = Permission.MANAGE_USERS | Permission.REQUEST | Permission.REQUEST_MOVIE | Permission.REQUEST_TV;
const BEYOND_OWN = "You cannot manage an account that holds management permissions you do not have";
const jsonHeaders = (h: Record<string, string>) => ({ ...h, "content-type": "application/json" });
const usersUrl = (id: string, tail = "") => `http://localhost:3000/api/admin/users/${id}${tail}`;

async function refusedBeyondOwn(res: Response, what: string): Promise<void> {
  assert.equal(res.status, 403, what);
  assert.deepEqual(await res.json(), { error: BEYOND_OWN }, what);
}

test("peer rule: a MANAGE_USERS-only delegate can't re-role, edit, disable, re-enable, purge, 2FA-reset, list or revoke the sessions of an ISSUE_ADMIN or a request manager", async () => {
  const delegate = await mintSession("USER", USERS_DELEGATE);
  const seedPeers = (disabled: boolean) => {
    const issueAdmin = disabled ? seedDisabledUser("ISSUE_ADMIN") : seedUser("ISSUE_ADMIN"); // unseeded mask ⇒ MANAGE_ISSUES by preset
    const requestManager = disabled ? seedDisabledUser("USER") : seedUser("USER");
    usersById.get(requestManager)!.permissions = USERS_DELEGATE | Permission.MANAGE_REQUESTS;
    return [issueAdmin, requestManager];
  };
  txOps = [];
  for (const id of seedPeers(false)) {
    await refusedBeyondOwn(await userPatch(req(usersUrl(id), { method: "PATCH", headers: jsonHeaders(delegate.header), body: JSON.stringify({ role: "USER" }) }), ctxFor(id)), "role");
    await refusedBeyondOwn(await userPatch(req(usersUrl(id), { method: "PATCH", headers: jsonHeaders(delegate.header), body: JSON.stringify({ permissions: Permission.REQUEST.toString() }) }), ctxFor(id)), "permissions");
    await refusedBeyondOwn(await userPatch(req(usersUrl(id), { method: "PATCH", headers: jsonHeaders(delegate.header), body: JSON.stringify({ movieQuotaLimit: 1 }) }), ctxFor(id)), "quota");
    await refusedBeyondOwn(await userDelete(req(usersUrl(id), { method: "DELETE", headers: delegate.header }), ctxFor(id)), "disable");
    await refusedBeyondOwn(await userMfaReset(req(usersUrl(id, "/mfa"), { method: "DELETE", headers: delegate.header }), ctxFor(id)), "2FA reset");
    await refusedBeyondOwn(await sessionsList(req(usersUrl(id, "/sessions"), { method: "GET", headers: delegate.header }), ctxFor(id)), "session list");
    await refusedBeyondOwn(await sessionsRevoke(req(usersUrl(id, "/sessions"), { method: "DELETE", headers: jsonHeaders(delegate.header), body: JSON.stringify({ all: true }) }), ctxFor(id)), "session revoke");
    assert.equal(usersById.get(id)!.deactivatedAt, null);
  }
  for (const id of seedPeers(true)) {
    await refusedBeyondOwn(await userReactivate(req(usersUrl(id, "/reactivate"), { method: "POST", headers: delegate.header }), ctxFor(id)), "re-enable");
    await refusedBeyondOwn(await userPurge(req(usersUrl(id, "/purge"), { method: "POST", headers: delegate.header }), ctxFor(id)), "purge");
    assert.notEqual(usersById.get(id)!.deactivatedAt, null);
    assert.equal(usersById.get(id)!.purgedAt, null);
  }
  assert.deepEqual(txOps, [], "nothing is written, and no transaction is even opened");
  await flush();
  assert.equal(auditRows.length, 0);
});

test("peer rule: a peer with the SAME or fewer management bits stays manageable, and an ADMIN manages anyone", async () => {
  const delegate = await mintSession("USER", USERS_DELEGATE);
  const sameLevel = seedUser("USER");
  usersById.get(sameLevel)!.permissions = USERS_DELEGATE;
  const plain = seedUser("USER");
  for (const id of [sameLevel, plain]) {
    assert.equal((await sessionsList(req(usersUrl(id, "/sessions"), { method: "GET", headers: delegate.header }), ctxFor(id))).status, 200);
    assert.equal((await userPatch(req(usersUrl(id), { method: "PATCH", headers: jsonHeaders(delegate.header), body: JSON.stringify({ role: "USER" }) }), ctxFor(id))).status, 200);
    assert.equal((await userDelete(req(usersUrl(id), { method: "DELETE", headers: delegate.header }), ctxFor(id))).status, 200);
  }
  // A delegate that also holds MANAGE_ISSUES manages an ISSUE_ADMIN.
  const issuesToo = await mintSession("USER", USERS_DELEGATE | Permission.MANAGE_ISSUES);
  const issueAdmin = seedUser("ISSUE_ADMIN");
  assert.equal((await userDelete(req(usersUrl(issueAdmin), { method: "DELETE", headers: issuesToo.header }), ctxFor(issueAdmin))).status, 200);
  const admin = await mintSession("ADMIN");
  const manager = seedUser("ISSUE_ADMIN");
  usersById.get(manager)!.permissions = Permission.MANAGE_ISSUES | Permission.MANAGE_REQUESTS | Permission.MANAGE_USERS;
  assert.equal((await userDelete(req(usersUrl(manager), { method: "DELETE", headers: admin.header }), ctxFor(manager))).status, 200);
});

test("peer rule under lock 42: a target granted management permissions after the unlocked read is refused by every delegate action, with nothing written", async () => {
  const delegate = await mintSession("USER", USERS_DELEGATE);
  const grantUnderLock = (id: string) => {
    onTxLock = (sql) => { if (sql === USER_ROLE_LOCK_SQL) usersById.get(id)!.permissions = USERS_DELEGATE | Permission.MANAGE_REQUESTS; };
  };
  const writes = () => txOps.filter((o) => o.op.startsWith("user.update") || o.op === "$executeRaw" || o.op.endsWith(".deleteMany")).map((o) => o.op);
  const fresh = (disabled = false) => { const id = disabled ? seedDisabledUser("USER") : seedUser("USER"); grantUnderLock(id); return id; };
  txOps = [];

  let id = fresh();
  await refusedBeyondOwn(await userPatch(req(usersUrl(id), { method: "PATCH", headers: jsonHeaders(delegate.header), body: JSON.stringify({ role: "USER" }) }), ctxFor(id)), "role");
  id = fresh();
  await refusedBeyondOwn(await userPatch(req(usersUrl(id), { method: "PATCH", headers: jsonHeaders(delegate.header), body: JSON.stringify({ movieQuotaLimit: 1 }) }), ctxFor(id)), "field");
  id = fresh();
  await refusedBeyondOwn(await userDelete(req(usersUrl(id), { method: "DELETE", headers: delegate.header }), ctxFor(id)), "disable");
  assert.equal(usersById.get(id)!.deactivatedAt, null);
  id = fresh();
  await refusedBeyondOwn(await userMfaReset(req(usersUrl(id, "/mfa"), { method: "DELETE", headers: delegate.header }), ctxFor(id)), "2FA reset");
  id = fresh();
  await refusedBeyondOwn(await sessionsRevoke(req(usersUrl(id, "/sessions"), { method: "DELETE", headers: jsonHeaders(delegate.header), body: JSON.stringify({ all: true }) }), ctxFor(id)), "session revoke");
  id = fresh(true);
  await refusedBeyondOwn(await userReactivate(req(usersUrl(id, "/reactivate"), { method: "POST", headers: delegate.header }), ctxFor(id)), "re-enable");
  assert.notEqual(usersById.get(id)!.deactivatedAt, null);
  id = fresh(true);
  await refusedBeyondOwn(await userPurge(req(usersUrl(id, "/purge"), { method: "POST", headers: delegate.header }), ctxFor(id)), "purge");
  assert.equal(usersById.get(id)!.purgedAt, null);

  assert.deepEqual(writes(), [], "no write under the lock");
  await flush();
  assert.equal(auditRows.length, 0);
});

// Each watch-grade read grades the requester from scratch, and a delegate can
// make it. The limit sits ahead of the target lookup.
test("watch-grade detail is rate-limited to 30 per minute per caller", async () => {
  const { GET: watchGrade } = await import("../src/app/api/admin/users/[id]/watch-grade/route.ts");
  const delegate = await mintSession("USER", Permission.MANAGE_REQUESTS);
  const call = (h: Record<string, string>) => watchGrade(req(usersUrl("no-such-user", "/watch-grade"), { method: "GET", headers: h }), ctxFor("no-such-user"));
  for (let i = 0; i < 30; i++) assert.equal((await call(delegate.header)).status, 404, `call ${i + 1}`);
  const limited = await call(delegate.header);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "60");
  const other = await mintSession("USER", Permission.MANAGE_USERS);
  assert.equal((await call(other.header)).status, 404, "per caller");
});
