import { inListChunks } from "@/lib/in-list-chunks";
import { NextRequest, NextResponse } from "next/server";
import { readJsonCappedOr } from "@/lib/body-size";
import { prisma } from "@/lib/prisma";
import { buildSeriesItemIdIndex, getJellyfinTmdbIds, getJellyfinTVEpisodes, getJellyfinEpisodesForShow } from "@/lib/jellyfin";
import { mapLimit } from "@/lib/concurrency";
import { getJellyfinConfig } from "@/lib/jellyfin-config";
import { jellyfinLibraryRow } from "@/lib/library-rows";
import { type MediaInstanceKey, DEFAULT_MEDIA_INSTANCE, jellyfinSettingKey } from "@/lib/media-instances";
import { getMediaInstancesChecked } from "@/lib/media-instance-registry";
import { forgetWarnOnChange, warnOnChange } from "@/lib/log-dedup";
import { getCronActor, type CronActor } from "@/lib/cron-auth";
import { cronSkippedResponse, withCronRunRecording } from "@/lib/cron-history";
import { BATCH_TX_TIMEOUT, batchCreateMany } from "@/lib/batch-write";
import { mergeRecentEpisodesForSource, replaceEpisodeCacheForSource } from "@/lib/episode-cache";
import { lockLibraryInTx, replaceJellyfinLibraryForInstances, type JellyfinLibraryRow } from "@/lib/library-staging";
import { markResyncedLibrary } from "@/lib/available-marking";
import { translatorForRequest } from "@/lib/i18n/server-locale";
import { JELLYFIN_RESYNC_LOCK_ID } from "@/lib/advisory-lock";
import { libraryJobResponse, startLibraryJob, wantsBackgroundRun } from "@/lib/library-sync-jobs";
import {
  RECENT_WINDOW_MS,
  noteEpisodeCacheOwner,
  ownsEpisodeCache,
  parseLibrarySelection,
  resyncJobKey,
  resyncTarget,
  reidentifiedJellyfinRows,
  resyncWindDownResponse,
  runResyncHoldingLock,
  finishResync,
  stampResyncSuccess,
  type HoldLock,
} from "@/lib/library-resync";

// recentOnly episode refresh: at or below this many windowed series, fetch each
// series' episodes directly (ParentId-scoped) instead of page-walking EVERY
// episode in the library to client-filter down to 1-2 shows. Above it (a bulk
// import) the single full walk is the cheaper shape again.
const PER_SERIES_EPISODE_REFRESH_MAX = 50;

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
  // of walking the whole Jellyfin library again beside the first — including
  // while this one's episode-cache refresh is still running (see the Plex twin).
  const run = (answer: "early" | "onRelease" = "early") => withCronRunRecording("jellyfin-sync", () => runResyncHoldingLock(
    JELLYFIN_RESYNC_LOCK_ID,
    (signal, hold) => syncJellyfin(request, rawBody, actor, signal, hold),
    // X-Cron-Skipped keeps a busy answer out of the ledger (no run happened).
    () => cronSkippedResponse("jellyfin sync already running"),
    answer,
  ));
  // An admin's { async: true } runs in the background — see the Plex twin.
  if (actor.trigger === "admin" && wantsBackgroundRun(rawBody)) {
    // The job reports done only once the lock is free: the button posts the
    // service's next server as soon as it does, and that request needs the lock.
    return startLibraryJob(actor.userId, resyncJobKey("jellyfin", rawBody), () => run("onRelease"));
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

type JellyfinServer = { baseUrl: string; apiKey: string; selectedIds: Set<string> | undefined };

// The episode-cache owner note, or — when the registry could not be read — why
// the cache was left alone this run (guardrail 7b: once per change).
function noteRegistryForEpisodeCache(readable: boolean, registeredServers: number): void {
  const key = "sync/jellyfin:episode-cache-registry";
  if (readable) {
    forgetWarnOnChange(key);
    noteEpisodeCacheOwner("jellyfin", registeredServers);
    return;
  }
  warnOnChange(
    key,
    "unreadable",
    "[sync/jellyfin] the Jellyfin server registry could not be read — leaving the shared TVEpisodeCache to the orchestrator.",
  );
}

// Fetches the Jellyfin library (movies + TV), writes JellyfinLibraryItem rows
// (recentOnly insert-only within the 2h window, or a full delete+replace), then
// flips matching pending/approved requests to AVAILABLE and fires notifications.
//
// Resyncs ONE Jellyfin server — the default ("") unless the body names another
// via `instance`. Every library read/delete is scoped to that server's
// serverInstance, so resyncing one can never wipe or mask another's rows.
//
// TVEpisodeCache is the exception (see the Plex counterpart for the full
// reasoning): no serverInstance column, one shared `source: "jellyfin"`
// namespace, so a single-server resync cannot produce the whole-table union a
// correct rewrite needs. It therefore rewrites the cache ONLY when it is the
// sole configured Jellyfin server — even the recentOnly path's scoped delete
// removes another server's episodes for a show both of them hold.
async function syncJellyfin(request: NextRequest, rawBody: Record<string, unknown>, actor: CronActor, signal: AbortSignal, hold: HoldLock): Promise<Response> {
  const t = translatorForRequest(request);
  const target = resyncTarget(rawBody);
  if (!target) {
    return NextResponse.json({ error: t("apiAdmin.common.invalidInstance") }, { status: 400 });
  }
  const { recentOnly, instance } = target;

  // getMediaInstancesChecked, NOT getSyncableMediaInstances: this path is held to the
  // findUnique-only read shape of the other per-instance config readers
  // (guardrail 35).
  const [jellyfinConfig, librariesRow, jellyfinInstancesRead] = await Promise.all([
    getJellyfinConfig(instance),
    prisma.setting.findUnique({ where: { key: jellyfinSettingKey(instance, "Libraries") } }),
    getMediaInstancesChecked("jellyfin"),
  ]);
  const jellyfinInstances = jellyfinInstancesRead.instances;
  // An unreadable registry lists only the default server. Counted as it is, this
  // resync would read as the episode cache's sole owner and rewrite the shared
  // namespace from this one server, wiping every named server's episodes; nor is
  // it a complete picture for the orchestrator's success stamp.
  const registryReadable = jellyfinInstancesRead.readable;

  if (!jellyfinConfig.url || !jellyfinConfig.apiKey) {
    return NextResponse.json({ error: t("apiAdmin.common.jellyfinNotConfigured") }, { status: 400 });
  }

  // The slug must be REGISTERED, not merely shape-valid: leftover Setting rows
  // from a pre-cleanup de-registration can still satisfy the config check, and
  // an unregistered slug would skip the restricted-visibility gate (the registry
  // entry carries `restricted`) and — on a deployment whose registry holds only
  // the default — take the episode-cache-owner branch and wipe the shared
  // TVEpisodeCache's jellyfin rows in favour of a ghost server's holdings.
  if (instance !== DEFAULT_MEDIA_INSTANCE && !jellyfinInstances.some((i) => i.slug === instance)) {
    return NextResponse.json({ error: t("apiAdmin.sync.unknownJellyfinInstance") }, { status: 400 });
  }

  const server: JellyfinServer = {
    baseUrl: jellyfinConfig.url.replace(/\/$/, ""),
    apiKey: jellyfinConfig.apiKey,
    selectedIds: parseLibrarySelection(librariesRow?.value),
  };
  const minDateLastSaved = recentOnly ? new Date(Date.now() - RECENT_WINDOW_MS) : undefined;

  let movieIds: Awaited<ReturnType<typeof getJellyfinTmdbIds>>;
  let tvIds:    Awaited<ReturnType<typeof getJellyfinTmdbIds>>;
  try {
    [movieIds, tvIds] = await Promise.all([
      getJellyfinTmdbIds(server.baseUrl, server.apiKey, "MOVIE", server.selectedIds, minDateLastSaved, signal),
      getJellyfinTmdbIds(server.baseUrl, server.apiKey, "TV", server.selectedIds, minDateLastSaved, signal),
    ]);
  } catch (err) {
    // The lock ended the walk (guardrail 41): the wind-down answer, never the
    // 502 of an unreachable server.
    if (signal.aborted) return resyncWindDownResponse(t);
    console.error("[sync/jellyfin] Failed to fetch library:", err instanceof Error ? err.message : String(err));
    return NextResponse.json({ error: t("apiAdmin.sync.jellyfinUnreachable") }, { status: 502 });
  }

  // Guardrail 41: the lock is gone (timed out, or its connection dropped), so a
  // second resync may already be running. Stop before writing anything; return,
  // never throw.
  if (signal.aborted) return resyncWindDownResponse(t);

  // Decided before the episode fetch: deciding afterwards page-walked every
  // Episode in the library first, then threw the result away on any
  // multi-server install. The refresh runs beside the library write below and
  // is HELD: the lock stays taken until it has written.
  noteRegistryForEpisodeCache(registryReadable, jellyfinInstances.length);
  if (registryReadable && ownsEpisodeCache(jellyfinInstances.length)) {
    hold(refreshJellyfinEpisodes(server, buildSeriesItemIdIndex(tvIds), { recentOnly, signal }));
  }

  // `serverInstance` is NOT optional here — see the Plex twin. The deletes below are
  // scoped to `instance`, so omitting it made a named-instance resync delete that
  // server's rows and re-insert the whole library under the schema default "",
  // moving it onto the DEFAULT server and un-restricting a `restricted` one.
  // The row shape is shared with the orchestrator (library-rows.ts).
  const movieRows = Array.from(movieIds.entries()).map(([tmdbId, d]) => jellyfinLibraryRow(tmdbId, d, "MOVIE", instance));
  const tvRows    = Array.from(tvIds.entries()).map(([tmdbId, d])    => jellyfinLibraryRow(tmdbId, d, "TV", instance));
  if (recentOnly) {
    await insertRecentJellyfinRows(instance, movieRows, tvRows);
  } else {
    // Full replace of THIS instance's rows only (guardrail 13) — an unscoped delete
    // would wipe every other server's rows and repopulate only this one's. The
    // shared staged swap takes advisory lock 2001,2 inside its own short
    // transaction — the same helper the orchestrator's Jellyfin arm uses.
    await replaceJellyfinLibraryForInstances([{ slug: instance, rows: (movieRows as JellyfinLibraryRow[]).concat(tvRows) }]);
  }

  // Keeps the orchestrator's 24h-stale fallback from firing falsely when the
  // admin resyncs more recently than the orchestrator runs.
  if (registryReadable) await stampResyncSuccess("jellyfin", { instance, recentOnly, registeredServers: jellyfinInstances.length });

  if (signal.aborted) return resyncWindDownResponse(t);

  const { checked, marked } = await markResyncedLibrary({
    source: "jellyfin",
    instance: jellyfinInstances.find((i) => i.slug === instance),
    library: { movieIds, tvIds },
    scopeToLibrary: recentOnly,
    logScope: "sync/jellyfin",
  });

  return finishResync("jellyfin", actor, { movies: movieIds.size, tv: tvIds.size, checked, marked, recentOnly });
}

// recentOnly is INSERT-ONLY (guardrail 13): never a delete of this server's
// library — an empty window would nuke it. The one delete, the Plex twin's
// stale-mapping clear: a stored row every copy of which now arrives under
// ANOTHER title (an item Jellyfin re-identified) — otherwise the old title kept
// reading as available until the next full sync. It reads only the rows
// holding an incoming item id, inside the lock, so it is bounded by the batch.
type JellyfinRow = ReturnType<typeof jellyfinLibraryRow>;
async function insertRecentJellyfinRows(instance: MediaInstanceKey, movieRows: JellyfinRow[], tvRows: JellyfinRow[]): Promise<void> {
  // The already-present check is scoped to `instance`: another server's row for
  // the same tmdbId must not stop this server's own row from being inserted.
  const [existingMovieSet, existingTvSet] = await Promise.all([
    storedTmdbIds(instance, "MOVIE", movieRows),
    storedTmdbIds(instance, "TV", tvRows),
  ]);
  const newMovieRows = movieRows.filter((r) => !existingMovieSet.has(r.tmdbId));
  const newTvRows    = tvRows.filter((r)    => !existingTvSet.has(r.tmdbId));
  if (newMovieRows.length === 0 && newTvRows.length === 0) return;

  const incomingItemIds = new Set<string>();
  for (const r of [...newMovieRows, ...newTvRows]) {
    if (r.jellyfinItemId) incomingItemIds.add(r.jellyfinItemId);
    for (const id of r.jellyfinItemIds) incomingItemIds.add(id);
  }

  // Advisory lock 2001,2 serializes this with the orchestrator's swap and
  // fix-match. Queries run one at a time on the transaction (guardrail 23c).
  await prisma.$transaction(async (tx) => {
    await lockLibraryInTx(tx, "jellyfin");
    if (incomingItemIds.size > 0) {
      // A metadata refresh re-saves every item, so the window can be the whole
      // library: each list goes in chunks, awaited in turn.
      const holders: Array<{ tmdbId: number; mediaType: "MOVIE" | "TV"; jellyfinItemId: string | null; jellyfinItemIds: string[] }> = [];
      for (const ids of inListChunks(incomingItemIds)) {
        const found = await tx.jellyfinLibraryItem.findMany({
          where: { serverInstance: instance, jellyfinItemId: { in: ids } },
          select: { tmdbId: true, mediaType: true, jellyfinItemId: true, jellyfinItemIds: true },
        });
        for (const r of found) holders.push(r);
      }
      const stale = reidentifiedJellyfinRows(holders, incomingItemIds);
      for (const rows of inListChunks(stale, STALE_ROW_CHUNK)) {
        await tx.jellyfinLibraryItem.deleteMany({
          where: { serverInstance: instance, OR: rows.map((r) => ({ tmdbId: r.tmdbId, mediaType: r.mediaType })) },
        });
      }
    }
    if (newMovieRows.length > 0) await batchCreateMany(tx.jellyfinLibraryItem, newMovieRows);
    if (newTvRows.length    > 0) await batchCreateMany(tx.jellyfinLibraryItem, newTvRows);
  }, { timeout: BATCH_TX_TIMEOUT });
}

// Two bind parameters per stale row.
const STALE_ROW_CHUNK = 5_000;

// Which of `rows`' tmdbIds this server already stores for the type, read in
// chunks, one after another (guardrail 23c).
async function storedTmdbIds(instance: MediaInstanceKey, mediaType: "MOVIE" | "TV", rows: readonly JellyfinRow[]): Promise<Set<number>> {
  const stored = new Set<number>();
  for (const ids of inListChunks(rows.map((r) => r.tmdbId))) {
    const found = await prisma.jellyfinLibraryItem.findMany({
      where: { mediaType, serverInstance: instance, tmdbId: { in: ids } },
      select: { tmdbId: true },
    });
    for (const r of found) stored.add(r.tmdbId);
  }
  return stored;
}

// The episode refresh: fetch, then write once the lock is still ours. Fetch
// and write failures are logged; nothing is thrown (it runs held, beside the
// library write).
async function refreshJellyfinEpisodes(
  { baseUrl, apiKey, selectedIds }: JellyfinServer,
  seriesIndex: Map<string, number>,
  { recentOnly, signal }: { recentOnly: boolean; signal: AbortSignal },
): Promise<void> {
  try {
    const episodes = recentOnly && seriesIndex.size > 0 && seriesIndex.size <= PER_SERIES_EPISODE_REFRESH_MAX
      // Bounded per-series fan-out (at most 3 shows fetched at once, matching
      // the library walker's MAX_PARALLEL_PAGES). It returns the same episodes
      // the full walk would after filtering by SeriesId. size === 0 falls
      // through to getJellyfinTVEpisodes, which returns [] without fetching.
      ? (await mapLimit(Array.from(seriesIndex.entries()), 3, ([itemId, tmdbId]) =>
          getJellyfinEpisodesForShow(baseUrl, apiKey, itemId, tmdbId, signal),
        )).flat()
      : await getJellyfinTVEpisodes(baseUrl, apiKey, selectedIds, seriesIndex, signal);
    if (signal.aborted) return;
    if (recentOnly) {
      // Insert-only, scoped to the re-inserted tuples (guardrail 13).
      await mergeRecentEpisodesForSource("jellyfin", episodes);
    } else {
      // A fetch failure threw above, so an empty full result is a genuinely
      // empty library whose stale episode rows must be cleared. The staged load
      // + short swap (same lock, inside the helper) keeps the whole library off
      // the wire mid-transaction.
      await replaceEpisodeCacheForSource("jellyfin", episodes);
    }
  } catch (err) {
    // A walk the lock ended is not a failure: the resync's answer says why.
    if (!signal.aborted) console.error("[sync/jellyfin] Episode cache failed:", err);
  }
}

