// The per-person, Wrapped and per-title play bundles: each reads its
// all-rows scalars in ONE statement, and concurrent identical loads share one
// fan-out instead of each running it on the five-connection pool. Nothing is
// kept once a load settles, and a load after an activity-cache clear never
// joins one from before it. No DB: the prisma reads are shadowed.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel, shadowPrismaClientMethod } = await import("./_helpers.mts");
const { getPlayStatsForServerUsers } = await import("../src/lib/play-history-user-stats.ts");
const { getWrappedForServerUsers, getPlayYearsForServerUsers } = await import("../src/lib/play-history-wrapped.ts");
const { getMediaPlayStats } = await import("../src/lib/play-history-media-stats.ts");
const { getActivityCalendar } = await import("../src/lib/play-history-calendar.ts");
const { clearActivityCache } = await import("../src/lib/play-history-cache.ts");

const raw: string[] = [];
const delegate: string[] = [];
let recentRows: Record<string, unknown>[] = [];
let gate: Promise<void> | null = null;
const held = async <T,>(value: T): Promise<T> => {
  if (gate) await gate;
  return value;
};

shadowPrismaModel(prisma, "setting", { findUnique: async () => null, findMany: async () => [] });
shadowPrismaModel(prisma, "plexLibraryItem", { findFirst: async () => null });
shadowPrismaModel(prisma, "jellyfinLibraryItem", { findFirst: async () => null });
shadowPrismaModel(prisma, "playHistory", {
  count: async () => { delegate.push("count"); return held(0); },
  findFirst: async () => { delegate.push("findFirst"); return held(null); },
  findMany: async () => { delegate.push("findMany"); return held(recentRows); },
});
shadowPrismaClientMethod(prisma, "$queryRawUnsafe", async (sql: string) => {
  const flat = sql.replace(/\s+/g, " ");
  raw.push(flat);
  if (flat.includes("AS avg_secs")) return held([{ plays: 7n, hours: 12.34, avg_secs: 1800.4, devices: 15n }]);
  if (flat.includes("AS avg_pct")) return held([{ plays: 5n, viewers: 3n, avg_pct: 61.6 }]);
  if (flat.includes("AS movie_titles")) {
    return held([{ plays: 9, hours: 20.04, titles: 6, movie_titles: 2, movie_hours: 4, shows: 4, episodes: 7, tv_hours: 16, total: 12 }]);
  }
  if (flat.includes("AS y")) return held([{ y: 2025 }]);
  return held([]);
});

beforeEach(() => {
  raw.length = 0;
  delegate.length = 0;
  recentRows = [];
  gate = null;
  clearActivityCache();
});

const settle = () => new Promise<void>((r) => setImmediate(r));

// Starts `load` twice while every statement is parked, then lets them finish.
async function twice<T>(load: () => Promise<T>, between?: () => void): Promise<[T, T]> {
  let release!: () => void;
  gate = new Promise<void>((r) => { release = r; });
  const first = load();
  for (let i = 0; i < 5; i++) await settle();
  between?.();
  const second = load();
  for (let i = 0; i < 5; i++) await settle();
  gate = null;
  release();
  return Promise.all([first, second]);
}

test("per-person bundle: plays, hours and the session mean come from one statement, with no separate count", async () => {
  const stats = await getPlayStatsForServerUsers(["msu-1"], "UTC");
  assert.equal(stats.totalPlays, 7);
  assert.equal(stats.totalWatchTimeHours, 12.3);
  assert.equal(stats.avgSessionDuration, 1800);
  // The device list stops at its top 6; the "N known" total is its own count.
  assert.equal(stats.deviceTotal, 15);

  const summary = raw.filter((s) => s.includes("AS avg_secs"));
  assert.equal(summary.length, 1);
  assert.match(summary[0], /COUNT\(\*\) FILTER \(WHERE "watched" = true\)::bigint AS plays/);
  assert.match(summary[0], /AVG\(NULLIF\("playDuration", 0\)\)::float8 AS avg_secs/);
  assert.match(summary[0], /AS hours/);
  assert.match(summary[0], /COUNT\(DISTINCT "device"\) FILTER \(WHERE "watched" = true\)::bigint AS devices/);
  assert.doesNotMatch(summary[0], /"startedAt"/, "the scalars cover all of the id set's history");
  assert.equal(raw.length, 9, "nine raw statements");
  assert.deepEqual(delegate, ["findMany"], "the recent plays; the plays total no longer has its own count");
});

// A rolling cutoff 365 days back also returned the part of the day before the
// grid's first one, which the calendar then counted but never drew.
test("per-person bundle: the calendar starts at the zone's midnight 364 days back, like the server-wide one", async () => {
  await getPlayStatsForServerUsers(["msu-1"], "Asia/Tokyo");
  await getActivityCalendar();
  const startOf = (sql: string) => sql.match(/"startedAt" >= (.*?)(?: AND "watched"| GROUP BY)/)?.[1].replace(/\$\d+/g, "$zone");
  const [person, server] = [raw.find((s) => /::date - 364/.test(s) && s.includes("IN (")), raw.find((s) => /::date - 364/.test(s) && !s.includes("IN ("))];
  assert.ok(person && server, "both calendars are bounded by the statistics zone's day");
  assert.equal(startOf(person), startOf(server));
});

test("per-person bundle: concurrent loads of one id set share a fan-out, whatever the id order; a later load reads again", async () => {
  const [a, b] = await twice(() => getPlayStatsForServerUsers(raw.length === 0 ? ["msu-1", "msu-2"] : ["msu-2", "msu-1"], "UTC"));
  assert.equal(raw.length, 9, "one fan-out for both loads");
  assert.equal(a, b);

  await getPlayStatsForServerUsers(["msu-1", "msu-2"], "UTC");
  assert.equal(raw.length, 18, "nothing is kept once a load settles");
});

test("per-person bundle: a different id set, zone, or a load after an activity-cache clear never joins", async () => {
  let n = 0;
  await twice(() => getPlayStatsForServerUsers([n++ === 0 ? "msu-1" : "msu-9"], "UTC"));
  assert.equal(raw.length, 18, "another person's ids");

  raw.length = 0;
  n = 0;
  await twice(() => getPlayStatsForServerUsers(["msu-1"], n++ === 0 ? "UTC" : "Asia/Tokyo"));
  assert.equal(raw.length, 18, "another zone buckets differently");

  raw.length = 0;
  await twice(() => getPlayStatsForServerUsers(["msu-1"], "UTC"), () => clearActivityCache());
  assert.equal(raw.length, 18, "a finalize landed between the two loads");
});

test("Wrapped: totals, the movie/TV split and completion come from one statement", async () => {
  const w = await getWrappedForServerUsers(["msu-1"], 2025, "UTC");
  assert.deepEqual(w.totals, { plays: 9, hours: 20, titles: 6 });
  assert.deepEqual(w.movies, { titles: 2, hours: 4 });
  assert.deepEqual(w.tv, { shows: 4, episodes: 7, hours: 16 });
  assert.deepEqual(w.completion, { watched: 9, total: 12 });

  const ungrouped = raw.filter((s) => !/GROUP BY|ORDER BY/.test(s));
  assert.equal(ungrouped.length, 1, "one un-grouped pass over the year");
  assert.match(ungrouped[0], /COUNT\(\*\)::int AS total/);
  assert.match(ungrouped[0], /AS movie_titles/);
  assert.match(ungrouped[0], /AS titles/);
  assert.equal(raw.length, 9);
});

test("Wrapped and its year list: concurrent identical loads share one computation; another year does not", async () => {
  await twice(() => getWrappedForServerUsers(["msu-1"], 2025, "UTC"));
  assert.equal(raw.length, 9);

  raw.length = 0;
  let n = 0;
  await twice(() => getWrappedForServerUsers(["msu-1"], n++ === 0 ? 2025 : 2024, "UTC"));
  assert.equal(raw.length, 18);

  raw.length = 0;
  const [y1, y2] = await twice(() => getPlayYearsForServerUsers(["msu-1"], "UTC"));
  assert.equal(raw.length, 1);
  assert.deepEqual(y1, [2025]);
  assert.equal(y1, y2);
  assert.deepEqual(await getPlayYearsForServerUsers(["msu-1"], "UTC"), [2025]);
  assert.equal(raw.length, 2);
});

test("per-title bundle: plays, viewers and completion come from one statement, and the newest play names the title", async () => {
  recentRows = [
    { id: "p2", title: "The Matrix", mediaType: "MOVIE", year: "1999", platform: "Roku" },
    { id: "p1", title: "Matrix", mediaType: "MOVIE", year: "1999", platform: "Web" },
  ];
  const stats = await getMediaPlayStats(603, "MOVIE");
  assert.equal(stats.totalPlays, 5);
  assert.equal(stats.uniqueViewers, 3);
  assert.equal(stats.avgCompletion, 62);
  assert.equal(stats.title, "The Matrix");
  assert.equal(stats.mediaType, "MOVIE");
  assert.equal(stats.year, "1999");
  assert.equal(stats.inLibrary, false);
  assert.deepEqual(stats.recentPlays, [{ id: "p2", platform: "Roku" }, { id: "p1", platform: "Web" }], "the title columns are not repeated per play");

  const summary = raw.filter((s) => s.includes("AS avg_pct"));
  assert.equal(summary.length, 1);
  assert.match(summary[0], /COUNT\(\*\) FILTER \(WHERE "watched" = true\)::bigint AS plays/);
  assert.match(summary[0], /COUNT\(DISTINCT "mediaServerUserId"\) FILTER \(WHERE "watched" = true\)::bigint AS viewers/);
  assert.equal(raw.length, 5, "five raw statements");
  assert.deepEqual(delegate, ["findMany"], "no count, and no second read of the newest play");
});

test("per-title bundle: a title with no play is not named from a play, and concurrent loads share a fan-out per (id, type)", async () => {
  const none = await getMediaPlayStats(604, "MOVIE");
  assert.equal(none.title, "TMDB 604");
  assert.equal(none.inLibrary, false);

  raw.length = 0;
  const [a, b] = await twice(() => getMediaPlayStats(603, "MOVIE"));
  assert.equal(raw.length, 5);
  assert.equal(a, b);

  raw.length = 0;
  let n = 0;
  await twice(() => getMediaPlayStats(603, n++ === 0 ? "MOVIE" : "TV"));
  assert.equal(raw.length, 10, "the same id as a film and as a series are two titles");
});
