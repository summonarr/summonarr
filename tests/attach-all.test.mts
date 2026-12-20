// Unit tests for attachAllAvailability (src/lib/attach-all.ts) — the single
// chokepoint every discovery list route/page funnels through. It fans out to
// five enrichment passes (Plex, Jellyfin, ARR pending, requested status,
// unified ratings) plus the admin blacklist and the per-user hidden set, then
// merges by the composite `${id}:${mediaType}` key. The contracts pinned here:
//
//   - empty input short-circuits before ANY query (blacklist included);
//   - every item leaves with explicit defaults: plexAvailable /
//     jellyfinAvailable / arrPending / requested / requestedByMe are real
//     false booleans for absent ids, while arr4kPending/arr4kAvailable are
//     key-present-but-undefined unless show4k was passed (tmdb-types:
//     undefined = "the UI shows nothing");
//   - the merge is composite-keyed: a movie hit never marks the tv item that
//     shares its TMDB id, and each source lights only its own flag;
//   - blacklisted titles stay VISIBLE (marked `blacklisted: true`, absent key
//     otherwise — the request POST is the authoritative block), whereas the
//     caller's hidden titles are REMOVED before enrichment (no library, request,
//     ratings or translation lookup is spent on them); anonymous callers
//     and includeHidden callers are never filtered, and neither even issues
//     the hidden query;
//   - without a userId the per-user request query is skipped entirely;
//   - the ratings-pass output is the MERGE BASE (`...(ratingsMap.get(k) ??
//     item)`), so warm-cache rating fields survive into the final objects
//     with the flags overlaid; skipRatings bypasses the ratings pass without
//     touching the ratings cache;
//   - PINS CURRENT BEHAVIOR: `arrInstances` (built by attachArrPending) is
//     dropped by the merge — only arrPending/arr4k* survive;
//   - per-user media-server visibility is resolved HERE (from the userId this
//     chokepoint already carries) and pushed INTO the two library queries as a
//     `serverInstance` allowlist: a server marked `restricted` contributes
//     availability only to users granted `view` on it, and a deployment with no
//     restricted server pays no extra identity read at all.
//
// No DB or network: every delegate the composition touches (plex/jellyfin
// library items, the four ARR cache tables, mediaRequest, blacklistItem,
// hiddenItem, tmdbCache for the ratings warm cache) is shadowed in-memory via
// tests/_helpers.mts. The ratings tests seed FRESH warm-cache rows for every
// item so attachRatingsUnified never reaches its miss/stale paths — those
// schedule work via next/server's after(), which has no request scope here.
// The blacklist module keeps a 30s module-global cache, so beforeEach calls
// its exported invalidateBlacklistCache(). TOKEN_ENCRYPTION_KEY is set before
// prisma.ts enters the module graph, so source imports are dynamic (static
// imports would hoist above the env assignment).
import { test, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32); // prisma.ts pulls in token-crypto

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel } = await import("./_helpers.mts");
const { invalidateBlacklistCache } = await import("../src/lib/blacklist.ts");
const { attachAllAvailability } = await import("../src/lib/attach-all.ts");
type TmdbMedia = import("../src/lib/tmdb-types.ts").TmdbMedia;

function media(id: number, mediaType: string): TmdbMedia {
  return { id, mediaType } as unknown as TmdbMedia;
}

// Full interface shape for the exact-output pin (deepEqual needs every key).
function fullMedia(id: number, mediaType: "movie" | "tv"): TmdbMedia {
  return {
    id,
    mediaType,
    title: `T${id}`,
    overview: "",
    posterPath: null,
    backdropPath: null,
    releaseDate: null,
    releaseYear: null,
    voteAverage: 0,
  };
}

// ── in-memory delegates ─────────────────────────────────────────────────────

type LibArgs = {
  where: { mediaType: "MOVIE" | "TV"; tmdbId: { in: number[] }; serverInstance: { in: string[] } };
};
// `movie`/`tv` are rows on the default ("") server; `movieRemote`/`tvRemote` sit
// on a second server whose slug is "remote" (restricted in the grants tests), so
// the stub can honour the serverInstance allowlist the way Postgres would.
function makeLibrary() {
  const state = {
    movie: [] as number[],
    tv: [] as number[],
    movieRemote: [] as number[],
    tvRemote: [] as number[],
    calls: 0,
    args: [] as LibArgs[],
  };
  const stub = {
    findMany: async (args: LibArgs): Promise<Array<{ tmdbId: number }>> => {
      state.calls += 1;
      state.args.push(args);
      const isMovie = args.where.mediaType === "MOVIE";
      const rows = [
        ...(isMovie ? state.movie : state.tv).map((tmdbId) => ({ tmdbId, serverInstance: "" })),
        ...(isMovie ? state.movieRemote : state.tvRemote).map((tmdbId) => ({ tmdbId, serverInstance: "remote" })),
      ];
      return rows
        .filter(
          (r) => args.where.tmdbId.in.includes(r.tmdbId) && args.where.serverInstance.in.includes(r.serverInstance),
        )
        .map((r) => ({ tmdbId: r.tmdbId }));
    },
  };
  return { state, stub };
}
const plexLib = makeLibrary();
const jellyfinLib = makeLibrary();

type ArrRow = { tmdbId: number; arrInstance: string };
function makeArrTable() {
  const state = { rows: [] as ArrRow[], calls: 0 };
  const stub = {
    findMany: async (args: { where: { tmdbId: { in: number[] } } }): Promise<ArrRow[]> => {
      state.calls += 1;
      return state.rows.filter((r) => args.where.tmdbId.in.includes(r.tmdbId));
    },
  };
  return { state, stub };
}
const radarrWanted = makeArrTable();
const sonarrWanted = makeArrTable();
const radarrAvail = makeArrTable();
const sonarrAvail = makeArrTable();

type RequestRow = { tmdbId: number; mediaType: "MOVIE" | "TV" };
type RequestArgs = { where: { requestedBy?: string; arrInstance?: string; status?: unknown } };
const requests = {
  globalRows: [] as RequestRow[],
  mineRows: [] as RequestRow[],
  calls: [] as RequestArgs[],
};

type EnumRow = { tmdbId: number; mediaType: "MOVIE" | "TV" };
const blacklist = { rows: [] as EnumRow[], calls: 0 };
const hidden = { rows: [] as EnumRow[], calls: [] as Array<{ where: { userId: string } }> };

type CacheRow = { key: string; data: string; cachedAt: Date; expiresAt: Date };
const ratingsCache = { rows: [] as CacheRow[], calls: [] as string[][] };

// Per-user media-server visibility: the two registry Settings + the grants
// column. `userReads` pins the cost contract — a deployment with no restricted
// server must not pay an identity round-trip on every discovery grid.
const registry = new Map<string, string>();
const grantsByUser = new Map<string, unknown>();
let userReads = 0;

shadowPrismaModel(prisma, "plexLibraryItem", plexLib.stub);
shadowPrismaModel(prisma, "jellyfinLibraryItem", jellyfinLib.stub);
shadowPrismaModel(prisma, "radarrWantedItem", radarrWanted.stub);
shadowPrismaModel(prisma, "sonarrWantedItem", sonarrWanted.stub);
shadowPrismaModel(prisma, "radarrAvailableItem", radarrAvail.stub);
shadowPrismaModel(prisma, "sonarrAvailableItem", sonarrAvail.stub);
shadowPrismaModel(prisma, "mediaRequest", {
  findMany: async (args: RequestArgs): Promise<RequestRow[]> => {
    requests.calls.push(args);
    return args.where.requestedBy ? requests.mineRows : requests.globalRows;
  },
});
shadowPrismaModel(prisma, "blacklistItem", {
  findMany: async (): Promise<EnumRow[]> => {
    blacklist.calls += 1;
    return blacklist.rows;
  },
});
shadowPrismaModel(prisma, "hiddenItem", {
  findMany: async (args: { where: { userId: string } }): Promise<EnumRow[]> => {
    hidden.calls.push(args);
    return hidden.rows;
  },
});
shadowPrismaModel(prisma, "tmdbCache", {
  findMany: async (args: { where: { key: { in: string[] } } }): Promise<CacheRow[]> => {
    ratingsCache.calls.push([...args.where.key.in]);
    return ratingsCache.rows.filter((r) => args.where.key.in.includes(r.key));
  },
});
// OMDb has a key only where a test says so (omdb.ts memoizes the read for 30s,
// so that test steps the clock past the memo).
let omdbKeyStored = false;
shadowPrismaModel(prisma, "setting", {
  findUnique: async (args: { where: { key: string } }) => {
    if (args.where.key === "omdbApiKey" && omdbKeyStored) return { key: "omdbApiKey", value: "test-omdb-key" };
    const v = registry.get(args.where.key);
    return v !== undefined ? { key: args.where.key, value: v } : null;
  },
});
shadowPrismaModel(prisma, "user", {
  findUnique: async (args: { where: { id: string } }) => {
    userReads += 1;
    return { role: "USER", permissions: 0n, mediaServerGrants: grantsByUser.get(args.where.id) ?? null };
  },
});

const FRESH = () => new Date(Date.now() + 60 * 60 * 1000);
// A full MdblistRatings-shaped blob, as fetchMdblistBatch would have cached it.
const MDBLIST_603 = {
  imdbId: "tt0133093",
  imdbRating: "8.7",
  imdbVotes: "2100000",
  rottenTomatoes: "83",
  rtAudienceScore: "85",
  metacritic: "73",
  traktRating: "87",
  letterboxdRating: "4.3",
  mdblistScore: "84",
  malRating: null,
  rogerEbertRating: null,
  releasedDigital: null,
  trailerUrl: "https://youtu.be/m8e-FF8MsqU",
};

beforeEach(() => {
  for (const lib of [plexLib, jellyfinLib]) {
    lib.state.movie = [];
    lib.state.tv = [];
    lib.state.movieRemote = [];
    lib.state.tvRemote = [];
    lib.state.calls = 0;
    lib.state.args.length = 0;
  }
  registry.clear();
  grantsByUser.clear();
  userReads = 0;
  for (const t of [radarrWanted, sonarrWanted, radarrAvail, sonarrAvail]) {
    t.state.rows = [];
    t.state.calls = 0;
  }
  requests.globalRows = [];
  requests.mineRows = [];
  requests.calls.length = 0;
  blacklist.rows = [];
  blacklist.calls = 0;
  hidden.rows = [];
  hidden.calls.length = 0;
  ratingsCache.rows = [];
  ratingsCache.calls.length = 0;
  invalidateBlacklistCache(); // the 30s module-global cache must not leak across tests
});

const SKIP = { skipRatings: true } as const;

test("empty input returns the same array before ANY query — blacklist and hidden included", async () => {
  const items: TmdbMedia[] = [];
  const out = await attachAllAvailability(items, "u_1");
  assert.equal(out, items);
  assert.equal(blacklist.calls, 0);
  assert.equal(hidden.calls.length, 0);
  assert.equal(plexLib.state.calls + jellyfinLib.state.calls, 0);
  assert.equal(requests.calls.length, 0);
  assert.equal(ratingsCache.calls.length, 0);
});

test("no rows anywhere → the exact enriched shape: false flags, undefined 4k keys, no blacklisted key", async () => {
  const out = await attachAllAvailability([fullMedia(603, "movie")], undefined, SKIP);
  // arr4kPending/arr4kAvailable are PRESENT-but-undefined (show4k off), and
  // `blacklisted` is wholly absent — both distinctions are load-bearing for the UI.
  assert.deepEqual(out, [
    {
      ...fullMedia(603, "movie"),
      plexAvailable: false,
      jellyfinAvailable: false,
      arrPending: false,
      arr4kPending: undefined,
      arr4kAvailable: undefined,
      requested: false,
      requestedByMe: false,
    },
  ]);
  assert.equal("blacklisted" in out[0], false);
});

test("each source lights only its own flag — Plex and Jellyfin never bleed into each other", async () => {
  plexLib.state.movie = [603];
  jellyfinLib.state.tv = [1399];
  const out = await attachAllAvailability(
    [media(603, "movie"), media(1399, "tv"), media(999, "movie")],
    undefined,
    SKIP,
  );
  assert.deepEqual(
    out.map((i) => [i.id, i.plexAvailable, i.jellyfinAvailable]),
    [
      [603, true, false],
      [1399, false, true],
      [999, false, false],
    ],
  );
});

test("the merge is composite-keyed: a movie hit never marks the tv item sharing the id", async () => {
  plexLib.state.movie = [80];
  const out = await attachAllAvailability([media(80, "movie"), media(80, "tv")], undefined, SKIP);
  assert.deepEqual(
    out.map((i) => [i.mediaType, i.plexAvailable]),
    [
      ["movie", true],
      ["tv", false],
    ],
  );
});

test("arrPending stays default-instance scoped through the composition; show4k gates the 4k fields", async () => {
  radarrWanted.state.rows = [
    { tmdbId: 603, arrInstance: "" },
    { tmdbId: 603, arrInstance: "4k" },
    { tmdbId: 604, arrInstance: "4k" }, // 4k-only: must NOT read as default-pending
  ];
  radarrAvail.state.rows = [{ tmdbId: 604, arrInstance: "4k" }];

  const off = await attachAllAvailability([media(603, "movie"), media(604, "movie")], undefined, SKIP);
  assert.deepEqual(off.map((i) => [i.arrPending, i.arr4kPending, i.arr4kAvailable]), [
    [true, undefined, undefined],
    [false, undefined, undefined], // 4k rows exist but show4k is off → UI shows nothing
  ]);

  const on = await attachAllAvailability([media(603, "movie"), media(604, "movie")], undefined, {
    ...SKIP,
    show4k: true,
  });
  assert.deepEqual(on.map((i) => [i.arrPending, i.arr4kPending, i.arr4kAvailable]), [
    [true, true, false],
    [false, true, true],
  ]);
});

test("a per-type show4k shows 4K state only on the items of a type the viewer may request in 4K", async () => {
  radarrWanted.state.rows = [{ tmdbId: 603, arrInstance: "4k" }];
  sonarrWanted.state.rows = [{ tmdbId: 1399, arrInstance: "4k" }];
  const items = [media(603, "movie"), media(1399, "tv")];

  const tvOnly = await attachAllAvailability(items, undefined, { ...SKIP, show4k: { movie: false, tv: true } });
  assert.deepEqual(tvOnly.map((i) => [i.mediaType, i.arr4kPending, i.arr4kAvailable]), [
    ["movie", undefined, undefined], // the 4K-TV-only viewer sees nothing on the movie
    ["tv", true, false],
  ]);

  const movieOnly = await attachAllAvailability(items, undefined, { ...SKIP, show4k: { movie: true, tv: false } });
  assert.deepEqual(movieOnly.map((i) => [i.mediaType, i.arr4kPending, i.arr4kAvailable]), [
    ["movie", true, false],
    ["tv", undefined, undefined],
  ]);

  const neither = await attachAllAvailability(items, undefined, { ...SKIP, show4k: { movie: false, tv: false } });
  assert.deepEqual(neither.map((i) => [i.arr4kPending, i.arr4kAvailable]), [[undefined, undefined], [undefined, undefined]]);

  // A boolean still applies to every item.
  const both = await attachAllAvailability(items, undefined, { ...SKIP, show4k: true });
  assert.deepEqual(both.map((i) => [i.arr4kPending, i.arr4kAvailable]), [[true, false], [true, false]]);
});

test("requested/requestedByMe flow through per item from the global and per-user queries", async () => {
  requests.globalRows = [{ tmdbId: 603, mediaType: "MOVIE" }];
  requests.mineRows = [{ tmdbId: 1399, mediaType: "TV" }];
  const out = await attachAllAvailability(
    [media(603, "movie"), media(1399, "tv"), media(999, "movie")],
    "u_1",
    SKIP,
  );
  assert.deepEqual(
    out.map((i) => [i.id, i.requested, i.requestedByMe]),
    [
      [603, true, false],
      [1399, false, true],
      [999, false, false],
    ],
  );
});

test("without a userId: the per-user request query and the hidden query never run, nothing is filtered", async () => {
  hidden.rows = [{ tmdbId: 603, mediaType: "MOVIE" }]; // would hide 603 if a user were attached
  const out = await attachAllAvailability([media(603, "movie")], undefined, SKIP);
  assert.equal(out.length, 1); // anonymous callers are never hidden-filtered
  assert.equal(hidden.calls.length, 0);
  assert.equal(requests.calls.length, 1); // global only
  assert.equal(requests.calls[0].where.requestedBy, undefined);
  assert.equal(out[0].requestedByMe, false);
});

test("blacklisted titles stay visible with blacklisted:true; non-matches get NO blacklisted key", async () => {
  blacklist.rows = [{ tmdbId: 603, mediaType: "MOVIE" }];
  const out = await attachAllAvailability(
    [media(603, "movie"), media(604, "movie"), media(603, "tv")],
    "u_1",
    SKIP,
  );
  assert.equal(out.length, 3); // marked, never removed — the request POST is the real block
  assert.equal(out[0].blacklisted, true); // enum-vs-tmdb casing bridged by blacklistKey
  assert.equal("blacklisted" in out[1], false); // absent ⇒ requestable, not false
  assert.equal("blacklisted" in out[2], false); // MOVIE row must not mark the tv sibling
});

test("the caller's hidden titles are removed BEFORE enrichment; survivors keep flags and order", async () => {
  hidden.rows = [{ tmdbId: 604, mediaType: "MOVIE" }]; // stored enum-cased, matched lowercased
  plexLib.state.movie = [603, 605];
  const out = await attachAllAvailability(
    [media(603, "movie"), media(604, "movie"), media(605, "movie")],
    "u_1",
    SKIP,
  );
  assert.deepEqual(
    out.map((i) => [i.id, i.plexAvailable]),
    [
      [603, true],
      [605, true], // 604 gone, order preserved, enrichment intact
    ],
  );
  assert.equal(hidden.calls.length, 1);
  assert.equal(hidden.calls[0].where.userId, "u_1");
  // No lookup carries the hidden title: its results would be thrown away.
  assert.ok(plexLib.state.args.length > 0 && requests.calls.length > 0, "the lookups ran");
  for (const args of [...plexLib.state.args, ...jellyfinLib.state.args]) {
    assert.ok(!args.where.tmdbId.in.includes(604), "a hidden title reached a library lookup");
  }
  for (const call of requests.calls) {
    assert.ok(!JSON.stringify(call.where).includes("604"), "a hidden title reached the request lookup");
  }
});

test("when every title is hidden, nothing is enriched at all", async () => {
  hidden.rows = [{ tmdbId: 603, mediaType: "MOVIE" }];
  const out = await attachAllAvailability([media(603, "movie")], "u_1");
  assert.deepEqual(out, []);
  assert.equal(plexLib.state.calls + jellyfinLib.state.calls, 0);
  assert.equal(requests.calls.length, 0);
  assert.equal(ratingsCache.calls.length, 0, "no ratings read (or MDBList/OMDb miss) for a hidden title");
});

test("a caller's own fields survive enrichment (the result is typed as the input)", async () => {
  // /popular carries rank and play counts through here; they used to survive
  // only because the ratings pass happened to spread its input.
  ratingsCache.rows = [
    { key: "mdblist:tmdb:movie:603", data: JSON.stringify(MDBLIST_603), cachedAt: new Date(), expiresAt: FRESH() },
  ];
  const ranked = [{ ...fullMedia(603, "movie"), rank: 7, plays: 12 }];
  for (const options of [SKIP, {}]) {
    const out = await attachAllAvailability(ranked, "u_1", options);
    assert.equal(out[0].rank, 7);
    assert.equal(out[0].plays, 12);
  }
  const rated = await attachAllAvailability(ranked, "u_1");
  assert.equal(rated[0].imdbRating, "8.7", "the ratings fields still win over the input's");
});

test("includeHidden keeps the title AND skips the hidden query entirely", async () => {
  hidden.rows = [{ tmdbId: 603, mediaType: "MOVIE" }];
  const out = await attachAllAvailability([media(603, "movie")], "u_1", {
    ...SKIP,
    includeHidden: true,
  });
  assert.equal(out.length, 1);
  assert.equal(hidden.calls.length, 0); // opt-out means no query, not query-and-ignore
});

test("warm ratings are the merge base: rating fields survive with flags overlaid; sentinels stay bare", async () => {
  // Every item must be warm (value row or _notFound sentinel) — a miss would
  // send attachRatingsUnified into after(), which has no request scope here.
  ratingsCache.rows = [
    { key: "mdblist:tmdb:movie:603", data: JSON.stringify(MDBLIST_603), cachedAt: new Date(), expiresAt: FRESH() },
    { key: "mdblist:tmdb:movie:604", data: JSON.stringify({ _notFound: true }), cachedAt: new Date(), expiresAt: FRESH() },
  ];
  plexLib.state.movie = [604];
  const out = await attachAllAvailability([media(603, "movie"), media(604, "movie")], "u_1");

  // 603: mdblist warm row merged in, flags overlaid on top of it.
  assert.equal(out[0].imdbRating, "8.7");
  assert.equal(out[0].imdbId, "tt0133093");
  assert.equal(out[0].letterboxdRating, "4.3");
  assert.equal(out[0].plexAvailable, false);
  assert.equal(out[0].requested, false);
  // 604: fresh _notFound sentinel → no rating fields, but every flag still lands.
  assert.equal("imdbRating" in out[1], false);
  assert.equal(out[1].plexAvailable, true);

  // The warm read asks for exactly the two provider keyspaces, one query each.
  assert.deepEqual(ratingsCache.calls, [
    ["mdblist:tmdb:movie:603", "mdblist:tmdb:movie:604"],
    ["omdb:tmdb:movie:603", "omdb:tmdb:movie:604"],
  ]);
});

test("a signed-in viewer's cold titles draw on their cold-lookup budget: once it is spent, nothing is fetched or deferred for them", async (t) => {
  const { admitColdLookup, COLD_LOOKUP_BUDGET } = await import("../src/lib/ratings-cold-budget.ts");
  // OMDb is configured, so a cold title would go upstream and is charged. With
  // no provider configured nothing is sent and nothing is charged
  // (tests/ratings-cold-noop.test.mts). The clock steps past omdb.ts's 30s
  // key memo so the stored key is read.
  omdbKeyStored = true;
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 60_000 });
  t.after(() => {
    mock.timers.reset();
    omdbKeyStored = false;
  });
  // Nothing is cached for this title, so the ratings pass would defer a fetch
  // through after() — which throws here, outside a request scope. That is what
  // an unspent budget does:
  await assert.rejects(attachAllAvailability([media(9001, "movie")], "u_cold_fresh"));
  // With the viewer's budget spent the title is served bare and nothing is
  // deferred, so the call returns.
  for (let i = 0; i < COLD_LOOKUP_BUDGET; i++) admitColdLookup("u_cold_spent");
  const out = await attachAllAvailability([media(9001, "movie")], "u_cold_spent");
  assert.equal(out.length, 1);
  assert.equal("imdbRating" in out[0], false);
});

test("skipRatings bypasses the ratings pass — the ratings cache is never queried", async () => {
  ratingsCache.rows = [
    { key: "mdblist:tmdb:movie:603", data: JSON.stringify(MDBLIST_603), cachedAt: new Date(), expiresAt: FRESH() },
  ];
  const out = await attachAllAvailability([media(603, "movie")], "u_1", SKIP);
  assert.equal(ratingsCache.calls.length, 0);
  assert.equal("imdbRating" in out[0], false); // base is the raw item, not a ratings merge
});

// ── per-user media-server visibility ────────────────────────────────────────

test("no restricted server: both library queries scope to the default slug and the grants column is NEVER read", async () => {
  // The cost contract for every deployment that hasn't opted in. `[""]` is
  // satisfied by every row in a single-server install, so results are unchanged,
  // and the per-user read that would otherwise ride on every discovery grid is skipped.
  plexLib.state.movie = [603];
  jellyfinLib.state.movie = [603];
  const out = await attachAllAvailability([media(603, "movie")], "u_1", SKIP);
  assert.deepEqual([out[0].plexAvailable, out[0].jellyfinAvailable], [true, true]);
  assert.deepEqual(plexLib.state.args[0].where.serverInstance, { in: [""] });
  assert.deepEqual(jellyfinLib.state.args[0].where.serverInstance, { in: [""] });
  assert.equal(userReads, 0, "nothing is restricted — the user row must not be read");
});

test("a restricted server contributes availability ONLY to a granted user", async () => {
  // Same tmdbId, same library state, two users, opposite answers — the headline
  // behavioural pin. 603 lives ONLY on the restricted "remote" server.
  registry.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Friend's", restricted: true }]));
  plexLib.state.movieRemote = [603];
  grantsByUser.set("u_granted", { plex: { remote: { view: true } } });

  const granted = await attachAllAvailability([media(603, "movie")], "u_granted", SKIP);
  const ungranted = await attachAllAvailability([media(603, "movie")], "u_plain", SKIP);
  assert.equal(granted[0].plexAvailable, true);
  assert.equal(
    ungranted[0].plexAvailable,
    false,
    "an ungranted viewer must not be told a restricted server's copy is available",
  );
  // The clause is what carries it — the granted viewer's query widens, the other doesn't.
  assert.deepEqual(plexLib.state.args[0].where.serverInstance, { in: ["", "remote"] });
  assert.deepEqual(plexLib.state.args[1].where.serverInstance, { in: [""] });
  assert.equal(userReads, 2, "a restricted server exists — the grants read is load-bearing here");
});

test("an anonymous caller sees unrestricted servers only, with no user read", async () => {
  registry.set("jellyfinInstances", JSON.stringify([{ slug: "remote", name: "Attic", restricted: true }]));
  jellyfinLib.state.movie = [604]; // default server — visible to everyone
  jellyfinLib.state.movieRemote = [603]; // restricted — nobody without a grant
  const out = await attachAllAvailability([media(603, "movie"), media(604, "movie")], undefined, SKIP);
  assert.deepEqual(
    out.map((i) => [i.id, i.jellyfinAvailable]),
    [
      [603, false],
      [604, true],
    ],
  );
  assert.equal(userReads, 0, "no userId — there is no identity to read");
});

test("PINS CURRENT BEHAVIOR: arrInstances from the arr pass is dropped by the merge", async () => {
  // attachArrPending builds the per-slug map, but attachAllAvailability's merge
  // only carries arrPending/arr4k* forward — named-instance UIs must call
  // attachArrPending directly. If attach-all is ever taught to propagate the
  // map, flip this pin deliberately (and audit the response shapes of every
  // list route that funnels through here — they would all start emitting it).
  radarrWanted.state.rows = [
    { tmdbId: 603, arrInstance: "" },
    { tmdbId: 603, arrInstance: "anime" },
  ];
  const out = await attachAllAvailability([media(603, "movie")], undefined, SKIP);
  assert.equal(out[0].arrPending, true); // the default-slug signal DOES survive
  assert.equal("arrInstances" in out[0], false); // the per-slug map does not
});
