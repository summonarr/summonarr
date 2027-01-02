// Watch sync, Plex ⇄ Jellyfin — the run (src/lib/watch-sync-data.ts,
// guardrail 19e). Pinned here:
//
// Plex → Jellyfin
//   1. A first run reads the WHOLE Plex history, queues every placeable play of
//      the paired account (owner "1" rewritten) and marks it with Plex's date.
//   2. An item the Jellyfin user already played is recorded "already" and never
//      POSTed (a POST with datePlayed bumps its PlayCount).
//   3. A re-run queues nothing twice (the ledger) and reads history only back to
//      the read point minus the overlap.
//   4. A failed Jellyfin lookup HOLDS the read point, so the window is re-planned.
//   5. A Plex history entry for an item THIS sync scrobbled is never a source (echo).
//
// Jellyfin → Plex
//   6. The Jellyfin user's played items are marked watched on Plex with the Plex
//      account's OWN token — a shared user's from shared_servers, a home user's
//      from the home switch, the owner's = the admin token — NEVER the admin token
//      for anyone else.
//   7. An item the Plex account already watched is "already", never scrobbled.
//   8. A Jellyfin item THIS sync marked played is never a source (echo).
//   9. No token for the account ⇒ the direction errors and nothing is scrobbled.
//  10. The pair's direction gates each side.
//
// Both: nothing ever unmarks (no DELETE / unscrobble), PlayHistory is never
// written, and an abort RETURNS (guardrail 41). A resume point never lands on a
// target copy that is itself watched. An existing pair whose Plex account is
// flagged inactive still runs (nothing re-activates a Plex identity).
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
process.env.NEXTAUTH_SECRET = "watch-sync-test-secret-0123456789abcdef";
process.env.AUTH_URL = "http://localhost:3000";
(process.env as Record<string, string | undefined>).NODE_ENV = "test";

// plex.tv goes through safeFetchTrusted (DNS-checked): answer a PUBLIC address.
const fakeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;
if ((dns as { lookup: unknown }).lookup !== fakeLookup) throw new Error("could not stub dns.lookup");
console.warn = () => {};
console.error = () => {};

const PLEX = "http://10.81.0.1:32400";
const JF = "http://10.82.0.1:8096";
const ADMIN_TOKEN = "plex-admin-token";
const FRIEND_TOKEN = "friendtoken777abcd";
const HOME_TOKEN = "hometoken888abcd";
type Call = { method: string; url: URL; token: string | null; body: string | null };
let calls: Call[] = [];
let respond: (url: URL, method: string, token: string | null) => Response | Promise<Response> = (url) => { throw new Error(`unexpected fetch ${url}`); };
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  const method = init?.method ?? "GET";
  const token = new Headers(init?.headers).get("x-plex-token");
  calls.push({ method, url, token, body: typeof init?.body === "string" ? init.body : null });
  return respond(url, method, token);
}) as typeof fetch;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel } = await import("./_helpers.mts");

const settings = new Map<string, string>();
let settingReads: string[] = [];
shadowPrismaModel(prisma, "setting", {
  findUnique: async (a: { where: { key: string } }) => {
    settingReads.push(a.where.key);
    return settings.has(a.where.key) ? { key: a.where.key, value: settings.get(a.where.key) } : null;
  },
  findMany: async () => [...settings].map(([key, value]) => ({ key, value })),
});

type PairRow = { id: string; enabled: boolean; direction: string; syncProgress?: boolean; historyReadTo: Date | null; jellyfinReadTo: Date | null; lastResult?: unknown; createdAt: Date };
let pairs: PairRow[] = [];
// `active` defaults to true; a test sets it false (a re-added server's account).
let plexUser: { source: string; serverInstance: string; sourceUserId: string; isServerAdmin: boolean; active?: boolean } =
  { source: "plex", serverInstance: "", sourceUserId: "555", isServerAdmin: true };
const JF_USER = { source: "jellyfin", serverInstance: "", sourceUserId: "jfuser", active: true };
// A write that throws for one pair (a database error mid-run).
let pairWriteFails: ((id: string, data: Partial<PairRow>) => boolean) | null = null;
shadowPrismaModel(prisma, "watchSyncPair", {
  findMany: async () => pairs.filter((p) => p.enabled).map((p) => ({ ...p, plexUser: { active: true, ...plexUser }, jellyfinUser: JF_USER })),
  updateMany: async (a: { where: { id: string }; data: Partial<PairRow> }) => {
    if (pairWriteFails?.(a.where.id, a.data)) throw new Error("simulated pair write failure");
    const p = pairs.find((x) => x.id === a.where.id);
    // A pair deleted mid-run: nothing to update, and no exception.
    if (!p) return { count: 0 };
    Object.assign(p, a.data);
    return { count: 1 };
  },
});

// The size of every IN list a lookup sent, per table.
let inLists: Array<{ model: string; size: number }> = [];
// One in-memory ledger stub per table, keyed by its item column.
type Mark = { pairId: string; key: string; datePlayed: Date | null; status: string; attempts: number; lastError: string | null; createdAt: number };
let seq = 0;
function ledger(col: "jellyfinItemId" | "plexRatingKey") {
  const rows: Mark[] = [];
  const stub = {
    createMany: async (a: { data: Array<Record<string, unknown>> }) => {
      let count = 0;
      for (const d of a.data) {
        const key = d[col] as string;
        if (rows.some((m) => m.pairId === d.pairId && m.key === key)) continue;
        rows.push({ pairId: d.pairId as string, key, datePlayed: (d.datePlayed as Date | null) ?? null, status: "pending", attempts: 0, lastError: null, createdAt: seq++ });
        count++;
      }
      return { count };
    },
    findMany: async (a: { where: Record<string, unknown>; take?: number }) => {
      const w = a.where;
      if (w.status === "marked") {
        const ids = (w[col] as { in: string[] }).in;
        inLists.push({ model: col, size: ids.length });
        return rows.filter((m) => m.pairId === w.pairId && m.status === "marked" && ids.includes(m.key)).map((m) => ({ [col]: m.key }));
      }
      const pendingOnly = w.status === "pending";
      return rows.filter((m) => m.pairId === w.pairId && (m.status === "pending" || (!pendingOnly && m.status === "failed" && m.attempts < 5)))
        .sort((x, y) => x.createdAt - y.createdAt).slice(0, a.take).map((m) => ({ [col]: m.key, datePlayed: m.datePlayed }));
    },
    updateMany: async (a: { where: Record<string, unknown>; data: { status: string; attempts?: { increment: number }; lastError?: string | null } }) => {
      const w = a.where[col];
      const ids = typeof w === "string" ? [w] : (w as { in: string[] }).in;
      let count = 0;
      for (const m of rows) {
        if (m.pairId !== a.where.pairId || !ids.includes(m.key)) continue;
        m.status = a.data.status;
        if (a.data.attempts) m.attempts += a.data.attempts.increment;
        if (a.data.lastError !== undefined) m.lastError = a.data.lastError;
        count++;
      }
      return { count };
    },
  };
  return { rows, stub };
}
let jfLedger = ledger("jellyfinItemId");
let plexLedger = ledger("plexRatingKey");
shadowPrismaModel(prisma, "watchSyncMark", new Proxy({}, { get: (_t, p) => (jfLedger.stub as Record<string | symbol, unknown>)[p] }));
shadowPrismaModel(prisma, "watchSyncPlexMark", new Proxy({}, { get: (_t, p) => (plexLedger.stub as Record<string | symbol, unknown>)[p] }));

// The remembered resume positions, keyed pair|title.
type Position = { pairId: string; unitKey: string; target: string; positionMs: number; updatedAt: Date };
let positions = new Map<string, Position>();
shadowPrismaModel(prisma, "watchSyncPosition", {
  deleteMany: async (a: { where: { pairId: string; updatedAt: { lt: Date } } }) => {
    for (const [k, p] of positions) if (p.pairId === a.where.pairId && p.updatedAt < a.where.updatedAt.lt) positions.delete(k);
    return { count: 0 };
  },
  findMany: async (a: { where: { pairId: string; unitKey: { in: string[] } } }) =>
    [...positions.values()].filter((p) => p.pairId === a.where.pairId && a.where.unitKey.in.includes(p.unitKey)),
  upsert: async (a: { create: Omit<Position, "updatedAt"> }) => {
    const row = { ...a.create, updatedAt: new Date() };
    positions.set(`${row.pairId}|${row.unitKey}`, row);
    return row;
  },
});

shadowPrismaModel(prisma, "plexLibraryItem", {
  findMany: async (a: { where: { OR?: Array<{ plexRatingKey?: { in: string[] } }> } }) => {
    const keys = a.where.OR?.[0]?.plexRatingKey?.in;
    if (keys) inLists.push({ model: "plexLibraryItem", size: keys.length });
    return plexLibRows;
  },
});
const plexLibRows = [
    { tmdbId: 100, mediaType: "MOVIE", plexRatingKey: "11", plexRatingKeys: [] },
    { tmdbId: 200, mediaType: "MOVIE", plexRatingKey: "12", plexRatingKeys: ["12", "13"] },
    { tmdbId: 900, mediaType: "TV", plexRatingKey: "19", plexRatingKeys: [] },
];
let jfLibCalls = 0;
let jfLibFailOnCall = 0;
shadowPrismaModel(prisma, "jellyfinLibraryItem", {
  findMany: async () => {
    jfLibCalls++;
    if (jfLibFailOnCall && jfLibCalls === jfLibFailOnCall) throw new Error("simulated library read failure");
    return jfLibRows;
  },
});
const jfLibRows = [
    { tmdbId: 100, mediaType: "MOVIE", jellyfinItemId: "jm1", jellyfinItemIds: ["jm1"] },
    { tmdbId: 200, mediaType: "MOVIE", jellyfinItemId: "jm2", jellyfinItemIds: [] },
    { tmdbId: 900, mediaType: "TV", jellyfinItemId: "jshow", jellyfinItemIds: ["jshow"] },
];
const forbidden: string[] = [];
shadowPrismaModel(prisma, "playHistory", Object.fromEntries(
  ["create", "createMany", "update", "updateMany", "upsert", "delete", "deleteMany"].map((m) => [m, async () => { forbidden.push(m); throw new Error("forbidden"); }]),
));

const { runWatchSync, watchSyncRunState, watchSyncProblems, WATCH_SYNC_KEY_CHUNK } = await import("../src/lib/watch-sync-data.ts");
const { WATCH_SYNC_PLAN_CHUNK, WATCH_SYNC_STOPPED_MESSAGE, WATCH_SYNC_HISTORY_TRUNCATED_MESSAGE, WATCH_SYNC_PROGRESS_MAX_UNITS } = await import("../src/lib/watch-sync.ts");

const S = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);
let history: unknown[] = [];
// Jellyfin IsPlayed walks other than the Jellyfin → Plex read (newest first).
let fullPlayedWalks = 0;
let jfPlayed: unknown[] = [];
let plexWatched = new Set<string>();
let episodesFail = false;
let marked: string[] = [];
let scrobbled: Array<{ key: string; token: string | null }> = [];
// Resume-point fakes: per-item state on each side, and what was written.
type PlexState = { viewOffset?: number; viewCount?: number; lastViewedAt?: number; duration?: number };
type JfState = { pos?: number; played?: boolean; last?: string; run?: number };
let plexState = new Map<string, PlexState>();
let jfState = new Map<string, JfState>();
let plexDeck: string[] = [];
// Partially watched items the library sections' inProgress filter lists (a FULL sync only).
let plexInProgressAll: string[] = [];
let jfResumable: string[] = [];
let progressWrites: Array<{ side: "plex" | "jellyfin"; id: string; ms: number; token?: string | null }> = [];
const JF_EP: Record<string, { SeriesId: string; ParentIndexNumber: number; IndexNumber: number }> = {
  je11: { SeriesId: "jshow", ParentIndexNumber: 1, IndexNumber: 1 },
  je12: { SeriesId: "jshow", ParentIndexNumber: 1, IndexNumber: 2 },
};
const PLEX_EP: Record<string, { grandparentRatingKey: string; parentIndex: number; index: number }> = {
  "191": { grandparentRatingKey: "19", parentIndex: 1, index: 1 },
  "192": { grandparentRatingKey: "19", parentIndex: 1, index: 2 },
};
const jfItem = (id: string) => {
  const st = jfState.get(id) ?? {};
  return {
    Type: JF_EP[id] ? "Episode" : "Movie", Id: id, ...(JF_EP[id] ?? {}), RunTimeTicks: (st.run ?? 6_000_000) * 10_000,
    UserData: { PlaybackPositionTicks: (st.pos ?? 0) * 10_000, Played: st.played === true, ...(st.last ? { LastPlayedDate: st.last } : {}) },
  };
};
const plexMeta = (k: string) => {
  const st = plexState.get(k) ?? {};
  return {
    ratingKey: k, type: PLEX_EP[k] ? "episode" : "movie", ...(PLEX_EP[k] ?? {}), duration: st.duration ?? 6_000_000,
    ...(plexWatched.has(k) || st.viewCount ? { viewCount: st.viewCount ?? 1 } : {}),
    ...(st.viewOffset ? { viewOffset: st.viewOffset } : {}),
    ...(st.lastViewedAt ? { lastViewedAt: st.lastViewedAt } : {}),
  };
};
const PLEX_ITEMS = new Set(["11", "12", "13", "191", "192"]);

function defaultRespond(url: URL, method: string, token: string | null): Response {
  if (url.hostname === "plex.tv") {
    if (url.pathname === "/api/v2/user") return json({ id: 555, email: "owner@example.com" });
    if (url.pathname === "/api/servers/MACHINE1/shared_servers") {
      return new Response(`<MediaContainer><SharedServer id="1" username="friend" userID="777" accessToken="${FRIEND_TOKEN}"><Section/></SharedServer></MediaContainer>`);
    }
    if (url.pathname === "/api/home/users/888/switch" && method === "POST") return new Response(`<user id="888" authenticationToken="${HOME_TOKEN}"/>`);
    return new Response("", { status: 404 });
  }
  if (url.origin === PLEX) {
    if (url.pathname === "/status/sessions/history/all") return json({ MediaContainer: { Metadata: history, totalSize: history.length, size: history.length } });
    if (url.pathname === "/identity") return json({ MediaContainer: { machineIdentifier: "MACHINE1" } });
    if (url.pathname === "/library/metadata/19/allLeaves") {
      const eps = [{ ratingKey: "191", parentIndex: 1, index: 1 }, { ratingKey: "192", parentIndex: 1, index: 2 }];
      return json({ MediaContainer: { Metadata: eps, totalSize: 2, size: 2 } });
    }
    if (url.pathname === "/library/sections") return json({ MediaContainer: { Directory: [{ key: "1", title: "Movies", type: "movie" }] } });
    if (url.pathname === "/library/sections/1/all") {
      const first = url.searchParams.get("X-Plex-Container-Start") === "0";
      return json({ MediaContainer: { Metadata: first && url.searchParams.get("inProgress") === "1" ? plexInProgressAll.map(plexMeta) : [] } });
    }
    if (url.pathname === "/library/onDeck") return json({ MediaContainer: { Metadata: plexDeck.map(plexMeta) } });
    if (url.pathname === "/:/progress") {
      const k = url.searchParams.get("key")!;
      const ms = Number(url.searchParams.get("time"));
      progressWrites.push({ side: "plex", id: k, ms, token });
      plexState.set(k, { ...(plexState.get(k) ?? {}), viewOffset: ms, lastViewedAt: Math.floor(Date.now() / 1000) });
      return new Response("");
    }
    if (url.pathname === "/:/scrobble") {
      scrobbled.push({ key: url.searchParams.get("key")!, token });
      return new Response("");
    }
    const m = /^\/library\/metadata\/([\d,]+)$/.exec(url.pathname);
    if (m) {
      const meta = m[1].split(",").filter((k) => PLEX_ITEMS.has(k)).map(plexMeta);
      return json({ MediaContainer: { Metadata: meta } });
    }
  }
  if (url.origin === JF && url.pathname === "/Items" && url.searchParams.get("ParentId") === "jshow") {
    if (episodesFail) return new Response("", { status: 503 });
    return json({ Items: [{ Id: "je11", ParentIndexNumber: 1, IndexNumber: 1 }, { Id: "je12", ParentIndexNumber: 1, IndexNumber: 2 }], TotalRecordCount: 2 });
  }
  if (url.origin === JF && url.pathname === "/Items" && url.searchParams.get("Filters") === "IsResumable") {
    return json({ Items: jfResumable.map(jfItem), TotalRecordCount: jfResumable.length });
  }
  if (url.origin === JF && url.pathname === "/Items" && url.searchParams.get("Ids")) {
    const known = new Set(["jm1", "jm2", "jm2b", "je11", "je12"]);
    return json({ Items: url.searchParams.get("Ids")!.split(",").filter((id) => known.has(id)).map(jfItem) });
  }
  const ud = /^\/UserItems\/([^/]+)\/UserData$/.exec(url.pathname);
  if (url.origin === JF && method === "POST" && ud) {
    const id = decodeURIComponent(ud[1]);
    const sent = JSON.parse(calls[calls.length - 1].body ?? "{}") as { PlaybackPositionTicks?: number; LastPlayedDate?: string };
    const ticks = sent.PlaybackPositionTicks ?? 0;
    progressWrites.push({ side: "jellyfin", id, ms: ticks / 10_000 });
    // Only the fields sent change, as Jellyfin does.
    jfState.set(id, { ...(jfState.get(id) ?? {}), pos: ticks / 10_000, ...(sent.LastPlayedDate ? { last: sent.LastPlayedDate } : {}) });
    return json({});
  }
  if (url.origin === JF && url.pathname === "/Items" && url.searchParams.get("Filters") === "IsPlayed") {
    if (url.searchParams.get("SortOrder") === "Descending") return json({ Items: jfPlayed, TotalRecordCount: jfPlayed.length });
    fullPlayedWalks++;
    return json({ Items: [], TotalRecordCount: 0 });
  }
  if (url.origin === JF && method === "POST" && url.pathname.startsWith("/UserPlayedItems/")) {
    marked.push(`${decodeURIComponent(url.pathname.split("/")[2])}@${url.searchParams.get("datePlayed")}`);
    return json({ Played: true });
  }
  throw new Error(`unexpected ${method} ${url}`);
}

const pair = (direction: string): PairRow => ({ id: "p1", enabled: true, direction, historyReadTo: null, jellyfinReadTo: null, createdAt: new Date(0) });

beforeEach(() => {
  settings.clear();
  settings.set("plexServerUrl", PLEX);
  settings.set("plexAdminToken", ADMIN_TOKEN);
  settings.set("jellyfinUrl", JF);
  settings.set("jellyfinApiKey", "jf-key");
  pairs = [pair("toJellyfin")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "555", isServerAdmin: true };
  jfLedger = ledger("jellyfinItemId");
  plexLedger = ledger("plexRatingKey");
  calls = [];
  marked = [];
  scrobbled = [];
  fullPlayedWalks = 0;
  pairWriteFails = null;
  inLists = [];
  settingReads = [];
  jfPlayed = [];
  plexWatched = new Set();
  episodesFail = false;
  plexState = new Map();
  jfState = new Map();
  plexDeck = [];
  plexInProgressAll = [];
  jfResumable = [];
  progressWrites = [];
  positions = new Map();
  jfLibCalls = 0;
  jfLibFailOnCall = 0;
  respond = defaultRespond;
  history = [
    { type: "movie", ratingKey: "11", viewedAt: S("2025-02-01T10:00:00Z"), accountID: 1 },              // owner → 555
    { type: "episode", ratingKey: "31", grandparentRatingKey: "19", parentIndex: 1, index: 2, viewedAt: S("2025-01-20T10:00:00Z"), accountID: 555 },
    { type: "movie", ratingKey: "12", viewedAt: S("2025-01-10T10:00:00Z"), accountID: 555 },
    { type: "movie", ratingKey: "11", viewedAt: S("2025-01-05T10:00:00Z"), accountID: 42 },              // someone else
    { type: "episode", ratingKey: "32", grandparentRatingKey: "19", parentIndex: 0, index: 1, viewedAt: S("2025-01-04T10:00:00Z"), accountID: 555 }, // special
  ];
});

// ── Plex → Jellyfin ──────────────────────────────────────────────────────────

test("first run: whole history, the owner's '1' rewritten, every placeable play marked with Plex's date; a special is never matched", async () => {
  const r = await runWatchSync();
  assert.equal(r.aborted, false);
  const p = r.pairs[0];
  assert.equal(p.error, undefined);
  assert.equal(p.toPlex, null, "direction toJellyfin: no Plex side");
  assert.equal(p.toJellyfin?.error, undefined);
  assert.equal(p.toJellyfin?.queued, 3);
  assert.equal(p.toJellyfin?.marked, 3);
  assert.equal(p.toJellyfin?.unmatched, 1, "the special");
  assert.deepEqual(marked.sort(), [
    "je12@2025-01-20T10:00:00.000Z",
    "jm1@2025-02-01T10:00:00.000Z",
    "jm2@2025-01-10T10:00:00.000Z",
  ]);
  assert.deepEqual(pairs[0].historyReadTo, new Date("2025-02-01T10:00:00Z"));
  assert.ok(calls.every((c) => c.method !== "DELETE"), "never unmarks");
  assert.ok(!calls.some((c) => c.url.searchParams.get("SortOrder") === "Descending"), "the Jellyfin → Plex read never ran");
  assert.deepEqual(forbidden, [], "never writes PlayHistory");
});

test("an item the Jellyfin user already played is recorded 'already' and never POSTed (would bump PlayCount)", async () => {
  jfState.set("jm1", { played: true });
  const r = await runWatchSync();
  assert.equal(r.pairs[0].toJellyfin?.already, 1);
  assert.equal(r.pairs[0].toJellyfin?.marked, 2);
  assert.ok(!marked.some((m) => m.startsWith("jm1@")));
  assert.equal(jfLedger.rows.find((m) => m.key === "jm1")?.status, "already");
  // The played state is read for the batch's ids as the user — never by
  // walking the user's whole played library.
  assert.equal(fullPlayedWalks, 0);
  const reads = calls.filter((c) => c.url.origin === JF && c.url.pathname === "/Items" && c.url.searchParams.get("Ids"));
  assert.equal(reads.length, 1);
  assert.deepEqual(reads[0].url.searchParams.get("Ids")!.split(",").sort(), ["je12", "jm1", "jm2"]);
  assert.equal(reads[0].url.searchParams.get("userId"), "jfuser");
});

test("a re-run queues nothing twice and reads history only back to the read point minus the overlap", async () => {
  await runWatchSync();
  marked = [];
  calls = [];
  const r = await runWatchSync();
  assert.equal(r.pairs[0].toJellyfin?.queued, 0);
  assert.equal(r.pairs[0].toJellyfin?.marked, 0);
  assert.deepEqual(marked, []);
  assert.equal(jfLedger.rows.length, 3);
  // The incremental walk stops at the first record older than the bound (one page).
  assert.equal(calls.filter((c) => c.url.pathname === "/status/sessions/history/all").length, 1);
  assert.ok(!calls.some((c) => c.url.searchParams.get("Ids") || c.url.searchParams.get("Filters") === "IsPlayed"), "nothing to apply ⇒ no played-state read");
});

test("a failed Jellyfin episode lookup HOLDS the read point (the window is re-planned) and records the error", async () => {
  episodesFail = true;
  const r = await runWatchSync();
  assert.ok(r.pairs[0].toJellyfin?.error);
  assert.equal(pairs[0].historyReadTo, null, "read point not advanced");
  assert.equal(jfLedger.rows.length, 0, "nothing queued from a partial plan");
  episodesFail = false;
  const again = await runWatchSync();
  assert.equal(again.pairs[0].toJellyfin?.marked, 3);
});

test("the owner's plays are held (not skipped) when plex.tv can't say who the owner is", async () => {
  respond = (url, method, token) => (url.hostname === "plex.tv" ? new Response("", { status: 503 }) : defaultRespond(url, method, token));
  const r = await runWatchSync();
  assert.match(r.pairs[0].toJellyfin?.error ?? "", /owner/);
  assert.equal(pairs[0].historyReadTo, null);
});

test("ECHO: a Plex history entry for an item this sync scrobbled is never a source", async () => {
  await plexLedger.stub.createMany({ data: [{ pairId: "p1", plexRatingKey: "12", datePlayed: null }] });
  plexLedger.rows[0].status = "marked";
  const r = await runWatchSync();
  assert.equal(r.pairs[0].toJellyfin?.queued, 2, "movie 12's history entry is our own scrobble");
  assert.ok(!marked.some((m) => m.startsWith("jm2@")));
});

test("a Jellyfin id another title also holds is marked only for the title that OWNS it (guardrail 37)", async () => {
  // Movie 100's array carries "jx", the canonical id of another title (300).
  const row = jfLibRows[0];
  const before = row.jellyfinItemIds;
  row.jellyfinItemIds = ["jm1", "jx"];
  jfLibRows.push({ tmdbId: 300, mediaType: "MOVIE", jellyfinItemId: "jx", jellyfinItemIds: [] });
  try {
    const r = await runWatchSync();
    assert.equal(r.pairs[0].toJellyfin?.error, undefined);
    assert.ok(marked.some((m) => m.startsWith("jm1@")), "movie 100's own copy is marked");
    assert.ok(!marked.some((m) => m.startsWith("jx@")), "the other title's copy never is");
    assert.ok(!jfLedger.rows.some((m) => m.key === "jx"));
  } finally {
    row.jellyfinItemIds = before;
    jfLibRows.pop();
  }
});

test("a future-dated Plex play never moves the read point past now, and a read point stored in the future is pulled back", async () => {
  history = [{ type: "movie", ratingKey: "11", viewedAt: S("2099-01-01T00:00:00Z"), accountID: 555 }, ...history];
  const before = Date.now();
  await runWatchSync();
  const at = pairs[0].historyReadTo!;
  assert.ok(at.getTime() <= Date.now() && at.getTime() >= before, `read point clamped to now, got ${at.toISOString()}`);
  // A pair that stored a future point before: healed by its next read.
  pairs[0].historyReadTo = new Date("2099-01-01T00:00:00Z");
  history = [];
  await runWatchSync();
  assert.ok(pairs[0].historyReadTo!.getTime() <= Date.now(), "pulled back to the clock");
});

// ── Jellyfin → Plex ──────────────────────────────────────────────────────────

const JF_PLAYED = [
  { Type: "Movie", Id: "jm2", UserData: { Played: true, LastPlayedDate: "2025-03-02T10:00:00.0000000Z" } },
  { Type: "Episode", Id: "je11", SeriesId: "jshow", ParentIndexNumber: 1, IndexNumber: 1, UserData: { Played: true, LastPlayedDate: "2025-03-01T10:00:00.0000000Z" } },
  { Type: "Episode", Id: "je00", SeriesId: "jshow", ParentIndexNumber: 0, IndexNumber: 1, UserData: { Played: true, LastPlayedDate: "2025-02-28T10:00:00.0000000Z" } },
];

test("Jellyfin → Plex, a SHARED user: marked with their shared_servers token on every copy — never the admin token", async () => {
  pairs = [pair("toPlex")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "777", isServerAdmin: false };
  jfPlayed = JF_PLAYED;
  const r = await runWatchSync();
  const d = r.pairs[0].toPlex!;
  assert.equal(r.pairs[0].toJellyfin, null);
  assert.equal(d.error, undefined);
  assert.equal(d.queued, 3, "both copies of the movie (12, 13) and the episode (191)");
  assert.equal(d.unmatched, 1, "the special");
  assert.equal(d.marked, 3);
  assert.deepEqual(scrobbled.map((s) => s.key).sort(), ["12", "13", "191"]);
  assert.ok(scrobbled.every((s) => s.token === FRIEND_TOKEN), "scrobbled as the user");
  const userReads = calls.filter((c) => c.url.origin === PLEX && /^\/library\/metadata\/[\d,]+$/.test(c.url.pathname));
  assert.ok(userReads.length > 0 && userReads.every((c) => c.token === FRIEND_TOKEN), "played state read as the user");
  assert.deepEqual(pairs[0].jellyfinReadTo, new Date("2025-03-02T10:00:00Z"));
  assert.ok(!calls.some((c) => c.url.pathname === "/status/sessions/history/all"), "the Plex → Jellyfin read never ran");
  assert.deepEqual(forbidden, []);
});

test("Jellyfin → Plex: a conflated ratingKey another title owns is never scrobbled for this one (guardrail 37c)", async () => {
  pairs = [pair("toPlex")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "777", isServerAdmin: false };
  jfPlayed = JF_PLAYED;
  // "13" sits in movie 200's array, but it is title 300's canonical key.
  plexLibRows.push({ tmdbId: 300, mediaType: "MOVIE", plexRatingKey: "13", plexRatingKeys: [] });
  try {
    const r = await runWatchSync();
    assert.equal(r.pairs[0].toPlex?.error, undefined);
    assert.deepEqual(scrobbled.map((x) => x.key).sort(), ["12", "191"], "only movie 200's own copy and the episode");
    assert.ok(!plexLedger.rows.some((m) => m.key === "13"));
  } finally {
    plexLibRows.pop();
  }
});

test("Jellyfin → Plex: an item the Plex account already watched is 'already', never scrobbled; a gone item is 'missing'", async () => {
  pairs = [pair("toPlex")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "777", isServerAdmin: false };
  jfPlayed = JF_PLAYED;
  plexWatched = new Set(["12"]);
  PLEX_ITEMS.delete("13");
  try {
    const r = await runWatchSync();
    assert.equal(r.pairs[0].toPlex?.already, 1);
    assert.equal(r.pairs[0].toPlex?.missing, 1);
    assert.deepEqual(scrobbled.map((s) => s.key), ["191"]);
  } finally {
    PLEX_ITEMS.add("13");
  }
});

test("Jellyfin → Plex: a managed HOME user gets the home-switch token; the OWNER the admin token", async () => {
  pairs = [pair("toPlex")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "888", isServerAdmin: false };
  jfPlayed = JF_PLAYED.slice(0, 1);
  await runWatchSync();
  assert.ok(scrobbled.length > 0 && scrobbled.every((s) => s.token === HOME_TOKEN));

  plexLedger = ledger("plexRatingKey");
  scrobbled = [];
  pairs = [pair("toPlex")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "555", isServerAdmin: true };
  await runWatchSync();
  assert.ok(scrobbled.length > 0 && scrobbled.every((s) => s.token === ADMIN_TOKEN));
});

test("Jellyfin → Plex: a rate-limited home switch is the pair's error (not 'No Plex access'), and the next pair asks again", async () => {
  // A 429 used to read as "not a home user": the promise was cached for the
  // run, so every pair of that account failed with the sharing/PIN text.
  pairs = [pair("toPlex"), { ...pair("toPlex"), id: "p2", createdAt: new Date(1) }];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "888", isServerAdmin: false };
  jfPlayed = JF_PLAYED.slice(0, 1);
  let switches = 0;
  respond = (url, method, token) => {
    if (url.hostname === "plex.tv" && url.pathname === "/api/home/users/888/switch" && method === "POST" && ++switches === 1) {
      return new Response("slow down", { status: 429 });
    }
    return defaultRespond(url, method, token);
  };
  const r = await runWatchSync();
  const byId = new Map(r.pairs.map((x) => [x.pairId, x]));
  assert.match(byId.get("p1")?.toPlex?.error ?? "", /rate-limited \(429\)/);
  assert.doesNotMatch(byId.get("p1")?.toPlex?.error ?? "", /No Plex access/);
  assert.equal(switches, 2, "the failed switch was not cached for the run");
  assert.equal(byId.get("p2")?.toPlex?.error, undefined);
  assert.ok(scrobbled.length > 0 && scrobbled.every((x) => x.token === HOME_TOKEN));
});

test("Jellyfin → Plex: an unknown owner is not scrobbled with the admin token, even if isServerAdmin stuck on", async () => {
  pairs = [pair("toPlex")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "555", isServerAdmin: true };
  jfPlayed = JF_PLAYED.slice(0, 1);
  respond = (url, method, token) => (url.hostname === "plex.tv" ? new Response("", { status: 503 }) : defaultRespond(url, method, token));
  const r = await runWatchSync();
  assert.match(r.pairs[0].toPlex?.error ?? "", /owner/);
  assert.deepEqual(scrobbled, [], "a sticky admin flag must not borrow the current admin token");
});

test("Jellyfin → Plex: no token for the account ⇒ the direction errors and NOTHING is scrobbled (never the admin token instead)", async () => {
  pairs = [pair("toPlex")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "999", isServerAdmin: false };
  jfPlayed = JF_PLAYED;
  const r = await runWatchSync();
  assert.match(r.pairs[0].toPlex?.error ?? "", /No Plex access/);
  assert.deepEqual(scrobbled, []);
  assert.ok(plexLedger.rows.every((m) => m.status === "pending"), "kept for a later run");
});

test("ECHO: a Jellyfin item this sync marked played is never a Jellyfin → Plex source", async () => {
  pairs = [pair("toPlex")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "777", isServerAdmin: false };
  jfPlayed = JF_PLAYED;
  await jfLedger.stub.createMany({ data: [{ pairId: "p1", jellyfinItemId: "jm2", datePlayed: null }] });
  jfLedger.rows[0].status = "marked";
  const r = await runWatchSync();
  assert.equal(r.pairs[0].toPlex?.queued, 1, "only the episode — jm2 was our own mark");
  assert.deepEqual(scrobbled.map((s) => s.key), ["191"]);
});

test("Jellyfin → Plex: a re-run reads only back to the read point (stops at the first older item) and queues nothing twice", async () => {
  pairs = [pair("toPlex")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "777", isServerAdmin: false };
  jfPlayed = JF_PLAYED;
  await runWatchSync();
  scrobbled = [];
  const again = await runWatchSync();
  assert.equal(again.pairs[0].toPlex?.queued, 0);
  assert.deepEqual(scrobbled, []);
  assert.equal(plexLedger.rows.length, 3);
});

test("Jellyfin → Plex: a failed Plex episode lookup HOLDS the Jellyfin read point and queues nothing", async () => {
  pairs = [pair("toPlex")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "777", isServerAdmin: false };
  jfPlayed = JF_PLAYED;
  respond = (url, method, token) => (url.origin === PLEX && url.pathname.endsWith("/allLeaves") ? new Response("", { status: 503 }) : defaultRespond(url, method, token));
  const r = await runWatchSync();
  assert.ok(r.pairs[0].toPlex?.error);
  assert.equal(pairs[0].jellyfinReadTo, null, "read point not advanced");
  assert.equal(plexLedger.rows.length, 0, "nothing queued from a partial plan");
});

test("Jellyfin → Plex: an incremental read STOPS at the first item played before the read point minus the overlap", async () => {
  pairs = [pair("toPlex")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "777", isServerAdmin: false };
  jfPlayed = JF_PLAYED;
  await runWatchSync();
  // Newest-first list: an item played long before the read point sits after
  // the bound, so the incremental walk never reaches it.
  jfPlayed = [...JF_PLAYED, { Type: "Movie", Id: "jm1", UserData: { Played: true, LastPlayedDate: "2024-01-01T00:00:00.0000000Z" } }];
  const again = await runWatchSync();
  assert.equal(again.pairs[0].toPlex?.queued, 0, "jm1 (played in 2024) is past the bound");
  assert.ok(!plexLedger.rows.some((m) => m.key === "11"));
});

test("both ways in one run: each side marked, and a mark made this run is not echoed back the other way", async () => {
  pairs = [pair("both")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "555", isServerAdmin: true };
  jfPlayed = JF_PLAYED;
  const r = await runWatchSync();
  assert.ok(r.pairs[0].toJellyfin && r.pairs[0].toPlex);
  assert.equal(r.pairs[0].toJellyfin?.marked, 3);
  // Plex → Jellyfin runs first and marks jm2 (Plex movie 12); the Jellyfin →
  // Plex plan then reads jm2 as its own echo and skips it — only the episode
  // goes back to Plex.
  assert.equal(r.pairs[0].toPlex?.marked, 1);
  assert.deepEqual(scrobbled.map((x) => x.key), ["191"]);
  assert.ok(calls.every((c) => c.method !== "DELETE"), "never unmarks");
  assert.deepEqual(forbidden, []);
});

test("an already-aborted signal returns at once: no fetch, no write (guardrail 41)", async () => {
  pairs = [pair("both")];
  const c = new AbortController();
  c.abort();
  const r = await runWatchSync({ signal: c.signal });
  assert.equal(r.aborted, true);
  assert.equal(calls.length, 0);
  assert.equal(jfLedger.rows.length + plexLedger.rows.length, 0);
});

test("an unknown stored direction syncs NOTHING (fail closed)", async () => {
  pairs = [pair("sideways")];
  const r = await runWatchSync();
  assert.equal(r.pairs[0].toJellyfin, null);
  assert.equal(r.pairs[0].toPlex, null);
  assert.equal(calls.length, 0);
});

// ── resume points (pair.syncProgress) ────────────────────────────────────────

const progressPair = (direction: string): PairRow => ({ ...pair(direction), syncProgress: true });
const NOW_S = Math.floor(Date.now() / 1000);
const isoAgo = (s: number) => new Date((NOW_S - s) * 1000).toISOString();

test("resume points OFF (the default): no in-progress reads at all", async () => {
  pairs = [pair("both")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "777", isServerAdmin: false };
  const r = await runWatchSync();
  assert.equal(r.pairs[0].progress, null);
  assert.ok(!calls.some((c) => c.url.pathname === "/library/onDeck" || c.url.searchParams.get("Filters") === "IsResumable"));
});

test("Plex → Jellyfin resume point: 12 min on Plex lands as user data on Jellyfin (no session route), read as the user", async () => {
  pairs = [progressPair("both")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "777", isServerAdmin: false };
  plexDeck = ["12"];
  plexState.set("12", { viewOffset: 720_000, lastViewedAt: NOW_S - 60 });
  jfState.set("jm2", { pos: 0, last: isoAgo(86_400) });
  const r = await runWatchSync();
  assert.equal(r.pairs[0].progress?.error, undefined);
  assert.equal(r.pairs[0].progress?.toJellyfin, 1);
  assert.deepEqual(progressWrites, [{ side: "jellyfin", id: "jm2", ms: 720_000 }]);
  assert.ok(!calls.some((c) => /\/Sessions/.test(c.url.pathname)), "never a Jellyfin session/playing route");
  assert.ok(calls.filter((c) => c.url.pathname === "/library/onDeck").every((c) => c.token === FRIEND_TOKEN), "On Deck read as the user");
});

test("Jellyfin → Plex resume point: 30 min on Jellyfin lands on EVERY Plex copy with the user's own token", async () => {
  pairs = [progressPair("both")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "777", isServerAdmin: false };
  jfResumable = ["jm2"];
  jfState.set("jm2", { pos: 1_800_000, last: isoAgo(60) });
  plexState.set("12", { lastViewedAt: NOW_S - 86_400 });
  const r = await runWatchSync();
  assert.equal(r.pairs[0].progress?.toPlex, 1, "one title");
  assert.deepEqual(progressWrites.map((w) => [w.side, w.id, w.ms]).sort(), [["plex", "12", 1_800_000], ["plex", "13", 1_800_000]]);
  assert.ok(progressWrites.every((w) => w.token === FRIEND_TOKEN), "never the admin token");
});

test("resume points: a Plex copy the user WATCHED never takes the position, though a paused sibling copy decided the write (19e)", async () => {
  pairs = [progressPair("both")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "777", isServerAdmin: false };
  jfResumable = ["jm2"];
  jfState.set("jm2", { pos: 1_800_000, last: isoAgo(60) });
  // Copy 12: paused at 10 min two days ago — the latest Plex copy, so it decides.
  plexState.set("12", { viewOffset: 600_000, lastViewedAt: NOW_S - 2 * 86_400 });
  // Copy 13: watched to the end a month ago, no resume point.
  plexState.set("13", { viewCount: 1, lastViewedAt: NOW_S - 30 * 86_400 });
  const r = await runWatchSync();
  assert.equal(r.pairs[0].progress?.toPlex, 1);
  assert.deepEqual(progressWrites.map((w) => [w.side, w.id, w.ms]), [["plex", "12", 1_800_000]], "copy 13 is watched: left alone");
});

test("resume points: a Jellyfin copy the user WATCHED never takes the position either (multi-library copies, guardrail 37)", async () => {
  pairs = [progressPair("both")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "777", isServerAdmin: false };
  plexDeck = ["12"];
  plexState.set("12", { viewOffset: 720_000, lastViewedAt: NOW_S - 60 });
  jfState.set("jm2", { pos: 0, last: isoAgo(86_400) });
  jfState.set("jm2b", { pos: 0, played: true, last: isoAgo(30 * 86_400) });
  const row = jfLibRows[1];
  const before = row.jellyfinItemIds;
  row.jellyfinItemIds = ["jm2", "jm2b"];
  try {
    const r = await runWatchSync();
    assert.equal(r.pairs[0].progress?.toJellyfin, 1);
    assert.deepEqual(progressWrites, [{ side: "jellyfin", id: "jm2", ms: 720_000 }], "jm2b is watched: left alone");
  } finally {
    row.jellyfinItemIds = before;
  }
});

test("resume points don't bounce: the run after a copy writes nothing (within tolerance, either side newer)", async () => {
  pairs = [progressPair("both")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "777", isServerAdmin: false };
  jfResumable = ["je11"];
  jfState.set("je11", { pos: 1_500_000, last: isoAgo(60) });
  await runWatchSync();
  assert.deepEqual(progressWrites.map((w) => [w.side, w.id]), [["plex", "191"]]);
  progressWrites = [];
  plexDeck = ["191"];
  const again = await runWatchSync();
  assert.deepEqual(progressWrites, [], "Plex now looks newer, but the positions match");
  assert.equal(again.pairs[0].progress?.toJellyfin, 0);
  assert.equal(again.pairs[0].progress?.toPlex, 0);
});

test("resume points: Plex progress keeps reaching a title never opened in Jellyfin, dated by the Plex activity", async () => {
  pairs = [progressPair("both")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "777", isServerAdmin: false };
  plexDeck = ["12"];
  plexState.set("12", { viewOffset: 300_000, lastViewedAt: NOW_S - 3_000 });
  await runWatchSync();
  assert.equal(jfState.get("jm2")?.last, new Date((NOW_S - 3_000) * 1000).toISOString(), "the source's date, not the time of the copy");
  plexState.set("12", { viewOffset: 2_400_000, lastViewedAt: NOW_S - 900 });
  await runWatchSync();
  assert.deepEqual(progressWrites, [{ side: "jellyfin", id: "jm2", ms: 300_000 }, { side: "jellyfin", id: "jm2", ms: 2_400_000 }]);
});

for (const direction of ["both", "toPlex"]) {
  test(`resume points (${direction}): a mid-play copy to Plex, stamped later than the Jellyfin play, never rewinds or blocks that play`, async () => {
    pairs = [progressPair(direction)];
    plexUser = { source: "plex", serverInstance: "", sourceUserId: "777", isServerAdmin: false };
    jfResumable = ["je11"];
    // Jellyfin dates a play by its start; only the position moves after that.
    const last = isoAgo(2_400);
    jfState.set("je11", { pos: 300_000, last });
    await runWatchSync();
    plexDeck = ["191"];
    jfState.set("je11", { pos: 2_400_000, last });
    await runWatchSync();
    assert.deepEqual(progressWrites.map((w) => [w.side, w.id, w.ms]), [["plex", "191", 300_000], ["plex", "191", 2_400_000]]);
    assert.equal(jfState.get("je11")?.pos, 2_400_000);
    assert.deepEqual([...positions.values()].map((p) => [p.unitKey, p.target, p.positionMs]), [["e:900:1:1", "toPlex", 2_400_000]]);
  });
}

test("resume points: only a position that was written is remembered, and old rows are pruned for the pair", async () => {
  pairs = [progressPair("both")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "777", isServerAdmin: false };
  jfResumable = ["je11"];
  jfState.set("je11", { pos: 1_500_000, last: isoAgo(60) });
  const row = (pairId: string, unitKey: string, daysAgo: number): Position =>
    ({ pairId, unitKey, target: "toPlex", positionMs: 90_000, updatedAt: new Date(Date.now() - daysAgo * 86_400_000) });
  positions = new Map([row("p1", "m:1", 91), row("p1", "m:2", 89), row("p2", "m:1", 91)].map((p) => [`${p.pairId}|${p.unitKey}`, p]));
  respond = (url, method, token) => (url.pathname === "/:/progress" ? new Response("", { status: 500 }) : defaultRespond(url, method, token));
  const r = await runWatchSync();
  assert.equal(r.pairs[0].progress?.failed, 1);
  assert.deepEqual([...positions.keys()], ["p1|m:2", "p2|m:1"]);
});

test("resume points: the target moved on (newer activity) or is watched ⇒ left alone; direction gates the write", async () => {
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "777", isServerAdmin: false };
  // Jellyfin played it more recently than the Plex pause: the user finished/restarted there.
  pairs = [progressPair("both")];
  plexDeck = ["12"];
  plexState.set("12", { viewOffset: 720_000, lastViewedAt: NOW_S - 86_400 });
  jfState.set("jm2", { pos: 0, last: isoAgo(60) });
  await runWatchSync();
  assert.equal(progressWrites.length, 0);
  // Watched on Jellyfin with no resume point (and older): watched beats in-progress.
  jfState.set("jm2", { pos: 0, played: true, last: isoAgo(172_800) });
  await runWatchSync();
  assert.equal(progressWrites.length, 0);
  // Plex → Jellyfin is the only direction that would write — and the pair is toPlex.
  jfState.set("jm2", { pos: 0, last: isoAgo(172_800) });
  pairs = [progressPair("toPlex")];
  await runWatchSync();
  assert.equal(progressWrites.length, 0);
  pairs = [progressPair("toJellyfin")];
  await runWatchSync();
  assert.deepEqual(progressWrites.map((w) => w.id), ["jm2"]);
});

test("resume points with no Plex token for the account: an error, and nothing written on either side", async () => {
  pairs = [progressPair("both")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "999", isServerAdmin: false };
  jfResumable = ["jm2"];
  jfState.set("jm2", { pos: 1_800_000, last: isoAgo(60) });
  const r = await runWatchSync();
  assert.match(r.pairs[0].progress?.error ?? "", /No Plex access/);
  assert.deepEqual(progressWrites, []);
});

test("an EXISTING pair whose Plex account is flagged inactive still RUNS: nothing ever re-activates a Plex identity, so a server removed and re-added under its slug keeps working pairs", async () => {
  pairs = [progressPair("both")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "777", isServerAdmin: false, active: false };
  jfPlayed = JF_PLAYED;
  history = [...history, { type: "movie", ratingKey: "11", viewedAt: S("2025-02-02T10:00:00Z"), accountID: 777 }];
  jfResumable = ["je12"];
  jfState.set("je12", { pos: 1_500_000, last: isoAgo(60) });
  const r = await runWatchSync();
  const p = r.pairs[0];
  assert.equal(p.error, undefined, "no pair-level refusal");
  assert.equal(p.toJellyfin?.error, undefined);
  assert.equal(p.toPlex?.error, undefined);
  assert.equal(p.progress?.error, undefined);
  assert.deepEqual(marked, ["jm1@2025-02-02T10:00:00.000Z"], "Plex → Jellyfin ran");
  assert.deepEqual(scrobbled.map((x) => x.key).sort(), ["12", "13", "191"], "Jellyfin → Plex ran");
  assert.deepEqual(progressWrites.map((w) => [w.side, w.id]), [["plex", "192"]], "resume points ran");
});

// ── account filter, checkpoints, budget, run state ───────────────────────────

test("the Plex history read asks for the paired account only (owner = local id 1) and, incrementally, only after the read point", async () => {
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "777", isServerAdmin: false };
  await runWatchSync();
  let hist = calls.filter((c) => c.url.pathname === "/status/sessions/history/all");
  assert.equal(hist[0].url.searchParams.get("accountID"), "777");
  assert.equal(hist[0].url.searchParams.get("viewedAt>"), null, "first run: the whole history");

  calls = [];
  pairs = [pair("toJellyfin")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "555", isServerAdmin: true };
  await runWatchSync();
  hist = calls.filter((c) => c.url.pathname === "/status/sessions/history/all");
  assert.equal(hist[0].url.searchParams.get("accountID"), "1", "the owner's local account id");
  calls = [];
  await runWatchSync();
  hist = calls.filter((c) => c.url.pathname === "/status/sessions/history/all");
  const bound = Number(hist[0].url.searchParams.get("viewedAt>"));
  assert.ok(bound > 0 && bound < S("2025-02-01T10:00:00Z"), "after the read point less the overlap");
});

test("CHECKPOINT: a first run that fails mid-plan keeps every finished chunk — the read point sits at the last queued play", async () => {
  // More plays than one chunk, all resolving to movie 11 → jm1, oldest first.
  const n = WATCH_SYNC_PLAN_CHUNK + 50;
  history = Array.from({ length: n }, (_, i) => ({ type: "movie", ratingKey: "11", viewedAt: S("2025-01-01T00:00:00Z") + (n - i) * 60, accountID: 555 }));
  // Each chunk reads the Jellyfin library twice (the titles, then every row
  // holding their ids — the ownership read): call 3 is the second chunk's.
  jfLibFailOnCall = 3; // the second chunk's Jellyfin lookup fails
  const r = await runWatchSync();
  assert.ok(r.pairs[0].toJellyfin?.error);
  const firstChunkNewest = new Date((S("2025-01-01T00:00:00Z") + WATCH_SYNC_PLAN_CHUNK * 60) * 1000);
  assert.deepEqual(pairs[0].historyReadTo, firstChunkNewest, "moved to the end of the first (oldest) chunk, no further");
  assert.equal(jfLedger.rows.length, 1, "the first chunk's mark was queued");
  // The next run resumes after the checkpoint and finishes.
  calls = [];
  const again = await runWatchSync();
  assert.equal(again.pairs[0].toJellyfin?.error, undefined);
  assert.deepEqual(pairs[0].historyReadTo, new Date((S("2025-01-01T00:00:00Z") + n * 60) * 1000));
  const bound = Number(calls.find((c) => c.url.pathname === "/status/sessions/history/all")!.url.searchParams.get("viewedAt>"));
  assert.ok(bound * 1000 < firstChunkNewest.getTime(), "re-read from the checkpoint (less the overlap), not from scratch");
});

test("BUDGET: a run that hits its time limit says so on every unfinished direction and still records the pair's result", async () => {
  pairs = [pair("both")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "777", isServerAdmin: false };
  jfPlayed = JF_PLAYED;
  respond = async (url, method, token) => {
    await new Promise((res) => setTimeout(res, 15));
    return defaultRespond(url, method, token);
  };
  const r = await runWatchSync({ budgetMs: 5 });
  assert.equal(r.aborted, true);
  assert.equal(r.pairs[0].toJellyfin?.error, WATCH_SYNC_STOPPED_MESSAGE);
  assert.equal(r.pairs[0].toPlex?.error, WATCH_SYNC_STOPPED_MESSAGE);
  assert.ok(pairs[0].lastResult, "recorded on the pair — never a silent stop");
  assert.equal(watchSyncRunState().running, false);
});

test("RUN STATE: running (with the pair being synced) during a run, cleared after — even when it fails", async () => {
  const seen: Array<{ running: boolean; pairId: string | null }> = [];
  respond = (url, method, token) => {
    const st = watchSyncRunState();
    seen.push({ running: st.running, pairId: st.pairId });
    return defaultRespond(url, method, token);
  };
  await runWatchSync();
  assert.ok(seen.length > 0 && seen.every((x) => x.running && x.pairId === "p1"));
  assert.deepEqual(watchSyncRunState(), { running: false, startedAt: null, pairId: null });
});

// ── containment, truncated reads, lookup sizes, progress fairness ────────────

test("a step that THROWS (a database error) is that pair's error: the next pair still runs and every pair's result is recorded", async () => {
  pairs = [pair("toJellyfin"), { ...pair("toJellyfin"), id: "p2", createdAt: new Date(1) }];
  // p1's read-point write fails mid-plan.
  pairWriteFails = (id, data) => id === "p1" && "historyReadTo" in data;
  const r = await runWatchSync();
  const byId = new Map(r.pairs.map((x) => [x.pairId, x]));
  assert.match(byId.get("p1")?.toJellyfin?.error ?? "", /simulated pair write failure/);
  assert.equal(byId.get("p2")?.toJellyfin?.error, undefined);
  assert.equal(byId.get("p2")?.toJellyfin?.marked, 3, "the later pair was planned and applied");
  assert.ok(pairs[0].lastResult, "the failing pair's result is recorded");
  assert.ok(pairs[1].lastResult, "and so is the next pair's");
  assert.equal(watchSyncProblems(r), 1);
});

test("a Plex history read cut off at its cap: what was read is planned, and the direction SAYS the oldest plays were never read (19e)", async () => {
  // Newest first: the cap keeps the two newest records (movie 11, episode 191).
  const r = await runWatchSync({ plexHistoryMaxItems: 2 });
  const d = r.pairs[0].toJellyfin!;
  assert.equal(d.error, WATCH_SYNC_HISTORY_TRUNCATED_MESSAGE);
  assert.equal(d.marked, 2);
  assert.deepEqual(marked.sort(), ["je12@2025-01-20T10:00:00.000Z", "jm1@2025-02-01T10:00:00.000Z"]);
  assert.equal(watchSyncProblems(r), 1, "the run reads as degraded");
});

test("Jellyfin config is read once per run through the shared lookup; with it gone, pending marks error and nothing is POSTed", async () => {
  await runWatchSync();
  assert.equal(settingReads.filter((k) => k === "jellyfinUrl").length, 1, "planning and the apply share one config read");

  // A pending mark, nothing new to plan, and the Jellyfin URL removed.
  pairs = [pair("toJellyfin")];
  pairs[0].historyReadTo = new Date("2026-01-01T00:00:00Z");
  history = [];
  jfLedger = ledger("jellyfinItemId");
  await jfLedger.stub.createMany({ data: [{ pairId: "p1", jellyfinItemId: "jm1", datePlayed: null }] });
  settings.delete("jellyfinUrl");
  marked = [];
  const r = await runWatchSync();
  assert.equal(r.pairs[0].toJellyfin?.error, "Jellyfin server is not configured");
  assert.deepEqual(marked, []);
  assert.equal(jfLedger.rows[0].status, "pending", "kept for a later run");
  assert.ok(pairs[0].lastResult);
});

test("a first run's key lookups go in chunks of WATCH_SYNC_KEY_CHUNK ids (Postgres' bind limit), and plan exactly what one lookup would", async () => {
  const extra = WATCH_SYNC_KEY_CHUNK + 100;
  history = [
    ...history,
    ...Array.from({ length: extra }, (_, i) => ({ type: "movie", ratingKey: String(300_000 + i), viewedAt: S("2024-06-01T00:00:00Z") - i, accountID: 555 })),
  ];
  const r = await runWatchSync();
  const d = r.pairs[0].toJellyfin!;
  assert.equal(d.error, undefined);
  assert.equal(d.marked, 3, "the same three marks as the small history");
  assert.equal(d.unresolved, extra, "the extra plays are not in the library");
  for (const model of ["plexLibraryItem", "plexRatingKey"]) {
    const sizes = inLists.filter((x) => x.model === model).map((x) => x.size);
    assert.ok(sizes.length >= 2, `${model}: more than one lookup`);
    assert.ok(sizes.every((n) => n <= WATCH_SYNC_KEY_CHUNK), `${model}: no lookup over the chunk (${sizes.join(", ")})`);
  }
});

test("resume points: a long Jellyfin resumable list can't fill the cap and starve a title in progress only on Plex", async () => {
  pairs = [progressPair("both")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "777", isServerAdmin: false };
  // More resolvable Jellyfin resume points than the cap holds.
  const many = Array.from({ length: WATCH_SYNC_PROGRESS_MAX_UNITS + 5 }, (_, i) => ({ tmdbId: 50_000 + i, mediaType: "MOVIE", jellyfinItemId: `jr${i}`, jellyfinItemIds: [] as string[] }));
  jfLibRows.push(...many);
  jfResumable = many.map((m) => m.jellyfinItemId);
  // Movie 12 is in progress on Plex only.
  plexDeck = ["12"];
  plexState.set("12", { viewOffset: 720_000, lastViewedAt: NOW_S - 60 });
  jfState.set("jm2", { pos: 0, last: isoAgo(86_400) });
  try {
    const r = await runWatchSync();
    assert.equal(r.pairs[0].progress?.error, undefined);
    assert.equal(r.pairs[0].progress?.toJellyfin, 1);
    assert.deepEqual(progressWrites, [{ side: "jellyfin", id: "jm2", ms: 720_000 }]);
  } finally {
    jfLibRows.splice(jfLibRows.length - many.length, many.length);
  }
});

test("an unknown owner names plex.tv's own failure in the held pair's error", async () => {
  respond = (url, method, token) => (url.hostname === "plex.tv" ? new Response("", { status: 503 }) : defaultRespond(url, method, token));
  const r = await runWatchSync();
  assert.match(r.pairs[0].toJellyfin?.error ?? "", /^Couldn't identify the Plex server owner this run \(.*503.*\); will retry$/);
});

test("a Jellyfin config read that fails once is asked again by the next pair, not cached for the run", async () => {
  pairs = [pair("toJellyfin"), { ...pair("toJellyfin"), id: "p2", createdAt: new Date(1) }];
  const realFindUnique = (prisma.setting as unknown as { findUnique: (a: { where: { key: string } }) => Promise<unknown> }).findUnique;
  let failNext = true;
  shadowPrismaModel(prisma, "setting", {
    findUnique: async (a: { where: { key: string } }) => {
      if (a.where.key === "jellyfinUrl" && failNext) { failNext = false; throw new Error("simulated settings read failure"); }
      return realFindUnique(a);
    },
    findMany: async () => [...settings].map(([key, value]) => ({ key, value })),
  });
  try {
    const r = await runWatchSync();
    assert.match(r.pairs[0].toJellyfin?.error ?? "", /simulated settings read failure/);
    assert.equal(r.pairs[1].toJellyfin?.error, undefined);
    assert.equal(r.pairs[1].toJellyfin?.marked, 3);
  } finally {
    shadowPrismaModel(prisma, "setting", { findUnique: realFindUnique, findMany: async () => [...settings].map(([key, value]) => ({ key, value })) });
  }
});

test("failed marks that share an error are written in one ledger update", async () => {
  const realUpdate = jfLedger.stub.updateMany;
  const failedWrites: string[][] = [];
  jfLedger.stub.updateMany = async (a) => {
    if (a.data.status === "failed") failedWrites.push([...(a.where.jellyfinItemId as { in: string[] }).in].sort());
    return realUpdate(a);
  };
  respond = (url, method, token) =>
    url.origin === JF && method === "POST" && url.pathname.startsWith("/UserPlayedItems/")
      ? new Response("", { status: 500 })
      : defaultRespond(url, method, token);
  const r = await runWatchSync();
  assert.equal(r.pairs[0].toJellyfin?.failed, 3);
  assert.deepEqual(failedWrites, [["je12", "jm1", "jm2"]]);
  assert.ok(jfLedger.rows.every((m) => m.status === "failed" && m.attempts === 1));
});

test("resume points are counted per title: a title with one failed copy is one failure, not also a success", async () => {
  pairs = [progressPair("both")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "777", isServerAdmin: false };
  jfResumable = ["jm2"];
  jfState.set("jm2", { pos: 1_800_000, last: isoAgo(60) });
  plexState.set("12", { lastViewedAt: NOW_S - 86_400 });
  respond = (url, method, token) =>
    url.origin === PLEX && url.pathname === "/:/progress" && url.searchParams.get("key") === "13"
      ? new Response("", { status: 500 })
      : defaultRespond(url, method, token);
  const r = await runWatchSync();
  assert.equal(r.pairs[0].progress?.failed, 1);
  assert.equal(r.pairs[0].progress?.toPlex, 0);
});

test("a series' copies have their episode lists read concurrently, each once", async () => {
  // Two copies of one show on Jellyfin; the first list answers only once the
  // second has been asked for.
  const lib = jfLibRows.find((r) => r.tmdbId === 900)!;
  const saved = [...lib.jellyfinItemIds];
  lib.jellyfinItemIds = ["jshow", "jshow2"];
  let release!: () => void;
  const secondAsked = new Promise<void>((resolve) => { release = resolve; });
  const asked: string[] = [];
  respond = async (url, method, token) => {
    const parent = url.searchParams.get("ParentId");
    if (url.origin === JF && url.pathname === "/Items" && (parent === "jshow" || parent === "jshow2")) {
      asked.push(parent);
      if (parent === "jshow2") release();
      else await secondAsked;
      return json({ Items: parent === "jshow" ? [{ Id: "je11", ParentIndexNumber: 1, IndexNumber: 1 }, { Id: "je12", ParentIndexNumber: 1, IndexNumber: 2 }] : [], TotalRecordCount: parent === "jshow" ? 2 : 0 });
    }
    return defaultRespond(url, method, token);
  };
  try {
    const r = await runWatchSync();
    assert.equal(r.pairs[0].toJellyfin?.error, undefined);
    assert.deepEqual(asked.sort(), ["jshow", "jshow2"]);
    assert.ok(marked.some((m) => m.startsWith("je12@")));
  } finally {
    lib.jellyfinItemIds = saved;
  }
});

// ── full sync (moving a user between platforms) ──────────────────────────────

test("full sync: a partial watch On Deck never lists is found through each section's inProgress filter, as the user; a normal run does not look", async () => {
  pairs = [progressPair("both")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "777", isServerAdmin: false };
  plexInProgressAll = ["12"]; // not On Deck
  plexState.set("12", { viewOffset: 720_000, lastViewedAt: NOW_S - 60 });
  jfState.set("jm2", { pos: 0, last: isoAgo(86_400) });

  const normal = await runWatchSync();
  assert.equal(normal.pairs[0].progress?.toJellyfin, 0, "On Deck alone misses it");
  assert.deepEqual(progressWrites, []);
  assert.ok(!calls.some((c) => c.url.pathname === "/library/sections/1/all"));

  const full = await runWatchSync({ full: true });
  assert.equal(full.pairs[0].progress?.error, undefined);
  assert.equal(full.pairs[0].progress?.toJellyfin, 1);
  assert.deepEqual(progressWrites, [{ side: "jellyfin", id: "jm2", ms: 720_000 }]);
  const walks = calls.filter((c) => c.url.pathname === "/library/sections/1/all");
  assert.ok(walks.length > 0 && walks.every((c) => c.token === FRIEND_TOKEN && c.url.searchParams.get("inProgress") === "1"), "as the user, filtered");
});

test("full sync drains the queue past one batch; a normal run applies one batch and leaves the rest", async () => {
  const seed = () => {
    for (let n = 0; n < 501; n++) jfLedger.rows.push({ pairId: "p1", key: `bulk${n}`, datePlayed: null, status: "pending", attempts: 0, lastError: null, createdAt: seq++ });
  };
  history = [];
  seed();
  await runWatchSync();
  assert.equal(jfLedger.rows.filter((m) => m.status === "pending").length, 1, "one batch of 500, then the next run");

  jfLedger = ledger("jellyfinItemId");
  seed();
  await runWatchSync({ full: true });
  assert.equal(jfLedger.rows.filter((m) => m.status === "pending").length, 0, "drained in one run");
});

test("full sync never re-tries an earlier failure inside the same run (an outage can't burn its five attempts)", async () => {
  history = [];
  jfLedger.rows.push({ pairId: "p1", key: "flaky", datePlayed: null, status: "failed", attempts: 1, lastError: "x", createdAt: seq++ });
  for (let n = 0; n < 501; n++) jfLedger.rows.push({ pairId: "p1", key: `bulk${n}`, datePlayed: null, status: "pending", attempts: 0, lastError: null, createdAt: seq++ });
  await runWatchSync({ full: true });
  const flaky = jfLedger.rows.find((m) => m.key === "flaky")!;
  assert.ok(flaky.attempts <= 2, `retried at most once, got ${flaky.attempts}`);
});

// ── echo floor, source ownership, refused items, unresolved holds ────────────

const MIN = 60_000;
const secs = (ms: number) => Math.floor(ms / 1000);

test("a pair re-created 30 minutes after a removal never reads behind the removal, across runs (19e echo floor)", async () => {
  const removedAt = Date.now() - 30 * MIN;
  const { readPointAfterRemoval } = await import("../src/lib/watch-sync.ts");
  const floor = readPointAfterRemoval(new Date(removedAt))!;
  pairs[0].historyReadTo = floor;
  history = [{ type: "movie", ratingKey: "11", viewedAt: secs(Date.now() - 10 * MIN), accountID: 555 }];
  await runWatchSync();
  assert.deepEqual(pairs[0].historyReadTo, floor, "an earlier play does not pull the floor back");
  assert.ok(marked.some((m) => m.startsWith("jm1@")), "the new play is synced");
  // The removed pair's own scrobble of movie 12, ten minutes before the removal.
  history = [...history, { type: "movie", ratingKey: "12", viewedAt: secs(removedAt - 10 * MIN), accountID: 555 }];
  await runWatchSync();
  assert.ok(!jfLedger.rows.some((m) => m.key === "jm2"), "the old pair's mark is never read back");
});

test("Jellyfin → Plex: a played id resolves to the title holding it CANONICALLY; an id only in several titles' arrays resolves to nobody", async () => {
  pairs = [pair("toPlex")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "777", isServerAdmin: false };
  // Movie 100 (lower tmdbId) carries "jm2" — movie 200's canonical id — and
  // both carry "jzz", which is nobody's canonical id.
  const a = jfLibRows[0];
  const b = jfLibRows[1];
  const beforeA = a.jellyfinItemIds;
  const beforeB = b.jellyfinItemIds;
  a.jellyfinItemIds = ["jm1", "jm2", "jzz"];
  b.jellyfinItemIds = ["jzz"];
  jfPlayed = [
    { Type: "Movie", Id: "jm2", UserData: { Played: true, LastPlayedDate: "2025-03-02T10:00:00.0000000Z" } },
    { Type: "Movie", Id: "jzz", UserData: { Played: true, LastPlayedDate: "2025-03-01T10:00:00.0000000Z" } },
  ];
  try {
    const r = await runWatchSync();
    assert.equal(r.pairs[0].toPlex?.error, undefined);
    assert.deepEqual(scrobbled.map((x) => x.key).sort(), ["12", "13"], "movie 200's copies — never movie 100's");
    assert.ok(!plexLedger.rows.some((m) => m.key === "11"));
    assert.equal(r.pairs[0].toPlex?.unresolved, 1, "the ambiguous id");
  } finally {
    a.jellyfinItemIds = beforeA;
    b.jellyfinItemIds = beforeB;
  }
});

test("Jellyfin → Plex: an item the server refuses (403) is isolated and counted; the rest of the batch is applied", async () => {
  pairs = [pair("toPlex")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "777", isServerAdmin: false };
  jfPlayed = JF_PLAYED;
  respond = (url, method, token) => {
    const m = /^\/library\/metadata\/([\d,]+)$/.exec(url.pathname);
    if (url.origin === PLEX && m && m[1].split(",").includes("13")) return new Response("", { status: 403 });
    return defaultRespond(url, method, token);
  };
  const r = await runWatchSync();
  assert.deepEqual(scrobbled.map((x) => x.key).sort(), ["12", "191"]);
  const bad = plexLedger.rows.find((x) => x.key === "13")!;
  assert.equal(bad.status, "failed");
  assert.equal(bad.attempts, 1, "an attempt is counted, so it ages out");
  assert.equal(r.pairs[0].toPlex?.failed, 1);
});

test("Jellyfin → Plex: a refusal the account check shares is the account's: the direction errors and no attempt is counted", async () => {
  pairs = [pair("toPlex")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "777", isServerAdmin: false };
  jfPlayed = JF_PLAYED;
  respond = (url, method, token) => (url.origin === PLEX && (/^\/library\/metadata\/[\d,]+$/.test(url.pathname) || url.pathname === "/library/onDeck")
    ? new Response("", { status: 401 }) : defaultRespond(url, method, token));
  const r = await runWatchSync();
  assert.ok(r.pairs[0].toPlex?.error);
  assert.deepEqual(scrobbled, []);
  assert.ok(plexLedger.rows.every((m) => m.status === "pending" && m.attempts === 0));
});

test("Jellyfin → Plex: every item refused while the account itself reads fine is per item: each counts an attempt, so the queue ages past them", async () => {
  pairs = [pair("toPlex")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "777", isServerAdmin: false };
  jfPlayed = JF_PLAYED;
  respond = (url, method, token) => (url.origin === PLEX && /^\/library\/metadata\/[\d,]+$/.test(url.pathname)
    ? new Response("", { status: 403 }) : defaultRespond(url, method, token));
  const r = await runWatchSync();
  assert.deepEqual(scrobbled, []);
  assert.ok(plexLedger.rows.length > 0);
  assert.ok(plexLedger.rows.every((m) => m.status === "failed" && m.attempts === 1), "each refused key counts an attempt");
  assert.equal(r.pairs[0].toPlex?.error, undefined, "no pair-level error");
});

test("Plex view-count isolation: refused keys in every quarter of a 500-key batch are isolated and the rest is read", async () => {
  const { readPlexIsolating } = await import("../src/lib/watch-sync-data.ts");
  const keys = Array.from({ length: 500 }, (_, i) => String(1000 + i));
  const bad = new Set(["1010", "1140", "1260", "1390"]);
  const refusal = () => Object.assign(new Error("Plex metadata read failed: 403"), { noRetry: true });
  let probes = 0;
  const out = await readPlexIsolating(
    keys,
    undefined,
    async (group) => {
      if (group.some((k) => bad.has(k))) throw refusal();
      return new Map(group.map((k) => [k, 0]));
    },
    async () => { probes++; return []; },
  );
  assert.equal(probes, 1, "one account check");
  assert.deepEqual([...out.refused.keys()].sort(), [...bad].sort());
  assert.equal(out.read.size, 496, "every other key is read");
});

test("Plex view-count isolation: a dense refusal past the read budget settles the front of the batch first and never throws", async () => {
  const { readPlexIsolating, WATCH_SYNC_ISOLATE_MAX_READS } = await import("../src/lib/watch-sync-data.ts");
  const keys = Array.from({ length: 500 }, (_, i) => String(1000 + i));
  const bad = new Set(keys.filter((_, i) => i % 7 === 0));
  let reads = 0;
  const out = await readPlexIsolating(
    keys,
    undefined,
    async (group) => {
      reads++;
      if (group.some((k) => bad.has(k))) throw Object.assign(new Error("403"), { noRetry: true });
      return new Map(group.map((k) => [k, 1]));
    },
    async () => [],
  );
  assert.ok(reads <= WATCH_SYNC_ISOLATE_MAX_READS + 1);
  assert.ok(out.refused.size > 0, "refused keys are counted, so they age out");
  assert.ok(out.refused.has("1000"), "the front of the batch is settled first");
  for (const k of out.refused.keys()) assert.ok(bad.has(k), "only a truly refused key is charged");
});

test("Plex view-count isolation: an account check that is refused rethrows the batch's refusal; a transient one throws its own error", async () => {
  const { readPlexIsolating } = await import("../src/lib/watch-sync-data.ts");
  const first = Object.assign(new Error("401"), { noRetry: true });
  const readAll = async () => { throw first; };
  await assert.rejects(readPlexIsolating(["1", "2"], undefined, readAll, async () => { throw Object.assign(new Error("401 probe"), { noRetry: true }); }), (e) => e === first);
  const transient = new Error("503");
  await assert.rejects(readPlexIsolating(["1", "2"], undefined, readAll, async () => { throw transient; }), (e) => e === transient);
});

test("a recent play whose title the source library can't name yet HOLDS the read point and is planned once it can", async () => {
  history = [
    { type: "movie", ratingKey: "77", viewedAt: secs(Date.now() - 5 * 60 * MIN), accountID: 555 },
    { type: "movie", ratingKey: "11", viewedAt: secs(Date.now() - 60 * MIN), accountID: 555 },
  ];
  await runWatchSync();
  assert.ok(marked.some((m) => m.startsWith("jm1@")));
  assert.equal(pairs[0].historyReadTo!.getTime(), (secs(Date.now() - 5 * 60 * MIN) * 1000) - 1, "held just before the unresolved play");
  plexLibRows.push({ tmdbId: 300, mediaType: "MOVIE", plexRatingKey: "77", plexRatingKeys: [] });
  jfLibRows.push({ tmdbId: 300, mediaType: "MOVIE", jellyfinItemId: "jm3", jellyfinItemIds: [] });
  try {
    await runWatchSync();
    assert.ok(marked.some((m) => m.startsWith("jm3@")), "planned once the library has it");
  } finally {
    plexLibRows.pop();
    jfLibRows.pop();
  }
});

test("an unresolved play older than the hold window does not hold the read point", async () => {
  const newest = secs(Date.now() - 60 * MIN);
  history = [
    { type: "movie", ratingKey: "77", viewedAt: secs(Date.now() - 50 * 60 * MIN), accountID: 555 },
    { type: "movie", ratingKey: "11", viewedAt: newest, accountID: 555 },
  ];
  await runWatchSync();
  assert.equal(pairs[0].historyReadTo!.getTime(), newest * 1000);
});

test("Jellyfin → Plex: a recent unresolved Jellyfin play holds the Jellyfin read point", async () => {
  pairs = [pair("toPlex")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "777", isServerAdmin: false };
  const held = new Date(Date.now() - 5 * 60 * MIN);
  jfPlayed = [
    { Type: "Movie", Id: "jm2", UserData: { Played: true, LastPlayedDate: new Date(Date.now() - 60 * MIN).toISOString() } },
    { Type: "Movie", Id: "jq", UserData: { Played: true, LastPlayedDate: held.toISOString() } },
  ];
  await runWatchSync();
  assert.equal(pairs[0].jellyfinReadTo!.getTime(), held.getTime() - 1);
});

test("resume points: a Plex copy the server refuses to show the user (403) is that copy's own — the pair's other titles still carry over", async () => {
  pairs = [progressPair("both")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "777", isServerAdmin: false };
  jfResumable = ["jm1", "jm2"];
  jfState.set("jm1", { pos: 1_200_000, last: isoAgo(60) });
  jfState.set("jm2", { pos: 1_800_000, last: isoAgo(60) });
  for (const key of ["11", "12"]) plexState.set(key, { lastViewedAt: NOW_S - 86_400 });
  // Movie 200's second copy sits in a library that isn't shared with the user.
  respond = (url, method, token) => {
    const m = /^\/library\/metadata\/([\d,]+)$/.exec(url.pathname);
    if (url.origin === PLEX && m && m[1].split(",").includes("13")) return new Response("", { status: 403 });
    return defaultRespond(url, method, token);
  };
  const r = await runWatchSync();
  assert.equal(r.pairs[0].progress?.error, undefined);
  assert.deepEqual(progressWrites.map((w) => [w.side, w.id, w.ms]).sort(), [["plex", "11", 1_200_000], ["plex", "12", 1_800_000]]);
  assert.equal(r.pairs[0].progress?.toPlex, 2);
});

test("resume points: a refusal the account check shares is the account's: the pair's resume points error and nothing is written", async () => {
  pairs = [progressPair("toPlex")];
  plexUser = { source: "plex", serverInstance: "", sourceUserId: "777", isServerAdmin: false };
  jfResumable = ["jm2"];
  jfState.set("jm2", { pos: 1_800_000, last: isoAgo(60) });
  respond = (url, method, token) => (url.origin === PLEX && (/^\/library\/metadata\/[\d,]+$/.test(url.pathname) || url.pathname === "/library/onDeck")
    ? new Response("", { status: 401 }) : defaultRespond(url, method, token));
  const r = await runWatchSync();
  assert.ok(r.pairs[0].progress?.error);
  assert.deepEqual(progressWrites, []);
});
