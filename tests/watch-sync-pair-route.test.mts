// PATCH /api/admin/watch-sync/[id] { rescan: true } forgets both read points. A
// run in flight writes its newer read point back as it advances, so a reset
// written beside one was silently lost. The reset is now written under the
// watch-sync advisory lock (the one the cron and "Run now" hold): a busy lock
// answers the run route's 409 and changes nothing. Edits without a rescan never
// touch the lock.
//
// Harness: the real handler with a signed session JWT inside a synthetic request
// scope, in-memory prisma stubs and a patched pg Client.prototype for the
// advisory lock. No DB, no network.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { AsyncLocalStorage } from "node:async_hooks";
import { Client } from "pg";

(globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage = AsyncLocalStorage;

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
process.env.NEXTAUTH_SECRET = "watch-sync-pair-route-secret-0123456789abcdef";
process.env.AUTH_URL = "http://localhost:3000";
process.env.TRUST_PROXY = "true";
process.env.DATABASE_URL = "postgres://u:p@127.0.0.1:5432/db"; // Client.prototype is stubbed; never dialed
(process.env as Record<string, string | undefined>).NODE_ENV = "test";

console.warn = () => {};
console.error = () => {};

// ── pg advisory-lock seam ────────────────────────────────────────────────────
let lockFree = true;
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
    return { rows: [{ acquired: lockFree }] };
  }
  if (text.includes("pg_advisory_unlock")) lockEvents.push("unlock");
  return { rows: [] };
};
pgProto.end = async () => {};

const cjsRequire = createRequire(import.meta.url);
type RunStore = { run<T>(store: unknown, fn: () => T): T };
const { workAsyncStorage } = cjsRequire("next/dist/server/app-render/work-async-storage.external.js") as { workAsyncStorage: RunStore };
const { workUnitAsyncStorage } = cjsRequire("next/dist/server/app-render/work-unit-async-storage.external.js") as { workUnitAsyncStorage: RunStore };
const { RequestCookies } = cjsRequire("next/dist/server/web/spec-extension/cookies.js") as { RequestCookies: new (h: Headers) => unknown };
const { RequestCookiesAdapter } = cjsRequire("next/dist/server/web/spec-extension/adapters/request-cookies.js") as { RequestCookiesAdapter: { seal(c: unknown): unknown } };
const { HeadersAdapter } = cjsRequire("next/dist/server/web/spec-extension/adapters/headers.js") as { HeadersAdapter: { seal(h: Headers): unknown } };

const { NextRequest } = await import("next/server");
const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel, shadowPrismaClientMethod } = await import("./_helpers.mts");
const { signSessionJwt } = await import("../src/lib/session-jwt.ts");
const { getSessionCookieName } = await import("../src/lib/session-cookie.ts");
const { Permission } = await import("../src/lib/permissions.ts");
const { invalidateFeatureFlagCache } = await import("../src/lib/features.ts");
const { WATCH_SYNC_LOCK_ID } = await import("../src/lib/advisory-lock.ts");

// ── auth fixture ─────────────────────────────────────────────────────────────
const usersById = new Map<string, Record<string, unknown>>();
const sessionRows = new Set<string>();
shadowPrismaModel(prisma, "authSession", {
  findUnique: async (args: { where: { sessionId: string } }) =>
    sessionRows.has(args.where.sessionId) ? { id: `row-${args.where.sessionId}`, sessionId: args.where.sessionId } : null,
  update: async () => ({}),
});
shadowPrismaModel(prisma, "user", {
  findUnique: async (args: { where: { id: string } }) => {
    const u = usersById.get(args.where.id);
    return u ? { ...u } : null;
  },
  update: async () => ({}),
});
let sessionSeq = 0;
async function mintSession(): Promise<string> {
  sessionSeq++;
  const userId = `wsp-user-${sessionSeq}`;
  const sessionId = `wsp-sess-${sessionSeq}`;
  usersById.set(userId, {
    role: "ADMIN", permissions: Permission.ADMIN, mediaServer: null, sessionsRevokedAt: null,
    passwordChangedAt: null, deactivatedAt: null, email: `wsp${sessionSeq}@example.com`, notificationEmail: null,
  });
  sessionRows.add(sessionId);
  const iat = Math.floor(Date.now() / 1000);
  return signSessionJwt(
    { id: userId, role: "ADMIN", permissions: Permission.ADMIN.toString(), provider: "credentials", sessionId, expiresAt: iat + 86_400 },
    { expiresInSeconds: 7_200, iat },
  );
}
const COOKIE = getSessionCookieName();

// ── data stubs ───────────────────────────────────────────────────────────────
const settings = new Map<string, string>();
shadowPrismaModel(prisma, "setting", {
  upsert: async (args: { where: { key: string }; create: { value: string }; update: { value: string } }) => {
    lockEvents.push("remember");
    settings.set(args.where.key, settings.has(args.where.key) ? args.update.value : args.create.value);
    return { key: args.where.key, value: settings.get(args.where.key) };
  },
  findMany: async (args?: { where?: { key?: { in?: string[] } } }) => {
    const keys = args?.where?.key?.in;
    return [...settings.entries()].filter(([k]) => !keys || keys.includes(k)).map(([key, value]) => ({ key, value }));
  },
  findUnique: async (args: { where: { key: string } }) => {
    const v = settings.get(args.where.key);
    return v === undefined ? null : { key: args.where.key, value: v };
  },
});
shadowPrismaModel(prisma, "auditLog", { create: async () => ({}) });
type PairWrite = { where: { id: string }; data: Record<string, unknown> };
const pairWrites: PairWrite[] = [];
// The stored pairs (id → its two identities); "pair-1" exists in every test.
const pairs = new Map<string, { plexUserId: string; jellyfinUserId: string }>();
const pairCreates: Array<Record<string, unknown>> = [];
shadowPrismaModel(prisma, "watchSyncPair", {
  findUnique: async (args: { where: { id: string } }) => pairs.get(args.where.id) ?? null,
  findMany: async (args: { where: { id: string } }) => {
    const pair = pairs.get(args.where.id);
    return pair ? [{ id: args.where.id, ...pair }] : [];
  },
  updateMany: async (args: PairWrite) => {
    lockEvents.push("write");
    pairWrites.push(args);
    return { count: pairs.has(args.where.id) ? 1 : 0 };
  },
  deleteMany: async (args: { where: { id: string } }) => {
    lockEvents.push("delete");
    return { count: pairs.delete(args.where.id) ? 1 : 0 };
  },
  create: async (args: { data: Record<string, unknown> }) => {
    pairCreates.push(args.data);
    return { id: "pair-new" };
  },
});
shadowPrismaModel(prisma, "mediaServerUser", {
  findUnique: async (args: { where: { id: string } }) =>
    ({ id: args.where.id, source: args.where.id.startsWith("plex") ? "plex" : "jellyfin", active: true }),
});
shadowPrismaClientMethod(prisma, "$transaction", async (arg: unknown) => {
  // The pair DELETE runs as one interactive transaction (deleteWatchSyncPairsInTx).
  if (typeof arg === "function") return (arg as (tx: unknown) => Promise<unknown>)(prisma);
  if (!Array.isArray(arg)) throw new Error("unexpected transaction argument");
  const out: unknown[] = [];
  for (const op of arg) out.push(await op);
  return out;
});

const route = await import("../src/app/api/admin/watch-sync/[id]/route.ts");
const listRoute = await import("../src/app/api/admin/watch-sync/route.ts");
const { WATCH_SYNC_HISTORY_OVERLAP_MS } = await import("../src/lib/watch-sync.ts");
const { watchSyncRemovedPairKey } = await import("../src/lib/watch-sync-data.ts");

function inScope<T>(fn: () => Promise<T>): Promise<T> {
  const workStore = { route: "/watch-sync-pair-route.test", forceStatic: false, dynamicShouldError: false, afterContext: { after: () => {} } };
  const h = new Headers();
  const requestStore = {
    type: "request", phase: "render",
    headers: HeadersAdapter.seal(h),
    cookies: RequestCookiesAdapter.seal(new RequestCookies(h)),
    usedDynamic: false,
  };
  return workAsyncStorage.run(workStore, () => workUnitAsyncStorage.run(requestStore, fn));
}
const patch = (token: string, id: string, body: unknown) =>
  inScope(() => (route.PATCH as unknown as (r: unknown, c: unknown) => Promise<Response>)(
    new NextRequest(`http://localhost:3000/api/admin/watch-sync/${id}`, {
      method: "PATCH",
      headers: { cookie: `${COOKIE}=${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  ));

const del = (token: string, id: string) =>
  inScope(() => (route.DELETE as unknown as (r: unknown, c: unknown) => Promise<Response>)(
    new NextRequest(`http://localhost:3000/api/admin/watch-sync/${id}`, { method: "DELETE", headers: { cookie: `${COOKIE}=${token}` } }),
    { params: Promise.resolve({ id }) },
  ));
const create = (token: string, body: unknown) =>
  inScope(() => (listRoute.POST as unknown as (r: unknown, c: unknown) => Promise<Response>)(
    new NextRequest("http://localhost:3000/api/admin/watch-sync", {
      method: "POST",
      headers: { cookie: `${COOKIE}=${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    undefined,
  ));

beforeEach(() => {
  pairs.clear();
  pairs.set("pair-1", { plexUserId: "plex-a", jellyfinUserId: "jf-a" });
  pairCreates.length = 0;
  settings.clear();
  settings.set("feature.admin.watchSync", "true");
  invalidateFeatureFlagCache();
  lockFree = true;
  lockEvents.length = 0;
  pairWrites.length = 0;
});

test("rescan resets both read points UNDER the watch-sync lock: try, write, unlock", { timeout: 5_000 }, async () => {
  const res = await patch(await mintSession(), "pair-1", { rescan: true, direction: "toPlex" });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.deepEqual(lockEvents, [`try:${WATCH_SYNC_LOCK_ID}`, "write", "unlock"]);
  assert.deepEqual(pairWrites, [{ where: { id: "pair-1" }, data: { direction: "toPlex", historyReadTo: null, jellyfinReadTo: null } }]);
});

test("rescan while a run holds the lock answers the run route's 409 and writes NOTHING — a run would write its read point back over the reset", { timeout: 5_000 }, async () => {
  lockFree = false;
  const res = await patch(await mintSession(), "pair-1", { rescan: true, enabled: false });
  assert.equal(res.status, 409);
  assert.equal(res.headers.get("Retry-After"), "30");
  const body = await res.json() as { ok: boolean; error: string; retryAfter: number };
  assert.equal(body.ok, false);
  assert.equal(body.retryAfter, 30);
  assert.ok(body.error.length > 0);
  assert.deepEqual(pairWrites, []);
});

test("rescan of a pair that is gone is still a 404, under the lock", { timeout: 5_000 }, async () => {
  const res = await patch(await mintSession(), "pair-gone", { rescan: true });
  assert.equal(res.status, 404);
  assert.deepEqual(lockEvents, [`try:${WATCH_SYNC_LOCK_ID}`, "write", "unlock"]);
});

test("an edit without rescan never touches the lock — it saves while a run is going", { timeout: 5_000 }, async () => {
  lockFree = false;
  const res = await patch(await mintSession(), "pair-1", { enabled: false, syncProgress: true });
  assert.equal(res.status, 200);
  assert.deepEqual(lockEvents, ["write"]);
  assert.deepEqual(pairWrites, [{ where: { id: "pair-1" }, data: { enabled: false, syncProgress: true } }]);
});

// Deleting a pair cascades its ledgers — the only record of which plays the
// sync wrote itself. A pair re-created for the same two identities must not
// read those marks back as the user's plays and echo them (guardrail 19e),
// and removing a pair still unmarks nothing.
test("DELETE removes the pair under the watch-sync lock and remembers WHEN for its two identities", { timeout: 5_000 }, async () => {
  const before = Date.now();
  const res = await del(await mintSession(), "pair-1");
  assert.equal(res.status, 200);
  assert.deepEqual(lockEvents, [`try:${WATCH_SYNC_LOCK_ID}`, "remember", "delete", "unlock"]);
  assert.equal(pairs.has("pair-1"), false);
  const at = Date.parse(settings.get(watchSyncRemovedPairKey("plex-a", "jf-a")) ?? "");
  assert.ok(at >= before && at <= Date.now(), "the removal time is recorded");
});

test("DELETE while a run holds the lock answers 409 and removes nothing — the run could still mark past the recorded time", { timeout: 5_000 }, async () => {
  lockFree = false;
  const res = await del(await mintSession(), "pair-1");
  assert.equal(res.status, 409);
  assert.equal(pairs.has("pair-1"), true);
  assert.equal(settings.has(watchSyncRemovedPairKey("plex-a", "jf-a")), false);
});

test("DELETE of a pair that is gone is a 404 and records nothing", { timeout: 5_000 }, async () => {
  assert.equal((await del(await mintSession(), "pair-gone")).status, 404);
  assert.equal([...settings.keys()].some((k) => k.startsWith("watchSync:removedPair:")), false);
});

test("a pair re-created for the same identities starts reading at the removal, never from the beginning", { timeout: 5_000 }, async () => {
  const token = await mintSession();
  assert.equal((await del(token, "pair-1")).status, 200);
  const removedAt = Date.parse(settings.get(watchSyncRemovedPairKey("plex-a", "jf-a"))!);
  const res = await create(token, { plexUserId: "plex-a", jellyfinUserId: "jf-a" });
  assert.equal(res.status, 201);
  const data = pairCreates[0] as { historyReadTo: Date | null; jellyfinReadTo: Date | null };
  // readBackTo subtracts the overlap: the first read goes back exactly to the removal.
  assert.equal(data.historyReadTo?.getTime(), removedAt + WATCH_SYNC_HISTORY_OVERLAP_MS);
  assert.equal(data.jellyfinReadTo?.getTime(), removedAt + WATCH_SYNC_HISTORY_OVERLAP_MS);
});

test("control: a pair of identities never paired before gets the full backfill (null read points)", { timeout: 5_000 }, async () => {
  const res = await create(await mintSession(), { plexUserId: "plex-b", jellyfinUserId: "jf-b" });
  assert.equal(res.status, 201);
  const data = pairCreates[0] as { historyReadTo: Date | null; jellyfinReadTo: Date | null };
  assert.equal(data.historyReadTo, null);
  assert.equal(data.jellyfinReadTo, null);
});

test("a rescan of a re-created pair goes back only to the removal, not to null", { timeout: 5_000 }, async () => {
  const removedAt = new Date("2026-06-01T00:00:00.000Z");
  settings.set(watchSyncRemovedPairKey("plex-a", "jf-a"), removedAt.toISOString());
  const res = await patch(await mintSession(), "pair-1", { rescan: true });
  assert.equal(res.status, 200);
  const floor = new Date(removedAt.getTime() + WATCH_SYNC_HISTORY_OVERLAP_MS);
  assert.deepEqual(pairWrites, [{ where: { id: "pair-1" }, data: { historyReadTo: floor, jellyfinReadTo: floor } }]);
});

test("a full sync of a pair resets its read points through the same removal floor, never to null", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/app/api/admin/watch-sync/run/route.ts", import.meta.url), "utf8");
  assert.match(src, /const from = await rescanReadPoint\(pairId\);/);
  assert.match(src, /historyReadTo: from, jellyfinReadTo: from/);
  assert.doesNotMatch(src, /ReadTo: null/);
});
