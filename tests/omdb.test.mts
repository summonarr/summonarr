// Unit tests for the OMDB client surface (src/lib/omdb.ts) BEYOND the
// quota-lockout family — tests/omdb-quota.test.mts already pins the lockout
// contracts (trips on 429/quota bodies, not on invalid-key/not-found; locked
// short-circuits; cached values served while locked; strict-< 1h expiry) plus
// the transport circuit breaker, the "a not-found writes no cache row" pin, and
// one basic Response=True parse.
// This file covers the rest of the module:
//   - getOmdbRatings response parsing: the Ratings array is consulted ONLY for
//     the "Rotten Tomatoes" source (the array's Metacritic entry is ignored —
//     metacritic comes solely from the top-level Metascore), every "N/A" and
//     every absent optional field maps to null, and the result's imdbId is the
//     CALLER's id (the body's imdbID is ignored). The wire URL is pinned
//     exactly, and the lookup is CACHE-FREE — the tmdb-keyed rows written by
//     fetchAndCacheOmdbForTmdb are the app's one OMDB cache layer; an all-null
//     Response=True body is still a found answer, never a not-found.
//   - getApiKey memoization: many calls inside the 30s window issue exactly one
//     Setting read; the window expiring re-reads; testOmdbConnection's
//     { fresh: true } bypasses the memo so a rotated key is visible immediately.
//   - fetchAndCacheOmdbForTmdb: resolves the IMDb id via TMDB external_ids
//     (bearer-authed, wire pinned) and writes ONE tmdb-keyed cache row; a
//     missing imdb_id negative-caches the tmdb key with the AGE-SCALED
//     negative TTL (24h fresh releases, 7d back-catalog) without calling OMDB; a
//     failed external_ids fetch and an OMDB transient error both map to
//     { transient: true } with NOTHING cached; a missing TMDB read token is the
//     odd one out — keyConfigured:true with NO transient flag and no cache write.
//   - getOmdbRatingsForTmdb cache-first flow: cold miss populates, warm serves
//     with zero fetches, a cached sentinel reads as found:false, concurrent
//     cold misses coalesce into ONE upstream chain (inflightCold), and a stale
//     row is served immediately while exactly one background revalidation
//     (revalidating-set dedup) refreshes it. revalidateOmdbForTmdb is the same
//     read with the refresh AWAITED, so a caller's mapLimit bounds the upstream
//     calls; under the same limit the getter's detached refreshes all overlap.
//   - testOmdbConnection: fixed tt0133093 probe, Title/"OK" fallback, HTTP and
//     Response=False throw shapes, no-key throw with zero fetches — and (LAST,
//     after deliberately tripping the module-global lockout) that the
//     connection test is exempt from the quota lockout by design.
//
// Ordering notes: the API-key memo is module-global with a 30s TTL, so tests
// that change the key bust the memo by advancing the mocked clock
// (resetApiKey). The quota lockout is also module-global — the single
// lockout-tripping test runs LAST so it cannot leak into earlier tests.
//
// No DB or network: prisma.setting / prisma.tmdbCache are shadowed in-memory
// (tests/_helpers.mts), globalThis.fetch is scripted per host, and
// dns/promises.lookup is stubbed so the safe-fetch SSRF resolver never issues
// a real lookup for www.omdbapi.com / api.themoviedb.org.
import { test, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32); // prisma.ts pulls in token-crypto
const TMDB_TOKEN = "test-tmdb-token";
process.env.TMDB_READ_TOKEN = TMDB_TOKEN; // tmdbAuth() reads this per call

// Freeze the clock BEFORE the module graph loads (imports below are DYNAMIC —
// static imports would hoist above this): lockout arithmetic, cache TTLs, and
// the 30s API-key memo all read the mocked Date.
const T0 = Date.UTC(2026, 0, 15, 12, 0, 0);
mock.timers.enable({ apis: ["Date"], now: T0 });
let clockNow = T0;
function advanceClock(ms: number): void {
  clockNow += ms;
  mock.timers.setTime(clockNow);
}
const API_KEY_TTL_MS = 30_000; // mirrors src/lib/omdb.ts
const DAY_MS = 24 * 60 * 60 * 1000;

// ── DNS stub (see tests/omdb-quota.test.mts for the rationale) ──────────────
const fakeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;
if ((dns as { lookup: unknown }).lookup !== fakeLookup) {
  throw new Error("could not stub dns.lookup — aborting before a real DNS query can leave the process");
}

// ── console capture ─────────────────────────────────────────────────────────
const warns: string[] = [];
const errors: string[] = [];
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel } = await import("./_helpers.mts");
const {
  getOmdbRatings,
  getOmdbRatingsForTmdb,
  revalidateOmdbForTmdb,
  fetchAndCacheOmdbForTmdb,
  testOmdbConnection,
  isOmdbQuotaLocked,
} = await import("../src/lib/omdb.ts");
const { mapLimit } = await import("../src/lib/concurrency.ts");

// ── prisma stubs ────────────────────────────────────────────────────────────
const DEFAULT_KEY = "test-omdb-key";
let omdbApiKeyValue: string | null = DEFAULT_KEY;
const settingReads: string[] = [];
shadowPrismaModel(prisma, "setting", {
  findUnique: async (args: { where: { key: string } }) => {
    settingReads.push(args.where.key);
    return args.where.key === "omdbApiKey" && omdbApiKeyValue !== null
      ? { key: "omdbApiKey", value: omdbApiKeyValue }
      : null;
  },
});

// Change the stored key AND advance past the 30s memo TTL so the next
// getApiKey() actually re-reads it. (testOmdbConnection's fresh read also
// rewrites the memo, so restoring the key always goes through this helper.)
function resetApiKey(value: string | null): void {
  omdbApiKeyValue = value;
  advanceClock(API_KEY_TTL_MS + 1_000);
}

type CacheRow = { key: string; data: string; cachedAt: Date; expiresAt: Date };
const cacheRows = new Map<string, CacheRow>();
const cacheUpserts: CacheRow[] = [];
shadowPrismaModel(prisma, "tmdbCache", {
  findUnique: async (args: { where: { key: string } }) => cacheRows.get(args.where.key) ?? null,
  upsert: async (args: { where: { key: string }; create: CacheRow }) => {
    cacheUpserts.push(args.create);
    cacheRows.set(args.where.key, args.create);
    return args.create;
  },
  deleteMany: async (args: { where: { key?: string } }) => {
    if (args.where.key) cacheRows.delete(args.where.key);
    return { count: 1 };
  },
});

// ── scripted fetch ──────────────────────────────────────────────────────────
type FetchCall = { url: URL; method: string; headers: Headers };
const fetchCalls: FetchCall[] = [];
let respond: (url: URL) => Response | Promise<Response> = () => {
  throw new Error("unexpected fetch — script a responder for this test");
};

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  fetchCalls.push({ url, method: init?.method ?? "GET", headers: new Headers(init?.headers) });
  return respond(url);
}) as typeof fetch;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// Route by upstream host: fetchAndCacheOmdbForTmdb talks to BOTH
// api.themoviedb.org (external_ids resolve) and www.omdbapi.com.
function route(handlers: {
  tmdb?: (url: URL) => Response | Promise<Response>;
  omdb?: (url: URL) => Response | Promise<Response>;
}): void {
  respond = (url) => {
    const handler =
      url.hostname === "api.themoviedb.org" ? handlers.tmdb :
      url.hostname === "www.omdbapi.com" ? handlers.omdb :
      undefined;
    if (!handler) throw new Error(`unexpected fetch to ${url.hostname}`);
    return handler(url);
  };
}

// Flush the microtask/macrotask queues until `cond` holds — for observing the
// fire-and-forget SWR revalidation. Bounded so a broken chain fails loudly
// instead of hanging.
async function settleUntil(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (cond()) return;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error(`condition never settled: ${what}`);
}

beforeEach(() => {
  fetchCalls.length = 0;
  cacheRows.clear();
  cacheUpserts.length = 0;
  warns.length = 0;
  errors.length = 0;
  respond = () => {
    throw new Error("unexpected fetch — script a responder for this test");
  };
});

// ── getOmdbRatings parsing ──────────────────────────────────────────────────

test("happy body: exact field mapping (caller's imdbId wins over the body's), exact wire URL, and NO cache writes (cache-free lookup)", async () => {
  route({
    omdb: () => jsonResponse({
      Response: "True",
      imdbID: "tt7654321", // deliberately different from the input — must be ignored
      imdbRating: "8.8",
      imdbVotes: "2,100,000",
      Ratings: [
        { Source: "Internet Movie Database", Value: "8.8/10" },
        { Source: "Rotten Tomatoes", Value: "87%" },
        { Source: "Metacritic", Value: "73/100" },
      ],
      Metascore: "73",
    }),
  });
  const result = await getOmdbRatings("tt0133093");
  assert.deepEqual(result, {
    imdbId: "tt0133093", // the input id, NOT the body's imdbID
    imdbRating: "8.8",
    imdbVotes: "2,100,000",
    rottenTomatoes: "87%",
    metacritic: "73/100",
  });

  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url.toString(), "https://www.omdbapi.com/?apikey=test-omdb-key&i=tt0133093");
  assert.equal(fetchCalls[0].method, "GET");

  // getOmdbRatings is deliberately CACHE-FREE: the tmdb-keyed rows written by
  // fetchAndCacheOmdbForTmdb are the app's one OMDB cache layer, so the raw
  // lookup writes nothing and a repeat call re-fetches.
  assert.equal(cacheUpserts.length, 0);
  assert.deepEqual(await getOmdbRatings("tt0133093"), result);
  assert.equal(fetchCalls.length, 2);
});

test('"N/A" and absent optional fields both map to null — an all-null result is still a FOUND answer, not a not-found', async () => {
  route({
    omdb: () => jsonResponse({
      Response: "True",
      imdbRating: "N/A",
      imdbVotes: "N/A",
      Ratings: [{ Source: "Rotten Tomatoes", Value: "N/A" }],
      Metascore: "N/A",
    }),
  });
  const allNa = await getOmdbRatings("tt0000100");
  assert.deepEqual(allNa, {
    imdbId: "tt0000100",
    imdbRating: null,
    imdbVotes: null,
    rottenTomatoes: null,
    metacritic: null,
  });
  // "OMDB knows the title but has no scores" is an authoritative non-null
  // return — the caller (fetchAndCacheOmdbForTmdb) caches it as a positive
  // tmdb-keyed row rather than a not-found sentinel.

  // Fields absent entirely (not "N/A") degrade identically.
  route({ omdb: () => jsonResponse({ Response: "True" }) });
  assert.deepEqual(await getOmdbRatings("tt0000101"), {
    imdbId: "tt0000101",
    imdbRating: null,
    imdbVotes: null,
    rottenTomatoes: null,
    metacritic: null,
  });
});

test('Ratings array extraction: only the "Rotten Tomatoes" source is read; the array\'s Metacritic entry never feeds metacritic', async () => {
  // No Ratings array at all → null.
  route({ omdb: () => jsonResponse({ Response: "True", imdbRating: "7.0" }) });
  const noArray = await getOmdbRatings("tt0000102");
  assert.equal(noArray?.rottenTomatoes, null);

  // Array present but without an RT source → null; the Metacritic ARRAY entry
  // is ignored (metacritic comes solely from the top-level Metascore field).
  route({
    omdb: () => jsonResponse({
      Response: "True",
      Ratings: [
        { Source: "Internet Movie Database", Value: "7.0/10" },
        { Source: "Metacritic", Value: "70/100" },
      ],
    }),
  });
  const noRt = await getOmdbRatings("tt0000103");
  assert.equal(noRt?.rottenTomatoes, null);
  assert.equal(noRt?.metacritic, null); // no Metascore field ⇒ null despite the array entry

  // RT among other sources → its Value is taken verbatim.
  route({
    omdb: () => jsonResponse({
      Response: "True",
      Ratings: [
        { Source: "Internet Movie Database", Value: "9.0/10" },
        { Source: "Rotten Tomatoes", Value: "93%" },
        { Source: "Metacritic", Value: "80/100" },
      ],
    }),
  });
  assert.equal((await getOmdbRatings("tt0000104"))?.rottenTomatoes, "93%");
});

// ── getApiKey memoization ───────────────────────────────────────────────────

test("getApiKey is memoized: three lookups in the 30s window issue exactly ONE Setting read; the window expiring re-reads", async () => {
  resetApiKey(DEFAULT_KEY);
  route({ omdb: () => jsonResponse({ Response: "True", imdbRating: "5.0" }) });
  const base = settingReads.length;
  await getOmdbRatings("tt0000110");
  await getOmdbRatings("tt0000111");
  await getOmdbRatings("tt0000112");
  assert.equal(settingReads.length - base, 1); // one read serves the burst

  advanceClock(API_KEY_TTL_MS + 1_000);
  await getOmdbRatings("tt0000113");
  assert.equal(settingReads.length - base, 2); // expired window → fresh read
});

// ── fetchAndCacheOmdbForTmdb ────────────────────────────────────────────────

test("fetchAndCacheOmdbForTmdb: bearer-authed TMDB external_ids resolve (wire pinned), OMDB by the resolved id, ONE tmdb-keyed cache row", async () => {
  route({
    tmdb: () => jsonResponse({ imdb_id: "tt7777777" }),
    omdb: () => jsonResponse({
      Response: "True",
      imdbRating: "8.1",
      imdbVotes: "900,000",
      Ratings: [{ Source: "Rotten Tomatoes", Value: "91%" }],
      Metascore: "77",
    }),
  });
  const expected = {
    imdbId: "tt7777777",
    imdbRating: "8.1",
    imdbVotes: "900,000",
    rottenTomatoes: "91%",
    metacritic: "77/100",
  };
  const result = await fetchAndCacheOmdbForTmdb(550, "movie", "1999-10-15");
  assert.deepEqual(result, { found: true, data: expected });

  assert.equal(fetchCalls.length, 2);
  const ext = fetchCalls[0];
  assert.equal(ext.url.toString(), "https://api.themoviedb.org/3/movie/550/external_ids");
  assert.equal(ext.headers.get("authorization"), `Bearer ${TMDB_TOKEN}`);
  assert.equal(fetchCalls[1].url.hostname, "www.omdbapi.com");
  assert.equal(fetchCalls[1].url.searchParams.get("i"), "tt7777777");

  // ONE write — the tmdb-keyed row. The imdb-keyed layer was removed: it was
  // written on every fetch but essentially never read (both layers always
  // expired together), doubling every OMDB cache write for no serving value.
  assert.deepEqual(cacheUpserts.map((u) => u.key), ["omdb:tmdb:movie:550"]);
  assert.deepEqual(JSON.parse(cacheUpserts[0].data), expected);
  assert.equal(cacheUpserts[0].expiresAt.getTime(), Date.now() + 30 * DAY_MS);
});

test("TMDB reports no imdb_id: the tmdb key gets an age-scaled not-found sentinel and OMDB is never called", async () => {
  route({ tmdb: () => jsonResponse({ imdb_id: null }) });
  const result = await fetchAndCacheOmdbForTmdb(603, "movie", "2003-05-15");
  assert.deepEqual(result, { found: false, keyConfigured: true }); // authoritative absence — no transient flag
  assert.equal(fetchCalls.length, 1); // external_ids only

  const row = cacheRows.get("omdb:tmdb:movie:603");
  assert.ok(row, "no-imdb-id must be negative-cached at the tmdb key");
  assert.deepEqual(JSON.parse(row.data), { _notFound: true });
  // Negative TTL scales with title age: a 2003 back-catalog title absent from
  // OMDB is essentially permanent, so it re-verifies weekly, not daily — the
  // daily prewarm otherwise burned one call per absent library item per day.
  assert.equal(row.expiresAt.getTime(), Date.now() + 7 * DAY_MS);
});

test("a FRESH release absent from OMDB keeps the fast 24h negative TTL (late indexing heals within a day)", async () => {
  const currentYear = new Date().getUTCFullYear(); // mocked — 2026
  route({ tmdb: () => jsonResponse({ imdb_id: null }) });
  await fetchAndCacheOmdbForTmdb(605, "movie", `${currentYear}-01-01`);
  const row = cacheRows.get("omdb:tmdb:movie:605");
  assert.ok(row);
  assert.equal(row.expiresAt.getTime(), Date.now() + DAY_MS);
});

test("a failed external_ids fetch is transient: warned, nothing cached, no OMDB call", async () => {
  route({ tmdb: () => new Response("upstream broke", { status: 500 }) });
  const result = await fetchAndCacheOmdbForTmdb(604, "tv");
  assert.deepEqual(result, { found: false, keyConfigured: true, transient: true });
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url.toString(), "https://api.themoviedb.org/3/tv/604/external_ids"); // tv path
  assert.equal(cacheUpserts.length, 0);
  assert.ok(
    warns.some((w) => w.includes("[omdb] TMDB external_ids fetch failed (500) for tv:604")),
    "the failure must be warned with the [omdb] scope",
  );
});

test("an OMDB transient error inside the chain maps to { transient: true } with NOTHING cached at either key", async () => {
  // OMDb's "Invalid API key!" latches THAT key (pinned in omdb-quota.test.mts),
  // so this runs on a key of its own and the tests below keep the default one.
  resetApiKey("key-omdb-refuses");
  try {
    route({
      tmdb: () => jsonResponse({ imdb_id: "tt0000200" }),
      omdb: () => jsonResponse({ Response: "False", Error: "Invalid API key!" }),
    });
    const result = await fetchAndCacheOmdbForTmdb(605, "movie");
    assert.deepEqual(result, { found: false, keyConfigured: true, transient: true, keyRejected: true });
    assert.equal(cacheUpserts.length, 0); // neither omdb:tt0000200 nor the tmdb key
    assert.ok(warns.some((w) => w.includes("[omdb] OMDb refused the API key")), "the swallowed throw must be said");
  } finally {
    resetApiKey(DEFAULT_KEY);
  }
});

test("only OMDb's own 'no such title' is negative-cached — an unexplained error (\"Error getting data.\") caches nothing", async () => {
  route({
    tmdb: () => jsonResponse({ imdb_id: "tt0000300" }),
    omdb: () => jsonResponse({ Response: "False", Error: "Error getting data." }),
  });
  assert.deepEqual(await fetchAndCacheOmdbForTmdb(610, "movie"), { found: false, keyConfigured: true, transient: true });
  assert.equal(cacheUpserts.length, 0, "a backend hiccup must not tombstone the title for up to a week");
  // A blank Error is no better an answer.
  route({ tmdb: () => jsonResponse({ imdb_id: "tt0000301" }), omdb: () => jsonResponse({ Response: "False" }) });
  assert.deepEqual(await fetchAndCacheOmdbForTmdb(611, "movie"), { found: false, keyConfigured: true, transient: true });
  assert.equal(cacheUpserts.length, 0);

  for (const [id, error] of [[612, "Movie not found!"], [613, "Series not found!"], [614, "Incorrect IMDb ID."]] as const) {
    route({ tmdb: () => jsonResponse({ imdb_id: `tt0000${id}` }), omdb: () => jsonResponse({ Response: "False", Error: error }) });
    assert.deepEqual(await fetchAndCacheOmdbForTmdb(id, "movie"), { found: false, keyConfigured: true }, error);
    assert.ok(cacheRows.get(`omdb:tmdb:movie:${id}`)?.data.includes("_notFound"), `${error} is an answer`);
  }
});

test("an unexplained per-title error is logged once, not once per title; other failures still name each title", async () => {
  const { resetLogDedup } = await import("../src/lib/log-dedup.ts");
  resetLogDedup();
  const before = warns.length;
  route({ omdb: () => jsonResponse({ Response: "False", Error: "Error getting data." }) });
  for (const id of ["tt0000401", "tt0000402", "tt0000403"]) await assert.rejects(getOmdbRatings(id));
  const said = warns.slice(before).filter((w) => w.includes("Error getting data."));
  assert.equal(said.length, 1);
  assert.match(said[0], /tt0000401/);
  route({ omdb: () => jsonResponse({}, 500) });
  const errorsBefore = errors.length;
  for (const id of ["tt0000404", "tt0000405"]) await assert.rejects(getOmdbRatings(id));
  assert.equal(errors.length - errorsBefore, 2);
});

test("a field of the wrong type in OMDb's answer reads as absent, never as a non-string rating", async () => {
  route({
    omdb: () => jsonResponse({
      Response: "True",
      imdbRating: 8.1,
      imdbVotes: ["many"],
      Metascore: { v: 70 },
      Ratings: [null, { Source: "Rotten Tomatoes", Value: 91 }, { Source: "Rotten Tomatoes", Value: "88%" }],
    }),
  });
  assert.deepEqual(await getOmdbRatings("tt0000315"), {
    imdbId: "tt0000315", imdbRating: null, imdbVotes: null, rottenTomatoes: null, metacritic: null,
  });
});

test("no TMDB read token: keyConfigured-only miss — NO transient flag, no fetch, no cache write", async () => {
  // The sharp edge: an unconfigured TMDB token is neither a transient failure
  // nor a cacheable absence — every call degrades per-request until the token
  // exists. deepEqual pins the exact shape (transient must be ABSENT).
  delete process.env.TMDB_READ_TOKEN;
  try {
    const result = await fetchAndCacheOmdbForTmdb(606, "movie");
    assert.deepEqual(result, { found: false, keyConfigured: true, tmdbUnconfigured: true });
    assert.equal(fetchCalls.length, 0);
    assert.equal(cacheUpserts.length, 0);
  } finally {
    process.env.TMDB_READ_TOKEN = TMDB_TOKEN;
  }
});

// ── getOmdbRatingsForTmdb cache-first flow ──────────────────────────────────

test("getOmdbRatingsForTmdb: cold miss runs the two-fetch chain, warm serves with zero fetches, a cached sentinel reads as found:false", async () => {
  route({
    tmdb: () => jsonResponse({ imdb_id: "tt0000300" }),
    omdb: () => jsonResponse({ Response: "True", imdbRating: "7.7" }),
  });
  const cold = await getOmdbRatingsForTmdb(700, "movie", "2020-01-01");
  assert.deepEqual(cold, {
    found: true,
    data: { imdbId: "tt0000300", imdbRating: "7.7", imdbVotes: null, rottenTomatoes: null, metacritic: null },
  });
  assert.equal(fetchCalls.length, 2);

  const warm = await getOmdbRatingsForTmdb(700, "movie", "2020-01-01");
  assert.deepEqual(warm, cold);
  assert.equal(fetchCalls.length, 2); // served from the tmdb-keyed row

  // A previously negative-cached tmdb id is an authoritative miss — no fetch.
  cacheRows.set("omdb:tmdb:movie:701", {
    key: "omdb:tmdb:movie:701",
    data: JSON.stringify({ _notFound: true }),
    cachedAt: new Date(),
    expiresAt: new Date(Date.now() + 60_000),
  });
  assert.deepEqual(await getOmdbRatingsForTmdb(701, "movie"), { found: false, keyConfigured: true });
  assert.equal(fetchCalls.length, 2);
});

test("concurrent cold misses for one tmdb id coalesce into a single upstream chain (inflightCold)", async () => {
  route({
    tmdb: () => jsonResponse({ imdb_id: "tt0000400" }),
    omdb: () => jsonResponse({ Response: "True", imdbRating: "6.6" }),
  });
  const p1 = getOmdbRatingsForTmdb(710, "movie");
  const p2 = getOmdbRatingsForTmdb(710, "movie");
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual(r1, r2);
  assert.equal(r1.found, true);
  assert.equal(fetchCalls.length, 2); // one TMDB + one OMDB — not four
});

test("a stale row is served to every concurrent reader immediately while exactly ONE background revalidation refreshes it", async () => {
  const oldData = { imdbId: "tt0000500", imdbRating: "5.5", imdbVotes: null, rottenTomatoes: null, metacritic: null };
  cacheRows.set("omdb:tmdb:movie:720", {
    key: "omdb:tmdb:movie:720",
    data: JSON.stringify(oldData),
    cachedAt: new Date(Date.now() - DAY_MS),
    expiresAt: new Date(Date.now() - 1_000), // expired ⇒ stale
  });
  route({
    tmdb: () => jsonResponse({ imdb_id: "tt0000500" }),
    omdb: () => jsonResponse({ Response: "True", imdbRating: "9.9" }),
  });

  // Two concurrent stale readers: both get the OLD value without waiting.
  const [r1, r2] = await Promise.all([
    getOmdbRatingsForTmdb(720, "movie"),
    getOmdbRatingsForTmdb(720, "movie"),
  ]);
  assert.deepEqual(r1, { found: true, data: oldData });
  assert.deepEqual(r2, r1);

  // The revalidating-set dedup means ONE background chain, not two — and the
  // stale row's own stored imdbId spares the refresh its TMDB external_ids
  // resolve, so the whole revalidation is a single OMDB call.
  await settleUntil(
    () => cacheRows.get("omdb:tmdb:movie:720")?.data.includes('"9.9"') === true,
    "background revalidation writes the fresh row",
  );
  assert.equal(fetchCalls.length, 1); // one OMDB, zero TMDB
  assert.ok(
    !fetchCalls.some((c) => c.url.hostname === "api.themoviedb.org"),
    "an SWR refresh from a found-shape row must not re-resolve the imdbId",
  );

  // The refreshed row now serves fresh — still no extra fetch.
  const after = await getOmdbRatingsForTmdb(720, "movie");
  assert.deepEqual(after, {
    found: true,
    data: { imdbId: "tt0000500", imdbRating: "9.9", imdbVotes: null, rottenTomatoes: null, metacritic: null },
  });
  assert.equal(fetchCalls.length, 1);
});

test("revalidateOmdbForTmdb AWAITS each refresh, so a caller's limit bounds the upstream calls — the getter's detached refresh escapes any limit", async () => {
  // Eight stale not-found sentinels. Each refresh is exactly one TMDB
  // external_ids call (answered with no imdb_id, so no OMDB call follows),
  // held open for a moment so overlapping calls are observable.
  const ids = [800, 801, 802, 803, 804, 805, 806, 807];
  const seedStaleSentinels = () => {
    for (const id of ids) {
      cacheRows.set(`omdb:tmdb:movie:${id}`, {
        key: `omdb:tmdb:movie:${id}`,
        data: JSON.stringify({ _notFound: true }),
        cachedAt: new Date(Date.now() - DAY_MS),
        expiresAt: new Date(Date.now() - 1_000),
      });
    }
  };
  let inFlight = 0;
  let peak = 0;
  route({
    tmdb: async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight--;
      return jsonResponse({ imdb_id: null });
    },
  });

  // Awaited: the limit holds, and every refresh has landed by the time the
  // batch resolves. No settling needed.
  seedStaleSentinels();
  await mapLimit(ids, 2, (id) => revalidateOmdbForTmdb(id, "movie", "2000-01-01"));
  assert.equal(peak, 2, "never more upstream calls than the caller's limit");
  assert.equal(fetchCalls.length, ids.length, "one refresh per stale row");
  assert.equal(inFlight, 0, "every refresh finished before the batch resolved");
  for (const id of ids) {
    const row = cacheRows.get(`omdb:tmdb:movie:${id}`);
    assert.ok(row && row.expiresAt.getTime() > Date.now(), `row ${id} was re-stamped before the batch resolved`);
  }

  // The getter under the SAME limit serves each stale row and detaches its
  // refresh, so all eight start together. That is why a batch caller must not
  // use it, and it shows the harness can see an unbounded fan-out at all.
  fetchCalls.length = 0;
  peak = 0;
  seedStaleSentinels();
  await mapLimit(ids, 2, (id) => getOmdbRatingsForTmdb(id, "movie", "2000-01-01"));
  for (let i = 0; i < 200 && !(fetchCalls.length === ids.length && inFlight === 0); i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(fetchCalls.length, ids.length);
  assert.equal(peak, ids.length, "the detached refreshes all overlapped");
});

test("a stale hinted imdbId that OMDB no longer knows re-resolves live ONCE and heals to the remapped id", async () => {
  // The remap self-heal: a caller-supplied (or stored) id skips the TMDB
  // resolve, but when OMDB answers an authoritative not-found for it, one live
  // re-resolve runs before anything is negative-cached — otherwise a rare
  // imdb-id remap (or a corrupt stored id) tombstones the title for 24h.
  route({
    tmdb: () => jsonResponse({ imdb_id: "tt0000NEW" }),
    omdb: (url) =>
      url.searchParams.get("i") === "tt0000NEW"
        ? jsonResponse({ Response: "True", imdbRating: "8.1" })
        : jsonResponse({ Response: "False", Error: "Incorrect IMDb ID." }),
  });

  const r = await fetchAndCacheOmdbForTmdb(760, "movie", null, "tt0000OLD");
  assert.equal(r.found, true);
  assert.equal(r.found && r.data.imdbId, "tt0000NEW");
  // Chain: OMDB(old id, miss) → TMDB re-resolve → OMDB(new id, hit) = 3 calls,
  // exactly one of them the external_ids resolve.
  assert.equal(fetchCalls.length, 3);
  assert.equal(fetchCalls.filter((c) => c.url.hostname === "api.themoviedb.org").length, 1);
  const row = JSON.parse(cacheRows.get("omdb:tmdb:movie:760")!.data) as { imdbId: string };
  assert.equal(row.imdbId, "tt0000NEW");
});

test("no OMDB key on a cold miss: keyConfigured:false and bare getOmdbRatings degrades to null — zero fetches either way", async () => {
  resetApiKey(null);
  assert.deepEqual(await getOmdbRatingsForTmdb(730, "movie"), { found: false, keyConfigured: false });
  assert.equal(await getOmdbRatings("tt0000600"), null);
  assert.equal(fetchCalls.length, 0);
  resetApiKey(DEFAULT_KEY);
});

// ── testOmdbConnection ──────────────────────────────────────────────────────

test("testOmdbConnection: { fresh: true } bypasses the key memo (a rotated key is used immediately), probes tt0133093, and maps every failure shape", async () => {
  // Warm the memo with the default key first…
  resetApiKey(DEFAULT_KEY);
  route({ omdb: () => jsonResponse({ Response: "True", imdbRating: "1.0" }) });
  await getOmdbRatings("tt0000700");

  // …then rotate the stored key WITHOUT advancing the clock: the fresh read
  // must see the new value even though the memo still holds the old one.
  omdbApiKeyValue = "rotated-key";
  route({ omdb: () => jsonResponse({ Response: "True", Title: "The Matrix" }) });
  assert.equal(await testOmdbConnection(), "The Matrix");
  const probe = fetchCalls[fetchCalls.length - 1];
  assert.ok(probe);
  assert.equal(probe.url.searchParams.get("apikey"), "rotated-key");
  assert.equal(probe.url.searchParams.get("i"), "tt0133093"); // the fixed probe title

  // Response=True without a Title falls back to "OK".
  route({ omdb: () => jsonResponse({ Response: "True" }) });
  assert.equal(await testOmdbConnection(), "OK");

  // Non-2xx → HTTP-status throw.
  route({ omdb: () => new Response("down", { status: 503 }) });
  await assert.rejects(() => testOmdbConnection(), /OMDB returned HTTP 503/);

  // Response=False → the body's Error string, or the fixed fallback without one.
  route({ omdb: () => jsonResponse({ Response: "False", Error: "Invalid API key!" }) });
  await assert.rejects(() => testOmdbConnection(), /Invalid API key!/);
  route({ omdb: () => jsonResponse({ Response: "False" }) });
  await assert.rejects(() => testOmdbConnection(), /OMDB API key invalid/);

  // No key configured → throws before any fetch.
  omdbApiKeyValue = null;
  const before = fetchCalls.length;
  await assert.rejects(() => testOmdbConnection(), /No OMDB API key configured/);
  assert.equal(fetchCalls.length, before);

  resetApiKey(DEFAULT_KEY); // the fresh read memoized null — restore properly
});

// LAST on purpose: trips the module-global quota lockout, which would
// short-circuit every OMDB call in tests that ran after it.
test("the quota lockout does NOT gate testOmdbConnection — an admin can verify a recovered key mid-suspension", async () => {
  route({ omdb: () => new Response("rate limited", { status: 429 }) });
  await assert.rejects(() => getOmdbRatings("tt0000800"), /429/);
  assert.equal(isOmdbQuotaLocked(), true);
  assert.ok(
    warns.some((w) => w.includes("[omdb] Quota lockout tripped")),
    "the trip must warn with the [omdb] scope",
  );

  const before = fetchCalls.length;
  route({ omdb: () => jsonResponse({ Response: "True", Title: "Blade Runner" }) });
  assert.equal(await testOmdbConnection(), "Blade Runner");
  assert.equal(fetchCalls.length, before + 1); // the probe went out while locked
  assert.equal(isOmdbQuotaLocked(), true); // and the lockout itself is untouched
});
