// Route-level unit tests for the admin media-instance API
// (src/app/api/admin/media-instances/route.ts): the GET view and the POST that
// saves the Plex/Jellyfin instance registry, writes each instance's connection
// Setting rows, and — the reason this file exists — CLEANS UP after an instance
// the admin removed.
//
// ── THE HEADLINE: removing an instance used to orphan its library rows ───────
// No sync path ever targets a de-registered slug again (the orchestrator loops
// only REGISTERED instances), so a PlexLibraryItem/JellyfinLibraryItem row left
// behind by a removal can never be cleaned up by anything else. The user-facing
// availability reads are now scoped to registered instances and skip those
// rows, but the admin dashboard, the settings library count and
// /api/admin/stats read the tables unscoped and would count the orphans
// forever (guardrail 35). Hence the pins below: the deletes happen, they are
// SCOPED to the removed slug, and they commit in the SAME transaction as the
// registry write (a registry that says "gone" plus rows that say "present" is
// exactly the permanent-orphan state).
//
// The destructive cleanup is also where the data-loss guardrails bite, so each
// gets its own pin:
//   - guardrail 28: MediaServerUser is SOFT-deleted (active:false), never hard-
//     deleted — PlayHistory/ActiveSession FK it onDelete: Restrict, so a delete
//     would throw on any row holding history.
//   - guardrail 19: PlayHistory is not touched AT ALL. The live poller is its
//     sole writer; nothing can rebuild it.
//   - guardrail 23: no try/catch inside the transaction (a failing write must
//     propagate and roll the whole thing back) — pinned via the rollback test.
//   - guardrail 26: the audit write is post-commit and swallowing.
//
// ── Division of labour (owned elsewhere; NOT re-pinned here) ─────────────────
//   - tests/media-instance-registry.test.mts OWNS getMediaInstances /
//     isMediaInstanceConfigured / the registry JSON normalization.
//   - tests/media-instances.test.mts OWNS the Setting-key derivation.
//   - tests/api-auth.test.mts OWNS the withAuth/withAdmin matrix; we spot-check
//     that withAdmin fronts both handlers.
//   - tests/plex.test.mts OWNS pingPlexToken/getPlexMachineId themselves; here we
//     pin only how the connection test COMBINES them.
//
// No DB, no network, no DNS: globalThis.prisma is a recording fake seeded BEFORE
// the module graph loads (the settings-route.test.mts idiom), every prisma op is
// journaled with the transaction it ran in, fetch is scripted per test, the
// media-server URLs are RFC1918 IP literals (safeFetchAdminConfigured's SSRF
// stack short-circuits on isIP, no lookup) and dns.lookup is stubbed for the
// plex.tv hop. Admin sessions are REAL jose JWTs over in-memory AuthSession/User
// rows; bearer transport skips the UA-fingerprint check and the sliding cookie.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { Client } from "pg";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32); // prisma.ts pulls in token-crypto at load
process.env.NEXTAUTH_SECRET = "media-instances-route-test-secret-0123456789";
process.env.AUTH_URL = "http://localhost:3000"; // unprefixed cookie name + trusted origin
process.env.TRUST_PROXY = "true"; // silence rate-limit's module-load warning
process.env.DATABASE_URL = "postgres://u:p@127.0.0.1:5432/db"; // Client.prototype is stubbed; never dialed

// ── pg advisory-lock seam (a removal holds the watch-sync run's lock) ────────
let watchSyncLockFree = true;
const lockEvents: string[] = [];
const pgProto = Client.prototype as unknown as {
  connect: () => Promise<void>;
  query: (text: string, values?: unknown[]) => Promise<{ rows: unknown[] }>;
  end: () => Promise<void>;
};
pgProto.connect = async () => {};
pgProto.query = async (text, values) => {
  if (text.includes("pg_try_advisory_lock")) {
    lockEvents.push(`try:${String(values?.[0])}`);
    return { rows: [{ acquired: watchSyncLockFree }] };
  }
  if (text.includes("pg_advisory_unlock")) lockEvents.push("unlock");
  return { rows: [] };
};
pgProto.end = async () => {};

// ── DNS stub (see tests/trakt.test.mts for the rationale) ───────────────────
const fakeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;
if ((dns as { lookup: unknown }).lookup !== fakeLookup) {
  throw new Error("could not stub dns.lookup — aborting before a real DNS query can leave the process");
}

// ── console capture (guardrail 7: warn/error only) ──────────────────────────
const warns: string[] = [];
const errors: string[] = [];
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

// ── scripted fetch (connection-test paths only) ─────────────────────────────
const fetchUrls: string[] = [];
let respond: (url: URL) => Response | Promise<Response> = (url) => {
  throw new Error(`unexpected fetch ${url} — script a responder for this test`);
};
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = new URL(String(input));
  fetchUrls.push(url.origin + url.pathname);
  return respond(url);
}) as typeof fetch;

const okJson = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// ── recording fake prisma, seeded on globalThis before the module graph ─────
// Every op is journaled with the id of the transaction it ran in (null = the
// top-level client), which is what lets the tests assert that the registry write
// and ALL of the cleanup share ONE transaction.
type Where = Record<string, unknown> | undefined;
type Op = { txId: number | null; model: string; op: string; where: Where; data?: unknown };
const ops: Op[] = [];
let txSeq = 0;
const txOptions: Array<{ timeout?: number } | undefined> = [];

const settings = new Map<string, string>();
type LibraryRow = { tmdbId: number; mediaType: string; serverInstance: string };
type SessionRow = { id: string; source: string; serverInstance: string };
type ServerUserRow = { id: string; source: string; serverInstance: string; active: boolean };
let plexLibrary: LibraryRow[] = [];
let jellyfinLibrary: LibraryRow[] = [];
let activeSessions: SessionRow[] = [];
let serverUsers: ServerUserRow[] = [];
type EvidenceRow = { source: string; serverInstance: string; itemKey: string };
let upstreamEvidence: EvidenceRow[] = [];
// Watch-sync pairs (guardrail 19e), each with its two server identities. Their
// ledgers (WatchSyncMark / WatchSyncPlexMark) go with the pair by the schema's
// onDelete: Cascade, which a fake can't model — the pair delete is what's pinned.
type PairIdentity = { source: string; serverInstance: string };
type WatchSyncPairRow = { id: string; plexUser: PairIdentity; jellyfinUser: PairIdentity; plexUserId?: string; jellyfinUserId?: string };
let watchSyncPairs: WatchSyncPairRow[] = [];
const auditRows: Array<Record<string, unknown>> = [];

// Deliberately permissive: a `where` with no keys matches EVERY row, so a
// regression that drops the serverInstance scoping wipes the whole store and the
// "another instance's rows survive" assertions fail loudly.
function whereMatches(row: Record<string, unknown>, where: Where): boolean {
  if (!where) return true;
  for (const [key, cond] of Object.entries(where)) {
    const value = row[key];
    if (cond !== null && typeof cond === "object" && "in" in (cond as Record<string, unknown>)) {
      if (!(cond as { in: unknown[] }).in.includes(value)) return false;
    } else if (value !== cond) return false;
  }
  return true;
}

type DbUser = {
  id: string; role: string; permissions: bigint; name: string | null; email: string | null;
  mediaServer: string | null; notificationEmail: string | null;
  sessionsRevokedAt: Date | null; passwordChangedAt: Date | null; deactivatedAt: Date | null;
};
const usersById = new Map<string, DbUser>();
const authSessionsById = new Map<string, { userId: string }>();

// Fails the NEXT setting.upsert whose key matches — used to prove the
// transaction rolls back rather than half-applying (guardrail 23).
let failUpsertKey: string | null = null;
// The key list of every Setting findMany (null: an unfiltered read).
let settingKeyReads: Array<string[] | null> = [];
// Runs once when the next registry save lock is taken — a test's stand-in for a
// save that committed while this one waited on the lock.
let onLock: (() => void) | null = null;

// What the route's raw statements do, applied to the user rows below: an
// advisory lock, or the revoke of one grant key (instance-grant-prune.ts) —
// `"<column>" #- ARRAY[…path]`, only on rows that hold the path.
type GrantRow = { id: string; mediaServerGrants?: unknown; instanceGrants?: unknown };
let grantRows: GrantRow[] = [];
function runGrantRevoke(query: { sql?: string; values?: unknown[] }): number | null {
  const m = /^UPDATE "User" SET "(mediaServerGrants|instanceGrants)" = "\1" #- /.exec(query.sql ?? "");
  if (!m) return null;
  const column = m[1] as "mediaServerGrants" | "instanceGrants";
  const values = (query.values ?? []) as string[];
  const path = values.slice(0, values.length / 2);
  let count = 0;
  for (const row of grantRows) {
    let holder = row[column] as Record<string, unknown> | undefined;
    for (const key of path.slice(0, -1)) holder = holder && typeof holder === "object" ? (holder[key] as Record<string, unknown> | undefined) : undefined;
    const last = path[path.length - 1];
    if (!holder || typeof holder !== "object" || !(last in holder)) continue;
    delete holder[last];
    count++;
  }
  return count;
}

function makeClient(txId: number | null) {
  const record = (model: string, op: string, where: Where, data?: unknown) => {
    ops.push({ txId, model, op, where, data });
  };
  const rowDelegate = <T extends Record<string, unknown>>(model: string, store: () => T[], write: (rows: T[]) => void) => ({
    deleteMany: async (args?: { where?: Where }) => {
      record(model, "deleteMany", args?.where);
      const kept = store().filter((r) => !whereMatches(r, args?.where));
      const count = store().length - kept.length;
      write(kept);
      return { count };
    },
    updateMany: async (args: { where?: Where; data: Record<string, unknown> }) => {
      record(model, "updateMany", args.where, args.data);
      let count = 0;
      for (const row of store()) {
        if (whereMatches(row, args.where)) {
          Object.assign(row, args.data);
          count++;
        }
      }
      return { count };
    },
    findMany: async (args?: { where?: Where }) => {
      record(model, "findMany", args?.where);
      return store().filter((r) => whereMatches(r, args?.where));
    },
  });

  return {
    // The registry save lock (readMediaInstanceRegistryForSave). Journaled with
    // its SQL so the tests can pin that the registry read follows it in the
    // same transaction; `onLock` lets a test commit a "concurrent" save at the
    // moment this one holds the lock.
    $executeRaw: async (query: { sql?: string; values?: unknown[] } | TemplateStringsArray) => {
      const sql = "sql" in query && typeof query.sql === "string" ? query.sql : String(query);
      const revoked = "sql" in query ? runGrantRevoke(query) : null;
      if (revoked !== null) {
        record("$executeRaw", "revokeGrants", { sql });
        return revoked;
      }
      record("$executeRaw", "lock", { sql });
      onLock?.();
      return 0;
    },
    // lockJellyfinUrlInTx: `SELECT "value" … WHERE "key" = $1 FOR UPDATE`.
    $queryRaw: async (query: { sql?: string; values?: unknown[] }) => {
      const key = String(query.values?.[0]);
      record("setting", "lockRow", { key });
      const value = settings.get(key);
      return value === undefined ? [] : [{ value }];
    },
    setting: {
      findMany: async (args?: { where?: { key?: { in?: string[] } } }) => {
        const only = args?.where?.key?.in;
        settingKeyReads.push(only ?? null);
        const rows = [...settings.entries()].map(([key, value]) => ({ key, value }));
        return only ? rows.filter((r) => only.includes(r.key)) : rows;
      },
      findUnique: async (args: { where: { key: string } }) => {
        record("setting", "findUnique", args.where);
        const value = settings.get(args.where.key);
        return value === undefined ? null : { key: args.where.key, value };
      },
      upsert: async (args: { where: { key: string }; create: { key: string; value: string }; update: { value: string } }) => {
        record("setting", "upsert", args.where, args.create.value);
        if (failUpsertKey !== null && args.where.key === failUpsertKey) {
          failUpsertKey = null;
          throw new Error("setting upsert exploded (unit test)");
        }
        settings.set(args.where.key, args.create.value);
        return { key: args.where.key, value: args.create.value };
      },
      deleteMany: async (args: { where: { key: string | { in: string[] } } }) => {
        record("setting", "deleteMany", args.where);
        let count = 0;
        for (const key of typeof args.where.key === "string" ? [args.where.key] : args.where.key.in) {
          if (settings.delete(key)) count++;
        }
        return { count };
      },
    },
    plexLibraryItem: rowDelegate("plexLibraryItem", () => plexLibrary, (r) => { plexLibrary = r; }),
    jellyfinLibraryItem: rowDelegate("jellyfinLibraryItem", () => jellyfinLibrary, (r) => { jellyfinLibrary = r; }),
    activeSession: rowDelegate("activeSession", () => activeSessions, (r) => { activeSessions = r; }),
    mediaServerUser: rowDelegate("mediaServerUser", () => serverUsers, (r) => { serverUsers = r; }),
    // The removed server's upstream watch-record snapshot (guardrail 14d) —
    // pinned in tests/upstream-watch-instance-removal.test.mts.
    upstreamWatchEvidence: rowDelegate("upstreamWatchEvidence", () => upstreamEvidence, (r) => { upstreamEvidence = r; }),
    // For You's copy of the removed server's own history and its read points
    // (guardrail 40c) — journaled so the scoping and the transaction are pinned.
    serverWatchedTitle: rowDelegate("serverWatchedTitle", () => [] as Record<string, unknown>[], () => {}),
    serverWatchCursor: rowDelegate("serverWatchCursor", () => [] as Record<string, unknown>[], () => {}),
    // Filtered through a relation (`{ plexUser: {...} }`); like whereMatches, an
    // empty where matches every pair, so an unscoped delete fails loudly.
    watchSyncPair: {
      findMany: async (args?: { where?: Record<string, Where> }) => {
        record("watchSyncPair", "findMany", args?.where);
        const hit = (p: WatchSyncPairRow) =>
          Object.entries(args?.where ?? {}).every(([rel, cond]) => whereMatches(p[rel as "plexUser" | "jellyfinUser"] ?? {}, cond));
        return watchSyncPairs.filter(hit).map((p) => ({ id: p.id, plexUserId: p.plexUserId ?? `plex-of-${p.id}`, jellyfinUserId: p.jellyfinUserId ?? `jf-of-${p.id}` }));
      },
      deleteMany: async (args?: { where?: Record<string, Where> }) => {
        record("watchSyncPair", "deleteMany", args?.where);
        const hit = (p: WatchSyncPairRow) =>
          Object.entries(args?.where ?? {}).every(([rel, cond]) => whereMatches(p[rel as "plexUser" | "jellyfinUser"] ?? {}, cond));
        const kept = watchSyncPairs.filter((p) => !hit(p));
        const count = watchSyncPairs.length - kept.length;
        watchSyncPairs = kept;
        return { count };
      },
    },
    // PlayHistory has NO legitimate caller in this route — every op is journaled
    // so the guardrail-19 test can assert the model was never addressed at all.
    playHistory: rowDelegate("playHistory", () => [] as Record<string, unknown>[], () => {}),
    user: {
      findUnique: async (args: { where: { id: string } }) => {
        const u = usersById.get(args.where.id);
        return u ? { ...u } : null;
      },
      update: async () => ({}),
    },
    authSession: {
      findUnique: async (args: { where: { sessionId: string } }) =>
        authSessionsById.has(args.where.sessionId)
          ? { id: `row-${args.where.sessionId}`, sessionId: args.where.sessionId }
          : null,
      update: async () => ({}), // lastSeenAt fire-and-forget touch
    },
    auditLog: {
      create: async (args: { data: Record<string, unknown> }) => {
        auditRows.push(args.data);
        return args.data;
      },
    },
  };
}

const fakePrisma = {
  ...makeClient(null),
  $transaction: async (arg: unknown, opts?: { timeout?: number }) => {
    txOptions.push(opts);
    if (typeof arg === "function") {
      const id = ++txSeq;
      return (arg as (t: ReturnType<typeof makeClient>) => Promise<unknown>)(makeClient(id));
    }
    return Promise.all(arg as Promise<unknown>[]);
  },
};
(globalThis as unknown as { prisma: unknown }).prisma = fakePrisma;

// ── dynamic imports (env + globalThis stubs must precede the module graph) ──
const { NextRequest } = await import("next/server");
const { signSessionJwt } = await import("../src/lib/session-jwt.ts");
const { BATCH_TX_TIMEOUT } = await import("../src/lib/batch-write.ts");
const { GET, POST } = await import("../src/app/api/admin/media-instances/route.ts");

type Req = InstanceType<typeof NextRequest>;
const MASK = "••••••••";
const ENDPOINT = "http://localhost:3000/api/admin/media-instances";

// ── fixtures ────────────────────────────────────────────────────────────────
let seq = 0;
async function mintSession(role: string): Promise<{ userId: string; header: Record<string, string> }> {
  seq++;
  const userId = `actor-${seq}`;
  const sessionId = `actor-sess-${seq}`;
  usersById.set(userId, {
    id: userId, role, permissions: 0n, name: `Actor ${seq}`, email: "admin@example.com",
    mediaServer: null, notificationEmail: null,
    sessionsRevokedAt: null, passwordChangedAt: null, deactivatedAt: null,
  });
  authSessionsById.set(sessionId, { userId });
  const token = await signSessionJwt(
    { id: userId, role, permissions: "0", provider: "credentials", sessionId, expiresAt: Math.floor(Date.now() / 1000) + 86_400 },
    { expiresInSeconds: 7_200 },
  );
  return { userId, header: { authorization: `Bearer ${token}` } };
}

function getReq(headers: Record<string, string> = {}): Req {
  return new NextRequest(ENDPOINT, { method: "GET", headers });
}
function postReq(body: unknown, headers: Record<string, string> = {}): Req {
  return new NextRequest(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

// void logAudit(...) is fire-and-forget — drain it before asserting on audit rows.
const flush = async (rounds = 10) => { for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r)); };

const opsFor = (model: string, op?: string) => ops.filter((o) => o.model === model && (op === undefined || o.op === op));
const libSlugs = (rows: LibraryRow[]) => rows.map((r) => r.serverInstance).sort();

// Seeds a "remote" Plex instance: registry entry, connection + ancillary Setting
// rows, and library/session/server-user rows on BOTH the removed slug and
// neighbours (the default instance and a second named one) that must survive.
function seedPlexRemote() {
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }, { slug: "keep", name: "Keep" }]));
  settings.set("plexRemoteServerUrl", "http://10.0.0.5:32400");
  settings.set("plexRemoteAdminToken", "remote-token");
  settings.set("plexRemoteAdminEmail", "remote@example.com");
  settings.set("plexRemoteLibraries", "1,2");
  settings.set("plexRemotePathStripPrefix", "/mnt/remote");
  settings.set("plexRemoteMoviePathStripPrefix", "/mnt/remote/movies");
  settings.set("plexRemoteTvPathStripPrefix", "/mnt/remote/tv");
  settings.set("plexKeepServerUrl", "http://10.0.0.6:32400");
  settings.set("plexKeepAdminToken", "keep-token");

  plexLibrary = [
    { tmdbId: 1, mediaType: "MOVIE", serverInstance: "remote" },
    { tmdbId: 2, mediaType: "TV", serverInstance: "remote" },
    { tmdbId: 3, mediaType: "MOVIE", serverInstance: "" },
    { tmdbId: 4, mediaType: "MOVIE", serverInstance: "keep" },
  ];
  jellyfinLibrary = [
    // Same slug string on the OTHER service — a Plex removal must not touch it.
    { tmdbId: 5, mediaType: "MOVIE", serverInstance: "remote" },
  ];
  activeSessions = [
    { id: "plex:remote:11", source: "plex", serverInstance: "remote" },
    { id: "plex:22", source: "plex", serverInstance: "" },
    { id: "jellyfin:remote:33", source: "jellyfin", serverInstance: "remote" },
  ];
  serverUsers = [
    { id: "su-remote", source: "plex", serverInstance: "remote", active: true },
    { id: "su-default", source: "plex", serverInstance: "", active: true },
    { id: "su-jf-remote", source: "jellyfin", serverInstance: "remote", active: true },
  ];
}

// The manager UI never POSTs the synthesized default ("") entry, so "remove
// remote" is literally "the array no longer contains it".
const removeAll = { service: "plex", instances: [{ slug: "keep", name: "Keep" }] };

beforeEach(() => {
  ops.length = 0;
  txOptions.length = 0;
  fetchUrls.length = 0;
  auditRows.length = 0;
  warns.length = 0;
  errors.length = 0;
  settings.clear();
  plexLibrary = [];
  jellyfinLibrary = [];
  activeSessions = [];
  serverUsers = [];
  upstreamEvidence = [];
  watchSyncPairs = [];
  failUpsertKey = null;
  onLock = null;
  grantRows = [];
  watchSyncLockFree = true;
  lockEvents.length = 0;
  respond = (url) => { throw new Error(`unexpected fetch ${url}`); };
});

// ════════════════════════════════════════════════════════════════════════════
// Authorization fronting + input guards (nothing destructive may run first)
// ════════════════════════════════════════════════════════════════════════════

test("GET/POST: no session → 401; a plain USER → 403; the handler body never runs", async () => {
  assert.equal((await GET(getReq(), undefined)).status, 401);
  assert.equal((await POST(postReq(removeAll), undefined)).status, 401);

  const user = await mintSession("USER");
  assert.equal((await GET(getReq(user.header), undefined)).status, 403);
  const res = await POST(postReq(removeAll, user.header), undefined);
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: "Forbidden" });
  assert.equal(ops.filter((o) => o.op !== "findMany" && o.op !== "findUnique").length, 0, "no write may run for an unauthorized caller");
});

test("POST: a missing/malformed `instances` → 400 with ZERO writes — coercing it to [] would read as 'remove every named instance' and delete their libraries", async () => {
  const admin = await mintSession("ADMIN");
  seedPlexRemote();
  for (const body of [{ service: "plex" }, { service: "plex", instances: "remote" }, { service: "plex", instances: null }]) {
    const res = await POST(postReq(body, admin.header), undefined);
    assert.equal(res.status, 400, `body ${JSON.stringify(body)} must be rejected`);
    assert.deepEqual(await res.json(), { error: "instances must be an array" });
  }
  assert.equal(txOptions.length, 0, "the transaction must not even open");
  assert.equal(libSlugs(plexLibrary).length, 4, "not one library row may be deleted by a rejected request");
});

test("POST: a slug listed twice → 400 before any write — the last entry's settings would win over the registry's first", async () => {
  const admin = await mintSession("ADMIN");
  seedPlexRemote();
  const res = await POST(postReq({ service: "plex", instances: [{ slug: "remote", serverUrl: "http://10.0.0.5:32400" }, { slug: "remote", serverUrl: "http://10.0.0.6:32400" }] }, admin.header), undefined);
  assert.equal(res.status, 400);
  assert.match(((await res.json()) as { error: string }).error, /listed twice: remote/);
  assert.equal(txOptions.length, 0, "the transaction must not even open");
});

test("POST: the connection tests read every instance's URL and secret in ONE Setting query", async () => {
  const admin = await mintSession("ADMIN");
  respond = (url) => {
    if (url.hostname === "plex.tv") return okJson({ ok: true });
    return okJson({ MediaContainer: { machineIdentifier: "m" } });
  };
  settings.set("plexServerUrl", "http://10.0.0.4:32400");
  settings.set("plexAdminToken", "tok-default");
  settingKeyReads = [];
  const res = await POST(postReq({ service: "plex", instances: [
    { slug: "remote", serverUrl: "http://10.0.0.5:32400", adminToken: "tok-a" },
    { slug: "other", serverUrl: "http://10.0.0.6:32400", adminToken: "tok-b" },
  ] }, admin.header), undefined);
  assert.equal(res.status, 200);
  const connectionReads = settingKeyReads.filter((keys) => keys !== null && keys.every((k) => /(ServerUrl|AdminToken)$/.test(k)));
  assert.equal(connectionReads.length, 1, `one read, not one per instance: ${JSON.stringify(connectionReads)}`);
  assert.equal(connectionReads[0]!.length, 6, "the default and both named servers, URL and token each");
});

test("POST: an invalid slug → 400 before any write; an unknown service → 400", async () => {
  const admin = await mintSession("ADMIN");
  seedPlexRemote();
  const bad = await POST(postReq({ service: "plex", instances: [{ slug: "Bad Slug" }] }, admin.header), undefined);
  assert.equal(bad.status, 400);
  assert.match(((await bad.json()) as { error: string }).error, /invalid instance slug/);

  const svc = await POST(postReq({ service: "emby", instances: [] }, admin.header), undefined);
  assert.equal(svc.status, 400);
  assert.deepEqual(await svc.json(), { error: "service must be plex or jellyfin" });
  assert.equal(txOptions.length, 0);
  assert.equal(plexLibrary.length, 4);
});

// ════════════════════════════════════════════════════════════════════════════
// THE HEADLINE — removing an instance cleans up everything it owned, SCOPED
// ════════════════════════════════════════════════════════════════════════════

test("HEADLINE: removing a named Plex instance DELETES its PlexLibraryItem rows, scoped — the default's and another instance's rows survive, and so does the same slug on Jellyfin", async () => {
  const admin = await mintSession("ADMIN");
  seedPlexRemote();
  const res = await POST(postReq(removeAll, admin.header), undefined);
  assert.equal(res.status, 200);

  // The rows are gone: without this delete, nothing would ever remove them and
  // the admin stats would keep counting tmdb 1 + 2 forever.
  assert.deepEqual(libSlugs(plexLibrary), ["", "keep"], "only the removed slug's rows may be deleted");
  assert.deepEqual(libSlugs(jellyfinLibrary), ["remote"], "a Plex removal must not touch JellyfinLibraryItem");

  // Scoping is asserted on the query too, not just the surviving rows — an
  // unscoped deleteMany would pass a row check only until the fake's store
  // happened to be empty.
  const del = opsFor("plexLibraryItem", "deleteMany");
  assert.equal(del.length, 1);
  assert.deepEqual(del[0].where, { serverInstance: "remote" }, "the library delete MUST be scoped to the removed slug");
  assert.equal(opsFor("jellyfinLibraryItem", "deleteMany").length, 0);
});

test("HEADLINE (jellyfin): removing a named Jellyfin instance deletes JellyfinLibraryItem scoped, and leaves PlexLibraryItem alone", async () => {
  const admin = await mintSession("ADMIN");
  settings.set("jellyfinInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  settings.set("jellyfinRemoteUrl", "http://10.0.0.9:8096");
  settings.set("jellyfinRemoteApiKey", "jf-key");
  jellyfinLibrary = [
    { tmdbId: 1, mediaType: "MOVIE", serverInstance: "remote" },
    { tmdbId: 2, mediaType: "MOVIE", serverInstance: "" },
  ];
  plexLibrary = [{ tmdbId: 1, mediaType: "MOVIE", serverInstance: "remote" }];

  const res = await POST(postReq({ service: "jellyfin", instances: [] }, admin.header), undefined);
  assert.equal(res.status, 200);
  assert.deepEqual(libSlugs(jellyfinLibrary), [""]);
  assert.deepEqual(libSlugs(plexLibrary), ["remote"], "a Jellyfin removal must not touch PlexLibraryItem");
  assert.deepEqual(opsFor("jellyfinLibraryItem", "deleteMany")[0].where, { serverInstance: "remote" });
});

test("GUARDRAIL 28: MediaServerUser is SOFT-deleted (active:false), scoped by source+serverInstance — never hard-deleted", async () => {
  const admin = await mintSession("ADMIN");
  seedPlexRemote();
  assert.equal((await POST(postReq(removeAll, admin.header), undefined)).status, 200);

  assert.equal(
    opsFor("mediaServerUser", "deleteMany").length,
    0,
    "a hard delete would THROW on any row holding PlayHistory/ActiveSession (onDelete: Restrict) and destroy irreplaceable attribution",
  );
  const upd = opsFor("mediaServerUser", "updateMany");
  assert.equal(upd.length, 1);
  assert.deepEqual(upd[0].where, { source: "plex", serverInstance: "remote" });
  assert.deepEqual(upd[0].data, { active: false });

  // The rows still EXIST — their history stays attributed (guardrail 28: usage
  // data outlives a removal).
  assert.deepEqual(serverUsers.map((u) => `${u.id}:${u.active}`).sort(), [
    "su-default:true",
    "su-jf-remote:true",
    "su-remote:false",
  ]);
});

test("GUARDRAIL 19: PlayHistory is never addressed at all — no delete, no update, not even a read", async () => {
  const admin = await mintSession("ADMIN");
  seedPlexRemote();
  assert.equal((await POST(postReq(removeAll, admin.header), undefined)).status, 200);
  assert.deepEqual(opsFor("playHistory"), [], "the live poller is PlayHistory's sole writer — nothing here may touch it");
});

test("ActiveSession rows for the removed slug are deleted, scoped by source+serverInstance", async () => {
  const admin = await mintSession("ADMIN");
  seedPlexRemote();
  assert.equal((await POST(postReq(removeAll, admin.header), undefined)).status, 200);

  const del = opsFor("activeSession", "deleteMany");
  assert.equal(del.length, 1);
  assert.deepEqual(del[0].where, { source: "plex", serverInstance: "remote" });
  assert.deepEqual(
    activeSessions.map((s) => s.id).sort(),
    ["jellyfin:remote:33", "plex:22"],
    "the default instance's session and the same slug on Jellyfin must survive",
  );
});

test("WATCH SYNC (19e): removing a Plex instance deletes the pairs whose Plex account is on it, scoped — read points and ratingKey ledger go with them", async () => {
  // Plex ratingKeys are per-server integers: a pair left behind would resume on
  // a server later registered under the same slug with the old read point and
  // a ledger that suppresses (or echo-skips) colliding keys.
  const admin = await mintSession("ADMIN");
  seedPlexRemote();
  watchSyncPairs = [
    { id: "wp-remote", plexUser: { source: "plex", serverInstance: "remote" }, jellyfinUser: { source: "jellyfin", serverInstance: "" } },
    { id: "wp-default", plexUser: { source: "plex", serverInstance: "" }, jellyfinUser: { source: "jellyfin", serverInstance: "" } },
    // The same slug on the OTHER service: a Plex removal must not touch it.
    { id: "wp-jf-remote", plexUser: { source: "plex", serverInstance: "keep" }, jellyfinUser: { source: "jellyfin", serverInstance: "remote" } },
  ];
  assert.equal((await POST(postReq(removeAll, admin.header), undefined)).status, 200);
  await flush();

  const del = opsFor("watchSyncPair", "deleteMany");
  assert.equal(del.length, 1);
  assert.deepEqual(del[0].where, { plexUser: { source: "plex", serverInstance: "remote" } });
  assert.deepEqual(watchSyncPairs.map((p) => p.id).sort(), ["wp-default", "wp-jf-remote"]);
  assert.equal(opsFor("mediaServerUser", "deleteMany").length, 0, "the identities themselves are only soft-deleted (guardrail 28)");
  const details = JSON.parse(String(auditRows[0].details)) as { removedCounts: Record<string, { watchSyncPairs: number }> };
  assert.equal(details.removedCounts.remote.watchSyncPairs, 1, "the audit names what was destroyed");
});

test("WATCH SYNC (19e): removing a Jellyfin instance deletes the pairs whose Jellyfin user is on it, scoped", async () => {
  const admin = await mintSession("ADMIN");
  settings.set("jellyfinInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  settings.set("jellyfinRemoteUrl", "http://10.0.0.9:8096");
  settings.set("jellyfinRemoteApiKey", "jf-key");
  watchSyncPairs = [
    { id: "wp-jf-remote", plexUser: { source: "plex", serverInstance: "" }, jellyfinUser: { source: "jellyfin", serverInstance: "remote" } },
    { id: "wp-jf-default", plexUser: { source: "plex", serverInstance: "" }, jellyfinUser: { source: "jellyfin", serverInstance: "" } },
    { id: "wp-plex-remote", plexUser: { source: "plex", serverInstance: "remote" }, jellyfinUser: { source: "jellyfin", serverInstance: "" } },
  ];
  assert.equal((await POST(postReq({ service: "jellyfin", instances: [] }, admin.header), undefined)).status, 200);
  assert.deepEqual(opsFor("watchSyncPair", "deleteMany")[0].where, { jellyfinUser: { source: "jellyfin", serverInstance: "remote" } });
  assert.deepEqual(watchSyncPairs.map((p) => p.id).sort(), ["wp-jf-default", "wp-plex-remote"]);
});

test("Setting cleanup covers the WHOLE per-instance field union, not just the connection pair", async () => {
  const admin = await mintSession("ADMIN");
  seedPlexRemote();
  assert.equal((await POST(postReq(removeAll, admin.header), undefined)).status, 200);

  const del = opsFor("setting", "deleteMany");
  assert.equal(del.length, 1);
  assert.deepEqual(
    ((del[0].where as { key: { in: string[] } }).key.in).sort(),
    [
      "plexRemoteAdminEmail",
      "plexRemoteAdminToken",
      "plexRemoteLibraries",
      // App-written identity for the watch links (guardrail 35b): a server
      // re-registered under this slug must not inherit another server's id.
      "plexRemoteMachineId",
      "plexRemoteMoviePathStripPrefix",
      "plexRemotePathStripPrefix",
      // App-written status key — this instance still owns it, so removal must
      // take it or the row outlives the instance with nothing left to clean it.
      "plexRemoteServerReachable",
      "plexRemoteServerUrl",
      "plexRemoteTvPathStripPrefix",
      // The upstream watch-record status (guardrail 14d): left behind, a server
      // re-registered under this slug would inherit an "ok" it never earned.
      "upstreamWatch:status:plex:remote",
    ],
    "Libraries/*PathStripPrefix must be deleted too — an orphaned row would be silently inherited by a future instance re-created under the same slug",
  );
  for (const key of [...settings.keys()]) {
    assert.ok(!key.startsWith("plexRemote"), `${key} survived the removal`);
  }
  assert.equal(settings.get("plexKeepAdminToken"), "keep-token", "another instance's keys are untouched");
});

test("a slug that COLLIDES with a default-instance key (\"movie\"/\"tv\") never deletes the default server's Settings", async () => {
  // instanceKeySegment capitalizes only the slug's first character, so
  // plexSettingKey("movie", "PathStripPrefix") and
  // plexSettingKey("", "MoviePathStripPrefix") are the SAME string —
  // "plexMoviePathStripPrefix" — and "movie"/"tv" both pass the slug regex.
  // Without the default-key subtraction, removing an instance named "movie"
  // silently deletes the DEFAULT server's movie path-strip prefix, changing
  // its path normalization (bad-matches, the library diff) with no audit line
  // naming the key.
  const admin = await mintSession("ADMIN");
  settings.set("plexInstances", JSON.stringify([{ slug: "movie", name: "Movie Box" }]));
  settings.set("plexMovieServerUrl", "http://10.0.0.9:32400");
  settings.set("plexMovieAdminToken", "movie-token");
  settings.set("plexMoviePathStripPrefix", "/mnt/media/movies"); // the DEFAULT instance's key
  settings.set("plexTvPathStripPrefix", "/mnt/media/tv");

  const res = await POST(postReq({ service: "plex", instances: [] }, admin.header), undefined);
  assert.equal(res.status, 200);

  const del = opsFor("setting", "deleteMany");
  const deleted = (del[0].where as { key: { in: string[] } }).key.in;
  assert.ok(
    !deleted.includes("plexMoviePathStripPrefix"),
    "the default server's movie strip prefix must never be in the removal key set",
  );
  assert.equal(
    settings.get("plexMoviePathStripPrefix"),
    "/mnt/media/movies",
    "the default instance's Setting survives the collision",
  );
  assert.equal(settings.get("plexTvPathStripPrefix"), "/mnt/media/tv");
  // The instance's own non-colliding keys are still cleaned up.
  assert.equal(settings.get("plexMovieServerUrl"), undefined);
  assert.equal(settings.get("plexMovieAdminToken"), undefined);
});

test("POST: a NEW slug that collides with a default-instance key is refused 400 with no write; an already-registered one is still saved", async () => {
  const admin = await mintSession("ADMIN");
  respond = () => okJson({ MediaContainer: { machineIdentifier: "m" } });
  settings.set("plexMoviePathStripPrefix", "/mnt/media/movies");
  const refused = await POST(postReq({ service: "plex", instances: [{ slug: "movie", serverUrl: "http://10.0.0.9:32400" }] }, admin.header), undefined);
  assert.equal(refused.status, 400);
  assert.match(((await refused.json()) as { error: string }).error, /"movie"/);
  assert.equal(opsFor("setting", "upsert").length, 0, "nothing written: not the registry, not a connection setting");
  assert.equal(settings.get("plexInstances"), undefined);

  settings.set("plexInstances", JSON.stringify([{ slug: "movie", name: "Movie Box" }]));
  const kept = await POST(postReq({ service: "plex", instances: [{ slug: "movie", name: "Movie Box", serverUrl: "http://10.0.0.9:32400" }] }, admin.header), undefined);
  assert.equal(kept.status, 200, "a slug saved before the check can still be edited");
});

test("ONE transaction: the registry write AND every cleanup op share a single tx, opened with BATCH_TX_TIMEOUT", async () => {
  const admin = await mintSession("ADMIN");
  seedPlexRemote();
  assert.equal((await POST(postReq(removeAll, admin.header), undefined)).status, 200);

  assert.equal(txOptions.length, 1, "exactly one transaction");
  assert.equal(txOptions[0]?.timeout, BATCH_TX_TIMEOUT, "a library deleteMany can span 25k+ rows");

  const registryUpsert = opsFor("setting", "upsert").find((o) => (o.where as { key: string }).key === "plexInstances");
  assert.ok(registryUpsert, "the registry JSON must be written");
  const txId = registryUpsert.txId;
  assert.ok(txId !== null, "the registry write must be INSIDE the transaction");

  // If the registry commits and a delete doesn't, the slug is deregistered with
  // its rows still present and nothing will ever retry — permanent orphans.
  const cleanup = [
    ...opsFor("setting", "deleteMany"),
    ...opsFor("plexLibraryItem", "deleteMany"),
    ...opsFor("activeSession", "deleteMany"),
    ...opsFor("mediaServerUser", "updateMany"),
    ...opsFor("upstreamWatchEvidence", "deleteMany"),
    ...opsFor("serverWatchedTitle", "deleteMany"),
    ...opsFor("serverWatchCursor", "deleteMany"),
    ...opsFor("watchSyncPair", "deleteMany"),
  ];
  assert.equal(cleanup.length, 8, "all eight cleanup ops ran");
  // The For You history rows are scoped through their server identity to the
  // removed (service, slug) — never a bare deleteMany (guardrail 40c / 35).
  for (const op of [...opsFor("serverWatchedTitle", "deleteMany"), ...opsFor("serverWatchCursor", "deleteMany")]) {
    assert.deepEqual(op.where, { mediaServerUser: { source: "plex", serverInstance: "remote" } });
  }
  for (const op of cleanup) {
    assert.equal(op.txId, txId, `${op.model}.${op.op} must run in the same transaction as the registry write`);
  }
});

test("GUARDRAIL 23: a failing write inside the transaction PROPAGATES — the cleanup never runs and nothing is audited as success", async () => {
  const admin = await mintSession("ADMIN");
  seedPlexRemote();
  failUpsertKey = "plexInstances"; // the very first in-tx write blows up

  // The fake has no rollback machinery, so what's pinned is the shape that makes
  // a real rollback possible: the error escapes the callback (a caught-and-
  // ignored one would leave Postgres's tx aborted while the route answered 200,
  // silently discarding every earlier write) and no later op is attempted.
  await assert.rejects(
    () => POST(postReq(removeAll, admin.header), undefined),
    /setting upsert exploded/,
  );
  await flush();
  assert.deepEqual(libSlugs(plexLibrary), ["", "keep", "remote", "remote"], "no library row may be destroyed by a failed save");
  assert.equal(opsFor("plexLibraryItem", "deleteMany").length, 0, "the cleanup must not run after a failed registry write");
  assert.deepEqual(auditRows, [], "a failed operation must not be audited as a success");
});

test("removal is audited post-commit with the slugs and row counts destroyed (guardrail 26: logAudit, never logAuditOrFail)", async () => {
  const admin = await mintSession("ADMIN");
  seedPlexRemote();
  assert.equal((await POST(postReq(removeAll, admin.header), undefined)).status, 200);
  await flush();

  assert.equal(auditRows.length, 1);
  assert.equal(auditRows[0].action, "SETTINGS_CHANGE");
  assert.equal(auditRows[0].target, "media-instances:plex");
  const details = JSON.parse(String(auditRows[0].details)) as {
    removed: string[];
    removedCounts: Record<string, { libraryItems: number; activeSessions: number; serverUsersDisabled: number; watchSyncPairs: number; grantsRevoked: number }>;
  };
  assert.deepEqual(details.removed, ["remote"]);
  assert.deepEqual(details.removedCounts.remote, { libraryItems: 2, activeSessions: 1, serverUsersDisabled: 1, watchSyncPairs: 0, grantsRevoked: 0 });
});

test("removing a server revokes users' visibility grants for ITS service and slug only, in the save's transaction", async () => {
  // A grant names only the service and the slug. Left behind, it is invisible
  // until a server is registered under "remote" again, and then every account
  // that could see the old server sees the new one without anyone granting it.
  const admin = await mintSession("ADMIN");
  seedPlexRemote();
  grantRows = [
    { id: "alice", mediaServerGrants: { plex: { remote: { view: true }, keep: { view: true } }, jellyfin: { remote: { view: true } } } },
    { id: "bob", mediaServerGrants: { plex: { keep: { view: true } } } },
    { id: "carol", mediaServerGrants: null },
  ];
  assert.equal((await POST(postReq(removeAll, admin.header), undefined)).status, 200);
  await flush();

  assert.deepEqual(grantRows[0].mediaServerGrants, { plex: { keep: { view: true } }, jellyfin: { remote: { view: true } } }, "only plex \"remote\" is revoked: another server and the Jellyfin server of the same slug keep theirs");
  assert.deepEqual(grantRows[1].mediaServerGrants, { plex: { keep: { view: true } } });
  const revokes = opsFor("$executeRaw", "revokeGrants");
  assert.equal(revokes.length, 1, "one statement per removed server");
  const lockAt = ops.findIndex((o) => o.model === "$executeRaw" && o.op === "lock");
  assert.ok(lockAt >= 0 && ops.indexOf(revokes[0]) > lockAt, "inside the save's transaction, after its lock");
  const details = JSON.parse(String(auditRows[0].details)) as { removedCounts: Record<string, { grantsRevoked: number }> };
  assert.equal(details.removedCounts.remote.grantsRevoked, 1, "the audit says how many accounts lost a grant");
});

test("a save that removes NOTHING performs no cleanup at all (the default instance is never a removal candidate)", async () => {
  const admin = await mintSession("ADMIN");
  seedPlexRemote();
  const res = await POST(
    postReq({ service: "plex", instances: [{ slug: "remote", name: "Remote" }, { slug: "keep", name: "Keep" }] }, admin.header),
    undefined,
  );
  assert.equal(res.status, 200);
  assert.equal(opsFor("plexLibraryItem", "deleteMany").length, 0);
  assert.equal(opsFor("activeSession", "deleteMany").length, 0);
  assert.equal(opsFor("mediaServerUser", "updateMany").length, 0);
  assert.equal(opsFor("setting", "deleteMany").length, 0);
  assert.equal(opsFor("watchSyncPair", "deleteMany").length, 0);
  assert.deepEqual(libSlugs(plexLibrary), ["", "keep", "remote", "remote"]);
});

test("POST: an instance name is trimmed on storage and refused past 100 characters with ZERO writes", async () => {
  // The name renders on the server picker, availability badges and admin chips;
  // the registry normalizer stores it verbatim, so the bound lives here (A14b).
  const admin = await mintSession("ADMIN");
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));

  const long = await POST(postReq({ service: "plex", instances: [{ slug: "remote", name: "n".repeat(101) }] }, admin.header), undefined);
  assert.equal(long.status, 400);
  assert.deepEqual(await long.json(), { error: 'Name for "remote" must be 100 characters or fewer' });
  assert.equal(opsFor("setting", "upsert").length, 0, "a refused body must write nothing");
  assert.equal(JSON.parse(settings.get("plexInstances") ?? "[]")[0].name, "Remote");

  const ok = await POST(postReq({ service: "plex", instances: [{ slug: "remote", name: "  Trimmed  " }] }, admin.header), undefined);
  assert.equal(ok.status, 200);
  assert.equal(JSON.parse(settings.get("plexInstances") ?? "[]")[0].name, "Trimmed");
  assert.equal((await POST(postReq({ service: "plex", instances: [{ slug: "remote", name: "n".repeat(100) }] }, admin.header), undefined)).status, 200, "exactly 100 is fine");
});

// ════════════════════════════════════════════════════════════════════════════
// Connection-field writes: the mask sentinel, and guardrail 7a
// ════════════════════════════════════════════════════════════════════════════

test("POST: a kept (mask) secret with a CHANGED server address is refused 400 with ZERO writes; the same address, or a retyped secret, saves", async () => {
  const admin = await mintSession("ADMIN");
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  settings.set("plexRemoteServerUrl", "http://10.0.0.5:32400");
  settings.set("plexRemoteAdminToken", "original-secret");
  const post = (inst: Record<string, unknown>) =>
    POST(postReq({ service: "plex", instances: [{ slug: "remote", name: "Remote", ...inst }] }, admin.header), undefined);

  const moved = await post({ serverUrl: "http://evil.example:32400", adminToken: MASK });
  assert.equal(moved.status, 400);
  assert.equal(opsFor("setting", "upsert").length, 0);
  assert.equal(settings.get("plexRemoteServerUrl"), "http://10.0.0.5:32400");

  assert.equal((await post({ serverUrl: "http://10.0.0.5:32400/", adminToken: MASK })).status, 200);
  assert.equal((await post({ serverUrl: "http://other.example:32400", adminToken: "typed-again" })).status, 200);
  assert.equal(settings.get("plexRemoteAdminToken"), "typed-again");
});

test("POST: an OMITTED secret keeps the stored one too, so a changed address is refused 400 with ZERO writes; with no secret stored, or an explicit clear, it saves", async () => {
  const admin = await mintSession("ADMIN");
  settings.set("jellyfinInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  settings.set("jellyfinRemoteUrl", "http://10.0.0.5:8096");
  settings.set("jellyfinRemoteApiKey", "original-secret");
  const post = (inst: Record<string, unknown>) =>
    POST(postReq({ service: "jellyfin", instances: [{ slug: "remote", name: "Remote", ...inst }] }, admin.header), undefined);

  const moved = await post({ url: "http://evil.example:8096" });
  assert.equal(moved.status, 400);
  assert.equal(opsFor("setting", "upsert").length, 0);
  assert.equal(settings.get("jellyfinRemoteUrl"), "http://10.0.0.5:8096");

  // The same address with the field left out is an ordinary save.
  assert.equal((await post({ url: "http://10.0.0.5:8096/" })).status, 200);
  // An explicit "" clears the secret, so nothing follows the new address.
  assert.equal((await post({ url: "http://other.example:8096", apiKey: "" })).status, 200);
  assert.equal(settings.get("jellyfinRemoteApiKey"), "");
  // No secret stored: an omitted field keeps nothing.
  assert.equal((await post({ url: "http://third.example:8096" })).status, 200);
  assert.equal(settings.get("jellyfinRemoteUrl"), "http://third.example:8096");
});

test("POST: free-text fields past their cap are refused 400 before any write", async () => {
  const admin = await mintSession("ADMIN");
  const res = await POST(
    postReq({ service: "plex", instances: [{ slug: "remote", name: "R", libraries: "1,".repeat(2000) }] }, admin.header),
    undefined,
  );
  assert.equal(res.status, 400);
  assert.equal(opsFor("setting", "upsert").length, 0);
});

test("an untouched secret sent back as the mask sentinel is SKIPPED, not written; a real value is stored as RAW PLAINTEXT (guardrail 7a)", async () => {
  const admin = await mintSession("ADMIN");
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  settings.set("plexRemoteAdminToken", "original-secret");

  const res = await POST(
    postReq(
      {
        service: "plex",
        instances: [
          { slug: "remote", name: "Remote", serverUrl: "  http://10.0.0.5:32400  ", adminToken: MASK, adminEmail: " a@b.co " },
          { slug: "fresh", name: "Fresh", adminToken: "brand-new-secret" },
        ],
      },
      admin.header,
    ),
    undefined,
  );
  assert.equal(res.status, 200);

  const upserted = (key: string) => opsFor("setting", "upsert").filter((o) => (o.where as { key: string }).key === key);
  assert.equal(upserted("plexRemoteAdminToken").length, 0, "the mask sentinel must never reach the DB");
  assert.equal(settings.get("plexRemoteAdminToken"), "original-secret", "the stored secret survives an unedited save");
  assert.equal(settings.get("plexRemoteServerUrl"), "http://10.0.0.5:32400", "URL values are trimmed");
  assert.equal(settings.get("plexRemoteAdminEmail"), undefined, "a typed owner email is never stored: it follows the token");
  assert.equal(upserted("plexFreshAdminToken")[0]?.data, "brand-new-secret");
  assert.ok(
    !String(settings.get("plexFreshAdminToken")).startsWith("enc:v1:"),
    "the Prisma extension is the sole encryptor — a route-level encryptToken would double-wrap (guardrail 7a)",
  );
});

// ════════════════════════════════════════════════════════════════════════════
// restrictSignIn on the Jellyfin instance payload
// Wire contract the settings UI depends on:
//   GET  → jellyfin[].restrictSignIn: boolean (absent row ⇒ true, fail-closed)
//   POST → { restrictSignIn?: boolean } writes "true"/"false"; omitted ⇒ untouched
// ════════════════════════════════════════════════════════════════════════════

test("restrictSignIn round-trip: POST writes \"true\"/\"false\", GET reports the boolean, and an absent row defaults to TRUE (fail-closed, matching isJellyfinSignInAllowed)", async () => {
  const admin = await mintSession("ADMIN");
  settings.set("jellyfinInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));

  // No jellyfinRemoteRestrictSignIn row yet — a named instance is fail-closed by
  // default, exactly like the default instance, so the UI must render "on".
  const initial = (await (await GET(getReq(admin.header), undefined)).json()) as {
    jellyfin: Array<{ slug: string; restrictSignIn: boolean }>;
  };
  assert.deepEqual(
    initial.jellyfin.map((i) => [i.slug, i.restrictSignIn]),
    [["", true], ["remote", true]],
    "an absent Setting row must read as restricted, never as false",
  );

  // Turn it off for the named instance. Before this route wrote the key, NOTHING
  // could: /api/settings drops unknown keys with a silent 200, and its static
  // ALLOWED_KEYS list cannot enumerate admin-defined slugs — so named Jellyfin
  // instances were permanently fail-closed.
  const off = await POST(
    postReq({ service: "jellyfin", instances: [{ slug: "remote", name: "Remote", restrictSignIn: false }] }, admin.header),
    undefined,
  );
  assert.equal(off.status, 200);
  assert.equal(settings.get("jellyfinRemoteRestrictSignIn"), "false", "the Setting value is the string auth.ts parses");
  assert.deepEqual(
    ((await off.json()) as { instances: Array<{ slug: string; restrictSignIn: boolean }> }).instances.map((i) => [i.slug, i.restrictSignIn]),
    [["", true], ["remote", false]],
    "the POST response carries the same view shape as GET",
  );

  // Omitting the field leaves the stored value alone (it is not a tri-state the
  // UI has to resend).
  const untouched = await POST(
    postReq({ service: "jellyfin", instances: [{ slug: "remote", name: "Remote", url: "http://10.0.0.9:8096" }] }, admin.header),
    undefined,
  );
  assert.equal(untouched.status, 200);
  assert.equal(settings.get("jellyfinRemoteRestrictSignIn"), "false", "an omitted restrictSignIn must not reset the toggle");

  // And back on.
  await POST(postReq({ service: "jellyfin", instances: [{ slug: "remote", restrictSignIn: true }] }, admin.header), undefined);
  assert.equal(settings.get("jellyfinRemoteRestrictSignIn"), "true");
});

test("removing a Jellyfin instance also deletes its RestrictSignIn row (the widened field union)", async () => {
  const admin = await mintSession("ADMIN");
  settings.set("jellyfinInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  settings.set("jellyfinRemoteRestrictSignIn", "false");
  settings.set("jellyfinRemoteUrl", "http://10.0.0.9:8096");

  assert.equal((await POST(postReq({ service: "jellyfin", instances: [] }, admin.header), undefined)).status, 200);
  assert.equal(
    settings.has("jellyfinRemoteRestrictSignIn"),
    false,
    "a surviving 'false' row would silently disable sign-in restriction on a future instance with the same slug",
  );
});

// ════════════════════════════════════════════════════════════════════════════
// `restricted` — the per-server VISIBILITY flag (per-user media-server grants)
// Wire contract the instances manager depends on, for BOTH services:
//   GET  → <service>[].restricted: boolean (registry metadata, not a Setting)
//   POST → { restricted?: boolean } persists into the registry JSON
// The manager round-trips the GET view straight back through POST, so an
// unechoed or undefaulted field silently CLEARS the flag on the next save —
// which un-gates a private server's whole library for every user at once.
// ════════════════════════════════════════════════════════════════════════════

test("restricted round-trip: POST persists it into the registry, GET echoes it for both services, and re-POSTing the GET view unchanged does NOT clear it", async () => {
  const admin = await mintSession("ADMIN");

  for (const service of ["plex", "jellyfin"] as const) {
    const on = await POST(
      postReq({ service, instances: [{ slug: "remote", name: "Remote", restricted: true }, { slug: "open", name: "Open" }] }, admin.header),
      undefined,
    );
    assert.equal(on.status, 200);
    assert.deepEqual(
      ((await on.json()) as { instances: Array<{ slug: string; restricted: boolean }> }).instances.map((i) => [i.slug, i.restricted]),
      [["", false], ["remote", true], ["open", false]],
      `${service}: the POST response view must carry restricted, and an omitted field must default to open`,
    );

    // The flag lives in the registry JSON, NOT in a Setting row of its own —
    // nothing would ever clean up a stray per-instance key on removal.
    assert.deepEqual(
      JSON.parse(settings.get(service === "plex" ? "plexInstances" : "jellyfinInstances")!),
      [{ slug: "remote", name: "Remote", restricted: true }, { slug: "open", name: "Open", restricted: false }],
    );

    const view = (await (await GET(getReq(admin.header), undefined)).json()) as Record<string, Array<{ slug: string; name: string; restricted: boolean }>>;
    assert.deepEqual(
      view[service].map((i) => [i.slug, i.restricted]),
      [["", false], ["remote", true], ["open", false]],
      `${service}: GET must echo restricted — the manager reads this straight into its draft`,
    );

    // THE REGRESSION: feed the GET view back verbatim, exactly as the manager's
    // save() does for an admin who only edited the display name. Before the
    // route round-tripped the field, this save dropped it and the server went
    // public.
    const resave = await POST(
      postReq({ service, instances: view[service].filter((i) => i.slug !== "").map((i) => ({ slug: i.slug, name: i.name, restricted: i.restricted })) }, admin.header),
      undefined,
    );
    assert.equal(resave.status, 200);
    assert.deepEqual(
      ((await resave.json()) as { instances: Array<{ slug: string; restricted: boolean }> }).instances.map((i) => [i.slug, i.restricted]),
      [["", false], ["remote", true], ["open", false]],
      `${service}: an unedited round-trip must not un-restrict the server`,
    );

    // And explicitly off again.
    await POST(postReq({ service, instances: [{ slug: "remote", name: "Remote", restricted: false }] }, admin.header), undefined);
    assert.deepEqual(JSON.parse(settings.get(service === "plex" ? "plexInstances" : "jellyfinInstances")!), [
      { slug: "remote", name: "Remote", restricted: false },
    ]);
    settings.clear();
  }
});

test("the DEFAULT (\"\") instance can never be restricted, even if a client asks — it is synthesized, and a restricted default would blank the library on a single-server install", async () => {
  const admin = await mintSession("ADMIN");
  const res = await POST(
    postReq({ service: "plex", instances: [{ slug: "", name: "Default", restricted: true }, { slug: "remote", restricted: true }] }, admin.header),
    undefined,
  );
  assert.equal(res.status, 200);
  assert.deepEqual(
    JSON.parse(settings.get("plexInstances")!),
    [{ slug: "remote", name: "remote", restricted: true }],
    "the \"\" entry must never reach the registry — it would shadow defaultInstanceConfig()",
  );
  assert.deepEqual(
    ((await res.json()) as { instances: Array<{ slug: string; restricted: boolean }> }).instances.map((i) => [i.slug, i.restricted]),
    [["", false], ["remote", true]],
  );
});

test("restricted is coerced strictly (=== true) — a hand-edited \"true\"/1 in the payload reads as OPEN, never as restricted", async () => {
  const admin = await mintSession("ADMIN");
  const res = await POST(
    postReq(
      { service: "jellyfin", instances: [{ slug: "a", restricted: "true" }, { slug: "b", restricted: 1 }, { slug: "c", restricted: true }] },
      admin.header,
    ),
    undefined,
  );
  assert.equal(res.status, 200);
  assert.deepEqual(
    ((await res.json()) as { instances: Array<{ slug: string; restricted: boolean }> }).instances.map((i) => [i.slug, i.restricted]),
    [["", false], ["a", false], ["b", false], ["c", true]],
    "truthiness would let a malformed value silently gate a server nobody has been granted",
  );
});

// ════════════════════════════════════════════════════════════════════════════
// The Plex connection test must probe the entered ServerUrl
// ════════════════════════════════════════════════════════════════════════════

test("Plex connection test: a valid token but an UNREACHABLE ServerUrl reports failure — pingPlexToken alone never touches the URL", async () => {
  const admin = await mintSession("ADMIN");
  respond = (url) => {
    if (url.hostname === "plex.tv") return okJson({ ok: true }); // token is genuinely valid
    if (url.hostname === "10.0.0.5") return new Response("nope", { status: 500 }); // wrong/unreachable server
    throw new Error(`unexpected fetch ${url}`);
  };
  const res = await POST(
    postReq(
      { service: "plex", instances: [{ slug: "remote", name: "Remote", serverUrl: "http://10.0.0.5:32400", adminToken: "tok" }] },
      admin.header,
    ),
    undefined,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as { testResults: Record<string, { ok?: boolean; error?: string }> };
  assert.deepEqual(
    body.testResults.remote,
    { error: "Plex server unreachable" },
    "a token-only check reported {ok:true} here, so the UI said 'Connected' for a server it had never contacted",
  );
  assert.ok(fetchUrls.includes("http://10.0.0.5:32400/identity"), "the entered ServerUrl must actually be probed");
});

test("Plex connection test: token + reachable server → ok; an invalid token fails EARLY with its own message and no server probe", async () => {
  const admin = await mintSession("ADMIN");
  respond = (url) => {
    if (url.hostname === "plex.tv") return okJson({ ok: true });
    if (url.hostname === "10.0.0.5") return okJson({ MediaContainer: { machineIdentifier: "machine-abc" } });
    throw new Error(`unexpected fetch ${url}`);
  };
  const good = await POST(
    postReq({ service: "plex", instances: [{ slug: "remote", serverUrl: "http://10.0.0.5:32400", adminToken: "tok" }] }, admin.header),
    undefined,
  );
  assert.deepEqual(((await good.json()) as { testResults: Record<string, unknown> }).testResults.remote, { ok: true });

  fetchUrls.length = 0;
  respond = (url) => {
    if (url.hostname === "plex.tv") return new Response("unauthorized", { status: 401 });
    throw new Error(`unexpected fetch ${url}`);
  };
  const bad = await POST(
    postReq({ service: "plex", instances: [{ slug: "remote", serverUrl: "http://10.0.0.5:32400", adminToken: "tok" }] }, admin.header),
    undefined,
  );
  assert.deepEqual(
    ((await bad.json()) as { testResults: Record<string, unknown> }).testResults.remote,
    { error: "Plex token check failed" },
    "a bad token keeps its own distinct message",
  );
  assert.deepEqual(fetchUrls.filter((u) => u.includes("10.0.0.5")), [], "no point probing the server with a token plex.tv rejected");
});

// ════════════════════════════════════════════════════════════════════════════
// Secrets are type-checked and bounded before the transaction opens
// ════════════════════════════════════════════════════════════════════════════

test("a non-string or over-long adminToken / apiKey is 400 before the transaction opens", async () => {
  // Each reached tx.setting.upsert as-is and failed inside the transaction — a
  // 500 instead of a 400.
  const admin = await mintSession("ADMIN");
  seedPlexRemote();
  const cases: Array<[string, Record<string, unknown>]> = [
    ["plex", { adminToken: 123 }],
    ["plex", { adminToken: null }],
    ["plex", { adminToken: { set: "x" } }],
    ["plex", { adminToken: "t".repeat(4097) }],
    ["jellyfin", { apiKey: {} }],
    ["jellyfin", { apiKey: [] }],
  ];
  for (const [service, fields] of cases) {
    ops.length = 0;
    const res = await POST(postReq({ service, instances: [{ slug: "remote", name: "Remote", ...fields }] }, admin.header), undefined);
    assert.equal(res.status, 400, `${service} ${JSON.stringify(fields).slice(0, 60)} must be refused`);
    assert.match(((await res.json()) as { error: string }).error, /for "remote" must be text of at most 4096 characters/);
  }
  assert.equal(txOptions.length, 0, "no transaction opened");
  assert.equal(opsFor("setting", "upsert").length, 0);
  assert.equal(settings.get("plexRemoteAdminToken"), "remote-token");

  const ok = await POST(postReq({ service: "plex", instances: [{ slug: "remote", name: "Remote", adminToken: "t".repeat(4096) }, { slug: "keep", name: "Keep" }] }, admin.header), undefined);
  assert.equal(ok.status, 200, "exactly the cap is accepted");
});

// ════════════════════════════════════════════════════════════════════════════
// Concurrent saves: the removal diff is computed under the save lock
// ════════════════════════════════════════════════════════════════════════════

test("the registry read that decides removals runs in the transaction, after the save lock and before the registry write", async () => {
  const admin = await mintSession("ADMIN");
  seedPlexRemote();
  assert.equal((await POST(postReq(removeAll, admin.header), undefined)).status, 200);

  const lockAt = ops.findIndex((o) => o.model === "$executeRaw");
  // The save's own read (a read before the transaction only decides whether a
  // removal takes the watch-sync lock).
  const readAt = ops.findIndex((o) => o.txId !== null && o.model === "setting" && o.op === "findUnique" && (o.where as { key: string }).key === "plexInstances");
  const writeAt = ops.findIndex((o) => o.model === "setting" && o.op === "upsert" && (o.where as { key: string }).key === "plexInstances");
  assert.ok(lockAt >= 0 && readAt > lockAt && writeAt > readAt, "lock → registry read → registry write");
  assert.match(String((ops[lockAt].where as { sql: string }).sql), /pg_advisory_xact_lock\(2101, 3\)/, "Plex's own save lock");
  const txId = ops[writeAt].txId;
  assert.ok(txId !== null);
  assert.equal(ops[lockAt].txId, txId, "the lock is taken inside the save's transaction");
  assert.equal(ops[readAt].txId, txId, "the registry is read through the transaction client, not the top-level one");
});

test("a server another save added while this one waited for the lock is removed WITH its rows, not orphaned", async () => {
  // Read before the transaction, the diff never saw "west": the registry write
  // dropped it and its token, library rows and sessions stayed forever.
  const admin = await mintSession("ADMIN");
  seedPlexRemote();
  onLock = () => {
    onLock = null;
    settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }, { slug: "keep", name: "Keep" }, { slug: "west", name: "West" }]));
    settings.set("plexWestAdminToken", "west-token");
    plexLibrary.push({ tmdbId: 9, mediaType: "MOVIE", serverInstance: "west" });
  };
  assert.equal((await POST(postReq(removeAll, admin.header), undefined)).status, 200);
  assert.equal(settings.get("plexWestAdminToken"), undefined, "no orphaned token");
  assert.deepEqual(libSlugs(plexLibrary), ["", "keep"], "west's library rows go with it");
  assert.deepEqual(JSON.parse(settings.get("plexInstances") ?? "[]").map((e: { slug: string }) => e.slug), ["keep"]);
});

test("\"keep the saved token\" for a server another save just removed is a 409, not a tokenless re-add", async () => {
  const admin = await mintSession("ADMIN");
  seedPlexRemote();
  onLock = () => {
    onLock = null;
    settings.set("plexInstances", JSON.stringify([{ slug: "keep", name: "Keep" }]));
    settings.delete("plexRemoteAdminToken");
  };
  const res = await POST(
    postReq({ service: "plex", instances: [{ slug: "remote", name: "Remote", adminToken: MASK }, { slug: "keep", name: "Keep" }] }, admin.header),
    undefined,
  );
  assert.equal(res.status, 409);
  assert.equal(opsFor("setting", "upsert").length, 0, "nothing written");
  assert.deepEqual(JSON.parse(settings.get("plexInstances") ?? "[]").map((e: { slug: string }) => e.slug), ["keep"]);
});

// ════════════════════════════════════════════════════════════════════════════
// baseVersion: a list edited from a stale load is refused, never applied
// ════════════════════════════════════════════════════════════════════════════

type Versions = { versions: Record<"plex" | "jellyfin", string> };

test("GET hands out a version per service that tracks the NAMED servers only", async () => {
  const admin = await mintSession("ADMIN");
  seedPlexRemote();
  const v1 = ((await (await GET(getReq(admin.header), undefined)).json()) as Versions).versions;
  assert.equal(typeof v1.plex, "string");
  assert.equal(typeof v1.jellyfin, "string");

  // The default server has its own form; an edit there must not refuse the
  // named-server manager's next save.
  settings.set("plexServerUrl", "http://10.0.0.2:32400");
  assert.equal(((await (await GET(getReq(admin.header), undefined)).json()) as Versions).versions.plex, v1.plex);

  settings.set("plexRemoteLibraries", "1,2,3");
  const v2 = ((await (await GET(getReq(admin.header), undefined)).json()) as Versions).versions;
  assert.notEqual(v2.plex, v1.plex, "a named server's field is part of the version");
  assert.equal(v2.jellyfin, v1.jellyfin);
});

test("a stale baseVersion is 409 with ZERO writes and nothing removed; the current one saves and returns the next version", async () => {
  const admin = await mintSession("ADMIN");
  seedPlexRemote();
  const stale = ((await (await GET(getReq(admin.header), undefined)).json()) as Versions).versions.plex;
  settings.set("plexRemoteServerUrl", "http://10.0.0.9:32400"); // edited in another tab

  ops.length = 0;
  const res = await POST(postReq({ ...removeAll, baseVersion: stale }, admin.header), undefined);
  assert.equal(res.status, 409);
  assert.match(((await res.json()) as { error: string }).error, /changed elsewhere/);
  assert.equal(opsFor("setting", "upsert").length, 0, "nothing written");
  assert.equal(opsFor("setting", "deleteMany").length, 0);
  assert.equal(opsFor("plexLibraryItem", "deleteMany").length, 0, "nothing removed");
  assert.deepEqual(libSlugs(plexLibrary), ["", "keep", "remote", "remote"]);
  await flush();
  assert.deepEqual(auditRows, [], "a refused save is not audited as a change");

  const current = ((await (await GET(getReq(admin.header), undefined)).json()) as Versions).versions.plex;
  const ok = await POST(postReq({ ...removeAll, baseVersion: current }, admin.header), undefined);
  assert.equal(ok.status, 200);
  const saved = (await ok.json()) as { version: string };
  assert.deepEqual(libSlugs(plexLibrary), ["", "keep"], "the current version proceeds with the removal");
  assert.equal(saved.version, ((await (await GET(getReq(admin.header), undefined)).json()) as Versions).versions.plex, "the POST's version is what GET now reports");
});

test("baseVersion must be a string when sent", async () => {
  const admin = await mintSession("ADMIN");
  seedPlexRemote();
  for (const baseVersion of [1, null, {}]) {
    const res = await POST(postReq({ ...removeAll, baseVersion }, admin.header), undefined);
    assert.equal(res.status, 400);
  }
  assert.equal(txOptions.length, 0);
});

// ════════════════════════════════════════════════════════════════════════════
// What a save changes outside the transaction, and what a removal leaves behind
// for the next server under the same slug
// ════════════════════════════════════════════════════════════════════════════

const { processSingleton } = await import("../src/lib/process-singleton.ts");
const { watchSyncRemovedPairKey } = await import("../src/lib/watch-sync-data.ts");
const { jellyfinRetiredServersKey } = await import("../src/lib/jellyfin-identity.ts");
const { stampMediaServerIdentities } = await import("../src/lib/media-server-identity.ts");

// plex-membership.ts's per-slug cache state (a processSingleton, guardrail 27a).
// expirePlexMembershipCache bumps `generation`, which is what these pin.
type MembershipState = { generation: number; cache: { fetchedAt: number } | null };
const membershipStates = processSingleton("plex-membership:slugStates", () => new Map<string, MembershipState>());
function seedMembership(...slugs: string[]): void {
  membershipStates.clear();
  for (const slug of slugs) {
    membershipStates.set(slug, {
      cache: { fetchedAt: Date.now() }, lastAttemptAt: Date.now(), inflight: null, lastOutcome: null,
      generation: 0, emptyStreak: 0, cacheReadStartedAt: Date.now(), failingSince: 0,
    } as unknown as MembershipState);
  }
}
const generationOf = (slug: string) => membershipStates.get(slug)?.generation;

test("Plex membership: a named server whose address or admin token changed has its shared-user cache expired after the commit; an unchanged one is left alone", async () => {
  const admin = await mintSession("ADMIN");
  seedPlexRemote();
  seedMembership("remote", "keep");
  const save = (remote: Record<string, unknown>) =>
    POST(postReq({ service: "plex", instances: [
      { slug: "remote", name: "Remote", serverUrl: "http://10.0.0.5:32400", adminToken: MASK, ...remote },
      { slug: "keep", name: "Keep", serverUrl: "http://10.0.0.6:32400", adminToken: MASK },
    ] }, admin.header), undefined);

  assert.equal((await save({})).status, 200);
  assert.equal(generationOf("remote"), 0, "an unchanged save expires nothing");
  assert.equal(generationOf("keep"), 0);

  assert.equal((await save({ serverUrl: "http://10.0.0.50:32400", adminToken: "new-token" })).status, 200);
  assert.equal(generationOf("remote"), 1, "a new server: its old members must not keep signing in");
  assert.equal(generationOf("keep"), 0, "the untouched server keeps its cache");

  assert.equal((await save({ serverUrl: "http://10.0.0.50:32400", adminToken: "another-token" })).status, 200);
  assert.equal(generationOf("remote"), 2, "a new admin token alone expires it too");
});

test("Plex membership: removing a named server expires its shared-user cache", async () => {
  const admin = await mintSession("ADMIN");
  seedPlexRemote();
  seedMembership("remote", "keep");
  assert.equal((await POST(postReq(removeAll, admin.header), undefined)).status, 200);
  assert.equal(generationOf("remote"), 1);
  assert.equal(generationOf("keep"), 0);
});

test("WATCH SYNC (19e): removing an instance records each deleted pair's removal for its two identities, in the save's transaction", async () => {
  const admin = await mintSession("ADMIN");
  seedPlexRemote();
  watchSyncPairs = [
    { id: "wp-remote", plexUserId: "su-remote", jellyfinUserId: "su-jf-default", plexUser: { source: "plex", serverInstance: "remote" }, jellyfinUser: { source: "jellyfin", serverInstance: "" } },
    { id: "wp-default", plexUserId: "su-default", jellyfinUserId: "su-jf-default", plexUser: { source: "plex", serverInstance: "" }, jellyfinUser: { source: "jellyfin", serverInstance: "" } },
  ];
  const before = Date.now();
  assert.equal((await POST(postReq(removeAll, admin.header), undefined)).status, 200);
  const key = watchSyncRemovedPairKey("su-remote", "su-jf-default");
  const at = Date.parse(settings.get(key) ?? "");
  assert.ok(at >= before && at <= Date.now(), "the removed pair's identities remember when");
  assert.equal(settings.has(watchSyncRemovedPairKey("su-default", "su-jf-default")), false, "a surviving pair records nothing");
  const marker = ops.find((o) => o.model === "setting" && o.op === "upsert" && (o.where as { key?: string })?.key === key);
  const pairDelete = opsFor("watchSyncPair", "deleteMany")[0];
  assert.ok(marker && marker.txId !== null && marker.txId === pairDelete.txId, "the marker commits with the delete");
});

test("GUARDRAIL 34e: removing a Jellyfin server records its stamped server Id under the slug, and the record survives the cleanup", async () => {
  const admin = await mintSession("ADMIN");
  settings.set("jellyfinInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  settings.set("jellyfinRemoteUrl", "http://10.0.0.9:8096");
  settings.set("jellyfinRemoteApiKey", "jf-key");
  settings.set("jellyfinRemoteServerId", "server-a");
  assert.equal((await POST(postReq({ service: "jellyfin", instances: [] }, admin.header), undefined)).status, 200);
  assert.equal(settings.has("jellyfinRemoteServerId"), false, "the stamp itself goes with the instance");
  const record = JSON.parse(settings.get(jellyfinRetiredServersKey("remote")) ?? "[]") as Array<{ serverId: string | null }>;
  assert.deepEqual(record.map((r) => r.serverId), ["server-a"]);
});

const JF_ID_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const JF_ID_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

// Each host's /System/Info/Public answer (null = no usable answer); anything
// else (the connection test) is unusable.
function jellyfinIds(ids: Record<string, string | null>): void {
  respond = (url) => {
    if (url.pathname === "/System/Info/Public" && ids[url.hostname]) return okJson({ Id: ids[url.hostname] });
    return okJson({}, 503);
  };
}

function seedJellyfinRemote(stamp: string | null): void {
  settings.set("jellyfinInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  settings.set("jellyfinRemoteUrl", "http://10.0.0.9:8096");
  settings.set("jellyfinRemoteApiKey", "jf-key");
  if (stamp) settings.set("jellyfinRemoteServerId", stamp);
}

const retiredOf = (slug: string) =>
  (JSON.parse(settings.get(jellyfinRetiredServersKey(slug)) ?? "[]") as Array<{ serverId: string | null }>).map((r) => r.serverId);

test("GUARDRAIL 34e: a Jellyfin slug re-addressed to ANOTHER server retires its Id and stamps the new one in the save's transaction; the same server or the same address does neither", async () => {
  const admin = await mintSession("ADMIN");
  seedJellyfinRemote(JF_ID_A);
  const save = (url: string, apiKey = MASK) =>
    POST(postReq({ service: "jellyfin", instances: [{ slug: "remote", name: "Remote", url, apiKey }] }, admin.header), undefined);

  jellyfinIds({});
  assert.equal((await save("http://10.0.0.9:8096/")).status, 200);
  assert.equal(settings.has(jellyfinRetiredServersKey("remote")), false);
  assert.equal(settings.get("jellyfinRemoteServerId"), JF_ID_A);
  assert.ok(!fetchUrls.some((u) => u.endsWith("/System/Info/Public")), "an unchanged address reads nothing");

  // Another address, the same server (an IP alias): nothing retired.
  jellyfinIds({ "10.0.0.19": JF_ID_A });
  assert.equal((await save("http://10.0.0.19:8096", "new-key")).status, 200);
  assert.equal(settings.has(jellyfinRetiredServersKey("remote")), false, "the Ids match: no retirement");
  assert.equal(settings.get("jellyfinRemoteServerId"), JF_ID_A);

  // Another server.
  jellyfinIds({ "10.0.0.77": JF_ID_B });
  assert.equal((await save("http://10.0.0.77:8096", "newer-key")).status, 200);
  assert.deepEqual(retiredOf("remote"), [JF_ID_A]);
  assert.equal(settings.get("jellyfinRemoteServerId"), JF_ID_B);
  const lock = ops.findLastIndex((o) => o.op === "lockRow" && (o.where as { key?: string }).key === "jellyfinRemoteUrl");
  const stampWrite = ops.findLastIndex((o) => o.op === "upsert" && (o.where as { key?: string }).key === "jellyfinRemoteServerId");
  assert.ok(lock >= 0 && lock < stampWrite && ops[lock].txId !== null && ops[lock].txId === ops[stampWrite].txId, "address row locked, then the stamp written, in one transaction");
});

test("GUARDRAIL 34e: a re-addressed Jellyfin slug whose new server can't be read retires its Id and drops the stamp; one whose old Id is unknown retires nothing", async () => {
  const admin = await mintSession("ADMIN");
  seedJellyfinRemote(JF_ID_A);
  const save = (url: string, apiKey: string) =>
    POST(postReq({ service: "jellyfin", instances: [{ slug: "remote", name: "Remote", url, apiKey }] }, admin.header), undefined);

  jellyfinIds({});
  assert.equal((await save("http://10.0.0.77:8096", "new-key")).status, 200);
  assert.deepEqual(retiredOf("remote"), [JF_ID_A], "the old server is retired: the new address may be another server");
  assert.equal(settings.has("jellyfinRemoteServerId"), false, "no stamp vouches for the unread address (sign-in fails closed)");
  assert.equal(fetchUrls.filter((u) => u === "http://10.0.0.77:8096/System/Info/Public").length, 2, "read before the save and again after it");
  const lock = ops.findLastIndex((o) => o.op === "lockRow" && (o.where as { key?: string }).key === "jellyfinRemoteUrl");
  const drop = ops.findLastIndex((o) => o.op === "deleteMany" && (o.where as { key?: unknown }).key === "jellyfinRemoteServerId");
  assert.ok(lock >= 0 && lock < drop && ops[lock].txId !== null && ops[lock].txId === ops[drop].txId, "dropped under the address lock, in the save's transaction");

  // The address answers later with the SAME Id: it is stamped again and
  // nothing more is retired (the retirement then names the current server).
  jellyfinIds({ "10.0.0.77": JF_ID_A });
  await stampMediaServerIdentities({ plexInstances: [], jellyfinInstances: [{ slug: "remote" }] });
  assert.equal(settings.get("jellyfinRemoteServerId"), JF_ID_A);
  assert.deepEqual(retiredOf("remote"), [JF_ID_A]);

  settings.clear();
  fetchUrls.length = 0;
  seedJellyfinRemote(null);
  jellyfinIds({});
  assert.equal((await save("http://10.0.0.77:8096", "new-key")).status, 200);
  assert.ok(fetchUrls.includes("http://10.0.0.9:8096/System/Info/Public"), "an unstamped old server is read live");
  assert.equal(settings.has(jellyfinRetiredServersKey("remote")), false, "no Id-less retirement is ever written");
  assert.equal(settings.has("jellyfinRemoteServerId"), false);

  settings.clear();
  fetchUrls.length = 0;
  seedJellyfinRemote(null);
  jellyfinIds({ "10.0.0.77": JF_ID_B });
  assert.equal((await save("http://10.0.0.77:8096", "new-key")).status, 200);
  assert.equal(settings.has(jellyfinRetiredServersKey("remote")), false, "unknown old Id: nothing retired");
  assert.equal(settings.get("jellyfinRemoteServerId"), JF_ID_B);
});

test("GUARDRAIL 34e: removing a Jellyfin server locks its address row BEFORE it reads the stamp or writes the retired list (the stamper's order)", async () => {
  const admin = await mintSession("ADMIN");
  seedJellyfinRemote(JF_ID_A);
  assert.equal((await POST(postReq({ service: "jellyfin", instances: [] }, admin.header), undefined)).status, 200);
  const keyOf = (o: (typeof ops)[number]) => (o.where as { key?: string } | undefined)?.key;
  const retiredWrite = ops.findIndex((o) => o.op === "upsert" && keyOf(o) === jellyfinRetiredServersKey("remote"));
  const before = ops.slice(0, retiredWrite);
  const lock = before.findIndex((o) => o.op === "lockRow" && keyOf(o) === "jellyfinRemoteUrl");
  // The removal's own read of the stamp (the probe before the transaction reads it too).
  const stampRead = before.findLastIndex((o) => o.op === "findUnique" && keyOf(o) === "jellyfinRemoteServerId");
  assert.ok(lock >= 0, "the address row is locked");
  assert.ok(lock < stampRead && stampRead < retiredWrite, `lock ${lock}, stamp read ${stampRead}, retired write ${retiredWrite}`);
  assert.ok(ops[lock].txId !== null && ops[lock].txId === ops[retiredWrite].txId, "in the save's transaction");
  assert.deepEqual(retiredOf("remote"), [JF_ID_A]);
});

test("GUARDRAIL 34e: removing a Jellyfin server whose Id was never stamped retires the Id read live at its address, or nothing when that read fails", async () => {
  const admin = await mintSession("ADMIN");
  seedJellyfinRemote(null);
  jellyfinIds({ "10.0.0.9": JF_ID_A });
  assert.equal((await POST(postReq({ service: "jellyfin", instances: [] }, admin.header), undefined)).status, 200);
  assert.deepEqual(retiredOf("remote"), [JF_ID_A]);

  settings.clear();
  seedJellyfinRemote(null);
  jellyfinIds({});
  assert.equal((await POST(postReq({ service: "jellyfin", instances: [] }, admin.header), undefined)).status, 200);
  assert.equal(settings.has(jellyfinRetiredServersKey("remote")), false);
});


// ════════════════════════════════════════════════════════════════════════════
// The owner email follows the token; the main server's token is Connect Plex's
// ════════════════════════════════════════════════════════════════════════════

test("the main Plex server's owner token or email is refused here with no write — Connect Plex owns them", async () => {
  const admin = await mintSession("ADMIN");
  for (const fields of [{ adminToken: "tok" }, { adminToken: MASK }, { adminEmail: "me@example.com" }]) {
    const res = await POST(postReq({ service: "plex", instances: [{ slug: "", name: "Main", ...fields }] }, admin.header), undefined);
    assert.equal(res.status, 400, JSON.stringify(fields));
    assert.match(((await res.json()) as { error: string }).error, /Connect Plex/);
  }
  assert.equal(opsFor("setting", "upsert").length, 0);
  // The same fields on a NAMED server, and the main server's other fields, still save.
  respond = () => okJson({}, 401);
  assert.equal((await POST(postReq({ service: "plex", instances: [{ slug: "", name: "Main", libraries: "1" }, { slug: "remote", name: "Remote", adminToken: "tok" }] }, admin.header), undefined)).status, 200);
});

test("a named Plex server's owner email is the written token's plex.tv owner: a typed one is ignored, a failed lookup keeps the stored one only for the same token, a kept token keeps it", async () => {
  const admin = await mintSession("ADMIN");
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  settings.set("plexRemoteAdminToken", "old-token");
  settings.set("plexRemoteAdminEmail", "previous-owner@example.com");
  const save = (adminToken: string | undefined, adminEmail = "typed@example.com") =>
    POST(postReq({ service: "plex", instances: [{ slug: "remote", name: "Remote", adminToken, adminEmail }] }, admin.header), undefined);

  // A kept token (mask or omitted) keeps the stored email; the typed one is ignored.
  assert.equal((await save(MASK)).status, 200);
  assert.equal(settings.get("plexRemoteAdminEmail"), "previous-owner@example.com");
  assert.equal((await save(undefined)).status, 200);
  assert.equal(settings.get("plexRemoteAdminEmail"), "previous-owner@example.com");

  // A new token: its plex.tv owner.
  respond = (url) => url.hostname === "plex.tv" && url.pathname === "/api/v2/user"
    ? okJson({ id: 42, email: "new-owner@example.com", username: "new" })
    : okJson({}, 401);
  assert.equal((await save("new-token")).status, 200);
  assert.equal(settings.get("plexRemoteAdminEmail"), "new-owner@example.com", "derived from the token, not typed");

  // The SAME token re-sent while plex.tv does not answer: a failure is not
  // "no owner", so the stored email stays rather than being deleted.
  respond = () => okJson({}, 401);
  assert.equal((await save("new-token")).status, 200);
  assert.equal(settings.get("plexRemoteAdminEmail"), "new-owner@example.com", "a failed lookup for the same token keeps the stored owner");
  respond = () => { throw new Error("plex.tv unreachable"); };
  assert.equal((await save("new-token")).status, 200);
  assert.equal(settings.get("plexRemoteAdminEmail"), "new-owner@example.com", "an unreachable plex.tv keeps it too");
  assert.ok(warns.some((w) => w.includes("owner lookup failed")), "the failed lookup is logged");

  // A DIFFERENT token whose owner plex.tv did not name: the stored email was
  // the old token's owner (maybe another person) and is dropped, so they no
  // longer sign in as this server's owner.
  respond = () => okJson({}, 401);
  assert.equal((await save("unknown-token")).status, 200);
  assert.equal(settings.get("plexRemoteAdminToken"), "unknown-token");
  assert.equal(settings.has("plexRemoteAdminEmail"), false, "a new token with an unknown owner drops the old owner's email");
  settings.set("plexRemoteAdminEmail", "new-owner@example.com");
  respond = () => { throw new Error("plex.tv unreachable"); };
  assert.equal((await save("another-token")).status, 200);
  assert.equal(settings.has("plexRemoteAdminEmail"), false, "an unreachable plex.tv with a new token drops it too");

  // A cleared token: no owner either.
  settings.set("plexRemoteAdminEmail", "stale@example.com");
  assert.equal((await save("")).status, 200);
  assert.equal(settings.has("plexRemoteAdminEmail"), false);
});

// ════════════════════════════════════════════════════════════════════════════
// Local login off: the last sign-in server can't be taken away here
// ════════════════════════════════════════════════════════════════════════════

test("with local login off, a save that leaves no Plex or Jellyfin server to sign in with is refused and rolled back; another way in lets it through", async () => {
  const admin = await mintSession("ADMIN");
  seedPlexRemote();
  settings.set("plexKeepAdminToken", "");
  settings.set("disableLocalLogin", "true");

  // The refusal is THROWN inside the save's transaction (rolling it back on a
  // real database — this fake applies writes as they come), after every write.
  let threwInTx = false;
  const realTx = fakePrisma.$transaction;
  fakePrisma.$transaction = async (arg: unknown, opts?: { timeout?: number }) => {
    try {
      return await realTx(arg, opts);
    } catch (err) {
      threwInTx = true;
      throw err;
    }
  };
  try {
    const refused = await POST(postReq(removeAll, admin.header), undefined);
    assert.equal(refused.status, 400);
    assert.match(((await refused.json()) as { error: string }).error, /before disabling local login/);
  } finally {
    fakePrisma.$transaction = realTx;
  }
  assert.ok(threwInTx, "refused by a throw out of the transaction, so its writes roll back");
  await flush();
  assert.equal(auditRows.length, 0, "nothing is audited as saved");
  seedPlexRemote();
  settings.set("plexKeepAdminToken", "");
  // A clear of the last server's token is the same lock-out.
  const cleared = await POST(postReq({ service: "plex", instances: [{ slug: "remote", name: "Remote", adminToken: "" }, { slug: "keep", name: "Keep" }] }, admin.header), undefined);
  assert.equal(cleared.status, 400);

  // A configured Jellyfin server still signs people in.
  settings.set("jellyfinUrl", "http://10.0.0.6:8096");
  settings.set("jellyfinApiKey", "jf-key");
  assert.equal((await POST(postReq(removeAll, admin.header), undefined)).status, 200);
});

// ════════════════════════════════════════════════════════════════════════════
// A removal holds the watch-sync run's lock around its pair deletion (19e)
// ════════════════════════════════════════════════════════════════════════════

test("a removal holds the watch-sync lock around its pair deletion; a busy run is a 409 that removes nothing; a save without a removal takes no lock", async () => {
  const { WATCH_SYNC_LOCK_ID } = await import("../src/lib/advisory-lock.ts");
  const admin = await mintSession("ADMIN");
  seedPlexRemote();
  watchSyncPairs = [{ id: "pair-1", plexUser: { source: "plex", serverInstance: "remote" }, jellyfinUser: { source: "jellyfin", serverInstance: "" } }];

  watchSyncLockFree = false;
  const busy = await POST(postReq(removeAll, admin.header), undefined);
  assert.equal(busy.status, 409);
  assert.equal(busy.headers.get("Retry-After"), "30");
  assert.equal(watchSyncPairs.length, 1, "the pair is not deleted under a running sync");
  assert.equal(opsFor("setting", "upsert").length, 0, "nothing written");

  watchSyncLockFree = true;
  lockEvents.length = 0;
  assert.equal((await POST(postReq(removeAll, admin.header), undefined)).status, 200);
  assert.equal(watchSyncPairs.length, 0);
  assert.deepEqual(lockEvents, [`try:${WATCH_SYNC_LOCK_ID}`, "unlock"], "taken before the save, released after it");

  lockEvents.length = 0;
  assert.equal((await POST(postReq(removeAll, admin.header), undefined)).status, 200);
  assert.deepEqual(lockEvents, [], "nothing to remove: no lock");
});

// ════════════════════════════════════════════════════════════════════════════
// Never-watched coverage is not inherited by a server re-registered under a slug
// ════════════════════════════════════════════════════════════════════════════

test("a removal stamps the slug's coverage reset, and the stamp survives the cleanup", async () => {
  const admin = await mintSession("ADMIN");
  seedPlexRemote();
  const before = Date.now();
  assert.equal((await POST(postReq(removeAll, admin.header), undefined)).status, 200);
  const stamp = settings.get("playHistoryTrackedSince:plex:remote");
  assert.ok(stamp && Date.parse(stamp) >= before, "stamped at the removal");
  assert.equal(settings.has("playHistoryTrackedSince:plex:keep"), false, "a kept server is not reset");
});

test("a Jellyfin slug re-addressed to another (or an unread) server resets its coverage; the same server does not", async () => {
  const admin = await mintSession("ADMIN");
  seedJellyfinRemote(JF_ID_A);
  const save = (url: string, apiKey: string) =>
    POST(postReq({ service: "jellyfin", instances: [{ slug: "remote", name: "Remote", url, apiKey }] }, admin.header), undefined);
  const KEY = "playHistoryTrackedSince:jellyfin:remote";

  jellyfinIds({ "10.0.0.19": JF_ID_A });
  assert.equal((await save("http://10.0.0.19:8096", "new-key")).status, 200);
  assert.equal(settings.has(KEY), false, "the same server Id: its plays are still its own");

  jellyfinIds({ "10.0.0.77": JF_ID_B });
  assert.equal((await save("http://10.0.0.77:8096", "newer-key")).status, 200);
  assert.ok(settings.has(KEY), "another server");

  settings.delete(KEY);
  jellyfinIds({});
  assert.equal((await save("http://10.0.0.88:8096", "newest-key")).status, 200);
  assert.ok(settings.has(KEY), "an unread server may be another one");
});

test("a removal the transaction finds but the save did not plan (a server added meanwhile) is refused as stale, never run without the watch-sync lock", async () => {
  const admin = await mintSession("ADMIN");
  settings.set("plexInstances", JSON.stringify([{ slug: "keep", name: "Keep" }]));
  onLock = () => {
    onLock = null;
    settings.set("plexInstances", JSON.stringify([{ slug: "keep", name: "Keep" }, { slug: "west", name: "West" }]));
    settings.set("plexWestAdminToken", "west-token");
  };
  const res = await POST(postReq(removeAll, admin.header), undefined);
  assert.equal(res.status, 409);
  assert.deepEqual(lockEvents, [], "no lock was planned");
  assert.equal(settings.get("plexWestAdminToken"), "west-token", "nothing of west removed");
});

test("a Plex server added under a slug, or re-added after its removal, resets that slug's coverage; an existing one saved unchanged does not", async () => {
  const admin = await mintSession("ADMIN");
  settings.set("plexInstances", JSON.stringify([{ slug: "keep", name: "Keep" }]));
  settings.set("plexKeepServerUrl", "http://10.0.0.6:32400");
  respond = () => okJson({ MediaContainer: { machineIdentifier: "m" } });
  const before = Date.now();
  const res = await POST(postReq({ service: "plex", instances: [{ slug: "keep", name: "Keep" }, { slug: "west", name: "West", serverUrl: "http://10.0.0.7:32400", adminToken: "west-token" }] }, admin.header), undefined);
  assert.equal(res.status, 200);
  const stamp = settings.get("playHistoryTrackedSince:plex:west");
  assert.ok(stamp && Date.parse(stamp) >= before, "a new server starts its own coverage");
  assert.equal(settings.has("playHistoryTrackedSince:plex:keep"), false, "an unchanged server is not reset");
  assert.ok(ops.some((o) => o.op === "upsert" && (o.where as { key?: string }).key === "playHistoryTrackedSince:plex:west" && o.txId !== null), "in the save's transaction");

  // Removed (stamped), then re-added later: the re-add stamps again.
  assert.equal((await POST(postReq({ service: "plex", instances: [{ slug: "keep", name: "Keep" }] }, admin.header), undefined)).status, 200);
  settings.set("playHistoryTrackedSince:plex:west", "2020-01-01T00:00:00.000Z");
  assert.equal((await POST(postReq({ service: "plex", instances: [{ slug: "keep", name: "Keep" }, { slug: "west", name: "West", adminToken: "west-token" }] }, admin.header), undefined)).status, 200);
  assert.notEqual(settings.get("playHistoryTrackedSince:plex:west"), "2020-01-01T00:00:00.000Z", "re-adding the slug resets it");
});

test("a named Plex server re-addressed to ANOTHER machine (or one whose identity can't be read) resets its coverage; the same machine does not", async () => {
  const admin = await mintSession("ADMIN");
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  settings.set("plexRemoteServerUrl", "http://10.0.0.5:32400");
  settings.set("plexRemoteAdminToken", "remote-token");
  settings.set("plexRemoteMachineId", "machine-a");
  const KEY = "playHistoryTrackedSince:plex:remote";
  const ids: Record<string, string> = {};
  respond = (url) => url.pathname === "/identity" && ids[url.hostname] ? okJson({ MediaContainer: { machineIdentifier: ids[url.hostname] } }) : okJson({}, 503);
  const save = (serverUrl: string) =>
    POST(postReq({ service: "plex", instances: [{ slug: "remote", name: "Remote", serverUrl, adminToken: "typed-token" }] }, admin.header), undefined);

  ids["10.0.0.15"] = "machine-a";
  assert.equal((await save("http://10.0.0.15:32400")).status, 200);
  assert.equal(settings.has(KEY), false, "the same machine at another address keeps its plays");

  settings.set("upstreamWatch:status:plex:remote", JSON.stringify({ health: "ok" }));
  upstreamEvidence = [
    { source: "plex", serverInstance: "remote", itemKey: "ev-remote" },
    { source: "plex", serverInstance: "keep", itemKey: "ev-keep" },
  ];
  ids["10.0.0.25"] = "machine-b";
  assert.equal((await save("http://10.0.0.25:32400")).status, 200);
  assert.ok(settings.has(KEY), "another machine");
  // The old machine's upstream watch records go with its coverage (guardrail
  // 14d): a status left "ok" would lift the upstreamUnchecked hold for
  // evidence the new machine never produced.
  assert.equal(settings.has("upstreamWatch:status:plex:remote"), false, "the old machine's upstream status is dropped");
  assert.deepEqual(upstreamEvidence.map((r) => r.itemKey), ["ev-keep"], "its evidence too, and only its own");
  assert.ok(opsFor("upstreamWatchEvidence", "deleteMany").every((o) => o.txId !== null), "in the save's transaction");

  settings.delete(KEY);
  assert.equal((await save("http://10.0.0.35:32400")).status, 200);
  assert.ok(settings.has(KEY), "an unreadable machine may be another one");

  // The stamped id is absent: the old address is read live.
  settings.delete(KEY);
  settings.delete("plexRemoteMachineId");
  ids["10.0.0.35"] = "machine-c";
  ids["10.0.0.45"] = "machine-c";
  assert.equal((await save("http://10.0.0.45:32400")).status, 200);
  assert.equal(settings.has(KEY), false, "the old address read live names the same machine");
});

test("a named Plex slug moved A→B→A before the next sync resets coverage on BOTH moves: the old address is read live, never judged by the stale stamp", async () => {
  const admin = await mintSession("ADMIN");
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  settings.set("plexRemoteServerUrl", "http://10.0.0.5:32400");
  settings.set("plexRemoteAdminToken", "remote-token");
  // Stamped by the last sync, at A. Nothing syncs between the two moves.
  settings.set("plexRemoteMachineId", "machine-x");
  const KEY = "playHistoryTrackedSince:plex:remote";
  const ids: Record<string, string> = { "10.0.0.5": "machine-x", "10.0.0.6": "machine-y" };
  respond = (url) => url.pathname === "/identity" && ids[url.hostname] ? okJson({ MediaContainer: { machineIdentifier: ids[url.hostname] } }) : okJson({}, 503);
  const save = (serverUrl: string) =>
    POST(postReq({ service: "plex", instances: [{ slug: "remote", name: "Remote", serverUrl, adminToken: "remote-token" }] }, admin.header), undefined);

  assert.equal((await save("http://10.0.0.6:32400")).status, 200);
  assert.ok(settings.has(KEY), "A→B: another machine");
  settings.delete(KEY);
  assert.equal((await save("http://10.0.0.5:32400")).status, 200);
  assert.ok(settings.has(KEY), "B→A: the slug left machine-y, so machine-x's plays since the first move were never recorded");
  assert.equal(settings.get("plexRemoteMachineId"), "machine-x", "the save never writes the stamp (35b)");

  // The old address can't be read: the stamp is the fallback.
  settings.delete(KEY);
  delete ids["10.0.0.5"];
  ids["10.0.0.7"] = "machine-x";
  assert.equal((await save("http://10.0.0.7:32400")).status, 200);
  assert.equal(settings.has(KEY), false, "unreadable old address: the stamped id decides");
});

test("GUARDRAIL 6j: removing a Jellyfin server marks its ACTIVE identities offboarding-pending in the write that turns them inactive; already-inactive rows and Plex removals are not marked", async () => {
  const admin = await mintSession("ADMIN");
  settings.set("jellyfinInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  settings.set("jellyfinRemoteUrl", "http://10.0.0.9:8096");
  settings.set("jellyfinRemoteApiKey", "jf-key");
  jellyfinIds({});
  serverUsers = [
    { id: "jf-active", source: "jellyfin", serverInstance: "remote", active: true },
    { id: "jf-gone", source: "jellyfin", serverInstance: "remote", active: false },
    { id: "jf-default", source: "jellyfin", serverInstance: "", active: true },
  ];
  assert.equal((await POST(postReq({ service: "jellyfin", instances: [] }, admin.header), undefined)).status, 200);
  const byId = new Map(serverUsers.map((u) => [u.id, u as Record<string, unknown>]));
  assert.equal(byId.get("jf-active")?.active, false);
  assert.equal(byId.get("jf-active")?.offboardPending, true, "the departure reaches the hourly offboarding pass");
  assert.equal(byId.get("jf-gone")?.offboardPending, undefined, "a row already inactive was decided before");
  assert.equal(byId.get("jf-default")?.active, true, "another server's rows are untouched");
  assert.equal(byId.get("jf-default")?.offboardPending, undefined);
  const marking = opsFor("mediaServerUser", "updateMany").find((o) => (o.data as Record<string, unknown>).offboardPending === true);
  assert.deepEqual(marking?.data, { active: false, offboardPending: true }, "one write sets both");
});
