// Route-level unit tests for the five uncovered /api/sync/* routes:
//   POST /api/sync/radarr        rebuild the Radarr wanted/available cache
//   POST /api/sync/sonarr        the Sonarr twin
//   POST /api/sync/tv-episodes   rebuild TVEpisodeCache from Plex + Jellyfin
//   POST /api/sync/upcoming      rebuild the upcoming-releases cache
//   POST /api/sync/ratings       warm the ratings caches
//
// tests/sync-routes.test.mts covers the per-source Plex/Jellyfin Resync routes;
// these are the remaining sync entry points, and every one of them DELETES
// before it repopulates. That makes the shared theme "which delete is allowed to
// run", i.e. guardrail 13 in five different shapes:
//
//   1. A FAILED FETCH MUST NOT CLEAR THAT SOURCE'S ROWS. radarr/sonarr only
//      clear+rewrite instances whose fetch succeeded; a null result leaves THAT
//      instance's cache intact, so one instance being down never empties
//      another's. tv-episodes gets the same property structurally — its getters
//      THROW on a fetch failure, so the catch skips the delete entirely.
//   2. EVERY DELETE IS SCOPED. radarr/sonarr scope on `arrInstance`, tv-episodes
//      on `source`, upcoming on `mediaType`. An unscoped deleteMany in any of
//      them wipes a sibling that was never refreshed.
//   3. THE DEFAULT ARR INSTANCE IS AUTHORITATIVE. If its fetch fails the whole
//      run is abandoned with a 502 — deliberately NOT a 200 — so
//      withCronRunRecording marks the run failed rather than reporting success
//      for a cache that was never refreshed and badges that may now be stale.
//   4. upcoming DELIBERATELY DIFFERS on the empty case: a fulfilled-but-empty
//      TMDB result is a valid "nothing upcoming" state and DOES clear that media
//      type, unlike the library-sync anti-wipe guard where 0 rows usually means a
//      degraded fetch. Both halves are pinned so the divergence stays intentional.
//   5. Writes go through batchCreateMany inside a transaction carrying
//      BATCH_TX_TIMEOUT (guardrail 4), under the advisory lock that coordinates
//      with the webhook handlers and the orchestrator.
//
// All five are cron-authed (guardrail 6) and answer 403 — note, not the 401 the
// /api/cron/* family uses.
//
// Harness: real handlers invoked directly, in-memory prisma stubs with a
// recording $transaction, a monkey-patched `pg` Client.prototype for the
// advisory locks, and scripted upstreams. No DB, no network.
import { test, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client } from "pg";
import dns from "node:dns/promises";

// Only Date is mocked (timers stay real — the advisory-lock timeout and the held
// upstream responses below need them): omdb.ts and mdblist.ts each memoize their
// API-key read for 30s, null included, so a test that ran WITHOUT a key primes
// "no key" for the next one. beforeEach steps past both memos so every test reads
// the keys it set. Same shape as tests/ratings-refresh.test.mts.
const T0 = Date.UTC(2026, 0, 15, 12, 0, 0);
mock.timers.enable({ apis: ["Date"], now: T0 });
let clockNow = T0;
function advanceClock(ms: number): void {
  clockNow += ms;
  mock.timers.setTime(clockNow);
}

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
process.env.NEXTAUTH_SECRET = "sync-source-routes-secret-0123456789ab";
process.env.AUTH_URL = "http://localhost:3000";
process.env.TRUST_PROXY = "true";
process.env.DATABASE_URL = "postgres://u:p@127.0.0.1:5432/db";
const CRON_SECRET = "sync-source-cron-secret-0123456789abcdef";
process.env.CRON_SECRET = CRON_SECRET;
process.env.TMDB_READ_TOKEN = "test-tmdb-read-token";
(process.env as Record<string, string | undefined>).NODE_ENV = "test";

const fakeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;
if ((dns as { lookup: unknown }).lookup !== fakeLookup) throw new Error("could not stub dns.lookup");

const warns: string[] = [];
const errors: string[] = [];
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

// ── scripted upstreams ───────────────────────────────────────────────────────
const fetchCalls: URL[] = [];
// Per-host behaviour knobs. `null` bodies make the corresponding lib helper fail.
let arrOk = true;              // Radarr/Sonarr HTTP
let arrFailHost: string | null = null; // fail ONE instance by host
let plexOk = true;             // Plex sections + episodes
let jellyfinOk = true;         // Jellyfin episodes
let tmdbOk = true;             // TMDB list endpoints
let tmdbTrendingResults: unknown[] = []; // /trending/ rows (ratings pre-warm pin)
let tmdbUpcomingMovieResults: unknown[] = []; // /movie/upcoming rows (upcoming degraded pin)
let tmdbUpcomingMovieDown = false; // /movie/upcoming answers 500 (one-source TMDB outage)
let mdblistBatchOk = true;     // MDBList batch POST (ratings per-item awaited-twin pin)
// A scripted Plex/Jellyfin answer per URL (undefined = fall through to the
// default empty answers below).
let plexResponder: ((url: URL) => unknown) | null = null;
// Guardrail 31a pin: a stale ratings row's refresh is ONE upstream call — a TMDB
// external_ids lookup (OMDB not-found sentinel), an OMDB call by stored imdbId
// (rated OMDB row) or an MDBList single-id GET (stale MDBList row). Each is held
// open for a moment so overlapping calls are observable, and counted so the
// per-item pass's concurrency bound can be asserted rather than inferred.
let refreshInFlight = 0;
let refreshPeak = 0;
let refreshCalls = 0;

globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = new URL(String(input));
  fetchCalls.push(url);
  const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "content-type": "application/json" } });
  const held = async (b: unknown) => {
    refreshCalls++;
    refreshInFlight++;
    refreshPeak = Math.max(refreshPeak, refreshInFlight);
    try {
      await new Promise((r) => setTimeout(r, 10));
      return json(b);
    } finally {
      refreshInFlight--;
    }
  };

  if ((url.hostname === "themoviedb.org" || url.hostname.endsWith(".themoviedb.org"))) {
    if (!tmdbOk) return json({ status_message: "TMDB DOWN" }, 500);
    // An OMDB sentinel's refresh: answered with no imdb id, so no OMDB call follows.
    if (url.pathname.includes("/external_ids")) return held({ imdb_id: null });
    // Trending only — lets the ratings batch-pre-warm pin pool a known item
    // set without touching what the other list endpoints return.
    if (url.pathname.includes("/trending/")) return json({ page: 1, total_pages: 1, results: tmdbTrendingResults });
    if (url.pathname.includes("/movie/upcoming")) {
      if (tmdbUpcomingMovieDown) return json({ status_message: "TMDB DOWN" }, 500);
      return json({ page: 1, total_pages: 1, results: tmdbUpcomingMovieResults });
    }
    return json({ page: 1, total_pages: 1, results: [] });
  }
  if (url.hostname === "www.omdbapi.com") {
    // A rated OMDB row's refresh, by its stored imdbId.
    return held({ Response: "True", imdbRating: "7.0", imdbVotes: "1,000" });
  }
  if (url.hostname === "api.mdblist.com") {
    // Batch POST endpoints have no id in the path (/tmdb/movie/ vs /tmdb/movie/603/).
    // Echo one row per requested-set id so the batch parser writes FOUND rows.
    if (url.pathname === "/tmdb/movie/" || url.pathname === "/tmdb/show/") {
      if (!mdblistBatchOk) return json({ error: "MDBLIST DOWN" }, 500);
      return json(url.pathname === "/tmdb/movie/" ? [{ tmdb_id: 603 }] : [{ tmdb_id: 1399 }]);
    }
    // A stale MDBList row's single-id refresh.
    if (/^\/tmdb\/(movie|show)\/\d+\/$/.test(url.pathname)) return held({ title: "T", ratings: [{ source: "imdb", value: 7 }] });
    return json({});
  }
  if (plexResponder) {
    const scripted = plexResponder(url);
    if (scripted !== undefined) return json(scripted);
  }
  if (url.pathname.includes("/library/sections")) {
    return plexOk ? json({ MediaContainer: { Directory: [] } }) : json({ error: "PLEX DOWN" }, 500);
  }
  if (url.pathname.includes("/Items") || url.pathname.includes("/Users")) {
    return jellyfinOk ? json({ Items: [], TotalRecordCount: 0 }) : json({ error: "JELLYFIN DOWN" }, 500);
  }
  if (url.pathname.includes("/api/v3/")) {
    if (!arrOk || url.hostname === arrFailHost) return json({ error: "ARR DOWN" }, 500);
    return json([]);
  }
  return json({});
}) as unknown as typeof fetch;

// ── pg Client prototype stub (withAdvisoryLock seam) ─────────────────────────
type PgResult = { rows: unknown[] };
let pgLockCalls: Array<{ op: "try" | "unlock"; lockId: number }> = [];
let lockAcquire: (lockId: number) => boolean = () => true;
const pgProto = Client.prototype as unknown as {
  connect: () => Promise<void>;
  query: (t: string, v?: unknown[]) => Promise<PgResult>;
  end: () => Promise<void>;
};
pgProto.connect = async () => {};
pgProto.query = async (text, values) => {
  if (text.includes("pg_try_advisory_lock")) {
    const lockId = Number((values ?? [])[0]);
    pgLockCalls.push({ op: "try", lockId });
    return { rows: [{ acquired: lockAcquire(lockId) }] };
  }
  if (text.includes("pg_advisory_unlock")) {
    pgLockCalls.push({ op: "unlock", lockId: Number((values ?? [])[0]) });
    return { rows: [] };
  }
  return { rows: [] };
};
pgProto.end = async () => {};

const { NextRequest } = await import("next/server");
const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel, shadowPrismaClientMethod } = await import("./_helpers.mts");
const { BATCH_TX_TIMEOUT } = await import("../src/lib/batch-write.ts");
// tmdb.ts backs off a list for a minute after every page of it failed; a test
// that takes TMDB down must not leave that backoff to the next one.
const { __resetTmdbBackoffsForTests } = await import("../src/lib/tmdb.ts");

// ── op log ───────────────────────────────────────────────────────────────────
type Op = { op: string; args?: unknown };
let ops: Op[] = [];
const rec = (op: string, args?: unknown) => { ops.push({ op, args }); };
const opsOf = (name: string) => ops.filter((o) => o.op === name);
const deletesOf = (model: string) => opsOf(`${model}.deleteMany`).map((o) => o.args as Record<string, unknown>);
const createsOf = (model: string) => opsOf(`${model}.createMany`).map((o) => o.args as { data: Record<string, unknown>[] });

// ── prisma stubs ─────────────────────────────────────────────────────────────
function cacheModel(name: string) {
  return {
    deleteMany: async (args: { where?: Record<string, unknown> } = {}) => {
      rec(`${name}.deleteMany`, args.where);
      return { count: 0 };
    },
    createMany: async (args: { data: Record<string, unknown>[] }) => {
      rec(`${name}.createMany`, args);
      return { count: args.data.length };
    },
    findMany: async () => [], findUnique: async () => null, findFirst: async () => null,
    count: async () => 0, upsert: async () => ({}), update: async () => ({}), create: async () => ({}),
  };
}
for (const m of [
  "radarrWantedItem", "radarrAvailableItem", "sonarrWantedItem", "sonarrAvailableItem",
  "tVEpisodeCache",
  // Whole-table episode rewrites stage rows here OUTSIDE any transaction before
  // swapping them across inside one. Unstubbed it reaches the real client and
  // blocks forever, exactly like the auditLog case documented below.
  "tVEpisodeCacheStaging",
  // The library twins (replacePlexLibraryForInstances / replaceJellyfinLibraryForInstances).
  "plexLibraryItemStaging", "jellyfinLibraryItemStaging",
  "upcomingCacheItem", "tmdbCache", "tmdbMediaCore",
  "plexLibraryItem", "jellyfinLibraryItem", "mediaRequest", "user", "authSession",
  // sync/upcoming also runs the calendar-feed cache warm, which reads every
  // watchlist; unstubbed it would block on the real client like auditLog below.
  "watchlistItem",
]) {
  shadowPrismaModel(prisma, m, cacheModel(m));
}

// tmdbCache gets a STORING override (replacing the black-hole cacheModel): the
// ratings route's MDBList batch pre-warm writes mdblist:tmdb:* rows that the
// per-item pass must then read back as WARM — the no-single-GETs pin below is
// exactly that round trip. deleteMany keeps rec()ing so the "never deletes"
// pin still sees every delete. Other routes are unaffected: the list helpers
// never cache empty results, so nothing else in this file ever stores.
const tmdbCacheRows = new Map<string, { key: string; data: string; cachedAt: Date; expiresAt: Date }>();
shadowPrismaModel(prisma, "tmdbCache", {
  deleteMany: async (args: { where?: Record<string, unknown> } = {}) => {
    rec("tmdbCache.deleteMany", args.where);
    return { count: 0 };
  },
  findMany: async (args: { where?: { key?: { in?: string[] } } } = {}) =>
    (args.where?.key?.in ?? []).flatMap((k) => {
      const r = tmdbCacheRows.get(k);
      return r ? [{ ...r }] : [];
    }),
  findUnique: async (args: { where: { key: string } }) => {
    // The one seam that makes a TMDB LIST helper reject: getUpcomingMovies/TV
    // swallow their page fetches (settleLimit never rejects), so only a failing
    // cache read reaches the route as `status: "rejected"`.
    if (tmdbCacheThrowOnKey !== null && args.where.key === tmdbCacheThrowOnKey) throw new Error("DB DOWN");
    return tmdbCacheRows.get(args.where.key) ?? null;
  },
  upsert: async (args: { where: { key: string }; create: { key: string; data: string; cachedAt: Date; expiresAt: Date } }) => {
    tmdbCacheRows.set(args.where.key, args.create);
    return args.create;
  },
});
let tmdbCacheThrowOnKey: string | null = null;

// sync/upcoming AWAITS a logAudit before returning. Leaving auditLog unstubbed
// sends it to the real client, which then blocks on a DB connection that does
// not exist in this harness — the route simply never resolves.
shadowPrismaModel(prisma, "auditLog", {
  create: async (args: unknown) => { rec("auditLog.create", args); return { id: "a1" }; },
  findMany: async () => [], deleteMany: async () => ({ count: 0 }), updateMany: async () => ({ count: 0 }),
});

const settings = new Map<string, string>();
// A Setting key whose point read throws (a transient DB error on one server's config).
let settingReadFailsOn: string | null = null;
shadowPrismaModel(prisma, "setting", {
  findUnique: async (args: { where: { key: string } }) => {
    rec("setting.findUnique", args.where.key);
    if (settingReadFailsOn === args.where.key) throw new Error(`setting ${args.where.key} read failed (unit test)`);
    const v = settings.get(args.where.key);
    return v === undefined ? null : { key: args.where.key, value: v };
  },
  findMany: async (args: { where?: { key?: { in?: string[] } } } = {}) => {
    rec("setting.findMany", args.where?.key?.in);
    const keys = args.where?.key?.in;
    const all = [...settings.entries()].map(([key, value]) => ({ key, value }));
    return keys ? all.filter((r) => keys.includes(r.key)) : all;
  },
  upsert: async (args: { where: { key: string }; update: { value: string } }) => {
    rec("setting.upsert", args.where.key);
    settings.set(args.where.key, args.update.value);
    return {};
  },
  create: async () => ({}), update: async () => ({}), deleteMany: async () => ({ count: 0 }),
});

// A recording $transaction that hands the same stubbed client through as `tx`
// and captures the options object, so the guardrail-4 timeout is assertable.
let txOptions: Array<Record<string, unknown> | undefined> = [];
const txClient = prisma as unknown as Record<string, unknown>;
shadowPrismaClientMethod(prisma, "$transaction", async (arg: unknown, opts?: Record<string, unknown>) => {
  rec("$transaction", opts);
  txOptions.push(opts);
  if (Array.isArray(arg)) return Promise.all(arg);
  return (arg as (tx: unknown) => Promise<unknown>)(txClient);
});
shadowPrismaClientMethod(prisma, "$executeRaw", async (strings: TemplateStringsArray) => {
  const sql = Array.isArray(strings) ? strings.join("?") : String(strings);
  rec("$executeRaw", sql.replace(/\s+/g, " ").trim());
  return 1;
});
shadowPrismaClientMethod(prisma, "$executeRawUnsafe", async () => { rec("$executeRawUnsafe"); return 1; });
shadowPrismaClientMethod(prisma, "$queryRaw", async () => { rec("$queryRaw"); return []; });
shadowPrismaClientMethod(prisma, "$queryRawUnsafe", async () => { rec("$queryRawUnsafe"); return []; });

const syncRadarr = await import("../src/app/api/sync/radarr/route.ts");
const syncSonarr = await import("../src/app/api/sync/sonarr/route.ts");
const syncTvEpisodes = await import("../src/app/api/sync/tv-episodes/route.ts");
const syncUpcoming = await import("../src/app/api/sync/upcoming/route.ts");
const syncRatings = await import("../src/app/api/sync/ratings/route.ts");

// ── invocation ───────────────────────────────────────────────────────────────
function req(path: string, headers: Record<string, string> = {}) {
  return new NextRequest(`http://localhost:3000${path}`, { method: "POST", headers });
}
const authed = (path: string) => req(path, { authorization: `Bearer ${CRON_SECRET}` });

type SyncRoute = { name: string; path: string; POST: (r: InstanceType<typeof NextRequest>) => Promise<Response> };
const ROUTES: SyncRoute[] = [
  { name: "radarr", path: "/api/sync/radarr", POST: syncRadarr.POST },
  { name: "sonarr", path: "/api/sync/sonarr", POST: syncSonarr.POST },
  { name: "tv-episodes", path: "/api/sync/tv-episodes", POST: syncTvEpisodes.POST },
  { name: "upcoming", path: "/api/sync/upcoming", POST: syncUpcoming.POST },
  { name: "ratings", path: "/api/sync/ratings", POST: syncRatings.POST },
];

const call = (r: SyncRoute) => r.POST(authed(r.path));

// Configure the default arr instance so getSyncableArrInstances returns it.
// Each instance gets its OWN host so the fetch stub can fail exactly one of
// them — which is what makes the per-instance isolation testable at all.
const ARR_HOST: Record<string, string> = { "": "10.0.0.2", anime: "10.0.0.9", "4k": "10.0.0.8" };
function configureArr(service: "radarr" | "sonarr", slug = ""): void {
  const cap = slug === "" ? "" : slug === "4k" ? "4k" : slug.charAt(0).toUpperCase() + slug.slice(1);
  settings.set(`${service}${cap}Url`, `http://${ARR_HOST[slug] ?? "10.0.0.2"}:7878`);
  settings.set(`${service}${cap}ApiKey`, `${service}-${slug || "default"}-key`);
}
function registerArrInstance(service: "radarr" | "sonarr", slug: string): void {
  const key = service === "radarr" ? "arrRadarrInstances" : "arrSonarrInstances";
  const existing = JSON.parse(settings.get(key) ?? "[]") as unknown[];
  existing.push({ slug, name: slug });
  settings.set(key, JSON.stringify(existing));
}

beforeEach(() => {
  advanceClock(31_000); // past both 30s API-key memos (see the Date mock above)
  __resetTmdbBackoffsForTests();
  ops = [];
  txOptions = [];
  pgLockCalls = [];
  fetchCalls.length = 0;
  warns.length = 0;
  errors.length = 0;
  settings.clear();
  arrOk = true;
  arrFailHost = null;
  plexOk = true;
  jellyfinOk = true;
  tmdbOk = true;
  tmdbTrendingResults = [];
  tmdbUpcomingMovieResults = [];
  tmdbUpcomingMovieDown = false;
  mdblistBatchOk = true;
  tmdbCacheThrowOnKey = null;
  refreshInFlight = 0;
  refreshPeak = 0;
  refreshCalls = 0;
  tmdbCacheRows.clear();
  lockAcquire = () => true;
  settingReadFailsOn = null;
  plexResponder = null;
});

// ── the shared cron gate (guardrail 6) ───────────────────────────────────────

for (const route of ROUTES) {
  test(`${route.name}: an unauthenticated POST is 403 and does no work`, async () => {
    const res = await route.POST(req(route.path));
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error, "Forbidden");
    const writes = ops.filter((o) => /(deleteMany|createMany)$/.test(o.op));
    assert.deepEqual(writes, [], `${route.name} wrote before authorizing`);
    assert.deepEqual(fetchCalls, [], `${route.name} hit the network before authorizing`);
  });

  test(`${route.name}: a WRONG bearer secret is 403`, async () => {
    const res = await route.POST(req(route.path, { authorization: "Bearer not-the-secret-0123456789abcdef" }));
    assert.equal(res.status, 403);
  });

  test(`${route.name}: the secret as a ?token= query param is refused`, async () => {
    // That fallback exists for the Sonarr/Radarr webhook UIs (guardrail 2), not
    // for cron callers, which can always set a header.
    const r = new NextRequest(`http://localhost:3000${route.path}?token=${CRON_SECRET}`, { method: "POST" });
    assert.equal((await route.POST(r)).status, 403);
  });

  test(`${route.name}: a valid bearer secret is accepted`, async () => {
    const res = await call(route);
    assert.notEqual(res.status, 403, `${route.name} rejected a valid CRON_SECRET`);
  });
}

test("these routes answer 403, not the 401 the /api/cron/* family uses", async () => {
  // Both are cron-authed; the differing status is long-standing and pinned so a
  // "harmonize the codes" refactor is a deliberate, client-visible decision.
  for (const route of ROUTES) {
    assert.equal((await route.POST(req(route.path))).status, 403, route.name);
  }
});

// ── radarr / sonarr: the arr matrix ──────────────────────────────────────────

const ARR = [
  { name: "radarr", service: "radarr" as const, route: ROUTES[0], lockKey: "(1001, 1)", wanted: "radarrWantedItem", available: "radarrAvailableItem" },
  { name: "sonarr", service: "sonarr" as const, route: ROUTES[1], lockKey: "(1001, 2)", wanted: "sonarrWantedItem", available: "sonarrAvailableItem" },
];

for (const a of ARR) {
  test(`${a.name}: an UNCONFIGURED instance list is a clean 200 with nothing deleted`, async () => {
    const res = await call(a.route);
    assert.equal(res.status, 200);
    assert.deepEqual(deletesOf(a.wanted), [], "no configured instance ⇒ nothing to clear");
  });

  test(`${a.name}: a configured default instance clears and rewrites ITS OWN slug only`, async () => {
    configureArr(a.service);
    const res = await call(a.route);
    assert.equal(res.status, 200);
    for (const where of [...deletesOf(a.wanted), ...deletesOf(a.available)]) {
      assert.ok(where && "arrInstance" in where, `an unscoped delete would wipe every instance: ${JSON.stringify(where)}`);
      assert.equal(where.arrInstance, "");
    }
  });

  test(`${a.name}: EVERY delete is arrInstance-scoped, across multiple instances`, async () => {
    configureArr(a.service);
    configureArr(a.service, "anime");
    registerArrInstance(a.service, "anime");
    await call(a.route);
    const scopes = [...deletesOf(a.wanted), ...deletesOf(a.available)].map((w) => w.arrInstance);
    assert.ok(scopes.length >= 4, `expected per-instance clears, saw ${scopes.length}`);
    assert.deepEqual([...new Set(scopes)].sort(), ["", "anime"]);
  });

  test(`${a.name}: a NAMED instance failing leaves ITS rows intact and refreshes the others (guardrail 13)`, async () => {
    // The isolation that matters: one instance being unreachable must never
    // empty another's cache. The failed slug is not in `writable`, so it is
    // neither cleared nor rewritten, while the healthy default still refreshes.
    configureArr(a.service);
    configureArr(a.service, "anime");
    registerArrInstance(a.service, "anime");
    arrFailHost = ARR_HOST.anime;

    const res = await call(a.route);
    assert.equal(res.status, 200, "a non-default instance failing is not a whole-run failure");
    const scopes = [...deletesOf(a.wanted), ...deletesOf(a.available)].map((w) => w.arrInstance);
    assert.ok(scopes.length > 0, "the healthy instance should still be refreshed");
    assert.deepEqual([...new Set(scopes)], [""], "only the instance whose fetch SUCCEEDED may be cleared");
    assert.ok(!scopes.includes("anime"), "the down instance's cache must survive untouched");
    // ...but the run is DEGRADED, not green (guardrail 36: a configured server
    // that failed is red), and says which instance to go look at.
    assert.equal(res.headers.get("x-cron-degraded"), "anime", "the ledger reads this header to record ok:false");
    const body = await res.json();
    assert.deepEqual(body.failedInstances, ["anime"]);
    assert.equal(typeof body.wanted, "number", "the existing counts stay in the body");
    assert.equal(JSON.parse(settings.get(`cron:lastRun:${a.name}-sync`) ?? "{}").ok, false);
  });

  test(`${a.name}: every instance healthy is a plain green 200 — no degraded header`, async () => {
    configureArr(a.service);
    configureArr(a.service, "anime");
    registerArrInstance(a.service, "anime");
    const res = await call(a.route);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-cron-degraded"), null);
    assert.equal((await res.json()).failedInstances, undefined);
    assert.equal(JSON.parse(settings.get(`cron:lastRun:${a.name}-sync`) ?? "{}").ok, true);
  });

  test(`${a.name}: a failed DEFAULT-instance fetch abandons the run with 502, not 200`, async () => {
    // 502 so withCronRunRecording marks the run failed — a 200 would report
    // success for a cache that was never refreshed, leaving stale badges.
    configureArr(a.service);
    arrOk = false;
    const res = await call(a.route);
    assert.equal(res.status, 502);
    assert.equal((await res.json()).reason, "arr-unavailable");
  });

  test(`${a.name}: a failed default fetch DELETES NOTHING`, async () => {
    configureArr(a.service);
    arrOk = false;
    await call(a.route);
    assert.deepEqual(deletesOf(a.wanted), [], "a failed fetch must never clear the cache");
    assert.deepEqual(deletesOf(a.available), []);
  });

  test(`${a.name}: the skip is warned for the operator (guardrail 7 scope prefix)`, async () => {
    configureArr(a.service);
    arrOk = false;
    await call(a.route);
    assert.ok(warns.some((w) => w.includes(`[sync/${a.name}]`)), `no scoped warn: ${warns.join(" | ")}`);
  });

  test(`${a.name}: the write runs inside a transaction carrying BATCH_TX_TIMEOUT (guardrail 4)`, async () => {
    configureArr(a.service);
    await call(a.route);
    assert.ok(txOptions.length > 0, "no transaction was opened");
    assert.equal((txOptions[0] as { timeout: number }).timeout, BATCH_TX_TIMEOUT);
  });

  test(`${a.name}: the transaction takes its advisory lock ${a.lockKey}`, async () => {
    // Coordinates with the webhook handler and the sync orchestrator; without it
    // two runs interleave delete/insert phases and leave the cache empty. The id
    // is asserted, not just the call: both routes use a non-interpolated
    // template, so the recorded SQL carries the literal key and a regression to
    // a SHARED id (which would serialize the two syncs) fails here.
    configureArr(a.service);
    await call(a.route);
    const locks = opsOf("$executeRaw").map((o) => o.args as string);
    assert.ok(
      locks.some((s) => s.includes(`pg_advisory_xact_lock${a.lockKey}`)),
      `no pg_advisory_xact_lock${a.lockKey}: ${locks.join(" | ")}`,
    );
  });

  test(`${a.name}: an empty result set clears but issues no createMany`, async () => {
    configureArr(a.service);
    await call(a.route);
    assert.ok(deletesOf(a.wanted).length > 0, "the clear still runs");
    assert.deepEqual(createsOf(a.wanted), [], "no rows ⇒ no insert");
  });

  test(`${a.name}: reports zero counts for an empty library`, async () => {
    configureArr(a.service);
    const body = await (await call(a.route)).json();
    assert.equal(body.wanted, 0);
    assert.equal(body.available, 0);
  });

  test(`${a.name}: never leaks the upstream error body on failure`, async () => {
    configureArr(a.service);
    arrOk = false;
    const text = await (await call(a.route)).text();
    assert.ok(!text.includes("ARR DOWN"));
  });
}

test("radarr and sonarr use DISTINCT advisory locks", async () => {
  // Sharing one would serialize two independent syncs against each other. The
  // ids come out of each route's own recorded SQL, so comparing the fixtures
  // here — which can never disagree with themselves — would prove nothing.
  const taken: string[] = [];
  for (const a of ARR) {
    ops = [];
    configureArr(a.service);
    await call(a.route);
    const lock = opsOf("$executeRaw").map((o) => String(o.args)).find((s) => s.includes("pg_advisory_xact_lock"));
    assert.ok(lock, `${a.name} took no advisory lock`);
    taken.push(lock);
  }
  assert.notEqual(taken[0], taken[1]);
});

test("a radarr sync never touches sonarr's tables, and vice versa", async () => {
  configureArr("radarr");
  configureArr("sonarr");
  await call(ROUTES[0]);
  assert.deepEqual(deletesOf("sonarrWantedItem"), []);
  assert.deepEqual(deletesOf("sonarrAvailableItem"), []);
  ops = [];
  await call(ROUTES[1]);
  assert.deepEqual(deletesOf("radarrWantedItem"), []);
  assert.deepEqual(deletesOf("radarrAvailableItem"), []);
});

// ── tv-episodes: source-scoped, throw-on-fetch-failure ───────────────────────

const tvEpisodes = ROUTES[2];

test("tv-episodes with NEITHER server configured deletes nothing", async () => {
  const res = await call(tvEpisodes);
  assert.equal(res.status, 200);
  assert.deepEqual(deletesOf("tVEpisodeCache"), []);
});

test("tv-episodes scopes its delete by SOURCE, never wholesale", async () => {
  // TVEpisodeCache holds both servers' episodes in one table (it has no
  // serverInstance column), so an unscoped delete erases the other source.
  settings.set("plexServerUrl", "http://10.0.0.5:32400");
  settings.set("plexAdminToken", "plex-token");
  await call(tvEpisodes);
  const wheres = deletesOf("tVEpisodeCache");
  assert.ok(wheres.length > 0);
  for (const w of wheres) {
    assert.ok(w && "source" in w, `unscoped delete would erase the sibling source: ${JSON.stringify(w)}`);
  }
});

test("tv-episodes clears ONLY the plex source when only Plex is configured", async () => {
  settings.set("plexServerUrl", "http://10.0.0.5:32400");
  settings.set("plexAdminToken", "plex-token");
  await call(tvEpisodes);
  assert.deepEqual(deletesOf("tVEpisodeCache").map((w) => w.source), ["plex"]);
});

test("tv-episodes clears ONLY the jellyfin source when only Jellyfin is configured", async () => {
  settings.set("jellyfinUrl", "http://10.0.0.6:8096");
  settings.set("jellyfinApiKey", "jf-key");
  await call(tvEpisodes);
  assert.deepEqual(deletesOf("tVEpisodeCache").map((w) => w.source), ["jellyfin"]);
});

test("tv-episodes keeps the cache when the servers answer no episodes while a TV library row remains, and clears it once none does", async () => {
  settings.set("plexServerUrl", "http://10.0.0.5:32400");
  settings.set("plexAdminToken", "plex-token");
  let tvRows = 3;
  shadowPrismaModel(prisma, "tVEpisodeCache", { ...cacheModel("tVEpisodeCache"), count: async () => 7 });
  // The per-server check (holdShortAnswer) reads one slug's rows; these belong
  // to a slug that is no longer read, so only the source-wide rule can hold.
  shadowPrismaModel(prisma, "plexLibraryItem", {
    ...cacheModel("plexLibraryItem"),
    count: async (args: { where?: { serverInstance?: unknown } } = {}) => (args.where?.serverInstance === undefined ? tvRows : 0),
  });
  try {
    const held = await call(tvEpisodes);
    assert.equal(held.status, 200);
    assert.deepEqual(deletesOf("tVEpisodeCache"), [], "an empty answer must not wipe stored episodes");
    assert.ok(((await held.json()).skipped as string[]).includes("plex"));

    tvRows = 0;
    const cleared = await call(tvEpisodes);
    assert.deepEqual(deletesOf("tVEpisodeCache").map((w) => w.source), ["plex"]);
    assert.ok(!(((await cleared.json()).skipped ?? []) as string[]).includes("plex"));
  } finally {
    shadowPrismaModel(prisma, "tVEpisodeCache", cacheModel("tVEpisodeCache"));
    shadowPrismaModel(prisma, "plexLibraryItem", cacheModel("plexLibraryItem"));
  }
});

test("tv-episodes reads each server's OWN library selection", () => {
  // Source-pinned: this harness's Plex responder returns no sections, so a
  // selection filters nothing observable and a revert to the default's key
  // survives every behavioural test here. The regression it guards is the same
  // one the orchestrator had — a Plex section key is per-server, so applying the
  // default's keys to another server builds its episode cache from the wrong
  // libraries, or from none.
  const source = readFileSync(new URL("../src/app/api/sync/tv-episodes/route.ts", import.meta.url), "utf8");
  // `await` restricts this to CALL sites — a bare readSelection( also matches
  // the function declaration, which has no instance and would fail spuriously.
  const reads = source.match(/await readSelection\([^)]*\)/g) ?? [];
  assert.equal(reads.length, 2, "expected one selection read per service");
  for (const r of reads) {
    assert.match(r, /SettingKey\(inst\.slug\s*,/, `${r} must use the instance being read, not a fixed default`);
  }
});

test("tv-episodes rebuilds from the UNION of every configured Plex server", async () => {
  // TVEpisodeCache has no serverInstance: all Plex servers share one `source`
  // namespace, so the only correct rewrite is the union. Reading the default
  // alone and then deleting the namespace destroyed the named server's rows.
  settings.set("plexServerUrl", "http://10.0.0.5:32400");
  settings.set("plexAdminToken", "plex-token");
  settings.set("plexRemoteServerUrl", "http://10.0.0.9:32400");
  settings.set("plexRemoteAdminToken", "plex-token-remote");
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));

  const res = await call(tvEpisodes);
  assert.equal(res.status, 200);

  const origins = new Set(fetchCalls.map((u) => u.origin));
  assert.ok(origins.has("http://10.0.0.5:32400"), "the default server was not read");
  assert.ok(origins.has("http://10.0.0.9:32400"), "the named server was not read — its episodes would be wiped by the rewrite");
  assert.deepEqual(deletesOf("tVEpisodeCache").map((w) => w.source), ["plex"], "still exactly one whole-namespace replace");
});

// A registered named server with no connection settings (an admin mid-edit, a
// blanked token) is skipped by the read, but its library rows are kept
// (guardrail 35), and the namespace rewrite would wipe the episodes of the shows
// only it holds. The same hold as the orchestrator's.
async function withPlexLibraryFindFirst<T>(findFirst: () => Promise<unknown>, fn: () => Promise<T>): Promise<T> {
  shadowPrismaModel(prisma, "plexLibraryItem", { ...cacheModel("plexLibraryItem"), findFirst });
  try {
    return await fn();
  } finally {
    shadowPrismaModel(prisma, "plexLibraryItem", cacheModel("plexLibraryItem"));
  }
}
function configureDefaultPlexWithUnconfiguredNamed(): void {
  settings.set("plexServerUrl", "http://10.0.0.5:32400");
  settings.set("plexAdminToken", "plex-token");
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
}

test("tv-episodes holds the rewrite while an unconfigured registered named server still holds library rows", async () => {
  configureDefaultPlexWithUnconfiguredNamed();
  const asked: unknown[] = [];
  const res = await withPlexLibraryFindFirst(async (...args: unknown[]) => { asked.push(args[0]); return { tmdbId: 1 }; }, () => call(tvEpisodes));
  assert.equal(res.status, 200);
  assert.deepEqual(deletesOf("tVEpisodeCache"), [], "the unread server's episodes must not be wiped");
  const body = await res.json();
  assert.ok((body.skipped as string[]).includes("plex"), "the hold must be reported as a skip");
  assert.ok((body.errors as string[]).some((e) => e.startsWith("Plex:")), `the hold must be explained: ${JSON.stringify(body.errors)}`);
  assert.equal(res.headers.get("x-cron-degraded") !== null, true, "a held source is a degraded run");
  assert.deepEqual(
    (asked[0] as { where: unknown }).where,
    { serverInstance: { in: ["remote"] } },
    "only the registered named server that was not read is checked",
  );
});

test("tv-episodes rewrites when the unconfigured registered named server holds no library rows", async () => {
  configureDefaultPlexWithUnconfiguredNamed();
  const res = await withPlexLibraryFindFirst(async () => null, () => call(tvEpisodes));
  assert.equal(res.status, 200);
  assert.deepEqual(deletesOf("tVEpisodeCache").map((w) => w.source), ["plex"]);
});

test("tv-episodes holds the rewrite when the library-row check fails", async () => {
  configureDefaultPlexWithUnconfiguredNamed();
  const res = await withPlexLibraryFindFirst(async () => { throw new Error("db down (unit test)"); }, () => call(tvEpisodes));
  assert.equal(res.status, 200);
  assert.deepEqual(deletesOf("tVEpisodeCache"), [], "a failed check must never rewrite on a guess");
  assert.ok(((await res.json()).skipped as string[]).includes("plex"));
});

test("tv-episodes leaves the cache UNTOUCHED when any configured server fails — never a partial union", async () => {
  // A partial union is worse than doing nothing: the rewrite would delete the
  // whole namespace and repopulate without the down server's episodes, so its
  // per-episode availability vanishes for the length of the outage.
  settings.set("plexServerUrl", "http://10.0.0.5:32400");
  settings.set("plexAdminToken", "plex-token");
  settings.set("plexRemoteServerUrl", "http://10.0.0.9:32400");
  settings.set("plexRemoteAdminToken", "plex-token-remote");
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  plexOk = false; // both servers fail their fetch

  const res = await call(tvEpisodes);
  assert.equal(res.status, 200, "a failing server is a partial result, not a route failure");
  assert.deepEqual(deletesOf("tVEpisodeCache"), [], "nothing may be deleted on an incomplete union");
  const body = await res.json();
  assert.ok((body.skipped as string[]).includes("plex"), "the skip must be reported, not silent");
});

test("a named server's failure is labelled so the admin can tell WHICH one failed", async () => {
  settings.set("plexServerUrl", "http://10.0.0.5:32400");
  settings.set("plexAdminToken", "plex-token");
  settings.set("plexRemoteServerUrl", "http://10.0.0.9:32400");
  settings.set("plexRemoteAdminToken", "plex-token-remote");
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  plexOk = false;

  const body = await (await call(tvEpisodes)).json();
  const errs = body.errors as string[];
  // The DEFAULT keeps its historical bare "Plex:" prefix — these strings are
  // shown to the admin, and a single-server install must read exactly as before.
  assert.ok(errs.some((e) => e.startsWith("Plex:")), `default server unlabelled: ${JSON.stringify(errs)}`);
  assert.ok(errs.some((e) => e.startsWith("Plex (Remote):")), `named server unlabelled: ${JSON.stringify(errs)}`);
});

test("a FAILED Plex fetch leaves the plex rows intact and is reported, not thrown", async () => {
  // getPlexTVEpisodes THROWS on a fetch failure, so the catch skips the delete
  // entirely — that is what makes an empty result mean "genuinely empty library".
  settings.set("plexServerUrl", "http://10.0.0.5:32400");
  settings.set("plexAdminToken", "plex-token");
  plexOk = false;
  const res = await call(tvEpisodes);
  assert.equal(res.status, 200, "one source failing is a partial result, not a route failure");
  const body = await res.json();
  assert.ok(body.errors.some((e: string) => e.startsWith("Plex:")));
  assert.deepEqual(deletesOf("tVEpisodeCache"), [], "a failed fetch must not clear its source");
});

test("a failed Plex fetch does not stop the Jellyfin half", async () => {
  settings.set("plexServerUrl", "http://10.0.0.5:32400");
  settings.set("plexAdminToken", "plex-token");
  settings.set("jellyfinUrl", "http://10.0.0.6:8096");
  settings.set("jellyfinApiKey", "jf-key");
  plexOk = false;
  const body = await (await call(tvEpisodes)).json();
  assert.ok(body.errors.some((e: string) => e.startsWith("Plex:")));
  assert.deepEqual(deletesOf("tVEpisodeCache").map((w) => w.source), ["jellyfin"], "the healthy source still refreshes");
});

test("tv-episodes writes under BATCH_TX_TIMEOUT and an advisory lock", async () => {
  settings.set("plexServerUrl", "http://10.0.0.5:32400");
  settings.set("plexAdminToken", "plex-token");
  await call(tvEpisodes);
  assert.equal((txOptions[0] as { timeout: number }).timeout, BATCH_TX_TIMEOUT);
  assert.ok(opsOf("$executeRaw").some((o) => String(o.args).includes("pg_advisory_xact_lock")));
});

test("tv-episodes honours the library selection setting", async () => {
  settings.set("plexServerUrl", "http://10.0.0.5:32400");
  settings.set("plexAdminToken", "plex-token");
  settings.set("plexLibraries", "1,2");
  const res = await call(tvEpisodes);
  assert.equal(res.status, 200);
  assert.ok(opsOf("setting.findUnique").some((o) => o.args === "plexLibraries"));
});

test("tv-episodes: a source left untouched records the run as FAILED (X-Cron-Degraded), still 200; a clean run carries no header", async () => {
  // The skipped source's rows were kept on purpose, but the cron history read
  // the 200 as a green run — an outage of every Plex server recorded OK.
  settings.set("plexServerUrl", "http://10.0.0.5:32400");
  settings.set("plexAdminToken", "plex-token");
  settings.set("jellyfinUrl", "http://10.0.0.6:8096");
  settings.set("jellyfinApiKey", "jf-key");
  plexOk = false;
  const res = await call(tvEpisodes);
  assert.equal(res.status, 200, "the healthy source's rewrite still happened");
  assert.equal(res.headers.get("X-Cron-Degraded"), "plex");
  assert.deepEqual((await res.json()).skipped, ["plex"]);

  plexOk = true;
  const clean = await call(tvEpisodes);
  assert.equal(clean.status, 200);
  assert.equal(clean.headers.get("X-Cron-Degraded"), null);
});

test("tv-episodes: one server's config or selection read failing is recorded for THAT server — the other source still rebuilds", async () => {
  settings.set("plexServerUrl", "http://10.0.0.5:32400");
  settings.set("plexAdminToken", "plex-token");
  settings.set("jellyfinUrl", "http://10.0.0.6:8096");
  settings.set("jellyfinApiKey", "jf-key");
  settingReadFailsOn = "plexLibraries";
  const res = await call(tvEpisodes);
  assert.equal(res.status, 200, "a failed read is a partial result, not a route failure");
  const body = await res.json();
  assert.ok((body.errors as string[]).some((e) => e.startsWith("Plex:") && e.includes("plexLibraries")), JSON.stringify(body.errors));
  assert.deepEqual(body.skipped, ["plex"], "a server that could not be read is never wiped by a partial union");
  assert.deepEqual(deletesOf("tVEpisodeCache").map((w) => w.source), ["jellyfin"], "the healthy source still refreshes");
});

// A Plex server with one show section ("2"), answering `shows` and `episodes`
// for it; any other server falls through to the default empty answers.
function plexServerAnswers(origin: string, shows: unknown[], episodes: unknown[]): (url: URL) => unknown {
  const page = (items: unknown[]) => ({ MediaContainer: { size: items.length, totalSize: items.length, Metadata: items } });
  return (url) => {
    if (url.origin !== origin) return undefined;
    if (url.pathname === "/library/sections") return { MediaContainer: { Directory: [{ key: "2", title: "TV", type: "show" }] } };
    if (url.pathname === "/library/sections/2/all") {
      const type = url.searchParams.get("type");
      if (type === "2") return page(shows);
      if (type === "4") return page(episodes);
    }
    return undefined;
  };
}
function chain(...responders: Array<(url: URL) => unknown>): (url: URL) => unknown {
  return (url) => {
    for (const r of responders) {
      const out = r(url);
      if (out !== undefined) return out;
    }
    return undefined;
  };
}
async function withStoredTvRows<T>(model: "plexLibraryItem" | "jellyfinLibraryItem", slug: string, n: number, fn: () => Promise<T>): Promise<T> {
  shadowPrismaModel(prisma, model, {
    ...cacheModel(model),
    count: async (args: { where?: { serverInstance?: string; mediaType?: string } } = {}) =>
      args.where?.serverInstance === slug && args.where?.mediaType === "TV" ? n : 0,
  });
  try {
    return await fn();
  } finally {
    shadowPrismaModel(prisma, model, cacheModel(model));
  }
}

test("tv-episodes holds the Plex rewrite when one server answers with no shows while it stores TV rows — the other server's episodes must not wipe its shows", async () => {
  // Server B mid-scan lists its show section empty with no error. Its [] in a
  // union kept non-empty by server A would let the whole-namespace replace
  // delete every show only B holds (the orchestrator's short-answer hold).
  settings.set("plexServerUrl", "http://10.0.0.5:32400");
  settings.set("plexAdminToken", "plex-token");
  settings.set("plexRemoteServerUrl", "http://10.0.0.9:32400");
  settings.set("plexRemoteAdminToken", "plex-token-remote");
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  plexResponder = chain(
    plexServerAnswers("http://10.0.0.5:32400",
      [{ type: "show", ratingKey: "10", title: "A", Guid: [{ id: "tmdb://500" }] }],
      [{ ratingKey: "100", grandparentRatingKey: "10", parentIndex: 1, index: 1 }]),
    plexServerAnswers("http://10.0.0.9:32400", [], []),
  );
  const res = await withStoredTvRows("plexLibraryItem", "remote", 5, () => call(tvEpisodes));
  assert.equal(res.status, 200);
  assert.deepEqual(deletesOf("tVEpisodeCache"), [], "the held server's shows must keep their episodes");
  assert.deepEqual(createsOf("tVEpisodeCacheStaging"), [], "nothing is staged for a held source");
  const body = await res.json();
  assert.deepEqual(body.skipped, ["plex"]);
  assert.ok((body.errors as string[]).some((e) => e.startsWith("Plex (Remote):") && e.includes("episode cache kept")), JSON.stringify(body.errors));
  assert.equal(res.headers.get("X-Cron-Degraded"), "plex");
});

test("tv-episodes still rewrites when the empty server stores no TV rows", async () => {
  settings.set("plexServerUrl", "http://10.0.0.5:32400");
  settings.set("plexAdminToken", "plex-token");
  settings.set("plexRemoteServerUrl", "http://10.0.0.9:32400");
  settings.set("plexRemoteAdminToken", "plex-token-remote");
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  plexResponder = chain(
    plexServerAnswers("http://10.0.0.5:32400",
      [{ type: "show", ratingKey: "10", title: "A", Guid: [{ id: "tmdb://500" }] }],
      [{ ratingKey: "100", grandparentRatingKey: "10", parentIndex: 1, index: 1 }]),
    plexServerAnswers("http://10.0.0.9:32400", [], []),
  );
  // Only the default server stores TV rows: the empty one has nothing to lose.
  const res = await withStoredTvRows("plexLibraryItem", "", 5, () => call(tvEpisodes));
  const body = await res.json();
  assert.deepEqual(body.skipped, [], JSON.stringify(body.errors));
  assert.deepEqual(deletesOf("tVEpisodeCache").map((w) => w.source), ["plex"]);
});

test("tv-episodes holds the Jellyfin rewrite when a server answers with no episodes while it stores TV rows", async () => {
  settings.set("jellyfinUrl", "http://10.0.0.6:8096");
  settings.set("jellyfinApiKey", "jf-key");
  const res = await withStoredTvRows("jellyfinLibraryItem", "", 3, () => call(tvEpisodes));
  assert.equal(res.status, 200);
  assert.deepEqual(deletesOf("tVEpisodeCache"), []);
  const body = await res.json();
  assert.deepEqual(body.skipped, ["jellyfin"]);
  assert.ok((body.errors as string[]).some((e) => e.startsWith("Jellyfin:")), JSON.stringify(body.errors));
});

test("tv-episodes gives a title the conflated-ratingKey dedupe dropped no episode rows (guardrail 37b)", async () => {
  // One Plex item answers to two tmdb ids: the dedupe keeps the lower (500)
  // and drops 501, which then has no library row — so no episodes either.
  settings.set("plexServerUrl", "http://10.0.0.5:32400");
  settings.set("plexAdminToken", "plex-token");
  plexResponder = plexServerAnswers("http://10.0.0.5:32400",
    [{ type: "show", ratingKey: "10", title: "Conflated", Guid: [{ id: "tmdb://500" }, { id: "tmdb://501" }] }],
    [{ ratingKey: "100", grandparentRatingKey: "10", parentIndex: 1, index: 1 }]);
  const res = await call(tvEpisodes);
  const body = await res.json();
  assert.deepEqual(body.skipped, [], JSON.stringify(body.errors));
  const staged = createsOf("tVEpisodeCacheStaging").flatMap((c) => c.data.map((r) => r.tmdbId));
  assert.deepEqual(staged, [500], "the dropped dedupe loser must get no TVEpisodeCache rows");
});

test("tv-episodes reports per-source counts", async () => {
  const body = await (await call(tvEpisodes)).json();
  assert.equal(body.plex, 0);
  assert.equal(body.jellyfin, 0);
  assert.deepEqual(body.errors, []);
});

test("tv-episodes: a CRON_SECRET caller always gets the synchronous answer, and has no jobs to poll", async () => {
  const asyncBody = new NextRequest("http://localhost:3000/api/sync/tv-episodes", {
    method: "POST",
    headers: { authorization: `Bearer ${CRON_SECRET}`, "content-type": "application/json" },
    body: JSON.stringify({ async: true }),
  });
  const res = await syncTvEpisodes.POST(asyncBody);
  assert.equal(res.status, 200, "never a 202: the background mode is an admin session's");
  assert.deepEqual(Object.keys(await res.json()).sort(), ["errors", "jellyfin", "plex", "skipped"]);

  const poll = new NextRequest("http://localhost:3000/api/sync/tv-episodes?job=0123456789abcdef0123456789abcdef", {
    headers: { authorization: `Bearer ${CRON_SECRET}` },
  });
  assert.equal((await syncTvEpisodes.GET(poll)).status, 403);

  const source = readFileSync(new URL("../src/app/api/sync/tv-episodes/route.ts", import.meta.url), "utf8");
  assert.match(source, /if \(actor\.trigger === "admin" && wantsBackgroundRun\(rawBody\)\) \{\s*return startLibraryJob\(actor\.userId, "tv-episodes", run\);/);
  assert.match(source, /if \(!actor \|\| actor\.trigger !== "admin"\) \{/);
});

// ── upcoming: per-media-type replace, and its deliberate empty-case divergence ─

const upcoming = ROUTES[3];

test("upcoming scopes its delete by mediaType, never wholesale", async () => {
  // A blanket delete wipes the sibling type when only one source failed.
  await call(upcoming);
  const wheres = deletesOf("upcomingCacheItem");
  assert.ok(wheres.length > 0);
  for (const w of wheres) {
    assert.ok(w && "mediaType" in w, `unscoped delete would wipe the sibling type: ${JSON.stringify(w)}`);
  }
});

test("upcoming replaces BOTH media types when both fetches succeed", async () => {
  await call(upcoming);
  assert.deepEqual(deletesOf("upcomingCacheItem").map((w) => w.mediaType).sort(), ["MOVIE", "TV"]);
});

test("a fulfilled-but-EMPTY fetch still clears that type — deliberately unlike the library sync", async () => {
  // For upcoming, an empty TMDB result is a valid "nothing upcoming" state and
  // the cache re-warms next run. The library sync's anti-wipe guard (guardrails
  // 13/28) treats 0 rows as a probable degraded fetch instead. Pinned so the
  // divergence stays a decision rather than an accident.
  await call(upcoming);
  assert.equal(deletesOf("upcomingCacheItem").length, 2);
  assert.deepEqual(createsOf("upcomingCacheItem"), [], "nothing to insert, but the clear still ran");
});

test("upcoming writes under BATCH_TX_TIMEOUT", async () => {
  await call(upcoming);
  assert.ok(txOptions.length > 0);
  assert.equal((txOptions[0] as { timeout: number }).timeout, BATCH_TX_TIMEOUT);
});

test("upcoming takes advisory lock 2007 and releases it", async () => {
  await call(upcoming);
  assert.ok(pgLockCalls.some((c) => c.op === "try" && c.lockId === 2007));
  assert.equal(pgLockCalls.filter((c) => c.op === "unlock" && c.lockId === 2007).length, 1);
});

test("a busy upcoming lock skips instead of running", async () => {
  lockAcquire = () => false;
  const res = await call(upcoming);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { skipped: true, reason: "already running" });
  assert.deepEqual(deletesOf("upcomingCacheItem"), []);
  // A skip is not a run (guardrail 7b): X-Cron-Skipped keeps it out of the ledger.
  assert.equal(res.headers.get("X-Cron-Skipped"), "1", "the busy answer must go through cronSkippedResponse");
  assert.ok(
    !opsOf("setting.upsert").some((o) => o.args === "cron:lastRun:upcoming-cache"),
    "a lock-busy skip must write no cron:lastRun:upcoming-cache row",
  );
});

test("a run that happened IS recorded in the upcoming-cache ledger (control for the busy pin)", async () => {
  await call(upcoming);
  assert.ok(opsOf("setting.upsert").some((o) => o.args === "cron:lastRun:upcoming-cache"));
});

test("a TMDB outage keeps BOTH stored upcoming lists and answers 502 — never a green run that emptied the cache", async () => {
  // The page helpers absorb failed pages and resolve [], which the route used to
  // read as "nothing upcoming": it deleted both media types, inserted nothing and
  // answered 200 with errors: 0, so /upcoming stayed empty until the next daily run.
  tmdbOk = false;
  const res = await call(upcoming);
  assert.equal(res.status, 502, "a total failure with nothing written is the 502 case");
  assert.deepEqual(deletesOf("upcomingCacheItem"), [], "neither stored list is deleted");
  const body = await res.json();
  assert.equal(body.errors, 2, "both sources count as failed");
});

test("upcoming: ONE source failing while the other wrote rows is 200 but DEGRADED — X-Cron-Degraded + `error`, the orchestrator's shape", async () => {
  // getUpcomingTV rejects (its cache read throws), movies succeed with a row.
  // Before the fix this answered a plain 200 with `errors: 1`: withCronRunRecording
  // marks a run failed only on status >= 400 or the X-Cron-Degraded header, and
  // the Run-now button's verdict is `res.ok && !data.error` — so a TV endpoint
  // failing every run recorded green while /upcoming served stale TV rows forever.
  tmdbCacheThrowOnKey = "tv:upcoming";
  tmdbUpcomingMovieResults = [
    { id: 7001, title: "Future Movie", poster_path: "/f.jpg", release_date: "2999-01-01", vote_average: 7, vote_count: 10 },
  ];

  const res = await call(upcoming);
  assert.equal(res.status, 200, "a partial failure that still wrote rows is NOT the 502 total-failure case");
  assert.equal(res.headers.get("x-cron-degraded"), "tv", "the ledger reads this header to record ok:false");
  const body = await res.json();
  assert.equal(body.errors, 1);
  assert.equal(body.movies, 1);
  assert.equal(body.tv, 0);
  assert.equal(body.error, "Sync degraded — tv failed to refresh", "the Run-now verdict reads `error`");
  // The movie half was still replaced — a degraded run is not a skipped one.
  assert.deepEqual(deletesOf("upcomingCacheItem").map((w) => w.mediaType), ["MOVIE"]);
});

test("upcoming: a TMDB endpoint failing for ONE type keeps that type's stored list and reports it degraded", async () => {
  tmdbUpcomingMovieDown = true;
  const res = await call(upcoming);
  assert.deepEqual(deletesOf("upcomingCacheItem").map((w) => w.mediaType), ["TV"], "only the type that answered is replaced");
  const body = await res.json();
  assert.equal(body.errors, 1);
  // The stub's TV list is empty, so nothing was written: the total-failure 502.
  // (With TV rows written it is the 200 + X-Cron-Degraded case pinned below.)
  assert.equal(res.status, 502);
});

test("upcoming: a clean run carries neither the degraded header nor `error`; a TOTAL failure stays 502", async () => {
  const clean = await call(upcoming);
  assert.equal(clean.status, 200);
  assert.equal(clean.headers.get("x-cron-degraded"), null);
  assert.equal("error" in (await clean.json()), false);

  // Movies reject and TV is fulfilled-but-EMPTY (the stub lists nothing upcoming),
  // so a failure happened and NOTHING was cached — the pre-existing total-failure rule.
  tmdbCacheThrowOnKey = "movies:upcoming";
  const movieFail = await call(upcoming);
  assert.equal(movieFail.status, 502, "nothing cached and a failure → the pre-existing 502");
  assert.equal(movieFail.headers.get("x-cron-degraded"), null, "502 already marks the ledger; no header on top");
});

// ── ratings ──────────────────────────────────────────────────────────────────

const ratings = ROUTES[4];

test("ratings skips cleanly when NO provider key is configured, and takes no lock", async () => {
  const res = await call(ratings);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.skipped, true);
  assert.match(body.reason, /no ratings API key/i);
  assert.deepEqual(pgLockCalls, [], "an unconfigured run must not take the lock");
});

test("the unconfigured skip STILL records the run so the dashboard timestamp updates", async () => {
  await call(ratings);
  // withCronRunRecording writes its bookkeeping row even for a legitimate no-op.
  assert.ok(opsOf("setting.upsert").some((o) => String(o.args).includes("ratings-sync")));
});

test("ratings proceeds to the lock once EITHER provider key exists", async () => {
  for (const key of ["mdblistApiKey", "omdbApiKey"]) {
    settings.clear();
    pgLockCalls = [];
    settings.set(key, "a-key");
    await call(ratings);
    assert.ok(pgLockCalls.some((c) => c.op === "try" && c.lockId === 2008), `${key} should enable the run`);
  }
});

test("a busy ratings lock skips instead of double-burning provider quota", async () => {
  settings.set("omdbApiKey", "a-key");
  lockAcquire = () => false;
  const res = await call(ratings);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { skipped: true, reason: "already running" });
  // A skip is not a run (guardrail 7b) — unlike the no-API-key skip above, which
  // is a completed no-op and IS recorded.
  assert.equal(res.headers.get("X-Cron-Skipped"), "1", "the busy answer must go through cronSkippedResponse");
  assert.ok(
    !opsOf("setting.upsert").some((o) => o.args === "cron:lastRun:ratings-sync"),
    "a lock-busy skip must write no cron:lastRun:ratings-sync row",
  );
});

test("ratings releases its lock on the happy path", async () => {
  settings.set("omdbApiKey", "a-key");
  await call(ratings);
  assert.equal(pgLockCalls.filter((c) => c.op === "unlock" && c.lockId === 2008).length, 1);
});

test("ratings never deletes anything — it is a cache WARM, not a rebuild", async () => {
  settings.set("omdbApiKey", "a-key");
  await call(ratings);
  const deletes = ops.filter((o) => o.op.endsWith(".deleteMany"));
  assert.deepEqual(deletes, [], "a warm must not clear any cache");
});

test("ratings tolerates every TMDB list failing and still reports a result", async () => {
  settings.set("omdbApiKey", "a-key");
  tmdbOk = false;
  const res = await call(ratings);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.total, 0, "every list caught its own failure and degraded to empty");
  // Nothing was warmed: that is a red run, not a green one.
  assert.notEqual(res.headers.get("x-cron-degraded"), null, "an empty TMDB pool must mark the run degraded");
  assert.equal(JSON.parse(settings.get("cron:lastRun:ratings-sync") ?? "{}").ok, false);
});

test("ratings pre-warms MDBList through the batch endpoint — one POST per type, ZERO single-item GETs, no OMDB drain", async () => {
  // The quota shape this pins: pooled titles reach MDBList as ~200-id batch
  // POSTs (/tmdb/movie/ and /tmdb/show/, no id in the path) BEFORE the
  // per-item unified pass runs, which then finds every row warm — so the old
  // cold-single-GET-per-item behavior (~1,500 calls on an expiry wave) and the
  // unpaced stale-SWR background GETs can never fire.
  settings.set("mdblistApiKey", "a-key");
  tmdbTrendingResults = [
    { id: 603, media_type: "movie", title: "The Matrix", poster_path: "/m.jpg", release_date: "1999-03-31", vote_average: 8, vote_count: 1000 },
    { id: 1399, media_type: "tv", name: "Game of Thrones", poster_path: "/g.jpg", first_air_date: "2011-04-17", vote_average: 9, vote_count: 1000 },
  ];

  const res = await call(ratings);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.total, 2);
  // Control for the degraded pin above: a pool that answered is a green run.
  assert.equal(res.headers.get("x-cron-degraded"), null);
  assert.equal(JSON.parse(settings.get("cron:lastRun:ratings-sync") ?? "{}").ok, true);

  const mdblistCalls = fetchCalls.filter((u) => u.hostname === "api.mdblist.com");
  assert.deepEqual(
    mdblistCalls.map((u) => u.pathname).sort(),
    ["/tmdb/movie/", "/tmdb/show/"],
    "exactly one batch POST per media type, and not a single per-id GET",
  );
  // The batch wrote FOUND rows (all-null ratings), so the unified pass falls
  // through toward OMDB — which, unconfigured, must contribute zero calls.
  assert.ok(!fetchCalls.some((u) => u.hostname === "www.omdbapi.com"), "no OMDB calls without an OMDB key");
  assert.ok(
    !fetchCalls.some((u) => u.hostname === "api.themoviedb.org" && u.pathname.includes("/external_ids")),
    "no external_ids resolves may fire from the warm pass",
  );
});

// ── ratings: guardrail 31a — the per-item pass bounds the UPSTREAM work ──────
// fetchUnifiedRatings' getters serve a stale row at once and DETACH its refresh,
// so `Promise.all(batch.map(fetchUnifiedRatings))` bounded only the cache reads:
// every stale row's upstream call started together, BATCH (5) or not. Twelve
// stale rows under a limit of five is what makes an unbounded fan-out fail here.

const RATINGS_BATCH = 5; // mirrors src/app/api/sync/ratings/route.ts
const STALE_TITLES = 12;
const STALE_AT = () => new Date(Date.now() - 60_000);
const FRESH_AT = () => new Date(Date.now() + 24 * 60 * 60 * 1000);

function seedCacheRow(key: string, value: unknown, expiresAt: Date): void {
  tmdbCacheRows.set(key, { key, data: JSON.stringify(value), cachedAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000), expiresAt });
}
function trendingMovies(firstId: number): void {
  tmdbTrendingResults = Array.from({ length: STALE_TITLES }, (_, i) => ({
    id: firstId + i, media_type: "movie", title: `Movie ${firstId + i}`, poster_path: "/m.jpg",
    release_date: "2001-01-01", vote_average: 7, vote_count: 100,
  }));
}

test("guardrail 31a: stale OMDB rows are refreshed through the awaited twin, so BATCH bounds the upstream calls", async () => {
  // OMDB-only instance (the finding's worst case: no MDBList key, so the batch
  // pre-warm never runs). Even ids hold a stale not-found sentinel (refresh = one
  // TMDB external_ids lookup), odd ids a stale rated row (refresh = one OMDB call
  // by the stored imdbId). One refresh is one held upstream call either way.
  settings.set("omdbApiKey", "a-key");
  trendingMovies(5000);
  for (let i = 0; i < STALE_TITLES; i++) {
    const id = 5000 + i;
    seedCacheRow(`omdb:tmdb:movie:${id}`, id % 2 === 0
      ? { _notFound: true }
      : { imdbId: `tt${id}`, imdbRating: "6.0", imdbVotes: null, rottenTomatoes: null, metacritic: null }, STALE_AT());
  }

  const res = await call(ratings);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).total, STALE_TITLES);
  assert.equal(refreshCalls, STALE_TITLES, "each stale row refreshed exactly once — no detached retry behind the awaited one");
  assert.equal(refreshInFlight, 0, "every refresh finished before the route answered (nothing detached)");
  assert.equal(refreshPeak, RATINGS_BATCH, "bounded by BATCH, and still parallel");
  assert.equal(fetchCalls.filter((u) => u.hostname === "www.omdbapi.com").length, STALE_TITLES / 2, "a rated row refreshes by its stored imdbId, a sentinel by external_ids");
});

test("guardrail 31a: stale MDBList rows the batch pre-warm could not refresh go through the awaited twin, bounded the same way", async () => {
  // MDBList configured, but its batch POST fails this run — exactly when the
  // per-item pass used to detach a single-item GET per stale row. OMDB is
  // unconfigured, so the ONLY upstream calls are the MDBList single-id GETs.
  settings.set("mdblistApiKey", "a-key");
  mdblistBatchOk = false;
  trendingMovies(6000);
  for (let i = 0; i < STALE_TITLES; i++) {
    seedCacheRow(`mdblist:tmdb:movie:${6000 + i}`, {
      imdbId: `tt${6000 + i}`, imdbRating: "6.0", imdbVotes: null, rottenTomatoes: null, rtAudienceScore: null, metacritic: null,
      traktRating: null, letterboxdRating: null, mdblistScore: null, malRating: null, rogerEbertRating: null, releasedDigital: null, trailerUrl: null,
    }, STALE_AT());
  }

  const res = await call(ratings);
  assert.equal(res.status, 200);
  assert.equal(refreshCalls, STALE_TITLES, "each stale MDBList row refreshed exactly once");
  assert.equal(refreshInFlight, 0, "every refresh finished before the route answered");
  assert.equal(refreshPeak, RATINGS_BATCH, "bounded by BATCH, and still parallel");
  assert.ok(!fetchCalls.some((u) => u.hostname === "www.omdbapi.com" || u.pathname.includes("/external_ids")), "no OMDB spend without an OMDB key");
});

test("guardrail 31a corollary: a stale OMDB row BEHIND a scored MDBList row is not refreshed — no read path ever refreshes it either", async () => {
  // fetchUnifiedRatings reads OMDB cache-only (an overlay) behind a usable MDBList
  // row, so the cron must not turn that into OMDB spend. Fresh scored MDBList rows,
  // stale OMDB rows beside them: zero upstream calls.
  settings.set("mdblistApiKey", "a-key");
  settings.set("omdbApiKey", "a-key");
  trendingMovies(7000);
  for (let i = 0; i < STALE_TITLES; i++) {
    const id = 7000 + i;
    seedCacheRow(`mdblist:tmdb:movie:${id}`, {
      imdbId: `tt${id}`, imdbRating: "8.0", imdbVotes: null, rottenTomatoes: null, rtAudienceScore: null, metacritic: null,
      traktRating: null, letterboxdRating: null, mdblistScore: null, malRating: null, rogerEbertRating: null, releasedDigital: null, trailerUrl: null,
    }, FRESH_AT());
    seedCacheRow(`omdb:tmdb:movie:${id}`, { _notFound: true }, STALE_AT());
  }

  const res = await call(ratings);
  assert.equal(res.status, 200);
  assert.equal(refreshCalls, 0, "a scored MDBList row shadows the OMDB row for every read path, so nothing refreshes it");
});

test("ratings uses a DISTINCT advisory lock from upcoming", async () => {
  // 2008 vs 2007 — sharing one would serialize two unrelated jobs.
  settings.set("omdbApiKey", "a-key");
  await call(ratings);
  const ids = [...new Set(pgLockCalls.map((c) => c.lockId))];
  assert.deepEqual(ids, [2008]);
});

test("ratings observes withAdvisoryLock's AbortSignal at every batch boundary (guardrail 41)", async () => {
  // Pinned STRUCTURALLY, like the orchestrator's windDownBefore: the abort is a
  // 30-minute real timer with no seam to shorten. Ignoring the signal lets the
  // warm keep running after lock 2008 is released, beside the next cron's copy.
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/app/api/sync/ratings/route.ts", import.meta.url), "utf8");
  assert.match(src, /withAdvisoryLock\(\s*RATINGS_SYNC_LOCK_ID,\s*async \(signal\)/, "the lock callback must take the signal");
  assert.match(src, /warmBatch\(all, signal\)/, "the signal must reach the per-item pass");
  const warm = src.slice(src.indexOf("async function warmBatch"), src.indexOf("export async function POST"));
  assert.match(warm, /for \([^)]*\) \{\s*(\/\/[^\n]*\n\s*)*if \(signal\.aborted\) break;/, "warmBatch must break on abort at the batch boundary");
  assert.match(src, /for \(const type of \["movie", "tv"\] as const\) \{\s*if \(signal\.aborted\) break;/, "the MDBList pre-warm must stop between types on abort");
  assert.ok(!/signal\.aborted\)\s*throw/.test(src), "abort must return, never throw (guardrail 41)");
});

// ── cross-route hygiene ──────────────────────────────────────────────────────

test("no sync route echoes CRON_SECRET in its response", async () => {
  for (const route of ROUTES) {
    const text = await (await call(route)).text();
    assert.ok(!text.includes(CRON_SECRET), `${route.name} leaked the cron secret`);
  }
});

test("every sync route answers JSON on both the authorized and rejected paths", async () => {
  for (const route of ROUTES) {
    for (const r of [await route.POST(req(route.path)), await call(route)]) {
      assert.match(r.headers.get("content-type") ?? "", /application\/json/, route.name);
    }
  }
});

test("no sync route source contains a console.log call (guardrail 7)", async () => {
  const { readFileSync } = await import("node:fs");
  for (const route of ROUTES) {
    const src = readFileSync(`src/app/api/sync/${route.name}/route.ts`, "utf-8");
    // The `//` in a URL scheme is not a comment: cutting the line at "https:"
    // would exempt everything after it, including a console.log.
    const code = src.split("\n").map((l) => {
      const m = /(^|[^:])\/\//.exec(l);
      return m === null ? l : l.slice(0, m.index + m[1].length);
    });
    assert.ok(!code.some((l) => /console\.log\s*\(/.test(l)), `${route.name} has a console.log`);
  }
});
