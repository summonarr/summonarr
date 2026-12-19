// The admin calendar fills a series' TMDB id from what is already known — the
// tvdb→tmdb cache, then a request that stored both ids — and never asks TMDB:
// the link and poster are cosmetic, and the report must not wait on a lookup
// per unmapped series.
//
// No DB, no network: prisma models are shadowed in memory, dns.lookup is
// stubbed, the arrs are RFC1918 literals and globalThis.fetch is scripted.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
process.env.NEXTAUTH_SECRET = "calendar-cached-ids-test-secret-0123456789";
process.env.AUTH_URL = "http://localhost:3000";
// With a token set, the live resolver WOULD call TMDB for an unknown id.
process.env.TMDB_READ_TOKEN = "unit-test-tmdb-token";
(process.env as Record<string, string | undefined>).NODE_ENV = "test";

// A public address: a TMDB call would pass the SSRF policy and reach the scripted fetch.
const fakeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;
if ((dns as { lookup: unknown }).lookup !== fakeLookup) throw new Error("could not stub dns.lookup");
console.warn = () => {};
console.error = () => {};

const RADARR = "http://10.0.0.5:7878";
const SONARR = "http://10.0.0.7:8989";
const answers = new Map<string, () => unknown>();
let tmdbCalls: string[] = [];

globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "api.themoviedb.org") {
    tmdbCalls.push(url.pathname);
    return new Response(JSON.stringify({ tv_results: [{ id: 999_999 }] }), { status: 200, headers: { "content-type": "application/json" } });
  }
  const answer = answers.get(`${url.origin}${url.pathname}`);
  if (!answer) throw new Error(`unscripted ${url.href}`);
  return new Response(JSON.stringify(answer()), { status: 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel } = await import("./_helpers.mts");
const settings = new Map<string, string>([
  ["radarrUrl", RADARR], ["radarrApiKey", "radarr-key"],
  ["sonarrUrl", SONARR], ["sonarrApiKey", "sonarr-key"],
]);
shadowPrismaModel(prisma, "setting", {
  findMany: async (args?: { where?: { key?: { in?: string[] } } }) => {
    const keys = args?.where?.key?.in;
    return [...settings.entries()].filter(([k]) => !keys || keys.includes(k)).map(([key, value]) => ({ key, value }));
  },
  findUnique: async (args: { where: { key: string } }) => {
    const v = settings.get(args.where.key);
    return v === undefined ? null : { key: args.where.key, value: v };
  },
});
shadowPrismaModel(prisma, "tmdbMediaCore", { findMany: async () => [] });
const tmdbCache = new Map<string, string>();
shadowPrismaModel(prisma, "tmdbCache", {
  findMany: async (args: { where: { key: { in: string[] } } }) =>
    args.where.key.in.filter((k) => tmdbCache.has(k)).map((k) => ({ key: k, data: tmdbCache.get(k)!, expiresAt: new Date(Date.now() + 86_400_000) })),
  upsert: async (args: { where: { key: string }; create: { data: string } }) => {
    tmdbCache.set(args.where.key, args.create.data);
    return {};
  },
  deleteMany: async () => ({ count: 0 }),
});
let requestRows: Array<{ tvdbId: number; tmdbId: number }> = [];
let requestInLists: number[] = [];
shadowPrismaModel(prisma, "mediaRequest", {
  findMany: async (args: { where: { tvdbId: { in: number[] } } }) => {
    requestInLists.push(args.where.tvdbId.in.length);
    const wanted = new Set(args.where.tvdbId.in);
    return requestRows.filter((r) => wanted.has(r.tvdbId));
  },
});

const { loadCalendar } = await import("../src/lib/arr-calendar-data.ts");
const { resolveTvdbToTmdb, resolveTvdbToTmdbCached } = await import("../src/lib/arr-id-map.ts");
const { IN_LIST_CHUNK } = await import("../src/lib/in-list-chunks.ts");

const START = "2026-10-01T00:00:00Z";
const END = "2026-10-31T00:00:00Z";
const AIR = "2026-10-15T20:00:00Z";
const emptyQueue = () => ({ page: 1, pageSize: 250, totalRecords: 0, records: [] });
const episode = (id: number, tvdbId: number) => ({ id, seriesId: id, airDateUtc: AIR, series: { title: `Show ${tvdbId}`, tvdbId } });

beforeEach(() => {
  tmdbCalls = [];
  tmdbCache.clear();
  requestRows = [];
  requestInLists = [];
  answers.clear();
  answers.set(`${RADARR}/api/v3/calendar`, () => []);
  answers.set(`${RADARR}/api/v3/queue`, emptyQueue);
  answers.set(`${SONARR}/api/v3/queue`, emptyQueue);
});

test("the calendar links a series from the cache or a request, and never calls TMDB for one it doesn't know", async () => {
  tmdbCache.set("tvdb-to-tmdb:101", JSON.stringify({ tmdbId: 5101 }));
  requestRows = [{ tvdbId: 102, tmdbId: 5102 }];
  answers.set(`${SONARR}/api/v3/calendar`, () => [episode(1, 101), episode(2, 102), episode(3, 103)]);
  const report = await loadCalendar(new Date(START), new Date(END), false, new Date(AIR));
  assert.deepEqual(report.errors, []);
  const byTvdb = new Map(report.entries.filter((e) => e.service === "sonarr").map((e) => [e.tvdbId, e.tmdbId]));
  assert.equal(byTvdb.get(101), 5101, "from the cache");
  assert.equal(byTvdb.get(102), 5102, "from a request that stored both ids");
  assert.equal(byTvdb.get(103), null, "unknown stays unlinked");
  assert.deepEqual(tmdbCalls, [], "the report never waits on TMDB");
});

test("the cached resolver remembers a request's mapping, and reads a cached 'no such show' as known", async () => {
  requestRows = [{ tvdbId: 7, tmdbId: 70 }];
  tmdbCache.set("tvdb-to-tmdb:8", JSON.stringify({ tmdbId: null }));
  const map = await resolveTvdbToTmdbCached([7, 8, 9]);
  assert.deepEqual([...map], [[7, 70]]);
  assert.equal(tmdbCache.get("tvdb-to-tmdb:7"), JSON.stringify({ tmdbId: 70 }));
  assert.deepEqual(tmdbCalls, []);
  assert.deepEqual([...(await resolveTvdbToTmdbCached([]))], []);
});

test("a request that stored both ids outranks a cached 'no such show', and the cached null still keeps TMDB out", async () => {
  tmdbCache.set("tvdb-to-tmdb:8", JSON.stringify({ tmdbId: null }));
  tmdbCache.set("tvdb-to-tmdb:9", JSON.stringify({ tmdbId: null }));
  requestRows = [{ tvdbId: 8, tmdbId: 80 }];
  assert.deepEqual([...(await resolveTvdbToTmdbCached([8, 9]))], [[8, 80]]);
  assert.equal(tmdbCache.get("tvdb-to-tmdb:8"), JSON.stringify({ tmdbId: 80 }), "the request's mapping replaces the cached null");

  tmdbCache.set("tvdb-to-tmdb:8", JSON.stringify({ tmdbId: null }));
  const { map, hadErrors } = await resolveTvdbToTmdb([8, 9]);
  assert.deepEqual([...map], [[8, 80]]);
  assert.equal(hadErrors, false);
  assert.deepEqual(tmdbCalls, [], "a cached 'no such show' with no request is not asked again");
});

test("the requests half reads a library's worth of tvdb ids in chunks, never one oversized in-list", async () => {
  const ids = Array.from({ length: IN_LIST_CHUNK * 2 + 5 }, (_, i) => i + 1);
  requestRows = [{ tvdbId: ids.at(-1)!, tmdbId: 4242 }];
  const map = await resolveTvdbToTmdbCached(ids);
  assert.equal(map.get(ids.at(-1)!), 4242);
  assert.equal(requestInLists.length, 3);
  assert.ok(requestInLists.every((n) => n <= IN_LIST_CHUNK), `in-lists of ${requestInLists.join(", ")}`);
});
