import { inListChunks } from "@/lib/in-list-chunks";
import { NextRequest, NextResponse } from "next/server";
import { readJsonCappedOr } from "@/lib/body-size";
import { prisma } from "@/lib/prisma";
import { getPlexTmdbIds, getPlexTVEpisodes, getPlexLibrarySections, type PlexLegacyGuidRef, type PlexSection, type PlexTVEpisodeData } from "@/lib/plex";
import { plexLibraryRow } from "@/lib/library-rows";
import { resolvePlexLegacyGuidsDetailed, mergeResolvedLegacyItems, storedRowsLostToLegacyShortfall, legacyShortfallError } from "@/lib/plex-legacy-resolve";
import { getPlexConfig } from "@/lib/plex-config";
import { type MediaInstanceKey, DEFAULT_MEDIA_INSTANCE, plexSettingKey } from "@/lib/media-instances";
import { getMediaInstancesChecked } from "@/lib/media-instance-registry";
import { forgetWarnOnChange, warnOnChange } from "@/lib/log-dedup";
import { getCronActor, type CronActor } from "@/lib/cron-auth";
import { cronSkippedResponse, withCronRunRecording } from "@/lib/cron-history";
import { BATCH_TX_TIMEOUT, batchCreateMany } from "@/lib/batch-write";
import { mergeRecentEpisodesForSource, replaceEpisodeCacheForSource } from "@/lib/episode-cache";
import { lockLibraryInTx, patchPlexShowFilePaths, replacePlexLibraryForInstances, type PlexLibraryRow } from "@/lib/library-staging";
import { markResyncedLibrary } from "@/lib/available-marking";
import { deduplicatePlexRowsByRatingKey, lostCanonicalKeys, withoutLostShowKeys } from "@/lib/plex-dedupe";
import { translatorForRequest } from "@/lib/i18n/server-locale";
import { PLEX_RESYNC_LOCK_ID } from "@/lib/advisory-lock";
import { libraryJobResponse, startLibraryJob, wantsBackgroundRun } from "@/lib/library-sync-jobs";
import {
  RECENT_WINDOW_MS,
  noteEpisodeCacheOwner,
  ownsEpisodeCache,
  parseLibrarySelection,
  resyncJobKey,
  resyncTarget,
  resyncWindDownResponse,
  runResyncHoldingLock,
  finishResync,
  stampResyncSuccess,
  type HoldLock,
} from "@/lib/library-resync";

export async function POST(request: NextRequest) {
  const t = translatorForRequest(request);
  const actor = await getCronActor(request);
  if (!actor) {
    return NextResponse.json({ error: t("apiAdmin.common.forbidden") }, { status: 403 });
  }

  // Read here, before the run: the background flag is decided by it.
  const rawBody = await readJsonCappedOr<Record<string, unknown>>(request, 8192, {});
  if (rawBody instanceof NextResponse) return rawBody;

  // Single-flight: a second resync (two admin clicks, a cron call) skips instead
  // of walking the whole Plex library again beside the first. The lock is held
  // until the episode-cache refresh has finished too, though the caller is
  // answered as soon as the library half is done (runResyncHoldingLock).
  const run = (answer: "early" | "onRelease" = "early") => withCronRunRecording("plex-sync", () => runResyncHoldingLock(
    PLEX_RESYNC_LOCK_ID,
    (signal, hold) => syncPlex(request, rawBody, actor, signal, hold),
    // X-Cron-Skipped keeps a busy answer out of the ledger (no run happened).
    () => cronSkippedResponse("plex sync already running"),
    answer,
  ));
  // An admin's { async: true } runs in the background and is polled with GET
  // ?job= (library-sync-jobs.ts): a full walk outlasts a reverse proxy's hold.
  // Every other caller keeps the synchronous answer.
  if (actor.trigger === "admin" && wantsBackgroundRun(rawBody)) {
    // The job reports done only once the lock is free: the button posts the
    // service's next server as soon as it does, and that request needs the lock.
    return startLibraryJob(actor.userId, resyncJobKey("plex", rawBody), () => run("onRelease"));
  }
  return run();
}

// The background resync's answer, for the admin who started it.
export async function GET(request: NextRequest) {
  const t = translatorForRequest(request);
  const actor = await getCronActor(request);
  if (!actor || actor.trigger !== "admin") {
    return NextResponse.json({ error: t("apiAdmin.common.forbidden") }, { status: 403 });
  }
  return libraryJobResponse(actor.userId, request.nextUrl.searchParams.get("job") ?? "", t);
}

type PlexServer = { serverUrl: string; token: string; selectedKeys: Set<string> | undefined };
type PlexFetch = {
  sections: PlexSection[];
  movieIds: Awaited<ReturnType<typeof getPlexTmdbIds>>;
  tvIds: Awaited<ReturnType<typeof getPlexTmdbIds>>;
  /** The show walk's ratingKey → tmdb ids (legacy-agent shows resolved). */
  ratingKeyToTmdb: Map<string, number[]>;
};

// The episode-cache owner note, or — when the registry could not be read — why
// the cache was left alone this run (guardrail 7b: once per change).
function noteRegistryForEpisodeCache(readable: boolean, registeredServers: number): void {
  const key = "sync/plex:episode-cache-registry";
  if (readable) {
    forgetWarnOnChange(key);
    noteEpisodeCacheOwner("plex", registeredServers);
    return;
  }
  warnOnChange(
    key,
    "unreadable",
    "[sync/plex] the Plex server registry could not be read — leaving the shared TVEpisodeCache to the orchestrator.",
  );
}

// Resyncs ONE Plex server — the default ("") unless the body names another via
// `instance`. Every library read/delete is scoped to that server's
// serverInstance, so resyncing one can never wipe or mask another's rows.
//
// TVEpisodeCache is the exception that needs care: it has NO serverInstance
// column, so every Plex server's episodes share one `source: "plex"` namespace
// and the only correct rewrite is a whole-table one built from EVERY server (the
// orchestrator's job, where it is gated on all instances having been fetched).
// A single-server resync cannot produce that union, so it rewrites the cache
// ONLY when it is the sole configured Plex server. With more than one it leaves
// the cache alone — rewriting from this server alone would destroy every other
// Plex server's episode rows until the next orchestrator run.
async function syncPlex(request: NextRequest, rawBody: Record<string, unknown>, actor: CronActor, signal: AbortSignal, hold: HoldLock): Promise<Response> {
  const t = translatorForRequest(request);
  const target = resyncTarget(rawBody);
  if (!target) {
    return NextResponse.json({ error: t("apiAdmin.common.invalidInstance") }, { status: 400 });
  }
  const { recentOnly, instance } = target;

  // getMediaInstancesChecked, NOT getSyncableMediaInstances: the latter probes each
  // instance with a setting.findMany, and this path is held to the same
  // findUnique-only read shape as the other per-instance config readers
  // (guardrail 35).
  const [plexConfig, librariesRow, plexInstancesRead] = await Promise.all([
    getPlexConfig(instance),
    prisma.setting.findUnique({ where: { key: plexSettingKey(instance, "Libraries") } }),
    getMediaInstancesChecked("plex"),
  ]);
  const plexInstances = plexInstancesRead.instances;
  // An unreadable registry lists only the default server. Counted as it is, this
  // resync would read as the episode cache's sole owner and rewrite the shared
  // namespace from this one server, wiping every named server's episodes; nor is
  // it a complete picture for the orchestrator's success stamp.
  const registryReadable = plexInstancesRead.readable;

  if (!plexConfig.url || !plexConfig.token) {
    return NextResponse.json({ error: t("apiAdmin.common.plexNotConfigured") }, { status: 400 });
  }

  // The slug must be REGISTERED, not merely shape-valid: leftover Setting rows
  // from a pre-cleanup de-registration can still satisfy the config check, and
  // an unregistered slug would skip the restricted-visibility gate (the registry
  // entry carries `restricted`) and — on a deployment whose registry holds only
  // the default — take the episode-cache-owner branch and rewrite the shared
  // TVEpisodeCache from a ghost server.
  if (instance !== DEFAULT_MEDIA_INSTANCE && !plexInstances.some((i) => i.slug === instance)) {
    return NextResponse.json({ error: t("apiAdmin.sync.unknownPlexInstance") }, { status: 400 });
  }

  const server: PlexServer = {
    serverUrl: plexConfig.url.replace(/\/$/, ""),
    token: plexConfig.token,
    selectedKeys: parseLibrarySelection(librariesRow?.value),
  };
  const ownsCache = registryReadable && ownsEpisodeCache(plexInstances.length);

  let fetched: PlexFetch;
  try {
    fetched = await fetchPlexLibrary(server, instance, recentOnly, signal);
  } catch (err) {
    // Guardrail 41: a walk the lock's abort ended REJECTS (never a partial
    // library) before anything was written, so the stored rows stand. Plex did
    // not fail — the lock went — so the answer is the wind-down, not 502.
    if (signal.aborted) return resyncWindDownResponse(t);
    console.error("[sync/plex] Failed to fetch library:", err instanceof Error ? err.message : String(err));
    return NextResponse.json({ error: t("apiAdmin.sync.plexUnreachable") }, { status: 502 });
  }
  const { movieIds, tvIds } = fetched;

  // Guardrail 41: the lock is gone (timed out, or its connection dropped), so a
  // second resync may already be running. Stop before writing anything; return,
  // never throw.
  if (signal.aborted) return resyncWindDownResponse(t);

  noteRegistryForEpisodeCache(registryReadable, plexInstances.length);
  // Deduped BEFORE the episode walk starts: the walk reads each show's tmdb ids
  // from `showKeys`, which no longer names a title on a conflated key it lost.
  const { finalMovieRows, finalTvRows, droppedMovieIds, droppedTvIds, showKeys } = await dedupedPlexRows(fetched, instance);
  // As the only Plex server this resync also maintains the shared episode
  // cache: a full resync rewrites it, a recentOnly one merges in the episodes of
  // the shows its window returned (insert-only, guardrail 13) — never a crawl
  // of the whole library. The crawl starts now, beside the library write below,
  // and is HELD: the lock stays taken until it has written
  // (runResyncHoldingLock). It captures the show file paths on the way.
  const cacheWalk = ownsCache
    // recentOnly: `showKeys` is only the window's shows, so a small window reads
    // each show directly instead of paging every show section.
    ? walkPlexEpisodes(server, fetched.sections, async () => showKeys, signal, recentOnly)
    : null;
  if (cacheWalk) hold(cacheWalk.then(({ episodes }) => writePlexEpisodeCache(episodes, recentOnly, signal)));

  const writtenShows = recentOnly
    ? await insertRecentPlexRows(instance, finalMovieRows, finalTvRows)
    : await replaceInstanceRows(instance, finalMovieRows, finalTvRows);

  // The TV rows just written carry no file path (a show item has none); the
  // type=4 episode listing does. The cache crawl captures them when it runs;
  // otherwise a walk of only the shows this run wrote reads them: the section's
  // type=4 listing, or — for a recent-only window of a few shows — each show's
  // own allLeaves (getPlexTVEpisodes' `showsOnly`). Registered AFTER the awaited library write above — that
  // ordering is what guarantees the full replace can't delete the patched rows.
  const pathWalk = cacheWalk ?? (writtenShows.size > 0
    ? walkPlexEpisodes(server, fetched.sections, async () => onlyShows(showKeys, writtenShows), signal, recentOnly)
    : null);
  if (pathWalk) hold(pathWalk.then(({ episodes, filePaths }) => patchShowFilePaths(instance, episodes, onlyShows(filePaths, writtenShows), signal)));

  // Keeps the orchestrator's 24h-stale fallback from firing falsely when the
  // admin resyncs more recently than the orchestrator runs.
  if (registryReadable) await stampResyncSuccess("plex", { instance, recentOnly, registeredServers: plexInstances.length });

  if (signal.aborted) return resyncWindDownResponse(t);

  // Ids the dedupe dropped never get a library row, so they must not reach the
  // marking pass — it would flip requests AVAILABLE (and notify) for titles
  // every badge reader calls missing (mirrors the orchestrator's removePresence
  // reconciliation).
  const { checked, marked } = await markResyncedLibrary({
    source: "plex",
    instance: plexInstances.find((i) => i.slug === instance),
    library: { movieIds, tvIds },
    dropped: { movieIds: droppedMovieIds, tvIds: droppedTvIds },
    scopeToLibrary: recentOnly,
    logScope: "sync/plex",
  });

  return finishResync("plex", actor, { movies: movieIds.size, tv: tvIds.size, checked, marked, recentOnly });
}

// The movie and show walks plus legacy-agent resolution — the same wiring as the
// orchestrator's Plex arm. recentOnly reads /recentlyAdded bounded by
// RECENT_WINDOW_MS (addedAt-desc, early-stop once a whole page predates it);
// without the bound the "incremental" path would page the ENTIRE section.
// Throws on any upstream failure, on a listing that came back short of the
// server's own count, and when `signal` (the resync's lock) aborts mid-walk. A
// full resync also throws when legacy-agent lookups did not all answer and a
// stored row depends on one (the replace would delete it); recentOnly only
// inserts, so nothing is lost there.
async function fetchPlexLibrary(
  { serverUrl, token, selectedKeys }: PlexServer,
  instance: MediaInstanceKey,
  recentOnly: boolean,
  signal: AbortSignal,
): Promise<PlexFetch> {
  const recentSinceEpochSec = recentOnly ? Math.floor((Date.now() - RECENT_WINDOW_MS) / 1000) : undefined;
  const ratingKeyToTmdb = new Map<string, number[]>();
  const movieLegacy = new Map<string, PlexLegacyGuidRef>();
  const tvLegacy = new Map<string, PlexLegacyGuidRef>();
  const sections = await getPlexLibrarySections(serverUrl, token, signal);
  const [movieIds, tvIds] = await Promise.all([
    getPlexTmdbIds(serverUrl, token, "MOVIE", { recentOnly, selectedKeys, sections, legacyOut: movieLegacy, recentSinceEpochSec, signal }),
    getPlexTmdbIds(serverUrl, token, "TV", {
      recentOnly,
      selectedKeys,
      sections,
      ratingKeyToTmdbOut: ratingKeyToTmdb,
      legacyOut: tvLegacy,
      recentSinceEpochSec,
      signal,
    }),
  ]);
  const [resolvedMovies, resolvedTv] = await Promise.all([
    resolvePlexLegacyGuidsDetailed(movieLegacy, "MOVIE"),
    resolvePlexLegacyGuidsDetailed(tvLegacy, "TV"),
  ]);
  if (!recentOnly) {
    const lost = await storedRowsLostToLegacyShortfall(instance, [
      { refs: movieLegacy, resolution: resolvedMovies },
      { refs: tvLegacy, resolution: resolvedTv },
    ]);
    if (lost > 0) throw legacyShortfallError(instance, lost);
  }
  mergeResolvedLegacyItems(resolvedMovies.items, movieIds);
  mergeResolvedLegacyItems(resolvedTv.items, tvIds, ratingKeyToTmdb);
  return { sections, movieIds, tvIds, ratingKeyToTmdb };
}

// `serverInstance` is NOT optional on these rows. Every delete on this path is
// scoped to `instance`, so omitting it on the insert would make a named-instance
// resync delete that server's rows and re-insert them under the schema default
// "" — moving the whole library onto the DEFAULT server. That silently
// un-restricts a `restricted` server (slug "" is visible to everyone) and drops
// its server-local ratingKeys into the default's namespace, where a later
// fix-match would address the wrong server. The row shape is shared with the
// orchestrator (library-rows.ts); the ratingKey dedupe too (guardrail 37b).
async function dedupedPlexRows(fetched: PlexFetch, instance: MediaInstanceKey) {
  const { movieIds, tvIds } = fetched;
  const movieRows = Array.from(movieIds.entries()).map(([tmdbId, d]) => plexLibraryRow(tmdbId, d, "MOVIE", instance));
  const tvRows    = Array.from(tvIds.entries()).map(([tmdbId, d])    => plexLibraryRow(tmdbId, d, "TV", instance));
  const finalMovieRows = await deduplicatePlexRowsByRatingKey(movieRows, "MOVIE", instance, "sync/plex");
  const finalTvRows    = await deduplicatePlexRowsByRatingKey(tvRows,    "TV",    instance, "sync/plex");
  const dropped = (rows: { tmdbId: number }[], kept: { tmdbId: number }[]): Set<number> => {
    const keptIds = new Set(kept.map((r) => r.tmdbId));
    return new Set(rows.filter((r) => !keptIds.has(r.tmdbId)).map((r) => r.tmdbId));
  };
  return {
    finalMovieRows,
    finalTvRows,
    droppedMovieIds: dropped(movieRows, finalMovieRows),
    droppedTvIds: dropped(tvRows, finalTvRows),
    // The show walk's map without the titles the dedupe took off a key, for
    // the episode walk (the orchestrator's arm does the same).
    showKeys: withoutLostShowKeys(fetched.ratingKeyToTmdb, lostCanonicalKeys(tvRows, finalTvRows)),
  };
}

// Full replace of the rows belonging to `instance` ONLY; every other server's
// rows survive untouched. The shared staged swap takes advisory lock 2001,1
// inside its own short transaction — the same helper the orchestrator's Plex
// arm uses, so the two can never disagree. Returns the shows written.
async function replaceInstanceRows(instance: MediaInstanceKey, movieRows: PlexLibraryRow[], tvRows: PlexLibraryRow[]): Promise<Set<string>> {
  await replacePlexLibraryForInstances([{ slug: instance, rows: movieRows.concat(tvRows) }]);
  return showKeysOf(tvRows);
}

// recentOnly is INSERT-ONLY (guardrail 13): never a delete of this server's
// library — an empty window would nuke it. The one clear is the stale
// plexRatingKey → tmdbId mapping for a ratingKey about to be re-inserted under
// another title (an item Plex re-identified), scoped to EXACTLY those keys: a
// stored row whose canonical key arrives under another title loses the moved
// keys, and is deleted only when EVERY key it holds (guardrail 37c) moved — a
// row that keeps a copy the batch does not name is still that title on this
// server (the twin of reidentifiedJellyfinRows).
// Returns the shows it inserted: the only rows whose file path this run fills,
// so a stored row stays as the run found it.
async function insertRecentPlexRows(instance: MediaInstanceKey, movieRows: PlexLibraryRow[], tvRows: PlexLibraryRow[]): Promise<Set<string>> {
  // The already-present check is scoped to the instance being written: another
  // server's row for the same tmdbId must not mask inserting this server's own.
  const [existingMovieSet, existingTvSet] = await Promise.all([
    storedTmdbIds(instance, "MOVIE", movieRows),
    storedTmdbIds(instance, "TV", tvRows),
  ]);
  const newMovieRows = movieRows.filter((r) => !existingMovieSet.has(r.tmdbId));
  const newTvRows    = tvRows.filter((r)    => !existingTvSet.has(r.tmdbId));
  const incomingRatingKeys = [...newMovieRows, ...newTvRows]
    .map((r) => r.plexRatingKey)
    .filter((k): k is string => !!k);

  // Advisory lock 2001,1 serializes this with the orchestrator's swap and
  // fix-match (lockLibraryInTx).
  await prisma.$transaction(async (tx) => {
    await lockLibraryInTx(tx, "plex");
    if (incomingRatingKeys.length > 0) {
      // Scoped to the instance being written: the same small integer ratingKey
      // can legitimately exist on another server — only THIS server's mapping
      // is stale.
      // One awaited statement at a time (guardrail 23c), every list in chunks:
      // the window is bounded by time, not by count.
      const holders: PlexKeyHolderRow[] = [];
      for (const keys of inListChunks(incomingRatingKeys)) {
        const found = await tx.plexLibraryItem.findMany({
          where: { serverInstance: instance, plexRatingKey: { in: keys } },
          select: { tmdbId: true, mediaType: true, plexRatingKey: true, plexRatingKeys: true },
        });
        for (const r of found) holders.push(r);
      }
      const { remove, narrow } = reidentifiedPlexRows(holders, new Set(incomingRatingKeys));
      for (const rows of inListChunks(remove, STALE_ROW_CHUNK)) {
        await tx.plexLibraryItem.deleteMany({
          where: { serverInstance: instance, OR: rows.map((r) => ({ tmdbId: r.tmdbId, mediaType: r.mediaType })) },
        });
      }
      for (const n of narrow) {
        await tx.plexLibraryItem.updateMany({
          where: { serverInstance: instance, tmdbId: n.tmdbId, mediaType: n.mediaType },
          // The canonical copy moved: the next copy takes its place, and its
          // path is unknown until the next full sync (as fix-match's item move).
          data: n.canonical === undefined
            ? { plexRatingKeys: n.keys }
            : { plexRatingKey: n.canonical, plexRatingKeys: n.keys, filePath: null },
        });
      }
    }
    if (newMovieRows.length > 0) await batchCreateMany(tx.plexLibraryItem, newMovieRows);
    if (newTvRows.length    > 0) await batchCreateMany(tx.plexLibraryItem, newTvRows);
  }, { timeout: BATCH_TX_TIMEOUT });
  return showKeysOf(newTvRows);
}

// Two bind parameters per stale row.
const STALE_ROW_CHUNK = 5_000;

type PlexKeyHolderRow = { tmdbId: number; mediaType: "MOVIE" | "TV"; plexRatingKey: string | null; plexRatingKeys: string[] };

// The stored rows an incoming batch re-identifies, split by what is left of
// them. `remove`: every key the row holds (canonical plus `plexRatingKeys`,
// guardrail 37c) now arrives under another title. `narrow`: the row keeps a
// copy the batch does not name, so only the moved keys leave it, and a moved
// canonical key falls back to the next remaining copy (`canonical` set).
// Only keys arriving as another row's CANONICAL key count as moved, exactly as
// before: a key that merely rides another title's array is a conflated item
// (37c — never made exclusive on write). Pure.
function reidentifiedPlexRows(holders: readonly PlexKeyHolderRow[], incoming: ReadonlySet<string>): {
  remove: PlexKeyHolderRow[];
  narrow: Array<{ tmdbId: number; mediaType: "MOVIE" | "TV"; keys: string[]; canonical?: string }>;
} {
  const remove: PlexKeyHolderRow[] = [];
  const narrow: Array<{ tmdbId: number; mediaType: "MOVIE" | "TV"; keys: string[]; canonical?: string }> = [];
  for (const h of holders) {
    const keys = Array.from(new Set([...(h.plexRatingKey ? [h.plexRatingKey] : []), ...h.plexRatingKeys]));
    const rest = keys.filter((k) => !incoming.has(k));
    if (rest.length === keys.length) continue;
    if (rest.length === 0) {
      remove.push(h);
      continue;
    }
    const canonicalMoved = h.plexRatingKey !== null && incoming.has(h.plexRatingKey);
    narrow.push({ tmdbId: h.tmdbId, mediaType: h.mediaType, keys: rest, ...(canonicalMoved ? { canonical: rest[0] } : {}) });
  }
  return { remove, narrow };
}

// Which of `rows`' tmdbIds this server already stores for the type. The window
// is bounded by time, not by count, so the list is read in chunks, one after
// another (guardrail 23c).
async function storedTmdbIds(instance: MediaInstanceKey, mediaType: "MOVIE" | "TV", rows: readonly PlexLibraryRow[]): Promise<Set<number>> {
  const stored = new Set<number>();
  for (const ids of inListChunks(rows.map((r) => r.tmdbId))) {
    const found = await prisma.plexLibraryItem.findMany({
      where: { mediaType, serverInstance: instance, tmdbId: { in: ids } },
      select: { tmdbId: true },
    });
    for (const r of found) stored.add(r.tmdbId);
  }
  return stored;
}

// The ratingKeys of the TV rows a write produced: the rows the file-path patch
// may fill (it matches on plexRatingKey, the stored copy's key).
function showKeysOf(tvRows: readonly PlexLibraryRow[]): Set<string> {
  const keys = new Set<string>();
  for (const row of tvRows) if (row.plexRatingKey) keys.add(row.plexRatingKey);
  return keys;
}

// `map` narrowed to the given shows. Pure.
function onlyShows<V>(map: ReadonlyMap<string, V>, shows: ReadonlySet<string>): Map<string, V> {
  const out = new Map<string, V>();
  for (const [key, value] of map) if (shows.has(key)) out.set(key, value);
  return out;
}

interface PlexEpisodeWalk {
  episodes: PlexTVEpisodeData[] | null;
  filePaths: Map<string, string>;
}

// The type=4 episode walk over `showKeys`, returning the episodes together with
// each show's first file path. A failure logs and yields null episodes (the
// cache and the paths stay as they were); an empty list therefore really means
// "no episodes". When the lock is lost (guardrail 41) the walk stops — it
// rejects at its next page — and yields null without logging a failure.
async function walkPlexEpisodes(
  { serverUrl, token, selectedKeys }: PlexServer,
  sections: PlexSection[],
  showKeys: () => Promise<Map<string, number[]>>,
  signal: AbortSignal,
  // The map names only the shows to read (not the whole library): a small one is
  // read show by show (getPlexTVEpisodes' `showsOnly`).
  showsOnly: boolean,
): Promise<PlexEpisodeWalk> {
  const filePaths = new Map<string, string>();
  try {
    const keys = await showKeys();
    if (signal.aborted) return { episodes: null, filePaths };
    const episodes = await getPlexTVEpisodes(serverUrl, token, selectedKeys, sections, keys, filePaths, { signal, showsOnly });
    return { episodes, filePaths };
  } catch (err) {
    if (!signal.aborted) console.error("[sync/plex] Episode walk failed:", err);
    return { episodes: null, filePaths };
  }
}

// Advisory lock 2002,1 — Plex TVEpisodeCache coordination, taken inside both
// helpers' transactions and shared with the orchestrator and
// /api/sync/tv-episodes. Skipped once the resync's lock is lost. A full resync
// replaces the source's rows; recentOnly only merges the window's episodes in,
// so its smaller walk can never erase a show it did not read.
async function writePlexEpisodeCache(episodes: PlexTVEpisodeData[] | null, recentOnly: boolean, signal: AbortSignal): Promise<void> {
  if (episodes === null || signal.aborted) return;
  await (recentOnly ? mergeRecentEpisodesForSource("plex", episodes) : replaceEpisodeCacheForSource("plex", episodes))
    .catch((err) => console.error("[sync/plex] Episode cache failed:", err));
}

// filePath:null-scoped, so a concurrent writer makes it a no-op; a failure
// leaves paths null until the next run. One VALUES-joined statement per chunk
// (patchPlexShowFilePaths), never one updateMany per show. Skipped once the
// resync's lock is lost (guardrail 41).
async function patchShowFilePaths(
  instance: MediaInstanceKey,
  episodes: PlexTVEpisodeData[] | null,
  paths: Map<string, string>,
  signal: AbortSignal,
): Promise<void> {
  if (episodes === null || paths.size === 0 || signal.aborted) return;
  await patchPlexShowFilePaths(instance, paths)
    .catch((err) => console.warn("[sync/plex] show file-path patch failed:", err instanceof Error ? err.message : err));
}
