// getMdblistTopRated carries the background flag to BOTH of its MDBList reads
// (the top-lists index and each list's items), so the warm-list-cache cron
// stops at the reserve the plan keeps for pages (guardrail 31b) while the /top
// page still reads. The call-site scan is tests/mdblist-background-callers.test.mts;
// this pins that the flag actually reaches MDBList's pause check.
//
// ORDER-DEPENDENT: the usage report is process-wide. Each file runs in its own
// process, so this one starts clean.
//
// No DB or network: prisma.setting / prisma.tmdbCache are shadowed, fetch is
// scripted, and dns/promises.lookup is stubbed.
import { test, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);

const T0 = Date.UTC(2026, 9, 28, 7, 27, 30);
mock.timers.enable({ apis: ["Date"], now: T0 });
const MIDNIGHT = Date.UTC(2026, 9, 29, 0, 0, 0);

const fakeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;
if ((dns as { lookup: unknown }).lookup !== fakeLookup) {
  throw new Error("could not stub dns.lookup — aborting before a real DNS query can leave the process");
}

const warns: string[] = [];
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
console.error = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel } = await import("./_helpers.mts");
const { fetchAndCacheMdblistForTmdb, getMdblistTopRated, getMdblistTopRatedWithStatus, mdblistPause } = await import("../src/lib/mdblist.ts");

shadowPrismaModel(prisma, "setting", {
  findUnique: async (args: { where: { key: string } }) =>
    args.where.key === "mdblistApiKey" ? { key: "mdblistApiKey", value: "test-mdblist-key" } : null,
});
// Cache keys a test wants served (key → value); everything else is a miss.
const cached = new Map<string, unknown>();
shadowPrismaModel(prisma, "tmdbCache", {
  findUnique: async (args: { where: { key: string } }) => {
    const value = cached.get(args.where.key);
    return value === undefined
      ? null
      : { key: args.where.key, data: JSON.stringify(value), cachedAt: new Date(T0), expiresAt: new Date(T0 + 86_400_000) };
  },
  findMany: async () => [],
  upsert: async (args: { create: unknown }) => args.create,
  deleteMany: async () => ({ count: 0 }),
});

const fetchCalls: URL[] = [];
// The account sits exactly at the 25% reserve (25,000 of 100,000 left).
const usage = {
  "x-ratelimit-limit": "100000",
  "x-ratelimit-remaining": "25000",
  "x-ratelimit-reset": String(Math.floor(MIDNIGHT / 1000)),
};
let answer: ((url: URL) => Response) | null = null;
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json", ...usage } });
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = new URL(String(input));
  fetchCalls.push(url);
  if (answer) return answer(url);
  if (url.pathname === "/lists/top") return json([{ id: 7, name: "Top", slug: "top", items: 1, likes: 1 }]);
  if (url.pathname === "/lists/7/items") {
    return json([{ id: 1, rank: 1, title: "Film", year: 2020, mediatype: "movie", imdb_id: null, tmdb_id: 42, score: 90 }]);
  }
  return json({ title: "x", ratings: [{ source: "imdb", value: 7 }] });
}) as typeof fetch;

beforeEach(() => {
  fetchCalls.length = 0;
  cached.clear();
  answer = null;
});

test("setup: a page read brings the account to the reserve, which stops background callers only", async () => {
  await fetchAndCacheMdblistForTmdb(1, "movie", "mdblist:tmdb:movie:1");
  assert.equal(mdblistPause({ background: true }), "reserve");
  assert.equal(mdblistPause(), null);
});

test("a background top-rated read sends nothing at the reserve — not even the top-lists index", async () => {
  assert.deepEqual(await getMdblistTopRated("movie", 2, { background: true }), []);
  assert.equal(fetchCalls.length, 0);
});

test("a background top-rated read with the index cached still sends no list-items request", async () => {
  cached.set("mdblist:top-lists", [{ id: 7, name: "Top", slug: "top", items: 1, likes: 1 }]);
  assert.deepEqual(await getMdblistTopRated("movie", 2, { background: true }), []);
  assert.equal(fetchCalls.length, 0, "the list-items read carries the flag too");
});

test("the same read from a page still reaches MDBList", async () => {
  const items = await getMdblistTopRated("movie", 2);
  assert.deepEqual(items.map((m) => m.id), [42]);
  assert.deepEqual(fetchCalls.map((u) => u.pathname), ["/lists/top", "/lists/7/items"]);
});

test("a page's top-rated read never joins a background read of the same list in flight — the background one is refused at the reserve", async () => {
  // Both start at once: with one shared coalesce key the page call joined the
  // background call and got its [] back.
  const [background, page] = await Promise.all([
    getMdblistTopRated("movie", 2, { background: true }),
    getMdblistTopRated("movie", 2),
  ]);
  assert.deepEqual(background, []);
  assert.deepEqual(page.map((m) => m.id), [42]);
});

// The warm job and the Top page log this reason; without it every failure read
// "did not answer every page".
test("a failed list says why: the status, MDBList's own text, or the shape of the answer", async () => {
  const reasonFor = async (respond: (url: URL) => Response) => {
    answer = respond;
    const list = await getMdblistTopRatedWithStatus("movie");
    assert.equal(list.complete, false);
    assert.equal(list.skipped, undefined, "a real failure is not a skip");
    return list.reason;
  };
  assert.equal(await reasonFor(() => new Response("<html>", { status: 502 })), "top lists: HTTP 502");
  assert.equal(await reasonFor(() => new Response('{"error":"Unknown route"}', { status: 404 })), "top lists: HTTP 404 (Unknown route)");
  assert.equal(await reasonFor(() => json({ error: "backend fault" })), "top lists: backend fault");
  assert.equal(await reasonFor(() => json({ lists: [], total: 0 })), "top lists: answered an object with lists, total instead of a list");

  cached.set("mdblist:top-lists", [{ id: 7, name: "Top", slug: "top", items: 1, likes: 1 }]);
  assert.equal(await reasonFor(() => json({ detail: "x" })), "list 7: answered an object with detail instead of a list");
});

test("a failure's reason never carries the API key", async () => {
  answer = () => new Response('{"error":"No route for apikey=test-mdblist-key"}', { status: 404 });
  const { reason } = await getMdblistTopRatedWithStatus("movie");
  assert.equal(reason, "top lists: HTTP 404 (No route for apikey=***)");
});

test("a list answered as { movies, shows } fills each type's own list", async () => {
  cached.set("mdblist:top-lists", [{ id: 7, name: "Top", slug: "top", items: 1, likes: 1 }]);
  answer = (url) => {
    assert.equal(url.searchParams.get("limit"), "1000");
    return json({
      movies: [
        { id: 917496, title: "Beetlejuice Beetlejuice", release_year: 2024, mediatype: "movie", ids: { tmdb: 917496 } },
        { id: 5, title: "Ids win", release_year: 2020, ids: { tmdb: 6 } },
        { title: "No id" }, null,
      ],
      shows: [{ id: 258902, title: "English Teacher", release_year: 2024, mediatype: "show" }],
      episodes: [{ id: 99 }],
      pagination: {},
    });
  };
  const movies = await getMdblistTopRatedWithStatus("movie");
  assert.equal(movies.complete, true);
  assert.deepEqual(movies.items.map((m) => [m.id, m.mediaType, m.title, m.releaseYear]), [
    [917496, "movie", "Beetlejuice Beetlejuice", "2024"], [6, "movie", "Ids win", "2020"],
  ]);
  const shows = await getMdblistTopRatedWithStatus("tv");
  assert.deepEqual(shows.items.map((m) => [m.id, m.mediaType, m.releaseYear]), [[258902, "tv", "2024"]]);
});
