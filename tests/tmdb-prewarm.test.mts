// Unit tests for src/lib/tmdb-prewarm.ts — prewarmLibraryCache, the cron-driven
// walk of the Plex+Jellyfin libraries that fills the `:details` TmdbCache blobs
// and the TmdbMediaCore column store ahead of user traffic. Pinned here are the
// ORCHESTRATION contracts:
//   - counter correctness of the returned { total, fetched, backfilled,
//     skipped, failed } across every decision the run can make;
//   - the no-TMDB-auth and empty-library short-circuits (zero work, zero
//     fetches);
//   - the skip/backfill/fetch triage: a fresh cache row (>25% of its original
//     TTL remaining) WITH a TmdbMediaCore row skips outright; a fresh row
//     WITHOUT a core row is backfilled from the cached JSON with no live
//     fetch; a missing or sub-threshold row is re-fetched from TMDB;
//   - the cold-miss wire shape — per-type path, the per-type append_to_response
//     list (release_dates/content_ratings ride along for the certification,
//     videos for the trailerKey — the drop-on-rewrite regressions the source
//     comments guard), bearer-only auth — and the cache + core writes it
//     produces (US cert extraction, trailerKey/collection/voteCount
//     preservation, TV season filtering);
//   - per-item failure isolation: a rejected item counts failed and neither
//     its batch-mates nor later batches abort; a corrupt cached blob on the
//     backfill path counts failed the same way;
//   - the CONCURRENCY=5 bound: the sixth stale item's fetch is not issued
//     until the first batch of five has settled;
//   - fetch-level misses: a 404 is a definitive answer (tombstoned, counted
//     `fetched`); a SafeFetchError, any other non-2xx (429/401/5xx) or an
//     unparseable body counts `failed` — a TMDB outage must not report as a
//     successful warm — without throwing out of the page loop;
//   - cross-source dedup on tmdbId:mediaType and the LIBRARY_PAGE_SIZE page
//     buffer (a >500-item walk is processed in two flushes);
//   - parity with the details path: for the same TMDB body the prewarm and
//     getMovieDetails/getTVDetails store the SAME `:details` blob (one builder,
//     buildDetailsMedia), undated titles and a missing production_countries
//     included.
//
// Sibling ownership: tests/library-iterator.test.mts owns the iterator's
// paging contracts (this file only feeds it in-memory library rows);
// tests/tmdb-core-sync.test.mts owns upsertTmdbMediaCore's branch shapes;
// tests/tmdb-cache-ttl.test.mts owns the TTL bucket values (asserted here only
// as loose windows witnessing the releaseDate pass-through).
//
// No DB or network: the library delegates, tmdbCache, and tmdbMediaCore are
// shadowed in-memory (tests/_helpers.mts), globalThis.fetch is scripted, and
// dns/promises.lookup is stubbed so the safe-fetch SSRF resolver never issues
// a real lookup for api.themoviedb.org.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32); // prisma.ts pulls in token-crypto
const TMDB_TOKEN = "test-tmdb-token";
process.env.TMDB_READ_TOKEN = TMDB_TOKEN; // tmdbAuth() reads this per call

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

// Dynamic imports so the stubs above genuinely precede the module-graph load.
const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel, shadowPrismaClientMethod } = await import("./_helpers.mts");
const { LIBRARY_PAGE_SIZE } = await import("../src/lib/library-iterator.ts");
const { prewarmLibraryCache } = await import("../src/lib/tmdb-prewarm.ts");
const { mdblistCacheKey } = await import("../src/lib/mdblist.ts");
const { omdbCacheKey } = await import("../src/lib/omdb.ts");
const { getMovieDetails, getTVDetails } = await import("../src/lib/tmdb.ts");

// No MDBList/OMDb key: the details path's ratings tiers stay off the wire.
shadowPrismaModel(prisma, "setting", { findUnique: async () => null });

// ── in-memory library delegates (key-bound findMany) ────────────────────────
// Minimal faithful model of the where/orderBy/take subset the
// iterator uses — its paging contracts are owned by library-iterator.test.mts.
type MediaType = "MOVIE" | "TV";
// serverInstance is optional here (unlike library-iterator.test.mts's own
// stub, which owns the multi-server paging contract exhaustively) — every
// fixture in this file models a single-server deployment, so the delegate
// below normalizes an absent serverInstance to "" rather than requiring every
// literal row across this file to spell it out.
type Row = { tmdbId: number; mediaType: MediaType; serverInstance?: string };
type LibFindManyArgs = {
  // A follow-up page is bounded strictly after the last key read.
  where: { mediaType: MediaType; OR?: [{ tmdbId: { gt: number } }, { tmdbId: number; serverInstance: { gt: string } }] };
  take: number;
};

const libCalls: { source: "plex" | "jellyfin" }[] = [];
const tables: Record<"plex" | "jellyfin", Row[]> = { plex: [], jellyfin: [] };

function libraryDelegate(source: "plex" | "jellyfin") {
  return {
    findMany: async (args: LibFindManyArgs): Promise<Row[]> => {
      libCalls.push({ source });
      const all = tables[source]
        .filter((r) => r.mediaType === args.where.mediaType)
        .sort((a, b) => a.tmdbId - b.tmdbId || (a.serverInstance ?? "").localeCompare(b.serverInstance ?? ""));
      const bound = args.where.OR;
      const rows = bound
        ? all.filter((r) =>
            r.tmdbId > bound[0].tmdbId.gt
            || (r.tmdbId === bound[1].tmdbId && (r.serverInstance ?? "").localeCompare(bound[1].serverInstance.gt) > 0))
        : all;
      return rows.slice(0, args.take).map((r) => ({ ...r, serverInstance: r.serverInstance ?? "" }));
    },
  };
}

shadowPrismaModel(prisma, "plexLibraryItem", libraryDelegate("plex"));
shadowPrismaModel(prisma, "jellyfinLibraryItem", libraryDelegate("jellyfin"));

// ── tmdbCache stub (freshness reads, backfill reads, setCache writes) ───────
type CacheRow = { key: string; data: string; cachedAt: Date; expiresAt: Date };
const cacheRows = new Map<string, CacheRow>();
const cacheUpserts: CacheRow[] = [];
const cacheFindManyCalls: { keys: string[]; select: Record<string, true> }[] = [];
shadowPrismaModel(prisma, "tmdbCache", {
  findMany: async (args: { where: { key: { in: string[] } }; select: Record<string, true> }) => {
    cacheFindManyCalls.push({ keys: [...args.where.key.in], select: { ...args.select } });
    return args.where.key.in.flatMap((k) => {
      const r = cacheRows.get(k);
      return r ? [{ ...r }] : [];
    });
  },
  // fetchAndStore's carry-forward point read (getCacheStale → findUnique).
  findUnique: async (args: { where: { key: string } }) => cacheRows.get(args.where.key) ?? null,
  upsert: async (args: { where: { key: string }; create: CacheRow }) => {
    cacheUpserts.push(args.create);
    cacheRows.set(args.where.key, args.create);
    return args.create;
  },
});

// ── tmdbMediaCore stub (existence checks + upserts, per-id rejection) ───────
type CoreKey = { tmdbId: number; mediaType: MediaType };
type CoreUpsertArgs = {
  where: { tmdbId_mediaType: CoreKey };
  create: Record<string, unknown> & CoreKey;
  update: Record<string, unknown>;
};
const coreRows = new Set<string>(); // "tmdbId:mediaType"
const coreUpserts: CoreUpsertArgs[] = [];
let coreRejectIds = new Set<number>();
shadowPrismaModel(prisma, "tmdbMediaCore", {
  findMany: async (args: { where: { OR: CoreKey[] } }) =>
    args.where.OR
      .filter((k) => coreRows.has(`${k.tmdbId}:${k.mediaType}`))
      .map((k) => ({ ...k })),
  upsert: async (args: CoreUpsertArgs) => {
    coreUpserts.push(args);
    const k = args.where.tmdbId_mediaType;
    if (coreRejectIds.has(k.tmdbId)) throw new Error(`core store rejected ${k.tmdbId}`);
    coreRows.add(`${k.tmdbId}:${k.mediaType}`);
    return args;
  },
});

// The backfill's batch upsert: an array-form transaction of the stubbed
// upserts above, all or nothing.
let txCalls = 0;
shadowPrismaClientMethod(prisma, "$transaction", async (ops: Promise<unknown>[]) => {
  txCalls++;
  return Promise.all(ops);
});

// ── scripted fetch ──────────────────────────────────────────────────────────
type FetchCall = { url: URL; headers: Headers };
const fetchCalls: FetchCall[] = [];
let respond: (url: URL) => Response | Promise<Response> = () => {
  throw new Error("unexpected fetch — script a responder for this test");
};

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  fetchCalls.push({ url, headers: new Headers(init?.headers) });
  return respond(url);
}) as typeof fetch;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// ── helpers ─────────────────────────────────────────────────────────────────
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

// Seed a cache row with `remainingMs` of a 24h original TTL left. The prewarm's
// freshness rule is "more than 25% of the ORIGINAL TTL remaining" — with a 24h
// TTL the threshold sits at 6h.
function seedCacheRow(key: string, remainingMs: number, data = "{}"): void {
  const expiresAt = new Date(Date.now() + remainingMs);
  const cachedAt = new Date(expiresAt.getTime() - DAY_MS);
  cacheRows.set(key, { key, data, cachedAt, expiresAt });
}

async function flushTasks(rounds: number): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
}

async function settleUntil(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 2000; i++) {
    if (cond()) return;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error(`condition never settled: ${what}`);
}

const ZERO = { total: 0, fetched: 0, missing: 0, backfilled: 0, skipped: 0, failed: 0 };

beforeEach(() => {
  tables.plex = [];
  tables.jellyfin = [];
  libCalls.length = 0;
  cacheRows.clear();
  cacheUpserts.length = 0;
  cacheFindManyCalls.length = 0;
  coreRows.clear();
  coreUpserts.length = 0;
  coreRejectIds = new Set();
  fetchCalls.length = 0;
  warns.length = 0;
  errors.length = 0;
  process.env.TMDB_READ_TOKEN = TMDB_TOKEN;
  respond = () => {
    throw new Error("unexpected fetch — script a responder for this test");
  };
});

// ── short-circuits ──────────────────────────────────────────────────────────

test("no TMDB auth: the zero-counter shape with no library scan and no fetch", async () => {
  tables.plex = [{ tmdbId: 1, mediaType: "MOVIE" }];
  delete process.env.TMDB_READ_TOKEN;
  try {
    assert.deepEqual(await prewarmLibraryCache(), ZERO);
    assert.equal(libCalls.length, 0); // the auth gate precedes the library walk
    assert.equal(fetchCalls.length, 0);
  } finally {
    process.env.TMDB_READ_TOKEN = TMDB_TOKEN;
  }
});

test("empty libraries: all four source/type walks run, zero counters, no cache queries, no fetch", async () => {
  assert.deepEqual(await prewarmLibraryCache(), ZERO);
  assert.equal(libCalls.length, 4); // plex MOVIE/TV + jellyfin MOVIE/TV, one empty page each
  assert.equal(cacheFindManyCalls.length, 0); // flushPage no-ops on an empty buffer
  assert.equal(fetchCalls.length, 0);
});

// ── cold-miss wire + writes ─────────────────────────────────────────────────

test("movie cold miss: exact TMDB wire shape, :details cache write with US cert extraction, core upsert — counted fetched", async () => {
  tables.plex = [{ tmdbId: 550, mediaType: "MOVIE" }];
  respond = () => jsonResponse({
    id: 550,
    title: "Fight Club",
    overview: "An insomniac office worker…",
    poster_path: "/fight-club.jpg",
    backdrop_path: "/fc-backdrop.jpg",
    release_date: "1999-10-15",
    vote_average: 8.4,
    vote_count: 27000,
    genres: [{ id: 18, name: "Drama" }],
    production_countries: [{ iso_3166_1: "US", name: "United States of America" }, { iso_3166_1: "DE", name: "Germany" }],
    belongs_to_collection: { id: 9999, name: "Fight Club Collection" },
    videos: {
      results: [
        { key: "teaser-key", site: "YouTube", type: "Teaser", official: true },
        { key: "unofficial-key", site: "YouTube", type: "Trailer", official: false },
        { key: "official-key", site: "YouTube", type: "Trailer", official: true },
      ],
    },
    release_dates: {
      results: [
        { iso_3166_1: "DE", release_dates: [{ certification: "18" }] },
        { iso_3166_1: "US", release_dates: [{ certification: "" }, { certification: "R" }] },
      ],
    },
  });

  const before = Date.now();
  assert.deepEqual(await prewarmLibraryCache(), { total: 1, fetched: 1, missing: 0, backfilled: 0, skipped: 0, failed: 0 });
  const after = Date.now();

  // Wire: the per-type path, the movie append list (release_dates rides along
  // for the certification), bearer auth, and NO api_key query param.
  assert.equal(fetchCalls.length, 1);
  const call = fetchCalls[0];
  assert.equal(call.url.origin + call.url.pathname, "https://api.themoviedb.org/3/movie/550");
  assert.equal(call.url.searchParams.get("append_to_response"), "keywords,watch/providers,external_ids,release_dates,videos");
  assert.equal(call.url.searchParams.get("api_key"), null);
  assert.equal(call.headers.get("authorization"), `Bearer ${TMDB_TOKEN}`);

  // Cache write: the shared :details key with the normalized essentials. The
  // US certification is the first non-empty release_dates entry.
  assert.equal(cacheUpserts.length, 1);
  const row = cacheUpserts[0];
  assert.equal(row.key, "movie:550:details");
  const blob = JSON.parse(row.data) as Record<string, unknown>;
  assert.equal(blob.id, 550);
  assert.equal(blob.mediaType, "movie");
  assert.equal(blob.title, "Fight Club");
  assert.equal(blob.posterPath, "/fight-club.jpg");
  assert.equal(blob.releaseDate, "1999-10-15");
  assert.equal(blob.releaseYear, "1999");
  assert.equal(blob.certification, "R");
  assert.deepEqual(blob.genres, ["Drama"]);
  assert.equal(blob.voteCount, 27000);
  // The rewrite must preserve the detail-page extras: the official YouTube
  // trailer wins over the unofficial trailer and the teaser, and the movie's
  // collection linkage survives.
  assert.equal(blob.trailerKey, "official-key");
  assert.equal(blob.collectionId, 9999);
  assert.equal(blob.collectionName, "Fight Club Collection");
  // ISO codes stay index-aligned with the display names (localizedProductionCountry
  // needs them; dropping them on rewrite shows non-English viewers the English name).
  assert.deepEqual(blob.productionCountries, ["United States of America", "Germany"]);
  assert.deepEqual(blob.productionCountryCodes, ["US", "DE"]);
  assert.equal("seasons" in blob, false); // movies never carry a seasons array
  // A 1999 release lands in the 30-day back-catalog TTL bucket (loose window —
  // the bucket values are owned by tests/tmdb-cache-ttl.test.mts).
  assert.ok(
    row.expiresAt.getTime() >= before + 30 * DAY_MS && row.expiresAt.getTime() <= after + 30 * DAY_MS,
    "the :details row must carry the releaseDate-derived TTL",
  );

  // Core write mirrors the blob essentials under the MOVIE composite key.
  assert.equal(coreUpserts.length, 1);
  assert.deepEqual(coreUpserts[0].where, { tmdbId_mediaType: { tmdbId: 550, mediaType: "MOVIE" } });
  assert.equal(coreUpserts[0].create.title, "Fight Club");
  assert.equal(coreUpserts[0].create.certification, "R");
});

test("a stale row's unified-ratings fields survive the :details rewrite — carried values, authoritative nulls, and undefined-ness all preserved", async () => {
  // The ratings fields are MDBList/OMDB data assignUnifiedRatings stored into
  // the blob; the prewarm's TMDB fetch cannot re-derive them, so the rewrite
  // must carry them forward (the cert/trailerKey drop-on-rewrite class).
  tables.plex = [
    { tmdbId: 42, mediaType: "MOVIE" },
    { tmdbId: 43, mediaType: "MOVIE" },
  ];
  // 1h left of a 24h TTL ⇒ below the 25% threshold ⇒ refreshed.
  seedCacheRow("movie:42:details", 1 * HOUR_MS, JSON.stringify({
    id: 42, mediaType: "movie", title: "Old Title",
    imdbRating: "8.3", mdblistScore: "77",
    rtAudienceScore: null, // authoritative "no rating" — must survive AS null
    trailerUrl: "https://youtube.com/watch?v=carried", // TMDB-less trailer fallback
  }));
  // 43's prior row has a trailerUrl but the fresh TMDB response carries a real
  // trailer — the never-displace-a-trailerKey guard must drop the trailerUrl.
  seedCacheRow("movie:43:details", 1 * HOUR_MS, JSON.stringify({
    id: 43, mediaType: "movie", title: "Old 43", trailerUrl: "https://youtube.com/watch?v=stale",
  }));
  respond = (url) =>
    url.pathname === "/3/movie/42"
      ? jsonResponse({ id: 42, title: "Fresh Title", release_date: "1999-01-01" }) // no videos ⇒ no trailerKey
      : jsonResponse({
          id: 43, title: "Fresh 43", release_date: "1999-01-01",
          videos: { results: [{ key: "real-key", site: "YouTube", type: "Trailer", official: true }] },
        });

  assert.deepEqual(await prewarmLibraryCache(), { total: 2, fetched: 2, missing: 0, backfilled: 0, skipped: 0, failed: 0 });

  const blob42 = JSON.parse(cacheUpserts.find((u) => u.key === "movie:42:details")!.data) as Record<string, unknown>;
  assert.equal(blob42.title, "Fresh Title"); // the rewrite itself still lands
  assert.equal(blob42.imdbRating, "8.3");
  assert.equal(blob42.mdblistScore, "77");
  assert.equal(blob42.rtAudienceScore, null);
  // Never ratings-fetched fields stay ABSENT (undefined), so the details-path
  // lazy-upgrade trigger (`=== undefined`) can still fire for them.
  assert.equal("imdbVotes" in blob42, false);
  assert.equal(blob42.trailerUrl, "https://youtube.com/watch?v=carried"); // no TMDB trailer ⇒ carried

  const blob43 = JSON.parse(cacheUpserts.find((u) => u.key === "movie:43:details")!.data) as Record<string, unknown>;
  assert.equal(blob43.trailerKey, "real-key");
  assert.equal("trailerUrl" in blob43, false); // a real trailerKey displaces the carried URL
});

test("a rewrite takes the ratings the provider rows hold now, not the ones copied from the previous blob", async () => {
  // A library title's row is rewritten before it ever expires, so a score that
  // was only copied from blob to blob stayed as it was on the first fetch.
  tables.plex = [44, 45, 46, 47].map((tmdbId) => ({ tmdbId, mediaType: "MOVIE" as const }));
  const NO_SCORES = {
    imdbId: null, imdbRating: null, imdbVotes: null, rottenTomatoes: null, rtAudienceScore: null, metacritic: null,
    traktRating: null, letterboxdRating: null, mdblistScore: null, malRating: null, rogerEbertRating: null,
    releasedDigital: null, trailerUrl: null,
  };
  const prior = (id: number, extra: Record<string, unknown>) =>
    seedCacheRow(`movie:${id}:details`, 1 * HOUR_MS, JSON.stringify({ id, mediaType: "movie", title: `Old ${id}`, ...extra }));
  // 44: an old score, and a newer MDBList row (expired rows still count).
  prior(44, { imdbRating: "6.0", mdblistScore: "50", rottenTomatoes: "40%" });
  seedCacheRow(mdblistCacheKey("movie", 44), -1 * HOUR_MS, JSON.stringify({ ...NO_SCORES, imdbRating: "8.1", mdblistScore: "82" }));
  // 45: "nobody rates this" on the blob; OMDb has a score since.
  prior(45, { ...NO_SCORES });
  seedCacheRow(omdbCacheKey("movie", 45), 1 * HOUR_MS, JSON.stringify({ imdbId: "tt45", imdbRating: "7.2", imdbVotes: "900", rottenTomatoes: null, metacritic: null }));
  // 46: "nobody rates this", and no provider row: left unset, so the next
  // detail read asks again.
  prior(46, { ...NO_SCORES, trailerUrl: "https://youtube.com/watch?v=kept" });
  // 47: the provider row says not found: the old score doesn't outlive it.
  prior(47, { imdbRating: "5.5" });
  seedCacheRow(mdblistCacheKey("movie", 47), 1 * HOUR_MS, JSON.stringify({ _notFound: true }));
  respond = (url) => jsonResponse({ id: Number(url.pathname.split("/").pop()), title: "Fresh", release_date: "1999-01-01" });

  assert.equal((await prewarmLibraryCache()).fetched, 4);
  const blob = (id: number) =>
    JSON.parse(cacheUpserts.find((u) => u.key === `movie:${id}:details`)!.data) as Record<string, unknown>;
  assert.equal(blob(44).imdbRating, "8.1");
  assert.equal(blob(44).mdblistScore, "82");
  assert.equal(blob(44).rottenTomatoes, null);
  assert.equal(blob(45).imdbRating, "7.2");
  assert.equal(blob(45).imdbId, "tt45");
  for (const id of [46, 47]) {
    assert.equal("imdbRating" in blob(id), false, `${id}: unset, not a pinned null or an old score`);
    assert.equal("mdblistScore" in blob(id), false);
  }
  assert.equal(blob(46).trailerUrl, "https://youtube.com/watch?v=kept");
  assert.ok(fetchCalls.every((c) => c.url.hostname === "api.themoviedb.org"), "no ratings provider is asked");
});

test("tv cold miss: tv path + tv append list, zero/empty seasons filtered, content_ratings cert, TV core key", async () => {
  tables.jellyfin = [{ tmdbId: 1399, mediaType: "TV" }];
  respond = () => jsonResponse({
    id: 1399,
    name: "Game of Thrones",
    first_air_date: "2011-04-17",
    vote_average: 8.4,
    seasons: [
      { season_number: 0, episode_count: 10 }, // specials — filtered out
      { season_number: 1, episode_count: 10, air_date: "2011-04-17", poster_path: "/s1.jpg", name: "Season 1", overview: "Winter." },
      { season_number: 2, episode_count: 0 }, // no episodes — filtered out
    ],
    videos: {
      results: [
        { key: "vimeo-key", site: "Vimeo", type: "Trailer", official: true }, // non-YouTube — ignored
        { key: "got-teaser", site: "YouTube", type: "Teaser", official: true },
      ],
    },
    content_ratings: {
      results: [
        { iso_3166_1: "GB", rating: "15" },
        { iso_3166_1: "US", rating: "TV-MA" },
      ],
    },
  });

  assert.deepEqual(await prewarmLibraryCache(), { total: 1, fetched: 1, missing: 0, backfilled: 0, skipped: 0, failed: 0 });

  const call = fetchCalls[0];
  assert.equal(call.url.origin + call.url.pathname, "https://api.themoviedb.org/3/tv/1399");
  assert.equal(call.url.searchParams.get("append_to_response"), "seasons,keywords,watch/providers,external_ids,content_ratings,videos");

  assert.equal(cacheUpserts[0].key, "tv:1399:details");
  const blob = JSON.parse(cacheUpserts[0].data) as Record<string, unknown>;
  assert.equal(blob.title, "Game of Thrones");
  assert.equal(blob.releaseYear, "2011");
  assert.equal(blob.certification, "TV-MA"); // the US content_ratings entry, not GB
  assert.equal(blob.trailerKey, "got-teaser"); // YouTube teaser fallback; non-YouTube ignored
  assert.deepEqual(blob.seasons, [
    { seasonNumber: 1, episodeCount: 10, airDate: "2011-04-17", posterPath: "/s1.jpg", name: "Season 1", overview: "Winter." },
  ]);

  assert.deepEqual(coreUpserts[0].where, { tmdbId_mediaType: { tmdbId: 1399, mediaType: "TV" } });
});

// ── skip / backfill / fetch triage ──────────────────────────────────────────

test("the 25% threshold: a fresh row with a core row skips (zero writes); a sub-threshold row is re-fetched", async () => {
  tables.plex = [
    { tmdbId: 20, mediaType: "MOVIE" },
    { tmdbId: 21, mediaType: "MOVIE" },
  ];
  // 24h original TTL: 23h remaining (>6h = 25%) ⇒ fresh; 5h remaining ⇒ refetch.
  seedCacheRow("movie:20:details", 23 * HOUR_MS, JSON.stringify({ id: 20 }));
  seedCacheRow("movie:21:details", 5 * HOUR_MS, JSON.stringify({ id: 21 }));
  coreRows.add("20:MOVIE"); // fresh + core-backed ⇒ skipped, never backfilled

  respond = (url) => {
    assert.equal(url.pathname, "/3/movie/21"); // 20 must never be fetched
    return jsonResponse({ id: 21, title: "Refetched", release_date: "2001-01-01" });
  };

  assert.deepEqual(await prewarmLibraryCache(), { total: 2, fetched: 1, missing: 0, backfilled: 0, skipped: 1, failed: 0 });
  assert.equal(fetchCalls.length, 1);
  // The fresh+core item produced no writes; the refetched one rewrote its blob.
  assert.deepEqual(cacheUpserts.map((u) => u.key), ["movie:21:details"]);
  assert.deepEqual(coreUpserts.map((u) => u.where.tmdbId_mediaType.tmdbId), [21]);
});

test("fresh cache without a core row backfills from the cached JSON — no live fetch; a corrupt blob counts failed", async () => {
  tables.plex = [
    { tmdbId: 30, mediaType: "MOVIE" },
    { tmdbId: 31, mediaType: "MOVIE" },
  ];
  seedCacheRow(
    "movie:30:details",
    20 * HOUR_MS,
    JSON.stringify({
      id: 30, mediaType: "movie", title: "Cached Blob", overview: "",
      posterPath: "/c.jpg", backdropPath: null, releaseDate: "2015-05-05",
      releaseYear: "2015", voteAverage: 6,
    }),
  );
  seedCacheRow("movie:31:details", 20 * HOUR_MS, "{corrupt json"); // fresh but unparseable
  // no core rows for either ⇒ both are backfill candidates

  assert.deepEqual(await prewarmLibraryCache(), { total: 2, fetched: 0, missing: 0, backfilled: 1, skipped: 0, failed: 1 });
  assert.equal(fetchCalls.length, 0); // the whole point of the backfill path
  assert.equal(coreUpserts.length, 1);
  assert.deepEqual(coreUpserts[0].where, { tmdbId_mediaType: { tmdbId: 30, mediaType: "MOVIE" } });
  assert.equal(coreUpserts[0].create.title, "Cached Blob"); // parsed from the row, not fetched
  assert.ok(
    warns.some((w) => w.includes("[prewarm] TmdbMediaCore backfill skipped an unusable cached blob: movie:31:details")),
    "the corrupt blob must be warned with the [prewarm] scope",
  );
});

// ── failure isolation + batching ────────────────────────────────────────────

test("a failing item counts failed without aborting its batch or the next batch", async () => {
  tables.plex = Array.from({ length: 6 }, (_, i): Row => ({ tmdbId: i + 1, mediaType: "MOVIE" }));
  coreRejectIds = new Set([3]); // item 3's core upsert rejects ⇒ its chain rejects
  respond = (url) => {
    const id = Number(url.pathname.split("/").pop());
    return jsonResponse({ id, title: `M${id}`, release_date: "2010-01-01" });
  };

  // 6 stale items = one full CONCURRENCY batch + a single-item batch; the
  // second batch running at all proves the failure did not abort the loop.
  assert.deepEqual(await prewarmLibraryCache(), { total: 6, fetched: 5, missing: 0, backfilled: 0, skipped: 0, failed: 1 });
  assert.equal(fetchCalls.length, 6); // every item was still attempted
  assert.ok(warns.some((w) => w.includes("[prewarm] item failed:")));
  // Batch-mates of the failed item (1,2,4,5) and the next batch (6) all wrote
  // their :details blob — and so did 3 itself (setCache precedes the core
  // upsert that rejected).
  assert.deepEqual(
    cacheUpserts.map((u) => u.key).sort(),
    ["movie:1:details", "movie:2:details", "movie:3:details", "movie:4:details", "movie:5:details", "movie:6:details"],
  );
});

test("stale fetches are bounded at CONCURRENCY=5 — the sixth is issued only after the first batch settles", async () => {
  tables.plex = Array.from({ length: 6 }, (_, i): Row => ({ tmdbId: 100 + i, mediaType: "MOVIE" }));
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  respond = async (url) => {
    await gate; // hold every response until the test releases the batch
    const id = Number(url.pathname.split("/").pop());
    return jsonResponse({ id, title: `M${id}` });
  };

  const run = prewarmLibraryCache();
  await settleUntil(() => fetchCalls.length === 5, "the first batch of five is issued");
  await flushTasks(50); // give a sixth fetch every chance to (wrongly) appear
  assert.equal(fetchCalls.length, 5); // bounded — batch 2 waits on batch 1

  release();
  // NOTE: awaiting the run spans the real ~250ms BATCH_DELAY_MS between batches.
  assert.deepEqual(await run, { total: 6, fetched: 6, missing: 0, backfilled: 0, skipped: 0, failed: 0 });
  assert.equal(fetchCalls.length, 6);
});

test("fetch-level misses: a 404 writes a :missing tombstone and skips on the NEXT run; non-2xx/unparseable write nothing, count failed, and retry", async () => {
  tables.plex = [
    { tmdbId: 40, mediaType: "MOVIE" },
    { tmdbId: 41, mediaType: "MOVIE" },
    { tmdbId: 42, mediaType: "MOVIE" },
  ];
  respond = (url) => {
    const id = Number(url.pathname.split("/").pop());
    if (id === 40) return new Response("gone", { status: 404 });
    if (id === 41) return new Response("boom", { status: 500 });
    return new Response("<html>not json</html>", { status: 200 });
  };

  // The 404 is a definitive answer, counted `missing` (not a refresh); the 500
  // and the unparseable body are TMDB failures and must reach `failed` —
  // counting them fetched reported an outage as a successful warm.
  assert.deepEqual(await prewarmLibraryCache(), { total: 3, fetched: 0, missing: 1, backfilled: 0, skipped: 0, failed: 2 });
  assert.ok(!warns.some((w) => w.includes("[prewarm] item failed:")), "a counted miss is not double-logged");
  // The 404 (a dead library match) writes the negative tombstone — without it
  // every run re-fetched the same dead ids forever. 500/unparseable still
  // write nothing (transient — they must retry next run).
  assert.deepEqual(cacheUpserts.map((u) => u.key), ["movie:40:details:missing"]);
  assert.deepEqual(JSON.parse(cacheUpserts[0].data), { _notFound: true });
  assert.equal(coreUpserts.length, 0);
  assert.ok(warns.some((w) => w.includes("[prewarm] TMDB movie:41 → HTTP 500")));
  assert.ok(warns.some((w) => w.includes("JSON.parse failed")));
  assert.ok(!warns.some((w) => w.includes("movie:40")), "a 404 is silent — the title simply isn't on TMDB");

  // Second run: the tombstoned id skips without a fetch; the transient pair retries.
  fetchCalls.length = 0;
  assert.deepEqual(await prewarmLibraryCache(), { total: 3, fetched: 0, missing: 0, backfilled: 0, skipped: 1, failed: 2 });
  assert.ok(
    !fetchCalls.some((c) => c.url.pathname.endsWith("/movie/40")),
    "a live tombstone must spare the dead id its fetch",
  );
});

test("a TMDB outage (429 / 401 / network SafeFetchError) counts failed, writes nothing, and never aborts the walk", async () => {
  tables.plex = [
    { tmdbId: 50, mediaType: "MOVIE" },
    { tmdbId: 51, mediaType: "MOVIE" },
    { tmdbId: 52, mediaType: "MOVIE" },
    { tmdbId: 53, mediaType: "MOVIE" },
  ];
  respond = (url) => {
    const id = Number(url.pathname.split("/").pop());
    if (id === 50) return new Response("slow down", { status: 429 });
    if (id === 51) return new Response("nope", { status: 401 });
    if (id === 52) throw new TypeError("fetch failed"); // → SafeFetchError("network")
    return jsonResponse({ id, title: `M${id}`, release_date: "2010-01-01" });
  };

  assert.deepEqual(await prewarmLibraryCache(), { total: 4, fetched: 1, missing: 0, backfilled: 0, skipped: 0, failed: 3 });
  assert.deepEqual(cacheUpserts.map((u) => u.key), ["movie:53:details"]);
  assert.ok(warns.some((w) => w.includes("[prewarm] TMDB movie:50 → HTTP 429")));
  assert.ok(warns.some((w) => w.includes("[prewarm] TMDB movie:51 → HTTP 401")));
  assert.ok(warns.some((w) => w.includes("[prewarm] TMDB movie:52 → network")));
});

// ── dedup + page buffering ──────────────────────────────────────────────────

test("cross-source dedup on tmdbId:mediaType and the 500-item page buffer: a 521-title walk processes in two flushes", async () => {
  // plex: movies 1..500 (exactly one full iterator page). jellyfin: movies
  // 481..520 (481..500 are cross-source dups) plus TV 5 (same id as movie 5 —
  // a DISTINCT identity). Everything fresh + core-backed so the test is pure
  // walk/triage with zero fetches.
  tables.plex = Array.from({ length: 500 }, (_, i): Row => ({ tmdbId: i + 1, mediaType: "MOVIE" }));
  tables.jellyfin = [
    ...Array.from({ length: 40 }, (_, i): Row => ({ tmdbId: 481 + i, mediaType: "MOVIE" })),
    { tmdbId: 5, mediaType: "TV" },
  ];
  for (let id = 1; id <= 520; id++) {
    seedCacheRow(`movie:${id}:details`, 20 * HOUR_MS);
    coreRows.add(`${id}:MOVIE`);
  }
  seedCacheRow("tv:5:details", 20 * HOUR_MS);
  coreRows.add("5:TV");

  assert.deepEqual(await prewarmLibraryCache(), { total: 521, fetched: 0, missing: 0, backfilled: 0, skipped: 521, failed: 0 });
  assert.equal(fetchCalls.length, 0);

  // The page buffer flushed once at LIBRARY_PAGE_SIZE and once for the tail:
  // freshness queries of 500 items, then 21 (20 new jellyfin movies + the TV
  // row) — each item contributes its :details key AND its :missing tombstone
  // key, so the key lists are 2× the item counts. The freshness read is the
  // one selecting cachedAt.
  const freshnessCalls = cacheFindManyCalls.filter((c) => "cachedAt" in c.select);
  assert.deepEqual(freshnessCalls.map((c) => c.keys.length), [LIBRARY_PAGE_SIZE * 2, 42]);
  assert.equal(freshnessCalls[0].keys[0], "movie:1:details");
  assert.ok(freshnessCalls[1].keys.includes("tv:5:details"));
  assert.ok(freshnessCalls[1].keys.includes("tv:5:details:missing"));
});

// ── parity with the details path ────────────────────────────────────────────

test("the prewarm and the details path store the same :details blob for the same TMDB body", async () => {
  const movieBody = {
    id: 801, title: "Parity Film", original_title: "Film de parité", overview: "o",
    poster_path: "/p.jpg", backdrop_path: null, release_date: "", vote_average: 6.1, vote_count: 40,
    genres: [{ id: 18, name: "Drama" }], production_companies: [{ id: 1, name: "Studio" }],
    origin_country: ["JP"], // and no production_countries
    spoken_languages: [{ iso_639_1: "ja", english_name: "Japanese" }], original_language: "ja",
    tagline: "", status: "Released", runtime: 101, homepage: "", budget: 0, revenue: 0,
    keywords: { keywords: [{ id: 5, name: "kw" }] }, "watch/providers": { results: {} },
    external_ids: { imdb_id: "tt0000801" },
    release_dates: { results: [{ iso_3166_1: "US", release_dates: [{ certification: "PG", type: 3 }] }] },
    videos: { results: [] }, belongs_to_collection: { id: 9, name: "Parity Collection" },
  };
  const tvBody = {
    id: 802, name: "Parity Show", overview: "", poster_path: null, backdrop_path: null,
    first_air_date: "", last_air_date: null, vote_average: 0, vote_count: 0,
    networks: [{ id: 3, name: "Net" }], production_countries: [], origin_country: ["KR"],
    episode_run_time: [45], number_of_seasons: 1, number_of_episodes: 2, in_production: true, type: "Scripted",
    next_episode_to_air: { air_date: "2030-01-01" },
    seasons: [{ season_number: 0, episode_count: 3 }, { season_number: 1, episode_count: 2, air_date: null, poster_path: null, name: "Season 1", overview: "" }],
    content_ratings: { results: [{ iso_3166_1: "US", rating: "TV-14" }] },
    external_ids: { imdb_id: "tt0000802", tvdb_id: 99 },
    "watch/providers": { results: { US: { flatrate: [{ provider_id: 8, provider_name: "Stream", logo_path: null }] } } },
    videos: { results: [{ key: "k", site: "YouTube", type: "Trailer", official: true }] },
  };
  respond = (url) => {
    if (url.pathname === "/3/movie/801") return jsonResponse(movieBody);
    if (url.pathname === "/3/tv/802") return jsonResponse(tvBody);
    throw new Error(`unexpected fetch ${url.pathname}`);
  };

  tables.plex = [{ tmdbId: 801, mediaType: "MOVIE" }, { tmdbId: 802, mediaType: "TV" }];
  assert.deepEqual(await prewarmLibraryCache(), { total: 2, fetched: 2, missing: 0, backfilled: 0, skipped: 0, failed: 0 });
  const prewarmed = (key: string) => JSON.parse(cacheRows.get(key)!.data) as Record<string, unknown>;
  const fromPrewarm = { movie: prewarmed("movie:801:details"), tv: prewarmed("tv:802:details") };

  cacheRows.clear();
  await getMovieDetails(801);
  await getTVDetails(802);
  assert.deepEqual(prewarmed("movie:801:details"), fromPrewarm.movie);
  assert.deepEqual(prewarmed("tv:802:details"), fromPrewarm.tv);

  // The conventions both writers now share.
  assert.equal(fromPrewarm.movie.releaseDate, null, "an undated title stores null, not \"\"");
  assert.equal(fromPrewarm.movie.releaseYear, null);
  assert.deepEqual(fromPrewarm.movie.originCountryCodes, ["JP"], "a movie falls back to origin_country");
  assert.equal("tagline" in fromPrewarm.movie, false, "absent data stays absent");
  assert.equal(fromPrewarm.movie.imdbId, "tt0000801");
  assert.equal(fromPrewarm.tv.tvdbId, 99);
  assert.deepEqual(fromPrewarm.tv.originCountryCodes, ["KR"]);
});

test("the backfill writes a page's core rows in ONE transaction, takes the media type from the library item, and refuses a blob of the wrong shape", async () => {
  tables.plex = [
    { tmdbId: 60, mediaType: "TV" },
    { tmdbId: 61, mediaType: "MOVIE" },
    { tmdbId: 62, mediaType: "MOVIE" },
  ];
  // No mediaType in the blob: it used to be filed as TV whatever the item was.
  seedCacheRow("tv:60:details", 20 * HOUR_MS, JSON.stringify({ id: 60, title: "Show", releaseDate: "2020-01-01" }));
  seedCacheRow("movie:61:details", 20 * HOUR_MS, JSON.stringify({ id: 61, title: "Film", releaseDate: "2020-01-01" }));
  seedCacheRow("movie:62:details", 20 * HOUR_MS, JSON.stringify({ id: 62, title: 62 }));
  txCalls = 0;
  assert.deepEqual(await prewarmLibraryCache(), { total: 3, fetched: 0, missing: 0, backfilled: 2, skipped: 0, failed: 1 });
  assert.equal(txCalls, 1);
  assert.deepEqual(
    coreUpserts.map((u) => u.where.tmdbId_mediaType).sort((a, b) => a.tmdbId - b.tmdbId),
    [{ tmdbId: 60, mediaType: "TV" }, { tmdbId: 61, mediaType: "MOVIE" }],
  );
});

test("a failed batch falls back to one row at a time, so one bad row costs only itself", async () => {
  tables.plex = [
    { tmdbId: 70, mediaType: "MOVIE" },
    { tmdbId: 71, mediaType: "MOVIE" },
  ];
  seedCacheRow("movie:70:details", 20 * HOUR_MS, JSON.stringify({ id: 70, title: "A" }));
  seedCacheRow("movie:71:details", 20 * HOUR_MS, JSON.stringify({ id: 71, title: "B" }));
  coreRejectIds = new Set([71]);
  assert.deepEqual(await prewarmLibraryCache(), { total: 2, fetched: 0, missing: 0, backfilled: 1, skipped: 0, failed: 1 });
});

// ── the Warm Cache button's number ──────────────────────────────────────────

test("countTitlesToWarm counts exactly what the next run fetches: fresh rows and tombstones are done, whatever their TTL", async () => {
  const { countTitlesToWarm } = await import("../src/lib/tmdb-prewarm.ts");
  tables.plex = [1, 2, 3, 4].map((tmdbId) => ({ tmdbId, mediaType: "MOVIE" as const }));
  tables.jellyfin = [{ tmdbId: 1, mediaType: "MOVIE" }];
  seedCacheRow("movie:1:details", 20 * HOUR_MS); // a 24 h row the run leaves alone, days short of any fixed threshold
  seedCacheRow("movie:2:details", 1 * HOUR_MS);  // nearly spent: refetched
  seedCacheRow("movie:3:details:missing", 20 * HOUR_MS); // TMDB has no such title
  coreRows.add("1:MOVIE");
  const items = [...tables.plex, ...tables.jellyfin];
  assert.equal(await countTitlesToWarm(items), 2, "2 (nearly spent) and 4 (never cached), each once");

  respond = (url) => jsonResponse({ id: Number(url.pathname.split("/").pop()), title: "T", release_date: "1999-01-01" });
  const run = await prewarmLibraryCache();
  assert.equal(run.fetched, 2, "the run fetches what was counted");
  assert.equal(await countTitlesToWarm(items), 0, "and a full warm leaves nothing to warm");
  assert.equal(await countTitlesToWarm([]), 0);
});

test("countTitlesToWarm reads a large library in key lists under the bind-parameter limit", async () => {
  const { countTitlesToWarm } = await import("../src/lib/tmdb-prewarm.ts");
  const items = Array.from({ length: 20_000 }, (_, i) => ({ tmdbId: i + 1, mediaType: "TV" as const }));
  assert.equal(await countTitlesToWarm(items), 20_000);
  assert.ok(cacheFindManyCalls.every((c) => c.keys.length <= 10_000));
  assert.equal(cacheFindManyCalls.reduce((n, c) => n + c.keys.length, 0), 40_000);
});
