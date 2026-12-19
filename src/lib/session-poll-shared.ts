// The parts of the 5s play-history poller (POST /api/sync/play-history) that
// the Plex and Jellyfin passes share: the per-session write runner, the poster
// lookup, the absence sweep, the cached identity resolve and the playhead rules
// (guardrails 19, 20, 21). session-poll-plex.ts and session-poll-jellyfin.ts are
// the two passes; the route only orchestrates them.
import { prisma } from "@/lib/prisma";
import type { ActiveSession } from "@/generated/prisma";
import { mapLimit } from "@/lib/concurrency";
import { forgetWarnOnChange, warnOnChange } from "@/lib/log-dedup";
import { processSingleton } from "@/lib/process-singleton";
import {
  applyFinalTick,
  preBootLastSeenAt,
  recordCompletedSession,
  resolveMediaServerUser,
  SESSION_ABSENCE_GRACE_MS,
  STALE_FINALIZE_CONCURRENCY,
} from "@/lib/play-history";

/** One server's tick: sessions it started, updated and ended. */
export type SyncResult = { started: number; updated: number; ended: number };

/**
 * What one session's write did. "skipped" is counted nowhere; "replaced" is an
 * item change under one key: the previous item ended AND the next one started.
 */
export type SessionWriteOutcome = "started" | "updated" | "ended" | "replaced" | "skipped";

// Both session helpers compose an episode's display title as
// `${show} — ${episode}` (plex.ts / jellyfin.ts). Recover the episode half by
// removing that exact prefix, NOT by splitting on the separator: the show name
// can contain " — " too, and splitting left its tail glued to the episode name.
// Falls back to the composed title when the prefix isn't there (nothing to strip).
const TITLE_SEP = " — ";
export function stripShowPrefix(composed: string, show: string | null | undefined): string | null {
  if (show && composed.startsWith(show + TITLE_SEP)) {
    return composed.slice(show.length + TITLE_SEP.length) || null;
  }
  const idx = composed.indexOf(TITLE_SEP);
  return idx === -1 ? null : composed.slice(idx + TITLE_SEP.length) || null;
}

// The 5s poller's /status/sessions snapshot lags the real-time SSE writer
// (applyLiveStateUpdate in plex-events.ts), which pushes progressMs ahead. When
// the poller then writes its slightly-older snapshot it would move progressMs
// *backward* by a few seconds, making the now-playing progress bar bounce every
// poll. Treat a small backward step (within this window) as stale-snapshot
// jitter and keep the fresher stored value; a larger backward jump is a genuine
// seek-back and is written through. ~2 poll intervals of slack. Only the poller
// clamps — SSE is the authoritative real-time source and always writes raw.
export const PROGRESS_JITTER_TOLERANCE_MS = 10_000;

/** A small backward step the poller clamps out (see PROGRESS_JITTER_TOLERANCE_MS). */
export function isJitterBackstep(fromMs: number, toMs: number): boolean {
  return toMs < fromMs && fromMs - toMs <= PROGRESS_JITTER_TOLERANCE_MS;
}

// Guardrail 20: the playhead MOVED, forward or backward — not a strict advance.
// A clamped jitter backstep is not movement: it is never written, so it could
// never converge and would keep the stall anchor fresh forever.
export function playheadMovedFrom(fromMs: number, toMs: number): boolean {
  return toMs !== fromMs && !isJitterBackstep(fromMs, toMs);
}

// The most sessions one server's tick processes. Each one costs a resolve (an
// advisory-lock transaction when cold), a slot in the existing-row `id IN (...)`
// read and a write, so the list a server returns is what bounds the tick: a
// broken or hostile server answering with tens of thousands of entries would
// otherwise tie up the pool every 5 s and push that read past Postgres's bind
// limit. The Plex SSE path caps the same input at 256 (plex-events.ts). No real
// server has this many concurrent streams.
export const MAX_POLLED_SESSIONS = 256;

/**
 * The first MAX_POLLED_SESSIONS of a server's session list, and whether any were
 * cut. A truncated snapshot is INCOMPLETE: the sessions past the cap were not
 * looked at, so they must never read as absent — the caller skips its absence
 * sweep (finalizeAbsentSessions' `complete`) on such a tick. Warned once per
 * change (guardrail 7b) per source and instance.
 */
export function capPolledSessions<T>(
  source: "plex" | "jellyfin",
  instance: string,
  sessions: readonly T[],
): { sessions: readonly T[]; truncated: boolean } {
  const key = `play-history:session-cap:${source}:${instance || "default"}`;
  if (sessions.length <= MAX_POLLED_SESSIONS) {
    forgetWarnOnChange(key);
    return { sessions, truncated: false };
  }
  warnOnChange(
    key,
    "truncated",
    `[play-history] ${source} server ${instance || "default"} reported more than ${MAX_POLLED_SESSIONS} sessions; processing the first ${MAX_POLLED_SESSIONS} and skipping the absence sweep while it does`,
  );
  return { sessions: sessions.slice(0, MAX_POLLED_SESSIONS), truncated: true };
}

// Session writes in flight at once: below the max:5 pool, which the Plex and
// Jellyfin passes share with web requests (guardrail 31).
export const SESSION_WRITE_CONCURRENCY = 4;

// One session's failed write (a title too long for its column, a transient DB
// error) must not reject the whole instance tick: every other session's result
// would be lost and the absence sweep after the writes would never run, so ended
// sessions stayed "playing". The failure is warned and the session skipped; the
// next tick retries it. At most SESSION_WRITE_CONCURRENCY writes run at once.
// `write` is still called in item order with nothing in between the claim and
// the call: mapLimit's workers take indexes from one increasing cursor and call
// `fn` synchronously right after taking one, so a write whose synchronous prefix
// claims shared state (Jellyfin's single-use fallback row) keeps that order.
export function writeEachSession<T, R>(
  items: readonly T[],
  idOf: (item: T) => string,
  write: (item: T) => Promise<R>,
): Promise<Array<R | "skipped">> {
  return mapLimit(items, SESSION_WRITE_CONCURRENCY, async (item): Promise<R | "skipped"> => {
    try {
      return await write(item);
    } catch (err) {
      console.warn(`[play-history] session write failed for ${idOf(item)}:`, err);
      return "skipped";
    }
  });
}

/** The tick's counts from its write outcomes, plus the sessions its sweep ended. */
export function tickResult(outcomes: ReadonlyArray<SessionWriteOutcome>, sweptEnded: number): SyncResult {
  let started = 0;
  let updated = 0;
  let ended = sweptEnded;
  for (const o of outcomes) {
    if (o === "started") started++;
    else if (o === "updated") updated++;
    else if (o === "ended") ended++;
    else if (o === "replaced") {
      ended++;
      started++;
    }
  }
  return { started, updated, ended };
}

// Posters for every distinct (tmdbId, mediaType) a tick resolved, keyed
// "<tmdbId>:<mediaType>". Best-effort: a failed read just leaves them null.
export async function lookupSessionPosters(
  resolved: ReadonlyArray<{ tmdbId: number | null; mediaType: "MOVIE" | "TV" | null }>,
): Promise<Map<string, string | null>> {
  const posterPairs = Array.from(
    new Map(
      resolved
        .filter((r): r is { tmdbId: number; mediaType: "MOVIE" | "TV" } => r.tmdbId != null && r.mediaType !== null)
        .map((r) => [`${r.tmdbId}:${r.mediaType}`, { tmdbId: r.tmdbId, mediaType: r.mediaType }]),
    ).values(),
  );
  const posterRows = posterPairs.length > 0
    ? await prisma.tmdbMediaCore.findMany({
        where: { OR: posterPairs.map((p) => ({ tmdbId: p.tmdbId, mediaType: p.mediaType })) },
        select: { tmdbId: true, mediaType: true, posterPath: true },
      }).catch(() => [])
    : [];
  return new Map(posterRows.map((r) => [`${r.tmdbId}:${r.mediaType}`, r.posterPath]));
}

// Rows this instance's server no longer reports and hasn't for the absence grace
// (SESSION_ABSENCE_GRACE_MS). A failed boot re-anchor leaves every lastSeenAt
// stale by the whole downtime, making the grace trivially true for sessions that
// are still playing: then nothing is selected, and the next tick retries
// (guardrail 21).
export function selectStaleSessions(
  rows: readonly ActiveSession[],
  seenSessionKeys: ReadonlySet<string>,
  reanchored: boolean,
  nowMs: number,
): ActiveSession[] {
  if (!reanchored) return [];
  return rows.filter(
    (session) =>
      !seenSessionKeys.has(session.sessionKey)
      && nowMs - session.lastSeenAt.getTime() >= SESSION_ABSENCE_GRACE_MS,
  );
}

/**
 * The absence sweep of one source on one server: finalize every row this tick
 * didn't see, past the grace. serverInstance-scoped: two instances legitimately
 * reuse the same raw sessionKey, and `seen` only holds THIS server's keys — an
 * unscoped read would let instance A's pass absence-finalize instance B's live
 * rows. No final tick and no stoppedAt: the session has been ABSENT for >= the
 * grace, so the interval since lastSeenAt is not playtime, and the stop happened
 * right after lastSeenAt, not now (cleanupStaleSessions' rule) — for a row not
 * seen since the boot re-anchor, the pre-boot lastSeenAt (recordCompletedSession
 * reads preBootLastSeenAt; the grace still runs off the re-anchor). skipSSE: the
 * route emits one batched activity:history-updated per run. Bounded (guardrail
 * 31): a media-server outage ages every active session into one sweep. A failed
 * finalize is warned and retried next tick. `afterFinalize` runs only once the
 * history row exists or the play was dropped as too short (guardrail 27).
 * Returns how many plays were recorded — a too-short drop is not counted.
 */
export async function finalizeAbsentSessions(opts: {
  source: "plex" | "jellyfin";
  instance: string;
  seen: ReadonlySet<string>;
  reanchored: boolean;
  // false when the tick's snapshot was cut (capPolledSessions): sessions past the
  // cap were not seen, so nothing may be judged absent this tick.
  complete: boolean;
  nowMs: number;
  afterFinalize?: (session: ActiveSession) => void;
}): Promise<number> {
  if (!opts.complete) return 0;
  const rows = await prisma.activeSession.findMany({ where: { source: opts.source, serverInstance: opts.instance } });
  const stale = selectStaleSessions(rows, opts.seen, opts.reanchored, opts.nowMs);
  const finalized = await mapLimit(stale, STALE_FINALIZE_CONCURRENCY, (session) =>
    recordCompletedSession(session, { skipSSE: true })
      .then((recorded) => {
        // The ledger/cleanup hook runs for every finalized row, recorded or
        // dropped as too short; only a recorded play counts as an end (the
        // count drives the route's activity:history-updated).
        opts.afterFinalize?.(session);
        return recorded;
      })
      .catch((err) => {
        console.warn(`[play-history] Failed to finalize ${opts.source} session ${session.id}:`, err);
        return false;
      }),
  );
  return finalized.filter(Boolean).length;
}

// resolveMediaServerUser runs a full advisory-lock transaction (~5 round trips
// on a max:5 pool) — right for a cold session, pure waste for the same
// (source, instance, user) resolving to the same row on every 5s tick. Memoize
// the resolved row id keyed by identity, busted whenever the mirrored inputs
// change (username/thumb/admin flag must still propagate promptly). A cache
// hit writes nothing, so it structurally cannot overwrite a manualUserLink pin
// (guardrail 34 — the pin logic still runs on every real resolve); userId
// healing on unchanged inputs is deferred at most RESOLVE_TTL_MS, and read-time
// attribution goes through MediaServerUser.userId anyway. Failures are not
// cached — the next tick retries.
const RESOLVE_TTL_MS = 5 * 60 * 1000;
const RESOLVE_CACHE_PRUNE_AT = 1024;
const resolveCache = processSingleton("session-poll:resolve-cache", () => new Map<string, { id: string; inputsKey: string; expiresAt: number }>());
export async function resolveMediaServerUserCached(
  params: Parameters<typeof resolveMediaServerUser>[0],
): Promise<string> {
  const key = `${params.source}:${params.serverInstance}:${params.sourceUserId}`;
  const inputsKey = JSON.stringify([params.username, params.thumbUrl ?? null, params.isServerAdmin ?? null]);
  const now = Date.now();
  const hit = resolveCache.get(key);
  if (hit && hit.expiresAt > now && hit.inputsKey === inputsKey) return hit.id;
  const id = await resolveMediaServerUser(params);
  if (resolveCache.size >= RESOLVE_CACHE_PRUNE_AT) {
    for (const [k, v] of resolveCache) if (v.expiresAt <= now) resolveCache.delete(k);
  }
  resolveCache.set(key, { id, inputsKey, expiresAt: now + RESOLVE_TTL_MS });
  return id;
}

/** Forget every memoized identity → row id (a database restore replaced the rows). */
export function clearMediaServerUserResolveCache(): void {
  resolveCache.clear();
}

/** "MOVIE" / "TV" for a media-server item type, else null (a clip, a track). */
export function mediaTypeOfItem(kind: "movie" | "episode" | string | null | undefined): "MOVIE" | "TV" | null {
  return kind === "episode" ? "TV" : kind === "movie" ? "MOVIE" : null;
}

/** Played percentage of a duration; 0 when the duration is unknown. */
export function progressPercentOf(positionMs: number, durationMs: number): number {
  return durationMs > 0 ? (positionMs / durationMs) * 100 : 0;
}

// What a continuing session's row already says about its title. The poller
// re-resolved it on every 5s tick only to write the same values back.
type StoredTitle = Pick<ActiveSession, "sourceItemId" | "sourceShowId" | "tmdbId" | "mediaType" | "posterPath">;

/**
 * The show's TMDB id already stored on the row of a continuing EPISODE session,
 * or null when it has to be resolved: no row, another item or show under the
 * key, or a row whose id is still unresolved (so an unknown title keeps
 * healing). A corrected match is picked up at the next item, not mid-play.
 */
export function storedShowTmdbId(
  existing: StoredTitle | undefined,
  itemId: string | null | undefined,
  showId: string | null | undefined,
): number | null {
  if (!existing || !itemId || !showId) return null;
  if (existing.sourceItemId !== itemId || existing.sourceShowId !== showId) return null;
  return existing.mediaType === "TV" && existing.tmdbId != null && existing.tmdbId > 0 ? existing.tmdbId : null;
}

/** True when the row already holds the poster of the title this tick resolved for the same item. */
export function hasStoredPoster(
  existing: StoredTitle | undefined,
  itemId: string | null | undefined,
  tmdbId: number | null,
  mediaType: "MOVIE" | "TV" | null,
): boolean {
  return !!existing && !!existing.posterPath && !!itemId && existing.sourceItemId === itemId
    && tmdbId != null && existing.tmdbId === tmdbId && existing.mediaType === mediaType;
}

/** The poster a tick looked up for a resolved title, else null. */
export function posterOf(
  posters: ReadonlyMap<string, string | null>,
  tmdbId: number | null,
  mediaType: "MOVIE" | "TV" | null,
): string | null {
  return tmdbId != null && mediaType ? posters.get(`${tmdbId}:${mediaType}`) ?? null : null;
}

/**
 * What a force finalize did: "recorded" — the play is in PlayHistory;
 * "dropped" — the row is gone but the play was too short to record
 * (recordCompletedSession's MIN_PLAY_DURATION_S), so no history row exists;
 * "failed" — warned, nothing changed.
 */
export type ForceFinalizeResult = "recorded" | "dropped" | "failed";

/**
 * Force-finalize a row whose playback has ended under its key (the next item
 * of an auto-play, a stalled ghost): its final tick is written as of `now`.
 * A row nothing has seen live since the boot re-anchor ended during the
 * outage, not now: like the absence finalizes, it records its pre-boot
 * lastSeenAt as the stop and gets no final tick (the gap is not playtime —
 * guardrail 21). "failed" when the write fails, so the caller skips the
 * session and the next tick retries; the caller updates any in-memory ledger
 * only once the row is gone (guardrail 27), and counts an END (which fires
 * activity:history-updated) only for "recorded".
 */
export async function forceFinalizeSession(
  existing: ActiveSession,
  now: Date,
  label: string,
  sessionId: string,
): Promise<ForceFinalizeResult> {
  try {
    const preBoot = preBootLastSeenAt(existing);
    const recorded = await recordCompletedSession(
      preBoot ? existing : applyFinalTick(existing, now),
      { skipSSE: true, stoppedAt: preBoot ?? now },
    );
    return recorded ? "recorded" : "dropped";
  } catch (err) {
    console.warn(`[play-history] ${label} failed for ${sessionId}:`, err);
    return "failed";
  }
}

/**
 * The outcome of a session whose previous item was just force-finalized under
 * the same key. A RECORDED previous item ENDED whatever happens to the next
 * one's create, so the tick counts it (and the route fires
 * activity:history-updated). A DROPPED one (too short for a history row) is
 * not an end: the outcome is the create's alone. A create that throws is
 * warned like writeEachSession's and still reports a recorded end.
 */
export async function afterItemChangeFinalize(
  sessionId: string,
  finalized: Exclude<ForceFinalizeResult, "failed">,
  create: () => Promise<SessionWriteOutcome>,
): Promise<SessionWriteOutcome> {
  const ended = finalized === "recorded";
  try {
    const outcome = await create();
    if (!ended) return outcome;
    return outcome === "started" ? "replaced" : "ended";
  } catch (err) {
    console.warn(`[play-history] session write failed for ${sessionId}:`, err);
    return ended ? "ended" : "skipped";
  }
}

/**
 * The fields of a continuing session's CAS update that both sources write the
 * same way: the playtime increment, the one-shot duration backfill (durationMs
 * is write-once at create, so a first tick that stamped 0 is filled once a
 * real duration appears), the resolved title and its poster.
 */
export function continuingUpdateFields(opts: {
  existing: Pick<ActiveSession, "durationMs">;
  increment: bigint;
  durationMs: number;
  tmdbId: number | null;
  mediaType: "MOVIE" | "TV" | null;
  posterPath: string | null;
}): {
  playtimeMs?: { increment: bigint };
  durationMs?: bigint;
  tmdbId?: number;
  mediaType?: "MOVIE" | "TV" | null;
  posterPath?: string;
} {
  const { existing, increment, durationMs, tmdbId, mediaType, posterPath } = opts;
  return {
    ...(increment > BigInt(0) ? { playtimeMs: { increment } } : {}),
    ...(existing.durationMs === BigInt(0) && durationMs > 0 ? { durationMs: BigInt(durationMs) } : {}),
    ...(tmdbId != null ? { tmdbId, mediaType } : {}),
    ...(posterPath ? { posterPath } : {}),
  };
}
