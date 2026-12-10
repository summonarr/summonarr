// "Why is this request stuck?" — the data half. Reads what the request's OWN
// Radarr/Sonarr instance (guardrail 32) reports for its title — the library
// resource, the queue, the DownloadFailed and import history — plus whether a
// Plex or Jellyfin library the requester can see holds it and whether the
// requester has a media-server preference, and hands it all to the
// pure judge in request-arr-status.ts. Every upstream call goes through
// arrFetch (guardrail 5), quiet: a failed read is reported once here and
// becomes the `unreachable` verdict, not a 500. Nothing is cached and nothing
// is written.
//
// Reads are taken only where the verdict can need them: once nothing has to be
// downloaded (a movie's file or its library row, a COMPLETE series —
// guardrail 14a), the queue and history are never asked.
import { ArrResponseError, arrErrorKind, arrErrorMessage, arrFetch, type ArrCfg } from "./arr";
import { configuredArrCfg, type ArrService } from "./arr-admin";
import { historyEventQuery, projectHistoryRecords, type ArrHistoryEvent } from "./arr-history";
import { PROJECTION_SCAN_FACTOR } from "./arr-parse";
import { foldQueueRecords, type QueueItem } from "./arr-queue";
import { findTitle } from "./arr-title-data";
import { getVisibleServerInstancesForUserId } from "./media-visibility";
import { prisma } from "./prisma";
import {
  judgeRequestArrStatus,
  needsNoDownload,
  titleFacts,
  type ArrRead,
  type RequestArrStatus,
} from "./request-arr-status";
import { sanitizeForLog } from "./sanitize";

export type { RequestArrStatus };

// The status check runs on a click, but a dark instance must still answer
// "unreachable" well inside a reverse proxy's patience (nginx ~60 s): each read
// gets READ_TIMEOUT_MS, and the whole check STATUS_BUDGET_MS — the Sonarr title
// lookup alone is up to three reads in a row before the queue and history.
const READ_TIMEOUT_MS = 20_000;
const STATUS_BUDGET_MS = 45_000;
// A title's queue is a handful of records (one per episode for a Sonarr pack);
// this only bounds what a pathological queue can cost the fold.
const MAX_QUEUE_RECORDS = 2_000;
// One kind of history (failures, or imports) for one title since its approval
// is a handful of records; a long-running daily show's is still far below this.
export const MAX_STATUS_HISTORY_RECORDS = 2_000;

export interface StatusTarget {
  service: ArrService;
  instance: string;
  tmdbId: number;
  /**
   * The request's stored tvdbId — Sonarr's own answer (the push and the Sonarr
   * webhook write it), never TMDB's cross-reference. Finds a series whose tmdbId
   * no longer matches the request's (the requestIdentity rule). Null when unknown.
   */
  tvdbId: number | null;
  mediaType: "MOVIE" | "TV";
  /** The requester — the library check counts only servers THEY can see, like the sync does. */
  requestedBy: string;
  /** The request's approval, else its creation: older download failures are history, not the reason. */
  since: Date;
}

function failed<T>(target: StatusTarget, what: string, err: unknown): ArrRead<T> {
  console.warn(
    `[request-arr-status] ${target.service} instance "${sanitizeForLog(target.instance)}" ${what} failed:`,
    sanitizeForLog(arrErrorMessage(err)),
  );
  return { ok: false, kind: arrErrorKind(err) };
}

// A record is the title's only when it names it: an arr version that ignored
// the query's filter would otherwise hand back the whole queue or history.
const namesTitle = (service: ArrService, arrId: number) => (x: unknown): boolean =>
  (x as Record<string, unknown> | null)?.[service === "radarr" ? "movieId" : "seriesId"] === arrId;

// What every read of one status check carries: quiet (a failure is reported
// once, by `failed`), its own timeout, and the check's shared budget.
type ReadOpts = { quietErrors: true; timeoutMs: number; signal: AbortSignal };

async function readResource(cfg: ArrCfg, service: ArrService, arrId: number, opts: ReadOpts): Promise<Record<string, unknown> | null> {
  try {
    const raw = await arrFetch<unknown>(cfg, `/api/v3/${service === "radarr" ? "movie" : "series"}/${arrId}`, opts);
    return raw && typeof raw === "object" && !Array.isArray(raw) && (raw as { id?: unknown }).id === arrId ? (raw as Record<string, unknown>) : null;
  } catch (err) {
    // Removed between the lookup and this read.
    if (err instanceof ArrResponseError && err.status === 404) return null;
    throw err;
  }
}

// /api/v3/queue/details is the queue for ONE title (Radarr movieId, Sonarr
// seriesId), pending releases included, unpaged — both arrs have had it since
// v3. Sonarr reports one record per episode; foldQueueRecords folds a pack.
async function readQueue(cfg: ArrCfg, target: StatusTarget, arrId: number, opts: ReadOpts): Promise<QueueItem[]> {
  const path = target.service === "radarr"
    ? `/api/v3/queue/details?movieId=${arrId}&includeMovie=false`
    : `/api/v3/queue/details?seriesId=${arrId}&includeSeries=false&includeEpisode=true`;
  const raw = await arrFetch<unknown>(cfg, path, opts);
  const own = Array.isArray(raw) ? raw.filter(namesTitle(target.service, arrId)).slice(0, MAX_QUEUE_RECORDS) : [];
  return foldQueueRecords(target.service, target.instance, own);
}

// The title's own history of one kind — DownloadFailed, or the imports that
// answer an older failure (the event id differs per arr — historyEventQuery
// translates it).
async function readHistory(cfg: ArrCfg, target: StatusTarget, arrId: number, kind: "failed" | "imported", opts: ReadOpts): Promise<ArrHistoryEvent[]> {
  const path = target.service === "radarr"
    ? `/api/v3/history/movie?movieId=${arrId}&${historyEventQuery("radarr", kind)}`
    : `/api/v3/history/series?seriesId=${arrId}&${historyEventQuery("sonarr", kind)}`;
  const raw = await arrFetch<unknown>(cfg, path, opts);
  const own = ownHistoryRecords(raw, target.service, arrId);
  return projectHistoryRecords(target.service, target.instance, own).filter((e) => e.kind === kind);
}

/**
 * The records of a title's history answer that name the title: at most
 * MAX_STATUS_HISTORY_RECORDS kept, and at most PROJECTION_SCAN_FACTOR times
 * that read (guardrail 5i — the answer is unpaged and bounded only by size,
 * and what is kept is projected and sorted on the event loop). Both arrs list
 * a title's history newest first, so the prefix holds what happened since the
 * request's approval. Exported for its bounds pin.
 */
export function ownHistoryRecords(raw: unknown, service: ArrService, arrId: number): unknown[] {
  if (!Array.isArray(raw)) return [];
  const names = namesTitle(service, arrId);
  const own: unknown[] = [];
  for (let i = 0, n = Math.min(raw.length, MAX_STATUS_HISTORY_RECORDS * PROJECTION_SCAN_FACTOR); i < n && own.length < MAX_STATUS_HISTORY_RECORDS; i++) {
    if (names(raw[i])) own.push(raw[i]);
  }
  return own;
}

// Sonarr only, after findTitle found nothing: the series by the request's
// stored tvdbId. No TMDB-agreement check — the id is Sonarr's own, and a series
// whose tmdbId drifted from the request's (a TMDB merge or re-map) is exactly
// what findTitle refuses and this finds. The library check keeps the tmdbId.
async function findByStoredTvdbId(cfg: ArrCfg, target: StatusTarget, opts: ReadOpts): Promise<{ arrId: number; raw: Record<string, unknown> } | null> {
  const tvdbId = target.tvdbId;
  if (target.service !== "sonarr" || tvdbId === null || !Number.isSafeInteger(tvdbId) || tvdbId <= 0) return null;
  const raw = await arrFetch<unknown>(cfg, `/api/v3/series?tvdbId=${tvdbId}`, opts);
  const row = Array.isArray(raw)
    ? (raw as Array<{ id?: unknown; tvdbId?: unknown } | null>).find((x) => x?.tvdbId === tvdbId)
    : undefined;
  return row && typeof row.id === "number" && row.id > 0 ? { arrId: row.id, raw: row as Record<string, unknown> } : null;
}

// The sync's Radarr/Sonarr marking pass flips only a requester with no
// media-server preference (sync/route.ts, both ARR passes): one with a
// preference waits for a library row. A failed read is "no preference" — the
// answer this panel gave before it read the column.
async function requesterPinned(target: StatusTarget): Promise<boolean> {
  try {
    const user = await prisma.user.findUnique({ where: { id: target.requestedBy }, select: { mediaServer: true } });
    return Boolean(user?.mediaServer);
  } catch {
    return false;
  }
}

// A library row on a server the REQUESTER can see — the same gate the sync's
// marking pass applies (guardrail 35), so "it's on Plex" never names a
// restricted server the request can't be marked available from.
// A failed read is "not in the library", warned, like requesterPinned's — the
// panel still answers from the arr instead of failing whole.
async function inVisibleLibrary(target: StatusTarget): Promise<boolean> {
  try {
    return await readVisibleLibrary(target);
  } catch (err) {
    console.warn(`[request-arr-status] library check failed for ${target.mediaType} ${target.tmdbId}:`, err instanceof Error ? err.message : err);
    return false;
  }
}

async function readVisibleLibrary(target: StatusTarget): Promise<boolean> {
  const visible = await getVisibleServerInstancesForUserId(target.requestedBy);
  const where = (instances: string[]) => ({ tmdbId: target.tmdbId, mediaType: target.mediaType, serverInstance: { in: instances } });
  const [plex, jellyfin] = await Promise.all([
    visible.plex.length > 0 ? prisma.plexLibraryItem.findFirst({ where: where(visible.plex), select: { tmdbId: true } }) : null,
    visible.jellyfin.length > 0 ? prisma.jellyfinLibraryItem.findFirst({ where: where(visible.jellyfin), select: { tmdbId: true } }) : null,
  ]);
  return plex !== null || jellyfin !== null;
}

// A read's outcome as the judge takes it: the value, or the folded failure.
function asRead<T>(work: Promise<T>, target: StatusTarget, what: string): Promise<ArrRead<T>> {
  return work.then((value): ArrRead<T> => ({ ok: true, value }), (err) => failed<T>(target, what, err));
}

// The instance's own resource for the title (null when it doesn't have it),
// and its arr id.
async function readTitle(
  cfg: Awaited<ReturnType<typeof configuredArrCfg>>,
  target: StatusTarget,
  opts: ReadOpts,
): Promise<{ arrId: number | null; resource: ArrRead<Record<string, unknown> | null> }> {
  try {
    const found = (await findTitle(target.service, target.instance, target.tmdbId, opts)) ?? (await findByStoredTvdbId(cfg, target, opts));
    const value = found === null ? null : found.raw ?? (await readResource(cfg, target.service, found.arrId, opts));
    return { arrId: found?.arrId ?? null, resource: { ok: true, value } };
  } catch (err) {
    return { arrId: null, resource: failed(target, "title read", err) };
  }
}

/**
 * The verdict for one request. Throws ArrInstanceError (arr-admin.ts) when the
 * instance is not a configured one; every Radarr/Sonarr failure is folded into
 * the `unreachable` verdict instead.
 *
 * The library and preference reads start first and run beside the arr reads;
 * neither ever rejects. The queue and history are read only when the title
 * still needs a download — judgeRequestArrStatus never reaches them otherwise.
 */
export async function loadRequestArrStatus(target: StatusTarget, now: Date = new Date()): Promise<RequestArrStatus> {
  const cfg = await configuredArrCfg(target.service, target.instance);
  const libraryCheck = inVisibleLibrary(target);
  const pinnedCheck = requesterPinned(target);
  const opts: ReadOpts = { quietErrors: true, timeoutMs: READ_TIMEOUT_MS, signal: AbortSignal.timeout(STATUS_BUDGET_MS) };

  const { arrId, resource } = await readTitle(cfg, target, opts);
  const inLibrary = await libraryCheck;
  const facts = resource.ok && resource.value !== null ? titleFacts(target.service, target.instance, resource.value, now.getTime()) : null;
  const needsDownload = arrId !== null && facts !== null && !needsNoDownload(target.service, facts, inLibrary);
  const [queue, failures, imports] = needsDownload
    ? await Promise.all([
        asRead(readQueue(cfg, target, arrId, opts), target, "queue read"),
        asRead(readHistory(cfg, target, arrId, "failed", opts), target, "history read"),
        asRead(readHistory(cfg, target, arrId, "imported", opts), target, "import history read"),
      ])
    : [null, null, null];

  return judgeRequestArrStatus({
    service: target.service,
    instance: target.instance,
    resource,
    queue,
    failures,
    imports,
    inLibrary,
    requesterPinned: await pinnedCheck,
    sinceMs: target.since.getTime(),
    nowMs: now.getTime(),
  });
}
