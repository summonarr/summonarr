// The episode cache's unchanged-set skip against a REAL Postgres. The unit suite
// pins the call sequence with a fake digest; only a real database can prove that
// the JS digest (episodeCacheDigest) and the SQL one computed over the stored
// rows agree byte for byte, that a change to a column the sync owns is seen,
// and that the season view's TMDB warm (the only writer of the descriptive
// columns) neither forces a rewrite nor is wiped by one. If the two ever disagree on a value, the skip just stops
// firing for that set (the rewrite runs, as it always did); these tests make
// that silent loss visible.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { prisma, resetDb, closeDb } from "./_harness.mts";
import { mergeRecentEpisodesForSource, replaceEpisodeCacheForSource, type EpisodeCacheRow } from "@/lib/episode-cache.ts";

before(resetDb);
beforeEach(resetDb);
after(closeDb);

// A sync row is the episode key and its arrival: values chosen to stress the
// text encoding on both sides — a pre-1970 timestamp, millisecond precision,
// nulls, a zero and the int4 ceiling. The descriptive columns belong to the
// season view's TMDB warm and are not compared (see the carry tests below).
const rows = (): EpisodeCacheRow[] => [
  { tmdbId: 1399, seasonNumber: 1, episodeNumber: 1, addedAt: new Date("2024-03-01T10:00:00.123Z") },
  { tmdbId: 1399, seasonNumber: 1, episodeNumber: 2, addedAt: null },
  { tmdbId: 1399, seasonNumber: 0, episodeNumber: 1, addedAt: new Date("1969-07-20T20:17:40.001Z") },
  { tmdbId: 42, seasonNumber: 3, episodeNumber: 2147483647, addedAt: new Date("2026-11-06T20:05:47.999Z") },
];

/** What the season view's TMDB warm writes (tv-season-warm.ts), in place. */
async function warm(source: "plex" | "jellyfin", tmdbId: number, seasonNumber: number, episodeNumber: number) {
  await prisma.tVEpisodeCache.update({
    where: { source_tmdbId_seasonNumber_episodeNumber: { source, tmdbId, seasonNumber, episodeNumber } },
    data: { episodeName: "Épisode — 日本語 🎬", airDate: "2011-04-17", stillPath: "/s.jpg", runtime: 62, overview: "line \"two\" \\ three\n" },
  });
}

async function stored(source: "plex" | "jellyfin") {
  return prisma.tVEpisodeCache.findMany({
    where: { source },
    orderBy: [{ tmdbId: "asc" }, { seasonNumber: "asc" }, { episodeNumber: "asc" }],
  });
}

test("a set written once compares as unchanged on the next run, in any order", async () => {
  assert.equal(await replaceEpisodeCacheForSource("plex", rows()), "replaced");
  const before = await stored("plex");
  assert.equal(before.length, 4);

  assert.equal(await replaceEpisodeCacheForSource("plex", rows()), "unchanged", "the JS and SQL digests must agree");
  assert.equal(await replaceEpisodeCacheForSource("plex", rows().reverse()), "unchanged");
  assert.deepEqual(await stored("plex"), before, "a skipped run leaves every row as it was");
  assert.equal(await prisma.tVEpisodeCacheStaging.count(), 0, "nothing was staged");
});

test("a changed addedAt rewrites, and the next identical run skips again", async () => {
  await replaceEpisodeCacheForSource("jellyfin", rows());
  const changed = rows();
  changed[1] = { ...changed[1], addedAt: new Date("2025-01-01T00:00:00.000Z") };
  assert.equal(await replaceEpisodeCacheForSource("jellyfin", changed), "replaced");
  const row = (await stored("jellyfin")).find((r) => r.tmdbId === 1399 && r.seasonNumber === 1 && r.episodeNumber === 2);
  assert.equal(row?.addedAt?.toISOString(), "2025-01-01T00:00:00.000Z");
  assert.equal(await replaceEpisodeCacheForSource("jellyfin", changed), "unchanged");
});

test("a one-millisecond addedAt change is a change", async () => {
  await replaceEpisodeCacheForSource("plex", rows());
  const changed = rows();
  changed[0] = { ...changed[0], addedAt: new Date("2024-03-01T10:00:00.124Z") };
  assert.equal(await replaceEpisodeCacheForSource("plex", changed), "replaced");
});

test("metadata the season warm wrote does not count as a change, and survives the sync", async () => {
  await replaceEpisodeCacheForSource("plex", rows());
  await warm("plex", 1399, 1, 1);
  const warmed = await stored("plex");
  assert.equal(await replaceEpisodeCacheForSource("plex", rows()), "unchanged", "a warmed set is still the sync's set");
  assert.deepEqual(await stored("plex"), warmed);
});

test("a rewrite carries the warmed metadata over for every episode that survives it", async () => {
  await replaceEpisodeCacheForSource("plex", rows());
  await replaceEpisodeCacheForSource("jellyfin", rows());
  await warm("plex", 1399, 1, 1);
  await warm("plex", 42, 3, 2147483647);
  await warm("jellyfin", 1399, 0, 1);
  const before = (await stored("plex")).find((r) => r.seasonNumber === 1 && r.episodeNumber === 1);

  // Episode 42/3 leaves the library, 1399/1/1 gets a new arrival, one is new.
  const next: EpisodeCacheRow[] = [
    { ...rows()[0], addedAt: new Date("2023-01-01T00:00:00.000Z") },
    rows()[1],
    rows()[2],
    { tmdbId: 7, seasonNumber: 1, episodeNumber: 1, addedAt: null },
  ];
  assert.equal(await replaceEpisodeCacheForSource("plex", next), "replaced");
  const after = await stored("plex");
  assert.equal(after.length, 4);
  const kept = after.find((r) => r.tmdbId === 1399 && r.seasonNumber === 1 && r.episodeNumber === 1);
  assert.deepEqual(
    { ...kept, addedAt: null },
    { ...before, addedAt: null },
    "every metadata column carried over, byte for byte",
  );
  assert.equal(kept?.addedAt?.toISOString(), "2023-01-01T00:00:00.000Z", "the sync's own column is the sync's");
  assert.equal(after.find((r) => r.tmdbId === 42), undefined, "a removed episode is gone, metadata and all");
  assert.equal(after.find((r) => r.tmdbId === 7)?.episodeName, null, "a new episode starts unwarmed");
  // Another source's warmed row is never read into this source's rows.
  assert.equal(after.find((r) => r.tmdbId === 1399 && r.seasonNumber === 0)?.episodeName, null);
  assert.equal((await stored("jellyfin")).find((r) => r.seasonNumber === 0)?.episodeName, "Épisode — 日本語 🎬");
  assert.equal(await prisma.tVEpisodeCacheStaging.count(), 0, "nothing left in staging");
});

test("a recent-only merge keeps the earliest arrival and the warmed metadata", async () => {
  await replaceEpisodeCacheForSource("plex", rows());
  await warm("plex", 1399, 1, 1);
  await mergeRecentEpisodesForSource("plex", [
    { tmdbId: 1399, seasonNumber: 1, episodeNumber: 1, addedAt: new Date("2026-12-01T00:00:00.000Z") },
    { tmdbId: 1399, seasonNumber: 1, episodeNumber: 2, addedAt: new Date("2026-12-01T00:00:00.000Z") },
  ]);
  const after = await stored("plex");
  const one = after.find((r) => r.tmdbId === 1399 && r.seasonNumber === 1 && r.episodeNumber === 1);
  assert.equal(one?.addedAt?.toISOString(), "2024-03-01T10:00:00.123Z", "the stored, earlier arrival stands");
  assert.equal(one?.overview, "line \"two\" \\ three\n");
  const two = after.find((r) => r.tmdbId === 1399 && r.seasonNumber === 1 && r.episodeNumber === 2);
  assert.equal(two?.addedAt?.toISOString(), "2026-12-01T00:00:00.000Z", "an unknown stored arrival takes the known one");
  assert.equal(await replaceEpisodeCacheForSource("plex", rows().map((r) => r.episodeNumber === 2 && r.seasonNumber === 1 ? { ...r, addedAt: new Date("2026-12-01T00:00:00.000Z") } : r)), "unchanged");
});

test("each source is compared on its own rows only", async () => {
  await replaceEpisodeCacheForSource("plex", rows());
  await replaceEpisodeCacheForSource("jellyfin", rows().slice(0, 2));
  assert.equal(await replaceEpisodeCacheForSource("plex", rows()), "unchanged");
  assert.equal(await replaceEpisodeCacheForSource("jellyfin", rows().slice(0, 2)), "unchanged");
  assert.equal(await replaceEpisodeCacheForSource("jellyfin", rows()), "replaced");
  assert.equal((await stored("jellyfin")).length, 4);
});

test("duplicates across servers compare as the earliest arrival the swap stores", async () => {
  const twoServers: EpisodeCacheRow[] = [
    ...rows(),
    { ...rows()[0], addedAt: new Date("2023-01-01T00:00:00.000Z") },
  ];
  assert.equal(await replaceEpisodeCacheForSource("plex", twoServers), "replaced");
  const row = (await stored("plex")).find((r) => r.seasonNumber === 1 && r.episodeNumber === 1);
  assert.equal(row?.addedAt?.toISOString(), "2023-01-01T00:00:00.000Z");
  assert.equal(await replaceEpisodeCacheForSource("plex", twoServers), "unchanged");
});

test("an empty set skips against an empty table and is held while the cache still holds rows", async () => {
  assert.equal(await replaceEpisodeCacheForSource("plex", []), "unchanged");
  await replaceEpisodeCacheForSource("plex", rows());
  assert.equal(await replaceEpisodeCacheForSource("plex", []), "unchanged");
  assert.equal((await stored("plex")).length, rows().length);
});
