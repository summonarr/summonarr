import "server-only";
import { prisma } from "./prisma";
import {
  getMovieReleaseInfo,
  getSeriesFirstAired,
  isMovieDownloadingInRadarr,
  isSeriesDownloadingInSonarr,
  type ArrVariant,
} from "./arr";
import { notifyUserAwaitingRelease, notifyUserDownloadPending } from "./discord-notify";
import { scheduleDelayed } from "./delayed-jobs";
import { mapLimit } from "./concurrency";

// The "did the approval actually start downloading?" follow-up.
//
// Every approval path arms `MediaRequest.pendingNotifyAt = now + 90s`, which the
// sync orchestrator (/api/sync) treats as a periodic BACKSTOP: on each tick it
// sweeps APPROVED rows whose stamp has elapsed and runs this same check. The
// scheduled job below is the PROMPT path — it fires at ~90s instead of "whenever
// the next sync tick lands" — so a path that arms the field without scheduling
// still notifies, just late (the Discord admin-approve button was once in that
// state).
//
// This check lives here once so every approval path (web, bulk, batch and
// Discord) runs the same code. Separate copies used to drift: only one of them
// cleared pendingNotifyAt and honored guardrail 33.
export const DOWNLOAD_CHECK_DELAY_MS = 90_000;

// Matches the delayed-job pool's own default worker count, so ONE batched job
// spends the same upstream budget the per-row scheduling it replaces would have.
const DOWNLOAD_CHECK_CONCURRENCY = 4;

export interface DownloadCheckTarget {
  requestId: string;
  tmdbId: number;
  mediaType: "MOVIE" | "TV";
  /** The request's `arrInstance` slug — the Radarr/Sonarr instance it was pushed to (guardrail 32). */
  arrInstance: ArrVariant;
  /** The owner when the check was queued. Informational: runDownloadCheck re-reads the row's current owner. */
  requestedBy: string;
  title: string;
}

/**
 * Re-check an approved request ~90s after the ARR push and tell the requester
 * whether it is stuck (`notifyUserDownloadPending`) or simply not out yet
 * (`notifyUserAwaitingRelease`). Throws on DB/upstream failure — callers going
 * through `scheduleDownloadCheck` get that logged and swallowed.
 */
export interface DownloadCheckOptions {
  /**
   * Consume the backstop (CAS-clear pendingNotifyAt, no DM) when the title is
   * confirmed in the download queue. The orchestrator's overdue sweep sets it:
   * it is the LAST follow-up, so a confirmed-healthy download retires it rather
   * than re-polling the queue on every tick. The ~90s prompt job leaves it off so
   * a still-downloading row stays armed for that sweep.
   */
  consumeWhenDownloading?: boolean;
}

export type ReleaseStatus = { released: true } | { released: false; soonestReleaseDate: string };

/**
 * Whether a movie's digital/physical dates say it is out yet: unreleased only
 * when every known date lies after `now`, and then the soonest of them.
 */
export function movieReleaseStatus(dates: ReadonlyArray<string | null | undefined>, now: Date): ReleaseStatus {
  const known = dates.filter((d): d is string => !!d);
  const futureDates = known.filter((d) => new Date(d) > now);
  if (futureDates.length === 0 || futureDates.length < known.length) return { released: true };
  // Sort CHRONOLOGICALLY, not lexicographically. A bare .sort() is
  // string-ordering: it agrees with date order only while every value
  // is the same ISO-8601 shape in the same zone. Radarr returning one
  // date with an offset (…T02:00:00+02:00) and one in Z would pick the
  // later release as "soonest" and tell the user the wrong date.
  // Matches the comparator the sync orchestrator uses on this exact data.
  const soonest = [...futureDates].sort((a, b) => new Date(a).getTime() - new Date(b).getTime())[0];
  return { released: false, soonestReleaseDate: soonest };
}

// Whether the title is out yet, from Radarr's release dates or Sonarr's first
// air date. Unknown dates read as released (the "pending" notice).
async function releaseStatus(tmdbId: number, mediaType: "MOVIE" | "TV", arrInstance: ArrVariant, now: Date): Promise<ReleaseStatus> {
  if (mediaType === "MOVIE") {
    const info = await getMovieReleaseInfo(tmdbId);
    return info ? movieReleaseStatus([info.digitalRelease, info.physicalRelease], now) : { released: true };
  }
  const firstAired = await getSeriesFirstAired(tmdbId, arrInstance);
  return firstAired && new Date(firstAired) > now ? { released: false, soonestReleaseDate: firstAired } : { released: true };
}

export async function runDownloadCheck(target: DownloadCheckTarget, opts: DownloadCheckOptions = {}): Promise<void> {
  const { requestId, tmdbId, mediaType, arrInstance, title } = target;

  // The owner is re-read with the status, never taken from the target: the
  // target was captured at approval, and a Discord merge inside the ~90 s
  // window moves a shadow account's request to the web account and deletes
  // the shadow row, so the captured id would be DM'd into nothing.
  const current = await prisma.mediaRequest.findUnique({
    where: { id: requestId },
    select: { status: true, requestedBy: true },
  });
  if (current?.status !== "APPROVED") return;
  const requestedBy = current.requestedBy;

  const downloading = mediaType === "MOVIE"
    ? await isMovieDownloadingInRadarr(tmdbId, arrInstance)
    : await isSeriesDownloadingInSonarr(tmdbId, arrInstance);
  // Skip on true (downloading) and null (queue unreadable) — only a confirmed
  // "not downloading" fires the pending notify. Returning leaves pendingNotifyAt
  // set so the orchestrator backstop retries.
  if (downloading !== false) {
    if (downloading === true && opts.consumeWhenDownloading) {
      await prisma.mediaRequest.updateMany({
        where: { id: requestId, status: "APPROVED", pendingNotifyAt: { not: null } },
        data: { pendingNotifyAt: null },
      });
    }
    return;
  }

  const release = await releaseStatus(tmdbId, mediaType, arrInstance, new Date());

  const requester = await prisma.user.findUnique({
    where: { id: requestedBy },
    select: { deactivatedAt: true },
  });
  // Clearing pendingNotifyAt is what stops the orchestrator backstop firing a
  // SECOND, duplicate "download pending" DM on the next sync tick for a request
  // this job already notified about.
  // updateMany, not update: an admin can delete the request during the awaited
  // Radarr/Sonarr queue polls above, and a bare update would throw P2025 on a
  // normal race (same convention as this module's callers).
  // The `pendingNotifyAt: { not: null }` predicate makes this clear a CONSUME
  // (compare-and-swap), not a blind write: two jobs can overlap for one row —
  // an approve whose ARR push failed and rolled back, then a re-approve inside
  // the 90s window, or a job racing the orchestrator's backstop sweep — and an
  // id-only predicate let every one of them read count === 1 and DM in turn.
  // count === 0 therefore means the row is gone OR the backstop was already
  // consumed by an earlier job / the sweep; either way abort without a DM.
  // `status: "APPROVED"` re-asserts the gate read above: a webhook or the sync's
  // AVAILABLE flip can land during the queue/release polls (the download just
  // imported), and a "hasn't started downloading" DM about it would be false.
  // `requestedBy` re-asserts the owner read above: a request that changed hands
  // meanwhile (a Discord merge) keeps its backstop for the sweep, which reads
  // the new owner, instead of spending it on a DM to the old one.
  const cleared = await prisma.mediaRequest.updateMany({
    where: { id: requestId, status: "APPROVED", requestedBy, pendingNotifyAt: { not: null } },
    data: { pendingNotifyAt: null },
  });
  if (cleared.count === 0) return;
  // Guardrail 33: a disabled account keeps a live Discord link. CONSUME the backstop
  // rather than defer it (pendingNotifyAt cleared above, DM dropped) so re-enabling
  // an account doesn't replay a stale "download pending" backlog — same reasoning as
  // the orchestrator's disabledRequesters short-circuit in /api/sync.
  if (requester?.deactivatedAt) return;

  // At-most-once on purpose: the backstop is consumed above, so a retry could
  // send a duplicate DM. A failed send is logged with the request id instead.
  try {
    if (!release.released) {
      await notifyUserAwaitingRelease(requestedBy, title, mediaType, release.soonestReleaseDate, tmdbId);
    } else {
      await notifyUserDownloadPending(requestedBy, title, mediaType, tmdbId);
    }
  } catch (err) {
    console.error(`[download-check] notification for request ${requestId} was not sent:`, err);
  }
}

/**
 * Queue `runDownloadCheck` for every target as ONE ~90s job in the bounded
 * delayed-job pool.
 *
 * One job, not one per row: the bulk (50) and batch (100) approve paths would
 * otherwise fill the pool's whole 100-slot run queue from a single admin click,
 * and the next path to schedule would have its jobs dropped at fire time. The
 * targets are swept with a bounded fan-out instead, and each self-catches so one
 * bad row can neither abort the sweep nor reject into the pool.
 *
 * Best-effort throughout: returns false for an empty list or when the pending
 * cap dropped the job, and anything dropped or failed still self-heals on the
 * orchestrator's backstop sweep. `opts.name` stays per-callsite so a drop names
 * the path that queued it.
 */
export function scheduleDownloadChecks(targets: readonly DownloadCheckTarget[], opts: { name: string }): boolean {
  if (targets.length === 0) return false;
  return scheduleDelayed(DOWNLOAD_CHECK_DELAY_MS, async () => {
    // mapLimit (not settleLimit) is correct because every task self-catches —
    // guardrail 31's stated rule. Nothing here can reject.
    await mapLimit(targets, DOWNLOAD_CHECK_CONCURRENCY, async (target) => {
      try {
        await runDownloadCheck(target);
      } catch (err) {
        console.error("[download-check] 90s status check failed:", err);
      }
    });
  }, opts);
}

/** Single-target convenience wrapper over {@link scheduleDownloadChecks}. */
export function scheduleDownloadCheck(target: DownloadCheckTarget, opts: { name: string }): boolean {
  return scheduleDownloadChecks([target], opts);
}
