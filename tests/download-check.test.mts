// Unit tests for the 90s "did the approval actually start downloading?" follow-up
// (src/lib/download-check.ts) — the body that used to be duplicated across the web
// PATCH approve path and the Discord /request auto-approve path, and that the
// Discord admin-approve BUTTON never scheduled at all (it armed pendingNotifyAt and
// stopped there, so the ping only arrived on the next sync tick).
//
// The contracts pinned here:
//   - STATUS RE-READ GATES EVERYTHING: a row that moved off APPROVED (or was
//     deleted) between scheduling and firing produces zero writes, zero upstream
//     calls and zero notifications. This is the only thing standing between an
//     arr-push rollback and a "your download is pending" DM about a request that
//     is PENDING again — every caller schedules unconditionally and relies on it.
//   - TRI-STATE DOWNLOADING CHECK: only a confirmed `false` proceeds. `true`
//     (downloading) and `null` (queue unreadable) both return with pendingNotifyAt
//     LEFT ARMED so the orchestrator backstop re-checks on a later tick. Clearing
//     it on `null` would silently drop the follow-up for the whole outage.
//   - pendingNotifyAt IS CLEARED BEFORE NOTIFYING. This is the half the Discord
//     copy was missing: leaving it armed means the orchestrator's overdue sweep
//     fires the SAME notification again on the next tick — a duplicate DM.
//   - GUARDRAIL 33 (CONSUME, DON'T DEFER): a deactivated requester still gets
//     pendingNotifyAt cleared and the DM dropped, so re-enabling an account never
//     replays a backlog of stale "download pending" messages. Copied from the
//     orchestrator's disabledRequesters short-circuit; the Discord copy lacked it.
//   - RELEASE SPLIT: an unreleased title notifies "awaiting release" with the
//     SOONEST date, sorted CHRONOLOGICALLY — a bare .sort() is string ordering and
//     picks the later date the moment Radarr returns one offset date and one in Z.
//   - DRIFT PINS: the admin-approve button schedules, and the check body has no
//     third copy outside this module.
//
// No DB or network: prisma.mediaRequest/user/setting/tmdbCache are shadowed
// in-memory (tests/_helpers.mts), globalThis.fetch is scripted, and dns.lookup is
// stubbed so safe-fetch's SSRF resolver never issues a real lookup. Dynamic imports
// keep the stubs ahead of the module graph (the discord-notify.test pattern).
import { test, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Pinned BEFORE any Date is formatted: notifyUserAwaitingRelease renders the
// release date with toLocaleDateString, so the chronological-sort assertion below
// is only deterministic once the runner's local zone is fixed.
process.env.TZ = "UTC";

process.env.NEXTAUTH_SECRET ??= "unit-test-session-secret-0123456789abcdef";
process.env.TOKEN_ENCRYPTION_KEY ??= "ab".repeat(32); // prisma.ts pulls in token-crypto
process.env.DATABASE_URL ??= "postgresql://unit:unit@127.0.0.1:9/never_connects";
// tmdbAuth() reads this at call time; tests that need getMovieReleaseInfo to run
// set it and pre-seed the TmdbCache row, so no test ever reaches api.themoviedb.org.
delete process.env.TMDB_READ_TOKEN;

const REPO = new URL("..", import.meta.url).pathname;

// ── DNS stub (safe-fetch resolves the arr/discord host before fetching) ─────
// A PUBLIC address: discord-notify goes through safeFetchTrusted (allowPrivate
// false, so a private answer would be rejected as SSRF), while arr's
// safeFetchAdminConfigured merely *also* permits private ones.
const fakeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;
if ((dns as { lookup: unknown }).lookup !== fakeLookup) {
  throw new Error("could not stub dns.lookup — aborting before a real DNS query can leave the process");
}

// ── console capture ─────────────────────────────────────────────────────────
const errors: string[] = [];
console.warn = () => {};
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

// ── scripted fetch ──────────────────────────────────────────────────────────
type SentRequest = { url: string; body: Record<string, unknown> | undefined };
const sent: SentRequest[] = [];
const okJson = (data: unknown) =>
  new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
let respond: (url: string) => Response | Promise<Response> = () => okJson({});

// Records the interleaving of the pendingNotifyAt clear ("clear") and the outbound
// DM ("notify") so their ORDER can be asserted, not just their occurrence.
const order: string[] = [];

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const raw = init?.body;
  sent.push({ url, body: typeof raw === "string" && raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : undefined });
  if (url.startsWith("https://discord.com/")) order.push("notify");
  return respond(url);
}) as typeof fetch;

// Dynamic imports so the stubs above genuinely precede the module-graph load.
const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel } = await import("./_helpers.mts");
const { invalidateFeatureFlagCache } = await import("../src/lib/features.ts");
const { DOWNLOAD_CHECK_DELAY_MS, runDownloadCheck, scheduleDownloadCheck, scheduleDownloadChecks, movieReleaseStatus } =
  await import("../src/lib/download-check.ts");

// ── prisma stubs ────────────────────────────────────────────────────────────
// One Setting map serves the feature-flag read, the arr getCfg read and the
// discord config read. Absent rows read as "unconfigured"; the discord flag
// defaults ON, so the DISCORD_CFG block alone makes a user notifiable.
const settings = new Map<string, string>();
shadowPrismaModel(prisma, "setting", {
  findMany: async (args: { where?: { key?: { in?: string[] } } }) => {
    const keys = args.where?.key?.in ?? [...settings.keys()];
    return keys.filter((k) => settings.has(k)).map((k) => ({ key: k, value: settings.get(k)! }));
  },
  findUnique: async (args: { where: { key: string } }) => {
    const v = settings.get(args.where.key);
    return v === undefined ? null : { key: args.where.key, value: v };
  },
});

let requestRow: { status: string; requestedBy?: string } | null = null;
// Request ids whose pendingNotifyAt-clear updateMany returns count 0 — i.e. the
// row was deleted mid-check. runDownloadCheck must abort before notifying.
const deletedRowIds = new Set<string>();
// Request ids whose pendingNotifyAt is ALREADY null — consumed by an earlier
// job or the orchestrator sweep, or cleared by an ARR-push rollback. The clear
// is a compare-and-swap (`pendingNotifyAt: { not: null }`), so it must read
// count 0 here; an id-only predicate would read 1 and DM a second time.
const consumedRowIds = new Set<string>();
// Per-id overrides for the multi-target sweep tests; unset ids fall back to requestRow.
const requestRowById = new Map<string, { status: string; requestedBy?: string } | null>();
let throwForRequestId: string | null = null;
const requestUpdates: Array<Record<string, unknown>> = [];
const requestUpdateIds: string[] = [];
const requestUpdateWheres: Array<Record<string, unknown>> = [];
// When set, the row's owner as the pendingNotifyAt clear sees it (a merge that
// landed after the status re-read).
let ownerAtClear: string | null = null;
shadowPrismaModel(prisma, "mediaRequest", {
  findUnique: async (args: { where: { id: string } }) => {
    if (throwForRequestId !== null && args.where.id === throwForRequestId) {
      throw new Error("simulated transient DB failure");
    }
    const row = requestRowById.has(args.where.id) ? requestRowById.get(args.where.id)! : requestRow;
    // A real row always has an owner; fixtures that name none belong to user-1.
    return row ? { requestedBy: "user-1", ...row } : null;
  },
  update: async (args: { where: { id: string }; data: Record<string, unknown> }) => {
    order.push("clear");
    requestUpdates.push(args.data);
    requestUpdateIds.push(args.where.id);
    return { id: args.where.id, ...args.data };
  },
  // runDownloadCheck clears pendingNotifyAt via updateMany (not update) so a
  // request deleted mid-check no-ops instead of throwing P2025. A deleted row
  // returns count 0 (see deletedRowIds), which must ABORT before the notify.
  updateMany: async (args: { where: { id: string; requestedBy?: string; pendingNotifyAt?: { not: null } }; data: Record<string, unknown> }) => {
    order.push("clear");
    requestUpdates.push(args.data);
    requestUpdateIds.push(args.where.id);
    requestUpdateWheres.push(args.where);
    if (deletedRowIds.has(args.where.id)) return { count: 0 };
    // Models the owner predicate: a request that changed hands since the read.
    if (args.where.requestedBy !== undefined && ownerAtClear !== null && args.where.requestedBy !== ownerAtClear) return { count: 0 };
    // Models the `pendingNotifyAt: { not: null }` CAS: an already-consumed row
    // matches only when the predicate is absent (the id-only shape the fix removed).
    if (args.where.pendingNotifyAt !== undefined && consumedRowIds.has(args.where.id)) return { count: 0 };
    if ("pendingNotifyAt" in args.data && args.data.pendingNotifyAt === null) consumedRowIds.add(args.where.id);
    return { count: 1 };
  },
});

let requesterDeactivatedAt: Date | null = null;
let requesterDiscordId: string | null = null;
// Accounts hard-deleted (a Discord shadow merged away): their reads answer null.
const goneUserIds = new Set<string>();
const userReads: string[] = [];
shadowPrismaModel(prisma, "user", {
  // Serves BOTH readers: runDownloadCheck selects deactivatedAt, discord-notify's
  // notifyUser selects discordId + the notifyOn* prefs. Dispatch on the select so
  // one stub can answer both.
  findUnique: async (args: { where?: { id?: string }; select?: Record<string, boolean> }) => {
    if (args.where?.id) userReads.push(args.where.id);
    if (args.where?.id && goneUserIds.has(args.where.id)) return null;
    // discord-notify's notifyUser ALSO selects deactivatedAt now (guardrail 33 at the
    // single-user chokepoint), so key the narrow reply on "no discordId asked for".
    if (args.select?.deactivatedAt && !args.select?.discordId) return { deactivatedAt: requesterDeactivatedAt };
    return {
      deactivatedAt: requesterDeactivatedAt,
      discordId: requesterDiscordId,
      notifyOnApproved: true,
      notifyOnAvailable: true,
      notifyOnDeclined: true,
      notifyOnIssue: true,
    };
  },
});

const tmdbCacheRows = new Map<string, string>();
shadowPrismaModel(prisma, "tmdbCache", {
  findUnique: async (args: { where: { key: string } }) => {
    const data = tmdbCacheRows.get(args.where.key);
    // expiresAt far in the future — these rows are pre-seeded fixtures, never stale.
    return data === undefined ? null : { key: args.where.key, data, expiresAt: new Date(Date.now() + 86_400_000) };
  },
  deleteMany: async () => ({ count: 0 }),
  upsert: async () => ({}),
});

const DID = "111111111111111111";
const DISCORD_CFG = { discordBotToken: "test-bot-token", discordNotifyChannelId: "444444444444444444" };

// Unique arr URL per test: arr.ts memoizes the queue set in a module-level cache
// keyed on `radarr::${cfg.url}` / `sonarr::${cfg.url}`, which would otherwise leak
// one test's queue contents into the next.
let urlSeq = 0;
const nextArrUrl = () => `http://arr-${++urlSeq}.test:7878`;

const target = (over: Partial<Parameters<typeof runDownloadCheck>[0]> = {}) => ({
  requestId: "req-1",
  tmdbId: 603,
  mediaType: "MOVIE" as const,
  arrInstance: "",
  requestedBy: "user-1",
  title: "The Matrix",
  ...over,
});

// Discord posts land on discord.com; arr traffic does not. Splitting them keeps
// "was the user notified?" from being confused with "did we poll the queue?".
const discordPosts = () => sent.filter((s) => s.url.startsWith("https://discord.com/"));

beforeEach(() => {
  settings.clear();
  invalidateFeatureFlagCache(); // the 10s flag cache must not leak across tests
  tmdbCacheRows.clear();
  sent.length = 0;
  errors.length = 0;
  order.length = 0;
  requestUpdates.length = 0;
  requestUpdateIds.length = 0;
  requestUpdateWheres.length = 0;
  requestRowById.clear();
  deletedRowIds.clear();
  consumedRowIds.clear();
  throwForRequestId = null;
  ownerAtClear = null;
  goneUserIds.clear();
  userReads.length = 0;
  requestRow = { status: "APPROVED" };
  requesterDeactivatedAt = null;
  requesterDiscordId = DID;
  respond = () => okJson({});
  delete process.env.TMDB_READ_TOKEN;
});

// ── the status re-read is the only rollback guard ───────────────────────────

test("a row no longer APPROVED short-circuits: no write, no upstream call, no notify", async () => {
  setSettings({ ...DISCORD_CFG, radarrUrl: nextArrUrl(), radarrApiKey: "k" });

  for (const status of ["PENDING", "DECLINED", "AVAILABLE"]) {
    requestRow = { status };
    await runDownloadCheck(target());
  }

  assert.deepEqual(requestUpdates, [], "a rolled-back/declined request must never have pendingNotifyAt touched");
  assert.equal(sent.length, 0, "the status gate must precede every network call");
});

test("a deleted row (findUnique → null) short-circuits the same way", async () => {
  setSettings({ ...DISCORD_CFG, radarrUrl: nextArrUrl(), radarrApiKey: "k" });
  requestRow = null;

  await runDownloadCheck(target());

  assert.deepEqual(requestUpdates, []);
  assert.equal(sent.length, 0);
});

// ── the tri-state downloading check ─────────────────────────────────────────

test("downloading === true: pendingNotifyAt stays armed and nobody is notified", async () => {
  setSettings({ ...DISCORD_CFG, radarrUrl: nextArrUrl(), radarrApiKey: "k" });
  respond = () => okJson({ records: [{ movie: { tmdbId: 603 } }], totalRecords: 1 });

  await runDownloadCheck(target());

  assert.deepEqual(requestUpdates, [], "a healthy download must not consume the backstop");
  assert.equal(discordPosts().length, 0);
});

test("downloading === null (queue unreadable): backstop LEFT armed for a later tick", async () => {
  setSettings({ ...DISCORD_CFG, radarrUrl: nextArrUrl(), radarrApiKey: "k" });
  respond = () => new Response("upstream exploded", { status: 500 });

  await runDownloadCheck(target());

  assert.deepEqual(requestUpdates, [], "an unreadable queue is not a confirmed 'not downloading'");
  assert.equal(discordPosts().length, 0, "an indeterminate queue must never produce a 'download pending' DM");
});

test("consumeWhenDownloading (the orchestrator sweep): a confirmed download CAS-consumes the backstop, no DM", async () => {
  setSettings({ ...DISCORD_CFG, radarrUrl: nextArrUrl(), radarrApiKey: "k" });
  respond = () => okJson({ records: [{ movie: { tmdbId: 603 } }], totalRecords: 1 });

  await runDownloadCheck(target(), { consumeWhenDownloading: true });

  assert.deepEqual(requestUpdateWheres, [{ id: target().requestId, status: "APPROVED", pendingNotifyAt: { not: null } }],
    "the sweep is the last follow-up — a healthy download retires the backstop, with a CAS, not a blind write");
  assert.equal(discordPosts().length, 0);
});

test("consumeWhenDownloading never consumes on an UNREADABLE queue", async () => {
  setSettings({ ...DISCORD_CFG, radarrUrl: nextArrUrl(), radarrApiKey: "k" });
  respond = () => new Response("upstream exploded", { status: 500 });

  await runDownloadCheck(target(), { consumeWhenDownloading: true });

  assert.deepEqual(requestUpdates, [], "null is not a confirmed download — a later tick must re-check");
  assert.equal(discordPosts().length, 0);
});

// ── the confirmed-not-downloading path ──────────────────────────────────────

test("not downloading + released: clears pendingNotifyAt, then DMs 'Download Pending'", async () => {
  // No radarr config ⇒ isMovieDownloadingInRadarr returns a confirmed false, and
  // no TMDB token ⇒ getMovieReleaseInfo returns null ⇒ treated as released.
  setSettings(DISCORD_CFG);

  await runDownloadCheck(target());

  assert.deepEqual(requestUpdates, [{ pendingNotifyAt: null }],
    "pendingNotifyAt must be cleared — leaving it armed makes the orchestrator sweep send a DUPLICATE DM next tick");
  const posts = discordPosts();
  assert.equal(posts.length, 1);
  const embed = (posts[0].body?.embeds as Array<{ title: string }>)[0];
  assert.match(embed.title, /Download Pending — The Matrix/);
});

test("the pendingNotifyAt clear happens BEFORE the notify, not after", async () => {
  setSettings(DISCORD_CFG);

  await runDownloadCheck(target());

  // A DM that lands while the row still carries an elapsed pendingNotifyAt is
  // exactly the duplicate the orchestrator sweep would re-send.
  assert.deepEqual(order, ["clear", "notify"]);
});

test("a request deleted mid-check (clear returns count 0) aborts BEFORE any DM", async () => {
  // The pendingNotifyAt clear is updateMany, so a row an admin deleted during
  // the queue polls no-ops (count 0) instead of throwing — but execution must
  // then abort, or the requester gets a 'download pending' DM for a request
  // that no longer exists (the regression the bare-update P2025 throw hid).
  setSettings(DISCORD_CFG);
  deletedRowIds.add(target().requestId);

  await runDownloadCheck(target());

  assert.deepEqual(requestUpdates, [{ pendingNotifyAt: null }], "the clear was still attempted");
  assert.equal(discordPosts().length, 0, "a vanished request must not be DMed");
});

// ── the clear is a CONSUME, not a blind write ───────────────────────────────

test("the pendingNotifyAt clear carries a `{ not: null }` CAS predicate, not just the id", async () => {
  setSettings(DISCORD_CFG);

  await runDownloadCheck(target());

  assert.deepEqual(requestUpdateWheres, [{ id: target().requestId, status: "APPROVED", requestedBy: "user-1", pendingNotifyAt: { not: null } }],
    "an id-only predicate reads count 1 for a row whose backstop was already consumed, so every " +
    "overlapping job (rollback + re-approve inside 90s, or a job racing the sync sweep) DMs again");
});

test("an APPROVED row whose backstop is ALREADY consumed (pendingNotifyAt null) is not DMed", async () => {
  // The shape a rolled-back-then-re-approved row leaves behind once the first
  // job has fired: still APPROVED, ARR queue still empty, pendingNotifyAt null.
  setSettings(DISCORD_CFG);
  consumedRowIds.add(target().requestId);

  await runDownloadCheck(target());

  assert.equal(requestUpdateWheres.length, 1, "the CAS clear was still attempted");
  assert.equal(discordPosts().length, 0, "a consumed backstop must not produce a second 'Download Pending' DM");
});

test("two overlapping jobs for ONE row DM exactly once — the second consume reads count 0", async () => {
  // Reproduces the duplicate: approve → ARR push fails → rollback (job A still
  // queued under the old unconditional schedule) → admin re-approves inside the
  // 90s window (job B queued, pendingNotifyAt re-armed). Both fire against an
  // APPROVED row with an empty ARR queue.
  setSettings(DISCORD_CFG);

  await runDownloadCheck(target());
  await runDownloadCheck(target());

  assert.equal(requestUpdateWheres.length, 2, "both jobs reach the clear");
  assert.equal(discordPosts().length, 1, "the second job must find the backstop already consumed and stay silent");
});

// ── guardrail 33 ────────────────────────────────────────────────────────────

test("a request merged to another account since it was queued DMs its CURRENT owner, not the captured one", async () => {
  setSettings(DISCORD_CFG);
  // Queued for a Discord shadow account; a /link moved the request to the web
  // account and deleted the shadow row inside the 90 s window.
  requestRow = { status: "APPROVED", requestedBy: "web-1" };
  goneUserIds.add("shadow-1");

  await runDownloadCheck(target({ requestedBy: "shadow-1" }));

  assert.equal(discordPosts().length, 1, "the now-linked owner gets the notice");
  assert.ok(!userReads.includes("shadow-1"), "the deleted shadow account is never read");
  assert.equal(requestUpdateWheres[0].requestedBy, "web-1", "the clear is scoped to the owner just read");
});

test("an owner change between the re-read and the clear leaves the backstop armed for the sweep — no DM", async () => {
  setSettings(DISCORD_CFG);
  requestRow = { status: "APPROVED", requestedBy: "shadow-1" };
  ownerAtClear = "web-1";

  await runDownloadCheck(target({ requestedBy: "shadow-1" }));

  assert.equal(discordPosts().length, 0);
  assert.ok(!consumedRowIds.has("req-1"), "pendingNotifyAt is not consumed");
});

test("guardrail 33: a deactivated requester CONSUMES the backstop — cleared, but no DM", async () => {
  setSettings(DISCORD_CFG);
  requesterDeactivatedAt = new Date("2026-01-01T00:00:00Z");

  await runDownloadCheck(target());

  assert.deepEqual(requestUpdates, [{ pendingNotifyAt: null }],
    "deferring instead of consuming would replay a stale backlog when the account is re-enabled");
  assert.equal(discordPosts().length, 0, "a disabled account keeps a live Discord link — it must not be DMed");
});

// ── the release split ───────────────────────────────────────────────────────

test("TV with a future firstAired: 'Awaiting Release' carrying that date", async () => {
  const url = nextArrUrl();
  setSettings({ ...DISCORD_CFG, sonarrUrl: url, sonarrApiKey: "k" });
  const firstAired = new Date(Date.now() + 30 * 86_400_000).toISOString();
  respond = (u) => {
    if (u.includes("/api/v3/series/lookup")) return okJson([{ tmdbId: 1399, tvdbId: 121361, firstAired }]);
    if (u.includes("/api/v3/queue")) return okJson({ records: [], totalRecords: 0 });
    return okJson({});
  };

  await runDownloadCheck(target({ mediaType: "TV", tmdbId: 1399, title: "Game of Thrones" }));

  assert.deepEqual(requestUpdates, [{ pendingNotifyAt: null }]);
  const embed = (discordPosts()[0].body?.embeds as Array<{ title: string; description: string }>)[0];
  assert.match(embed.title, /Awaiting Release — Game of Thrones/);
  assert.match(embed.description, /Expected around/);
});

test("TV already aired: falls through to 'Download Pending', not 'Awaiting Release'", async () => {
  const url = nextArrUrl();
  setSettings({ ...DISCORD_CFG, sonarrUrl: url, sonarrApiKey: "k" });
  respond = (u) => {
    if (u.includes("/api/v3/series/lookup")) return okJson([{ tmdbId: 1399, tvdbId: 121361, firstAired: "2011-04-17T00:00:00Z" }]);
    if (u.includes("/api/v3/queue")) return okJson({ records: [], totalRecords: 0 });
    return okJson({});
  };

  await runDownloadCheck(target({ mediaType: "TV", tmdbId: 1399, title: "Game of Thrones" }));

  const embed = (discordPosts()[0].body?.embeds as Array<{ title: string }>)[0];
  assert.match(embed.title, /Download Pending/);
});

test("movie awaiting release picks the soonest date CHRONOLOGICALLY, not lexicographically", async () => {
  setSettings(DISCORD_CFG);
  process.env.TMDB_READ_TOKEN = "unit-test-tmdb-token";
  // Both dates are in the future, and the two orderings DISAGREE:
  //   digital  "2030-06-11T08:00:00+14:00" = 2030-06-10T18:00Z  ← earlier instant
  //   physical "2030-06-11T00:00:00Z"      = 2030-06-11T00:00Z  ← later instant
  // Lexicographically "…T00:00:00Z" < "…T08:00:00+14:00", so a bare .sort() names
  // the LATER release as "soonest". The offsets are chosen so the two instants also
  // land on different UTC calendar days (TZ is pinned to UTC above) — a same-day
  // pair formats identically and would let the mutation slip through.
  const digital = "2030-06-11T08:00:00+14:00";
  const physical = "2030-06-11T00:00:00Z";
  tmdbCacheRows.set("movie:603:release-info:v2", JSON.stringify({ digital, physical, primary: null }));

  await runDownloadCheck(target());

  const embed = (discordPosts()[0].body?.embeds as Array<{ title: string; description: string }>)[0];
  assert.match(embed.title, /Awaiting Release/);
  const fmt = (d: string) => new Date(d).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
  assert.equal(fmt(digital), "Jun 10, 2030");
  assert.equal(fmt(physical), "Jun 11, 2030");
  assert.match(embed.description, new RegExp(`Expected around \\*\\*${fmt(digital)}\\*\\*`));
  assert.ok(!embed.description.includes(fmt(physical)), "the lexicographic winner is the WRONG date");
});

test("movie with a past home-release date reads as released → 'Download Pending'", async () => {
  setSettings(DISCORD_CFG);
  process.env.TMDB_READ_TOKEN = "unit-test-tmdb-token";
  tmdbCacheRows.set(
    "movie:603:release-info:v2",
    JSON.stringify({ digital: "1999-06-01T00:00:00Z", physical: "2030-06-01T00:00:00Z", primary: null }),
  );

  await runDownloadCheck(target());

  const embed = (discordPosts()[0].body?.embeds as Array<{ title: string }>)[0];
  assert.match(embed.title, /Download Pending/);
});

test("a movie in cinemas with NO home date anywhere is awaiting release, expected 90 days after its theatrical date", async () => {
  // The theatrical date alone is not a home release: reading it as one told the
  // requester "download pending" for a film still only in cinemas.
  setSettings(DISCORD_CFG);
  process.env.TMDB_READ_TOKEN = "unit-test-tmdb-token";
  const day = 24 * 60 * 60 * 1000;
  const theatrical = new Date(Date.now() - 10 * day).toISOString();
  tmdbCacheRows.set("movie:603:release-info:v2", JSON.stringify({ digital: null, physical: null, primary: theatrical }));

  await runDownloadCheck(target());

  const embed = (discordPosts()[0].body?.embeds as Array<{ title: string; description: string }>)[0];
  assert.match(embed.title, /Awaiting Release/);
  const expected = new Date(Date.parse(theatrical) + 90 * day).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
  assert.match(embed.description, new RegExp(`Expected around \\*\\*${expected}\\*\\*`));
});

test("a dateless back-catalog movie (only an old theatrical date) still reads as released → 'Download Pending'", async () => {
  setSettings(DISCORD_CFG);
  process.env.TMDB_READ_TOKEN = "unit-test-tmdb-token";
  tmdbCacheRows.set("movie:603:release-info:v2", JSON.stringify({ digital: null, physical: null, primary: "1999-03-31" }));

  await runDownloadCheck(target());

  const embed = (discordPosts()[0].body?.embeds as Array<{ title: string }>)[0];
  assert.match(embed.title, /Download Pending/);
});

// ── the scheduling wrapper ──────────────────────────────────────────────────

test("scheduleDownloadCheck queues at the 90s mark and reports acceptance", () => {
  assert.equal(DOWNLOAD_CHECK_DELAY_MS, 90_000,
    "the delay must match the pendingNotifyAt arm every approval path writes (now + 90_000)");
  assert.equal(scheduleDownloadCheck(target(), { name: "unit-test:download-check" }), true);
});

// Fake timers so the queued job actually RUNS — otherwise everything below is a
// 90-second wait. Only setTimeout is faked; the job's own awaits resolve on real
// microtasks, which is what the setImmediate drain below pumps.
async function fireScheduledJobs(): Promise<void> {
  mock.timers.tick(DOWNLOAD_CHECK_DELAY_MS);
  for (let i = 0; i < 200; i++) await new Promise((r) => setImmediate(r));
}

test("an empty target list schedules nothing at all — no wasted timer slot", async () => {
  setSettings(DISCORD_CFG);
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    assert.equal(scheduleDownloadChecks([], { name: "unit-test:empty" }), false);
    await fireScheduledJobs();
  } finally {
    mock.timers.reset();
  }
  assert.deepEqual(requestUpdates, []);
  assert.equal(sent.length, 0);
});

test("one batched job sweeps EVERY target (the bulk/batch approve shape)", async () => {
  setSettings(DISCORD_CFG);
  const targets = [
    target({ requestId: "req-a", tmdbId: 1, title: "Alpha" }),
    target({ requestId: "req-b", tmdbId: 2, title: "Bravo" }),
    target({ requestId: "req-c", tmdbId: 3, title: "Charlie" }),
  ];

  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    assert.equal(scheduleDownloadChecks(targets, { name: "unit-test:sweep" }), true,
      "the whole batch must cost ONE pending timer, not one per row");
    await fireScheduledJobs();
  } finally {
    mock.timers.reset();
  }

  assert.deepEqual([...requestUpdateIds].sort(), ["req-a", "req-b", "req-c"]);
  const titles = discordPosts()
    .map((p) => (p.body?.embeds as Array<{ title: string }>)[0].title)
    .sort();
  assert.equal(titles.length, 3);
  for (const name of ["Alpha", "Bravo", "Charlie"]) {
    assert.ok(titles.some((t) => t.includes(name)), `${name} was skipped by the sweep`);
  }
});

test("a throwing target is isolated: the rest of the sweep still completes", async () => {
  setSettings(DISCORD_CFG);
  throwForRequestId = "req-b";
  const targets = [
    target({ requestId: "req-a", tmdbId: 1, title: "Alpha" }),
    target({ requestId: "req-b", tmdbId: 2, title: "Bravo" }),
    target({ requestId: "req-c", tmdbId: 3, title: "Charlie" }),
  ];

  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    scheduleDownloadChecks(targets, { name: "unit-test:isolation" });
    await fireScheduledJobs();
  } finally {
    mock.timers.reset();
  }

  // Without the per-target catch, mapLimit's bounded Promise.all rejects on the
  // first failure and Alpha/Charlie silently lose their follow-up.
  assert.deepEqual([...requestUpdateIds].sort(), ["req-a", "req-c"]);
  assert.equal(discordPosts().length, 2);
  assert.ok(
    errors.some((e) => e.includes("[download-check]") && e.includes("simulated transient DB failure")),
    "a failed target must be logged under the [download-check] scope, not swallowed silently",
  );
});

test("the single-target wrapper runs the check through the same batched path", async () => {
  setSettings(DISCORD_CFG);
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    scheduleDownloadCheck(target({ requestId: "req-solo", title: "Solo" }), { name: "unit-test:solo" });
    await fireScheduledJobs();
  } finally {
    mock.timers.reset();
  }
  assert.deepEqual(requestUpdateIds, ["req-solo"]);
  assert.equal(discordPosts().length, 1);
});

// ── drift pins ──────────────────────────────────────────────────────────────

const src = (rel: string) => readFileSync(join(REPO, rel), "utf8");

/** Every .ts/.tsx under src/, repo-relative, excluding the Prisma output (guardrail 12). */
function walkSrc(dir = "src", out: string[] = []): string[] {
  for (const entry of readdirSync(join(REPO, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (rel.includes("/generated/")) continue;
    if (entry.isDirectory()) walkSrc(rel, out);
    else if (rel.endsWith(".ts") || rel.endsWith(".tsx")) out.push(rel);
  }
  return out;
}

test("the Discord admin-approve button schedules the check, not just the pendingNotifyAt flag", () => {
  // The admin_approve/decline handler lives in src/lib/discord-interactions/components/admin-decision.ts;
  // its claim and follow-up are request-transition.ts's, shared with the web PATCH.
  const text = src("src/lib/discord-interactions/components/admin-decision.ts");
  const start = text.indexOf("async function approveFromDiscord(");
  assert.ok(start > 0, "the approve path moved — update this pin");
  const branch = text.slice(start, text.indexOf("\n}\n", start));
  assert.match(branch, /claimApproval\(request\.id, "PENDING", \{ actorId: decider\.id \}\)/, "the approve claims through the shared claim, which arms the backstop");
  assert.match(
    branch,
    /followUpDecidedApprovals\(/,
    "admin_approve arms pendingNotifyAt but never scheduled the check — the requester's " +
    "'download pending' ping then waits for the next sync tick instead of ~90s",
  );
  const transition = src("src/lib/request-transition.ts");
  const claim = transition.slice(transition.indexOf("export async function claimApproval("));
  assert.match(claim.slice(0, claim.indexOf("\n}\n")), /pendingNotifyAt: backstopDeadline\(\)/, "the shared claim arms the backstop");
  const followUp = transition.slice(transition.indexOf("export function followUpDecidedApprovals("));
  assert.match(followUp.slice(0, followUp.indexOf("\n}\n")), /scheduleDownloadChecks\(downloadChecksFor\(settled\)/, "the shared follow-up schedules it");
});

test("every route that ARMS pendingNotifyAt also SCHEDULES the check", () => {
  // Derived, not a hardcoded list: a new approval path that copies the familiar
  // `pendingNotifyAt: now + 90_000` line and stops there is exactly the bug this
  // suite exists for, and it would sail past a fixed roster. Arming the flag only
  // buys the orchestrator's periodic sweep — the schedule is what makes it prompt.
  // src/lib/request-create.ts is POST /api/requests' body, extracted so the
  // watchlist auto-request files through the same chokepoint — an approval path
  // like the routes, so it is scanned with them; src/lib/request-bulk.ts is the
  // bulk route's item pipeline, likewise, and src/lib/request-transition.ts is
  // the decision state machine the web PATCH, the batch and the Discord buttons
  // claim through.
  const LIB_PATHS = new Set(["src/lib/request-create.ts", "src/lib/request-bulk.ts", "src/lib/request-transition.ts"]);
  const arming = walkSrc()
    .filter((f) => f.startsWith("src/app/api/") || f.startsWith("src/lib/discord-interactions/") || LIB_PATHS.has(f))
    .filter((f) => {
      const text = src(f);
      // The delay is the shared DOWNLOAD_CHECK_DELAY_MS; a bare literal still counts.
      return text.includes("pendingNotifyAt") && /\+ (?:90_000|DOWNLOAD_CHECK_DELAY_MS)\b/.test(text);
    });

  // Guards the pin itself: if the arming literal is ever reformatted, the regex
  // matches nothing and the assertion below passes vacuously.
  assert.deepEqual(arming.sort(), [
    // POST /api/requests/bulk arms through its item pipeline.
    "src/lib/request-bulk.ts",
    // POST /api/requests (and the Discord /request pick, which files through it).
    "src/lib/request-create.ts",
    // The web PATCH, the batch PATCH and the Discord admin buttons claim here.
    "src/lib/request-transition.ts",
  ], "an approval path was added or removed — confirm it schedules, then update this roster");

  const armedButUnscheduled = arming.filter((f) => !/scheduleDownloadChecks?\(/.test(src(f)));
  assert.deepEqual(armedButUnscheduled, [],
    "these routes stamp pendingNotifyAt but never queue the job that consumes it, so the " +
    "requester's 'download pending' ping waits for the next sync tick instead of ~90s");

  // The decision paths arm nothing of their own: they claim through the state machine.
  for (const f of ["src/app/api/requests/[id]/route.ts", "src/app/api/requests/batch/route.ts", "src/lib/discord-interactions/components/admin-decision.ts"]) {
    assert.doesNotMatch(src(f), /DOWNLOAD_CHECK_DELAY_MS|90_000/, `${f} arms the backstop itself`);
  }
});

test("no second copy of the check body: only download-check.ts notifies, and the orchestrator backstop goes through it", () => {
  const text = src("src/lib/download-check.ts");
  assert.match(text, /scheduleDelayed\(DOWNLOAD_CHECK_DELAY_MS/);
  assert.match(text, /console\.error\("\[download-check\]/, "the wrapper must swallow-and-log, never reject into the job pool");

  // The only file allowed to call the notifiers. The sync orchestrator's
  // periodic backstop (sync-orchestrator-arr.ts) sweeps overdue pendingNotifyAt
  // rows through runDownloadCheck; any other caller means someone copied the
  // check body back in.
  const ALLOWED = new Set(["src/lib/download-check.ts"]);
  const offenders = walkSrc()
    .filter((f) => f !== "src/lib/discord-notify.ts" && /notifyUserDownloadPending|notifyUserAwaitingRelease/.test(src(f)))
    .filter((f) => !ALLOWED.has(f));
  assert.deepEqual(offenders, [],
    "call scheduleDownloadCheck(...) instead of re-inlining the 90s check — three copies is how the " +
    "pendingNotifyAt clear and the guardrail-33 suppression went missing from the Discord path");
});

function setSettings(map: Record<string, string>): void {
  settings.clear();
  for (const [k, v] of Object.entries(map)) settings.set(k, v);
}

test("a movie is unreleased only while EVERY known date is ahead, and the soonest is told by time, not text", () => {
  const now = new Date("2026-05-01T00:00:00Z");
  assert.deepEqual(movieReleaseStatus([null, undefined], now), { released: true });
  assert.deepEqual(movieReleaseStatus(["2026-04-01T00:00:00Z", "2026-06-01T00:00:00Z"], now), { released: true });
  assert.deepEqual(
    movieReleaseStatus(["2026-06-10T00:00:00Z", "2026-06-10T01:00:00+02:00"], now),
    { released: false, soonestReleaseDate: "2026-06-10T01:00:00+02:00" },
  );
});
