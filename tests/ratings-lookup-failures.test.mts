// A ratings lookup that FAILED is not an answer. src/lib/omdb-availability.ts
// (attachRatingsUnified) reports, per title, the lookups that got no answer,
// and src/lib/recommendation-graph.ts (verdictRowsFor) never stamps a "nobody
// rates this" verdict for one of them (guardrail 40).
//
// Also pinned: a title MDBList answered "not found" for, whose OMDb fallback
// then failed, is offered to OMDb again on a later list call (never to MDBList
// again), and an OMDb "not found" ends that.
//
// No DB or network: prisma is shadowed in-memory (tests/_helpers.mts), fetch is
// scripted per host, dns/promises.lookup is stubbed.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import dns from "node:dns/promises";
import type { TmdbMedia } from "../src/lib/tmdb-types.ts";

(globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage = AsyncLocalStorage;

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
process.env.NEXTAUTH_SECRET = "ratings-lookup-failures-secret-0123456789";
process.env.AUTH_URL = "http://localhost:3000";
process.env.TRUST_PROXY = "true";
process.env.TMDB_READ_TOKEN = "test-tmdb-read-token";
(process.env as Record<string, string | undefined>).NODE_ENV = "test";

const fakeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;
if ((dns as { lookup: unknown }).lookup !== fakeLookup) throw new Error("could not stub dns.lookup");

console.warn = () => {};
console.error = () => {};

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel } = await import("./_helpers.mts");

shadowPrismaModel(prisma, "setting", {
  findUnique: async (args: { where: { key: string } }) => {
    if (args.where.key === "omdbApiKey") return { key: "omdbApiKey", value: "test-omdb-key" };
    if (args.where.key === "mdblistApiKey") return { key: "mdblistApiKey", value: "test-mdblist-key" };
    return null;
  },
});
shadowPrismaModel(prisma, "tmdbMediaCore", { findUnique: async () => null, findMany: async () => [] });
type CacheRow = { key: string; data: string; cachedAt: Date; expiresAt: Date };
const cacheRows = new Map<string, CacheRow>();
shadowPrismaModel(prisma, "tmdbCache", {
  findUnique: async (args: { where: { key: string } }) => cacheRows.get(args.where.key) ?? null,
  findMany: async (args: { where: { key: { in: string[] } } }) =>
    args.where.key.in.flatMap((k) => {
      const row = cacheRows.get(k);
      return row ? [row] : [];
    }),
  upsert: async (args: { where: { key: string }; create: CacheRow }) => {
    cacheRows.set(args.where.key, args.create);
    return args.create;
  },
});

// ── scripted fetch ───────────────────────────────────────────────────────────
type Call = { host: string; path: string; method: string; ids: number[] };
const calls: Call[] = [];
// MDBList's batch POST: "rate" rates the ids in `mdblistRates` and omits the
// rest (a full answer, so the omitted ids get a not-found marker); "500" and
// "errorBody" are answers that arrived but failed.
let mdblistMode: "rate" | "500" | "errorBody" = "rate";
const mdblistRates = new Set<number>();
// TMDB external_ids (the OMDb fallback's resolve): 429 for these ids.
const tmdb429 = new Set<number>();
// OMDb: "rate" or "notFound".
let omdbMode: "rate" | "notFound" = "rate";

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  const method = init?.method ?? "GET";
  const ids = typeof init?.body === "string" ? ((JSON.parse(init.body) as { ids?: number[] }).ids ?? []) : [];
  calls.push({ host: url.hostname, path: url.pathname, method, ids });
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (url.hostname === "api.mdblist.com") {
    if (method !== "POST") return json({ error: "not found" }, 404);
    if (mdblistMode === "500") return json({ error: "internal" }, 500);
    if (mdblistMode === "errorBody") return json({ error: "backend fault" });
    return json(ids.filter((id) => mdblistRates.has(id)).map((id) => ({ tmdb_id: id, ratings: [{ source: "imdb", value: 7.5, votes: 1000 }] })));
  }
  if (url.hostname === "api.themoviedb.org") {
    const id = Number(url.pathname.match(/\/(\d+)\/external_ids$/)?.[1] ?? "0");
    if (tmdb429.has(id)) return json({ status_message: "slow down" }, 429);
    return json({ imdb_id: `tt${String(id).padStart(7, "0")}` });
  }
  if (url.hostname === "www.omdbapi.com") {
    if (omdbMode === "notFound") return json({ Response: "False", Error: "Movie not found!" });
    return json({ Response: "True", imdbRating: "7.0" });
  }
  return new Response("unexpected host", { status: 500 });
}) as typeof fetch;

const omdbCalls = () => calls.filter((c) => c.host === "www.omdbapi.com").length;
const mdblistPostedIds = () => calls.filter((c) => c.host === "api.mdblist.com" && c.method === "POST").flatMap((c) => c.ids);

const { attachRatingsUnified } = await import("../src/lib/omdb-availability.ts");
const { verdictRowsFor, verdictKey } = await import("../src/lib/recommendation-graph.ts");

function movie(id: number): TmdbMedia {
  return {
    id, mediaType: "movie", title: "", overview: "", posterPath: null, backdropPath: null,
    releaseDate: null, releaseYear: null, voteAverage: 0, voteCount: 0,
  };
}

// The verdict pass's call shape (rateTitles), collecting the failures.
async function rateLikeVerdictPass(items: TmdbMedia[]): Promise<{ rated: TmdbMedia[]; failed: Set<string> }> {
  const failed = new Set<string>();
  const rated = await attachRatingsUnified(items, {
    blocking: true, deferToAfter: false, background: true,
    onLookupFailed: (item) => { failed.add(verdictKey(item)); },
  });
  return { rated, failed };
}

// The first call of a retry test: MDBList rates a neighbour and so answers
// "not found" for `id` (a page with no rows at all is no answer and writes no
// marker), and the OMDb fallback for `id` fails at its TMDB resolve.
async function firstCallLeavesMarkerOnly(id: number, opts: { blocking?: boolean } = { blocking: true }): Promise<void> {
  mdblistRates.add(id + 50);
  tmdb429.add(id);
  await attachRatingsUnified([movie(id), movie(id + 50)], { ...opts, deferToAfter: false });
  assert.ok(cacheRows.has(`mdblist:tmdb:movie:${id}`), "MDBList's not-found marker was written");
  assert.ok(![...cacheRows.keys()].some((k) => k.startsWith("omdb:") && k.endsWith(`:${id}`)), "no OMDb row");
  assert.equal(omdbCalls(), 0, "the OMDb fallback failed at its TMDB resolve");
  tmdb429.clear();
  calls.length = 0;
}

beforeEach(() => {
  calls.length = 0;
  mdblistMode = "rate";
  mdblistRates.clear();
  tmdb429.clear();
  omdbMode = "rate";
});

// ── the verdict pass ─────────────────────────────────────────────────────────

test("an MDBList 5xx and a failed OMDb resolve are reported, and no null verdict is stamped for those titles", async () => {
  mdblistMode = "500";
  tmdb429.add(100_001).add(100_002);
  const { rated, failed } = await rateLikeVerdictPass([movie(100_001), movie(100_002)]);
  assert.deepEqual([...failed].sort(), ["movie:100001", "movie:100002"]);
  assert.deepEqual(rated.map((m) => m.imdbRating ?? null), [null, null]);

  // The providers as a whole read as answering: none of the global signals is set.
  const { rows, deferred } = verdictRowsFor(rated, true, failed);
  assert.equal(rows.length, 0, "nothing stamped");
  assert.equal(deferred, 2, "both deferred to the next run");
});

test("an MDBList 200 error body counts as no answer, even when OMDb then says not found", async () => {
  mdblistMode = "errorBody";
  omdbMode = "notFound";
  const { rated, failed } = await rateLikeVerdictPass([movie(100_101)]);
  assert.deepEqual([...failed], ["movie:100101"]);
  const { rows, deferred } = verdictRowsFor(rated, true, failed);
  assert.equal(rows.length, 0);
  assert.equal(deferred, 1);
});

test("a title MDBList does not know, whose OMDb resolve failed, is reported; its neighbours are not", async () => {
  mdblistRates.add(100_201);
  tmdb429.add(100_202);
  omdbMode = "notFound";
  const items = [movie(100_201), movie(100_202), movie(100_203)];
  const { rated, failed } = await rateLikeVerdictPass(items);
  assert.deepEqual([...failed], ["movie:100202"], "only the title whose OMDb lookup failed");

  const { rows, deferred } = verdictRowsFor(rated, true, failed);
  assert.equal(deferred, 1);
  assert.deepEqual(rows.map((r) => [r.tmdbId, r.quality === null, r.partial]), [
    [100_201, false, false], // MDBList rated it
    [100_203, true, false], // both providers answered "not found": a real null verdict
  ]);
});

test("a real verdict on a failed title is still written, but as partial (re-checked within a day)", () => {
  const rated = { ...movie(100_301), imdbRating: "8.1", imdbVotes: "250,000" } as TmdbMedia;
  const { rows, deferred } = verdictRowsFor([rated], true, new Set([verdictKey(rated)]));
  assert.equal(deferred, 0);
  assert.equal(rows.length, 1);
  assert.notEqual(rows[0].quality, null);
  assert.equal(rows[0].partial, true);

  const clean = verdictRowsFor([rated], true);
  assert.equal(clean.rows[0].partial, false);
});

test("the verdict pass hands its failures to verdictRowsFor", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/lib/recommendation-graph.ts", import.meta.url), "utf8");
  assert.match(src, /onLookupFailed:\s*\(item\)\s*=>\s*\{\s*failed\.add\(verdictKey\(item\)\)/);
  assert.match(src, /verdictRowsFor\(rated,\s*providersAnswering,\s*failed\)/);
});

// ── the OMDb fallback after an MDBList "not found" ───────────────────────────

test("a title MDBList does not know whose OMDb fallback failed is asked of OMDb again later, never of MDBList", async () => {
  const id = 100_401;
  await firstCallLeavesMarkerOnly(id);

  // TMDB answers now.
  const [rated] = await attachRatingsUnified([movie(id)], { blocking: true, deferToAfter: false });
  assert.equal(omdbCalls(), 1, "OMDb is asked again");
  assert.deepEqual(mdblistPostedIds(), [], "MDBList is not");
  assert.equal(rated.imdbRating, "7.0");

  // Now that OMDb holds a row, nothing goes upstream for it.
  calls.length = 0;
  await attachRatingsUnified([movie(id)], { blocking: true, deferToAfter: false });
  assert.equal(calls.length, 0);
});

test("the same retry runs on the deferred (non-blocking) path", async () => {
  const id = 100_501;
  await firstCallLeavesMarkerOnly(id, {});

  await attachRatingsUnified([movie(id)], { deferToAfter: false });
  assert.equal(omdbCalls(), 1, "OMDb is asked again");
  assert.deepEqual(mdblistPostedIds(), []);
});

test("an OMDb \"not found\" on the retry is remembered: no third ask", async () => {
  const id = 100_601;
  await firstCallLeavesMarkerOnly(id);

  omdbMode = "notFound";
  await attachRatingsUnified([movie(id)], { blocking: true, deferToAfter: false });
  assert.equal(omdbCalls(), 1);

  calls.length = 0;
  await attachRatingsUnified([movie(id)], { blocking: true, deferToAfter: false });
  assert.equal(calls.length, 0, "OMDb's not-found sentinel ends the retries");
});

test("the retry is charged to the caller's cold-lookup budget, and a refused one sends nothing", async () => {
  const id = 100_701;
  await firstCallLeavesMarkerOnly(id);

  let asked = 0;
  await attachRatingsUnified([movie(id)], { blocking: true, deferToAfter: false, admitMiss: () => { asked++; return false; } });
  assert.equal(asked, 1, "the budget was asked once");
  assert.equal(calls.length, 0, "refused: nothing upstream");
});

test("a miss past the inline cap is only warmed afterwards, so this call reports it as unanswered", async () => {
  mdblistRates.add(100_850);
  const failed = new Set<string>();
  await attachRatingsUnified([movie(100_801), movie(100_802), movie(100_850)], {
    blocking: true, deferToAfter: false, maxBlockingMisses: 1,
    onLookupFailed: (item) => { failed.add(verdictKey(item)); },
  });
  assert.equal(omdbCalls(), 2, "both were asked of OMDb, one of them after the call's answer was built");
  assert.deepEqual([...failed], ["movie:100802"]);
});

test("a call that waits on another call's MDBList batch learns that batch failed too", async () => {
  // OMDb rates it, so only the MDBList batch can make it unanswered.
  mdblistMode = "500";
  const [a, b] = await Promise.all([rateLikeVerdictPass([movie(100_901)]), rateLikeVerdictPass([movie(100_901)])]);
  assert.equal(calls.filter((c) => c.host === "api.mdblist.com" && c.method === "POST").length, 1, "one batch between them");
  assert.deepEqual([...a.failed], ["movie:100901"]);
  assert.deepEqual([...b.failed], ["movie:100901"]);
  assert.equal(b.rated[0].imdbRating, "7.0");
});
