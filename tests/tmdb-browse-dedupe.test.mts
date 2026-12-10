// Two bounds on what browsing costs upstream (src/lib/tmdb.ts):
//   - a discover minRating is kept to one decimal place, so near-identical
//     values share one cache row and one TMDB call instead of minting a row
//     per float;
//   - the single-key readers (a popular/discover page, a person, the genre
//     list, watch providers, a collection) share one TMDB call between
//     concurrent cold callers.
//
// No DB or network: prisma is shadowed in-memory, fetch is scripted and
// dns/promises.lookup is stubbed.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
process.env.TMDB_READ_TOKEN = "test-tmdb-read-token";

const fakeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;
if ((dns as { lookup: unknown }).lookup !== fakeLookup) {
  throw new Error("could not stub dns.lookup");
}

console.warn = () => {};
console.error = () => {};

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel, shadowPrismaClientMethod } = await import("./_helpers.mts");
const {
  discoverMoviesPage,
  getPopularMoviesPage,
  getPersonDetails,
  getMovieGenres,
  getWatchProviders,
  getMovieCollection,
  __resetTmdbBackoffsForTests,
} = await import("../src/lib/tmdb.ts");

type CacheRow = { key: string; data: string; cachedAt: Date; expiresAt: Date };
const cacheRows = new Map<string, CacheRow>();
shadowPrismaModel(prisma, "tmdbCache", {
  findUnique: async (args: { where: { key: string } }) => cacheRows.get(args.where.key) ?? null,
  upsert: async (args: { where: { key: string }; create: CacheRow }) => {
    cacheRows.set(args.where.key, args.create);
    return args.create;
  },
  deleteMany: async () => ({ count: 0 }),
});
shadowPrismaModel(prisma, "setting", { findUnique: async () => null });
shadowPrismaModel(prisma, "tmdbMediaCore", {
  upsert: async (args: unknown) => args,
  updateMany: async () => ({ count: 0 }),
});
shadowPrismaClientMethod(prisma, "$transaction", async (ops: unknown): Promise<unknown> =>
  Array.isArray(ops) ? Promise.all(ops) : (ops as (tx: unknown) => unknown)(prisma),
);

const fetched: URL[] = [];
let respond: (url: URL) => unknown = () => ({});
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = new URL(String(input));
  fetched.push(url);
  // Answer a turn later, so a second caller always arrives mid-flight.
  await new Promise((resolve) => setTimeout(resolve, 5));
  return new Response(JSON.stringify(respond(url)), { status: 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;

const movie = (id: number) => ({
  id, title: `Movie ${id}`, overview: "", poster_path: `/p${id}.jpg`, backdrop_path: null,
  release_date: "2021-10-22", vote_average: 7.8, vote_count: 1200,
});
const page = (results: unknown[]) => ({ results, total_pages: 1, total_results: results.length });

beforeEach(() => {
  __resetTmdbBackoffsForTests();
  cacheRows.clear();
  fetched.length = 0;
});

test("minRating is kept to one decimal place: near-identical values are one cache row and one TMDB call", async () => {
  respond = () => page([movie(1)]);
  await discoverMoviesPage({ minRating: "7.1" }, 1);
  await discoverMoviesPage({ minRating: "7.10000001" }, 1);
  await discoverMoviesPage({ minRating: "7.0999999" }, 1);
  assert.equal(fetched.length, 1);
  assert.equal(fetched[0].searchParams.get("vote_average.gte"), "7.1");
  assert.equal([...cacheRows.keys()].filter((k) => k.startsWith("discover:movie:")).length, 1);

  // Whole and half steps (what the filter offers) pass through unchanged, and
  // the 0..10 clamp still applies.
  fetched.length = 0;
  await discoverMoviesPage({ minRating: "7.5" }, 1);
  await discoverMoviesPage({ minRating: "8" }, 1);
  await discoverMoviesPage({ minRating: "15" }, 1);
  await discoverMoviesPage({ minRating: "1e-7" }, 1);
  assert.deepEqual(fetched.map((u) => u.searchParams.get("vote_average.gte")), ["7.5", "8", "10", "0"]);
});

test("concurrent cold readers of one key share a single TMDB call", async () => {
  respond = () => page([movie(2)]);
  const [a, b] = await Promise.all([getPopularMoviesPage(2), getPopularMoviesPage(2)]);
  assert.equal(fetched.length, 1, "popular page");
  assert.equal(a, b);

  fetched.length = 0;
  respond = () => page([movie(3)]);
  await Promise.all([discoverMoviesPage({ genreId: "28" }, 1), discoverMoviesPage({ genreId: "28" }, 1)]);
  assert.equal(fetched.length, 1, "discover page");

  fetched.length = 0;
  respond = () => ({ id: 9, name: "Someone", combined_credits: { cast: [] } });
  await Promise.all([getPersonDetails(9), getPersonDetails(9)]);
  assert.equal(fetched.length, 1, "person");

  fetched.length = 0;
  respond = () => ({ genres: [{ id: 28, name: "Action" }] });
  await Promise.all([getMovieGenres(), getMovieGenres()]);
  assert.equal(fetched.length, 1, "genres");

  fetched.length = 0;
  respond = () => ({ results: [{ provider_id: 8, provider_name: "Netflix", logo_path: "/n.png" }] });
  await Promise.all([getWatchProviders("movie", "US"), getWatchProviders("movie", "us")]);
  assert.equal(fetched.length, 1, "watch providers");

  fetched.length = 0;
  respond = () => ({ id: 77, parts: [movie(4), movie(5)] });
  await Promise.all([getMovieCollection(77), getMovieCollection(77)]);
  assert.equal(fetched.length, 1, "collection");
});

test("different keys are still read independently", async () => {
  respond = () => page([movie(6)]);
  await Promise.all([getPopularMoviesPage(1), getPopularMoviesPage(2)]);
  assert.equal(fetched.length, 2);
});
