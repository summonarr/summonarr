// The budgeted single-title ratings read (fetchUnifiedRatings with `admitCold`,
// src/lib/omdb-availability.ts — what GET /api/ratings calls) first reads the
// title's two cached rows to decide whether it is cold. When those rows are
// fresh and already settle the answer, that read IS the answer: the getters are
// not asked to read the same rows again. Anything else (a stale row that needs
// its refresh started, a not-found pair) still goes through the getters.
//
// The un-budgeted call is the reference: for every case the budgeted answer
// must equal it.
//
// No DB or network: prisma is shadowed in-memory; no API key is stored and
// fetch throws.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
console.warn = () => {};
console.error = () => {};

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel } = await import("./_helpers.mts");
const { fetchUnifiedRatings } = await import("../src/lib/omdb-availability.ts");
const { mdblistCacheKey } = await import("../src/lib/mdblist.ts");
const { omdbCacheKey } = await import("../src/lib/omdb.ts");

type CacheRow = { key: string; data: string; cachedAt: Date; expiresAt: Date };
const cacheRows = new Map<string, CacheRow>();
let cacheReads = 0;
shadowPrismaModel(prisma, "tmdbCache", {
  findUnique: async (args: { where: { key: string } }) => {
    cacheReads++;
    return cacheRows.get(args.where.key) ?? null;
  },
  upsert: async (args: { where: { key: string }; create: CacheRow }) => args.create,
  deleteMany: async () => ({ count: 0 }),
});
shadowPrismaModel(prisma, "setting", { findUnique: async () => null });
shadowPrismaModel(prisma, "tmdbMediaCore", { findUnique: async () => null });
globalThis.fetch = (async () => {
  throw new Error("no upstream call is expected");
}) as typeof fetch;

const HOUR = 3_600_000;
function seed(key: string, value: unknown, fresh = true): void {
  cacheRows.set(key, {
    key,
    data: JSON.stringify(value),
    cachedAt: new Date(Date.now() - 2 * HOUR),
    expiresAt: new Date(Date.now() + (fresh ? HOUR : -HOUR)),
  });
}

const EMPTY_MDB = {
  imdbId: null, imdbRating: null, imdbVotes: null, rottenTomatoes: null, rtAudienceScore: null,
  metacritic: null, traktRating: null, letterboxdRating: null, mdblistScore: null, malRating: null,
  rogerEbertRating: null, releasedDigital: null, trailerUrl: null,
};
const OMDB_HIT = { imdbId: "tt0137523", imdbRating: "8.8", imdbVotes: "2,000,000", rottenTomatoes: "79%", metacritic: "66" };
const NOT_FOUND = { _notFound: true };
const ID = 550;
const MDB_KEY = mdblistCacheKey("movie", ID);
const OMDB_KEY = omdbCacheKey("movie", ID);

let admitted = 0;
const admitCold = () => {
  admitted++;
  return true;
};

// The budgeted answer and how many cache rows it read, beside the live answer.
async function both() {
  const live = await fetchUnifiedRatings(ID, "movie");
  cacheReads = 0;
  admitted = 0;
  const budgeted = await fetchUnifiedRatings(ID, "movie", undefined, undefined, { admitCold });
  return { live, budgeted, reads: cacheReads };
}

beforeEach(() => {
  cacheRows.clear();
  cacheReads = 0;
});

test("a fresh scored MDBList row with an OMDb row beside it is answered from the two rows already read", async () => {
  seed(MDB_KEY, { ...EMPTY_MDB, traktRating: "81", trailerUrl: "https://example.com/t" });
  seed(OMDB_KEY, OMDB_HIT, false); // the overlay reads it at any age
  const { live, budgeted, reads } = await both();
  assert.equal(reads, 2);
  assert.equal(admitted, 0, "a warm title is never charged to the cold budget");
  assert.deepEqual(budgeted, live);
  assert.equal(budgeted.data?.imdbRating, "8.8");
  assert.equal(budgeted.data?.traktRating, "81");
});

test("a fresh, fully scored MDBList row alone is answered from the first read", async () => {
  seed(MDB_KEY, { ...EMPTY_MDB, imdbId: "tt1", imdbRating: "7.0", imdbVotes: "10", rottenTomatoes: "50%", metacritic: "55" });
  const { live, budgeted, reads } = await both();
  assert.equal(reads, 2);
  assert.deepEqual(budgeted, live);
});

test("a fresh MDBList miss beside a fresh OMDb hit is answered from the first read", async () => {
  seed(MDB_KEY, NOT_FOUND);
  seed(OMDB_KEY, OMDB_HIT);
  const { live, budgeted, reads } = await both();
  assert.equal(reads, 2);
  assert.deepEqual(budgeted, live);
  assert.equal(budgeted.found, true);
});

test("a stale row still goes through the getters, which own its refresh", async () => {
  seed(MDB_KEY, { ...EMPTY_MDB, traktRating: "81" }, false);
  seed(OMDB_KEY, OMDB_HIT);
  const stale = await both();
  assert.ok(stale.reads > 2, "the stale MDBList row is handed to its getter");
  assert.deepEqual(stale.budgeted, stale.live);

  seed(MDB_KEY, NOT_FOUND);
  seed(OMDB_KEY, OMDB_HIT, false);
  const staleOmdb = await both();
  assert.ok(staleOmdb.reads > 2, "the stale OMDb row is handed to its getter");
  assert.deepEqual(staleOmdb.budgeted, staleOmdb.live);
});

test("two fresh misses keep the live path's verdict: an authoritative 'no ratings', not a transient one", async () => {
  seed(MDB_KEY, NOT_FOUND);
  seed(OMDB_KEY, NOT_FOUND);
  const { live, budgeted } = await both();
  assert.deepEqual(budgeted, live);
  assert.equal(budgeted.found, false);
  assert.ok(!budgeted.transient);
});
