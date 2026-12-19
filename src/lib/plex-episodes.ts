// Plex episodes: the TVEpisodeCache walk (every show section's type=4
// listing), one show's episodes for fix-match, and one show's episode keys
// for watch sync.
import { mapLimit } from "./concurrency";
import { v, type Infer } from "./validate";
import { idKey, loose, looseList, looseString, numberish, parseEach } from "./media-server-payload";
import { assertPlexWalkComplete, plexFetchAllPages, plexUrl } from "./plex-http";
import { extractAllTmdbIds, firstPartFile, PlexMetadataItemSchema } from "./plex-metadata";
import { getPlexLibrarySections, plexAddedAtDate, walkPlexSection, type PlexSection } from "./plex-library";

export interface PlexTVEpisodeData {
  tmdbId: number;
  seasonNumber: number;
  episodeNumber: number;
  // When the episode reached the server — dates a season for the never-watched
  // report. The earliest across sections when a show sits in several.
  addedAt?: Date | null;
}

// An episode entry of a type=4 listing or a show's allLeaves. Lenient fields
// (media-server-payload.ts); the season/episode checks below decide.
const PlexEpisodeSchema = v.object({
  ratingKey: loose(idKey),
  grandparentRatingKey: loose(idKey),
  parentIndex: loose(v.number()),
  index: loose(v.number()),
  // Present on the type=4 section listing — the same file attribute the movie
  // branch reads from /all at type=1. Consumed only when the caller asked for
  // episode file paths (episodeFilePathsOut).
  Media: looseList(v.object({ Part: looseList(v.object({ file: looseString() })) })),
  addedAt: loose(numberish),
});
type PlexEpisode = Infer<typeof PlexEpisodeSchema>;

// A regular episode (season ≥ 1, episode ≥ 1): specials and unnumbered
// entries don't map to TMDB episode numbers.
function regularEpisode(ep: PlexEpisode): { season: number; episode: number } | null {
  const { parentIndex, index } = ep;
  if (!isWholeNumber(parentIndex) || parentIndex < 1) return null;
  if (!isWholeNumber(index) || index < 1) return null;
  return { season: parentIndex, episode: index };
}

// Number.isInteger as a type guard, so the checked value needs no cast.
function isWholeNumber(n: unknown): n is number {
  return Number.isInteger(n);
}

function episodeAddedAt(ep: PlexEpisode): Date | null {
  // Out of the Date range reads as missing (plexAddedAtDate), never an
  // Invalid Date that fails the episode-cache write.
  return ep.addedAt !== undefined && ep.addedAt > 0 ? plexAddedAtDate(ep.addedAt) : null;
}

/** getPlexTVEpisodes' optional inputs and outputs. */
export interface PlexTVEpisodeOptions {
  signal?: AbortSignal;
  /**
   * The precomputed map names ONLY the shows to refresh (a recent-only Resync's
   * window, a file-path patch of the shows just written), not a whole library.
   * When it holds at most PLEX_PER_SHOW_EPISODE_MAX shows each one is read
   * through its own allLeaves instead of paging every show section's type=4
   * listing and filtering it here. Never set by the full sync, which wants
   * every show anyway.
   */
  showsOnly?: boolean;
}

// The most shows a `showsOnly` walk reads one by one; past it the section
// listing is fewer requests. The twin of the Jellyfin Resync's
// PER_SERIES_EPISODE_REFRESH_MAX.
export const PLEX_PER_SHOW_EPISODE_MAX = 50;

export async function getPlexTVEpisodes(
  serverUrl: string,
  token: string,
  selectedKeys?: Set<string>,
  sections?: PlexSection[],
  // The ratingKey → tmdb ids map accumulated by getPlexTmdbIds' type=2 walk in
  // the SAME sync run. When provided, the per-section type=2 re-walk below is
  // skipped — the full sync used to page every show section twice for the
  // identical listing. ratingKeys are server-local: only pass a map built
  // against the same serverUrl/instance.
  precomputedRatingKeyToTmdb?: Map<string, number[]>,
  // Captures the first episode file path per show (grandparentRatingKey) from
  // the type=4 listing. The library walk reads no show path (a show item
  // carries no file), so this is where every sync gets one: it patches these
  // onto the TV rows it wrote (patchPlexShowFilePaths).
  episodeFilePathsOut?: Map<string, string>,
  opts: PlexTVEpisodeOptions = {},
): Promise<PlexTVEpisodeData[]> {
  const { signal } = opts;
  if (opts.showsOnly && precomputedRatingKeyToTmdb && precomputedRatingKeyToTmdb.size <= PLEX_PER_SHOW_EPISODE_MAX) {
    // At most 3 shows at once, like the section walk below. Each read checks the
    // envelope (plexFetchAllPages) and REJECTS at its next page once `signal`
    // aborts (guardrail 41), so a lost lock never yields a partial list.
    //
    // A show whose own listing came back short (Plex mid-refresh on that show)
    // is DROPPED from the list, not thrown: every caller of this path merges
    // (insert-only, scoped to the tuples it re-inserts) or patches paths, so a
    // dropped show keeps its stored rows, while a throw would cancel every
    // other show of the window too. A replacing caller (fix-match's recache,
    // getPlexEpisodesForShow) keeps the throw.
    const perShow = await mapLimit(Array.from(precomputedRatingKeyToTmdb), 3, ([showKey, tmdbIds]) =>
      walkShowEpisodes(serverUrl, token, showKey, tmdbIds, episodeFilePathsOut, signal, "drop"),
    );
    return mergeEpisodeCopies(perShow.flat());
  }
  const allSections = sections ?? await getPlexLibrarySections(serverUrl, token, signal);
  const showSections = allSections.filter(
    (s) => s.type === "show" && (!selectedKeys?.size || selectedKeys.has(s.key))
  );

  // A few sections at a time: each is a paginated walk (two when the show map is not precomputed) on the Plex server.
  const sectionResults = await mapLimit(showSections, 3, async (section) => {
    const ratingKeyToTmdb = precomputedRatingKeyToTmdb ?? await walkShowTmdbIds(serverUrl, token, section.key, signal);
    if (ratingKeyToTmdb.size === 0) return [] as PlexTVEpisodeData[];
    return walkSectionEpisodes(serverUrl, token, section.key, ratingKeyToTmdb, episodeFilePathsOut, signal);
  });

  return mergeEpisodeCopies(sectionResults.flat());
}

// A section's show ratingKey → tmdb ids, for a caller without the library
// walk's map. Multi-valued to match the availability path (extractAllTmdbIds):
// a Plex-merged show carries several tmdb:// GUIDs, and taking only the first
// one marked the other id "available" at show level while its TVEpisodeCache
// stayed empty — every season/episode rendered missing and users re-requested
// content already on disk.
async function walkShowTmdbIds(serverUrl: string, token: string, sectionKey: string, signal?: AbortSignal): Promise<Map<string, number[]>> {
  const walked = new Map<string, number[]>();
  await walkPlexSection(serverUrl, token, { sectionKey, plexType: 2, includeGuids: true }, PlexMetadataItemSchema, (batch) => {
    for (const show of batch) {
      if (!show.ratingKey) continue;
      const tmdbIds = extractAllTmdbIds(show);
      if (tmdbIds.length > 0) walked.set(show.ratingKey, tmdbIds);
    }
  }, signal);
  return walked;
}

async function walkSectionEpisodes(
  serverUrl: string,
  token: string,
  sectionKey: string,
  ratingKeyToTmdb: Map<string, number[]>,
  episodeFilePathsOut: Map<string, string> | undefined,
  signal?: AbortSignal,
): Promise<PlexTVEpisodeData[]> {
  const episodes: PlexTVEpisodeData[] = [];
  await walkPlexSection(serverUrl, token, { sectionKey, plexType: 4 }, PlexEpisodeSchema, (batch) => {
    for (const ep of batch) {
      const showKey = ep.grandparentRatingKey;
      const tmdbIds = showKey ? ratingKeyToTmdb.get(showKey) : undefined;
      if (!showKey || !tmdbIds) continue;
      // First-wins per show; captured even for episodes the index filters
      // below skip (a specials-only file is still a real path).
      if (episodeFilePathsOut && !episodeFilePathsOut.has(showKey)) {
        const file = firstPartFile(ep);
        if (file) episodeFilePathsOut.set(showKey, file);
      }
      const numbered = regularEpisode(ep);
      if (!numbered) continue;
      const addedAt = episodeAddedAt(ep);
      for (const tmdbId of tmdbIds) {
        episodes.push({ tmdbId, seasonNumber: numbered.season, episodeNumber: numbered.episode, addedAt });
      }
    }
  }, signal);
  return episodes;
}

// One show's episodes through its allLeaves, mapped exactly as the section
// walk maps them (every tmdb id the show answers to, the first file path).
async function walkShowEpisodes(
  serverUrl: string,
  token: string,
  showKey: string,
  tmdbIds: readonly number[],
  episodeFilePathsOut: Map<string, string> | undefined,
  signal: AbortSignal | undefined,
  // What a short listing means. "throw": the caller REPLACES the show's cached
  // episodes, so a cut list must fail. "drop": the caller merges, so the show
  // is left out (an empty list) and its stored rows stay.
  onShort: ShortShowListing,
): Promise<PlexTVEpisodeData[]> {
  const episodes: PlexTVEpisodeData[] = [];
  if (tmdbIds.length === 0) return episodes;
  const walk = await plexFetchAllPages(
    plexUrl(serverUrl, `/library/metadata/${encodeURIComponent(showKey)}/allLeaves`),
    token,
    (raw) => {
      for (const ep of parseEach(PlexEpisodeSchema, raw)) {
        if (episodeFilePathsOut && !episodeFilePathsOut.has(showKey)) {
          const file = firstPartFile(ep);
          if (file) episodeFilePathsOut.set(showKey, file);
        }
        const numbered = regularEpisode(ep);
        if (!numbered) continue;
        const addedAt = episodeAddedAt(ep);
        for (const tmdbId of tmdbIds) {
          episodes.push({ tmdbId, seasonNumber: numbered.season, episodeNumber: numbered.episode, addedAt });
        }
      }
    },
    signal,
  );
  // A short listing (Plex mid-refresh) is a failed read, never a show with
  // fewer episodes — the same rule as the section walk (walkPlexSection).
  try {
    assertPlexWalkComplete(walk, `show ${showKey} allLeaves`);
  } catch (err) {
    if (onShort === "throw") throw err;
    console.warn(`[plex] ${err instanceof Error ? err.message : String(err)}; show left out of this merge, its cached episodes kept`);
    return [];
  }
  return episodes;
}

/** What walkShowEpisodes does with a show whose listing came back short. */
type ShortShowListing = "throw" | "drop";

// One row per (tmdb id, season, episode); a show in several sections keeps
// the earliest arrival, which dates its season.
function mergeEpisodeCopies(all: readonly PlexTVEpisodeData[]): PlexTVEpisodeData[] {
  const episodeMap = new Map<string, PlexTVEpisodeData>();
  for (const ep of all) {
    const key = `${ep.tmdbId}-${ep.seasonNumber}-${ep.episodeNumber}`;
    const prev = episodeMap.get(key);
    if (!prev) episodeMap.set(key, ep);
    else if (ep.addedAt && (!prev.addedAt || ep.addedAt < prev.addedAt)) episodeMap.set(key, { ...prev, addedAt: ep.addedAt });
  }
  return Array.from(episodeMap.values());
}

export async function getPlexEpisodesForShow(
  serverUrl: string,
  token: string,
  ratingKey: string,
  tmdbId: number,
  opts: { signal?: AbortSignal } = {},
): Promise<PlexTVEpisodeData[]> {
  // Mapped exactly as getPlexTVEpisodes does: fix-match rebuilds a show's
  // TVEpisodeCache rows from this helper, and one undated episode makes its
  // season `unobservable` on the never-watched report (14d). Fix-match
  // REPLACES the show's cached episodes with this list: a short one (a walk
  // during the refresh it just started) must fail, not drop episodes.
  return walkShowEpisodes(serverUrl, token, ratingKey, [tmdbId], undefined, opts.signal, "throw");
}

export interface PlexEpisodeKey {
  seasonNumber: number;
  episodeNumber: number;
  episodeNumberEnd: number | null;
  itemId: string;
}

/**
 * Every episode of a show with its own ratingKey (season 0 included). `signal`
 * REJECTS the walk at its next page (guardrail 41), and a listing that came back
 * short throws: a cut listing never reads as the whole show.
 */
export async function getPlexEpisodeKeys(serverUrl: string, token: string, showKey: string, signal?: AbortSignal): Promise<PlexEpisodeKey[]> {
  if (!/^\d{1,20}$/.test(showKey)) return [];
  const out: PlexEpisodeKey[] = [];
  const walk = await plexFetchAllPages(
    plexUrl(serverUrl, `/library/metadata/${showKey}/allLeaves`),
    token,
    (raw) => {
      for (const ep of parseEach(PlexEpisodeSchema, raw)) {
        const key = ep.ratingKey ?? "";
        if (!/^\d{1,20}$/.test(key)) continue;
        const { parentIndex, index } = ep;
        if (!isWholeNumber(parentIndex) || parentIndex < 0) continue;
        if (!isWholeNumber(index) || index < 0) continue;
        out.push({ seasonNumber: parentIndex, episodeNumber: index, episodeNumberEnd: null, itemId: key });
      }
    },
    signal,
  );
  assertPlexWalkComplete(walk, `show ${showKey} allLeaves`);
  return out;
}
