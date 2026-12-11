// The download-queue membership cache and its in-flight map are process-wide
// (src/lib/arr-queue-cache.ts, guardrail 27a). Turbopack copies a lib module
// into every server chunk that imports it; as plain module state, the webhook
// chunk and the sync chunk each walked the same instance's queue inside one
// 15-second window, and each kept its own stale fallback.
//
// A second chunk is a cache-busted second import of the module.
// No DB, no network: prisma.setting is shadowed, dns.lookup is stubbed, the
// arr is an RFC1918 IP literal and globalThis.fetch is scripted.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";

process.env.NEXTAUTH_SECRET ??= "unit-test-session-secret-0123456789abcdef";
process.env.TOKEN_ENCRYPTION_KEY ??= "ab".repeat(32);
process.env.DATABASE_URL ??= "postgresql://unit:unit@127.0.0.1:9/never_connects";
delete process.env.TMDB_READ_TOKEN;

const fakeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;
if ((dns as { lookup: unknown }).lookup !== fakeLookup) throw new Error("could not stub dns.lookup");
console.warn = () => {};
console.error = () => {};

let queueReads = 0;
let release: (() => void) | null = null;
let gate: Promise<void> | null = null;
let fail = false;
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = new URL(String(input));
  if (url.pathname !== "/api/v3/queue") throw new Error(`unexpected fetch ${url}`);
  queueReads++;
  if (gate) await gate;
  if (fail) return new Response("down", { status: 503 });
  return new Response(JSON.stringify({ records: [{ movie: { tmdbId: 603 } }], totalRecords: 1 }), {
    status: 200, headers: { "content-type": "application/json" },
  });
}) as unknown as typeof fetch;

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel } = await import("./_helpers.mts");
const settings = new Map<string, string>();
shadowPrismaModel(prisma, "setting", {
  findMany: async (args: { where: { key: { in: string[] } } }) =>
    args.where.key.in.filter((k) => settings.has(k)).map((k) => ({ key: k, value: settings.get(k)! })),
  findUnique: async (args: { where: { key: string } }) => {
    const value = settings.get(args.where.key);
    return value === undefined ? null : { key: args.where.key, value };
  },
});

type QueueModule = typeof import("../src/lib/arr-queue-cache.ts");
const chunkA: QueueModule = await import("../src/lib/arr-queue-cache.ts");
const secondChunk = "../src/lib/arr-queue-cache.ts?chunk=second";
const chunkB: QueueModule = await import(secondChunk);

let instance = 0;
beforeEach(() => {
  instance++;
  settings.clear();
  settings.set("radarrUrl", `http://10.0.21.${instance}:7878`);
  settings.set("radarrApiKey", "radarr-key");
  queueReads = 0;
  gate = null;
  release = null;
  fail = false;
  chunkA._resetQueueCacheForTests();
});

test("the second import really is a separate copy of the module", () => {
  assert.notEqual(chunkA.isMovieDownloadingInRadarr, chunkB.isMovieDownloadingInRadarr);
});

test("a queue one chunk has read is answered from the cache in another: one walk, not one per chunk", async () => {
  assert.equal(await chunkA.isMovieDownloadingInRadarr(603), true);
  assert.equal(await chunkB.isMovieDownloadingInRadarr(603), true);
  assert.equal(await chunkB.isMovieDownloadingInRadarr(999), false);
  assert.equal(queueReads, 1);
});

test("concurrent misses in two chunks share one walk", async () => {
  gate = new Promise<void>((r) => { release = r; });
  const a = chunkA.isMovieDownloadingInRadarr(603);
  const b = chunkB.isMovieDownloadingInRadarr(603);
  await new Promise((r) => setTimeout(r, 20));
  release!();
  assert.deepEqual(await Promise.all([a, b]), [true, true]);
  assert.equal(queueReads, 1);
});

test("a chunk that never read the queue itself still falls back on another chunk's recent state when the read fails", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  assert.equal(await chunkA.isMovieDownloadingInRadarr(603), true);
  // Past the 15 s cache, inside the stale window.
  t.mock.timers.tick(20_000);
  fail = true;
  assert.equal(await chunkB.isMovieDownloadingInRadarr(603), true, "served from the shared stale state, not unknown");
});
