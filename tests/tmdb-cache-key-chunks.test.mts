// The TmdbCache batch readers (src/lib/tmdb-cache.ts) take library-sized key
// lists from their callers, so they chunk the `in` list themselves: one
// statement per CACHE_KEY_CHUNK keys, awaited in turn, each distinct key once.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.TOKEN_ENCRYPTION_KEY ??= "ab".repeat(32);
process.env.DATABASE_URL ??= "postgresql://unit:unit@127.0.0.1:9/never_connects";

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel } = await import("./_helpers.mts");
const { getCacheMany, getCacheStaleMany, CACHE_KEY_CHUNK } = await import("../src/lib/tmdb-cache.ts");

type Row = { key: string; data: string; expiresAt: Date };
const rows = new Map<string, Row>();
const reads: string[][] = [];
const deletes: string[][] = [];
let inFlight = 0;
let peak = 0;

shadowPrismaModel(prisma, "tmdbCache", {
  findMany: async (args: { where: { key: { in: string[] } } }): Promise<Row[]> => {
    reads.push([...args.where.key.in]);
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setImmediate(resolve));
    inFlight--;
    return args.where.key.in.map((k) => rows.get(k)).filter((r): r is Row => r !== undefined);
  },
  deleteMany: async (args: { where: { key: { in: string[] } } }) => {
    deletes.push([...args.where.key.in]);
    return { count: 0 };
  },
});

beforeEach(() => {
  rows.clear();
  reads.length = 0;
  deletes.length = 0;
  inFlight = 0;
  peak = 0;
});

const put = (key: string, expiresInMs: number) => rows.set(key, { key, data: JSON.stringify({ k: key }), expiresAt: new Date(Date.now() + expiresInMs) });

test("getCacheMany reads a list past the chunk size in sequential chunks and still answers every key", async () => {
  const keys = Array.from({ length: CACHE_KEY_CHUNK * 2 + 3 }, (_, i) => `imdb-to-tmdb:tt${i}`);
  put(keys[0], 60_000);
  put(keys[CACHE_KEY_CHUNK], 60_000);
  put(keys[keys.length - 1], 60_000);

  const out = await getCacheMany<{ k: string }>(keys);

  assert.deepEqual(reads.map((r) => r.length), [CACHE_KEY_CHUNK, CACHE_KEY_CHUNK, 3]);
  assert.equal(peak, 1, "one statement at a time");
  assert.deepEqual([...out.keys()].sort(), [keys[0], keys[CACHE_KEY_CHUNK], keys[keys.length - 1]].sort());
  assert.ok(CACHE_KEY_CHUNK < 32_766);
});

test("a key repeated in the list is sent once", async () => {
  put("a", 60_000);
  const out = await getCacheMany<{ k: string }>(["a", "b", "a", "b", "a"]);
  assert.deepEqual(reads, [["a", "b"]]);
  assert.deepEqual(out.get("a"), { k: "a" });
});

test("the lazy delete of expired rows is chunked too", async () => {
  const keys = Array.from({ length: CACHE_KEY_CHUNK + 2 }, (_, i) => `search:${i}`);
  for (const k of keys) put(k, -1_000);
  const out = await getCacheMany(keys);
  assert.equal(out.size, 0);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(deletes.map((d) => d.length), [CACHE_KEY_CHUNK, 2]);
});

test("getCacheStaleMany chunks the same way and keeps per-row staleness", async () => {
  const keys = Array.from({ length: CACHE_KEY_CHUNK + 1 }, (_, i) => `omdb:tmdb:${i}`);
  put(keys[0], -1_000);
  put(keys[CACHE_KEY_CHUNK], 60_000);
  const out = await getCacheStaleMany<{ k: string }>([...keys, keys[0]]);
  assert.deepEqual(reads.map((r) => r.length), [CACHE_KEY_CHUNK, 1]);
  assert.equal(peak, 1);
  assert.equal(out.get(keys[0])?.isStale, true);
  assert.equal(out.get(keys[CACHE_KEY_CHUNK])?.isStale, false);
  assert.equal(deletes.length, 0, "a stale read never deletes");
});
