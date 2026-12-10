// The detached TmdbMediaCore list syncs run ONE at a time, process-wide. Each
// is a transaction of one upsert per title on a single pooled connection, and
// a page that loads several cold lists used to start that many together and
// take most of the pool. Pinned: never two in flight, order kept, and a failed
// run rejects only its own caller.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { TmdbMedia } from "../src/lib/tmdb-types.ts";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32); // prisma.ts pulls in token-crypto

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel, shadowPrismaClientMethod } = await import("./_helpers.mts");
const { syncTmdbMediaCore } = await import("../src/lib/tmdb-core-sync.ts");
// A second copy of the module, as another server chunk would hold (guardrail 27a).
const otherChunkSpecifier = "../src/lib/tmdb-core-sync.ts?chunk=other";
const otherChunk = (await import(otherChunkSpecifier)) as typeof import("../src/lib/tmdb-core-sync.ts");

shadowPrismaModel(prisma, "tmdbMediaCore", {
  upsert: (args: { where: { tmdbId_mediaType: { tmdbId: number } } }) => Promise.resolve(args.where.tmdbId_mediaType.tmdbId),
  updateMany: () => Promise.resolve({ count: 0 }),
});

let inFlight = 0;
let peak = 0;
const order: number[] = [];
let failFor: number | null = null;
shadowPrismaClientMethod(prisma, "$transaction", async (ops: Promise<unknown>[]): Promise<unknown[]> => {
  inFlight++;
  peak = Math.max(peak, inFlight);
  try {
    const results = await Promise.all(ops);
    const first = results[0] as number;
    order.push(first);
    // Hold the "connection" across a few turns of the loop.
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (failFor === first) throw new Error("simulated transaction failure");
    return results;
  } finally {
    inFlight--;
  }
});

const list = (id: number): TmdbMedia[] => [{
  id, mediaType: "movie", title: `Title ${id}`, overview: "", posterPath: null, backdropPath: null, releaseDate: null, releaseYear: "2020", voteAverage: 5,
}];

beforeEach(() => {
  inFlight = 0;
  peak = 0;
  order.length = 0;
  failFor = null;
});

test("list syncs started together run one at a time, in the order they were started", async () => {
  await Promise.all([1, 2, 3, 4, 5].map((id) => syncTmdbMediaCore(list(id))));
  assert.equal(peak, 1, "never two transactions in flight");
  assert.deepEqual(order, [1, 2, 3, 4, 5]);
});

test("the line is process-wide: another chunk's copy of the module waits in it too", async () => {
  await Promise.all([syncTmdbMediaCore(list(1)), otherChunk.syncTmdbMediaCore(list(2)), syncTmdbMediaCore(list(3))]);
  assert.equal(peak, 1);
  assert.deepEqual(order, [1, 2, 3]);
});

test("a failed sync rejects its own caller and the ones behind it still run", async () => {
  failFor = 2;
  const settled = await Promise.allSettled([1, 2, 3].map((id) => syncTmdbMediaCore(list(id))));
  assert.deepEqual(settled.map((s) => s.status), ["fulfilled", "rejected", "fulfilled"]);
  assert.deepEqual(order, [1, 2, 3]);
});

test("an empty list takes no place in the line", async () => {
  await syncTmdbMediaCore([]);
  assert.deepEqual(order, []);
});
