// Unit tests for the Jellyfin HTTP client (src/lib/jellyfin.ts and its
// jellyfin-*.ts siblings) — the sole
// wire-facing layer between Summonarr and a Jellyfin server. Everything here
// funnels through safeFetchAdminConfigured (the URL is admin-configured
// Setting data), so the tests exercise the REAL safe-fetch/SSRF stack with a
// scripted globalThis.fetch. The contracts pinned here:
//
//   authenticateWithJellyfin / QuickConnect trio:
//   - the EXACT wire shape login depends on: POST /Users/AuthenticateByName
//     with the MediaBrowser identity dual-sent under BOTH Authorization (the
//     only form Jellyfin 10.12+ reads once legacy auth is off) and the legacy
//     X-Emby-Authorization, plus a {Username, Pw} JSON body;
//     QuickConnect's initiate/poll/exchange endpoints, the Secret's
//     encodeURIComponent transport, and the {secret, code}/Authenticated
//     mappings;
//   - degradation: non-2xx THROWS (status in the message; auth failures also
//     log with the [jellyfin auth] scope), and a 2xx body missing User.Id or
//     User.Name throws rather than minting a half-formed user.
//
//   Library surface (hasJellyfinItemByTmdbId, getJellyfinTmdbIds,
//   getJellyfinMediaFolders, refreshJellyfinLibrary):
//   - the exact /Items queries: the availability probe's recent-additions
//     fetch with CLIENT-side ProviderIds matching (Jellyfin never implemented
//     the Emby-style AnyProviderIdEquals filter — jellyfin/jellyfin#1990 — so
//     a server-side id filter is impossible), and the paged library query
//     (IncludeItemTypes, ExcludeItemTypes=BoxSet, the full Fields list,
//     EnableImages=false, StartIndex/Limit=5000) whose drift would silently
//     empty the library sync;
//   - MinDateLastSaved is appended ONLY when a date is passed — the recentOnly
//     window the sync orchestrator rides on;
//   - ProviderIds parsing: Tmdb with lowercase tmdb fallback, non-numeric
//     skipped, absent skipped;
//   - one tmdb id in SEVERAL libraries (Anime vs TV, HD vs 4K, a double-import)
//     still collapses to one row — the schema keys JellyfinLibraryItem
//     @@id([tmdbId, mediaType, serverInstance]) with a single jellyfinItemId —
//     but WHICH copy survives is now a deterministic rule (newest DateCreated,
//     item-id tiebreak) instead of whichever concurrently-fetched library page
//     happened to land last, and the losing copies' ids are kept in
//     duplicateItemIds so nothing downstream has to guess;
//   - paging: TotalRecordCount drives parallel page fan-out (StartIndex 0,
//     5000, 10000, …); library-scoped queries add ParentId per library;
//   - fetchPage retry: a 5xx retries (with the [jellyfin] retry warn), a
//     non-429 4xx fast-fails on the FIRST attempt (revoked API keys must not
//     hammer the server for ~12s per page);
//   - availability probe degrades to false on any failure; MediaFolders keeps
//     only movies/tvshows collections; /Library/Refresh throws with the
//     response body excerpt on failure.
//
//   Episodes (getJellyfinTVEpisodes, getJellyfinEpisodesForShow):
//   - buildSeriesItemIdIndex maps EVERY item id of a duplicated series to its
//     tmdbId. processEpisodes skips an unrecognised SeriesId, so a map built
//     from the surviving row's id alone dropped the other copy's whole episode
//     set out of TVEpisodeCache — which then reads as "those seasons aren't in
//     the library";
//   - series→episode mapping via SeriesId→tmdbId; unknown series, season 0
//     (specials), non-integer/negative indices all skipped; duplicates deduped;
//   - an empty series map short-circuits to [] with ZERO fetches;
//   - without a provided map the Series discovery query runs first;
//   - sequential episode paging advances StartIndex by items.length and stops
//     on a short page.
//
//   getJellyfinSessions (the 5s play-history poller's input):
//   - sessions without NowPlayingItem are dropped; the full field mapping the
//     poller consumes (ticks, device/client, RemoteEndPoint, ProviderIds,
//     episode title composition "Series — Name", resolution buckets);
//   - the playMethod decision table: TranscodingInfo is authoritative over
//     PlayState.PlayMethod, absent both → undefined (never a DirectPlay
//     default), transcodeReason only for Transcode with the humanized
//     PascalCase reasons (deduped) and the "No reason reported" fallback.
//
//   Admin surface (terminateJellyfinSession, getJellyfinAllUsers,
//   setJellyfinDownloadPolicy, getJellyfinUserCount):
//   - the Authorization: MediaBrowser …, Token="…" header (now sent by EVERY
//     token-authenticated call, not just the admin surface — Jellyfin 10.12
//     stops reading X-MediaBrowser-Token entirely once legacy auth is off);
//   - terminate: POST /Sessions/{id}/Playing/Stop returns {ok, status} without
//     throwing; a reason adds a best-effort DisplayMessage command (text capped
//     at 500 chars) whose failure must NOT affect the Stop;
//   - users: plain-array AND Jellyfin 10.9 QueryResult {Items} shapes, the
//     email @-gate, IsAdministrator===true, EnableContentDownloading only
//     explicitly-false disables (absent Policy = downloads enabled), and the
//     0-users warn;
//   - download policy: read-modify-write — GET /Users/{id} then POST the FULL
//     existing policy with only EnableContentDownloading overridden (posting a
//     partial policy would wipe every other permission bit).
//
// No DB (the jellyfin-*.ts client loads no prisma module) and no network:
// globalThis.fetch is scripted per test. Base URLs are unique-per-test RFC1918
// IP LITERALS — safeFetchAdminConfigured runs allowPrivate=true and ssrf.ts
// short-circuits isIP() hosts past DNS entirely, so no dns.lookup stub is
// needed and the module-global dnsCache can never leak state between tests.
import { test, beforeEach } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";

// ── console capture ─────────────────────────────────────────────────────────
const warns: string[] = [];
const errors: string[] = [];
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

// ── scripted fetch ──────────────────────────────────────────────────────────
type SentRequest = { url: string; method: string; headers: Headers; body: string | null };
const sent: SentRequest[] = [];
let respond: (url: string) => Response | Promise<Response> = (url) => {
  throw new Error(`unexpected fetch ${url} — script a responder for this test`);
};

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  sent.push({
    url,
    method: init?.method ?? "GET",
    headers: new Headers(init?.headers),
    body: typeof init?.body === "string" ? init.body : null,
  });
  return respond(url);
}) as typeof fetch;

const okJson = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

// Dynamic import so the fetch/console stubs above genuinely precede the module
// graph (static imports would hoist above them — the established pattern).
const {
  authenticateWithJellyfin,
  initiateJellyfinQuickConnect,
  pollJellyfinQuickConnect,
  authenticateWithJellyfinQuickConnect,
  hasJellyfinItemByTmdbId,
  getJellyfinMediaFolders,
  refreshJellyfinLibrary,
  getJellyfinTmdbIds,
  listJellyfinMatchEntries,
  buildSeriesItemIdIndex,
  getJellyfinTVEpisodes,
  getJellyfinEpisodesForShow,
  getJellyfinSessions,
  terminateJellyfinSession,
  getJellyfinAllUsers,
  setJellyfinDownloadPolicy,
  getJellyfinUserCount,
} = await import("../src/lib/jellyfin.ts");

// Unique RFC1918 IP-literal base per test: IP literals skip the SSRF DNS
// resolver entirely (isIP short-circuit) and are allowed under admin mode.
let ipCounter = 0;
function nextBase(): string {
  ipCounter++;
  return `http://10.99.${Math.floor(ipCounter / 200)}.${(ipCounter % 200) + 1}:8096`;
}

// Drain the microtask cascade behind a mocked-timer fire (retry test). Real
// setImmediate — never in the mocked apis list.
async function flush(): Promise<void> {
  for (let i = 0; i < 3; i++) await new Promise<void>((r) => setImmediate(r));
}

const IDENTITY_HEADER =
  'MediaBrowser Client="Summonarr", Device="Summonarr", DeviceId="summonarr-server", Version="1.0"';
const adminAuthHeader = (apiKey: string) =>
  `MediaBrowser Client="Summonarr", Device="Summonarr", DeviceId="summonarr-server", Version="1.0", Token="${apiKey}"`;

beforeEach(() => {
  sent.length = 0;
  warns.length = 0;
  errors.length = 0;
  respond = (url) => {
    throw new Error(`unexpected fetch ${url} — script a responder for this test`);
  };
});

// ── authenticateWithJellyfin ────────────────────────────────────────────────

test("password auth POSTs /Users/AuthenticateByName with the MediaBrowser identity header and {Username, Pw} body; trailing base slash is stripped", async () => {
  const B = nextBase();
  respond = () => okJson({ User: { Id: "user-1", Name: "alice" }, AccessToken: "ignored" });

  const user = await authenticateWithJellyfin(`${B}/`, "alice", "hunter2");
  assert.deepEqual(user, { id: "user-1", name: "alice" });

  assert.equal(sent.length, 1);
  const req = sent[0];
  assert.equal(req.url, `${B}/Users/AuthenticateByName`, "the doubled-slash trap: trailing base slash must be stripped");
  assert.equal(req.method, "POST");
  assert.equal(req.headers.get("x-emby-authorization"), IDENTITY_HEADER);
  assert.equal(
    req.headers.get("authorization"),
    IDENTITY_HEADER,
    "the identity must dual-send under Authorization — the only header Jellyfin 10.12+ reads once legacy auth is off",
  );
  assert.equal(req.headers.get("content-type"), "application/json");
  assert.deepEqual(JSON.parse(req.body!), { Username: "alice", Pw: "hunter2" });
});

test("password auth non-2xx throws with the status and logs with the [jellyfin auth] scope", async () => {
  const B = nextBase();
  respond = () => okJson({ error: "nope" }, 401);
  await assert.rejects(
    () => authenticateWithJellyfin(B, "alice", "wrong"),
    /Jellyfin auth failed: 401/,
  );
  assert.ok(
    errors.some((e) => e.includes(`[jellyfin auth] 401 from ${B}/Users/AuthenticateByName`)),
    "the failure must be logged with its scope and endpoint",
  );
});

test("password auth 2xx with a malformed body throws instead of minting a half-formed user", async () => {
  const B = nextBase();
  respond = () => okJson({ AccessToken: "t" }); // no User at all
  await assert.rejects(
    () => authenticateWithJellyfin(B, "a", "b"),
    /Jellyfin auth response missing User\.Id or User\.Name/,
  );

  respond = () => okJson({ User: { Id: 42, Name: "bob" } }); // non-string Id
  await assert.rejects(
    () => authenticateWithJellyfin(B, "a", "b"),
    /Jellyfin auth response missing User\.Id or User\.Name/,
  );
});

// ── QuickConnect trio ───────────────────────────────────────────────────────

test("QuickConnect initiate POSTs /QuickConnect/Initiate with the identity header and maps {Secret, Code}; non-2xx throws", async () => {
  const B = nextBase();
  respond = () => okJson({ Secret: "qc-secret-1", Code: "123456" });

  const result = await initiateJellyfinQuickConnect(B);
  assert.deepEqual(result, { secret: "qc-secret-1", code: "123456" });
  assert.equal(sent[0].url, `${B}/QuickConnect/Initiate`);
  assert.equal(sent[0].method, "POST");
  assert.equal(sent[0].headers.get("x-emby-authorization"), IDENTITY_HEADER);
  assert.equal(sent[0].headers.get("authorization"), IDENTITY_HEADER);

  respond = () => okJson({}, 500);
  await assert.rejects(() => initiateJellyfinQuickConnect(B), /Jellyfin QuickConnect initiate: 500/);
});

test("QuickConnect poll GETs /QuickConnect/Connect with the encodeURIComponent'd secret and maps Authenticated true/false; non-2xx throws", async () => {
  const B = nextBase();
  respond = () => okJson({ Authenticated: false });
  assert.equal(await pollJellyfinQuickConnect(B, "a b+c/="), false);

  const req = sent[0];
  assert.equal(req.url, `${B}/QuickConnect/Connect?Secret=a%20b%2Bc%2F%3D`, "the secret must ride encodeURIComponent'd in the query");
  assert.equal(req.method, "GET");
  assert.equal(req.headers.get("x-emby-authorization"), IDENTITY_HEADER);
  assert.equal(req.headers.get("authorization"), IDENTITY_HEADER);

  respond = () => okJson({ Authenticated: true });
  assert.equal(await pollJellyfinQuickConnect(B, "s"), true);

  respond = () => okJson({}, 410);
  await assert.rejects(() => pollJellyfinQuickConnect(B, "s"), /Jellyfin QuickConnect poll: 410/);
});

test("QuickConnect poll: an aborted caller signal rejects instead of asking Jellyfin's answer", async () => {
  const B = nextBase();
  respond = () => okJson({ Authenticated: false });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => pollJellyfinQuickConnect(B, "s", { signal: controller.signal }));
});

test("QuickConnect answers of another shape: initiate without a Secret or Code rejects (no status); poll reads only a real true as signed in", async () => {
  const B = nextBase();
  for (const body of [{}, { Secret: "s" }, { Code: "123456" }, { Secret: "", Code: "1" }, { Secret: 5, Code: "1" }, null]) {
    respond = () => okJson(body);
    await assert.rejects(
      () => initiateJellyfinQuickConnect(B),
      (err: Error & { status?: number }) => /missing Secret or Code/.test(err.message) && err.status === undefined,
      JSON.stringify(body),
    );
  }
  for (const body of [{ Authenticated: "yes" }, { Authenticated: 1 }, {}, null]) {
    respond = () => okJson(body);
    assert.equal(await pollJellyfinQuickConnect(B, "s"), false, JSON.stringify(body));
  }
});

test("QuickConnect exchange POSTs /Users/AuthenticateWithQuickConnect with a {Secret} body and maps the User; missing User throws", async () => {
  const B = nextBase();
  respond = () => okJson({ User: { Id: "u-9", Name: "carol" } });

  const user = await authenticateWithJellyfinQuickConnect(B, "qc-secret-2");
  assert.deepEqual(user, { id: "u-9", name: "carol" });
  const req = sent[0];
  assert.equal(req.url, `${B}/Users/AuthenticateWithQuickConnect`);
  assert.equal(req.method, "POST");
  assert.equal(req.headers.get("x-emby-authorization"), IDENTITY_HEADER);
  assert.equal(req.headers.get("authorization"), IDENTITY_HEADER);
  assert.deepEqual(JSON.parse(req.body!), { Secret: "qc-secret-2" });

  respond = () => okJson({}); // authenticated but no User payload
  await assert.rejects(
    () => authenticateWithJellyfinQuickConnect(B, "qc-secret-2"),
    /Jellyfin QuickConnect auth response missing User\.Id or User\.Name/,
  );
});

// ── hasJellyfinItemByTmdbId ─────────────────────────────────────────────────

test("availability probe asks only the server's selected libraries, each scoped by ParentId", async () => {
  const B = nextBase();
  // The title sits only in the library the admin left out.
  respond = (url) => okJson({
    Items: new URL(url).searchParams.get("ParentId") === "lib-excluded" ? [{ Id: "m1", ProviderIds: { Tmdb: "550" } }] : [],
    TotalRecordCount: 1,
  });
  const start = sent.length;
  assert.equal(await hasJellyfinItemByTmdbId(B, "k", 550, "movie", new Set(["lib-a", "lib-b"])), false);
  assert.deepEqual(sent.slice(start).map((r) => new URL(r.url).searchParams.get("ParentId")), ["lib-a", "lib-b"]);
  assert.equal(await hasJellyfinItemByTmdbId(B, "k", 550, "movie", new Set(["lib-a", "lib-excluded"])), true);
  // An empty selection means every library: one unscoped read.
  const before = sent.length;
  assert.equal(await hasJellyfinItemByTmdbId(B, "k", 550, "movie", new Set()), false);
  assert.equal(new URL(sent[before].url).searchParams.get("ParentId"), null);
});

test("availability probe fetches recent additions of the mapped type and matches ProviderIds CLIENT-side", async () => {
  // Jellyfin never implemented the Emby-style AnyProviderIdEquals filter this
  // probe used to send (jellyfin/jellyfin#1990; ASP.NET drops the unknown
  // param) — that query degenerated to "is the library non-empty" and the
  // post-webhook notify poll fired ~30s after the webhook regardless of
  // whether the import had been scanned. The replacement pulls the newest
  // items and matches the tmdb id in the response.
  const B = nextBase();
  respond = () => okJson({
    Items: [
      { Id: "other", ProviderIds: { Tmdb: "999" } }, // an unrelated recent item must NOT read as available
      { Id: "m1", ProviderIds: { Tmdb: "550" } },
    ],
    TotalRecordCount: 2,
  });
  assert.equal(await hasJellyfinItemByTmdbId(B, "key-2", 550, "movie"), true);
  assert.equal(
    sent[0].url,
    `${B}/Items?IncludeItemTypes=Movie&CollapseBoxSetItems=false&Recursive=true&Fields=ProviderIds&SortBy=DateCreated&SortOrder=Descending&Limit=200&EnableImages=false`,
  );
  assert.equal(sent[0].headers.get("x-mediabrowser-token"), "key-2");

  // A non-empty library WITHOUT the target id reads as not-available — the
  // exact false-positive the old server-side filter produced.
  respond = () => okJson({ Items: [{ Id: "other", ProviderIds: { Tmdb: "999" } }], TotalRecordCount: 500 });
  assert.equal(await hasJellyfinItemByTmdbId(B, "key-2", 1399, "tv"), false);
  assert.equal(
    sent[1].url,
    `${B}/Items?IncludeItemTypes=Series&CollapseBoxSetItems=false&Recursive=true&Fields=ProviderIds&SortBy=DateCreated&SortOrder=Descending&Limit=200&EnableImages=false`,
    "tv must map to the Series item type",
  );
});

test("availability probe honors the lowercase tmdb fallback and degrades to false on any failure", async () => {
  const B = nextBase();
  respond = () => okJson({ Items: [{ Id: "m1", ProviderIds: { tmdb: "1" } }] }); // lowercase key, no TotalRecordCount
  assert.equal(await hasJellyfinItemByTmdbId(B, "k", 1, "movie"), true);

  respond = () => okJson({ Items: [{ Id: "m1" }] }); // recent item with no ProviderIds
  assert.equal(await hasJellyfinItemByTmdbId(B, "k", 1, "movie"), false);

  respond = () => okJson({}); // no Items at all
  assert.equal(await hasJellyfinItemByTmdbId(B, "k", 1, "movie"), false);

  respond = () => okJson({}, 500);
  assert.equal(await hasJellyfinItemByTmdbId(B, "k", 1, "movie"), false, "non-2xx reads as not-available, never a throw");

  respond = () => { throw new Error("boom"); };
  assert.equal(await hasJellyfinItemByTmdbId(B, "k", 1, "movie"), false, "a network failure reads as not-available");
});

// ── getJellyfinMediaFolders / refreshJellyfinLibrary ────────────────────────

test("media folders keeps the libraries that hold titles (movies, tvshows, mixed or untyped) and maps {id, name, collectionType}; non-2xx throws", async () => {
  const B = nextBase();
  respond = () => okJson({
    Items: [
      { Id: "lib1", Name: "Movies", CollectionType: "movies" },
      { Id: "lib2", Name: "Shows", CollectionType: "tvshows" },
      { Id: "lib3", Name: "Music", CollectionType: "music" },
      { Id: "lib4", Name: "Anime" }, // no CollectionType
      { Id: "lib5", Name: "Kids", CollectionType: "mixed" },
      { Id: "lib6", Name: "Books", CollectionType: "books" },
    ],
  });
  const folders = await getJellyfinMediaFolders(B, "key-3");
  // The sync reads a mixed or untyped library when nothing is ticked, so the
  // picker must list it or ticking the others drops it for good.
  assert.deepEqual(folders, [
    { id: "lib1", name: "Movies", collectionType: "movies" },
    { id: "lib2", name: "Shows", collectionType: "tvshows" },
    { id: "lib4", name: "Anime", collectionType: "mixed" },
    { id: "lib5", name: "Kids", collectionType: "mixed" },
  ]);
  assert.equal(sent[0].url, `${B}/Library/MediaFolders`);

  respond = () => okJson({}, 503);
  await assert.rejects(() => getJellyfinMediaFolders(B, "key-3"), /Jellyfin MediaFolders: 503/);
});

test("library refresh POSTs /Library/Refresh; a failure throws with the status and a body excerpt", async () => {
  const B = nextBase();
  respond = () => new Response(null, { status: 204 });
  await refreshJellyfinLibrary(B, "key-4"); // must resolve
  assert.equal(sent[0].url, `${B}/Library/Refresh`);
  assert.equal(sent[0].method, "POST");
  assert.equal(sent[0].headers.get("x-mediabrowser-token"), "key-4");

  respond = () => new Response("scan already running", { status: 503 });
  await assert.rejects(
    () => refreshJellyfinLibrary(B, "key-4"),
    /Jellyfin \/Library\/Refresh status=503 body=scan already running/,
  );
});

// ── getJellyfinTmdbIds (library sync) ───────────────────────────────────────

test("library query pins the exact /Items wire shape (Fields list, BoxSet exclusion, 5000 page) and maps every item field", async () => {
  const B = nextBase();
  respond = () => okJson({
    Items: [{
      Id: "it-1",
      ProviderIds: { Tmdb: "550", Imdb: "tt0137523" },
      Path: "/movies/Fight Club (1999)/fc.mkv",
      Name: "Fight Club",
      ProductionYear: 1999,
      Overview: "An insomniac office worker…",
      OfficialRating: "R",
      CommunityRating: 8.8,
      DateCreated: "2024-05-01T12:00:00.000Z",
    }],
    TotalRecordCount: 1,
  });

  const items = await getJellyfinTmdbIds(B, "key-5", "MOVIE");
  assert.equal(sent.length, 1);
  assert.equal(
    sent[0].url,
    `${B}/Items?IncludeItemTypes=Movie&ExcludeItemTypes=BoxSet&CollapseBoxSetItems=false&Recursive=true&Fields=ProviderIds,Path,Name,ProductionYear,Overview,OfficialRating,CommunityRating,DateCreated&EnableImages=false&ImageTypeLimit=0&SortBy=DateCreated,SortName&SortOrder=Ascending&StartIndex=0&Limit=5001`,
    "the library sync's exact query (5000 a page plus the one boundary item) — a drift here silently empties the sync",
  );
  assert.deepEqual(items.get(550), {
    filePath: "/movies/Fight Club (1999)/fc.mkv",
    itemId: "it-1",
    title: "Fight Club",
    year: "1999", // stringified
    overview: "An insomniac office worker…",
    contentRating: "R",
    communityRating: 8.8,
    addedAt: new Date("2024-05-01T12:00:00.000Z"),
    duplicateItemIds: [], // the single-copy case: no other library holds it
  });

  // TV maps to the Series item type on the same query shape.
  respond = () => okJson({ Items: [], TotalRecordCount: 0 });
  await getJellyfinTmdbIds(B, "key-5", "TV");
  assert.ok(sent[1].url.includes("IncludeItemTypes=Series"), "TV must query Series");
});

test("ProviderIds parsing: lowercase tmdb fallback, non-numeric skipped, absent skipped, missing fields null", async () => {
  const B = nextBase();
  respond = () => okJson({
    Items: [
      { Id: "a", ProviderIds: { tmdb: "603" } },              // lowercase fallback
      { Id: "b", ProviderIds: { Tmdb: "abc" } },              // non-numeric → skipped
      { Id: "c", Name: "No Providers" },                      // no ProviderIds → skipped
    ],
    TotalRecordCount: 3,
  });

  const items = await getJellyfinTmdbIds(B, "k", "MOVIE");
  assert.deepEqual([...items.keys()], [603]);
  // The minimal lowercase-fallback item: every optional field degrades to null.
  assert.deepEqual(items.get(603), {
    filePath: null,
    itemId: "a",
    title: null,
    year: null,
    overview: null,
    contentRating: null,
    communityRating: null,
    addedAt: null,
    duplicateItemIds: [],
  });
});

// Why the winner must be chosen by a rule: the library-scoped walk fetches
// folders CONCURRENTLY, so with plain last-write-wins the surviving copy — and
// with it the row's itemId, filePath, addedAt and ratings — could flip between
// syncs. The collapse to one row stays (the schema has nowhere to put a second
// itemId); the coin-flip does not (guardrail 37).
test("a tmdb id in several libraries resolves to the most recently added copy, whatever order the libraries land in", async () => {
  const B = nextBase();
  respond = () => okJson({
    Items: [
      // NEWEST FIRST on purpose: last-write-wins would answer "Oldest" here.
      { Id: "d", ProviderIds: { Tmdb: "77" }, Name: "Newest", Path: "/tv/newest.mkv", DateCreated: "2024-03-01T00:00:00.000Z" },
      { Id: "e", ProviderIds: { Tmdb: "77" }, Name: "Middle", DateCreated: "2024-02-01T00:00:00.000Z" },
      { Id: "f", ProviderIds: { Tmdb: "77" }, Name: "Oldest", DateCreated: "2024-01-01T00:00:00.000Z" },
    ],
    TotalRecordCount: 3,
  });

  const items = await getJellyfinTmdbIds(B, "k", "MOVIE");
  assert.equal(items.size, 1, "still one row per tmdb id — the schema can hold no more");
  assert.equal(items.get(77)!.title, "Newest", "newest DateCreated wins, not whichever page landed last");
  assert.equal(items.get(77)!.itemId, "d");
  assert.equal(items.get(77)!.filePath, "/tv/newest.mkv", "the winner's whole row travels together");
  assert.deepEqual(
    items.get(77)!.duplicateItemIds,
    ["e", "f"],
    "the losing copies stay addressable — their episodes are filed under these SeriesIds",
  );
  assert.ok(
    warns.some((w) => w.includes("[jellyfin] 1 TMDB id(s) matched more than one Movie")),
    "a collapsed duplicate is reported once per walk, so the dropped file path is diagnosable",
  );
});

test("duplicate copies with equal or absent DateCreated fall back to an item-id tiebreak, never arrival order", async () => {
  const B = nextBase();
  // A dated copy outranks an undated one even when the undated one arrives
  // first AND sorts higher on id — DateCreated is the primary key of the rule.
  respond = () => okJson({
    Items: [
      { Id: "z", ProviderIds: { Tmdb: "77" }, Name: "Undated" },
      { Id: "a", ProviderIds: { Tmdb: "77" }, Name: "Dated", DateCreated: "2024-01-01T00:00:00.000Z" },
    ],
    TotalRecordCount: 2,
  });
  let items = await getJellyfinTmdbIds(B, "k", "MOVIE");
  assert.equal(items.get(77)!.title, "Dated", "an undated copy never displaces a dated one");
  assert.deepEqual(items.get(77)!.duplicateItemIds, ["z"]);

  // All-undated (or exactly-tied) copies: the greater item id wins. Jellyfin ids
  // are stable GUIDs, so this is reproducible across syncs — unlike page order.
  respond = () => okJson({
    Items: [
      { Id: "z", ProviderIds: { Tmdb: "77" }, Name: "Zed" },
      { Id: "a", ProviderIds: { Tmdb: "77" }, Name: "Ay" },
    ],
    TotalRecordCount: 2,
  });
  items = await getJellyfinTmdbIds(B, "k", "MOVIE");
  assert.equal(items.get(77)!.title, "Zed");
  assert.deepEqual(items.get(77)!.duplicateItemIds, ["a"]);
});

test("recentOnly: minDateLastSaved rides the query as MinDateLastSaved, and is absent otherwise", async () => {
  const B = nextBase();
  respond = () => okJson({ Items: [], TotalRecordCount: 0 });

  await getJellyfinTmdbIds(B, "k", "MOVIE", undefined, new Date("2026-02-03T04:05:06.000Z"));
  const withDate = new URL(sent[0].url);
  assert.equal(withDate.searchParams.get("MinDateLastSaved"), "2026-02-03T04:05:06.000Z");

  await getJellyfinTmdbIds(B, "k", "MOVIE");
  const withoutDate = new URL(sent[1].url);
  assert.equal(withoutDate.searchParams.get("MinDateLastSaved"), null, "a full sync must not carry the window filter");
});

// A library of `total` movies, item i carrying tmdb id i + 1, served by
// StartIndex/Limit — optionally with some items missing from the listing.
function libraryPage(url: string, total: number, missing: ReadonlySet<number> = new Set()) {
  const params = new URL(url).searchParams;
  const start = Number(params.get("StartIndex"));
  const limit = Number(params.get("Limit"));
  const present = Array.from({ length: total }, (_, i) => i).filter((i) => !missing.has(i));
  const Items = present.slice(start, start + limit).map((i) => ({ Id: `m${i}`, ProviderIds: { Tmdb: String(i + 1) } }));
  return okJson({ Items, TotalRecordCount: present.length });
}

test("paging: TotalRecordCount fans out parallel pages at 5000-item StartIndex steps and merges every page into one map", async () => {
  const B = nextBase();
  respond = (url) => libraryPage(url, 10_001);

  const items = await getJellyfinTmdbIds(B, "k", "MOVIE");
  const starts = sent.map((s) => new URL(s.url).searchParams.get("StartIndex")).sort();
  assert.deepEqual(starts, ["0", "10000", "5000"], "three pages for a 10001-item library");
  assert.equal(items.size, 10_001);
});

test("paging: an item deleted mid-walk (every later item shifts down one) is not lost — a short walk is read again", async () => {
  // Page 0 counts 10,001. Before page 5000 is read, item 3 is deleted: the
  // pages now serve 10,000 items from an offset that skips item 5000 — it sits
  // at index 4999, which page 0 already passed. The walk ends "healthy" one
  // item short; the re-read sees the shifted listing whole.
  const B = nextBase();
  let walks = 0;
  respond = (url) => {
    const start = new URL(url).searchParams.get("StartIndex");
    if (start === "0") walks++;
    if (walks === 1 && start !== "0") return libraryPage(url, 10_001, new Set([3]));
    return libraryPage(url, 10_001, walks === 1 ? new Set() : new Set([3]));
  };
  const items = await getJellyfinTmdbIds(B, "k", "MOVIE");
  assert.equal(walks, 2, "the short walk was read again");
  assert.ok(items.has(5001), "the item at the page boundary survives");
  assert.equal(items.size, 10_000, "every item still in the library — the deleted one is gone");
  assert.deepEqual(warns, []);
});

test("paging: an item deleted AND another added mid-walk (count unchanged) is not lost — the page boundary drift is read again", async () => {
  // Page 0 counts 10,001. Before the later pages are read, item 3 is deleted
  // and a new item lands at the end: the count stays 10,001, every later item
  // shifts down one, and item 5000 slips to index 4999, which page 0 already
  // passed. The walk serves exactly the count it expected, so only the
  // boundary check can see it.
  const B = nextBase();
  let walks = 0;
  const shifted = (url: string) => {
    const params = new URL(url).searchParams;
    const start = Number(params.get("StartIndex"));
    const limit = Number(params.get("Limit"));
    const present = Array.from({ length: 10_002 }, (_, i) => i).filter((i) => i !== 3);
    const Items = present.slice(start, start + limit).map((i) => ({ Id: `m${i}`, ProviderIds: { Tmdb: String(i + 1) } }));
    return okJson({ Items, TotalRecordCount: present.length });
  };
  respond = (url) => {
    const start = new URL(url).searchParams.get("StartIndex");
    if (start === "0") walks++;
    if (walks === 1 && start === "0") return libraryPage(url, 10_001);
    return shifted(url);
  };
  const items = await getJellyfinTmdbIds(B, "k", "MOVIE");
  assert.equal(walks, 2, "the drifted walk was read again");
  assert.ok(items.has(5001), "the item at the page boundary survives");
  assert.ok(items.has(10_002), "the added item is listed");
  assert.ok(!items.has(4), "the deleted item is gone");
  assert.equal(items.size, 10_001);
});

// A listing of `total` items with one added item ("new", tmdb 999999)
// inserted at index 3 when `added` is set — every later item shifts up one.
function listingWithInsert(url: string, total: number, added: boolean, withCount = true) {
  const params = new URL(url).searchParams;
  const start = Number(params.get("StartIndex"));
  const limit = Number(params.get("Limit"));
  const all: Array<{ Id: string; ProviderIds: { Tmdb: string } }> = Array.from({ length: total }, (_, i) => ({ Id: `m${i}`, ProviderIds: { Tmdb: String(i + 1) } }));
  if (added) all.splice(3, 0, { Id: "new", ProviderIds: { Tmdb: "999999" } });
  const body: Record<string, unknown> = { Items: all.slice(start, start + limit) };
  if (withCount) body.TotalRecordCount = all.length;
  return okJson(body);
}

test("paging: an item ADDED mid-walk is not drift — the re-read boundary item is dropped and the walk is accepted once", async () => {
  // Page 0 counts 10,001; before the later pages are read one item is added
  // near the top, so page 5000 starts with m4999 (already read) and then
  // m5000. Nothing was skipped, so the walk stands; a library being imported
  // used to fail every read here.
  const B = nextBase();
  let walks = 0;
  respond = (url) => {
    const start = new URL(url).searchParams.get("StartIndex");
    if (start === "0") walks++;
    return listingWithInsert(url, 10_001, start !== "0");
  };
  const items = await getJellyfinTmdbIds(B, "k", "MOVIE");
  assert.equal(walks, 1, "a one-item insert is not read again");
  assert.equal(items.size, 10_001, "every item the walk set out to read, each once");
  assert.ok(items.has(5000) && items.has(5001) && items.has(10_001), "the boundary items and the last item survive");
  assert.deepEqual(items.get(5000)!.duplicateItemIds, [], "the re-read item is not counted as a second copy");
  assert.deepEqual(warns, []);
});

test("paging: an item ADDED mid-walk with NO TotalRecordCount can't be told from a moved item — read once more, and the settled walk is accepted whole", async () => {
  const B = nextBase();
  let walks = 0;
  respond = (url) => {
    const start = new URL(url).searchParams.get("StartIndex");
    if (start === "0") walks++;
    // The insert lands during the first walk; the second sees it from page 0 on.
    return listingWithInsert(url, 10_002, walks > 1 || start !== "0", false);
  };
  const items = await getJellyfinTmdbIds(B, "k", "MOVIE");
  assert.equal(walks, 2, "the shifted walk was read again");
  assert.equal(items.size, 10_003, "the new item and every old one");
  assert.ok(items.has(10_002) && items.has(999999), "the last item and the added one are read");
});

test("paging: a shift on BOTH walks with NO TotalRecordCount rejects — the instance keeps its stored rows", async () => {
  const B = nextBase();
  let walks = 0;
  respond = (url) => {
    const start = new URL(url).searchParams.get("StartIndex");
    if (start === "0") walks++;
    return listingWithInsert(url, 10_002, start !== "0", false);
  };
  await assert.rejects(() => getJellyfinTmdbIds(B, "k", "MOVIE"), /listing changed while it was read/);
  assert.equal(walks, 2);
});

test("paging: an existing item MOVING into the part already read is drift, not an insert — read again, nothing lost", async () => {
  // Page 0 counts 10,001 and reads m0…m4999; then m7000 moves to index 3, so
  // page 5000 starts with m4998 m4999 … — the shape of an insert, but the count
  // did not grow and m7000 would never be read.
  const B = nextBase();
  let walks = 0;
  respond = (url) => {
    const params = new URL(url).searchParams;
    const start = Number(params.get("StartIndex"));
    const limit = Number(params.get("Limit"));
    if (start === 0) walks++;
    const all = Array.from({ length: 10_001 }, (_, i) => i);
    if (walks > 1 || start !== 0) {
      all.splice(all.indexOf(7000), 1);
      all.splice(3, 0, 7000);
    }
    return okJson({ Items: all.slice(start, start + limit).map((i) => ({ Id: `m${i}`, ProviderIds: { Tmdb: String(i + 1) } })), TotalRecordCount: all.length });
  };
  const items = await getJellyfinTmdbIds(B, "k", "MOVIE");
  assert.equal(walks, 2, "the moved item made the first walk drift");
  assert.equal(items.size, 10_001);
  assert.ok(items.has(7001), "the moved item is read");
});

test("paging: an item DELETED before the boundary on a walk with no count is still drift (the read fails, rows kept)", async () => {
  const B = nextBase();
  respond = (url) => {
    const params = new URL(url).searchParams;
    const start = Number(params.get("StartIndex"));
    const limit = Number(params.get("Limit"));
    const present = Array.from({ length: 10_002 }, (_, i) => i).filter((i) => start === 0 || i !== 3);
    return okJson({ Items: present.slice(start, start + limit).map((i) => ({ Id: `m${i}`, ProviderIds: { Tmdb: String(i + 1) } })) });
  };
  await assert.rejects(() => getJellyfinTmdbIds(B, "k", "MOVIE"), /listing changed while it was read/);
});

test("paging: page-boundary drift on BOTH walks rejects — the instance keeps its stored rows", async () => {
  const B = nextBase();
  let walks = 0;
  respond = (url) => {
    const params = new URL(url).searchParams;
    const start = Number(params.get("StartIndex"));
    const limit = Number(params.get("Limit"));
    if (start === 0) walks++;
    // Page 0 sees the listing before this walk's change; every later page
    // sees it after (one item deleted near the top, one added at the end).
    const removed = start === 0 ? walks - 1 : walks;
    const present = Array.from({ length: 10_001 + removed }, (_, i) => i).filter((i) => i < 1 || i > removed);
    const Items = present.slice(start, start + limit).map((i) => ({ Id: `m${i}`, ProviderIds: { Tmdb: String(i + 1) } }));
    return okJson({ Items, TotalRecordCount: present.length });
  };
  await assert.rejects(() => getJellyfinTmdbIds(B, "k", "MOVIE"), /listing changed while it was read/);
  assert.equal(walks, 2);
});

test("paging: short twice with a MOVED count rejects (the instance keeps its stored rows); short twice by the same count is read as served, warned once", async () => {
  const B = nextBase();
  let walks = 0;
  respond = (url) => {
    const params = new URL(url).searchParams;
    if (params.get("StartIndex") === "0") walks++;
    // Every page after page 0 loses one more item than page 0 counted.
    const total = walks === 1 ? 10_001 : 10_002;
    return params.get("StartIndex") === "0" ? libraryPage(url, total) : libraryPage(url, total, new Set([walks]));
  };
  await assert.rejects(() => getJellyfinTmdbIds(B, "k", "MOVIE"), /listing changed while it was read/);
  assert.equal(walks, 2);

  // A server that counts one more item than it ever serves.
  const B2 = nextBase();
  respond = (url) => {
    const params = new URL(url).searchParams;
    const start = Number(params.get("StartIndex"));
    const Items = Array.from({ length: Math.max(0, Math.min(5000, 9_999 - start)) }, (_, i) => ({ Id: `s${start + i}`, ProviderIds: { Tmdb: String(start + i + 1) } }));
    return okJson({ Items, TotalRecordCount: 10_000 });
  };
  const items = await getJellyfinTmdbIds(B2, "k", "MOVIE");
  assert.equal(items.size, 9_999);
  assert.equal(warns.filter((w) => w.includes("reports 10000 item(s) but serves 9999")).length, 1);
  await getJellyfinTmdbIds(B2, "k", "MOVIE");
  assert.equal(warns.filter((w) => w.includes("serves 9999")).length, 1, "an unchanged shortfall is not restated (guardrail 7b)");

  // A page cut before the end drops the whole tail: reject, never replace.
  const B3 = nextBase();
  respond = (url) => {
    const start = Number(new URL(url).searchParams.get("StartIndex"));
    const Items = Array.from({ length: Math.max(0, Math.min(5000, 5_000 - start)) }, (_, i) => ({ Id: `c${start + i}`, ProviderIds: { Tmdb: String(start + i + 1) } }));
    return okJson({ Items, TotalRecordCount: 10_000 });
  };
  await assert.rejects(() => getJellyfinTmdbIds(B3, "k", "MOVIE"), /listing came back short: 5000 of 10000/);
});

test("paging: a response with NO TotalRecordCount walks pages until a short one, instead of stopping after the first", async () => {
  // Some Jellyfin versions/endpoints omit TotalRecordCount entirely. The old
  // `?? 0` read that as "zero items", so the fan-out derived an EMPTY page list
  // and returned after page 0 — the sync then wrote a library truncated to one
  // page and reported success, and the next full sync's deleteMany+repopulate
  // (guardrail 13) made that truncation durable. Absent must mean "unknown", so
  // we fall back to walking until a short page ends the results.
  const B = nextBase();
  const page = (from: number, n: number) => ({
    Items: Array.from({ length: n }, (_, i) => ({
      Id: `x${from + i}`,
      ProviderIds: { Tmdb: String(from + i + 1) },
    })),
    // NOTE: no TotalRecordCount key at all — that is the whole point.
  });
  respond = (url) => {
    const start = new URL(url).searchParams.get("StartIndex");
    if (start === "0") return okJson(page(0, 5000)); // exactly full ⇒ keep going
    if (start === "5000") return okJson(page(5000, 2)); // short ⇒ end of results
    throw new Error(`unexpected StartIndex in ${url}`);
  };

  const items = await getJellyfinTmdbIds(B, "k", "MOVIE");
  const starts = sent.map((s) => new URL(s.url).searchParams.get("StartIndex")).sort();
  assert.deepEqual(starts, ["0", "5000"], "the walk must continue past the first page");
  assert.equal(items.size, 5002, "every item from both pages survives the merge");
});

test("library scoping: each libraryId becomes a ParentId-scoped query and the per-library results merge", async () => {
  const B = nextBase();
  respond = (url) => {
    const parent = new URL(url).searchParams.get("ParentId");
    if (parent === "libA") return okJson({ Items: [{ Id: "a1", ProviderIds: { Tmdb: "11" } }], TotalRecordCount: 1 });
    if (parent === "libB") return okJson({ Items: [{ Id: "b1", ProviderIds: { Tmdb: "22" } }], TotalRecordCount: 1 });
    throw new Error(`unexpected ParentId in ${url}`);
  };

  const items = await getJellyfinTmdbIds(B, "k", "MOVIE", new Set(["libA", "libB"]));
  assert.equal(sent.length, 2, "one query per scoped library");
  for (const req of sent) {
    assert.ok(req.url.includes("IncludeItemTypes=Movie") && req.url.includes("ExcludeItemTypes=BoxSet"));
  }
  assert.deepEqual([...items.keys()].sort((x, y) => x - y), [11, 22]);
});

test("ParentId is percent-encoded in every scoped query: a stored id holding '&' or '#' never adds a query parameter", async () => {
  const B = nextBase();
  const odd = "lib&IncludeItemTypes=Person#x";
  respond = () => okJson({ Items: [], TotalRecordCount: 0 });
  await getJellyfinTmdbIds(B, "k", "MOVIE", new Set([odd]));
  await getJellyfinTVEpisodes(B, "k", new Set([odd]), new Map([["s1", 1]]));
  await getJellyfinEpisodesForShow(B, "k", "ser&Recursive=false#", 1);
  assert.equal(sent.length, 3);
  for (const req of sent) {
    const params = new URL(req.url).searchParams;
    assert.equal(params.getAll("IncludeItemTypes").length, 1, req.url);
    assert.equal(params.getAll("Recursive").length, 1, req.url);
    assert.ok(!req.url.includes("#"), req.url);
  }
  assert.equal(new URL(sent[0].url).searchParams.get("ParentId"), odd);
  assert.ok(sent[0].url.includes("ParentId=lib%26IncludeItemTypes%3DPerson%23x&"));
  assert.equal(new URL(sent[1].url).searchParams.get("ParentId"), odd);
  assert.equal(new URL(sent[2].url).searchParams.get("ParentId"), "ser&Recursive=false#");
});

// ── collection grouping (guardrail 37d) ─────────────────────────────────────
//
// An API key has no user, and for a user-less /Items query Jellyfin replaces
// every member of a collection with its BoxSet unless the query says
// CollapseBoxSetItems=false — ExcludeItemTypes=BoxSet doesn't stop it. Live on
// Jellyfin 12.2 (2026-10-13) that hid 2,230 of 9,134 movies from the sync,
// Practical Magic (6435) and Practical Magic 2 (1302904) among them, the day
// the sequel's arrival created their collection. This stub groups the same way.
function groupingJellyfin(url: string, members: { Id: string; Tmdb: string }[]) {
  const grouped = new URL(url).searchParams.get("CollapseBoxSetItems") !== "false";
  const Items = grouped
    ? [{ Id: "boxset-1", Type: "BoxSet", Name: "Practical Magic Collection", ProviderIds: { TmdbCollection: "1354706" } }]
    : members.map((m) => ({ Id: m.Id, Type: "Movie", ProviderIds: { Tmdb: m.Tmdb } }));
  return okJson({ Items, TotalRecordCount: Items.length });
}
const PRACTICAL_MAGIC = [{ Id: "pm1", Tmdb: "6435" }, { Id: "pm2", Tmdb: "1302904" }];

test("the library sync lists a collection's members, never the collection — unscoped, per library, and on the recentOnly window", async () => {
  const B = nextBase();
  respond = (url) => groupingJellyfin(url, PRACTICAL_MAGIC);

  for (const run of [
    () => getJellyfinTmdbIds(B, "k", "MOVIE"),
    () => getJellyfinTmdbIds(B, "k", "MOVIE", new Set(["libA"])),
    () => getJellyfinTmdbIds(B, "k", "MOVIE", undefined, new Date("2026-10-13T00:00:00.000Z")),
  ]) {
    const items = await run();
    assert.deepEqual([...items.keys()].sort((x, y) => x - y), [6435, 1302904]);
  }
  respond = (url) => groupingJellyfin(url, [{ Id: "s1", Tmdb: "1399" }]);
  const tv = await getJellyfinTmdbIds(B, "k", "TV");
  assert.deepEqual([...tv.keys()], [1399], "Series are grouped the same way, so TV sends it too");
  assert.deepEqual(warns, []);
});

test("a server that groups anyway is named once, and its collections never become titles", async () => {
  const B = nextBase();
  respond = () => okJson({
    Items: [
      { Id: "boxset-1", Type: "BoxSet", Name: "Practical Magic Collection", ProviderIds: { Tmdb: "1354706" } },
      { Id: "m1", Type: "Movie", ProviderIds: { Tmdb: "550" } },
    ],
    TotalRecordCount: 2,
  });
  const items = await getJellyfinTmdbIds(B, "k", "MOVIE");
  assert.deepEqual([...items.keys()], [550], "a BoxSet's id is a collection id, not a movie");
  assert.equal(warns.length, 1);
  assert.match(warns[0], /returned 1 collection\(s\) in place of their members/);
  await getJellyfinTmdbIds(B, "k", "MOVIE");
  assert.equal(warns.length, 1, "an unchanged condition is not re-logged (guardrail 7b)");
});

test("the availability probe finds a title that sits in a collection", async () => {
  const B = nextBase();
  respond = (url) => groupingJellyfin(url, PRACTICAL_MAGIC);
  assert.equal(await hasJellyfinItemByTmdbId(B, "k", 1302904, "movie"), true);
});

test("every Jellyfin /Items query that can list a Movie or Series sends CollapseBoxSetItems=false", async () => {
  // Structural: the behavioural tests above cover the sync and the probe. The
  // client builds its /Items queries through jellyfinItemsUrl, which adds the
  // flag itself (pinned in the next test), so the builder's own literal is the
  // one exemption. Every other /Items? literal in src (fix-match's confirmation
  // search) must name the flag on its line. A query limited to Episode can't be
  // grouped (Folder.CollapseBoxSetItems only fires for Movie/Series or an
  // untyped query) and is exempt.
  const { readdirSync, readFileSync, statSync } = await import("node:fs");
  const { join } = await import("node:path");
  const root = new URL("../src/", import.meta.url).pathname;
  const walk = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    if (name === "generated") return [];
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(name) ? [p] : [];
  });
  const BUILDER = "src/lib/jellyfin-http.ts";
  const offenders: string[] = [];
  let builderSeen = false;
  let seen = 0;
  for (const file of walk(root)) {
    const rel = file.replace(root, "src/");
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line.includes("/Items?") || line.trim().startsWith("//")) continue;
      seen++;
      if (rel === BUILDER) {
        builderSeen = true;
        continue;
      }
      const types = /IncludeItemTypes=([A-Za-z,$]+)/.exec(line)?.[1] ?? "";
      const episodesOnly = types !== "" && types.split(",").every((t) => t === "Episode");
      if (episodesOnly) continue;
      if (!line.includes("JELLYFIN_NO_COLLECTION_GROUPING") && !line.includes("CollapseBoxSetItems=false")) {
        offenders.push(`${rel}: ${line.trim().slice(0, 140)}`);
      }
    }
  }
  assert.ok(seen >= 2, `the scan found the /Items? queries (saw ${seen})`);
  assert.ok(builderSeen, "the scan reached the builder");
  assert.deepEqual(offenders, []);
});

test("jellyfinItemsUrl adds CollapseBoxSetItems=false to every query that can list a Movie or Series, after the params that choose the items", async () => {
  const { jellyfinItemsUrl } = await import("../src/lib/jellyfin-http.ts");
  const B = "http://10.98.0.1:8096/";
  assert.equal(
    jellyfinItemsUrl(B, [["IncludeItemTypes", "Movie"], ["Recursive", "true"]]),
    "http://10.98.0.1:8096/Items?IncludeItemTypes=Movie&CollapseBoxSetItems=false&Recursive=true",
  );
  assert.equal(
    jellyfinItemsUrl(B, [["ParentId", "p"], ["IncludeItemTypes", "Series"], ["ExcludeItemTypes", "BoxSet"], ["Recursive", "true"]]),
    "http://10.98.0.1:8096/Items?ParentId=p&IncludeItemTypes=Series&ExcludeItemTypes=BoxSet&CollapseBoxSetItems=false&Recursive=true",
  );
  // Mixed types, and an untyped query (by Ids), can list a Movie too.
  assert.ok(jellyfinItemsUrl(B, [["IncludeItemTypes", "Movie,Episode"]]).includes("CollapseBoxSetItems=false"));
  assert.equal(
    jellyfinItemsUrl(B, [["userId", "u 1"], ["Ids", "a,b"], ["Fields", "SeriesId,ParentIndexNumber"]]),
    "http://10.98.0.1:8096/Items?userId=u%201&Ids=a,b&CollapseBoxSetItems=false&Fields=SeriesId,ParentIndexNumber",
    "values are encoded, commas kept",
  );
  // An Episode-only query is the one exemption; an omitted (falsy) param is left out.
  assert.equal(
    jellyfinItemsUrl(B, [null, ["IncludeItemTypes", "Episode"], false, ["ImageTypeLimit", 0]]),
    "http://10.98.0.1:8096/Items?IncludeItemTypes=Episode&ImageTypeLimit=0",
  );
  // A value can never add a parameter.
  const odd = new URL(jellyfinItemsUrl(B, [["ParentId", "x&IncludeItemTypes=Person#"], ["IncludeItemTypes", "Movie"]]));
  assert.deepEqual(odd.searchParams.getAll("IncludeItemTypes"), ["Movie"]);
  assert.equal(odd.searchParams.get("ParentId"), "x&IncludeItemTypes=Person#");
});

// ── fetchPage retry / fast-fail (via getJellyfinTmdbIds) ────────────────────

test("a 5xx page retries after the backoff (with the [jellyfin] retry warn) and the retried page's items survive", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const B = nextBase();
  let calls = 0;
  respond = () => {
    calls++;
    if (calls === 1) return okJson({ error: "transient" }, 500);
    return okJson({ Items: [{ Id: "r1", ProviderIds: { Tmdb: "9" } }], TotalRecordCount: 1 });
  };

  const p = getJellyfinTmdbIds(B, "k", "MOVIE");
  await flush();
  assert.equal(sent.length, 1, "the first attempt has failed; the retry is parked behind its backoff");

  t.mock.timers.tick(2_000); // PAGE_RETRY_DELAY_MS * attempt 1
  const items = await p;
  assert.equal(sent.length, 2);
  assert.ok(warns.some((w) => w.includes("[jellyfin] retry 1/3 for StartIndex=0")), "each retry must warn with its scope");
  assert.deepEqual([...items.keys()], [9]);
});

test("a non-429 4xx fast-fails on the first attempt (no retries) and the whole call rejects", async () => {
  const B = nextBase();
  respond = () => okJson({ error: "revoked key" }, 401);
  await assert.rejects(
    () => getJellyfinTmdbIds(B, "revoked", "MOVIE"),
    /Jellyfin fetch failed: 401 at StartIndex=0/,
  );
  assert.equal(sent.length, 1, "a 401 can never succeed on retry — it must not hammer the server");
});

// ── getJellyfinTVEpisodes / getJellyfinEpisodesForShow ──────────────────────

test("a multi-episode file counts every episode in its range, bounded", async () => {
  const B = nextBase();
  respond = () => okJson({
    Items: [
      { SeriesId: "ser-1", ParentIndexNumber: 1, IndexNumber: 1, IndexNumberEnd: 3 },
      { SeriesId: "ser-1", ParentIndexNumber: 1, IndexNumber: 10, IndexNumberEnd: 5 },
      { SeriesId: "ser-1", ParentIndexNumber: 1, IndexNumber: 20, IndexNumberEnd: 999999 },
    ],
    TotalRecordCount: 3,
  });
  const episodes = await getJellyfinTVEpisodes(B, "k", undefined, new Map([["ser-1", 100]]));
  const nums = episodes.map((e) => e.episodeNumber).sort((a, b) => a - b);
  assert.deepEqual(nums.slice(0, 4), [1, 2, 3, 10]);
  assert.equal(nums.length, 3 + 1 + 32, "a bogus end is capped, an end below the start is ignored");
  respond = () => okJson({ Items: [{ ParentIndexNumber: 1, IndexNumber: 4, IndexNumberEnd: 5 }], TotalRecordCount: 1 });
  const show = await getJellyfinEpisodesForShow(B, "k", "ser-9", 7);
  assert.deepEqual(show.map((e) => e.episodeNumber), [4, 5]);
});

test("the library-wide episode walk never returns a listing shorter than the server counted as whole", async () => {
  const ep = (n: number) => ({ SeriesId: "ser-1", ParentIndexNumber: 1, IndexNumber: n });
  const series = new Map([["ser-1", 100]]);
  const nums = (rows: { episodeNumber: number }[]) => rows.map((e) => e.episodeNumber).sort((a, b) => a - b);

  // Short twice with a MOVED count: a listing changing under the read rejects,
  // so the caller's whole-source replace never runs on it.
  let B = nextBase();
  let reads = 0;
  respond = () => okJson({ Items: [ep(1)], TotalRecordCount: 5 + reads++ });
  await assert.rejects(getJellyfinTVEpisodes(B, "k", undefined, series), /episode listing came back short: 1 of 6/);

  // Short once (an episode removed mid-walk), whole on the second read: both
  // passes are merged and the walk is accepted.
  B = nextBase();
  reads = 0;
  respond = () => (reads++ === 0
    ? okJson({ Items: [ep(1)], TotalRecordCount: 2 })
    : okJson({ Items: [ep(1), ep(2)], TotalRecordCount: 2 }));
  assert.deepEqual(nums(await getJellyfinTVEpisodes(B, "k", undefined, series)), [1, 2]);
  assert.equal(sent.filter((r) => r.url.startsWith(B)).length, 2, "the short walk was read again");

  // Short twice by the SAME count: a server that counts more than it serves —
  // read as served, said once, and not re-read on the next run.
  B = nextBase();
  respond = () => okJson({ Items: [ep(1), ep(2)], TotalRecordCount: 3 });
  warns.length = 0;
  assert.deepEqual(nums(await getJellyfinTVEpisodes(B, "k", undefined, series)), [1, 2]);
  assert.equal(warns.filter((w) => w.includes("episode listing reports 3 item(s) but serves 2")).length, 1);
  sent.length = 0;
  assert.deepEqual(nums(await getJellyfinTVEpisodes(B, "k", undefined, series)), [1, 2]);
  assert.equal(sent.length, 1, "a settled shortfall is read once");
  assert.equal(warns.filter((w) => w.includes("episode listing reports")).length, 1);

  // Short twice by the same count, but by far more than a miscount: a page cut
  // before the end drops the whole tail. Rejected on every run, never settled.
  B = nextBase();
  respond = () => okJson({ Items: Array.from({ length: 400 }, (_, i) => ep(i + 1)), TotalRecordCount: 75_000 });
  warns.length = 0;
  await assert.rejects(getJellyfinTVEpisodes(B, "k", undefined, series), /episode listing came back short: 400 of 75000/);
  await assert.rejects(getJellyfinTVEpisodes(B, "k", undefined, series), /episode listing came back short: 400 of 75000/);
  assert.equal(warns.filter((w) => w.includes("read as served")).length, 0);

  // An empty listing beside a count is never read as "the server holds nothing".
  B = nextBase();
  respond = () => okJson({ Items: [], TotalRecordCount: 1 });
  await assert.rejects(getJellyfinTVEpisodes(B, "k", undefined, series), /episode listing came back short: 0 of 1/);
});

test("episodes with a provided series map: exact fields query, SeriesId→tmdbId mapping, specials/invalid indices skipped, duplicates deduped", async () => {
  const B = nextBase();
  respond = () => okJson({
    Items: [
      { SeriesId: "ser-1", ParentIndexNumber: 1, IndexNumber: 1 },
      { SeriesId: "ser-1", ParentIndexNumber: 1, IndexNumber: 1 },   // duplicate → deduped
      { SeriesId: "ser-2", ParentIndexNumber: 2, IndexNumber: 3 },
      { SeriesId: "ser-x", ParentIndexNumber: 1, IndexNumber: 1 },   // unknown series → skipped
      { ParentIndexNumber: 1, IndexNumber: 1 },                       // no SeriesId → skipped
      { SeriesId: "ser-1", ParentIndexNumber: 0, IndexNumber: 5 },   // season 0 specials → skipped
      { SeriesId: "ser-1", ParentIndexNumber: 1 },                    // no IndexNumber → skipped
      { SeriesId: "ser-1", ParentIndexNumber: 1.5, IndexNumber: 2 }, // non-integer → skipped
      { SeriesId: "ser-1", ParentIndexNumber: 2, IndexNumber: -1 },  // negative → skipped
    ],
    TotalRecordCount: 9,
  });

  const seriesMap = new Map([["ser-1", 100], ["ser-2", 200]]);
  const episodes = await getJellyfinTVEpisodes(B, "k", undefined, seriesMap);
  assert.equal(
    sent[0].url,
    `${B}/Items?IncludeItemTypes=Episode&ExcludeLocationTypes=Virtual&Recursive=true&Fields=SeriesId,ParentIndexNumber,IndexNumber,IndexNumberEnd,DateCreated&EnableImages=false&ImageTypeLimit=0&SortBy=DateCreated,SortName&SortOrder=Ascending&StartIndex=0&Limit=1001`,
  );
  assert.deepEqual(
    episodes.sort((a, b) => a.tmdbId - b.tmdbId),
    [
      { tmdbId: 100, seasonNumber: 1, episodeNumber: 1, addedAt: null },
      { tmdbId: 200, seasonNumber: 2, episodeNumber: 3, addedAt: null },
    ],
  );

  // An EMPTY series map short-circuits: no episode fetch at all.
  sent.length = 0;
  assert.deepEqual(await getJellyfinTVEpisodes(B, "k", undefined, new Map()), []);
  assert.equal(sent.length, 0, "no series ⇒ no episode query");
});

test("episodes without a provided map discover the Series set first, then map episodes through it (series lacking Id or tmdb drop out)", async () => {
  const B = nextBase();
  respond = (url) => {
    if (url.includes("IncludeItemTypes=Series")) {
      return okJson({
        Items: [
          { Id: "ser-1", ProviderIds: { Tmdb: "1399" } },
          { ProviderIds: { Tmdb: "9" } }, // no Id → can't anchor episodes
          { Id: "ser-3", Name: "No tmdb" }, // no provider id → not in the map
        ],
        TotalRecordCount: 3,
      });
    }
    if (url.includes("IncludeItemTypes=Episode")) {
      return okJson({
        Items: [
          { SeriesId: "ser-1", ParentIndexNumber: 1, IndexNumber: 2 },
          { SeriesId: "ser-3", ParentIndexNumber: 1, IndexNumber: 1 }, // unmapped series → dropped
        ],
        TotalRecordCount: 2,
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  const episodes = await getJellyfinTVEpisodes(B, "k");
  assert.ok(sent[0].url.includes("IncludeItemTypes=Series"), "series discovery runs first");
  assert.deepEqual(episodes, [{ tmdbId: 1399, seasonNumber: 1, episodeNumber: 2, addedAt: null }]);
});

// The main regression pin for guardrail 37. A show in two libraries has two
// Jellyfin item ids, and each of its episodes carries whichever SeriesId it was
// filed under. Only one id survives into JellyfinLibraryItem.jellyfinItemId, and
// processEpisodes `continue`s on a SeriesId it doesn't recognise — so a series
// map built from the surviving id alone dropped the OTHER copy's entire episode
// set out of TVEpisodeCache, silently, with the badge just reading "not in the
// library". Which copy lost was a coin flip, so the missing seasons could move
// between syncs.
test("a series in two libraries maps BOTH item ids, so the losing copy's episodes survive", async () => {
  const B = nextBase();
  respond = (url) => {
    if (url.includes("IncludeItemTypes=Series")) {
      return okJson({
        Items: [
          // Same show, filed in an Anime library and a TV library. "ser-tv" is
          // newer, so it wins the row and "ser-anime" is the losing copy.
          { Id: "ser-anime", ProviderIds: { Tmdb: "1399" }, Name: "Show", DateCreated: "2024-01-01T00:00:00.000Z" },
          { Id: "ser-tv",    ProviderIds: { Tmdb: "1399" }, Name: "Show", DateCreated: "2024-06-01T00:00:00.000Z" },
        ],
        TotalRecordCount: 2,
      });
    }
    if (url.includes("IncludeItemTypes=Episode")) {
      return okJson({
        Items: [
          { SeriesId: "ser-tv",    ParentIndexNumber: 1, IndexNumber: 1, DateCreated: "2024-06-02T00:00:00.000Z" },
          { SeriesId: "ser-anime", ParentIndexNumber: 2, IndexNumber: 4 }, // the whole of S2 used to vanish here
          // Same episode via the other copy → deduped, and its EARLIER arrival is
          // the one kept (the never-watched report dates a season by it).
          { SeriesId: "ser-anime", ParentIndexNumber: 1, IndexNumber: 1, DateCreated: "2024-01-02T00:00:00.000Z" },
          { SeriesId: "ser-other", ParentIndexNumber: 9, IndexNumber: 9 }, // genuinely unknown series → still skipped
        ],
        TotalRecordCount: 4,
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  const episodes = await getJellyfinTVEpisodes(B, "k");
  assert.deepEqual(
    episodes.sort((a, b) => a.seasonNumber - b.seasonNumber),
    [
      { tmdbId: 1399, seasonNumber: 1, episodeNumber: 1, addedAt: new Date("2024-01-02T00:00:00.000Z") },
      { tmdbId: 1399, seasonNumber: 2, episodeNumber: 4, addedAt: null },
    ],
    "both copies' episodes land on the one tmdb id, deduped, with unknown series still dropped",
  );
});

test("buildSeriesItemIdIndex keys every copy of a series, not just the stored row", () => {
  const index = buildSeriesItemIdIndex(new Map([
    [1399, { filePath: null, itemId: "ser-tv", title: null, year: null, overview: null,
             contentRating: null, communityRating: null, addedAt: null, duplicateItemIds: ["ser-anime", "ser-4k"] }],
    [66732, { filePath: null, itemId: "ser-solo", title: null, year: null, overview: null,
              contentRating: null, communityRating: null, addedAt: null, duplicateItemIds: [] }],
    // A series with no Id can't anchor episodes and must not create a "" key.
    [9, { filePath: null, itemId: null, title: null, year: null, overview: null,
          contentRating: null, communityRating: null, addedAt: null, duplicateItemIds: [] }],
  ]));
  assert.deepEqual([...index.entries()].sort(), [
    ["ser-4k", 1399],
    ["ser-anime", 1399],
    ["ser-solo", 66732],
    ["ser-tv", 1399],
  ]);
});

test("sequential episode paging advances StartIndex by items served and stops on a short page", async () => {
  const B = nextBase();
  const page = (start: number, count: number) =>
    Array.from({ length: count }, (_, i) => ({ SeriesId: "ser-1", ParentIndexNumber: 1, IndexNumber: start + i + 1 }));
  respond = (url) => {
    const start = new URL(url).searchParams.get("StartIndex");
    if (start === "0") return okJson({ Items: page(0, 1000), TotalRecordCount: 1500 });
    if (start === "1000") return okJson({ Items: page(1000, 500), TotalRecordCount: 1500 });
    throw new Error(`unexpected StartIndex in ${url}`);
  };

  const episodes = await getJellyfinTVEpisodes(B, "k", undefined, new Map([["ser-1", 42]]));
  assert.deepEqual(
    sent.map((s) => new URL(s.url).searchParams.get("StartIndex")),
    ["0", "1000"],
    "episode pages are sequential 1000-item steps; the short page ends the loop",
  );
  assert.equal(episodes.length, 1500);
});

test("library episode walk: a delete plus an add mid-walk (count unchanged) is caught at the page boundary and read again", async () => {
  // The episode cache is replaced whole from this walk. Page 0 is read before
  // episode e3 is deleted and e1500 added; page 1000 is read after, so e1000
  // falls back to index 999, which page 0 already passed.
  const B = nextBase();
  let walks = 0;
  const listing = (changed: boolean) =>
    Array.from({ length: 1501 }, (_, i) => i)
      .filter((i) => (changed ? i !== 3 : i !== 1500))
      .map((i) => ({ Id: `e${i}`, SeriesId: "ser-1", ParentIndexNumber: 1, IndexNumber: i + 1 }));
  respond = (url) => {
    const params = new URL(url).searchParams;
    const start = Number(params.get("StartIndex"));
    const limit = Number(params.get("Limit"));
    if (start === 0) walks++;
    const all = listing(!(walks === 1 && start === 0));
    return okJson({ Items: all.slice(start, start + limit), TotalRecordCount: all.length });
  };
  const episodes = await getJellyfinTVEpisodes(B, "k", undefined, new Map([["ser-1", 42]]));
  assert.equal(walks, 2, "the drifted walk was read again");
  assert.ok(episodes.some((e) => e.episodeNumber === 1001), "the episode at the page boundary survives");
  assert.ok(episodes.some((e) => e.episodeNumber === 1501), "the added episode is listed");
});

test("library episode walk: an episode ADDED mid-walk is accepted in one read, with no episode listed twice", async () => {
  const B = nextBase();
  let walks = 0;
  respond = (url) => {
    const params = new URL(url).searchParams;
    const start = Number(params.get("StartIndex"));
    const limit = Number(params.get("Limit"));
    if (start === 0) walks++;
    const all = Array.from({ length: 1500 }, (_, i) => ({ Id: `e${i}`, SeriesId: "ser-1", ParentIndexNumber: 1, IndexNumber: i + 1 }));
    if (start !== 0) all.splice(3, 0, { Id: "e-new", SeriesId: "ser-1", ParentIndexNumber: 2, IndexNumber: 1 });
    return okJson({ Items: all.slice(start, start + limit), TotalRecordCount: all.length });
  };
  const episodes = await getJellyfinTVEpisodes(B, "k", undefined, new Map([["ser-1", 42]]));
  assert.equal(walks, 1, "a one-item insert is not read again");
  assert.equal(episodes.length, 1500, "every episode once");
  assert.ok(episodes.some((e) => e.episodeNumber === 1500), "the last episode survives the shift");
});

test("library episode walk: page-boundary drift on both reads rejects (the stored cache is kept)", async () => {
  const B = nextBase();
  let walks = 0;
  respond = (url) => {
    const params = new URL(url).searchParams;
    const start = Number(params.get("StartIndex"));
    const limit = Number(params.get("Limit"));
    if (start === 0) walks++;
    const removed = start === 0 ? walks - 1 : walks;
    const all = Array.from({ length: 1500 + removed }, (_, i) => i)
      .filter((i) => i < 1 || i > removed)
      .map((i) => ({ Id: `e${i}`, SeriesId: "ser-1", ParentIndexNumber: 1, IndexNumber: i + 1 }));
    return okJson({ Items: all.slice(start, start + limit), TotalRecordCount: all.length });
  };
  await assert.rejects(
    () => getJellyfinTVEpisodes(B, "k", undefined, new Map([["ser-1", 42]])),
    /episode listing changed while it was read/,
  );
  assert.equal(walks, 2);
});

// A body of 1000 index-less items: every one is skipped by processEpisodes, so
// these walk-bound tests measure ONLY the paging loop and accumulate nothing
// across 10k pages. Built once — restringifying per page dominates the runtime.
const FULL_PAGE_ITEMS = Array.from({ length: 1000 }, () => ({}));
const fullPageBody = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({ Items: FULL_PAGE_ITEMS, ...extra });
const rawJson = (body: string) =>
  new Response(body, { status: 200, headers: { "content-type": "application/json" } });

test("sequential paging: NO TotalRecordCount + never-short pages terminates at the item cap instead of looping forever", async () => {
  // Regression. fetchJellyfinPagesSequential seeded `total = Infinity` when the
  // server omitted TotalRecordCount, which left the short-page break as the ONLY
  // loop exit. A server that ignores StartIndex — or otherwise always returns a
  // full page — then spun forever: the sync's advisory lock stayed held, no later
  // sync could run, and processItems accumulated every page in memory. The
  // fan-out paginator has always bounded its own no-total walk; this is the
  // sequential twin, and the bound is MAX_LIBRARY_ITEMS / pageSize pages.
  const B = nextBase();
  let calls = 0;
  const body = fullPageBody(); // NOTE: no TotalRecordCount key at all
  respond = () => {
    calls++;
    // Escape hatch: past the expected cap, serve a SHORT page so the walk ends
    // naturally and the assertion below reports the overrun. Throwing here would
    // instead be swallowed by fetchPage's retry/backoff and hang the suite —
    // which is exactly what the unbounded version did.
    if (calls > 10_000) return okJson({ Items: [] });
    return rawJson(body);
  };

  const episodes = await getJellyfinEpisodesForShow(B, "k", "ser-1", 7);
  assert.equal(calls, 10_000, "MAX_LIBRARY_ITEMS(10_000_000) / EPISODE_PAGE_SIZE(1000) pages, then stop");
  assert.deepEqual(episodes, []);
  assert.ok(
    warns.some((w) => w.includes("[jellyfin] sequential page walk hit the 10000000-item cap")),
    "a capped walk is an INCOMPLETE result — it must warn, not report success silently",
  );
});

test("sequential paging: a hostile TotalRecordCount is clamped to the item cap", async () => {
  // `total = page.total` was taken verbatim, so a server reporting 5e9 drove a
  // five-million-page walk. The fan-out path has always applied Math.min against
  // MAX_LIBRARY_ITEMS before deriving page indexes; the sequential path now does
  // the same.
  const B = nextBase();
  let calls = 0;
  const body = fullPageBody({ TotalRecordCount: 5_000_000_000 });
  respond = () => {
    calls++;
    // Same clean-failure escape hatch as the test above.
    if (calls > 10_000) return okJson({ Items: [] });
    return rawJson(body);
  };

  await getJellyfinEpisodesForShow(B, "k", "ser-1", 7);
  assert.equal(calls, 10_000, "5e9 clamps to the 10M cap → 10k pages, not 5M");
  assert.ok(warns.some((w) => w.includes("sequential page walk hit the")), "truncation must warn");
});

test("sequential paging: an exact-multiple-of-pageSize library completes WITHOUT a truncation warning", async () => {
  // The false-positive guard on the warn above. A 2000-item library ends via the
  // `startIndex < total` bound with no short page, which is a complete walk —
  // warning there would cry wolf on every correctly-sized library.
  const B = nextBase();
  const items = (from: number, n: number) =>
    Array.from({ length: n }, (_, i) => ({ ParentIndexNumber: 1, IndexNumber: from + i + 1 }));
  respond = (url) => {
    const start = new URL(url).searchParams.get("StartIndex");
    if (start === "0")    return okJson({ Items: items(0, 1000),    TotalRecordCount: 2000 });
    if (start === "1000") return okJson({ Items: items(1000, 1000), TotalRecordCount: 2000 });
    throw new Error(`unexpected StartIndex in ${url} — the walk must stop at the reported total`);
  };

  const episodes = await getJellyfinEpisodesForShow(B, "k", "ser-1", 7);
  assert.equal(sent.length, 2, "exactly the two pages the total calls for");
  assert.equal(episodes.length, 2000, "every episode from both pages is served");
  assert.equal(
    warns.filter((w) => w.includes("sequential page walk hit the")).length,
    0,
    "a complete walk must not warn",
  );
});

test("episodes-for-show lists two versions of one episode once, with the earlier arrival", async () => {
  const B = nextBase();
  respond = () => okJson({
    Items: [
      { ParentIndexNumber: 1, IndexNumber: 1, DateCreated: "2024-05-01T00:00:00.0000000Z" },
      { ParentIndexNumber: 1, IndexNumber: 1, DateCreated: "2024-03-01T00:00:00.0000000Z" },
      { ParentIndexNumber: 1, IndexNumber: 2, DateCreated: "2024-04-01T00:00:00.0000000Z" },
    ],
    TotalRecordCount: 3,
  });
  const episodes = await getJellyfinEpisodesForShow(B, "k", "ser-1", 7);
  assert.equal(episodes.length, 2);
  const first = episodes.find((e) => e.episodeNumber === 1)!;
  assert.equal(first.addedAt?.toISOString(), "2024-03-01T00:00:00.000Z");
});

test("episodes-for-show: a listing that serves fewer episodes than it counts is read again and then rejects — fix-match never replaces the show's cache with it", async () => {
  const B = nextBase();
  let walks = 0;
  respond = (url) => {
    if (new URL(url).searchParams.get("StartIndex") === "0") walks++;
    // Counts 40 episodes, serves 10 (a cut listing): far past the small-gap tolerance.
    return okJson({
      Items: Array.from({ length: 10 }, (_, i) => ({ ParentIndexNumber: 1, IndexNumber: i + 1 })),
      TotalRecordCount: 40,
    });
  };
  await assert.rejects(() => getJellyfinEpisodesForShow(B, "k", "ser-short", 7), /came back short: 10 of 40/);
  assert.equal(walks, 2, "the short walk is read once more before it rejects");
});

test("episodes-for-show: a short first read that is whole on the second is accepted", async () => {
  const B = nextBase();
  let walks = 0;
  respond = (url) => {
    if (new URL(url).searchParams.get("StartIndex") === "0") walks++;
    const n = walks === 1 ? 10 : 40;
    return okJson({ Items: Array.from({ length: n }, (_, i) => ({ ParentIndexNumber: 1, IndexNumber: i + 1 })), TotalRecordCount: 40 });
  };
  const episodes = await getJellyfinEpisodesForShow(B, "k", "ser-settles", 7);
  assert.equal(walks, 2);
  assert.equal(episodes.length, 40);
});

test("episodes-for-show scopes to ParentId=<seriesId>, stamps the caller's tmdbId, and drops invalid indices", async () => {
  const B = nextBase();
  respond = () => okJson({
    Items: [
      { ParentIndexNumber: 1, IndexNumber: 1, DateCreated: "2024-03-01T12:00:00.0000000Z" },
      { ParentIndexNumber: 0, IndexNumber: 2 },  // specials → skipped
      { ParentIndexNumber: 3, IndexNumber: 7 },  // undated → addedAt null
      { IndexNumber: 4 },                        // no season → skipped
    ],
    TotalRecordCount: 4,
  });

  const episodes = await getJellyfinEpisodesForShow(B, "k", "ser-77", 4242);
  // DateCreated is requested and parsed (fix-match rebuilds the show's
  // TVEpisodeCache rows from here; an undated row makes its season
  // unobservable on the never-watched report — 14d). One item past the page:
  // the boundary check of a whole-listing walk.
  assert.equal(
    sent[0].url,
    `${B}/Items?ParentId=ser-77&IncludeItemTypes=Episode&ExcludeLocationTypes=Virtual&Recursive=true&Fields=ParentIndexNumber,IndexNumber,IndexNumberEnd,DateCreated&EnableImages=false&ImageTypeLimit=0&SortBy=DateCreated,SortName&SortOrder=Ascending&StartIndex=0&Limit=1001`,
  );
  assert.deepEqual(episodes, [
    { tmdbId: 4242, seasonNumber: 1, episodeNumber: 1, addedAt: new Date("2024-03-01T12:00:00Z") },
    { tmdbId: 4242, seasonNumber: 3, episodeNumber: 7, addedAt: null },
  ]);
});

// ── getJellyfinSessions ─────────────────────────────────────────────────────

test("sessions: idle sessions (no NowPlayingItem) are dropped and a transcoding episode maps every field the poller consumes", async () => {
  const B = nextBase();
  respond = () => okJson([
    { Id: "idle-1", UserName: "nobody" }, // no NowPlayingItem → dropped
    {
      Id: "sess-1",
      PlaySessionId: "play-1",
      UserId: "u1",
      UserName: "alice",
      Client: "Jellyfin Web",
      DeviceName: "Chrome",
      DeviceId: "dev-1",
      RemoteEndPoint: "203.0.113.9",
      NowPlayingItem: {
        Id: "ep-1", Name: "Pilot", SeriesId: "ser-1", SeriesName: "Severance",
        ParentIndexNumber: 1, IndexNumber: 2, Type: "Episode", ProductionYear: 2022,
        RunTimeTicks: 36_000_000_000,
        ProviderIds: { Tmdb: "95396" },
        Container: "mkv",
        MediaStreams: [
          { Type: "Video", Codec: "hevc", BitRate: 25_000_000, Width: 3840, Height: 2160 },
          { Type: "Audio", Codec: "truehd" },
        ],
      },
      PlayState: { PositionTicks: 12_000_000_000, IsPaused: true, PlayMethod: "Transcode" },
      TranscodingInfo: {
        VideoCodec: "h264", AudioCodec: "aac", Bitrate: 8_000_000, Container: "ts",
        IsVideoDirect: false, IsAudioDirect: true,
        // duplicate reason must dedup after humanization
        TranscodeReasons: ["VideoCodecNotSupported", "AudioCodecNotSupported", "VideoCodecNotSupported"],
      },
    },
  ]);

  const sessions = await getJellyfinSessions(B, "key-6");
  assert.equal(sent[0].url, `${B}/Sessions?activeWithinSeconds=960`);
  assert.equal(sessions.length, 1, "idle sessions must be filtered out");
  assert.deepEqual(sessions[0], {
    sessionId: "sess-1",
    playSessionId: "play-1",
    state: "paused",
    userId: "u1",
    userName: "alice",
    itemId: "ep-1",
    title: "Severance — Pilot", // episode title composition
    seriesId: "ser-1",
    seriesName: "Severance",
    seasonNumber: 1,
    episodeNumber: 2,
    itemType: "Episode",
    year: 2022,
    durationTicks: 36_000_000_000,
    positionTicks: 12_000_000_000,
    providerIds: { Tmdb: "95396" },
    playMethod: "Transcode",
    client: "Jellyfin Web",
    deviceName: "Chrome",
    deviceId: "dev-1",
    remoteEndPoint: "203.0.113.9",
    videoCodec: "h264",   // TranscodingInfo wins over the source stream
    audioCodec: "aac",
    resolution: "4K",     // 2160-high source stream
    container: "ts",      // TranscodingInfo wins over NowPlayingItem.Container
    bitrate: 8_000_000,   // TranscodingInfo wins over the stream BitRate
    transcodeReason: "Video codec not supported, Audio codec not supported",
  });
});

test("sessions playMethod table: TranscodingInfo is authoritative, absent info never defaults to DirectPlay, reason only for Transcode", async () => {
  const B = nextBase();
  const s = (id: string, extra: Record<string, unknown>) => ({
    Id: id, UserId: "u", UserName: "u",
    NowPlayingItem: { Id: `${id}-item`, Name: "Thing", Type: "Movie" },
    ...extra,
  });
  respond = () => okJson([
    s("s1", { PlayState: { PlayMethod: "DirectPlay" } }),
    s("s2", {}), // no PlayState, no TranscodingInfo
    s("s3", { PlayState: { PlayMethod: "DirectPlay" }, TranscodingInfo: { IsVideoDirect: true, IsAudioDirect: true } }),
    s("s4", { TranscodingInfo: { IsVideoDirect: true, IsAudioDirect: true } }),
    s("s5", { PlayState: { PlayMethod: "DirectPlay" }, TranscodingInfo: { IsVideoDirect: true, IsAudioDirect: false } }),
  ]);

  const sessions = await getJellyfinSessions(B, "k");
  const byId = new Map(sessions.map((x) => [x.sessionId, x]));
  assert.equal(byId.get("s1")!.playMethod, "DirectPlay", "PlayState is trusted when there is no TranscodingInfo");
  assert.equal(byId.get("s2")!.playMethod, undefined, "absent everywhere must stay unknown — never a DirectPlay default");
  assert.equal(byId.get("s3")!.playMethod, "DirectPlay", "fully-direct transcode info preserves a DirectPlay claim");
  assert.equal(byId.get("s4")!.playMethod, "DirectStream", "fully-direct with no DirectPlay claim is DirectStream");
  assert.equal(byId.get("s5")!.playMethod, "Transcode", "any non-direct leg overrides a stale DirectPlay claim");
  assert.equal(byId.get("s5")!.transcodeReason, "No reason reported", "no TranscodeReasons ⇒ say so, never a guessed cause");
  assert.equal(byId.get("s3")!.transcodeReason, undefined, "reason only accompanies Transcode");
  assert.equal(byId.get("s2")!.state, "playing", "not-paused (absent IsPaused) reads as playing");
});

test("sessions fallbacks: movie title, playSessionId←Id, stream-derived codecs/resolution buckets, defaults; non-2xx throws", async () => {
  const B = nextBase();
  respond = () => okJson([
    {
      Id: "m-1", UserId: "u", UserName: "u",
      NowPlayingItem: {
        Id: "mv-1", Name: "Heat", Type: "Movie", Container: "mp4",
        RunTimeTicks: 10, MediaStreams: [
          { Type: "Video", Codec: "h264", BitRate: 4_000_000, Height: 1080 },
          { Type: "Audio", Codec: "ac3" },
        ],
      },
      PlayState: { PositionTicks: 5, IsPaused: false },
    },
    {
      Id: "m-2", UserId: "u", UserName: "u",
      NowPlayingItem: { Id: "mv-2", MediaStreams: [{ Type: "Video", Codec: "vp9", Height: 720 }] },
    },
    {
      Id: "m-3", UserId: "u", UserName: "u",
      NowPlayingItem: { Id: "mv-3", MediaStreams: [{ Type: "Video", Codec: "mpeg2", Height: 468 }] },
    },
  ]);

  const [a, b, c] = await getJellyfinSessions(B, "k");
  assert.equal(a.title, "Heat", "a movie title is the bare Name");
  assert.equal(a.playSessionId, "m-1", "no PlaySessionId falls back to the session Id");
  assert.equal(a.state, "playing");
  assert.equal(a.videoCodec, "h264", "no TranscodingInfo ⇒ source-stream codec");
  assert.equal(a.audioCodec, "ac3");
  assert.equal(a.resolution, "1080p");
  assert.equal(a.container, "mp4", "no TranscodingInfo ⇒ NowPlayingItem container");
  assert.equal(a.bitrate, 4_000_000);
  assert.equal(a.transcodeReason, undefined);

  assert.equal(b.title, "", "absent Name degrades to an empty title");
  assert.equal(b.itemType, "Movie", "absent Type defaults to Movie");
  assert.equal(b.durationTicks, 0);
  assert.equal(b.positionTicks, 0);
  assert.equal(b.resolution, "720p");
  assert.equal(c.resolution, "468p", "odd heights render literally");

  respond = () => okJson([], 500);
  await assert.rejects(() => getJellyfinSessions(B, "k"), /Jellyfin sessions: 500/);
});

// DirectPlay bitrate is the SOURCE TOTAL, not the video track alone. It feeds the
// activity Bandwidth stat, and for direct play the source total IS what leaves
// the server — so dropping the audio track undercounted every direct-played
// Jellyfin session, by 128 kbps for stereo AAC and up to ~4.5 Mbps for
// TrueHD/DTS-HD MA (larger than many entire streams).
test("sessions bitrate: DirectPlay prefers the MediaSources container total over the video track", async () => {
  const B = nextBase();
  respond = () => okJson([
    {
      Id: "d-1", UserId: "u", UserName: "u",
      NowPlayingItem: {
        Id: "mv-1", Name: "Dune", Type: "Movie",
        MediaStreams: [
          { Type: "Video", Codec: "hevc", BitRate: 20_000_000, Height: 2160 },
          { Type: "Audio", Codec: "truehd", BitRate: 4_500_000 },
        ],
        MediaSources: [{ Id: "src-a", Bitrate: 24_800_000 }],
      },
      PlayState: { PositionTicks: 1, IsPaused: false, MediaSourceId: "src-a" },
    },
  ]);

  const [s] = await getJellyfinSessions(B, "k");
  assert.equal(
    s.bitrate,
    24_800_000,
    "the container total (all tracks + overhead) is what direct play transfers",
  );
});

test("sessions bitrate: MediaSourceId selects the playing version, not merely the first", async () => {
  const B = nextBase();
  respond = () => okJson([
    {
      Id: "d-2", UserId: "u", UserName: "u",
      NowPlayingItem: {
        Id: "mv-2", Name: "Heat", Type: "Movie",
        MediaStreams: [{ Type: "Video", Codec: "h264", BitRate: 3_000_000, Height: 1080 }],
        // A 1080p and a 4K version of one title; the client is on the 4K one.
        MediaSources: [
          { Id: "src-1080", Bitrate: 8_000_000 },
          { Id: "src-4k", Bitrate: 60_000_000 },
        ],
      },
      PlayState: { PositionTicks: 1, IsPaused: false, MediaSourceId: "src-4k" },
    },
  ]);

  const [s] = await getJellyfinSessions(B, "k");
  assert.equal(s.bitrate, 60_000_000, "picking MediaSources[0] would report the wrong version");
});

test("sessions bitrate: no MediaSources ⇒ video + audio streams, never video alone", async () => {
  const B = nextBase();
  respond = () => okJson([
    {
      Id: "d-3", UserId: "u", UserName: "u",
      NowPlayingItem: {
        Id: "mv-3", Name: "Arrival", Type: "Movie",
        MediaStreams: [
          { Type: "Video", Codec: "h264", BitRate: 8_000_000, Height: 1080 },
          { Type: "Audio", Codec: "dts", BitRate: 1_500_000 },
          // Subtitles carry no meaningful bitrate and must not perturb the sum.
          { Type: "Subtitle", Codec: "subrip" },
        ],
      },
      PlayState: { PositionTicks: 1, IsPaused: false },
    },
  ]);

  const [s] = await getJellyfinSessions(B, "k");
  assert.equal(s.bitrate, 9_500_000, "video 8 Mbps + audio 1.5 Mbps — the old code reported 8 Mbps");
});

test("sessions bitrate: a transcode still reports the OUTPUT bitrate, not the source total", async () => {
  const B = nextBase();
  respond = () => okJson([
    {
      Id: "t-1", UserId: "u", UserName: "u",
      NowPlayingItem: {
        Id: "mv-4", Name: "Sicario", Type: "Movie",
        MediaStreams: [
          { Type: "Video", Codec: "hevc", BitRate: 40_000_000, Height: 2160 },
          { Type: "Audio", Codec: "truehd", BitRate: 4_000_000 },
        ],
        MediaSources: [{ Id: "src-a", Bitrate: 44_000_000 }],
      },
      PlayState: { PositionTicks: 1, IsPaused: false },
      TranscodingInfo: {
        VideoCodec: "h264", AudioCodec: "aac", Bitrate: 3_000_000,
        IsVideoDirect: false, IsAudioDirect: false, TranscodeReasons: ["VideoCodecNotSupported"],
      },
    },
  ]);

  const [s] = await getJellyfinSessions(B, "k");
  assert.equal(
    s.bitrate,
    3_000_000,
    "a 4K source transcoded down pushes the transcode output, not the 44 Mbps source",
  );
});

// Jellyfin's TranscodeReason enum (MediaBrowser.Model.Session.TranscodeReason,
// 10.8–10.10). The activity UI translates a stored reason phrase by phrase via
// TRANSCODE_REASON_KEYS; a phrase missing there shows up in English on every
// non-English Statistics page. Renaming the humanizer's output, or Jellyfin
// adding a reason, fails here instead.
test("sessions: every Jellyfin TranscodeReason humanizes to a phrase the activity UI translates", async () => {
  const { TRANSCODE_REASON_KEYS } = await import("../src/lib/transcode-reasons.ts");
  const ENUM = [
    "ContainerNotSupported", "VideoCodecNotSupported", "AudioCodecNotSupported", "SubtitleCodecNotSupported",
    "AudioIsExternal", "SecondaryAudioNotSupported", "VideoProfileNotSupported", "VideoLevelNotSupported",
    "VideoResolutionNotSupported", "VideoBitDepthNotSupported", "VideoFramerateNotSupported", "RefFramesNotSupported",
    "AnamorphicVideoNotSupported", "InterlacedVideoNotSupported", "AudioChannelsNotSupported", "AudioProfileNotSupported",
    "AudioSampleRateNotSupported", "AudioBitDepthNotSupported", "ContainerBitrateExceedsLimit", "VideoBitrateNotSupported",
    "AudioBitrateNotSupported", "UnknownVideoStreamInfo", "UnknownAudioStreamInfo", "DirectPlayError",
    "VideoRangeTypeNotSupported", "VideoCodecTagNotSupported", "StreamCountExceedsLimit",
  ];
  const B = nextBase();
  respond = () => okJson([
    {
      Id: "r-1", UserId: "u", UserName: "u",
      NowPlayingItem: { Id: "mv-r", Name: "R", Type: "Movie" },
      PlayState: { PositionTicks: 1, IsPaused: false },
      TranscodingInfo: { IsVideoDirect: false, IsAudioDirect: false, TranscodeReasons: ENUM },
    },
  ]);
  const [s] = await getJellyfinSessions(B, "k");
  const phrases = s.transcodeReason!.split(", ");
  assert.equal(phrases.length, ENUM.length, "one phrase per reason");
  const untranslated = phrases.filter((p) => !(p in TRANSCODE_REASON_KEYS));
  assert.deepEqual(untranslated, []);
});

test("sessions bitrate: absent everywhere stays undefined rather than collapsing to 0", async () => {
  const B = nextBase();
  respond = () => okJson([
    { Id: "z-1", UserId: "u", UserName: "u", NowPlayingItem: { Id: "mv-5", Name: "X", Type: "Movie" } },
    {
      Id: "z-2", UserId: "u", UserName: "u",
      NowPlayingItem: {
        Id: "mv-6", Name: "Y", Type: "Movie",
        MediaStreams: [{ Type: "Video", Codec: "h264", Height: 1080 }],
        MediaSources: [{ Id: "s", Bitrate: 0 }],
      },
    },
  ]);

  const [a, b] = await getJellyfinSessions(B, "k");
  // The stats layer filters on `bitrate > 0`; a 0 would still be excluded, but
  // undefined keeps "unknown" distinct from "genuinely zero" on the row itself.
  assert.equal(a.bitrate, undefined, "no MediaStreams and no MediaSources ⇒ unknown");
  assert.equal(b.bitrate, undefined, "a 0 container total is not a usable reading");
});

// ── terminateJellyfinSession ────────────────────────────────────────────────

test("terminate without a reason issues exactly one elevated POST to /Sessions/{id}/Playing/Stop and returns {ok, status}", async () => {
  const B = nextBase();
  respond = () => new Response(null, { status: 204 });

  const result = await terminateJellyfinSession(B, "key-7", "sess/1"); // id needs encoding
  assert.deepEqual(result, { ok: true, status: 204 });
  assert.equal(sent.length, 1, "no reason ⇒ no DisplayMessage command");
  assert.equal(sent[0].url, `${B}/Sessions/sess%2F1/Playing/Stop`);
  assert.equal(sent[0].method, "POST");
  assert.equal(sent[0].headers.get("authorization"), adminAuthHeader("key-7"), "session control requires the elevated MediaBrowser Token header");
  assert.equal(sent[0].headers.get("x-mediabrowser-token"), "key-7");
});

test("terminate with a reason fires a best-effort DisplayMessage (text capped at 500) whose failure cannot affect the Stop", async () => {
  const B = nextBase();
  respond = (url) => {
    if (url.endsWith("/Command")) throw new Error("client never acked"); // the command fails hard
    return new Response(null, { status: 204 });
  };

  const longReason = "x".repeat(600);
  const result = await terminateJellyfinSession(B, "key-8", "sess-2", longReason);
  assert.deepEqual(result, { ok: true, status: 204 }, "a dead DisplayMessage must not break the Stop");
  await flush(); // let the floating command promise settle its catch

  const cmd = sent.find((r) => r.url === `${B}/Sessions/sess-2/Command`);
  assert.ok(cmd, "the reason rides a Sessions/{id}/Command call");
  assert.equal(cmd.method, "POST");
  assert.deepEqual(JSON.parse(cmd.body!), {
    Name: "DisplayMessage",
    Arguments: { Header: "Playback stopped", Text: "x".repeat(500), TimeoutMs: 5000 },
  });
  assert.ok(sent.some((r) => r.url === `${B}/Sessions/sess-2/Playing/Stop`), "the Stop still went out");
});

test("terminate: a whitespace-only reason skips the command, and a failed Stop reports {ok: false} without throwing", async () => {
  const B = nextBase();
  respond = () => new Response("no such session", { status: 404 });

  const result = await terminateJellyfinSession(B, "k", "gone", "   ");
  assert.deepEqual(result, { ok: false, status: 404 });
  assert.equal(sent.length, 1, "blank reasons must not fire a DisplayMessage");
  assert.ok(sent[0].url.endsWith("/Sessions/gone/Playing/Stop"));
});

// ── getJellyfinAllUsers / getJellyfinUserCount ──────────────────────────────

test("all users (plain array): elevated header, email @-gate, IsAdministrator===true, IsDisabled===true, only explicit false disables downloads, rows missing Id/Name dropped", async () => {
  const B = nextBase();
  respond = () => okJson([
    { Id: "u1", Name: "alice", Email: "alice@example.com", Policy: { IsAdministrator: true, EnableContentDownloading: true } },
    // IsDisabled: the account exists but can't sign in — the user sync treats it
    // as departed (guardrail 6j).
    { Id: "u2", Name: "bob", Email: "not-an-email", Policy: { IsAdministrator: false, IsDisabled: true, EnableContentDownloading: false } },
    { Id: "u3", Name: "carol" },      // no Policy at all → Jellyfin defaults
    { Name: "no-id" },                // dropped
    { Id: "no-name" },                // dropped
  ]);

  const users = await getJellyfinAllUsers(B, "key-9");
  assert.equal(sent[0].url, `${B}/Users`);
  assert.equal(sent[0].headers.get("authorization"), adminAuthHeader("key-9"), "GET /Users requires elevation — the token header alone is not enough");
  assert.deepEqual(users, [
    { id: "u1", name: "alice", email: "alice@example.com", isAdmin: true, isDisabled: false, downloadsEnabled: true },
    { id: "u2", name: "bob", email: undefined, isAdmin: false, isDisabled: true, downloadsEnabled: false },
    { id: "u3", name: "carol", email: undefined, isAdmin: false, isDisabled: false, downloadsEnabled: true },
  ]);
  assert.equal(warns.length, 0);
});

test("all users: the Jellyfin 10.9 QueryResult {Items} wrapper parses too; zero users warns; non-2xx throws", async () => {
  const B = nextBase();
  respond = () => okJson({ Items: [{ Id: "u1", Name: "dave", Policy: {} }] });
  const users = await getJellyfinAllUsers(B, "k");
  assert.deepEqual(users, [{ id: "u1", name: "dave", email: undefined, isAdmin: false, isDisabled: false, downloadsEnabled: true }]);

  respond = () => okJson([]);
  assert.deepEqual(await getJellyfinAllUsers(B, "k"), []);
  assert.ok(
    warns.some((w) => w.includes("[jellyfin] getJellyfinAllUsers returned 0 users")),
    "an empty user list is a key-permission red flag and must warn",
  );

  respond = () => okJson({}, 401);
  await assert.rejects(() => getJellyfinAllUsers(B, "k"), /Jellyfin users: 401/);
});

test("user count handles the plain array, the {Items} wrapper, a malformed wrapper (null), and throws on non-2xx", async () => {
  const B = nextBase();
  respond = () => okJson([{ Id: "a" }, { Id: "b" }, { Id: "c" }]);
  assert.equal(await getJellyfinUserCount(B, "k"), 3);
  assert.equal(sent[0].url, `${B}/Users`);
  assert.equal(sent[0].headers.get("authorization"), adminAuthHeader("k"));

  respond = () => okJson({ Items: [{ Id: "a" }] });
  assert.equal(await getJellyfinUserCount(B, "k"), 1);

  respond = () => okJson({ Items: "corrupt" });
  assert.equal(await getJellyfinUserCount(B, "k"), null);

  respond = () => okJson([]);
  assert.equal(await getJellyfinUserCount(B, "k"), 0, "an empty list is a real 0");

  respond = () => okJson({}, 500);
  await assert.rejects(() => getJellyfinUserCount(B, "k"), /Jellyfin users: 500/);
});

// ── setJellyfinDownloadPolicy ───────────────────────────────────────────────

test("download policy is read-modify-write: GET /Users/{id}, then POST the FULL existing policy with only EnableContentDownloading changed", async () => {
  const B = nextBase();
  respond = (url) => {
    if (url === `${B}/Users/user%201`) {
      return okJson({ Id: "user 1", Policy: { IsAdministrator: false, EnableContentDownloading: true, RemoteClientBitrateLimit: 20 } });
    }
    if (url === `${B}/Users/user%201/Policy`) return new Response(null, { status: 204 });
    throw new Error(`unexpected fetch ${url}`);
  };

  await setJellyfinDownloadPolicy(B, "key-10", "user 1", false);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].method, "GET");
  assert.equal(sent[1].method, "POST");
  assert.equal(sent[1].url, `${B}/Users/user%201/Policy`);
  assert.equal(sent[1].headers.get("authorization"), adminAuthHeader("key-10"));
  assert.deepEqual(
    JSON.parse(sent[1].body!),
    { IsAdministrator: false, RemoteClientBitrateLimit: 20, EnableContentDownloading: false },
    "every other policy bit must survive the write — a partial policy POST would wipe user permissions",
  );
});

test("download policy failure contracts: a failed user read throws before any POST; a missing/empty Policy throws WITHOUT a destructive one-field POST", async () => {
  const B = nextBase();
  respond = () => okJson({}, 404);
  await assert.rejects(() => setJellyfinDownloadPolicy(B, "k", "ghost", true), /Jellyfin fetch user ghost: 404/);
  assert.equal(sent.length, 1, "a failed read must never be followed by a blind policy write");

  // A real Jellyfin user ALWAYS has a Policy; an absent/empty one means the read
  // was degraded (de-elevated key, truncating proxy). POST /Users/{id}/Policy
  // replaces the WHOLE policy, so writing just { EnableContentDownloading }
  // would reset IsAdministrator/EnabledFolders/every other bit to its C#
  // default. The sibling test above pins exactly that danger — so an empty
  // Policy must ABORT, never degrade to a one-field write.
  sent.length = 0;
  respond = (url) => {
    if (url.endsWith("/Policy")) return okJson({}, 400);
    return okJson({ Id: "u1" }); // user exists but exposes no Policy object
  };
  await assert.rejects(
    () => setJellyfinDownloadPolicy(B, "k", "u1", true),
    /returned no Policy — refusing to overwrite/,
  );
  assert.equal(sent.length, 1, "no Policy POST is attempted when the read exposed no policy");
});

// ── getJellyfinUserPlayedItems (the never-watched report's upstream evidence) ─
// Appended for src/lib/upstream-watch-data.ts. Pins the exact per-user query
// (GET /Items?userId= — never the [Obsolete] /Users/{userId}/Items, which is the
// same Jellyfin handler; see the source citation above the query — encoded
// user id, Filters, Fields, user data on, images off, a stable sort),
// sequential paging, parse-while-paging with the raw record count, and the
// AbortSignal stop (guardrail 41).

const { getJellyfinUserPlayedItems } = await import("../src/lib/jellyfin.ts");

test("getJellyfinUserPlayedItems: the exact per-user query, encoded user id, admin auth; parses movies/episodes and counts every record", async () => {
  const B = nextBase();
  respond = () => okJson({
    Items: [
      { Type: "Movie", Id: "m1", UserData: { PlayCount: 2, LastPlayedDate: "2025-04-01T00:00:00.0000000Z" } },
      { Type: "Episode", Id: "e1", SeriesId: "s1", ParentIndexNumber: 3, UserData: { PlayCount: 0 } },
      { Type: "Folder", Id: "f1" },
    ],
    TotalRecordCount: 3,
  });
  const res = await getJellyfinUserPlayedItems(`${B}/`, "key-uw", "user 1", "IsPlayed");
  assert.equal(sent.length, 1);
  assert.equal(
    sent[0].url,
    `${B}/Items?userId=user%201&Recursive=true&IncludeItemTypes=Movie,Episode&CollapseBoxSetItems=false&Filters=IsPlayed` +
      "&Fields=SeriesId,ParentIndexNumber&EnableUserData=true&EnableImages=false&SortBy=DateCreated,SortName&SortOrder=Ascending" +
      "&StartIndex=0&Limit=1000",
  );
  assert.equal(sent[0].headers.get("authorization"), adminAuthHeader("key-uw"));
  assert.equal(res.records, 3);
  assert.deepEqual(res.items.map((i) => [i.kind, i.itemKey, i.showKey, i.seasonNumber, i.playCount]), [
    ["movie", "m1", null, null, 2],
    ["episode", "e1", "s1", 3, 1],
  ]);

  sent.length = 0;
  respond = () => okJson({ Items: [], TotalRecordCount: 0 });
  await getJellyfinUserPlayedItems(B, "key-uw", "u2", "IsResumable");
  const second = new URL(sent[0].url);
  assert.equal(second.pathname, "/Items", "the non-legacy route, never /Users/{id}/Items");
  assert.equal(second.searchParams.get("userId"), "u2");
  assert.equal(second.searchParams.get("Filters"), "IsResumable");
});

test("getJellyfinUserPlayedItems pages sequentially by StartIndex until a short page", async () => {
  const B = nextBase();
  const page = (n: number, from: number) => Array.from({ length: n }, (_, i) => ({ Type: "Movie", Id: `m${from + i}` }));
  respond = (url) => {
    const start = Number(new URL(url).searchParams.get("StartIndex"));
    if (start === 0) return okJson({ Items: page(1000, 0), TotalRecordCount: 1500 });
    if (start === 1000) return okJson({ Items: page(500, 1000), TotalRecordCount: 1500 });
    throw new Error(`unexpected StartIndex ${start}`);
  };
  const res = await getJellyfinUserPlayedItems(B, "k", "u", "IsPlayed");
  assert.equal(sent.length, 2);
  assert.equal(res.items.length, 1500);
  assert.equal(res.records, 1500);
});

test("getJellyfinUserPlayedItems re-reads a list that SHRANK mid-walk (fewer records than page 0's total) and returns the complete second read", async () => {
  // Offset paging over a shrinking filter skips the item at the next page
  // boundary, and the walk still ends on a short page. 1001 promised, 1000 read.
  const B = nextBase();
  const page = (n: number, from: number) => Array.from({ length: n }, (_, i) => ({ Type: "Movie", Id: `m${from + i}` }));
  let walk = 0;
  respond = (url) => {
    const start = Number(new URL(url).searchParams.get("StartIndex"));
    if (start === 0) walk++;
    if (walk === 1) {
      if (start === 0) return okJson({ Items: page(1000, 0), TotalRecordCount: 1001 });
      return okJson({ Items: [], TotalRecordCount: 1000 }); // the skipped item shifted under the offset
    }
    if (start === 0) return okJson({ Items: page(1000, 0), TotalRecordCount: 1001 });
    if (start === 1000) return okJson({ Items: page(1, 1000), TotalRecordCount: 1001 });
    throw new Error(`unexpected StartIndex ${start}`);
  };
  const res = await getJellyfinUserPlayedItems(B, "k", "u", "IsPlayed");
  assert.equal(walk, 2, "a short walk is read again");
  assert.equal(res.records, 1001);
  assert.ok(res.items.some((i) => i.itemKey === "m1000"), "the item the first walk skipped is in the answer");
});

test("getJellyfinUserPlayedItems THROWS when the re-read is short too and the count MOVED — a list changing under the read must not become a healthy snapshot", async () => {
  const B = nextBase();
  const page = (n: number, from: number) => Array.from({ length: n }, (_, i) => ({ Type: "Movie", Id: `m${from + i}` }));
  let walk = 0;
  respond = (url) => {
    const start = Number(new URL(url).searchParams.get("StartIndex"));
    if (start === 0) walk++;
    const total = walk === 1 ? 1001 : 1003;
    if (start === 0) return okJson({ Items: page(1000, 0), TotalRecordCount: total });
    return okJson({ Items: [], TotalRecordCount: total });
  };
  await assert.rejects(() => getJellyfinUserPlayedItems(B, "k", "u", "IsResumable"), /IsResumable list changed while it was read/);
  assert.equal(walk, 2, "exactly one re-read, then the failure");
});

test("getJellyfinUserPlayedItems reads a CONSTANT shortfall as served (one warning) — a server that overcounts must not fail every refresh", async () => {
  const B = nextBase();
  let walk = 0;
  respond = (url) => {
    if (new URL(url).searchParams.get("StartIndex") === "0") walk++;
    return okJson({ Items: [{ Type: "Movie", Id: "m1" }], TotalRecordCount: 3 });
  };
  const res = await getJellyfinUserPlayedItems(B, "k", "u", "IsPlayed");
  assert.equal(walk, 2);
  assert.equal(res.records, 1);
  assert.ok(warns.some((w) => w.includes("[jellyfin] IsPlayed list for user u reports 3 item(s) but serves 1")));
});

test("getJellyfinUserPlayedItems stops paging when its AbortSignal fires and does nothing when already aborted (guardrail 41)", async () => {
  const B = nextBase();
  const controller = new AbortController();
  respond = () => {
    controller.abort();
    return okJson({ Items: Array.from({ length: 1000 }, (_, i) => ({ Type: "Movie", Id: `m${i}` })), TotalRecordCount: 5000 });
  };
  await getJellyfinUserPlayedItems(B, "k", "u", "IsPlayed", { signal: controller.signal });
  assert.equal(sent.length, 1, "no second page after the abort");

  sent.length = 0;
  const res = await getJellyfinUserPlayedItems(B, "k", "u", "IsPlayed", { signal: controller.signal });
  assert.equal(sent.length, 0);
  assert.deepEqual(res, { items: [], records: 0 });
});

// The library sync's own walks take the sync's lock (guardrail 41). Unlike the
// played-items walk they REJECT: a listing cut short must never be read as the
// whole library, because a full sync replaces the stored rows with it.
test("getJellyfinTmdbIds rejects at its next page once its AbortSignal fires, in one listing or one per library (guardrail 41)", async () => {
  for (const libraryIds of [undefined, new Set(["lib-a", "lib-b"])]) {
    const B = nextBase();
    const controller = new AbortController();
    sent.length = 0;
    respond = () => {
      controller.abort(new Error("lock lost"));
      return okJson({ Items: [{ Id: "m1", ProviderIds: { Tmdb: "11" } }], TotalRecordCount: 9000 });
    };
    await assert.rejects(() => getJellyfinTmdbIds(B, "k", "MOVIE", libraryIds, undefined, controller.signal), /lock lost/);
    assert.ok(sent.length >= 1, "precondition: the walk started");
    assert.ok(sent.every((r) => new URL(r.url).searchParams.get("StartIndex") === "0"), "no later page after the abort");

    sent.length = 0;
    await assert.rejects(() => getJellyfinTmdbIds(B, "k", "MOVIE", libraryIds, undefined, controller.signal), /lock lost/);
    assert.equal(sent.length, 0, "an already aborted walk asks for nothing");
  }
});

test("getJellyfinTVEpisodes and getJellyfinEpisodesForShow reject at the next page once their AbortSignal fires (guardrail 41)", async () => {
  const page = Array.from({ length: 1000 }, (_, i) => ({ SeriesId: "s1", ParentIndexNumber: 1, IndexNumber: i + 1 }));
  const walks: Array<(base: string, signal: AbortSignal) => Promise<unknown>> = [
    (base, signal) => getJellyfinTVEpisodes(base, "k", undefined, new Map([["s1", 1399]]), signal),
    (base, signal) => getJellyfinEpisodesForShow(base, "k", "s1", 1399, signal),
  ];
  for (const walk of walks) {
    const B = nextBase();
    const controller = new AbortController();
    sent.length = 0;
    respond = () => {
      controller.abort(new Error("lock lost"));
      return okJson({ Items: page, TotalRecordCount: 5000 });
    };
    await assert.rejects(() => walk(B, controller.signal), /lock lost/);
    assert.equal(sent.length, 1, "no second page after the abort");
  }
});

test("getJellyfinUserPlayedItems THROWS on a 4xx (no retry) — never an empty list the snapshot would trust", async () => {
  const B = nextBase();
  respond = () => okJson({}, 401);
  await assert.rejects(() => getJellyfinUserPlayedItems(B, "k", "u", "IsPlayed"), /Jellyfin fetch failed: 401/);
  assert.equal(sent.length, 1);
});

// ── listJellyfinMatchEntries (the library match check) ──────────────────────

test("listJellyfinMatchEntries lists every item ungrouped — copies and items with no Tmdb id included — once each across libraries", async () => {
  const B = nextBase();
  respond = (url) => {
    const u = new URL(url);
    assert.equal(u.searchParams.get("CollapseBoxSetItems"), "false", "a collection member must never hide behind its BoxSet (guardrail 37d)");
    assert.equal(u.searchParams.get("IncludeItemTypes"), "Movie");
    const both = [
      { Id: "a1", Type: "Movie", Name: "Ghost in the Shell", ProductionYear: 1995, Path: "/m/Ghost in the Shell (1995)/a.mkv", ProviderIds: { Tmdb: "9323", Imdb: "tt0113568" } },
      { Id: "b2", Type: "Movie", Name: "Ghost in the Shell", ProductionYear: 1995, Path: "/m/Ghost in the Shell (2017)/b.mkv", ProviderIds: { Tmdb: "9323" } },
    ];
    if (u.searchParams.get("ParentId") === "libA") return okJson({ Items: [...both, { Id: "c3", Type: "Movie", Name: "Left Holding Baby", Path: "/m/Left Holding Baby.mkv", ProviderIds: { Imdb: "tt1076827" } }], TotalRecordCount: 3 });
    if (u.searchParams.get("ParentId") === "libB") return okJson({ Items: [both[1], { Id: "box", Type: "BoxSet", Name: "A Collection" }], TotalRecordCount: 2 });
    throw new Error(`unexpected ${url}`);
  };
  const entries = await listJellyfinMatchEntries(B, "k", "remote", "MOVIE", new Set(["libA", "libB"]));
  assert.deepEqual(entries.map((e) => [e.itemKey, e.tmdbIds, e.imdbId, e.path]), [
    ["a1", [9323], "tt0113568", "/m/Ghost in the Shell (1995)/a.mkv"],
    ["b2", [9323], null, "/m/Ghost in the Shell (2017)/b.mkv"],
    ["c3", [], "tt1076827", "/m/Left Holding Baby.mkv"],
  ]);
  assert.ok(entries.every((e) => e.server === "jellyfin" && e.serverInstance === "remote" && e.mediaType === "MOVIE"));

  respond = () => okJson({ Items: [{ Id: "s1", Type: "Series", Name: "Doctor Who", Path: "/tv/Doctor Who (2005)", ProviderIds: { Tmdb: "57243", Tvdb: "78804" } }], TotalRecordCount: 1 });
  const series = await listJellyfinMatchEntries(B, "k", "", "TV");
  assert.equal(new URL(sent.at(-1)!.url).searchParams.get("IncludeItemTypes"), "Series");
  assert.deepEqual(series.map((e) => [e.itemKey, e.tmdbIds, e.tvdbId, e.mediaType]), [["s1", [57243], 78804, "TV"]]);
});

// ── watch sync: markJellyfinPlayed + getJellyfinEpisodeIds (watch-sync.ts) ──
// Routes read from Jellyfin's PlaystateController: UserPlayedItems/{id}?userId=
// (10.9+) first, the legacy Users/{uid}/PlayedItems/{id} (≤10.8, still on
// master as an [Obsolete] wrapper) on a 404/405. A 404 on BOTH is "missing".

const { markJellyfinPlayed, getJellyfinEpisodeIds, getJellyfinPlayedSince } = await import("../src/lib/jellyfin.ts");

test("markJellyfinPlayed: POSTs the 10.9+ route with the user, item and ISO datePlayed, admin auth; 2xx is marked (catches: wrong route/params, GET)", async () => {
  const B = nextBase();
  respond = () => okJson({ Played: true });
  const d = new Date("2025-03-04T05:06:07.000Z");
  assert.equal(await markJellyfinPlayed(`${B}/`, "key-ws", "user 1", "item/1", d), "marked");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, "POST");
  assert.equal(sent[0].url, `${B}/UserPlayedItems/item%2F1?userId=user%201&datePlayed=2025-03-04T05%3A06%3A07.000Z`);
  assert.equal(sent[0].headers.get("authorization"), adminAuthHeader("key-ws"));
});

test("markJellyfinPlayed: a 404 on the new route falls back to the legacy route (≤10.8); no date ⇒ no datePlayed param", async () => {
  const B = nextBase();
  respond = (url) => (url.includes("/UserPlayedItems/") ? new Response("", { status: 404 }) : okJson({}));
  assert.equal(await markJellyfinPlayed(B, "k", "u1", "i1", null), "marked");
  assert.deepEqual(sent.map((s) => s.url), [`${B}/UserPlayedItems/i1?userId=u1`, `${B}/Users/u1/PlayedItems/i1`]);
});

test("markJellyfinPlayed: 404 on BOTH routes is 'missing' (terminal); any other status throws without a URL leak in the caller's text", async () => {
  const B = nextBase();
  respond = () => new Response("", { status: 404 });
  assert.equal(await markJellyfinPlayed(B, "k", "u", "gone", null), "missing");
  sent.length = 0;
  respond = () => new Response("", { status: 500 });
  await assert.rejects(markJellyfinPlayed(B, "k", "u", "i", null), /status=500/);
  assert.equal(sent.length, 1, "a 500 on the new route is not a 'no such route' — no legacy retry");
});

test("getJellyfinPlayedSince: DatePlayed-desc query; a full read keeps undated items", async () => {
  const B = nextBase();
  respond = () => okJson({
    Items: [
      { Type: "Movie", Id: "m-new", UserData: { PlayCount: 1, LastPlayedDate: "2025-06-01T00:00:00.0000000Z" } },
      { Type: "Movie", Id: "m-undated", UserData: { PlayCount: 1 } },
    ],
    TotalRecordCount: 2,
  });
  const all = await getJellyfinPlayedSince(B, "k", "u");
  const q = new URL(sent[0].url);
  assert.equal(q.searchParams.get("SortBy"), "DatePlayed,SortName");
  assert.equal(q.searchParams.get("SortOrder"), "Descending");
  assert.deepEqual(all.map((i) => i.itemKey), ["m-new", "m-undated"]);
});

test("getJellyfinPlayedSince: an incremental read skips undated items and does not stop the walk on them", async () => {
  // The walk used to treat lastPlayedAt === null as "before the bound", so a
  // page that led with an undated row (or mixed one in) ended immediately and
  // dropped every newer dated play behind it. Plex's history reader never lets
  // an undated record end the walk; this must match.
  const B = nextBase();
  respond = () => okJson({
    Items: [
      { Type: "Movie", Id: "m-undated", UserData: { PlayCount: 1 } },
      { Type: "Movie", Id: "m-new", UserData: { PlayCount: 1, LastPlayedDate: "2025-06-01T00:00:00.0000000Z" } },
      { Type: "Movie", Id: "m-old", UserData: { PlayCount: 1, LastPlayedDate: "2025-01-01T00:00:00.0000000Z" } },
    ],
    TotalRecordCount: 3,
  });
  const since = new Date("2025-03-01T00:00:00.000Z");
  const items = await getJellyfinPlayedSince(B, "k", "u", { since });
  assert.deepEqual(items.map((i) => i.itemKey), ["m-new"], "undated skipped, newer kept, older ends the walk");
});

test("getJellyfinEpisodeIds: keeps each episode's Id, season (specials included) and a multi-episode IndexNumberEnd; drops malformed rows", async () => {
  const B = nextBase();
  respond = () => okJson({
    Items: [
      { Id: "e1", ParentIndexNumber: 1, IndexNumber: 1 },
      { Id: "e2", ParentIndexNumber: 1, IndexNumber: 2, IndexNumberEnd: 3 },
      { Id: "s0", ParentIndexNumber: 0, IndexNumber: 4 },
      { Id: "bad", ParentIndexNumber: 1 },
      { ParentIndexNumber: 1, IndexNumber: 9 },
      { Id: "e5", ParentIndexNumber: 2, IndexNumber: 5, IndexNumberEnd: 5 },
    ],
    TotalRecordCount: 6,
  });
  const eps = await getJellyfinEpisodeIds(B, "k", "series 1");
  assert.ok(sent[0].url.startsWith(`${B}/Items?ParentId=series%201&IncludeItemTypes=Episode&ExcludeLocationTypes=Virtual&Recursive=true&Fields=ParentIndexNumber,IndexNumber,IndexNumberEnd`));
  assert.deepEqual(eps, [
    { seasonNumber: 1, episodeNumber: 1, episodeNumberEnd: null, itemId: "e1" },
    { seasonNumber: 1, episodeNumber: 2, episodeNumberEnd: 3, itemId: "e2" },
    { seasonNumber: 0, episodeNumber: 4, episodeNumberEnd: null, itemId: "s0" },
    { seasonNumber: 2, episodeNumber: 5, episodeNumberEnd: null, itemId: "e5" },
  ]);
});

test("placeholder episodes (LocationType Virtual) are skipped by every episode reader, and never read as a shortfall", async () => {
  const listing = () => okJson({
    Items: [
      { Id: "e1", SeriesId: "s", ParentIndexNumber: 1, IndexNumber: 1, LocationType: "FileSystem" },
      { Id: "e2", SeriesId: "s", ParentIndexNumber: 1, IndexNumber: 2, LocationType: "Virtual" },
      { Id: "e3", SeriesId: "s", ParentIndexNumber: 1, IndexNumber: 3, LocationType: "Remote" }, // a .strm file
      { Id: "e4", SeriesId: "s", ParentIndexNumber: 1, IndexNumber: 4 },
    ],
    TotalRecordCount: 4,
  });
  const onDisk = [1, 3, 4];
  const B = nextBase();
  respond = listing;
  assert.deepEqual((await getJellyfinTVEpisodes(B, "k", undefined, new Map([["s", 7]]))).map((e) => e.episodeNumber), onDisk);
  assert.deepEqual((await getJellyfinEpisodesForShow(B, "k", "s", 7)).map((e) => e.episodeNumber), onDisk);
  assert.deepEqual((await getJellyfinEpisodeIds(B, "k", "s")).map((e) => e.episodeNumber), onDisk);
  assert.equal(sent.length, 3, "one read each: a skipped placeholder is not a short listing");
  assert.ok(sent.every((r) => r.url.includes("ExcludeLocationTypes=Virtual")));
});

test("getJellyfinEpisodeIds: a listing that serves fewer episodes than it counted is refused", async () => {
  const B = nextBase();
  respond = () => okJson({
    Items: [
      { Id: "e1", ParentIndexNumber: 1, IndexNumber: 1 },
      { Id: "e2", ParentIndexNumber: 1, IndexNumber: 2 },
    ],
    TotalRecordCount: 20,
  });
  await assert.rejects(() => getJellyfinEpisodeIds(B, "k", "series 1"), /episode listing came back short: 2 of 20/);
});

test("getJellyfinPlayedSince: a full read that serves fewer items than it counted is refused", async () => {
  const B = nextBase();
  respond = () => okJson({
    Items: [
      { Type: "Movie", Id: "m-new", UserData: { PlayCount: 1, LastPlayedDate: "2025-06-01T00:00:00.0000000Z" } },
    ],
    TotalRecordCount: 20,
  });
  await assert.rejects(() => getJellyfinPlayedSince(B, "k", "u"), /played list came back short: 1 of 20/);
});

// ── payload checks, resolution, paging limits ───────────────────────────────

test("sessions: the resolution label reads the stream's width too — a scope film is labelled by its class, not its short height", async () => {
  const { jellyfinResolutionLabel } = await import("../src/lib/jellyfin-sessions.ts");
  assert.equal(jellyfinResolutionLabel(1920, 800), "1080p", "1080p scope (2.40:1)");
  assert.equal(jellyfinResolutionLabel(3840, 1600), "4K", "4K scope");
  assert.equal(jellyfinResolutionLabel(1280, 536), "720p", "720p scope");
  assert.equal(jellyfinResolutionLabel(1440, 1080), "1080p", "4:3 1080p by height");
  assert.equal(jellyfinResolutionLabel(720, 480), "480p");
  assert.equal(jellyfinResolutionLabel(undefined, 468), "468p");
  assert.equal(jellyfinResolutionLabel(undefined, undefined), undefined);

  const B = nextBase();
  respond = () => okJson([{
    Id: "s1", UserId: "u", UserName: "u",
    NowPlayingItem: { Id: "m", Name: "Scope", Type: "Movie", MediaStreams: [{ Type: "Video", Codec: "hevc", Width: 3840, Height: 1600 }] },
  }]);
  const [s] = await getJellyfinSessions(B, "k");
  assert.equal(s.resolution, "4K");
});

test("sessions: an answer that is not an array is a failed read, never 'nothing is playing'; an odd field degrades without hiding the session", async () => {
  const B = nextBase();
  respond = () => okJson({ Items: [] });
  await assert.rejects(() => getJellyfinSessions(B, "k"), /Jellyfin sessions: unexpected response/);

  respond = () => okJson([
    null,
    { Id: "s1", UserId: "u", NowPlayingItem: { Id: "i1", Name: 7, RunTimeTicks: "long", MediaStreams: "none", ProviderIds: { Tmdb: "550", Imdb: null } }, PlayState: { PositionTicks: 5 } },
  ]);
  const sessions = await getJellyfinSessions(B, "k");
  assert.equal(sessions.length, 1, "the null entry is skipped; the odd session is kept");
  assert.equal(sessions[0].itemId, "i1");
  assert.equal(sessions[0].title, "", "a non-string Name reads as absent");
  assert.equal(sessions[0].durationTicks, 0);
  assert.equal(sessions[0].positionTicks, 5);
  assert.deepEqual(sessions[0].providerIds, { Tmdb: "550" }, "a null provider never costs the session its Tmdb id");
});

test("library walk: a 2xx page that is not a QueryResult fails at once (not retried), never reads as an empty library", async () => {
  const B = nextBase();
  respond = () => okJson([{ Id: "m1" }]);
  await assert.rejects(() => getJellyfinTmdbIds(B, "k", "MOVIE"), /unexpected body at StartIndex=0/);
  assert.equal(sent.length, 1, "the same answer would come back on every try");

  sent.length = 0;
  respond = () => okJson({ Items: "corrupt", TotalRecordCount: 1 });
  await assert.rejects(() => getJellyfinTmdbIds(B, "k", "MOVIE"), /unexpected body/);
  assert.equal(sent.length, 1);
});

test("library walk: an odd field costs the field, not the title; Tmdb ids are digits in INT4 range; an unparseable DateCreated is no date", async () => {
  const B = nextBase();
  respond = () => okJson({
    Items: [
      { Id: "a", ProviderIds: { Tmdb: "550", Imdb: null }, Name: 7, ProductionYear: "1999", DateCreated: "not a date" },
      { Id: "b", ProviderIds: { Tmdb: "551abc" } },
      { Id: "c", ProviderIds: { Tmdb: "2147483648" } },
      { Id: "d", ProviderIds: { Tmdb: "0" } },
      { Id: "e", ProviderIds: { Tmdb: " 552 " }, DateCreated: "2024-01-01T00:00:00.000Z" },
    ],
    TotalRecordCount: 5,
  });
  const items = await getJellyfinTmdbIds(B, "k", "MOVIE");
  assert.deepEqual([...items.keys()].sort((x, y) => x - y), [550, 552]);
  assert.equal(items.get(550)!.title, null, "a non-string Name reads as absent");
  assert.equal(items.get(550)!.year, "1999", "a numeric-string year still reads");
  assert.equal(items.get(550)!.addedAt, null, "an Invalid Date is never stored as addedAt");
});

test("duplicates: a copy with an unparseable DateCreated never displaces a dated one", async () => {
  const B = nextBase();
  respond = () => okJson({
    Items: [
      // The garbled copy arrives first: an Invalid Date compared as NaN and kept it.
      { Id: "z", ProviderIds: { Tmdb: "77" }, Name: "Garbled", DateCreated: "2024-13-45" },
      { Id: "a", ProviderIds: { Tmdb: "77" }, Name: "Dated", DateCreated: "2024-01-01T00:00:00.000Z" },
    ],
    TotalRecordCount: 2,
  });
  const items = await getJellyfinTmdbIds(B, "k", "MOVIE");
  assert.equal(items.get(77)!.title, "Dated");
  assert.deepEqual(items.get(77)!.duplicateItemIds, ["z"]);
});

test("paging: a shortfall the last read settled on is read once on the next sync, not twice; a changed one is read again", async () => {
  const B = nextBase();
  let walks = 0;
  let total = 10_000;
  respond = (url) => {
    const params = new URL(url).searchParams;
    const start = Number(params.get("StartIndex"));
    if (start === 0) walks++;
    // Counts one more item than it ever serves.
    const Items = Array.from({ length: Math.max(0, Math.min(5000, total - 1 - start)) }, (_, i) => ({ Id: `s${start + i}`, ProviderIds: { Tmdb: String(start + i + 1) } }));
    return okJson({ Items, TotalRecordCount: total });
  };
  await getJellyfinTmdbIds(B, "k", "MOVIE");
  assert.equal(walks, 2, "the first sync checks the shortfall with a second read");
  walks = 0;
  const again = await getJellyfinTmdbIds(B, "k", "MOVIE");
  assert.equal(walks, 1, "the same shortfall is not read twice again");
  assert.equal(again.size, 9_999);
  walks = 0;
  total = 10_001;
  await getJellyfinTmdbIds(B, "k", "MOVIE");
  assert.equal(walks, 2, "a different shortfall is checked again");
});

test("getJellyfinUserPlayedItems: a constant shortfall the last read settled on is read once on the next refresh", async () => {
  const B = nextBase();
  let walk = 0;
  respond = (url) => {
    if (new URL(url).searchParams.get("StartIndex") === "0") walk++;
    return okJson({ Items: [{ Type: "Movie", Id: "m1" }], TotalRecordCount: 3 });
  };
  await getJellyfinUserPlayedItems(B, "k", "u", "IsPlayed");
  assert.equal(walk, 2);
  walk = 0;
  const res = await getJellyfinUserPlayedItems(B, "k", "u", "IsPlayed");
  assert.equal(walk, 1);
  assert.equal(res.records, 1);
});

test("library scoping: one library's failure stops its siblings — a sibling waiting out a retry backoff sends nothing more", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const B = nextBase();
  respond = (url) => {
    const parent = new URL(url).searchParams.get("ParentId");
    if (parent === "libA") return okJson({ error: "revoked" }, 401);
    return okJson({ error: "busy" }, 503);
  };
  await assert.rejects(() => getJellyfinTmdbIds(B, "k", "MOVIE", new Set(["libA", "libB"])), /401/);
  await flush();
  for (const ms of [2_000, 4_000, 6_000]) { t.mock.timers.tick(ms); await flush(); }
  const libB = sent.filter((s) => new URL(s.url).searchParams.get("ParentId") === "libB");
  assert.equal(libB.length, 1, "the sibling's retry never went out after the failure");
  assert.deepEqual(warns.filter((w) => w.includes("[jellyfin] retry")), []);
});

test("library scoping: every library's pages share one budget — never more than three requests in flight", async () => {
  const B = nextBase();
  let inFlight = 0;
  let peak = 0;
  respond = async (url) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((r) => setImmediate(r));
    inFlight--;
    const parent = new URL(url).searchParams.get("ParentId")!;
    const params = new URL(url).searchParams;
    const start = Number(params.get("StartIndex"));
    const Items = Array.from({ length: Math.min(5000, 15_000 - start) }, (_, i) => ({ Id: `${parent}-${start + i}`, ProviderIds: { Tmdb: String(start + i + 1) } }));
    return okJson({ Items, TotalRecordCount: 15_000 });
  };
  await getJellyfinTmdbIds(B, "k", "MOVIE", new Set(["libA", "libB", "libC"]));
  assert.equal(sent.length, 9, "three pages from each of three libraries");
  assert.ok(peak <= 3, `peak ${peak} requests in flight`);
});

test("users: an answer that is neither a list nor a QueryResult is a failed fetch, never 'no users'", async () => {
  const B = nextBase();
  respond = () => okJson({});
  await assert.rejects(() => getJellyfinAllUsers(B, "k"), /unexpected response shape/);
  respond = () => okJson({ Items: "corrupt" });
  await assert.rejects(() => getJellyfinAllUsers(B, "k"), /unexpected response shape/);
  assert.equal(await getJellyfinUserCount(B, "k"), null, "an unreadable list is no count, never 0 users");
});

test("getJellyfinUserStates: a reply without Items is a failed read, never 'every item is gone'", async () => {
  const { getJellyfinUserStates } = await import("../src/lib/jellyfin.ts");
  const B = nextBase();
  respond = () => okJson({});
  await assert.rejects(() => getJellyfinUserStates(B, "k", "u", ["a1"]), /Jellyfin item read failed: unexpected response/);
});
