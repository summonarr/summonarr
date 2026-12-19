// Sync orchestrator (sync-orchestrator.ts): the tail purge of expired TmdbCache rows.
import { prisma } from "./prisma";
import { SERVE_STALE_DETAILS_WHERE, SERVE_STALE_RATINGS_WHERE } from "./tmdb-cache";

// The tail purge below reaps every expired TmdbCache row, but the two ratings namespaces
// are a deliberate serve-stale surface: an expired row is still a hit. Give them a long
// grace so a provider outage falls back to the previous values instead of no badges at
// all. `:tmdb:` is load-bearing — bare `mdblist:`/`omdb:` also match the list caches
// (and the legacy `omdb:<imdbId>` rows, whose writer was removed — they should simply
// expire out).
const STALE_RATINGS_GRACE_MS = 30 * 24 * 60 * 60 * 1000;
// Shared with getCache's lazy delete (tmdb-cache.ts), which skips the same
// namespaces, so the two can't drift.
const STALE_RATINGS_KEY_PREFIXES = SERVE_STALE_RATINGS_WHERE;

// The `:details` blobs are a serve-stale surface too: the admin dashboard reads
// them via getCacheStaleMany and the library prewarm's carry-forward reads the
// previous row at rewrite time — an immediate purge collapses both to cold
// misses within one SYNC_INTERVAL of expiry. A shorter grace than the ratings
// namespaces keeps table growth modest. The endsWith pin keeps every sibling
// namespace (credits, suggestions, seasons, the `:details:missing` prewarm
// tombstones) expiring immediately.
const STALE_DETAILS_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const STALE_DETAILS_KEY_SHAPES = SERVE_STALE_DETAILS_WHERE;

// The personal iCal feed's date blobs (calendar-feed.ts) are read REGARDLESS of
// expiry — a release date a little past its TTL is still the best answer the
// feed has, and the upcoming cron's warm refreshes it. The warm is bounded per
// run, so a title can sit expired for a while; purging it within one
// SYNC_INTERVAL made it vanish from every subscriber's calendar until the warm
// reached it. The grace matches the feed's own look-back.
//   movie:<id>:release-info:v2   (arr.ts getMovieReleaseInfo)
//   tv:<id>:calendar:v1          (tmdb.ts getTVCalendarInfo)
//   tv:<id>:season:<n>           (tmdb.ts getTVSeasonEpisodes)
// The season shape must END in the season number: the display-only language
// overlay `tv:<id>:season:<n>:<lang>` (getTVSeasonEpisodesLocalized) shares the
// prefix and should still expire at once. Prisma has no regex filter, so "ends
// in a digit" is ten `endsWith` terms (TMDB language tags end in letters).
export const STALE_CALENDAR_GRACE_MS = 30 * 24 * 60 * 60 * 1000;
const DIGIT_ENDINGS = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"].map((d) => ({ key: { endsWith: d } }));
export const STALE_CALENDAR_KEY_SHAPES = [
  { key: { startsWith: "movie:", endsWith: ":release-info:v2" } },
  { key: { startsWith: "tv:", endsWith: ":calendar:v1" } },
  { key: { startsWith: "tv:", contains: ":season:" }, OR: DIGIT_ENDINGS },
];

export async function purgeExpiredTmdbCache(): Promise<void> {
  try {
    // The ratings namespaces AND the :details blobs are read through
    // getCacheStale/getCacheStaleMany, which deliberately never delete an expired
    // row — an expired row is still a HIT, served immediately and revalidated
    // after the response. This purge was the only thing deleting them, within one
    // SYNC_INTERVAL of expiry, collapsing those serve-stale windows to under an
    // hour and turning a stale hit into a cold miss for the rest of the row's
    // life. Reap each namespace on its own grace instead. The ratings prefixes
    // must carry `:tmdb:`: bare `mdblist:`/`omdb:` also match the list caches,
    // which should still expire immediately. The calendar feed's date blobs get
    // their own grace too (STALE_CALENDAR_KEY_SHAPES).
    await prisma.tmdbCache.deleteMany({
      // `NOT: { OR: [...] }`, not a bare `NOT: [...]`: the shapes are mutually
      // exclusive, so if a list-NOT compiled to NOT(a AND b) the exclusion would be
      // a silent no-op. The nested form is unambiguously "none of these shapes".
      where: {
        expiresAt: { lt: new Date() },
        NOT: { OR: [...STALE_RATINGS_KEY_PREFIXES, ...STALE_DETAILS_KEY_SHAPES, ...STALE_CALENDAR_KEY_SHAPES] },
      },
    });
    await prisma.tmdbCache.deleteMany({
      where: {
        expiresAt: { lt: new Date(Date.now() - STALE_RATINGS_GRACE_MS) },
        OR: STALE_RATINGS_KEY_PREFIXES,
      },
    });
    await prisma.tmdbCache.deleteMany({
      where: {
        expiresAt: { lt: new Date(Date.now() - STALE_DETAILS_GRACE_MS) },
        OR: STALE_DETAILS_KEY_SHAPES,
      },
    });
    await prisma.tmdbCache.deleteMany({
      where: {
        expiresAt: { lt: new Date(Date.now() - STALE_CALENDAR_GRACE_MS) },
        OR: STALE_CALENDAR_KEY_SHAPES,
      },
    });
  } catch (err) {
    console.error("[sync] TMDB cache purge failed:", err);
  }
}
