// Unit tests for the TMDB orchestration layer (src/lib/tmdb.ts) — the module
// every discovery grid, search box, and detail page funnels through. Sibling
// files own the layers around it, and this file deliberately does NOT re-test
// them: tests/tmdb-cache.test.mts owns getCache/setCache/TTL-registry
// semantics, tests/tmdb-cache-ttl.test.mts owns libraryDetailsTtl,
// tests/tmdb-auth.test.mts owns bearer-header shaping, tests/tmdb-types.test.mts
// owns posterUrl/backdropUrl/stillUrl/languageName, tests/tmdb-core-sync.test.mts
// owns the TmdbMediaCore writers, tests/concurrency.test.mts owns
// mapLimit/settleLimit internals, and tests/request-meta.test.mts already pins
// verifyTmdbMedia's live wire shape (404→null, no-title→null) through
// resolveMediaMeta. What THIS file pins is the module's own orchestration:
//
//  - coalesce(): concurrent same-key callers share ONE execution (same array
//    instance back), different keys don't, a settled key re-executes (in-flight
//    dedup only, not memoization), and a rejected factory doesn't poison the
//    key for the next caller;
//  - list helpers end-to-end (getTrending 5 pages, getTopRatedMovies 20 pages,
//    getUpcomingTV 10 discover pages): cache-first (seeded row ⇒ zero fetches),
//    cold fan-out wire shape (exact path, page set, v4 bearer header),
//    media_type routing + person/zero-id filtering + first-wins dedup, the
//    min-vote gate on top_rated, the today-anchored first_air_date filter on
//    upcoming TV, cache write under the fixed list key with TTL.DISCOVER, and
//    the every-page-fulfilled gate: a partial fan-out is SERVED but NOT cached
//    (trakt.ts applies the same gate), an all-empty result is not
//    cached, and two concurrent cold callers share one fan-out;
//  - searchMulti: trim + lowercase cache keying, query encoding round-trip
//    (& ? : survive as one param), include_adult=false, person/junk-id
//    filtering, empty query short-circuit, empty result never negative-cached;
//  - details paths: the `movie:<id>:details` / `tv:<id>:details` key shapes and
//    that the stored blob is the NORMALIZED TmdbMedia (mediaType present) —
//    plus the c472788 self-heal: a poisoned raw-snake_case row (no mediaType,
//    written by the pre-split getMovieReleaseInfo) is treated as a MISS and
//    overwritten; US certification is extracted and kept; official-YouTube
//    trailer selection; credits sliced to 12 under `:credits`; suggestions
//    (recommendations-then-similar so the cap starves the weaker /similar
//    source, self/no-poster dropped) under `:suggestions:v3` — the standalone
//    getMovieSuggestions two-fetch path pins the same order and key, and both
//    writers must agree on the STORED width (SUGGESTIONS_CACHE_MAX) too, since
//    the For You engine reads the wide list the rails only slice 18 items from;
//    a fresh cached row is served with zero fetches and zero
//    rewrites; object-form keyword rows are migrated and re-persisted; a TV row
//    without `seasons` is busted (tmdbCache.delete) and re-fetched with the
//    specials/placeholder seasons filtered out;
//  - discover pages: sanitizeDiscoverFilters (junk sort → popularity.desc,
//    non-digit ids dropped, minRating clamped to 0..10, year bounds 1888..2100,
//    watchRegion uppercased) feeding BOTH the outbound params and the exact
//    discoverKey cache key, movie vs tv date-param families, totalPages capped
//    at 500;
//  - degradation: no TMDB_READ_TOKEN ⇒ list helpers return [] with zero
//    fetches and cache nothing, while searchMulti propagates the error (pinned
//    as CURRENT behavior); a dropped connection in the shapes the transport
//    really raises (ECONNRESET, "socket hang up", undici's "other side
//    closed", a body torn mid-read) is retried twice after safe-fetch wraps it
//    in a SafeFetchError, a gateway 502–504 is retried, and a plain network
//    failure or a 404 surfaces after exactly one attempt;
//  - a 200 page without a `results` array degrades to an empty page (served,
//    never cached as the whole list), and an undated title stores null dates;
//  - a lazy in-place upgrade of a cached details row keeps the row's expiry,
//    and TMDB's IMDb id is kept on the details path (a ratings source with no
//    id never erases it);
//  - "today" for the upcoming lists is the shared Upcoming cutoff
//    (upcomingCutoffDate), not the bare UTC date.
//
// No DB or network: prisma.tmdbCache / setting / tmdbMediaCore / $transaction
// are shadowed in-memory (tests/_helpers.mts; setting.findUnique → null keeps
// the MDBList/OMDB ratings tiers key-less so fetchUnifiedRatings degrades
// without touching the wire), globalThis.fetch is scripted per URL, and
// dns/promises.lookup is stubbed so safe-fetch's SSRF resolver never issues a
// real lookup for api.themoviedb.org.
import { test, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32); // prisma.ts pulls in token-crypto
process.env.TMDB_READ_TOKEN = "test-tmdb-read-token"; // tmdbAuth() reads this at call time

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

// Dynamic imports so the stubs above genuinely precede the module-graph load
// (static imports would hoist — the poster-cache.test pattern).
const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel, shadowPrismaClientMethod } = await import("./_helpers.mts");
const {
  getTrending,
  getTopRatedMovies,
  getUpcomingTV,
  getUpcomingMovies,
  searchMulti,
  getMovieDetails,
  getTVDetails,
  getMovieSuggestions,
  discoverMoviesPage,
  discoverTVPage,
  getSuggestionsResult,
  isTmdbNotFound,
  TmdbHttpError,
  verifyTmdbMedia,
  verifyTmdbMediaResult,
  getPopularMoviesPage,
  getMovieGenres,
  getWatchProviders,
  getDetailsWithoutRatings,
  __resetTmdbBackoffsForTests,
} = await import("../src/lib/tmdb.ts");
const { resolvePopularTitles } = await import("../src/lib/popular-titles.ts");
const { upcomingCutoffDate } = await import("../src/lib/format-release-date.ts");

// ── prisma stubs ────────────────────────────────────────────────────────────
type CacheRow = { key: string; data: string; cachedAt: Date; expiresAt: Date };
type UpsertArgs = { where: { key: string }; create: CacheRow };

const cacheRows = new Map<string, CacheRow>();
const cacheUpserts: CacheRow[] = [];
const cacheDeletes: string[] = [];
// Every key a point read asked for (the ratings tiers read theirs this way).
const cacheReadKeys: string[] = [];
shadowPrismaModel(prisma, "tmdbCache", {
  findUnique: async (args: { where: { key: string } }): Promise<CacheRow | null> => {
    cacheReadKeys.push(args.where.key);
    return cacheRows.get(args.where.key) ?? null;
  },
  upsert: async (args: UpsertArgs): Promise<CacheRow> => {
    cacheUpserts.push(args.create);
    cacheRows.set(args.where.key, args.create);
    return args.create;
  },
  // getCache's lazy expiry cleanup — never triggered here (no expired seeds),
  // but must not explode if a future test adds one.
  deleteMany: async (): Promise<{ count: number }> => ({ count: 0 }),
  // getTVDetails busts seasons-less rows through a point delete.
  delete: async (args: { where: { key: string } }): Promise<{ key: string }> => {
    cacheDeletes.push(args.where.key);
    cacheRows.delete(args.where.key);
    return { key: args.where.key };
  },
});

// No MDBList/OMDB API keys configured, ever: the ratings tiers inside the
// details paths short-circuit at getApiKey() and never reach the network.
shadowPrismaModel(prisma, "setting", {
  findUnique: async (): Promise<null> => null,
});

// The fire-and-forget TmdbMediaCore sync — its internals are owned by
// tests/tmdb-core-sync.test.mts; here we only record that the helpers drive it.
const coreUpserts: { tmdbId: number; mediaType: string }[] = [];
shadowPrismaModel(prisma, "tmdbMediaCore", {
  upsert: async (args: { where: { tmdbId_mediaType: { tmdbId: number; mediaType: string } } }) => {
    coreUpserts.push(args.where.tmdbId_mediaType);
    return args;
  },
  updateMany: async () => ({ count: 0 }),
  // resolvePopularTitles' fresh-core read: no core rows, so every title is read
  // as details.
  findMany: async () => [],
});
shadowPrismaClientMethod(prisma, "$transaction", async (ops: unknown): Promise<unknown> =>
  Array.isArray(ops) ? Promise.all(ops) : (ops as (tx: unknown) => unknown)(prisma),
);

// ── scripted fetch ──────────────────────────────────────────────────────────
// Keyed on URL + call index so per-page scripting (page 3 failing) and
// per-attempt scripting (socket error twice, then success) are both possible.
type FetchCall = { url: URL; headers: Headers };
const fetchCalls: FetchCall[] = [];
let respond: (url: URL, callIndex: number) => Response | Promise<Response> = () => {
  throw new Error("unexpected fetch — script a responder for this test");
};

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  fetchCalls.push({ url, headers: new Headers(init?.headers) });
  return respond(url, fetchCalls.length - 1);
}) as typeof fetch;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function pageOf(results: unknown[], total_pages = 1) {
  return { results, total_pages, total_results: results.length };
}

// Raw TMDB row factories — the minimal list-item shape plus overrides.
function rawMovie(id: number, title: string, over: Record<string, unknown> = {}) {
  return {
    id, title, overview: `${title} overview`,
    poster_path: `/p${id}.jpg`, backdrop_path: `/b${id}.jpg`,
    release_date: "2021-10-22", vote_average: 7.8, vote_count: 1200,
    ...over,
  };
}
function rawTV(id: number, name: string, over: Record<string, unknown> = {}) {
  return {
    id, name, overview: `${name} overview`,
    poster_path: `/p${id}.jpg`, backdrop_path: `/b${id}.jpg`,
    first_air_date: "2019-04-01", vote_average: 8.1, vote_count: 900,
    ...over,
  };
}

function seedCache(key: string, value: unknown, expiresInMs = 60 * 60 * 1000): CacheRow {
  const row = {
    key,
    data: JSON.stringify(value),
    cachedAt: new Date(Date.now() - 1000),
    expiresAt: new Date(Date.now() + expiresInMs),
  };
  cacheRows.set(key, row);
  return row;
}

function upsertFor(key: string): CacheRow | undefined {
  return cacheUpserts.find((u) => u.key === key);
}

const HOUR_MS = 3600 * 1000;

beforeEach(() => {
  process.env.TMDB_READ_TOKEN = "test-tmdb-read-token";
  __resetTmdbBackoffsForTests();
  cacheRows.clear();
  cacheUpserts.length = 0;
  cacheDeletes.length = 0;
  cacheReadKeys.length = 0;
  coreUpserts.length = 0;
  fetchCalls.length = 0;
  warns.length = 0;
  errors.length = 0;
  respond = () => {
    throw new Error("unexpected fetch — script a responder for this test");
  };
});

// ── coalesce: in-flight request dedup ───────────────────────────────────────
// coalesce() is module-private; searchMulti (one fetch per execution, a fresh
// key per distinct query) is the cheapest exported window onto it.

test("coalesce: concurrent same-key callers share ONE execution and get the same array instance", async () => {
  respond = () => jsonResponse(pageOf([{ ...rawMovie(101, "Shared"), media_type: "movie" }]));
  const [a, b] = await Promise.all([
    searchMulti("coalesce shared"),
    searchMulti("coalesce shared"),
  ]);
  assert.equal(fetchCalls.length, 1); // one upstream fetch for two callers
  assert.equal(a, b); // strict identity — literally the same execution's result
  assert.equal(a[0].id, 101);
});

test("coalesce: different keys run independently", async () => {
  respond = () => jsonResponse(pageOf([{ ...rawMovie(102, "Either"), media_type: "movie" }]));
  const [a, b] = await Promise.all([searchMulti("alpha query"), searchMulti("beta query")]);
  assert.equal(fetchCalls.length, 2); // no cross-key sharing
  assert.notEqual(a, b); // distinct executions, distinct arrays
});

test("coalesce: a settled key re-executes — in-flight dedup only, not memoization", async () => {
  respond = () => jsonResponse(pageOf([{ ...rawMovie(103, "Rerun"), media_type: "movie" }]));
  const first = await searchMulti("rerun query");
  assert.equal(fetchCalls.length, 1);
  // Remove the cache write so only a leaked in-flight entry could dedupe.
  cacheRows.clear();
  const second = await searchMulti("rerun query");
  assert.equal(fetchCalls.length, 2); // the inflight map entry was cleared on settle
  assert.notEqual(first, second);
  assert.deepEqual(first, second);
});

test("coalesce: a rejected execution doesn't poison the key — the next caller retries", async () => {
  respond = () => jsonResponse({ error: "boom" }, 500);
  // searchMulti has no catch: the upstream failure propagates (current behavior).
  await assert.rejects(() => searchMulti("phoenix query"), /TMDB \/search\/multi failed: 500/);
  assert.equal(fetchCalls.length, 1); // a non-socket failure is not retried
  respond = () => jsonResponse(pageOf([{ ...rawMovie(104, "Risen"), media_type: "movie" }]));
  const result = await searchMulti("phoenix query");
  assert.equal(fetchCalls.length, 2); // fresh execution, not the stored rejection
  assert.deepEqual(result.map((m) => m.id), [104]);
});

// ── searchMulti ─────────────────────────────────────────────────────────────

test("search wire shape: trimmed query round-trips encoding as ONE param; adult filter; lowercased cache key", async () => {
  respond = () => jsonResponse(pageOf([{ ...rawMovie(550, "Fight Club"), media_type: "movie" }]));
  await searchMulti("  Dune: Part Two & Friends?  ");
  assert.equal(fetchCalls.length, 1);
  const call = fetchCalls[0];
  assert.equal(call.url.origin + call.url.pathname, "https://api.themoviedb.org/3/search/multi");
  // Decoded round-trip returns the exact trimmed query — & ? : never split the param…
  assert.equal(call.url.searchParams.get("query"), "Dune: Part Two & Friends?");
  // …because the raw URL carries the & percent-encoded.
  assert.ok(call.url.search.includes("%26"), "the & must be percent-encoded on the wire");
  assert.equal(call.url.searchParams.get("include_adult"), "false");
  assert.equal(call.headers.get("authorization"), "Bearer test-tmdb-read-token");
  // The cache key is the trimmed, LOWERCASED query.
  assert.equal(cacheUpserts.length, 1);
  assert.equal(cacheUpserts[0].key, "search:dune: part two & friends?");
});

test("search routing: person rows and non-positive ids are dropped; movie/tv normalize to the exact TmdbMedia skeleton", async () => {
  respond = () =>
    jsonResponse(pageOf([
      { id: 5001, name: "Some Person", media_type: "person" },
      { ...rawMovie(0, "Zero Id"), media_type: "movie" },
      { ...rawMovie(601, "Valid Movie"), media_type: "movie" },
      { ...rawTV(602, "Valid Show"), media_type: "tv" },
    ]));
  const result = await searchMulti("routing query");
  assert.deepEqual(
    result.map((m) => [m.id, m.mediaType, m.title]),
    [[601, "movie", "Valid Movie"], [602, "tv", "Valid Show"]],
  );
  // Full skeleton pin for one of each — list items carry exactly these fields.
  assert.deepEqual(result[0], {
    id: 601, mediaType: "movie", title: "Valid Movie", overview: "Valid Movie overview",
    posterPath: "/p601.jpg", backdropPath: "/b601.jpg",
    releaseDate: "2021-10-22", releaseYear: "2021", voteAverage: 7.8, voteCount: 1200,
  });
  assert.deepEqual(result[1], {
    id: 602, mediaType: "tv", title: "Valid Show", overview: "Valid Show overview",
    posterPath: "/p602.jpg", backdropPath: "/b602.jpg",
    releaseDate: "2019-04-01", releaseYear: "2019", voteAverage: 8.1, voteCount: 900,
  });
});

test("search: an empty result is returned but never negative-cached — the next call re-fetches", async () => {
  respond = () => jsonResponse(pageOf([]));
  assert.deepEqual(await searchMulti("nothing here"), []);
  assert.equal(cacheUpserts.length, 0);
  assert.deepEqual(await searchMulti("nothing here"), []);
  assert.equal(fetchCalls.length, 2); // no negative cache to serve from
});

test("search: an empty/whitespace query short-circuits to [] without touching the network", async () => {
  assert.deepEqual(await searchMulti(""), []);
  assert.deepEqual(await searchMulti("   "), []);
  assert.equal(fetchCalls.length, 0);
});

test("search: a seeded cache row is served with zero fetches, matched case-insensitively", async () => {
  const cached = [{
    id: 42, mediaType: "movie", title: "Cached", overview: "",
    posterPath: null, backdropPath: null, releaseDate: null, releaseYear: null,
    voteAverage: 0, voteCount: 0,
  }];
  seedCache("search:cached query", cached);
  const result = await searchMulti("  CACHED Query "); // trims + lowercases onto the same key
  assert.deepEqual(result, cached);
  assert.equal(fetchCalls.length, 0);
});

// ── getTrending: the 5-page list-helper fan-out ─────────────────────────────

test("trending: a seeded list cache row is served with zero fetches", async () => {
  const cached = [{
    id: 9, mediaType: "tv", title: "From Cache", overview: "",
    posterPath: null, backdropPath: null, releaseDate: null, releaseYear: null,
    voteAverage: 0, voteCount: 0,
  }];
  seedCache("trending:week", cached);
  assert.deepEqual(await getTrending(), cached);
  assert.equal(fetchCalls.length, 0);
});

test("trending cold: 5-page fan-out wire shape, media_type routing, first-wins dedup, DISCOVER-TTL cache write, core sync", async () => {
  respond = (url) => {
    const p = url.searchParams.get("page");
    if (p === "1") {
      return jsonResponse(pageOf([
        { ...rawMovie(11, "Movie One"), media_type: "movie" },
        { id: 5001, name: "A Person", media_type: "person" },
        { ...rawTV(12, "Show One"), media_type: "tv" },
      ], 5));
    }
    if (p === "2") {
      return jsonResponse(pageOf([
        { ...rawMovie(11, "Movie One Dup"), media_type: "movie" }, // dup id — page 1 wins
        { ...rawMovie(0, "Zero Id"), media_type: "movie" },
        { ...rawMovie(13, "Movie Two"), media_type: "movie" },
      ], 5));
    }
    return jsonResponse(pageOf([], 5));
  };
  const before = Date.now();
  const result = await getTrending();
  const after = Date.now();

  assert.equal(fetchCalls.length, 5);
  for (const c of fetchCalls) {
    assert.equal(c.url.origin + c.url.pathname, "https://api.themoviedb.org/3/trending/all/week");
    assert.equal(c.headers.get("authorization"), "Bearer test-tmdb-read-token");
  }
  assert.deepEqual(
    fetchCalls.map((c) => Number(c.url.searchParams.get("page"))).sort((a, b) => a - b),
    [1, 2, 3, 4, 5],
  );
  assert.deepEqual(
    result.map((m) => [m.id, m.mediaType]),
    [[11, "movie"], [12, "tv"], [13, "movie"]],
  );
  assert.equal(result[0].title, "Movie One"); // dedup is first-wins, in page order

  // Cache write: the fixed list key, the exact result, expiry = now + TTL.DISCOVER (12h).
  const upsert = upsertFor("trending:week");
  assert.ok(upsert, "an all-fulfilled non-empty fan-out must be cached");
  assert.deepEqual(JSON.parse(upsert.data), result);
  assert.ok(
    upsert.expiresAt.getTime() >= before + 12 * HOUR_MS &&
      upsert.expiresAt.getTime() <= after + 12 * HOUR_MS,
    "list rows use TTL.DISCOVER",
  );

  // The fire-and-forget TmdbMediaCore sync was driven with the same items.
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(coreUpserts.map((u) => u.tmdbId).sort((a, b) => a - b), [11, 12, 13]);
  assert.equal(errors.length, 0); // silent success (guardrail 7)
});

test("trending: two concurrent cold callers coalesce into ONE 5-page fan-out", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  try {
    respond = async () => {
      await gate; // hold every page open until both callers have registered
      return jsonResponse(pageOf([{ ...rawMovie(21, "Gated"), media_type: "movie" }], 5));
    };
    const p1 = getTrending();
    const p2 = getTrending();
    await Promise.resolve();
    release();
    const [a, b] = await Promise.all([p1, p2]);
    assert.equal(fetchCalls.length, 5); // ONE fan-out, not ten fetches
    assert.equal(a, b); // both callers got the same execution's array
  } finally {
    release(); // never leave the shared "trending:week" key stuck in-flight
  }
});

test("trending: a failed page is dropped and the partial result is SERVED but NOT cached", async () => {
  respond = (url) => {
    const p = Number(url.searchParams.get("page"));
    if (p === 3) return jsonResponse({ error: "upstream boom" }, 500);
    return jsonResponse(pageOf([{ ...rawMovie(30 + p, `Page ${p}`), media_type: "movie" }], 5));
  };
  const result = await getTrending();
  assert.equal(fetchCalls.length, 5); // every page was attempted
  assert.deepEqual(result.map((m) => m.id).sort((a, b) => a - b), [31, 32, 34, 35]);
  // The every-page-fulfilled gate: caching a truncated list for 12h would pin
  // the degradation — the next request must re-fetch instead.
  assert.equal(upsertFor("trending:week"), undefined);
});

test("trending: a 200 page with no `results` array degrades to an empty page — served, not cached as the whole list", async () => {
  respond = (url) => {
    const p = Number(url.searchParams.get("page"));
    if (p === 2) return jsonResponse({ page: 2 }); // no results key at all
    return jsonResponse(pageOf([{ ...rawMovie(40 + p, `Page ${p}`), media_type: "movie" }], 5));
  };
  const result = await getTrending();
  assert.deepEqual(result.map((m) => m.id).sort((a, b) => a - b), [41, 43, 44, 45]);
  assert.equal(upsertFor("trending:week"), undefined, "a malformed page makes the list incomplete");
});

// settleLimit swallows every page's rejection, so a revoked token read as an
// empty list with no server-side trace. One warning per change of reason.
test("trending: a fan-out where EVERY page fails warns once per reason, backs off for a minute, and warns again after a recovery", async () => {
  const { resetLogDedup } = await import("../src/lib/log-dedup.ts");
  resetLogDedup();
  mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  try {
    respond = () => jsonResponse({ status_message: "Invalid API key" }, 401);
    assert.deepEqual(await getTrending(), []);
    const failed = warns.filter((w) => w.includes("[tmdb] every page of /trending/all/week failed"));
    assert.equal(failed.length, 1, "one warning for the outage");
    // Inside the backoff the list is not asked for at all: an outage used to
    // cost every render the whole fan-out again.
    fetchCalls.length = 0;
    assert.deepEqual(await getTrending(), []);
    assert.equal(fetchCalls.length, 0, "no page is fetched during the backoff");
    mock.timers.tick(60_000);
    await getTrending();
    assert.equal(fetchCalls.length, 5, "the backoff lapses after a minute");
    assert.equal(warns.filter((w) => w.includes("every page of /trending/all/week")).length, 1, "the unchanged outage is not repeated");
    // One page answering clears it (and sets no backoff), so the next outage is reported again.
    mock.timers.tick(60_000);
    respond = (url) => Number(url.searchParams.get("page")) === 1
      ? jsonResponse(pageOf([{ ...rawMovie(51, "Back"), media_type: "movie" }], 5))
      : jsonResponse({ status_message: "Invalid API key" }, 401);
    await getTrending();
    respond = () => jsonResponse({ status_message: "Invalid API key" }, 401);
    await getTrending();
    assert.equal(warns.filter((w) => w.includes("every page of /trending/all/week")).length, 2);
  } finally {
    mock.timers.reset();
  }
});

test("trending: an all-empty (but fulfilled) fan-out returns [] and caches nothing", async () => {
  respond = () => jsonResponse(pageOf([], 5));
  assert.deepEqual(await getTrending(), []);
  assert.equal(fetchCalls.length, 5);
  assert.equal(cacheUpserts.length, 0); // result.length > 0 gates the write
});

// ── other list helpers ──────────────────────────────────────────────────────

test("top-rated movies: 20-page fan-out of /movie/top_rated with the >=200-vote gate", async () => {
  respond = (url) =>
    url.searchParams.get("page") === "1"
      ? jsonResponse(pageOf([
          rawMovie(201, "Well Voted", { vote_count: 200 }),
          rawMovie(202, "Barely Under", { vote_count: 199 }),
        ], 20))
      : jsonResponse(pageOf([], 20));
  const result = await getTopRatedMovies();
  assert.equal(fetchCalls.length, 20);
  assert.ok(fetchCalls.every((c) => c.url.pathname === "/3/movie/top_rated"));
  assert.deepEqual(
    fetchCalls.map((c) => Number(c.url.searchParams.get("page"))).sort((a, b) => a - b),
    Array.from({ length: 20 }, (_, i) => i + 1),
  );
  assert.deepEqual(result.map((m) => m.id), [201]); // 200 kept (>=), 199 dropped
  assert.equal(cacheUpserts[0]?.key, "movies:top_rated");
});

test("upcoming TV: 10 discover pages anchored on today; past/dateless rows are filtered client-side", async () => {
  // The query is dated by upcomingCutoffDate(), which lags UTC on purpose, so
  // the test compares with it rather than with the bare UTC date.
  const before = upcomingCutoffDate();
  respond = (url) =>
    url.searchParams.get("page") === "1"
      ? jsonResponse(pageOf([
          rawTV(301, "Future Premiere", { first_air_date: "2999-06-01" }),
          rawTV(302, "Long Runner", { first_air_date: "1994-09-22" }), // TMDB returns it; we drop it
          rawTV(303, "No Date", { first_air_date: undefined }),
        ], 10))
      : jsonResponse(pageOf([], 10));
  const result = await getUpcomingTV();
  const after = upcomingCutoffDate();

  assert.equal(fetchCalls.length, 10);
  const call = fetchCalls[0];
  assert.equal(call.url.pathname, "/3/discover/tv");
  assert.equal(call.url.searchParams.get("include_adult"), "false");
  assert.equal(call.url.searchParams.get("sort_by"), "popularity.desc");
  const gte = call.url.searchParams.get("first_air_date.gte");
  assert.ok(gte === before || gte === after, "first_air_date.gte must be today's date");
  assert.deepEqual(result.map((m) => m.id), [301]);
  assert.equal(cacheUpserts[0]?.key, "tv:upcoming");
});

test("upcoming movies: region-pinned pages; already-released and dateless rows are filtered like the TV sibling", async () => {
  const before = new Date().toISOString().slice(0, 10);
  respond = (url) =>
    url.searchParams.get("page") === "1"
      ? jsonResponse(pageOf([
          rawMovie(311, "Future Release", { release_date: "2999-06-01" }),
          rawMovie(312, "Already Out", { release_date: "2001-01-01" }), // /movie/upcoming returns these; we drop them
          rawMovie(313, "No Date", { release_date: undefined }),
        ], 10))
      : jsonResponse(pageOf([], 10));
  const result = await getUpcomingMovies();

  assert.equal(fetchCalls.length, 10);
  const call = fetchCalls[0];
  assert.equal(call.url.pathname, "/3/movie/upcoming");
  // The window is region-relative — pin it to the app-wide US convention so
  // the endpoint's dates line up with the client-side today filter.
  assert.equal(call.url.searchParams.get("region"), "US");
  assert.deepEqual(result.map((m) => m.id), [311], `past/dateless rows must be dropped (today=${before})`);
  assert.equal(cacheUpserts[0]?.key, "movies:upcoming");
});

test("upcoming: a title releasing today stays listed through the evening west of UTC (the shared cutoff, not the UTC date)", async () => {
  // 03:00 UTC on the 8th is the evening of the 7th across the Americas.
  mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-08T03:00:00Z") });
  try {
    const today = { id: 3, mediaType: "movie" as const, title: "Out Today", overview: "", posterPath: null, backdropPath: null, releaseDate: "2026-11-07", releaseYear: "2026", voteAverage: 0, voteCount: 0 };
    seedCache("movies:upcoming", [today]);
    seedCache("tv:upcoming", [{ ...today, mediaType: "tv" as const }]);
    assert.deepEqual((await getUpcomingMovies()).map((m) => m.id), [3]);
    assert.deepEqual((await getUpcomingTV()).map((m) => m.id), [3]);

    cacheRows.clear();
    respond = (url) =>
      url.searchParams.get("page") === "1"
        ? jsonResponse(pageOf(url.pathname === "/3/movie/upcoming"
          ? [rawMovie(305, "Opens Tonight", { release_date: "2026-11-07" })]
          : [rawTV(304, "Premieres Tonight", { first_air_date: "2026-11-07" })], 10))
        : jsonResponse(pageOf([], 10));
    assert.deepEqual((await getUpcomingTV()).map((m) => m.id), [304]);
    assert.equal(fetchCalls[0].url.searchParams.get("first_air_date.gte"), "2026-11-07");
    assert.deepEqual((await getUpcomingMovies()).map((m) => m.id), [305]);
  } finally {
    mock.timers.reset();
  }
});

test("upcoming cache hits are re-filtered against today so yesterday's titles leave the home rail", async () => {
  const cached = [
    { id: 1, mediaType: "movie" as const, title: "Out Yesterday", overview: "", posterPath: null, backdropPath: null, releaseDate: "2001-01-01", releaseYear: "2001", voteAverage: 0, voteCount: 0 },
    { id: 2, mediaType: "movie" as const, title: "Still Upcoming", overview: "", posterPath: null, backdropPath: null, releaseDate: "2999-06-01", releaseYear: "2999", voteAverage: 0, voteCount: 0 },
  ];
  seedCache("movies:upcoming", cached);
  seedCache("tv:upcoming", cached.map((m) => ({ ...m, mediaType: "tv" as const })));
  assert.deepEqual((await getUpcomingMovies()).map((m) => m.id), [2]);
  assert.deepEqual((await getUpcomingTV()).map((m) => m.id), [2]);
  assert.equal(fetchCalls.length, 0, "a cache hit must not refetch");
});

test("a 429 is retried (Retry-After honored) instead of failing the fetch outright", async () => {
  // One throttled page used to reject the whole helper call — and the
  // all-fulfilled cache gates then converted that into a full re-fan-out on
  // every subsequent cold caller until a clean pass.
  respond = (_url, callIndex) =>
    callIndex === 0
      ? new Response("slow down", { status: 429, headers: { "retry-after": "0.05" } })
      : jsonResponse(pageOf([{ ...rawMovie(101, "Recovered"), media_type: "movie" }]));
  const result = await searchMulti("retry me");
  assert.deepEqual(result.map((m) => m.id), [101]);
  assert.equal(fetchCalls.length, 2, "the 429 attempt plus one retry");

  // Exhaustion still surfaces: three straight 429s reject after the final attempt.
  fetchCalls.length = 0;
  respond = () => new Response("slow down", { status: 429 });
  await assert.rejects(() => searchMulti("always throttled"), /429/);
  assert.equal(fetchCalls.length, 3);
});

// ── details paths ───────────────────────────────────────────────────────────

test("movie details cold: append_to_response wire, certification kept, official trailer, collection, 3 cache writes with DETAILS TTL", async () => {
  respond = () =>
    jsonResponse({
      ...rawMovie(603, "The Matrix", { release_date: "1999-03-31" }),
      release_dates: {
        results: [
          { iso_3166_1: "DE", release_dates: [{ certification: "16", type: 3 }] },
          // The US entry's first row has no certification — the extractor must
          // skip it and keep the first NON-EMPTY one.
          { iso_3166_1: "US", release_dates: [{ certification: "", type: 1 }, { certification: "R", type: 3 }, { certification: "", type: 4, release_date: "1999-09-21T00:00:00.000Z" }] },
          // No US physical date ⇒ the earliest anywhere.
          { iso_3166_1: "AU", release_dates: [{ certification: "", type: 5, release_date: "1999-10-11T00:00:00.000Z" }] },
        ],
      },
      videos: {
        results: [
          { key: "teaser-official", site: "YouTube", type: "Teaser", official: true },
          { key: "unofficial-trailer", site: "YouTube", type: "Trailer", official: false },
          { key: "official-trailer", site: "YouTube", type: "Trailer", official: true },
          { key: "vimeo-trailer", site: "Vimeo", type: "Trailer", official: true },
        ],
      },
      belongs_to_collection: { id: 2344, name: "The Matrix Collection" },
      credits: {
        cast: Array.from({ length: 13 }, (_, i) => ({
          id: 900 + i, name: `Actor ${i}`, character: `Role ${i}`,
          profile_path: i === 0 ? "/a0.jpg" : null, order: i,
        })),
      },
      similar: {
        results: [
          rawMovie(603, "Self Reference"), // the title itself never suggests itself
          rawMovie(604, "Similar One"),
          rawMovie(605, "No Poster", { poster_path: null }), // posterless dropped
          rawMovie(607, "Similar Two"), // survives, but only AFTER every recommendation
        ],
      },
      recommendations: { results: [rawMovie(604, "Duplicate"), rawMovie(606, "Rec One")] },
      keywords: { keywords: [{ id: 1, name: "cyberpunk" }, { id: 2, name: "simulation" }] },
    });

  const before = Date.now();
  const result = await getMovieDetails(603);
  const after = Date.now();
  // Home-release dates ride the same append — no extra call.
  assert.equal(result.digitalReleaseDate, "1999-09-21");
  assert.equal(result.physicalReleaseDate, "1999-10-11");

  assert.equal(fetchCalls.length, 1);
  const call = fetchCalls[0];
  assert.equal(call.url.pathname, "/3/movie/603");
  assert.equal(
    call.url.searchParams.get("append_to_response"),
    "release_dates,videos,credits,recommendations,similar,keywords,watch/providers,external_ids",
  );

  assert.equal(result.mediaType, "movie");
  assert.equal(result.certification, "R"); // US, first non-empty cert
  assert.equal(result.trailerKey, "official-trailer"); // official YouTube Trailer beats teaser/unofficial/Vimeo
  assert.equal(result.collectionId, 2344);
  assert.equal(result.collectionName, "The Matrix Collection");
  assert.deepEqual(result.keywords, ["cyberpunk", "simulation"]);
  // No ratings key configured → fields stay UNDEFINED (not null), so a later
  // read with a key configured can still lazily fetch them.
  assert.equal(result.imdbRating, undefined);

  // Exactly three cache writes: details + credits + suggestions, movie-prefixed.
  assert.deepEqual(
    cacheUpserts.map((u) => u.key).sort(),
    ["movie:603:credits", "movie:603:details", "movie:603:suggestions:v3"],
  );
  const details = upsertFor("movie:603:details");
  assert.ok(details);
  assert.equal((JSON.parse(details.data) as { mediaType?: string }).mediaType, "movie"); // normalized blob, not raw TMDB
  assert.ok(
    details.expiresAt.getTime() >= before + 7 * 24 * HOUR_MS &&
      details.expiresAt.getTime() <= after + 7 * 24 * HOUR_MS,
    "details rows use TTL.DETAILS (7d)",
  );
  const credits = JSON.parse(upsertFor("movie:603:credits")!.data) as unknown[];
  assert.equal(credits.length, 12); // sliced from 13
  assert.deepEqual(credits[0], { id: 900, name: "Actor 0", character: "Role 0", profilePath: "/a0.jpg" });
  const suggestions = JSON.parse(upsertFor("movie:603:suggestions:v3")!.data) as { id: number }[];
  // Recommendations first (604 deduped into its rec-side slot, then 606), the
  // similar-only survivor (607) last; self/posterless dropped.
  assert.deepEqual(suggestions.map((s) => s.id), [604, 606, 607]);
});

test("movie details: `recommendations`/`similar` with no `results` array don't throw, and the details are still cached", async () => {
  respond = () => jsonResponse({ ...rawMovie(778, "No Rec Results", { release_date: "2001-01-01" }), recommendations: {}, similar: {} });
  const result = await getMovieDetails(778);
  assert.equal(result.title, "No Rec Results");
  assert.ok(upsertFor("movie:778:details"), "the details row is written");
});

test("movie details cold: TMDB's IMDb id is stored even with no ratings source configured", async () => {
  respond = () => jsonResponse({ ...rawMovie(779, "The Id", { release_date: "1999-03-31" }), external_ids: { imdb_id: "tt0133093" } });
  const result = await getMovieDetails(779);
  assert.equal(result.imdbId, "tt0133093");
  assert.equal((JSON.parse(upsertFor("movie:779:details")!.data) as { imdbId?: string }).imdbId, "tt0133093");
});

test("an undated title stores null dates, never \"\"", async () => {
  respond = () => jsonResponse(pageOf([
    { ...rawMovie(780, "Undated Movie", { release_date: "" }), media_type: "movie" },
    { ...rawTV(781, "Undated Show", { first_air_date: "" }), media_type: "tv" },
  ]));
  const result = await searchMulti("undated titles");
  assert.deepEqual(result.map((m) => [m.id, m.releaseDate, m.releaseYear]), [[780, null, null], [781, null, null]]);
});

test("movie details: a `videos` block with no `results` array yields a null trailer instead of throwing", async () => {
  respond = () => jsonResponse({ ...rawMovie(777, "No Videos Results", { release_date: "2001-01-01" }), videos: {} });
  const result = await getMovieDetails(777);
  assert.equal(result.trailerKey, null);
});

test("getMovieSuggestions: /recommendations outranks /similar and the result caches under :suggestions:v3", async () => {
  // The standalone two-fetch path (detail rails + the For You engine) must
  // starve /similar, not /recommendations, when the cap bites — and must never
  // resurrect a stale narrow row via a retired key. Both v1 (similar-first) and
  // v2 (18-item) are seeded: serving either would silently cap the For You pool
  // back at the old width for the rest of the 7-day DETAILS TTL.
  seedCache("movie:9:suggestions", [{ id: 999, mediaType: "movie", title: "Stale v1" }]);
  seedCache("movie:9:suggestions:v2", [{ id: 998, mediaType: "movie", title: "Stale v2" }]);
  respond = (url) => {
    if (url.pathname === "/3/movie/9/similar")
      return jsonResponse(pageOf([rawMovie(21, "Sim Only"), rawMovie(20, "Shared")]));
    if (url.pathname === "/3/movie/9/recommendations")
      return jsonResponse(pageOf([rawMovie(20, "Shared"), rawMovie(22, "Rec Only")]));
    throw new Error(`unexpected fetch ${url.pathname}`);
  };

  const result = await getMovieSuggestions(9);

  assert.deepEqual(result.map((m) => m.id), [20, 22, 21]); // recs first, similar backfills after dedup
  assert.equal(fetchCalls.length, 2, "the seeded v1/v2 rows must not serve as a cache hit");
  assert.ok(upsertFor("movie:9:suggestions:v3"), "result cached under the v3 key");
  assert.equal(upsertFor("movie:9:suggestions"), undefined, "nothing writes the retired v1 key");
  assert.equal(upsertFor("movie:9:suggestions:v2"), undefined, "nothing writes the retired v2 key");
});

test("getMovieSuggestions: the cache holds the WIDE list; the limit only slices the caller's copy", async () => {
  // The rails and the For You engine share one cache row and one pair of
  // requests, differing only in how much of it they take. A regression that
  // trimmed to the rail size BEFORE setCache would silently cap the
  // recommendation pool at 18 per seed while every test above still passed.
  const many = Array.from({ length: 30 }, (_, i) => rawMovie(100 + i, `Rec ${i}`));
  respond = (url) => {
    if (url.pathname === "/3/movie/11/similar") return jsonResponse(pageOf([rawMovie(500, "Sim")]));
    if (url.pathname === "/3/movie/11/recommendations") return jsonResponse(pageOf(many));
    throw new Error(`unexpected fetch ${url.pathname}`);
  };

  const railed = await getMovieSuggestions(11);
  assert.equal(railed.length, 18, "default limit is the historical rail size");

  const stored = JSON.parse(upsertFor("movie:11:suggestions:v3")!.data) as { id: number }[];
  assert.equal(stored.length, 31, "all 30 recs + the similar survivor are cached, not just the rail's 18");

  // Same row, wider slice — and no extra fetches, which is the whole point.
  const callsAfterFirst = fetchCalls.length;
  const wide = await getMovieSuggestions(11, 40);
  assert.equal(wide.length, 31);
  assert.equal(fetchCalls.length, callsAfterFirst, "the wide read is served from the same cache row");
});

test("getMovieSuggestions: a PARTIAL answer (one endpoint failed) is served but never cached, and reads as a failure to the graph", async () => {
  respond = (url) => {
    if (url.pathname === "/3/movie/12/similar") return jsonResponse({ status_message: "boom" }, 500);
    if (url.pathname === "/3/movie/12/recommendations") return jsonResponse(pageOf([rawMovie(30, "Rec")]));
    throw new Error(`unexpected fetch ${url.pathname}`);
  };
  const served = await getMovieSuggestions(12);
  assert.deepEqual(served.map((m) => m.id), [30], "the rail still gets what answered");
  assert.equal(upsertFor("movie:12:suggestions:v3"), undefined, "a partial list is never pinned for the 7-day TTL");

  const result = await getSuggestionsResult("movie", 12);
  assert.equal(result.kind, "failed", "the graph must not stamp a partial list as the title's suggestions");

  // Both endpoints answering is an answer — an empty one included.
  respond = (url) => jsonResponse(pageOf(url.pathname.endsWith("/recommendations") ? [rawMovie(31, "Rec")] : []));
  const ok = await getSuggestionsResult("movie", 13);
  assert.equal(ok.kind, "ok");
  assert.deepEqual(ok.kind === "ok" ? ok.value.map((m) => m.id) : null, [31]);
  respond = () => jsonResponse(pageOf([]));
  const empty = await getSuggestionsResult("tv", 14);
  assert.deepEqual(empty, { kind: "ok", value: [] }, "TMDB answering with nothing is a real \"nothing\"");
});

test("getSuggestionsResult: a title TMDB no longer has is MISSING, not a failure to retry for good", async () => {
  const answers = (similar: () => Response, recommended: () => Response) => {
    respond = (url) => (url.pathname.endsWith("/recommendations") ? recommended() : similar());
  };
  const gone = () => jsonResponse({ status_message: "not found" }, 404);
  const none = () => jsonResponse(pageOf([]));

  answers(gone, gone);
  assert.equal((await getSuggestionsResult("movie", 15)).kind, "missing");
  answers(none, gone);
  assert.equal((await getSuggestionsResult("tv", 16)).kind, "missing", "an empty list beside the 404 agrees with it");

  answers(gone, () => jsonResponse(pageOf([rawMovie(32, "Rec")])));
  assert.equal((await getSuggestionsResult("movie", 17)).kind, "failed", "a list with titles says it exists");
  answers(gone, () => jsonResponse({ status_message: "boom" }, 500));
  assert.equal((await getSuggestionsResult("movie", 18)).kind, "failed", "one endpoint is still unknown");
});

test("TmdbHttpError: a 404 is recognised by its STATUS, not by a message that happens to read like one", async () => {
  assert.equal(isTmdbNotFound(new TmdbHttpError("/movie/1", 404)), true);
  assert.equal(isTmdbNotFound(new TmdbHttpError("/movie/1", 500)), false);
  assert.equal(isTmdbNotFound(new Error("TMDB /movie/1 failed: 404")), false, "a message alone is not a status");
  // The message keeps the shape the detail pages match on.
  assert.match(new TmdbHttpError("/person/9", 404).message, /failed: 404\b/);
  respond = () => jsonResponse({ status_message: "nope" }, 404);
  await assert.rejects(() => searchMulti("a missing thing"), (err: unknown) => isTmdbNotFound(err));
});

test("verifyTmdbMediaResult: TMDB's own 'no such title' is missing; a failure to answer is failed — never 'not found'", async () => {
  respond = () => jsonResponse({ status_message: "not found" }, 404);
  assert.deepEqual(await verifyTmdbMediaResult(1, "movie"), { kind: "missing" });
  respond = () => jsonResponse({ id: 2 });
  assert.deepEqual(await verifyTmdbMediaResult(2, "movie"), { kind: "missing" }, "a record with no title vouches for nothing");
  respond = () => jsonResponse({ status_message: "boom" }, 500);
  const failed = await verifyTmdbMediaResult(3, "tv");
  assert.equal(failed.kind, "failed");
  assert.ok(warns.some((w) => w.includes("[tmdb] could not verify a title with TMDB (HTTP 500)")));
  respond = () => jsonResponse(rawTV(4, "Real Show"));
  assert.deepEqual(await verifyTmdbMediaResult(4, "tv"), { kind: "ok", value: { title: "Real Show", posterPath: "/p4.jpg", releaseYear: "2019" } });
  // The legacy reader still collapses both to null for its callers.
  respond = () => jsonResponse({ status_message: "boom" }, 500);
  assert.equal(await verifyTmdbMedia(5, "movie"), null);
});

test("a cached details row whose release-date upgrade failed is not re-fetched on every read for ten minutes", async () => {
  mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  try {
    // Ratings already settled (no ratings lookup); the home-release fields predate the row.
    seedCache("movie:880:details", {
      id: 880, mediaType: "movie", title: "Old Row", overview: "", posterPath: null, backdropPath: null,
      releaseDate: "2001-01-01", releaseYear: "2001", voteAverage: 7,
      imdbRating: null, rtAudienceScore: null, mdblistScore: null,
    }, 7 * 24 * HOUR_MS);
    respond = () => jsonResponse({ status_message: "boom" }, 500);
    const first = await getMovieDetails(880);
    assert.equal(first.title, "Old Row");
    assert.equal(fetchCalls.length, 1, "one release_dates attempt");
    await getMovieDetails(880);
    assert.equal(fetchCalls.length, 1, "the failed upgrade is not retried on the next read");
    mock.timers.tick(10 * 60 * 1000);
    respond = () => jsonResponse({ results: [] });
    await getMovieDetails(880);
    assert.equal(fetchCalls.length, 2, "it is retried once the backoff lapses");
    assert.ok(upsertFor("movie:880:details"), "and the upgraded row is written");
  } finally {
    mock.timers.reset();
  }
});

test("a page with no total_pages reads as at least the page served, never NaN; a genres or providers payload missing fields degrades", async () => {
  respond = () => jsonResponse({ results: [rawMovie(60, "Paged")] });
  const page = await getPopularMoviesPage(3);
  assert.equal(page.totalPages, 3);
  assert.deepEqual(page.items.map((m) => m.id), [60]);

  respond = () => jsonResponse({});
  assert.deepEqual(await getMovieGenres(), []);
  assert.equal(upsertFor("genres:movie"), undefined, "an answer with no genres list is not cached");

  respond = () => jsonResponse({ results: [
    { provider_id: 1, provider_name: "Zed", logo_path: "/z.png" },
    { provider_id: 2, logo_path: "/nameless.png" },
    null,
    { provider_id: 3, provider_name: "Able", logo_path: "/a.png" },
  ] });
  const providers = await getWatchProviders("movie", "US");
  assert.deepEqual(providers.map((p) => p.provider_name), ["Able", "Zed"]);
});

test("watch providers carry only their declared fields: TMDB's per-country priority map is neither cached nor returned", async () => {
  const fat = { provider_id: 8, provider_name: "Flix", logo_path: "/f.png", display_priority: 1, display_priorities: { US: 1, GB: 2 } };
  const lean = { provider_id: 8, provider_name: "Flix", logo_path: "/f.png" };
  respond = () => jsonResponse({ results: [fat] });
  assert.deepEqual(await getWatchProviders("tv", "GB"), [lean]);
  assert.deepEqual(JSON.parse(cacheRows.get("watchproviders:tv:GB")!.data), [lean], "the stored row is the projection");

  // A row cached before the projection is cut on the way out.
  seedCache("watchproviders:tv:DE", [fat]);
  assert.deepEqual(await getWatchProviders("tv", "DE"), [lean]);
});

test("movie details self-heal: a poisoned raw row (no mediaType) is a MISS and is overwritten normalized", async () => {
  // The pre-key-split getMovieReleaseInfo wrote the RAW snake_case TMDB body
  // under movie:<id>:details. Serving it would hand callers a shape with
  // mediaType/posterPath/releaseDate undefined for the rest of the 7-day TTL.
  seedCache("movie:777:details", {
    id: 777, title: "Poisoned", release_date: "2001-01-01",
    poster_path: "/x.jpg", vote_average: 6, vote_count: 10,
  });
  respond = () => jsonResponse(rawMovie(777, "Healed"));
  const result = await getMovieDetails(777);
  assert.equal(fetchCalls.length, 1); // the poisoned row did NOT serve
  assert.equal(result.title, "Healed");
  assert.equal(result.mediaType, "movie");
  const rewritten = JSON.parse(cacheRows.get("movie:777:details")!.data) as { mediaType?: string; title?: string };
  assert.equal(rewritten.mediaType, "movie"); // overwritten with the normalized shape
  assert.equal(rewritten.title, "Healed");
});

test("movie details cached: a fresh normalized row (ratings pinned null) serves with zero fetches and zero rewrites", async () => {
  const cachedMedia = {
    id: 888, mediaType: "movie", title: "Cached Film", overview: "o",
    posterPath: "/c.jpg", backdropPath: null, releaseDate: "2010-01-01", releaseYear: "2010",
    voteAverage: 7, voteCount: 100, trailerKey: null,
    // All three lazy-upgrade triggers present-and-null ⇒ no ratings re-fetch.
    imdbRating: null, rtAudienceScore: null, mdblistScore: null,
    // String-form keywords ⇒ no shape migration.
    keywords: ["one"], keywordList: [{ id: 1, name: "one" }],
    // Home-release fields present (null = TMDB has none) ⇒ no release_dates fill.
    digitalReleaseDate: null, physicalReleaseDate: null,
  };
  seedCache("movie:888:details", cachedMedia);
  const result = await getMovieDetails(888);
  assert.deepEqual(result, cachedMedia);
  assert.equal(fetchCalls.length, 0);
  assert.equal(cacheUpserts.length, 0); // nothing changed ⇒ no needless rewrite
});

test("movie details cached: object-form keywords are migrated to names + keywordList and RE-PERSISTED", async () => {
  seedCache("movie:889:details", {
    id: 889, mediaType: "movie", title: "Old Keywords", overview: "",
    posterPath: null, backdropPath: null, releaseDate: "2015-05-05", releaseYear: "2015",
    voteAverage: 6.5, voteCount: 50, trailerKey: null,
    imdbRating: null, rtAudienceScore: null, mdblistScore: null,
    keywords: [{ id: 1, name: "heist" }, { id: 2, name: "crew" }], // pre-split object form
    digitalReleaseDate: null, physicalReleaseDate: null,
  });
  const result = await getMovieDetails(889);
  assert.equal(fetchCalls.length, 0);
  assert.deepEqual(result.keywords, ["heist", "crew"]); // native clients decode [String]?
  assert.deepEqual(result.keywordList, [{ id: 1, name: "heist" }, { id: 2, name: "crew" }]);
  const rewrite = upsertFor("movie:889:details");
  assert.ok(rewrite, "the migrated shape must be written back");
  assert.deepEqual((JSON.parse(rewrite.data) as { keywords: unknown }).keywords, ["heist", "crew"]);
});

test("movie details cached: an in-place upgrade keeps the row's own expiry instead of a fresh TTL", async () => {
  const seeded = seedCache("movie:891:details", {
    id: 891, mediaType: "movie", title: "Upgraded In Place", overview: "",
    posterPath: null, backdropPath: null, releaseDate: "2015-05-05", releaseYear: "2015",
    voteAverage: 6, voteCount: 50, trailerKey: null,
    imdbRating: null, rtAudienceScore: null, mdblistScore: null,
    keywords: [{ id: 1, name: "heist" }], // object form ⇒ migrated and re-persisted
    digitalReleaseDate: null, physicalReleaseDate: null,
  }, 2 * 24 * HOUR_MS);
  await getMovieDetails(891);
  const rewrite = upsertFor("movie:891:details");
  assert.ok(rewrite, "the migrated shape is written back");
  assert.equal(rewrite.expiresAt.getTime(), seeded.expiresAt.getTime(), "not reset to now + 7 days");

  const seededTv = seedCache("tv:891:details", {
    id: 891, mediaType: "tv", title: "Upgraded Show", overview: "",
    posterPath: null, backdropPath: null, releaseDate: "2015-05-05", releaseYear: "2015",
    voteAverage: 6, voteCount: 50, trailerKey: null, seasons: [],
    imdbRating: null, rtAudienceScore: null, mdblistScore: null,
    keywords: [{ id: 1, name: "heist" }],
  }, 2 * 24 * HOUR_MS);
  await getTVDetails(891);
  const tvRewrite = upsertFor("tv:891:details");
  assert.ok(tvRewrite, "the TV row is migrated and written back too");
  assert.equal(tvRewrite.expiresAt.getTime(), seededTv.expiresAt.getTime());
  assert.equal(fetchCalls.length, 0);
});

test("movie details cached: a ratings backfill without an IMDb id keeps the row's id and its expiry", async () => {
  const seeded = seedCache("movie:892:details", {
    id: 892, mediaType: "movie", title: "Backfilled", overview: "",
    posterPath: null, backdropPath: null, releaseDate: "2015-05-05", releaseYear: "2015",
    voteAverage: 6, voteCount: 50, trailerKey: null, imdbId: "tt0892000",
    // Ratings never fetched ⇒ the lazy upgrade fires.
    keywords: [], keywordList: [], digitalReleaseDate: null, physicalReleaseDate: null,
  }, 2 * 24 * HOUR_MS);
  // A cached MDBList row with ratings but no IMDb id serves the upgrade with no fetch.
  seedCache("mdblist:tmdb:movie:892", {
    imdbId: null, imdbRating: "7.5", imdbVotes: "1,000", rottenTomatoes: "80%", rtAudienceScore: "75%",
    metacritic: "70", traktRating: "7.4", letterboxdRating: "3.6", mdblistScore: "72", malRating: null,
    rogerEbertRating: null, releasedDigital: null, trailerUrl: null,
  });
  const result = await getMovieDetails(892);
  assert.equal(fetchCalls.length, 0);
  assert.equal(result.imdbRating, "7.5", "the ratings landed");
  assert.equal(result.imdbId, "tt0892000", "a null id from the ratings source never erases a known one");
  const rewrite = upsertFor("movie:892:details");
  assert.ok(rewrite);
  assert.equal(rewrite.expiresAt.getTime(), seeded.expiresAt.getTime(), "the backfill keeps the row's expiry");
});

test("movie details cached: a row from before the home-release fields fills them with ONE /release_dates call and re-persists", async () => {
  seedCache("movie:890:details", {
    id: 890, mediaType: "movie", title: "Pre-Release-Dates", overview: "",
    posterPath: null, backdropPath: null, releaseDate: "2020-02-02", releaseYear: "2020",
    voteAverage: 6, voteCount: 10, trailerKey: null,
    imdbRating: null, rtAudienceScore: null, mdblistScore: null,
    keywords: [], keywordList: [],
  });
  respond = (url) => {
    assert.equal(url.pathname, "/3/movie/890/release_dates");
    return jsonResponse({
      id: 890,
      results: [
        { iso_3166_1: "GB", release_dates: [{ type: 4, release_date: "2020-03-01T00:00:00.000Z" }] },
        { iso_3166_1: "US", release_dates: [{ type: 3, release_date: "2020-02-02T00:00:00.000Z" }, { type: 4, release_date: "2020-04-10T00:00:00.000Z" }] },
      ],
    });
  };
  const result = await getMovieDetails(890);
  assert.equal(fetchCalls.length, 1);
  assert.equal(result.digitalReleaseDate, "2020-04-10"); // US beats the earlier GB date
  assert.equal(result.physicalReleaseDate, null);        // none anywhere ⇒ null, not undefined
  const rewrite = upsertFor("movie:890:details");
  assert.ok(rewrite, "the filled fields must be written back so the next read makes no call");
  const stored = JSON.parse(rewrite.data) as { digitalReleaseDate: unknown; physicalReleaseDate: unknown };
  assert.equal(stored.digitalReleaseDate, "2020-04-10");
  assert.equal(stored.physicalReleaseDate, null);
});

test("movie details cached: a failed /release_dates fill leaves the fields undefined (retried next read) and still serves the row", async () => {
  seedCache("movie:891:details", {
    id: 891, mediaType: "movie", title: "Flaky", overview: "",
    posterPath: null, backdropPath: null, releaseDate: "2020-02-02", releaseYear: "2020",
    voteAverage: 6, voteCount: 10, trailerKey: null,
    imdbRating: null, rtAudienceScore: null, mdblistScore: null,
    keywords: [], keywordList: [],
  });
  respond = () => jsonResponse({ status_message: "boom" }, 500);
  const result = await getMovieDetails(891);
  assert.equal(result.title, "Flaky");
  assert.equal(result.digitalReleaseDate, undefined);
  assert.equal(result.physicalReleaseDate, undefined);
  assert.equal(upsertFor("movie:891:details"), undefined, "a failure must not pin nulls");
});

test("TV details: a cached row without seasons is BUSTED (point delete) and re-fetched; seasons/cert normalize", async () => {
  seedCache("tv:100:details", {
    id: 100, mediaType: "tv", title: "Old Row", overview: "",
    posterPath: null, backdropPath: null, releaseDate: "2019-04-01", releaseYear: "2019",
    voteAverage: 8, voteCount: 500, // no `seasons` field — pre-seasons-era row
  });
  respond = () =>
    jsonResponse({
      ...rawTV(100, "Fresh Show"),
      content_ratings: {
        results: [{ iso_3166_1: "GB", rating: "15" }, { iso_3166_1: "US", rating: "TV-MA" }],
      },
      seasons: [
        { season_number: 0, episode_count: 8, air_date: null, poster_path: null, name: "Specials", overview: "" },
        { season_number: 1, episode_count: 10, air_date: "2019-04-01", poster_path: "/s1.jpg", name: undefined, overview: "intro" },
        { season_number: 2, episode_count: 0, air_date: null, poster_path: null, name: "Placeholder", overview: "" },
      ],
    });
  const result = await getTVDetails(100);

  assert.deepEqual(cacheDeletes, ["tv:100:details"]); // the stale row was busted
  assert.equal(fetchCalls.length, 1);
  const call = fetchCalls[0];
  assert.equal(call.url.pathname, "/3/tv/100");
  assert.equal(
    call.url.searchParams.get("append_to_response"),
    "content_ratings,videos,credits,recommendations,similar,seasons,keywords,watch/providers,external_ids",
  );
  assert.equal(result.mediaType, "tv");
  assert.equal(result.certification, "TV-MA"); // US content rating
  // Season 0 (specials) and zero-episode placeholders are dropped; a missing
  // name falls back to "Season <n>".
  assert.deepEqual(result.seasons, [
    { seasonNumber: 1, episodeCount: 10, airDate: "2019-04-01", posterPath: "/s1.jpg", name: "Season 1", overview: "intro" },
  ]);
  const rewritten = JSON.parse(cacheRows.get("tv:100:details")!.data) as { mediaType?: string; seasons?: unknown[] };
  assert.equal(rewritten.mediaType, "tv");
  assert.equal(rewritten.seasons?.length, 1);
});

// ── discover pages: filter sanitization → params AND cache key ──────────────

test("discover movies: junk filters are sanitized out of BOTH the wire params and the cache key; totalPages caps at 500", async () => {
  respond = () => jsonResponse(pageOf([rawMovie(41, "Disc Movie"), rawMovie(0, "Bad Id")], 812));
  const result = await discoverMoviesPage(
    {
      sortBy: "sneaky.desc",   // not allowlisted → popularity.desc
      genreId: "28,12",        // digit list → kept
      keywordId: "abc",        // non-digits → dropped
      minRating: "7.5",        // kept, canonical numeric form
      minVoteCount: "12x",     // non-integer → dropped
      fromYear: "1800",        // < 1888 → dropped
      toYear: "2030",          // kept
      watchProvider: "8",      // kept
      watchRegion: "us",       // uppercased
    },
    0, // pages clamp up to 1
  );

  assert.equal(fetchCalls.length, 1);
  const sp = fetchCalls[0].url.searchParams;
  assert.equal(fetchCalls[0].url.pathname, "/3/discover/movie");
  assert.equal(sp.get("include_adult"), "false");
  assert.equal(sp.get("sort_by"), "popularity.desc");
  assert.equal(sp.get("page"), "1");
  assert.equal(sp.get("with_genres"), "28,12");
  assert.equal(sp.get("with_keywords"), null);
  assert.equal(sp.get("vote_average.gte"), "7.5");
  assert.equal(sp.get("vote_count.gte"), null);
  assert.equal(sp.get("primary_release_date.gte"), null);
  assert.equal(sp.get("primary_release_date.lte"), "2030-12-31");
  assert.equal(sp.get("with_watch_providers"), "8");
  assert.equal(sp.get("watch_region"), "US");

  assert.deepEqual(result.items.map((i) => i.id), [41]); // junk-id row dropped
  assert.equal(result.totalPages, 500); // 812 clamped
  // The sanitized values — not the raw junk — form the cache key, so junk
  // inputs can't mint unbounded distinct TmdbCache rows.
  assert.equal(cacheUpserts[0]?.key, "discover:movie:popularity.desc:28,12:::::7.5:::2030:8:US:page:1");
});

test("discover TV: first_air_date param family, allowlisted sort passes through, minRating clamps to 10", async () => {
  respond = () => jsonResponse(pageOf([rawTV(42, "Disc Show")], 3));
  const result = await discoverTVPage(
    { sortBy: "first_air_date.desc", genreId: "16", fromYear: "1999", toYear: "2001", minRating: "15" },
    2,
  );

  const sp = fetchCalls[0].url.searchParams;
  assert.equal(fetchCalls[0].url.pathname, "/3/discover/tv");
  assert.equal(sp.get("sort_by"), "first_air_date.desc"); // allowlisted value survives
  assert.equal(sp.get("page"), "2");
  assert.equal(sp.get("first_air_date.gte"), "1999-01-01");
  assert.equal(sp.get("first_air_date.lte"), "2001-12-31");
  assert.equal(sp.get("primary_release_date.gte"), null); // the movie param family never leaks into TV
  assert.equal(sp.get("vote_average.gte"), "10"); // 15 clamped into 0..10
  assert.equal(result.totalPages, 3); // under the cap → untouched
  assert.equal(cacheUpserts[0]?.key, "discover:tv:first_air_date.desc:16:::::10::1999:2001:::page:2");
});

test("discover TV: movie-only sorts are translated to the TV field (Newest/Oldest → first_air_date) in BOTH the wire param and cache key", async () => {
  const cases: [string, string][] = [
    ["release_date.desc", "first_air_date.desc"],
    ["primary_release_date.asc", "first_air_date.asc"],
    ["original_title.asc", "original_name.asc"],
    ["revenue.desc", "popularity.desc"],
    ["revenue.asc", "popularity.asc"],
    ["vote_average.desc", "vote_average.desc"],
  ];
  for (const [input, expected] of cases) {
    fetchCalls.length = 0;
    cacheUpserts.length = 0;
    respond = () => jsonResponse(pageOf([rawTV(43, "Sorted Show")], 1));
    await discoverTVPage({ sortBy: input }, 1);
    assert.equal(fetchCalls[0].url.searchParams.get("sort_by"), expected, input);
    assert.ok(cacheUpserts[0]?.key.startsWith(`discover:tv:${expected}:`), `${input} cache key`);
  }
});

test("discover movies: first_air_date.* maps to primary_release_date.*; release_date.* passes through", async () => {
  respond = () => jsonResponse(pageOf([rawMovie(44, "Sorted Movie")], 1));
  await discoverMoviesPage({ sortBy: "first_air_date.desc" }, 1);
  assert.equal(fetchCalls[0].url.searchParams.get("sort_by"), "primary_release_date.desc");
  fetchCalls.length = 0;
  respond = () => jsonResponse(pageOf([rawMovie(45, "Sorted Movie 2")], 1));
  await discoverMoviesPage({ sortBy: "release_date.asc" }, 1);
  assert.equal(fetchCalls[0].url.searchParams.get("sort_by"), "release_date.asc");
});

test("discover movies: an out-of-range page number is clamped to 500 in BOTH the wire param and the cache key", async () => {
  respond = () => jsonResponse(pageOf([rawMovie(41, "Disc Movie")], 1));
  const result = await discoverMoviesPage({}, 999999);

  assert.equal(fetchCalls[0].url.searchParams.get("page"), "500");
  assert.match(cacheUpserts[0]?.key ?? "", /:page:500$/);
  assert.equal(result.items.length, 1);
});

test("discover movies: an all-invalid-id (empty) page is NOT cached — a transient upstream blip can't suppress real results for the DISCOVER TTL", async () => {
  respond = () => jsonResponse(pageOf([rawMovie(0, "Bad Id")], 1)); // filtered out by id>0
  const result = await discoverMoviesPage({}, 1);

  assert.equal(result.items.length, 0);
  assert.equal(cacheUpserts.length, 0);
});

// ── degradation: missing token, transient socket errors ─────────────────────

test("no TMDB_READ_TOKEN: list helpers degrade to [] with ZERO fetches and cache nothing", async () => {
  delete process.env.TMDB_READ_TOKEN;
  const result = await getTrending();
  assert.deepEqual(result, []);
  assert.equal(fetchCalls.length, 0); // tmdbFetch throws before any network call
  assert.equal(cacheUpserts.length, 0); // the degraded [] must not be cached
});

test("PINS CURRENT BEHAVIOR: no TMDB_READ_TOKEN makes searchMulti REJECT (lists degrade, search propagates)", async () => {
  delete process.env.TMDB_READ_TOKEN;
  await assert.rejects(() => searchMulti("tokenless query"), /No TMDB credentials configured/);
  assert.equal(fetchCalls.length, 0);
});

test("dropped connections retry twice — in the shapes the transport really raises, after safe-fetch's wrapping", async () => {
  // node:http raises ECONNRESET / "socket hang up"; undici's reset carries
  // "other side closed" in its cause's message (which safe-fetch prefers over
  // the code). Each must still read as a reset once wrapped in SafeFetchError.
  const shapes: [string, () => Error][] = [
    ["a TypeError caused by ECONNRESET", () => new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) })],
    ["a bare socket hang up", () => Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })],
    ["undici's other side closed", () => new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) })],
    ["undici's code-only reset", () => Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_SOCKET" } })],
  ];
  for (const [label, reset] of shapes) {
    fetchCalls.length = 0;
    respond = (_url, callIndex) => {
      if (callIndex < 2) throw reset();
      return jsonResponse(pageOf([{ ...rawMovie(71, "Third Try"), media_type: "movie" }]));
    };
    const result = await searchMulti(`retry query ${label}`);
    assert.equal(fetchCalls.length, 3, `${label}: two resets retried, third attempt served`);
    assert.deepEqual(result.map((m) => m.id), [71]);
  }
});

test("a body torn mid-read is retried like a dropped connection", async () => {
  respond = (_url, callIndex) => {
    if (callIndex === 0) {
      const torn = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"results":['));
          controller.error(new TypeError("terminated"));
        },
      });
      return new Response(torn, { status: 200, headers: { "content-type": "application/json" } });
    }
    return jsonResponse(pageOf([{ ...rawMovie(72, "Whole Body"), media_type: "movie" }]));
  };
  const result = await searchMulti("torn body query");
  assert.equal(fetchCalls.length, 2);
  assert.deepEqual(result.map((m) => m.id), [72]);
});

test("a gateway 503 is retried; a 404 gets exactly one attempt", async () => {
  respond = (_url, callIndex) =>
    callIndex === 0
      ? jsonResponse({ status_message: "unavailable" }, 503)
      : jsonResponse(pageOf([{ ...rawMovie(73, "After Gateway"), media_type: "movie" }]));
  assert.deepEqual((await searchMulti("gateway query")).map((m) => m.id), [73]);
  assert.equal(fetchCalls.length, 2);

  fetchCalls.length = 0;
  respond = () => jsonResponse({ status_message: "not found" }, 404);
  await assert.rejects(() => searchMulti("missing query"), /failed: 404/);
  assert.equal(fetchCalls.length, 1);
});

test("a non-socket network failure is NOT retried — it surfaces after exactly one attempt", async () => {
  respond = () => {
    throw new TypeError("fetch failed"); // no UND_ERR_SOCKET cause
  };
  await assert.rejects(() => searchMulti("hard fail query"), /fetch failed for/);
  assert.equal(fetchCalls.length, 1);
});

// ── empty appended lists; details without the ratings step ──────────────────

const ratingsReads = () => cacheReadKeys.filter((k) => k.startsWith("mdblist:") || k.startsWith("omdb:"));

test("movie details: an EMPTY appended cast or suggestion list is never cached — the standalone readers would fetch the real one", async () => {
  respond = () => jsonResponse({
    ...rawMovie(781, "Bare Answer"),
    credits: { cast: [] },
    recommendations: { results: [] },
    similar: { results: [] },
  });
  await getMovieDetails(781);
  assert.deepEqual(cacheUpserts.map((u) => u.key), ["movie:781:details"]);
});

test("getDetailsWithoutRatings: a cold title is read and stored with no ratings lookup; the ratings fields stay undefined for the lazy upgrade", async () => {
  respond = () => jsonResponse({ ...rawMovie(782, "No Ratings Step"), external_ids: { imdb_id: "tt0000782" } });
  const result = await getDetailsWithoutRatings("movie", 782);
  assert.equal(result.title, "No Ratings Step");
  assert.equal(fetchCalls.length, 1);
  assert.deepEqual(ratingsReads(), [], "no ratings provider was consulted");
  const stored = JSON.parse(upsertFor("movie:782:details")!.data) as { imdbRating?: unknown; imdbId?: string };
  assert.equal("imdbRating" in stored, false);
  assert.equal(stored.imdbId, "tt0000782");
});

test("the popular list reads a title's details with no ratings lookup, even for a cached row the ratings getters would upgrade", async () => {
  // A cached row whose ratings were never fetched: getMovieDetails would start
  // its ratings upgrade (and a stale provider row's detached refresh, which the
  // list's concurrency limit never reaches — guardrail 31a).
  seedCache("movie:783:details", {
    id: 783, mediaType: "movie", title: "Most Played", overview: "o", posterPath: "/p.jpg", backdropPath: null,
    releaseDate: "2010-01-01", releaseYear: "2010", voteAverage: 7, voteCount: 10, trailerKey: null,
  });
  const out = await resolvePopularTitles(
    [{ tmdbId: 783, mediaType: "movie", title: "Most Played", year: "2010", plays: 5, allTimePlays: 9, viewers: 2, episodes: 0, totalHours: 3 }] as unknown as Parameters<typeof resolvePopularTitles>[0],
    "movie",
    4,
  );
  assert.equal(out.length, 1);
  assert.equal(out[0].title, "Most Played");
  assert.equal(out[0].plays, 5);
  assert.equal(fetchCalls.length, 0);
  assert.deepEqual(ratingsReads(), [], "no ratings provider was consulted");
});
