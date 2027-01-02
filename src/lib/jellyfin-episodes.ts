// Jellyfin episodes: the TVEpisodeCache walk, one show's episodes for
// fix-match, and one show's episode ids for watch sync. Episode-only queries
// can't be grouped into collections, so they carry no CollapseBoxSetItems
// flag (guardrail 37d's one exemption).
import { v, type Infer } from "./validate";
import { loose, looseString, parseEach } from "./media-server-payload";
import { jellyfinItemsUrl, type ItemsParam } from "./jellyfin-http";
import { forgetShortfall, isKnownShortfall, rememberShortfall, walkJellyfinSequential } from "./jellyfin-paging";
import { warnOnChange } from "./log-dedup";
import { getJellyfinSeriesItemIndex, parseJellyfinDate } from "./jellyfin-library";

export interface JellyfinTVEpisodeData {
  tmdbId: number;
  seasonNumber: number;
  episodeNumber: number;
  // DateCreated — when the episode reached the server; dates a season for the
  // never-watched report. The earliest across copies of a duplicated show.
  addedAt?: Date | null;
}

// One listed episode. Lenient fields (media-server-payload.ts); the
// season/episode checks below decide what counts.
const JellyfinEpisodeSchema = v.object({
  Id: looseString(),
  SeriesId: looseString(),
  ParentIndexNumber: loose(v.number()),
  IndexNumber: loose(v.number()),
  IndexNumberEnd: loose(v.number()),
  DateCreated: looseString(),
  LocationType: looseString(),
});
type JellyfinEpisode = Infer<typeof JellyfinEpisodeSchema>;

// The listed episodes that have a file. Jellyfin also keeps placeholder rows for
// missing and unaired episodes (LocationType "Virtual", created by metadata
// plugins); stored, they would show a season as complete that isn't. The query
// already excludes them — this is for a server that ignores the filter. An
// episode with no LocationType counts as on disk.
function episodesOnDisk(raw: readonly unknown[]): JellyfinEpisode[] {
  return parseEach(JellyfinEpisodeSchema, raw).filter((ep) => ep.LocationType !== "Virtual");
}

// A regular episode (season ≥ 1, episode ≥ 1): specials (season 0) and
// negative or fractional indices don't map to TMDB episode numbers.
function regularEpisode(ep: JellyfinEpisode): { season: number; episode: number } | null {
  if (!Number.isInteger(ep.ParentIndexNumber) || (ep.ParentIndexNumber as number) < 1) return null;
  if (!Number.isInteger(ep.IndexNumber) || (ep.IndexNumber as number) < 1) return null;
  return { season: ep.ParentIndexNumber as number, episode: ep.IndexNumber as number };
}

// A multi-episode file (S01E01-E02) is ONE Jellyfin item with IndexNumberEnd;
// the cache stores one row per episode, so every number in the range counts.
// Bounded so a bogus end can't fan a single item out into thousands of rows.
const MAX_EPISODES_PER_FILE = 32;
function episodeNumbersOf(ep: JellyfinEpisode, first: number): number[] {
  const end = ep.IndexNumberEnd;
  if (!Number.isInteger(end) || (end as number) <= first) return [first];
  const last = Math.min(end as number, first + MAX_EPISODES_PER_FILE - 1);
  const out: number[] = [];
  for (let n = first; n <= last; n++) out.push(n);
  return out;
}

function episodesQuery(baseUrl: string, parent: ItemsParam, fields: string, sortBy: string): string {
  return jellyfinItemsUrl(baseUrl, [
    parent,
    ["IncludeItemTypes", "Episode"],
    // Placeholders have no file (episodesOnDisk). Excluded by the server, so
    // TotalRecordCount counts what is served.
    ["ExcludeLocationTypes", "Virtual"],
    ["Recursive", "true"],
    ["Fields", fields],
    ["EnableImages", "false"],
    ["ImageTypeLimit", 0],
    ["SortBy", sortBy],
    ["SortOrder", "Ascending"],
  ]);
}

export async function getJellyfinTVEpisodes(
  baseUrl: string,
  apiKey: string,
  libraryIds?: Set<string>,
  seriesItemIdToTmdbId?: Map<string, number>,
  // A sync's lock (guardrail 41): the walk rejects at its next page.
  signal?: AbortSignal,
): Promise<JellyfinTVEpisodeData[]> {
  const seriesMap = seriesItemIdToTmdbId ?? await getJellyfinSeriesItemIndex(baseUrl, apiKey, libraryIds, signal);
  if (seriesMap.size === 0) return [];

  // One row per (tmdb id, season, episode); a show in two libraries keeps the
  // earliest arrival, which dates its season.
  const episodeMap = new Map<string, JellyfinTVEpisodeData>();
  const processEpisodes = (raw: unknown[]) => {
    for (const ep of episodesOnDisk(raw)) {
      const tmdbId = ep.SeriesId ? seriesMap.get(ep.SeriesId) : undefined;
      if (tmdbId == null) continue;
      const numbered = regularEpisode(ep);
      if (!numbered) continue;
      const addedAt = parseJellyfinDate(ep.DateCreated);
      for (const episodeNumber of episodeNumbersOf(ep, numbered.episode)) {
        const key = `${tmdbId}-${numbered.season}-${episodeNumber}`;
        const prev = episodeMap.get(key);
        if (!prev) {
          episodeMap.set(key, { tmdbId, seasonNumber: numbered.season, episodeNumber, addedAt });
        } else if (addedAt && (!prev.addedAt || addedAt < prev.addedAt)) {
          prev.addedAt = addedAt;
        }
      }
    }
  };

  const fields = "SeriesId,ParentIndexNumber,IndexNumber,IndexNumberEnd,DateCreated";
  const parents: ItemsParam[] = libraryIds?.size ? Array.from(libraryIds, (id) => ["ParentId", id] as const) : [null];
  for (const parent of parents) {
    await walkEpisodesWhole(episodesQuery(baseUrl, parent, fields, "DateCreated,SortName"), apiKey, processEpisodes, signal);
  }
  return Array.from(episodeMap.values());
}

// The library-wide walk feeds a whole-source REPLACE of the episode cache, and
// it is paged by offset: an episode removed mid-walk (an arr upgrade replacing
// a file) shifts every later one down, so the one at the next page boundary is
// never served, and a page that comes back short before the end drops the rest
// — while the walk still ends "healthy". So a walk that served fewer entries
// than page 0 counted is read again (`onPage` merges by episode, so a second
// pass only adds), the rule readByCount applies to the Movie/Series listing:
// short twice with a MOVED count rejects — a failed fetch, which keeps the
// stored cache — and short twice by the SAME count is a server that counts
// more than it serves, read as served and said once (guardrail 7b).
//
// Unlike that listing, a short page ENDS this walk, so a server that cuts a
// page the same way twice (a scan in progress, an empty first page) is short
// by the same count too, and the replace would delete the whole unread tail.
// So the same-count reading is taken only for a small gap on a walk that
// served something; a larger one rejects on every run, which leaves the
// stored cache stale rather than cut.
//
// A delete and an add together keep the count while an episode still falls
// between two pages, so the walk also checks its page boundaries
// (walkJellyfinSequential's `onBoundaryDrift`): drift is read again, and drift
// on the second read rejects.
const EPISODE_SHORTFALL_TOLERANCE = 0.01;
function withinShortfallTolerance(total: number, served: number): boolean {
  return served > 0 && total - served <= Math.ceil(total * EPISODE_SHORTFALL_TOLERANCE);
}

async function walkEpisodesWhole(
  query: string,
  apiKey: string,
  onPage: (items: unknown[]) => void,
  signal: AbortSignal | undefined,
): Promise<void> {
  const read = async () => {
    let served = 0;
    let drifted = false;
    const total = await walkJellyfinSequential(query, apiKey, (items) => {
      served += items.length;
      onPage(items);
    }, undefined, signal, { onBoundaryDrift: () => { drifted = true; } });
    return { served, total, drifted };
  };
  const key = `jellyfin-episode-shortfall:${query}`;
  const first = await read();
  if (!first.drifted && (first.total === null || first.served >= first.total)) {
    forgetShortfall(key);
    return;
  }
  if (!first.drifted && isKnownShortfall(key, first.total as number, first.served)) return;
  const second = await read();
  // Drift on the second read too: the listing is changing under the read, and
  // a replace from either read could drop an episode. A failed fetch keeps
  // the stored cache.
  if (second.drifted) throw new Error("Jellyfin episode listing changed while it was read");
  if (second.total === null || second.served >= second.total) {
    forgetShortfall(key);
    return;
  }
  if (second.total !== first.total || !withinShortfallTolerance(second.total, second.served)) {
    throw new Error(`Jellyfin episode listing came back short: ${second.served} of ${second.total} items`);
  }
  rememberShortfall(key, second.total, second.served);
  warnOnChange(
    key,
    `${second.served}/${second.total}`,
    `[jellyfin] the episode listing reports ${second.total} item(s) but serves ${second.served}; read as served`,
  );
}

export async function getJellyfinEpisodesForShow(
  baseUrl: string,
  apiKey: string,
  seriesId: string,
  tmdbId: number,
  signal?: AbortSignal,
): Promise<JellyfinTVEpisodeData[]> {
  // One row per (season, episode): two versions of an episode keep the earlier
  // arrival, as the library-wide path does.
  const episodes = new Map<string, JellyfinTVEpisodeData>();
  // DateCreated as in getJellyfinTVEpisodes: fix-match rebuilds the show's
  // TVEpisodeCache rows from here, and an undated episode makes its season
  // `unobservable` on the never-watched report (14d).
  // The same whole-listing walk as the library-wide path: fix-match REPLACES
  // the show's cached episodes with this answer, so a listing that served
  // fewer episodes than it counted (or drifted at a page boundary) is read
  // again and then rejects — never written as the show's whole cache. The
  // recent-only per-series refresh (/api/sync/jellyfin) catches the rejection
  // and writes nothing that run.
  await walkEpisodesWhole(
    episodesQuery(baseUrl, ["ParentId", seriesId], "ParentIndexNumber,IndexNumber,IndexNumberEnd,DateCreated", "DateCreated,SortName"),
    apiKey,
    (raw) => {
      for (const ep of episodesOnDisk(raw)) {
        const numbered = regularEpisode(ep);
        if (!numbered) continue;
        const addedAt = parseJellyfinDate(ep.DateCreated);
        for (const episodeNumber of episodeNumbersOf(ep, numbered.episode)) {
          const key = `${numbered.season}-${episodeNumber}`;
          const prev = episodes.get(key);
          if (!prev) episodes.set(key, { tmdbId, seasonNumber: numbered.season, episodeNumber, addedAt });
          else if (addedAt && (!prev.addedAt || addedAt < prev.addedAt)) prev.addedAt = addedAt;
        }
      }
    },
    signal,
  );
  return Array.from(episodes.values());
}

// One episode's own item Id, for watch sync (watch-sync.ts) — which marks an
// episode played by Id, so it needs the Id getJellyfinEpisodesForShow drops.
// Season 0 (specials) is kept here; the planner decides whether to use it.
export interface JellyfinEpisodeId {
  seasonNumber: number;
  episodeNumber: number;
  // IndexNumberEnd for a multi-episode file (S01E01-E02); null otherwise.
  episodeNumberEnd: number | null;
  itemId: string;
}

// `signal` REJECTS the walk at its next page (guardrail 41): a cut listing
// never reads as the whole series.
export async function getJellyfinEpisodeIds(
  baseUrl: string,
  apiKey: string,
  seriesId: string,
  signal?: AbortSignal,
): Promise<JellyfinEpisodeId[]> {
  // Keyed by item Id so a completeness re-read merges instead of duplicating.
  const byId = new Map<string, JellyfinEpisodeId>();
  await walkEpisodesWhole(
    episodesQuery(baseUrl, ["ParentId", seriesId], "ParentIndexNumber,IndexNumber,IndexNumberEnd", "SortName"),
    apiKey,
    (raw) => {
      for (const ep of episodesOnDisk(raw)) {
        if (!ep.Id || ep.Id.length > 256) continue;
        if (!Number.isInteger(ep.ParentIndexNumber) || (ep.ParentIndexNumber as number) < 0) continue;
        if (!Number.isInteger(ep.IndexNumber) || (ep.IndexNumber as number) < 0) continue;
        const end = Number.isInteger(ep.IndexNumberEnd) && (ep.IndexNumberEnd as number) > (ep.IndexNumber as number)
          ? (ep.IndexNumberEnd as number)
          : null;
        byId.set(ep.Id, { seasonNumber: ep.ParentIndexNumber as number, episodeNumber: ep.IndexNumber as number, episodeNumberEnd: end, itemId: ep.Id });
      }
    },
    signal,
  );
  return Array.from(byId.values());
}
