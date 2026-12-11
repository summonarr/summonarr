// Bounds on what an arr's answer can cost, whatever it sends:
//   - a paged history / blocklist read keeps at most the page asked for, so a
//     page of 5,000 records never becomes 5,000 projected rows or 5,000 title
//     lookups;
//   - the Why? status keeps a bounded prefix of a title's history;
//   - a release's free text (title, indexer, rejection reasons) is bounded and
//     its rejection reasons have credentials masked.
//
// No DB, no network: prisma's Setting model is shadowed in memory, dns.lookup
// is stubbed, the arr is an RFC1918 literal and globalThis.fetch is scripted.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
process.env.NEXTAUTH_SECRET = "paged-bounds-test-secret-0123456789abcdef";
process.env.AUTH_URL = "http://localhost:3000";
(process.env as Record<string, string | undefined>).NODE_ENV = "test";

const fakeLookup = async () => [{ address: "10.0.0.250", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;
if ((dns as { lookup: unknown }).lookup !== fakeLookup) throw new Error("could not stub dns.lookup");
console.warn = () => {};
console.error = () => {};

const RADARR = "http://10.0.0.5:7878";
let paths: string[] = [];
let responder: (url: URL) => unknown = () => { throw new Error("unscripted"); };
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = new URL(String(input));
  paths.push(url.pathname);
  return new Response(JSON.stringify(responder(url)), { status: 200, headers: { "content-type": "application/json" } });
}) as unknown as typeof fetch;

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel } = await import("./_helpers.mts");
const settings = new Map<string, string>([["radarrUrl", RADARR], ["radarrApiKey", "radarr-key"]]);
shadowPrismaModel(prisma, "setting", {
  findMany: async (args?: { where?: { key?: { in?: string[] } } }) => {
    const keys = args?.where?.key?.in;
    return [...settings.entries()].filter(([k]) => !keys || keys.includes(k)).map(([key, value]) => ({ key, value }));
  },
  findUnique: async (args: { where: { key: string } }) => {
    const v = settings.get(args.where.key);
    return v === undefined ? null : { key: args.where.key, value: v };
  },
  upsert: async () => ({}),
});

const { loadBlocklistPage, loadHistoryPage } = await import("../src/lib/arr-history-data.ts");
const { MAX_STATUS_HISTORY_RECORDS, ownHistoryRecords } = await import("../src/lib/request-arr-status-data.ts");
const { MAX_REJECTIONS, toArrRelease } = await import("../src/lib/arr-releases.ts");
const { PROJECTION_SCAN_FACTOR } = await import("../src/lib/arr-parse.ts");

beforeEach(() => {
  paths = [];
});

const OVERSIZED = 5_000;

test("a blocklist page keeps at most the page asked for — and looks up at most that many titles", async () => {
  responder = (url) => {
    if (url.pathname === "/api/v3/blocklist") {
      // Every record a distinct movie with no embedded title: each kept row costs one lookup.
      return { page: 1, pageSize: 50, totalRecords: OVERSIZED, records: Array.from({ length: OVERSIZED }, (_, i) => ({ id: i + 1, movieId: 900_000 + i, sourceTitle: `Release.${i}` })) };
    }
    return { title: "A Movie", year: 2024, tmdbId: 5 };
  };
  const page = await loadBlocklistPage("radarr", "", { page: 1, pageSize: 50 });
  assert.equal(page.records.length, 50);
  assert.deepEqual(page.records.map((r) => r.id), Array.from({ length: 50 }, (_, i) => i + 1), "the first page's worth, in the arr's order");
  assert.equal(page.totalRecords, OVERSIZED, "the arr's own total is still reported");
  assert.equal(paths.filter((p) => p.startsWith("/api/v3/movie/")).length, 50, "one title lookup per row kept");
});

test("a history page keeps at most the page asked for", async () => {
  responder = () => ({
    page: 1, pageSize: 25, totalRecords: OVERSIZED,
    records: Array.from({ length: OVERSIZED }, (_, i) => ({ id: i + 1, movieId: 7, eventType: "grabbed", date: "2026-10-01T10:00:00Z", sourceTitle: `Release.${i}` })),
  });
  const page = await loadHistoryPage("radarr", "", { page: 1, pageSize: 25 }, null);
  assert.equal(page.records.length, 25);
});

test("an honest page is kept whole", async () => {
  responder = () => ({ page: 2, pageSize: 3, totalRecords: 5, records: [{ id: 4, movieId: 7, eventType: "grabbed", date: "2026-10-01T10:00:00Z", sourceTitle: "A" }, { id: 5, movieId: 7, eventType: "grabbed", date: "2026-10-01T10:00:00Z", sourceTitle: "B" }] });
  const page = await loadHistoryPage("radarr", "", { page: 2, pageSize: 3 }, null);
  assert.deepEqual(page.records.map((r) => r.sourceTitle), ["A", "B"]);
});

/** `arr` behind a Proxy that counts element (index) reads. */
function counted<V>(arr: V[]): { list: V[]; reads: () => number } {
  let n = 0;
  const list = new Proxy(arr, {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) n++;
      return Reflect.get(target, key, receiver);
    },
  });
  return { list, reads: () => n };
}

test("the Why? status keeps a bounded prefix of a title's history, and reads a bounded prefix of one that isn't the title's", () => {
  const own = counted(Array.from({ length: 100_000 }, (_, i) => ({ id: i + 1, movieId: 7 })));
  const kept = ownHistoryRecords(own.list, "radarr", 7);
  assert.equal(kept.length, MAX_STATUS_HISTORY_RECORDS);
  assert.equal((kept[0] as { id: number }).id, 1, "the head of the answer (newest first)");
  assert.ok(own.reads() <= MAX_STATUS_HISTORY_RECORDS * 2, `read ${own.reads()} records`);

  // An arr that ignored the title filter: nothing reaches the cap, so the scan is bounded too.
  const foreign = counted(Array.from({ length: 100_000 }, (_, i) => ({ id: i + 1, movieId: 8 })));
  assert.deepEqual(ownHistoryRecords(foreign.list, "radarr", 7), []);
  assert.ok(foreign.reads() <= MAX_STATUS_HISTORY_RECORDS * PROJECTION_SCAN_FACTOR * 2, `read ${foreign.reads()} records`);

  assert.deepEqual(ownHistoryRecords({ records: [] }, "radarr", 7), []);
  assert.deepEqual(ownHistoryRecords([{ id: 1, seriesId: 3 }, { id: 2, seriesId: 4 }, null], "sonarr", 3), [{ id: 1, seriesId: 3 }]);
});

const release = (over: Record<string, unknown>) => ({
  guid: "g1", indexerId: 3, downloadAllowed: true, title: "Movie.2024.1080p", indexer: "Indexer",
  quality: { quality: { id: 7, name: "Bluray-1080p" }, revision: { version: 1 } },
  ...over,
});

test("a release's title and indexer are bounded; an honest release is unchanged", () => {
  const honest = toArrRelease(release({ rejections: ["Not an upgrade", "Unknown Movie"] }))!;
  assert.deepEqual([honest.title, honest.indexer, honest.rejections], ["Movie.2024.1080p", "Indexer", ["Not an upgrade", "Unknown Movie"]]);
  const huge = toArrRelease(release({ title: "T".repeat(2_000_000), indexer: "I".repeat(2_000_000) }))!;
  assert.equal(huge.title.length, 500);
  assert.equal(huge.indexer.length, 200);
  assert.equal(toArrRelease(release({ title: 5, indexer: null }))!.title, "");
});

test("rejection reasons are one bounded line each with credentials masked, and the list is read a bounded prefix far", () => {
  const secret = "0123456789abcdef0123456789abcdef";
  const r = toArrRelease(release({
    rejections: [`Request failed: https://indexer.example/api?t=get&apikey=${secret}`, "R".repeat(1_000_000), "two\nlines", "   ", { reason: "object" }],
  }))!;
  assert.ok(!JSON.stringify(r.rejections).includes(secret), "the indexer key is masked");
  assert.match(r.rejections[0], /^Request failed: https:\/\/indexer\.example\/api\?t=get&apikey=/);
  assert.equal(r.rejections[1].length, 300);
  assert.equal(r.rejections[2], "two lines");
  assert.equal(r.rejections.length, 3, "blank and non-string entries are dropped");

  const many = counted(Array.from({ length: 100_000 }, (_, i) => `reason ${i}`));
  assert.equal(toArrRelease(release({ rejections: many.list }))!.rejections.length, MAX_REJECTIONS);
  assert.ok(many.reads() <= MAX_REJECTIONS * 2, `read ${many.reads()} reasons`);
  const junk = counted(Array.from({ length: 100_000 }, () => 0 as unknown));
  assert.deepEqual(toArrRelease(release({ rejections: junk.list }))!.rejections, []);
  assert.ok(junk.reads() <= MAX_REJECTIONS * PROJECTION_SCAN_FACTOR * 2, `read ${junk.reads()} junk entries`);
});
