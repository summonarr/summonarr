// The media servers' own watch records for "For You" (guardrail 40c):
// src/lib/server-watch-history.ts (pure counting rules) and
// src/lib/server-watch-history-data.ts (the import run). Pinned here:
//
//   1. Plex: the owner's plays (local account "1") belong to the owner's plex.tv
//      id; other accounts' plays never land on the wrong identity; a play AT the
//      read point is not counted again; an undated play counts only on a full read.
//   2. Jellyfin: a full read counts PlayCount (the lifetime tally), an
//      incremental read counts ONE play per item played since — never the
//      lifetime count again.
//   3. The run is incremental and idempotent: a second run over the same history
//      counts nothing twice, even when the server ignores the viewedAt filter.
//   4. An identity's rows and its read point commit TOGETHER: a failed write
//      leaves both, and the next run counts those plays exactly once.
//   5. Owner unknown (plex.tv down) ⇒ the owner's read point HOLDS.
//   6. An aborted walk writes nothing.
//   7. Favorites are read only for an identity linked to an account, and set
//      the flag on exactly the favorited titles.
//   8. Nothing here ever writes PlayHistory (guardrail 19).
//   9. "Linked" is the For You read side's rule (linkedIdentityBranches): the FK
//      OR an account's provider subject on an unpinned row — so a Plex friend
//      whose row's FK is still null is imported, and a pinned row is not.
//  10. A NAMED server removed mid-run writes no rows and no read point.
//  11. The read point is a compare-and-swap: a concurrent import that counted
//      the same window first wins, and this one writes nothing (never twice).
//  12. A row first stored under the "TMDB #id" placeholder takes the library's
//      name once the library has one.
//
// Harness: in-memory prisma stubs, a staged-commit $transaction, a scripted
// globalThis.fetch (RFC1918 IP literals for the servers; plex.tv behind a DNS
// stub). No DB, no network.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
process.env.NEXTAUTH_SECRET = "server-history-test-secret-0123456789abcdef";
process.env.AUTH_URL = "http://localhost:3000";

const fakeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;
if ((dns as { lookup: unknown }).lookup !== fakeLookup) throw new Error("could not stub dns.lookup");

const errors: string[] = [];
const warns: string[] = [];
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };

// ── scripted upstreams ───────────────────────────────────────────────────────
const PLEX = "http://10.81.0.1:32400";
const JF = "http://10.82.0.1:8096";
type Call = { origin: string; path: string; params: URLSearchParams };
let calls: Call[] = [];
let respond: (url: URL) => Response | Promise<Response> = (url) => {
  throw new Error(`unexpected fetch ${url}`);
};
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = new URL(String(input));
  calls.push({ origin: url.origin, path: url.pathname, params: url.searchParams });
  return respond(url);
}) as typeof fetch;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel, shadowPrismaClientMethod } = await import("./_helpers.mts");
const { resetLogDedup } = await import("../src/lib/log-dedup.ts");
const { invalidateFeatureFlagCache } = await import("../src/lib/features.ts");

// ── settings ─────────────────────────────────────────────────────────────────
const settings = new Map<string, string>();
shadowPrismaModel(prisma, "setting", {
  findUnique: async (args: { where: { key: string } }) => {
    const v = settings.get(args.where.key);
    return v === undefined ? null : { key: args.where.key, value: v };
  },
  findMany: async (args?: { where?: { key?: { in?: string[] } } }) => {
    const keys = args?.where?.key?.in;
    return [...settings.entries()].filter(([k]) => !keys || keys.includes(k)).map(([key, value]) => ({ key, value }));
  },
});

// ── identities ───────────────────────────────────────────────────────────────
type Identity = { id: string; source: string; serverInstance: string; sourceUserId: string; isServerAdmin: boolean; userId: string | null; active: boolean; manualUserLink?: boolean };
let identities: Identity[] = [];
type Cursor = { mediaServerUserId: string; readTo: Date | null; importedAt: Date | null };
let cursors: Cursor[] = [];
// The linked-only scope's branches: the FK, or a subject on an unpinned row.
type ScopeBranch = { userId?: { not: null }; manualUserLink?: boolean; sourceUserId?: { in: string[] } };
function matchesBranch(i: Identity, b: ScopeBranch): boolean {
  if (b.userId !== undefined && i.userId === null) return false;
  if (b.manualUserLink !== undefined && (i.manualUserLink ?? false) !== b.manualUserLink) return false;
  if (b.sourceUserId !== undefined && !b.sourceUserId.in.includes(i.sourceUserId)) return false;
  return true;
}
shadowPrismaModel(prisma, "mediaServerUser", {
  findMany: async (args: { where: { source: string; serverInstance: string; active: boolean; userId?: { not: null }; OR?: ScopeBranch[] } }) =>
    identities
      .filter((i) => i.source === args.where.source && i.serverInstance === args.where.serverInstance && i.active === args.where.active)
      // HONOUR the linked-only scope: a stub that ignored it would hand the run
      // unlinked identities and the co-watch-off pin below would test nothing.
      .filter((i) => args.where.userId === undefined || i.userId !== null)
      .filter((i) => args.where.OR === undefined || args.where.OR.some((b) => matchesBranch(i, b)))
      .map((i) => ({
        id: i.id,
        sourceUserId: i.sourceUserId,
        isServerAdmin: i.isServerAdmin,
        userId: i.userId,
        manualUserLink: i.manualUserLink ?? false,
        watchCursor: (() => {
          const c = cursors.find((x) => x.mediaServerUserId === i.id);
          return c ? { readTo: c.readTo, importedAt: c.importedAt } : null;
        })(),
      })),
});

// ── accounts (their provider subjects: the linkage rule's second branch) ─────
type Account = { id: string; plexUserId: string | null; jellyfinUserId: string | null };
let accounts: Account[] = [];
shadowPrismaModel(prisma, "user", {
  findMany: async (args: { where: { plexUserId?: { not: null }; jellyfinUserId?: { not: null } } }) =>
    accounts.filter((a) =>
      (args.where.plexUserId === undefined || a.plexUserId !== null) &&
      (args.where.jellyfinUserId === undefined || a.jellyfinUserId !== null)),
});

// ── library ──────────────────────────────────────────────────────────────────
type PlexLib = { tmdbId: number; mediaType: "MOVIE" | "TV"; serverInstance: string; plexRatingKey: string | null; plexRatingKeys: string[]; title: string | null };
type JfLib = { tmdbId: number; mediaType: "MOVIE" | "TV"; serverInstance: string; jellyfinItemId: string | null; jellyfinItemIds: string[]; title: string | null };
let plexLib: PlexLib[] = [];
let jfLib: JfLib[] = [];
shadowPrismaModel(prisma, "plexLibraryItem", {
  findMany: async (args: { where: { serverInstance: string; OR: [{ plexRatingKey: { in: string[] } }, { plexRatingKeys: { hasSome: string[] } }] } }) => {
    const keys = new Set([...args.where.OR[0].plexRatingKey.in, ...args.where.OR[1].plexRatingKeys.hasSome]);
    return plexLib.filter((r) => r.serverInstance === args.where.serverInstance && ((r.plexRatingKey && keys.has(r.plexRatingKey)) || r.plexRatingKeys.some((k) => keys.has(k))));
  },
});
shadowPrismaModel(prisma, "jellyfinLibraryItem", {
  findMany: async (args: { where: { serverInstance: string; OR: [{ jellyfinItemId: { in: string[] } }, { jellyfinItemIds: { hasSome: string[] } }] } }) => {
    const ids = new Set([...args.where.OR[0].jellyfinItemId.in, ...args.where.OR[1].jellyfinItemIds.hasSome]);
    return jfLib
      .filter((r) => r.serverInstance === args.where.serverInstance && ((r.jellyfinItemId && ids.has(r.jellyfinItemId)) || r.jellyfinItemIds.some((k) => ids.has(k))))
      .sort((a, b) => a.tmdbId - b.tmdbId);
  },
});

// Guardrail 19: this job never writes a play.
const forbidden: string[] = [];
shadowPrismaModel(prisma, "playHistory", Object.fromEntries(
  ["create", "createMany", "update", "updateMany", "upsert", "delete", "deleteMany"].map((m) => [m, async () => {
    forbidden.push(`playHistory.${m}`);
    throw new Error("the server-history import must never write PlayHistory");
  }]),
));

// ── stored rows + a staged-commit transaction ────────────────────────────────
type Row = { mediaServerUserId: string; tmdbId: number; mediaType: "MOVIE" | "TV"; title: string; plays: number; lastWatchedAt: Date | null; favorite: boolean };
let rows: Row[] = [];
// Identity whose write fails (the createMany throws) — the transaction must roll
// back its rows AND its read point.
let failWriteFor: string | null = null;
let updateManyCalls = 0;
let transactions = 0;
shadowPrismaClientMethod(prisma, "$transaction", async (fn: unknown) => {
  if (typeof fn !== "function") throw new Error("only interactive transactions are expected");
  transactions++;
  let stagedRows = rows.map((r) => ({ ...r }));
  const stagedCursors = cursors.map((c) => ({ ...c }));
  const tx = {
    // stillRegisteredInTx's registry read (a named server only). Both call
    // shapes (guardrail 23a): a Prisma.sql object, or a template + values.
    $queryRaw: async (q: { values?: unknown[] } | TemplateStringsArray, ...rest: unknown[]) => {
      const key = String(("raw" in q ? rest : q.values ?? [])[0]);
      const value = settings.get(key);
      return value === undefined ? [] : [{ value }];
    },
    serverWatchedTitle: {
      findMany: async (args: { where: { mediaServerUserId: string } }) =>
        stagedRows.filter((r) => r.mediaServerUserId === args.where.mediaServerUserId).map(({ mediaServerUserId: _m, ...r }) => r),
      // The whole identity, or (the diffed write) one media type's tmdbIds.
      deleteMany: async (args: { where: { mediaServerUserId: string; mediaType?: string; tmdbId?: { in: number[] } } }) => {
        const w = args.where;
        const hit = (r: Row) =>
          r.mediaServerUserId === w.mediaServerUserId &&
          (w.mediaType === undefined || r.mediaType === w.mediaType) &&
          (w.tmdbId === undefined || w.tmdbId.in.includes(r.tmdbId));
        const before = stagedRows.length;
        stagedRows = stagedRows.filter((r) => !hit(r));
        return { count: before - stagedRows.length };
      },
      updateMany: async (args: { where: { mediaServerUserId: string; tmdbId: number; mediaType: string }; data: Partial<Row> }) => {
        if (failWriteFor === args.where.mediaServerUserId) throw new Error("simulated write failure");
        let count = 0;
        for (const r of stagedRows) {
          if (r.mediaServerUserId === args.where.mediaServerUserId && r.tmdbId === args.where.tmdbId && r.mediaType === args.where.mediaType) {
            Object.assign(r, args.data);
            count++;
          }
        }
        updateManyCalls++;
        return { count };
      },
      createMany: async (args: { data: Row[] }) => {
        if (failWriteFor && args.data.some((r) => r.mediaServerUserId === failWriteFor)) throw new Error("simulated write failure");
        stagedRows.push(...args.data.map((r) => ({ ...r })));
        return { count: args.data.length };
      },
    },
    // The read point's compare-and-swap: update where it is still the one the
    // run read, else (never read) insert unless a row exists.
    serverWatchCursor: {
      updateMany: async (args: { where: { mediaServerUserId: string; readTo: Date | null }; data: Partial<Cursor> }) => {
        const c = stagedCursors.find((x) => x.mediaServerUserId === args.where.mediaServerUserId);
        if (!c || (c.readTo?.getTime() ?? null) !== (args.where.readTo?.getTime() ?? null)) return { count: 0 };
        Object.assign(c, args.data);
        return { count: 1 };
      },
      createMany: async (args: { data: Cursor[]; skipDuplicates?: boolean }) => {
        let count = 0;
        for (const d of args.data) {
          if (stagedCursors.some((x) => x.mediaServerUserId === d.mediaServerUserId)) continue;
          stagedCursors.push({ ...d });
          count++;
        }
        return { count };
      },
    },
  };
  const out = await (fn as (t: unknown) => Promise<unknown>)(tx);
  rows = stagedRows; // commit only when the callback resolved
  cursors = stagedCursors;
  return out;
});

const pure = await import("../src/lib/server-watch-history.ts");
const { importServerWatchHistory } = await import("../src/lib/server-watch-history-data.ts");
const { parseJellyfinFavorite } = await import("../src/lib/jellyfin.ts");

// ── fixtures ─────────────────────────────────────────────────────────────────
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
const secs = (d: Date) => Math.floor(d.getTime() / 1000);
const OWNER_PLEX_TV_ID = "9001";

function configurePlex(): void {
  settings.set("plexServerUrl", PLEX);
  settings.set("plexAdminToken", "plex-admin-token");
}
function configureJellyfin(): void {
  settings.set("jellyfinUrl", JF);
  settings.set("jellyfinApiKey", "jf-key");
}

let plexHistory: unknown[] = [];
let plexTvUp = true;
let jfPlayed = new Map<string, unknown[]>();
let jfFavorites = new Map<string, unknown[]>();
// userId (or "*" for everyone) → the HTTP status the Jellyfin server answers.
let jfStatus = new Map<string, number>();
function serve(url: URL): Response {
  if (url.hostname === "plex.tv") {
    return plexTvUp ? json({ id: Number(OWNER_PLEX_TV_ID), email: "owner@example.com", username: "owner" }) : new Response("down", { status: 503 });
  }
  if (url.origin === PLEX && url.pathname === "/status/sessions/history/all") {
    // Newest first, as the real server answers sort=viewedAt:desc — the
    // incremental walk stops at the first record older than its read point.
    const sorted = [...plexHistory].sort((a, b) => Number((b as { viewedAt: number }).viewedAt) - Number((a as { viewedAt: number }).viewedAt));
    return json({ MediaContainer: { Metadata: sorted, totalSize: sorted.length, size: sorted.length } });
  }
  if (url.origin === JF && url.pathname === "/Items") {
    const user = url.searchParams.get("userId")!;
    const refused = jfStatus.get(user) ?? jfStatus.get("*");
    if (refused !== undefined) return new Response("refused", { status: refused });
    const items = url.searchParams.get("Filters") === "IsFavorite" ? jfFavorites.get(user) ?? [] : jfPlayed.get(user) ?? [];
    const start = Number(url.searchParams.get("StartIndex") ?? 0);
    return json({ Items: start === 0 ? items : [], TotalRecordCount: items.length });
  }
  throw new Error(`unexpected fetch ${url}`);
}

const plexRec = (o: Record<string, unknown>) => o;
const rowsOf = (id: string) => rows.filter((r) => r.mediaServerUserId === id).map((r) => [r.tmdbId, r.mediaType, r.plays, r.favorite]).sort();
const cursorOf = (id: string) => cursors.find((c) => c.mediaServerUserId === id)?.readTo ?? null;

beforeEach(() => {
  settings.clear();
  invalidateFeatureFlagCache();
  resetLogDedup();
  calls = [];
  errors.length = 0;
  warns.length = 0;
  forbidden.length = 0;
  identities = [];
  accounts = [];
  cursors = [];
  rows = [];
  failWriteFor = null;
  plexTvUp = true;
  plexHistory = [];
  jfPlayed = new Map();
  jfFavorites = new Map();
  jfStatus = new Map();
  plexLib = [
    { tmdbId: 100, mediaType: "MOVIE", serverInstance: "", plexRatingKey: "100", plexRatingKeys: [], title: "Movie 100" },
    // A show whose second copy's key (500) lives only in the array column (37c).
    { tmdbId: 450, mediaType: "TV", serverInstance: "", plexRatingKey: "450", plexRatingKeys: ["450", "500"], title: "Show 450" },
  ];
  jfLib = [
    { tmdbId: 700, mediaType: "MOVIE", serverInstance: "", jellyfinItemId: "jf-movie-700", jellyfinItemIds: [], title: "Movie 700" },
    { tmdbId: 800, mediaType: "TV", serverInstance: "", jellyfinItemId: "jf-series-800", jellyfinItemIds: [], title: "Show 800" },
    { tmdbId: 900, mediaType: "MOVIE", serverInstance: "", jellyfinItemId: "jf-movie-900", jellyfinItemIds: [], title: "Movie 900" },
  ];
  respond = serve;
});

// ═══ pure rules ══════════════════════════════════════════════════════════════

const titleFor = (k: string) =>
  k === "100" ? { tmdbId: 100, mediaType: "MOVIE" as const } : k === "500" ? { tmdbId: 450, mediaType: "TV" as const } : null;

test("foldPlexHistory: the owner's local '1' is the owner's plex.tv id; other accounts never land here", () => {
  const recs = [
    { kind: "movie" as const, itemKey: "100", showKey: null, viewedAt: ago(3), accountId: "1" },
    { kind: "movie" as const, itemKey: "100", showKey: null, viewedAt: ago(2), accountId: "1" },
    { kind: "movie" as const, itemKey: "100", showKey: null, viewedAt: ago(1), accountId: "77" },
    { kind: "episode" as const, itemKey: "501", showKey: "500", viewedAt: ago(4), accountId: "1" },
  ];
  const { deltas } = pure.foldPlexHistory(recs, OWNER_PLEX_TV_ID, OWNER_PLEX_TV_ID, null, titleFor);
  assert.deepEqual([...deltas.values()].map((d) => [d.tmdbId, d.mediaType, d.plays]).sort(), [[100, "MOVIE", 2], [450, "TV", 1]]);
  // Owner unknown: "1" can't be placed, so it is nobody's.
  assert.equal(pure.foldPlexHistory(recs, OWNER_PLEX_TV_ID, null, null, titleFor).deltas.size, 0);
  // A shared account is matched by its own plex.tv id.
  assert.deepEqual([...pure.foldPlexHistory(recs, "77", OWNER_PLEX_TV_ID, null, titleFor).deltas.values()].map((d) => d.plays), [1]);
});

test("foldPlexHistory: strictly AFTER the read point; undated plays count only on a full read; a mistyped key is unresolved", () => {
  const readTo = ago(2);
  const recs = [
    { kind: "movie" as const, itemKey: "100", showKey: null, viewedAt: readTo, accountId: "5" }, // AT the read point: counted before
    { kind: "movie" as const, itemKey: "100", showKey: null, viewedAt: ago(1), accountId: "5" },
    { kind: "movie" as const, itemKey: "100", showKey: null, viewedAt: null, accountId: "5" },
    // A movie record whose key resolves to a SHOW is not a play of that show.
    { kind: "movie" as const, itemKey: "500", showKey: null, viewedAt: ago(1), accountId: "5" },
  ];
  const inc = pure.foldPlexHistory(recs, "5", null, readTo, titleFor);
  assert.deepEqual([...inc.deltas.values()].map((d) => d.plays), [1]);
  assert.equal(inc.unresolved, 1);
  const full = pure.foldPlexHistory(recs, "5", null, null, titleFor);
  assert.deepEqual([...full.deltas.values()].map((d) => d.plays), [3], "the undated play and the boundary play both count on a full read");
});

test("foldJellyfinPlayed: a full read counts PlayCount; an incremental read counts ONE play per item since the read point", () => {
  const jfTitle = (id: string) => (id === "m" ? { tmdbId: 1, mediaType: "MOVIE" as const } : id === "s" ? { tmdbId: 2, mediaType: "TV" as const } : null);
  const items = [
    { kind: "movie" as const, itemKey: "m", showKey: null, lastPlayedAt: ago(1), playCount: 4 },
    { kind: "episode" as const, itemKey: "e1", showKey: "s", lastPlayedAt: ago(2), playCount: 2 },
    { kind: "episode" as const, itemKey: "e2", showKey: "s", lastPlayedAt: ago(10), playCount: 1 },
  ];
  const full = pure.foldJellyfinPlayed(items, null, jfTitle);
  assert.deepEqual([...full.deltas.values()].map((d) => [d.tmdbId, d.plays]).sort(), [[1, 4], [2, 3]]);
  const inc = pure.foldJellyfinPlayed(items, ago(5), jfTitle);
  assert.deepEqual([...inc.deltas.values()].map((d) => [d.tmdbId, d.plays]).sort(), [[1, 1], [2, 1]], "never the lifetime PlayCount again");
});

test("mergeServerWatchedRows: plays add, the later date wins, favorites set only when read, empty rows drop", () => {
  const t0 = ago(30);
  const existing = [
    { tmdbId: 1, mediaType: "MOVIE" as const, title: "One", plays: 2, lastWatchedAt: t0, favorite: true },
    { tmdbId: 2, mediaType: "MOVIE" as const, title: "Two", plays: 0, lastWatchedAt: null, favorite: true },
  ];
  const oneDayAgo = ago(1); // read the clock once: two ago(1) calls can straddle a millisecond tick
  const deltas = new Map([["1:MOVIE", { tmdbId: 1, mediaType: "MOVIE" as const, plays: 1, lastWatchedAt: oneDayAgo }]]);
  const name = () => null;
  // Favorites not read this run: every stored flag stands.
  const kept = pure.mergeServerWatchedRows(existing, deltas, null, name);
  assert.deepEqual(kept.map((r) => [r.tmdbId, r.plays, r.favorite]), [[1, 3, true], [2, 0, true]]);
  assert.equal(kept[0].lastWatchedAt!.getTime(), oneDayAgo.getTime());
  // Favorites read: 2 is no longer one, so its play-less row goes; 3 is new.
  const read = pure.mergeServerWatchedRows(existing, deltas, new Set(["3:TV"]), name);
  assert.deepEqual(read.map((r) => [r.tmdbId, r.mediaType, r.plays, r.favorite]).sort(), [[1, "MOVIE", 3, false], [3, "TV", 0, true]]);
  const point = ago(1);
  assert.equal(pure.nextReadTo(point, [ago(5), null])!.getTime(), point.getTime(), "a read point never moves backwards");
  assert.ok(pure.sameServerWatchedRows(kept, kept.map((r) => ({ ...r }))));
  assert.ok(!pure.sameServerWatchedRows(kept, read));
  assert.equal(read.find((r) => r.tmdbId === 3)!.title, "TMDB #3", "a title the library can't name gets the placeholder");
});

test("mergeServerWatchedRows: a touched row stored under the placeholder takes the library's name; an unnamed title keeps what is stored", () => {
  const existing = [
    { tmdbId: 1, mediaType: "MOVIE" as const, title: "TMDB #1", plays: 1, lastWatchedAt: ago(9), favorite: false },
    { tmdbId: 2, mediaType: "MOVIE" as const, title: "Two", plays: 1, lastWatchedAt: ago(8), favorite: false },
  ];
  const at = ago(1);
  const deltas = new Map([
    ["1:MOVIE", { tmdbId: 1, mediaType: "MOVIE" as const, plays: 1, lastWatchedAt: at }],
    ["2:MOVIE", { tmdbId: 2, mediaType: "MOVIE" as const, plays: 1, lastWatchedAt: at }],
  ]);
  const names = (t: { tmdbId: number }) => (t.tmdbId === 1 ? "One" : null);
  const merged = pure.mergeServerWatchedRows(existing, deltas, null, names);
  assert.deepEqual(merged.map((r) => [r.tmdbId, r.title, r.plays]).sort(), [[1, "One", 2], [2, "Two", 2]]);
  // A title-only change is a change, so it gets written.
  const renamed = existing.map((r) => (r.tmdbId === 1 ? { ...r, title: "One" } : r));
  assert.ok(!pure.sameServerWatchedRows(existing, renamed));
});

test("parseJellyfinFavorite: movies and series only; a row the server says is NOT a favorite is dropped", () => {
  assert.deepEqual(parseJellyfinFavorite({ Type: "Movie", Id: "a", UserData: { IsFavorite: true } }), { kind: "movie", itemId: "a" });
  assert.deepEqual(parseJellyfinFavorite({ Type: "Series", Id: "b" }), { kind: "series", itemId: "b" });
  assert.equal(parseJellyfinFavorite({ Type: "Episode", Id: "c" }), null);
  assert.equal(parseJellyfinFavorite({ Type: "Movie", Id: "d", UserData: { IsFavorite: false } }), null);
});

// ═══ the import run: Plex ════════════════════════════════════════════════════

function plexSetup(): void {
  configurePlex();
  identities = [
    { id: "msu-owner", source: "plex", serverInstance: "", sourceUserId: OWNER_PLEX_TV_ID, isServerAdmin: true, userId: "u-owner", active: true },
    { id: "msu-friend", source: "plex", serverInstance: "", sourceUserId: "2", isServerAdmin: false, userId: "u-friend", active: true },
  ];
  plexHistory = [
    plexRec({ type: "movie", ratingKey: "100", viewedAt: secs(ago(5)), accountID: 1 }),
    plexRec({ type: "movie", ratingKey: "100", viewedAt: secs(ago(9)), accountID: 1 }),
    plexRec({ type: "episode", ratingKey: "501", grandparentRatingKey: "500", parentIndex: 1, index: 1, viewedAt: secs(ago(3)), accountID: 2 }),
    // An account nobody here owns, and a title not in the library.
    plexRec({ type: "movie", ratingKey: "100", viewedAt: secs(ago(4)), accountID: 3 }),
    plexRec({ type: "movie", ratingKey: "4040", viewedAt: secs(ago(4)), accountID: 2 }),
  ];
}

test("plex first import: each identity gets ITS plays, the owner via local id 1, with its read point; no PlayHistory write", async () => {
  plexSetup();
  const result = await importServerWatchHistory();
  assert.equal(result.failedServers, 0);
  assert.equal(result.servers, 1, "only the configured Plex server with identities counts as read");
  assert.deepEqual(rowsOf("msu-owner"), [[100, "MOVIE", 2, false]]);
  assert.deepEqual(rowsOf("msu-friend"), [[450, "TV", 1, false]]);
  assert.equal(result.unresolved, 1, "the title the library doesn't have");
  // Each was a never-read identity, so each walk was filtered to its account
  // and anchors its read point at the walk's start (less the clock margin),
  // never below a play it counted.
  const newest = new Date(secs(ago(3)) * 1000);
  for (const id of ["msu-owner", "msu-friend"]) {
    const at = cursorOf(id)!.getTime();
    assert.ok(at > newest.getTime() && at > Date.now() - 10 * 60 * 1000 && at <= Date.now(), id);
  }
  assert.equal(rows.find((r) => r.tmdbId === 450)!.title, "Show 450", "named from the library row");
  assert.deepEqual(forbidden, []);
});

test("a configured server with no identities to import is not counted as read", async () => {
  plexSetup();
  identities = [];
  const result = await importServerWatchHistory();
  assert.equal(result.servers, 0);
  assert.equal(result.failedServers, 0);
});

test("plex re-run over the SAME history counts nothing twice — even when the server ignores the viewedAt filter", async () => {
  plexSetup();
  await importServerWatchHistory();
  calls = [];
  // The stub returns the whole history again (a server that ignores viewedAt>).
  await importServerWatchHistory();
  assert.deepEqual(rowsOf("msu-owner"), [[100, "MOVIE", 2, false]]);
  assert.deepEqual(rowsOf("msu-friend"), [[450, "TV", 1, false]]);
  const historyCall = calls.find((c) => c.path === "/status/sessions/history/all")!;
  assert.ok([...historyCall.params.keys()].some((k) => k.startsWith("viewedAt")), "the second walk asks only for what is new");

  // A new play is counted once.
  plexHistory = [...plexHistory, plexRec({ type: "movie", ratingKey: "100", viewedAt: secs(ago(0.0005)), accountID: 1 })];
  await importServerWatchHistory();
  assert.deepEqual(rowsOf("msu-owner"), [[100, "MOVIE", 3, false]]);
});

test("plex: a failed write rolls back that identity's rows AND read point; the next run counts its plays exactly once", async () => {
  plexSetup();
  failWriteFor = "msu-friend";
  const result = await importServerWatchHistory();
  assert.equal(result.failedIdentities, 1);
  assert.deepEqual(rowsOf("msu-friend"), []);
  assert.equal(cursorOf("msu-friend"), null, "no read point moved past the plays that were not written");
  assert.deepEqual(rowsOf("msu-owner"), [[100, "MOVIE", 2, false]], "the other identity committed on its own");

  failWriteFor = null;
  await importServerWatchHistory();
  assert.deepEqual(rowsOf("msu-friend"), [[450, "TV", 1, false]]);
  assert.deepEqual(rowsOf("msu-owner"), [[100, "MOVIE", 2, false]], "the owner's plays are not counted again");
});

test("plex: owner unknown (plex.tv down) ⇒ the owner's read point HOLDS; the friend is still imported", async () => {
  plexSetup();
  plexTvUp = false;
  await importServerWatchHistory();
  assert.deepEqual(rowsOf("msu-owner"), []);
  assert.equal(cursorOf("msu-owner"), null);
  assert.deepEqual(rowsOf("msu-friend"), [[450, "TV", 1, false]]);

  plexTvUp = true;
  await importServerWatchHistory();
  assert.deepEqual(rowsOf("msu-owner"), [[100, "MOVIE", 2, false]], "the held plays arrive once plex.tv answers");
});

test("plex: a run aborted before it starts, or MID-WALK, writes nothing and moves no read point", async () => {
  plexSetup();
  const before = new AbortController();
  before.abort();
  assert.equal((await importServerWatchHistory({ signal: before.signal })).aborted, true);
  assert.deepEqual(rows, []);

  // Aborted while the history page is in flight: the walk returns what it read,
  // and none of it may be written (a partial walk would advance read points
  // past plays it never saw).
  const during = new AbortController();
  respond = (url) => {
    if (url.pathname === "/status/sessions/history/all") during.abort();
    return serve(url);
  };
  await importServerWatchHistory({ signal: during.signal });
  assert.deepEqual(rows, []);
  assert.deepEqual(cursors, []);
});

// ═══ the import run: Jellyfin ════════════════════════════════════════════════

const jfItem = (o: { type: "Movie" | "Episode"; id: string; series?: string; played: Date; count: number }) => ({
  Type: o.type,
  Id: o.id,
  ...(o.series ? { SeriesId: o.series, ParentIndexNumber: 1, IndexNumber: 1 } : {}),
  UserData: { Played: true, PlayCount: o.count, LastPlayedDate: o.played.toISOString() },
});

test("jellyfin: a full read counts PlayCount, the next read counts one per item since; favorites only for a LINKED identity", async () => {
  configureJellyfin();
  identities = [
    { id: "msu-jf", source: "jellyfin", serverInstance: "", sourceUserId: "jf-user", isServerAdmin: false, userId: "u1", active: true },
    { id: "msu-jf-unlinked", source: "jellyfin", serverInstance: "", sourceUserId: "jf-other", isServerAdmin: false, userId: null, active: true },
  ];
  jfPlayed.set("jf-user", [
    jfItem({ type: "Movie", id: "jf-movie-700", played: ago(2), count: 3 }),
    jfItem({ type: "Episode", id: "ep-1", series: "jf-series-800", played: ago(4), count: 1 }),
    jfItem({ type: "Episode", id: "ep-2", series: "jf-series-800", played: ago(6), count: 2 }),
  ]);
  jfPlayed.set("jf-other", [jfItem({ type: "Movie", id: "jf-movie-700", played: ago(3), count: 1 })]);
  jfFavorites.set("jf-user", [{ Type: "Movie", Id: "jf-movie-900", UserData: { IsFavorite: true } }, { Type: "Series", Id: "jf-series-800", UserData: { IsFavorite: true } }]);
  jfFavorites.set("jf-other", [{ Type: "Movie", Id: "jf-movie-900", UserData: { IsFavorite: true } }]);

  await importServerWatchHistory();
  assert.deepEqual(rowsOf("msu-jf"), [[700, "MOVIE", 3, false], [800, "TV", 3, true], [900, "MOVIE", 0, true]]);
  // Co-watch OFF (the default): a shelf is its own viewer's, so an identity
  // linked to no account is neither read nor stored.
  assert.deepEqual(rowsOf("msu-jf-unlinked"), []);
  assert.ok(!calls.some((c) => c.params.get("userId") === "jf-other"), "an unlinked identity costs no request at all");
  const favCall = calls.find((c) => c.params.get("Filters") === "IsFavorite")!;
  assert.equal(favCall.params.get("CollapseBoxSetItems"), "false", "guardrail 37d");

  // Next run: the movie was watched once more since; the server still reports
  // its LIFETIME PlayCount (4), which must not be added again.
  jfPlayed.set("jf-user", [
    jfItem({ type: "Movie", id: "jf-movie-700", played: ago(0.5), count: 4 }),
    ...jfPlayed.get("jf-user")!.slice(1),
  ]);
  jfFavorites.set("jf-user", [{ Type: "Series", Id: "jf-series-800", UserData: { IsFavorite: true } }]);
  await importServerWatchHistory();
  assert.deepEqual(rowsOf("msu-jf"), [[700, "MOVIE", 4, false], [800, "TV", 3, true]], "+1, not +4; the dropped favorite's play-less row is gone");
  assert.deepEqual(forbidden, []);

  // Co-watch ON: everyone's viewing feeds it, so the unlinked identity's
  // history is imported — but still no favorites (they only seed a shelf).
  settings.set("feature.behavior.forYouCoWatch", "true");
  invalidateFeatureFlagCache();
  calls = [];
  await importServerWatchHistory();
  assert.deepEqual(rowsOf("msu-jf-unlinked"), [[700, "MOVIE", 1, false]]);
  assert.ok(
    !calls.some((c) => c.params.get("userId") === "jf-other" && c.params.get("Filters") === "IsFavorite"),
    "an identity linked to no account costs no favorites read",
  );
});

const jfIdentity = (n: number) => ({ id: `msu-jf-${n}`, source: "jellyfin" as const, serverInstance: "", sourceUserId: `jf-user-${n}`, isServerAdmin: false, userId: `u${n}`, active: true });
const jfUsersAsked = () => [...new Set(calls.filter((c) => c.params.get("userId")?.startsWith("jf-user-")).map((c) => c.params.get("userId")))];

test("jellyfin: a refused API key is the server's failure: one request, one deduplicated warning, no per-identity error", async () => {
  configureJellyfin();
  identities = [jfIdentity(1), jfIdentity(2), jfIdentity(3)];
  jfStatus.set("*", 401);
  const result = await importServerWatchHistory();
  assert.equal(result.failedServers, 1);
  assert.equal(result.failedIdentities, 0);
  assert.deepEqual(jfUsersAsked(), ["jf-user-1"], "the other identities are not asked the same doomed question");
  assert.equal(errors.filter((e) => e.includes("Jellyfin history read failed")).length, 0);
  assert.equal(warns.filter((w) => w.includes("could not read jellyfin server")).length, 1);
  // The same refusal next run says nothing more (guardrail 7b).
  await importServerWatchHistory();
  assert.equal(warns.filter((w) => w.includes("could not read jellyfin server")).length, 1);
});

test("jellyfin: a 404 for one user stays that identity's failure and the next identities are still read", async () => {
  configureJellyfin();
  identities = [jfIdentity(1), jfIdentity(2), jfIdentity(3)];
  jfStatus.set("jf-user-1", 404);
  jfStatus.set("jf-user-2", 404);
  jfPlayed.set("jf-user-3", [jfItem({ type: "Movie", id: "jf-movie-700", played: ago(2), count: 1 })]);
  const result = await importServerWatchHistory();
  assert.equal(result.failedServers, 0);
  assert.equal(result.failedIdentities, 2);
  assert.deepEqual(rowsOf("msu-jf-3"), [[700, "MOVIE", 1, false]]);
});

test("jellyfin: an identity with nothing new since its read point and no favorites read opens no transaction", async () => {
  configureJellyfin();
  settings.set("feature.behavior.forYouCoWatch", "true");
  invalidateFeatureFlagCache();
  identities = [{ id: "msu-idle", source: "jellyfin", serverInstance: "", sourceUserId: "jf-idle", isServerAdmin: false, userId: null, active: true }];
  jfPlayed.set("jf-idle", [jfItem({ type: "Movie", id: "jf-movie-700", played: ago(3), count: 1 })]);
  await importServerWatchHistory();
  assert.deepEqual(rowsOf("msu-idle"), [[700, "MOVIE", 1, false]]);
  const readTo = cursorOf("msu-idle");
  assert.ok(readTo);

  transactions = 0;
  await importServerWatchHistory();
  assert.equal(transactions, 0, "nothing to write: the registry row is not locked for it");
  assert.deepEqual(rowsOf("msu-idle"), [[700, "MOVIE", 1, false]]);
  assert.equal(cursorOf("msu-idle")?.getTime(), readTo.getTime());
});

test("plex: with co-watch OFF an unlinked account's plays are not stored, and it never forces a full walk", async () => {
  plexSetup();
  identities.push({ id: "msu-stranger", source: "plex", serverInstance: "", sourceUserId: "3", isServerAdmin: false, userId: null, active: true });
  await importServerWatchHistory();
  assert.deepEqual(rowsOf("msu-stranger"), []);
  assert.equal(cursorOf("msu-stranger"), null);
  calls = [];
  await importServerWatchHistory();
  const historyCall = calls.find((c) => c.path === "/status/sessions/history/all")!;
  assert.ok([...historyCall.params.keys()].some((k) => k.startsWith("viewedAt")), "the never-read stranger does not drag every run back to a full walk");
});

// ═══ linked by the read side's rule, not the FK alone ════════════════════════

test("plex, co-watch OFF: a friend linked only by their plex.tv subject (FK still null) is imported; a pinned row is not", async () => {
  plexSetup();
  // The friend signed up after their last play, so the poller has not set the FK.
  identities[1].userId = null;
  accounts = [{ id: "u-friend", plexUserId: "2", jellyfinUserId: null }];
  // Account 3 matches a row an admin pinned (unlinked by hand): the pin wins.
  identities.push({ id: "msu-pinned", source: "plex", serverInstance: "", sourceUserId: "3", isServerAdmin: false, userId: null, active: true, manualUserLink: true });
  accounts.push({ id: "u-three", plexUserId: "3", jellyfinUserId: null });
  await importServerWatchHistory();
  assert.deepEqual(rowsOf("msu-friend"), [[450, "TV", 1, false]], "the read side counts this identity as the friend's, so it is imported");
  assert.ok(cursorOf("msu-friend"));
  assert.deepEqual(rowsOf("msu-pinned"), []);
  assert.equal(cursorOf("msu-pinned"), null);
});

test("jellyfin: an identity linked only by its account's jellyfin subject gets its favorites read", async () => {
  configureJellyfin();
  identities = [{ id: "msu-jf", source: "jellyfin", serverInstance: "", sourceUserId: "jf-user", isServerAdmin: false, userId: null, active: true }];
  accounts = [{ id: "u1", plexUserId: null, jellyfinUserId: "jf-user" }];
  jfPlayed.set("jf-user", [jfItem({ type: "Movie", id: "jf-movie-700", played: ago(2), count: 1 })]);
  jfFavorites.set("jf-user", [{ Type: "Movie", Id: "jf-movie-900", UserData: { IsFavorite: true } }]);
  await importServerWatchHistory();
  assert.deepEqual(rowsOf("msu-jf"), [[700, "MOVIE", 1, false], [900, "MOVIE", 0, true]]);
});

// ═══ a named server removed mid-run ══════════════════════════════════════════

function namedPlexSetup(): void {
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  settings.set("plexRemoteServerUrl", PLEX);
  settings.set("plexRemoteAdminToken", "plex-remote-token");
  plexLib = plexLib.map((r) => ({ ...r, serverInstance: "remote" }));
  identities = [
    { id: "msu-remote", source: "plex", serverInstance: "remote", sourceUserId: OWNER_PLEX_TV_ID, isServerAdmin: true, userId: "u-owner", active: true },
  ];
  plexHistory = [plexRec({ type: "movie", ratingKey: "100", viewedAt: secs(ago(5)), accountID: 1 })];
}

test("a named server still registered is imported (the registry check passes)", async () => {
  namedPlexSetup();
  await importServerWatchHistory();
  assert.deepEqual(rowsOf("msu-remote"), [[100, "MOVIE", 1, false]]);
  assert.ok(cursorOf("msu-remote"));
});

test("a named server removed while its history is read writes no rows and no read point", async () => {
  namedPlexSetup();
  // The admin's removal commits while the walk is in flight: it rewrites the
  // registry without the slug (and deletes these rows, which are still empty).
  respond = (url) => {
    if (url.pathname === "/status/sessions/history/all") settings.set("plexInstances", "[]");
    return serve(url);
  };
  const result = await importServerWatchHistory();
  assert.deepEqual(rowsOf("msu-remote"), [], "nothing re-created for a server that is gone");
  assert.equal(cursorOf("msu-remote"), null, "no read point a later server under this slug would inherit");
  assert.equal(result.identities, 0);
  assert.equal(result.failedIdentities, 0, "a removal is not a failure");
});

// ═══ the read point is a compare-and-swap ═══════════════════════════════════

test("a concurrent import that counted the same window first wins: this one writes nothing for that identity, and the others still import", async () => {
  plexSetup();
  await importServerWatchHistory();
  assert.deepEqual(rowsOf("msu-owner"), [[100, "MOVIE", 2, false]]);
  // A new play by the owner. While this run walks the history, ANOTHER run
  // (the lock lost mid-run) commits the owner's identity first: +1 play and
  // the newer read point.
  const newPlay = ago(0.0005);
  plexHistory = [...plexHistory, plexRec({ type: "movie", ratingKey: "100", viewedAt: secs(newPlay), accountID: 1 })];
  const newest = new Date(secs(newPlay) * 1000);
  respond = (url) => {
    if (url.pathname === "/status/sessions/history/all") {
      rows = rows.map((r) => (r.mediaServerUserId === "msu-owner" ? { ...r, plays: 3, lastWatchedAt: newest } : r));
      cursors = cursors.map((c) => (c.mediaServerUserId === "msu-owner" ? { ...c, readTo: newest } : c));
    }
    return serve(url);
  };
  const result = await importServerWatchHistory();
  assert.deepEqual(rowsOf("msu-owner"), [[100, "MOVIE", 3, false]], "the play is counted once, not twice");
  assert.equal(cursorOf("msu-owner")!.getTime(), newest.getTime(), "the read point is not moved back");
  assert.equal(cursorOf("msu-friend")!.getTime(), newest.getTime(), "the friend's read point still moved with the walk");
  assert.equal(result.identities, 1, "only the friend was written by this run");
  assert.equal(result.failedIdentities, 0, "a lost race is not a failure");
  assert.ok(warns.some((w) => w.includes("msu-owner") && w.includes("read point moved")));
});

test("a row first stored under the placeholder is renamed once the library names the title", async () => {
  plexSetup();
  plexLib[0].title = null;
  await importServerWatchHistory();
  assert.equal(rows.find((r) => r.mediaServerUserId === "msu-owner" && r.tmdbId === 100)!.title, "TMDB #100");
  plexLib[0].title = "Movie 100";
  plexHistory = [...plexHistory, plexRec({ type: "movie", ratingKey: "100", viewedAt: secs(ago(0.0005)), accountID: 1 })];
  await importServerWatchHistory();
  const row = rows.find((r) => r.mediaServerUserId === "msu-owner" && r.tmdbId === 100)!;
  assert.equal(row.title, "Movie 100");
  assert.equal(row.plays, 3);
  // A library row that loses its name never renames a stored one to the placeholder.
  plexLib[0].title = null;
  plexHistory = [...plexHistory, plexRec({ type: "movie", ratingKey: "100", viewedAt: secs(ago(0.0002)), accountID: 1 })];
  await importServerWatchHistory();
  const again = rows.find((r) => r.mediaServerUserId === "msu-owner" && r.tmdbId === 100)!;
  assert.equal(again.plays, 4);
  assert.equal(again.title, "Movie 100");
});

// ═══ unresolved plays, row diffs, unreachable servers ═══════════════════════

test("plex: a RECENT play the library doesn't know yet holds the read point, so it — and the plays after it — are counted once it resolves", async () => {
  configurePlex();
  identities = [{ id: "msu-friend", source: "plex", serverInstance: "", sourceUserId: "2", isServerAdmin: false, userId: "u-friend", active: true }];
  const unknownAt = ago(1);
  plexHistory = [
    plexRec({ type: "movie", ratingKey: "100", viewedAt: secs(ago(3)), accountID: 2 }),
    plexRec({ type: "movie", ratingKey: "4041", viewedAt: secs(unknownAt), accountID: 2 }),
    plexRec({ type: "movie", ratingKey: "100", viewedAt: secs(ago(0.5)), accountID: 2 }),
  ];
  await importServerWatchHistory();
  assert.deepEqual(rowsOf("msu-friend"), [[100, "MOVIE", 1, false]], "only the play before the held one");
  assert.ok(cursorOf("msu-friend")!.getTime() < secs(unknownAt) * 1000, "the read point stops before the unknown play");

  // The library sync catches up; the next run counts the held play and the one after it, once.
  plexLib.push({ tmdbId: 4041, mediaType: "MOVIE", serverInstance: "", plexRatingKey: "4041", plexRatingKeys: [], title: "New Film" });
  await importServerWatchHistory();
  assert.deepEqual(rowsOf("msu-friend"), [[100, "MOVIE", 2, false], [4041, "MOVIE", 1, false]]);
  await importServerWatchHistory();
  assert.deepEqual(rowsOf("msu-friend"), [[100, "MOVIE", 2, false], [4041, "MOVIE", 1, false]], "nothing counted twice");
});

test("jellyfin: a FIRST read that is held still takes undated plays and the earlier plays of items past the hold; nothing counts twice", async () => {
  configureJellyfin();
  identities = [{ id: "msu-jf", source: "jellyfin", serverInstance: "", sourceUserId: "jf-user", isServerAdmin: false, userId: "u1", active: true }];
  const unknownAt = ago(1);
  const undated = { Type: "Movie", Id: "jf-movie-900", UserData: { Played: true, PlayCount: 1 } };
  jfPlayed.set("jf-user", [
    jfItem({ type: "Movie", id: "jf-movie-700", played: ago(0.5), count: 3 }), // past the hold, watched three times in all
    jfItem({ type: "Movie", id: "jf-new", played: unknownAt, count: 1 }), // not in the library yet
    jfItem({ type: "Episode", id: "ep-1", series: "jf-series-800", played: ago(3), count: 2 }),
    undated,
  ]);
  await importServerWatchHistory();
  assert.deepEqual(
    rowsOf("msu-jf"),
    [[700, "MOVIE", 2, false], [800, "TV", 2, false], [900, "MOVIE", 1, false]],
    "the undated film is stored now (no later read takes it), and the held film's two earlier plays are not lost",
  );
  assert.ok(cursorOf("msu-jf")!.getTime() < unknownAt.getTime(), "the read point stops before the unknown play");

  // The library sync catches up: the held play and the latest play of the film after it count once each.
  jfLib.push({ tmdbId: 950, mediaType: "MOVIE", serverInstance: "", jellyfinItemId: "jf-new", jellyfinItemIds: [], title: "New Film" });
  await importServerWatchHistory();
  const settled = [[700, "MOVIE", 3, false], [800, "TV", 2, false], [900, "MOVIE", 1, false], [950, "MOVIE", 1, false]];
  assert.deepEqual(rowsOf("msu-jf"), settled, "the lifetime PlayCount of 3, not 1 and not 4");
  await importServerWatchHistory();
  assert.deepEqual(rowsOf("msu-jf"), settled, "nothing counted twice");
});

test("a held fold takes an undated play only on a first read, and never the play past the hold", () => {
  const recs = [
    { kind: "movie" as const, itemKey: "100", showKey: null, viewedAt: null, accountId: "2" },
    { kind: "movie" as const, itemKey: "100", showKey: null, viewedAt: ago(3), accountId: "2" },
    { kind: "movie" as const, itemKey: "100", showKey: null, viewedAt: ago(0.5), accountId: "2" },
  ];
  const first = pure.foldPlexHistory(recs, "2", null, null, titleFor, { readUntil: ago(1) });
  assert.deepEqual([...first.deltas.values()].map((d) => d.plays), [2], "the undated play and the one before the hold");
  const later = pure.foldPlexHistory(recs, "2", null, ago(5), titleFor, { readUntil: ago(1) });
  assert.deepEqual([...later.deltas.values()].map((d) => d.plays), [1], "with a read point an undated play is never placed");

  const jfTitle = (id: string) => (id === "m" ? { tmdbId: 1, mediaType: "MOVIE" as const } : null);
  const items = [{ kind: "movie" as const, itemKey: "m", showKey: null, lastPlayedAt: ago(0.5), playCount: 4 }];
  const held = pure.foldJellyfinPlayed(items, null, jfTitle, { readUntil: ago(1) });
  assert.deepEqual([...held.deltas.values()].map((d) => [d.plays, d.lastWatchedAt]), [[3, null]], "earlier plays now, undated; the latest is left to the next read");
  const once = pure.foldJellyfinPlayed([{ ...items[0], playCount: 1 }], null, jfTitle, { readUntil: ago(1) });
  assert.equal(once.deltas.size, 0, "a single play past the hold is wholly the next read's");
  const inc = pure.foldJellyfinPlayed(items, ago(5), jfTitle, { readUntil: ago(1) });
  assert.equal(inc.deltas.size, 0, "an incremental read held below a play adds nothing for it");
});

test("an unknown play older than the hold never stalls the read point", () => {
  const recs = [
    { kind: "movie" as const, itemKey: "nope", showKey: null, viewedAt: ago(5), accountId: "2" },
    { kind: "movie" as const, itemKey: "100", showKey: null, viewedAt: ago(1), accountId: "2" },
  ];
  const r = pure.foldPlexHistory(recs, "2", null, null, titleFor, { holdUnresolvedSince: new Date(Date.now() - pure.UNRESOLVED_HOLD_MS) });
  assert.equal(r.heldAt, null);
  assert.equal(r.unresolved, 1);
  assert.equal(r.deltas.size, 1);
});

test("one new play updates one stored row instead of rewriting the identity's set", async () => {
  plexSetup();
  await importServerWatchHistory();
  updateManyCalls = 0;
  plexHistory = [...plexHistory, plexRec({ type: "movie", ratingKey: "100", viewedAt: secs(ago(0.0005)), accountID: 1 })];
  await importServerWatchHistory();
  assert.deepEqual(rowsOf("msu-owner"), [[100, "MOVIE", 3, false]]);
  assert.equal(updateManyCalls, 1);
});

test("jellyfin: an unreachable server is ONE server failure, logged once, not one per identity", async () => {
  configureJellyfin();
  identities = [
    { id: "msu-a", source: "jellyfin", serverInstance: "", sourceUserId: "jf-a", isServerAdmin: false, userId: "u-a", active: true },
    { id: "msu-b", source: "jellyfin", serverInstance: "", sourceUserId: "jf-b", isServerAdmin: false, userId: "u-b", active: true },
  ];
  respond = (url) => {
    if (url.origin === JF) throw new TypeError("fetch failed");
    return serve(url);
  };
  const result = await importServerWatchHistory();
  assert.equal(result.failedServers, 1);
  assert.equal(result.failedIdentities, 0);
  assert.equal(errors.filter((e) => e.includes("Jellyfin history read failed")).length, 0);
  assert.equal(warns.filter((w) => w.includes("could not read jellyfin server")).length, 1);
});

test("parseWatchTitleKey reads back only keys watchTitleKey made", () => {
  assert.deepEqual(pure.parseWatchTitleKey(pure.watchTitleKey(12, "TV")), { tmdbId: 12, mediaType: "TV" });
  for (const bad of ["12:tv", "0:MOVIE", "x:MOVIE", "12", "12:MOVIE:extra"]) assert.equal(pure.parseWatchTitleKey(bad), null, bad);
});

// ═══ budgets, and identities never read ═════════════════════════════════════

test("plex: a never-read identity gets its OWN account-filtered walk after the others commit — its walk running out never throws theirs away", async () => {
  plexSetup();
  // The owner was read before; the friend is new.
  cursors = [{ mediaServerUserId: "msu-owner", readTo: new Date(secs(ago(7)) * 1000), importedAt: ago(7) }];
  const run = new AbortController();
  respond = (url) => {
    // A walk with no viewedAt> filter is a whole-history walk: it runs out.
    if (url.pathname === "/status/sessions/history/all" && ![...url.searchParams.keys()].some((k) => k.startsWith("viewedAt"))) run.abort();
    return serve(url);
  };
  const result = await importServerWatchHistory({ signal: run.signal });
  assert.deepEqual(rowsOf("msu-owner"), [[100, "MOVIE", 1, false]], "the known identity's incremental walk committed (only the play after its read point)");
  assert.equal(cursorOf("msu-friend"), null, "the cut walk wrote nothing for the new identity");
  assert.equal(result.aborted, true);
  const full = calls.filter((c) => c.path === "/status/sessions/history/all" && ![...c.params.keys()].some((k) => k.startsWith("viewedAt")));
  assert.equal(full.length, 1);
  assert.equal(full[0].params.get("accountID"), "2", "the new identity's walk asks for its account only");
  assert.ok(warns.some((w) => w.includes("ran out of time")), "a cut-short import says so");

  // Next run, with time to spare: the new identity's history arrives, nothing counts twice.
  respond = serve;
  warns.length = 0;
  const second = await importServerWatchHistory();
  assert.equal(second.aborted, false);
  assert.deepEqual(rowsOf("msu-friend"), [[450, "TV", 1, false]]);
  assert.deepEqual(rowsOf("msu-owner"), [[100, "MOVIE", 1, false]]);
  // The owner's own first walk, when it is the new one, asks for the local "1".
  cursors = [];
  rows = [];
  calls = [];
  identities = identities.filter((i) => i.id === "msu-owner");
  await importServerWatchHistory();
  assert.equal(calls.find((c) => c.path === "/status/sessions/history/all")!.params.get("accountID"), "1");
  assert.deepEqual(rowsOf("msu-owner"), [[100, "MOVIE", 2, false]]);
});

test("jellyfin is read before Plex, so a Plex walk that runs out of time never starves it", async () => {
  plexSetup();
  configureJellyfin();
  identities.push({ id: "msu-jf", source: "jellyfin", serverInstance: "", sourceUserId: "jf-user", isServerAdmin: false, userId: "u1", active: true });
  jfPlayed.set("jf-user", [jfItem({ type: "Movie", id: "jf-movie-700", played: ago(2), count: 1 })]);
  const run = new AbortController();
  respond = (url) => {
    if (url.pathname === "/status/sessions/history/all") run.abort();
    return serve(url);
  };
  const result = await importServerWatchHistory({ signal: run.signal });
  assert.deepEqual(rowsOf("msu-jf"), [[700, "MOVIE", 1, false]]);
  assert.equal(result.aborted, true);
});

test("jellyfin's own share of the budget running out leaves Plex its time", async () => {
  plexSetup();
  configureJellyfin();
  identities.push({ id: "msu-jf", source: "jellyfin", serverInstance: "", sourceUserId: "jf-user", isServerAdmin: false, userId: "u1", active: true });
  respond = async (url) => {
    if (url.origin === JF) await new Promise((r) => setTimeout(r, 30));
    return serve(url);
  };
  const result = await importServerWatchHistory({ jellyfinBudgetMs: 5 });
  assert.equal(cursorOf("msu-jf"), null, "jellyfin ran out");
  assert.deepEqual(rowsOf("msu-owner"), [[100, "MOVIE", 2, false]], "plex was still imported");
  assert.equal(result.aborted, true);
});

test("jellyfin: a FIRST read held below an unknown item it watched several times stays a first read until the item resolves — its earlier plays are never lost", async () => {
  configureJellyfin();
  identities = [{ id: "msu-jf", source: "jellyfin", serverInstance: "", sourceUserId: "jf-user", isServerAdmin: false, userId: "u1", active: true }];
  jfPlayed.set("jf-user", [
    jfItem({ type: "Movie", id: "jf-movie-700", played: ago(3), count: 2 }),
    jfItem({ type: "Movie", id: "jf-new", played: ago(1), count: 3 }), // not in the library yet, watched three times
  ]);
  await importServerWatchHistory();
  assert.deepEqual(rowsOf("msu-jf"), [], "nothing counted yet");
  assert.equal(cursorOf("msu-jf"), null, "still a first read");

  jfLib.push({ tmdbId: 950, mediaType: "MOVIE", serverInstance: "", jellyfinItemId: "jf-new", jellyfinItemIds: [], title: "New Film" });
  await importServerWatchHistory();
  const settled = [[700, "MOVIE", 2, false], [950, "MOVIE", 3, false]];
  assert.deepEqual(rowsOf("msu-jf"), settled, "the lifetime PlayCount of 3, not 1");
  await importServerWatchHistory();
  assert.deepEqual(rowsOf("msu-jf"), settled, "nothing counted twice");
});

test("foldJellyfinPlayed reports a first read's earlier plays it could not place", () => {
  const items = [{ kind: "movie" as const, itemKey: "unknown", showKey: null, lastPlayedAt: ago(0.5), playCount: 4 }];
  const none = () => null;
  assert.equal(pure.foldJellyfinPlayed(items, null, none, { readUntil: ago(1) }).earlierUnresolved, 3);
  assert.equal(pure.foldJellyfinPlayed(items, ago(5), none, { readUntil: ago(1) }).earlierUnresolved, 0, "an incremental read has none");
});

// ═══ a first read's deferral is bounded; a filtered walk anchors at its start ═

test("defersFirstRead: only with earlier plays left behind, and only within the bound from the FIRST deferral", () => {
  const now = new Date();
  assert.equal(pure.defersFirstRead(0, null, now), false);
  assert.equal(pure.defersFirstRead(2, null, now), true, "never deferred yet");
  assert.equal(pure.defersFirstRead(2, new Date(now.getTime() - pure.FIRST_READ_DEFER_MAX_MS + 1000), now), true);
  assert.equal(pure.defersFirstRead(2, new Date(now.getTime() - pure.FIRST_READ_DEFER_MAX_MS), now), false, "past the bound it commits");
});

test("jellyfin: rewatching an item the library never names defers the FIRST read only for a bounded time — then it commits, once", async () => {
  configureJellyfin();
  settings.set("feature.behavior.forYouCoWatch", "true");
  invalidateFeatureFlagCache();
  // Unlinked (co-watch ON): no favorites read, so only the deferral itself
  // writes the cursor row. The linked one commits its favorites every run, and
  // must keep its first-deferral stamp all the same.
  identities = [
    { id: "msu-jf", source: "jellyfin", serverInstance: "", sourceUserId: "jf-user", isServerAdmin: false, userId: null, active: true },
    { id: "msu-jf-linked", source: "jellyfin", serverInstance: "", sourceUserId: "jf-linked", isServerAdmin: false, userId: "u1", active: true },
  ];
  const played = () => [
    jfItem({ type: "Movie", id: "jf-movie-700", played: ago(3), count: 2 }),
    // In a library Summonarr doesn't sync: it never resolves, and it keeps
    // being rewatched, so a hold on it is re-armed every run.
    jfItem({ type: "Movie", id: "jf-unsynced", played: ago(0.5), count: 5 }),
  ];
  jfPlayed.set("jf-user", played());
  jfPlayed.set("jf-linked", played());
  await importServerWatchHistory();
  assert.deepEqual(rowsOf("msu-jf"), [], "deferred: still a first read");
  assert.deepEqual(rowsOf("msu-jf-linked"), []);
  const linkedDeferred = cursors.find((c) => c.mediaServerUserId === "msu-jf-linked")!.importedAt!.getTime();
  const mark = cursors.find((c) => c.mediaServerUserId === "msu-jf");
  assert.ok(mark && mark.readTo === null && mark.importedAt, "the first deferral is stamped");
  const firstDeferred = mark.importedAt!.getTime();

  // A later run inside the bound defers again WITHOUT moving the stamp.
  await importServerWatchHistory();
  assert.deepEqual(rowsOf("msu-jf"), []);
  assert.equal(cursors.find((c) => c.mediaServerUserId === "msu-jf")!.importedAt!.getTime(), firstDeferred, "the bound counts from the first deferral");
  assert.equal(cursors.find((c) => c.mediaServerUserId === "msu-jf-linked")!.importedAt!.getTime(), linkedDeferred, "a favorites commit keeps the stamp too");
  assert.equal(cursorOf("msu-jf-linked"), null);

  // The bound has passed; the item was rewatched again meanwhile.
  cursors = cursors.map((c) => ({ ...c, importedAt: new Date(Date.now() - pure.FIRST_READ_DEFER_MAX_MS - 1000) }));
  jfPlayed.set("jf-user", played());
  jfPlayed.set("jf-linked", played());
  await importServerWatchHistory();
  assert.deepEqual(rowsOf("msu-jf"), [[700, "MOVIE", 2, false]], "the first import commits");
  assert.deepEqual(rowsOf("msu-jf-linked"), [[700, "MOVIE", 2, false]]);
  assert.ok(cursorOf("msu-jf"), "with a read point");
  await importServerWatchHistory();
  assert.deepEqual(rowsOf("msu-jf"), [[700, "MOVIE", 2, false]], "nothing counted twice");
});

test("plex: a never-read identity whose own last play is old anchors at its walk's start, so the next shared walk stays short", async () => {
  plexSetup();
  // The owner was read before; the friend is new and last watched long ago.
  cursors = [{ mediaServerUserId: "msu-owner", readTo: new Date(secs(ago(7)) * 1000), importedAt: ago(7) }];
  plexHistory = [
    plexRec({ type: "movie", ratingKey: "100", viewedAt: secs(ago(5)), accountID: 1 }),
    plexRec({ type: "episode", ratingKey: "501", grandparentRatingKey: "500", parentIndex: 1, index: 1, viewedAt: secs(ago(400)), accountID: 2 }),
  ];
  const started = Date.now();
  await importServerWatchHistory();
  assert.deepEqual(rowsOf("msu-friend"), [[450, "TV", 1, false]]);
  assert.ok(cursorOf("msu-friend")!.getTime() >= started - 10 * 60 * 1000, "anchored near the walk's start, not at the account's own year-old play");

  // Next run: both identities are known, and the shared walk goes back only
  // to the oldest read point — the owner's recent one, not 400 days.
  calls = [];
  await importServerWatchHistory();
  const walk = calls.find((c) => c.path === "/status/sessions/history/all")!;
  const bound = Number(walk.params.get("viewedAt>"));
  assert.ok(bound * 1000 >= ago(8).getTime(), `the shared walk stops near the newest read points (viewedAt>${bound})`);
  assert.deepEqual(rowsOf("msu-friend"), [[450, "TV", 1, false]], "nothing counted twice");
  assert.deepEqual(rowsOf("msu-owner"), [[100, "MOVIE", 1, false]]);
});

test("plex: a never-read identity's anchor never sits below a play its walk counted, even with the Plex clock ahead", async () => {
  configurePlex();
  identities = [{ id: "msu-friend", source: "plex", serverInstance: "", sourceUserId: "2", isServerAdmin: false, userId: "u-friend", active: true }];
  const future = new Date(Date.now() + 60 * 60 * 1000);
  plexHistory = [plexRec({ type: "movie", ratingKey: "100", viewedAt: secs(future), accountID: 2 })];
  await importServerWatchHistory();
  assert.equal(cursorOf("msu-friend")!.getTime(), secs(future) * 1000);
  await importServerWatchHistory();
  assert.deepEqual(rowsOf("msu-friend"), [[100, "MOVIE", 1, false]], "the play is counted once");
});
