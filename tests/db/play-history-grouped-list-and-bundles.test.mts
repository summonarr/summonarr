// The admin history table's grouped page query and the per-person, Wrapped and
// per-title bundles' folded scalar statements, against a REAL Postgres: the
// unit suite stubs $queryRawUnsafe, so the arithmetic is only proven here.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { prisma, resetDb, closeDb } from "./_harness.mts";
import { clearActivityCache, getMediaPlayStats, getPlayStatsForServerUsers, getWrappedForServerUsers } from "@/lib/play-history.ts";
import { groupedListSql, type PlayHistorySort, type RawGroupedRow, type SortDir } from "@/lib/play-history-list.ts";

before(resetDb);
beforeEach(async () => {
  await resetDb();
  clearActivityCache();
});
after(closeDb);

let sid = 0;
const at = (iso: string) => new Date(iso);

async function serverUser(username: string) {
  return prisma.mediaServerUser.create({ data: { source: "plex", sourceUserId: `plex-${username}`, username }, select: { id: true } });
}

async function play(userId: string, startedAt: Date, over: Record<string, unknown> = {}) {
  return prisma.playHistory.create({
    data: {
      source: "plex",
      mediaServerUserId: userId,
      startedAt,
      stoppedAt: new Date(startedAt.getTime() + 3_600_000),
      duration: 7200,
      playDuration: 3600,
      watched: true,
      mediaType: "MOVIE",
      tmdbId: 100,
      title: "Movie A",
      sourceSessionId: `s${++sid}`,
      ...over,
    } as Parameters<typeof prisma.playHistory.create>[0]["data"],
    select: { id: true },
  });
}

async function page(
  opts: { whereSql?: string; binds?: unknown[]; sortBy?: PlayHistorySort; sortDir?: SortDir; watched?: "true" | "false" | null; limit?: number; skip?: number } = {},
) {
  const binds = opts.binds ?? [];
  const { dataSql, countSql } = groupedListSql(opts.whereSql ?? "", binds.length + 1, opts.sortBy ?? "startedAt", opts.sortDir ?? "desc", opts.watched ?? null);
  const rows = await prisma.$queryRawUnsafe<RawGroupedRow[]>(dataSql, ...binds, opts.limit ?? 50, opts.skip ?? 0);
  const total = await prisma.$queryRawUnsafe<{ total: number }[]>(countSql, ...binds);
  return { rows, total: total[0]?.total ?? 0 };
}

// One three-segment chain (unwatched until its last-but-one segment), and two
// single plays around it.
async function seedChains() {
  const alice = await serverUser("alice");
  const head = await play(alice.id, at("2026-03-01T10:00:00Z"), { title: "Chain", playDuration: 100, pausedDuration: 5, watched: false, platform: "Roku" });
  await play(alice.id, at("2026-03-02T10:00:00Z"), { title: "Chain", playDuration: 200, pausedDuration: 0, watched: true, completed: true, referenceId: head.id, platform: "Web" });
  const tail = await play(alice.id, at("2026-03-05T10:00:00Z"), { title: "Chain", playDuration: 50, pausedDuration: 7, watched: false, referenceId: head.id, platform: null, ipAddress: "10.0.0.9" });
  const older = await play(alice.id, at("2026-02-01T10:00:00Z"), { title: "Alpha", playDuration: 900, watched: false, platform: "iOS" });
  const middle = await play(alice.id, at("2026-03-03T10:00:00Z"), { title: "Zulu", playDuration: 300, platform: "Android" });
  return { alice, head, tail, older, middle };
}

test("grouped page: one row per chain, the latest segment whole, with the chain's aggregates beside it", async () => {
  const { alice, head, tail, older, middle } = await seedChains();
  const { rows, total } = await page();
  assert.equal(total, 3);
  // Newest activity first: the chain's LATEST segment (03-05) outranks the 03-03 play.
  assert.deepEqual(rows.map((r) => r.id), [tail.id, middle.id, older.id]);

  const chain = rows[0];
  assert.equal(chain.chain_id, head.id);
  assert.equal(chain.rn, 1);
  assert.equal(chain.segment_count, 3);
  assert.equal(chain.total_play_duration, 350);
  assert.equal(chain.total_paused_duration, 12);
  assert.deepEqual(chain.first_started_at, at("2026-03-01T10:00:00Z"));
  assert.deepEqual(chain.last_stopped_at, at("2026-03-05T11:00:00Z"));
  assert.equal(chain.chain_watched, true, "watched in an earlier segment");
  assert.equal(chain.chain_completed, true);
  // The representative row arrives whole: its own columns, not an aggregate's.
  assert.equal(chain.playDuration, 50);
  assert.equal(chain.watched, false);
  assert.equal(chain.ipAddress, "10.0.0.9");
  assert.equal(chain.platform, null);
  assert.equal(chain.mediaServerUserId, alice.id);
  assert.equal((chain as unknown as { msu_username: string }).msu_username, "alice");
  assert.equal("rep_id" in chain, false, "the paging columns stay inside the query");

  const single = rows[2];
  assert.equal(single.chain_id, older.id);
  assert.equal(single.segment_count, 1);
  assert.equal(single.total_play_duration, 900);
});

test("grouped page: each sort orders chains by the documented value, both ways, and pages without gaps", async () => {
  const { tail, older, middle } = await seedChains();
  const ids = async (sortBy: PlayHistorySort, sortDir: SortDir) => (await page({ sortBy, sortDir })).rows.map((r) => r.id);

  assert.deepEqual(await ids("startedAt", "asc"), [older.id, middle.id, tail.id]);
  // The chain's TOTAL (350), not its latest segment's 50.
  assert.deepEqual(await ids("playDuration", "desc"), [older.id, tail.id, middle.id]);
  assert.deepEqual(await ids("title", "asc"), [older.id, tail.id, middle.id]);
  // The latest segment's platform is NULL: last in either direction.
  assert.deepEqual(await ids("platform", "asc"), [middle.id, older.id, tail.id]);
  assert.deepEqual(await ids("platform", "desc"), [older.id, middle.id, tail.id]);
  assert.equal((await ids("duration", "desc")).length, 3);
  assert.equal((await ids("source", "asc")).length, 3);

  const first = await page({ limit: 2 });
  const second = await page({ limit: 2, skip: 2 });
  assert.deepEqual([...first.rows, ...second.rows].map((r) => r.id), [tail.id, middle.id, older.id]);
});

test("grouped page: watched is the chain's, and a segment filter picks whole chains", async () => {
  const { head, tail, older, middle } = await seedChains();

  const watched = await page({ watched: "true" });
  assert.deepEqual(watched.rows.map((r) => r.id), [tail.id, middle.id]);
  assert.equal(watched.total, 2);
  const unwatched = await page({ watched: "false" });
  assert.deepEqual(unwatched.rows.map((r) => r.id), [older.id]);
  assert.equal(unwatched.total, 1);

  // Only the chain's MIDDLE segment is on Web; the whole chain is still counted.
  const web = await page({ whereSql: ` AND h."platform" = $1`, binds: ["Web"] });
  assert.equal(web.total, 1);
  assert.deepEqual(web.rows.map((r) => r.id), [tail.id]);
  assert.equal(web.rows[0].chain_id, head.id);
  assert.equal(web.rows[0].segment_count, 3);
  assert.equal(web.rows[0].total_play_duration, 350);
});

test("the per-person bundle's folded scalars: watched plays, every row's hours, and the mean without zero-length rows", async () => {
  const alice = await serverUser("alice");
  const bob = await serverUser("bob");
  const recent = (h: number) => new Date(Date.now() - h * 3_600_000);
  await play(alice.id, recent(30), { playDuration: 3600 });
  await play(alice.id, recent(20), { playDuration: 1800, watched: false });
  await play(alice.id, recent(10), { playDuration: 0, watched: false });
  await play(bob.id, recent(5), { playDuration: 7200 });

  const stats = await getPlayStatsForServerUsers([alice.id], "UTC");
  assert.equal(stats.totalPlays, 1);
  assert.equal(stats.totalWatchTimeHours, 1.5);
  assert.equal(stats.avgSessionDuration, 2700);

  const none = await getPlayStatsForServerUsers([(await serverUser("carol")).id], "UTC");
  assert.equal(none.totalPlays, 0);
  assert.equal(none.totalWatchTimeHours, 0);
  assert.equal(none.avgSessionDuration, 0);
});

test("Wrapped's folded totals, movie/TV split and completion agree with the year's rows", async () => {
  const alice = await serverUser("alice");
  await play(alice.id, at("2025-03-01T20:00:00Z"), { tmdbId: 1, title: "Film", playDuration: 3600 });
  await play(alice.id, at("2025-03-02T20:00:00Z"), { tmdbId: 1, title: "Film", playDuration: 3600 });
  await play(alice.id, at("2025-04-01T20:00:00Z"), { tmdbId: 2, title: "Show", mediaType: "TV", seasonNumber: 1, episodeNumber: 1, playDuration: 1800 });
  await play(alice.id, at("2025-04-02T20:00:00Z"), { tmdbId: 2, title: "Show", mediaType: "TV", seasonNumber: 1, episodeNumber: 2, playDuration: 1800 });
  await play(alice.id, at("2025-05-01T20:00:00Z"), { tmdbId: 3, title: "Quit", playDuration: 600, watched: false });
  await play(alice.id, at("2024-05-01T20:00:00Z"), { tmdbId: 4, title: "Last year" });

  const w = await getWrappedForServerUsers([alice.id], 2025, "UTC");
  assert.deepEqual(w.totals, { plays: 4, hours: 3, titles: 2 });
  assert.deepEqual(w.movies, { titles: 1, hours: 2 });
  assert.deepEqual(w.tv, { shows: 1, episodes: 2, hours: 1 });
  assert.deepEqual(w.completion, { watched: 4, total: 5 });

  const empty = await getWrappedForServerUsers([alice.id], 2023, "UTC");
  assert.deepEqual(empty.totals, { plays: 0, hours: 0, titles: 0 });
  assert.deepEqual(empty.completion, { watched: 0, total: 0 });
});

test("the per-title bundle's folded scalars, and its title from the newest play", async () => {
  const alice = await serverUser("alice");
  const bob = await serverUser("bob");
  const recent = (h: number) => new Date(Date.now() - h * 3_600_000);
  await play(alice.id, recent(30), { tmdbId: 77, title: "Old name", year: "1999", duration: 100, playDuration: 100 });
  await play(alice.id, recent(20), { tmdbId: 77, title: "Old name", year: "1999", duration: 100, playDuration: 300 }); // looped: clamped at 100%
  await play(bob.id, recent(10), { tmdbId: 77, title: "New name", year: "1999", duration: 100, playDuration: 10, watched: false });
  await play(bob.id, recent(5), { tmdbId: 77, mediaType: "TV", title: "A show with the same id" });

  const stats = await getMediaPlayStats(77, "MOVIE");
  assert.equal(stats.totalPlays, 2);
  assert.equal(stats.uniqueViewers, 1, "bob's play was not watched");
  assert.equal(stats.avgCompletion, 70);
  assert.equal(stats.title, "New name");
  assert.equal(stats.mediaType, "MOVIE");
  assert.equal(stats.year, "1999");
  assert.equal(stats.inLibrary, false);
  assert.equal(stats.recentPlays.length, 3);
  assert.equal("title" in stats.recentPlays[0], false, "the title columns are not repeated per play");

  const nobody = await getMediaPlayStats(9999, "MOVIE");
  assert.equal(nobody.totalPlays, 0);
  assert.equal(nobody.title, "TMDB 9999");
});
