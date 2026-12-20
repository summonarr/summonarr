// Plex Server-Sent Events (SSE) client for real-time playback state.
//
// Plex's polled /status/sessions endpoint lies: when a client (especially
// mobile/TV) closes without a clean Stop, the session lingers in /status/sessions
// for up to 30 minutes, leaving Summonarr's "now playing" card stuck on PLAYING.
//
// The /:/eventsource/notifications endpoint is the authoritative signal — Plex
// emits a `playing` event with state="stopped" the moment a session ends.
// This module owns one long-lived SSE connection per CONFIGURED PLEX INSTANCE
// in this Node process (single-process deployment per CLAUDE.md guardrail 17):
// a PlexEventStreamManager per registry slug, reconciled as a set by
// reconcilePlexEventStream() at the bottom. Each manager finalizes its own
// instance's ActiveSession rows the instant its server reports them stopped.
// The 5s poller in /api/sync/play-history is kept as a metadata-enrichment +
// discovery layer and as a fallback if SSE drops.
//
// The `recentlyFinalizedPlexSessions` ledger (below) also lives here: the
// poller reads it to avoid re-creating a session this module just finalized,
// so both subsystems share one source of truth.

import { prisma } from "./prisma";
import { safeFetchAdminConfigured } from "./safe-fetch";
import { applyFinalTick, recordCompletedSession, isPlayHistoryEnabled, isSourceEnabled, emitActiveSessionsSnapshot, reanchorActiveSessionsOnBoot, SESSION_ABSENCE_GRACE_MS, STALE_FINALIZE_CONCURRENCY } from "./play-history";
import { mapLimit } from "./concurrency";
import { emitSSE } from "./sse-emitter";
import { getPlexSessions } from "./plex";
import { PLEX_CLIENT_VERSION, PLEX_PRODUCT } from "./plex-client-headers";
import { triggerFullSync } from "./internal-trigger";
import { DEFAULT_MEDIA_INSTANCE, activeSessionId, mediaInstanceLabel, parseActiveSessionId, plexSettingKey, type MediaInstanceKey } from "./media-instances";
import { getMediaInstances } from "./media-instance-registry";
import { processSingleton } from "./process-singleton";
import { forgetWarnOnChange, warnOnChange } from "./log-dedup";

// Plex sometimes keeps a quit session in /status/sessions for up to 30 min
// (mobile/TV clients that close without a clean Stop). When the playhead has
// not advanced for this long while state still reports "playing", treat it as
// a quit and finalize early. Tertiary fallback under the SSE feed.
export const PLEX_STALL_THRESHOLD_MS = 60_000;

// Ledger of Plex sessions finalized via SSE, the stall path, or the stale
// loop. Keyed by ActiveSession.id — activeSessionId("plex", instance, key):
// "plex:<sessionKey>" for the default instance, "plex:<instance>:<sessionKey>"
// for named ones — so two servers reusing the same sessionKey can never
// collide here. Subsequent polls skip re-creating the row while that server's
// /status/sessions still includes the ghost (a "ghost" is a session Plex keeps
// listing after the user actually quit). Deliberately shared rather than
// per-manager state: the 5s poller writes this ledger too, and the
// instance-qualified ids already keep servers apart. In-memory only: a restart
// loses the ledger, but Plex has usually dropped the session by then.
//
// Process-wide, not just module-level (see process-singleton.ts): this module is
// compiled into BOTH the instrumentation chunk (the boot-time reconcile) and the
// 5s poller's route chunk, each with its own module instance. A plain Map gave
// the SSE managers started at boot a ledger the poller never read, so a stop
// they finalized left the poller free to re-create the ghost row.
//
// Each entry also carries the playhead the 5s POLLER last saw for the key (null
// until it has seen one): a ghost's playhead is frozen, so a key whose playhead
// moves again has resumed — see isFinalizedPlexGhost.
type FinalizedEntry = { at: number; progressMs: number | null };
const recentlyFinalizedPlexSessions = processSingleton(
  "plex-events:finalizedLedger",
  () => new Map<string, FinalizedEntry>(),
);
const RECENTLY_FINALIZED_TTL_MS = 60 * 60 * 1000;
// Far above the sessions any real set of servers finalizes in an hour. Past it
// the oldest entry goes first: a ghost that loses its entry is only re-created
// and reaped again by the poller's stall detector.
export const MAX_FINALIZED_LEDGER_ENTRIES = 4_096;

// A Plex sessionKey is a small integer; anything that is not a short plain id
// is not one, and is never turned into a queue entry, a DB read or a ledger key.
const PLEX_SESSION_KEY_RE = /^[\w.-]{1,64}$/;
export function isPlexSessionKey(value: unknown): value is string {
  return typeof value === "string" && PLEX_SESSION_KEY_RE.test(value);
}

// Session ops one manager may have queued or running at once. The per-frame cap
// alone bounds nothing across frames; past this a notification is dropped and
// the 5s poller, which reads the same state, stays the backstop.
export const MAX_PENDING_SESSION_OPS = 256;

// `progressMs` is the playhead the poller observed when it finalized (its stall
// path); writers that never saw one through /status/sessions leave it null.
export function markPlexSessionFinalized(
  id: string,
  nowMs: number = Date.now(),
  progressMs: number | null = null,
): void {
  // Re-inserted so the map's order stays oldest-first by mark time.
  recentlyFinalizedPlexSessions.delete(id);
  if (recentlyFinalizedPlexSessions.size >= MAX_FINALIZED_LEDGER_ENTRIES) {
    pruneRecentlyFinalized(nowMs);
    while (recentlyFinalizedPlexSessions.size >= MAX_FINALIZED_LEDGER_ENTRIES) {
      const oldest = recentlyFinalizedPlexSessions.keys().next();
      if (oldest.done) break;
      recentlyFinalizedPlexSessions.delete(oldest.value);
    }
  }
  recentlyFinalizedPlexSessions.set(id, { at: nowMs, progressMs });
}

export function isPlexSessionRecentlyFinalized(id: string): boolean {
  return recentlyFinalizedPlexSessions.has(id);
}

/**
 * The poller's gate for a ledgered key Plex still lists: true while it still
 * looks like the ghost of the finalized play, false once it has resumed.
 *
 * A ghost's playhead is frozen (guardrail 20), so the key stays suppressed while
 * the reported viewOffset hasn't `moved` from where the poller last saw it. Once
 * it has, the play resumed under the same sessionKey (a stall finalize of a
 * stream that was only slow to report): the entry is released, so the poller
 * starts a new row instead of losing the rest of the watch for the 1h TTL.
 *
 * A key ledgered without a poller observation (an SSE stop, an absence or
 * bootstrap sweep) is only baselined on its first sighting: SSE's offset runs
 * ahead of /status/sessions, so comparing a ghost's lagging snapshot against it
 * would read as movement. `moved` is the poller's own movement rule.
 */
export function isFinalizedPlexGhost(
  id: string,
  viewOffset: number,
  moved: (fromMs: number, toMs: number) => boolean,
): boolean {
  const entry = recentlyFinalizedPlexSessions.get(id);
  if (!entry) return false;
  if (entry.progressMs === null) {
    entry.progressMs = viewOffset;
    return true;
  }
  if (!moved(entry.progressMs, viewOffset)) return true;
  recentlyFinalizedPlexSessions.delete(id);
  return false;
}

export function pruneRecentlyFinalized(nowMs: number): void {
  for (const [id, entry] of recentlyFinalizedPlexSessions) {
    if (nowMs - entry.at > RECENTLY_FINALIZED_TTL_MS) {
      recentlyFinalizedPlexSessions.delete(id);
    }
  }
}

// Drop ledger entries for sessionKeys ONE instance's Plex server no longer
// reports in /status/sessions. `currentPlexSessionKeys` holds that server's
// BARE sessionKeys; only entries whose parsed id belongs to `instance` are
// candidates, so instance A's (possibly empty) snapshot can never release —
// or keep suppressed — instance B's ledger state, and Jellyfin ids are never
// touched. The ledger exists to gate re-creation while Plex keeps a ghost
// session in its snapshot after the user quit; once Plex actually drops the
// key, the ghost is gone and the entry is just suppressing future plays that
// happen to reuse the key. Pair with the 1h TTL backstop in case Plex never
// drops a ghost.
//
// Edge case (acknowledged, not addressed): if the Plex server itself restarts
// (sessionKey counter resets to 1) within the 1h TTL of a finalize, the first
// new play in the post-restart server can land on a key we've ledger-blocked.
// Detection would require persisting machineIdentifier across Node restarts.
export function clearFinalizedNotInCurrentSnapshot(instance: MediaInstanceKey, currentPlexSessionKeys: ReadonlySet<string>): void {
  for (const id of recentlyFinalizedPlexSessions.keys()) {
    const parsed = parseActiveSessionId(id);
    if (parsed.source !== "plex" || parsed.serverInstance !== instance) continue;
    if (!currentPlexSessionKeys.has(parsed.sessionKey)) {
      recentlyFinalizedPlexSessions.delete(id);
    }
  }
}

// SSE frame parse target. Plex's "playing" event payload wraps a single
// notification under PlaySessionStateNotification. Tautulli's WebSocket
// payload encodes it as an array; the SSE feed emits a single object. Handle
// both defensively.
interface PlaySessionStateNotification {
  sessionKey?: string;
  state?: string;
  viewOffset?: number;
  ratingKey?: string;
  clientIdentifier?: string;
  key?: string;
}

type PlayingEventData = {
  PlaySessionStateNotification?:
    | PlaySessionStateNotification
    | PlaySessionStateNotification[];
};

// Plex "timeline" event payload — fires when the scanner adds, updates, or
// deletes a library item. metadataState transitions through a small lifecycle:
// "queued" → "processing" → "created" / "updated" / "deleted". Only the
// terminal states (created / updated / deleted) materially change our cached
// library data; intermediate states are noise.
interface PlexTimelineEntry {
  itemID?: number;
  sectionID?: number;
  title?: string;
  type?: number;
  metadataState?: string;
  mediaState?: string;
}

type TimelineEventData = {
  TimelineEntry?: PlexTimelineEntry | PlexTimelineEntry[];
};

// Debounce window for the scanner-triggered library re-sync. Plex's scanner
// emits a TimelineEntry for every item it touches — a full Sonarr-style import
// can produce hundreds of events in a few seconds. Coalesce them into one
// /api/sync call rather than N. 30 s is long enough to absorb a normal
// re-scan while still being responsive to one-off edits.
const TIMELINE_RESYNC_DEBOUNCE_MS = 30_000;
// Floor between two SSE-triggered full syncs, and the latest a burst may defer
// its first one. Plex streams an `updated` TimelineEntry per item for the WHOLE
// of a library scan or "refresh all metadata" pass — hours, on a big library —
// and the debounce alone turned every 30-second lull into another complete
// orchestrator run (Plex + Jellyfin + arr + episode cache), back to back, for
// as long as Plex stayed busy. Observed live (2026-08): the same run's notices
// repeating every ~minute for an afternoon. The hourly cron is the backstop, so
// a burst now coalesces into at most one run per cooldown, while MAX_WAIT keeps
// a continuous stream from resetting the debounce forever and starving the
// resync entirely. Exported for the test pins.
export const TIMELINE_RESYNC_COOLDOWN_MS = 10 * 60_000;
// How many consecutive lock-held retries the debounce will spend before backing
// off to the cooldown. See resyncSkipStreak.
export const MAX_RESYNC_SKIP_RETRIES = 3;
export const TIMELINE_RESYNC_MAX_WAIT_MS = 2 * 60_000;
// Max cadence for broadcasting the full active-sessions snapshot to admin SSE clients.
// Bounds scrub-driven fan-out without noticeably delaying the visible "now playing" UI.
const SNAPSHOT_THROTTLE_MS = 2_000;

// Reconnect backoff parameters. The poller already runs every 5s, so an SSE
// outage degrades to 60s detection (stall fallback) rather than 30 min — no
// need to hammer the server.
const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;
// A connection must LIVE this long to earn a backoff reset. Resetting on the
// first received byte (the old behavior) let a flapping-but-delivering
// connection — e.g. a reverse proxy whose read-timeout forwards Plex's opening
// frame then closes the idle upstream — pin the loop at a silent ~1s reconnect
// cycle forever, with backoff never climbing and the "failing repeatedly"
// warning below never firing. Tying the reset to uptime ≥ MAX_BACKOFF_MS makes
// it self-consistent: a connection that outlives the max backoff interval gets
// a fast retry; anything shorter escalates toward MAX and becomes visible.
const STABLE_CONNECTION_MS = MAX_BACKOFF_MS;

// Hard cap on the inter-frame SSE accumulator. Plex timeline events are small JSON
// frames (well under a KB); 4 MB is generous headroom while bounding heap growth /
// the O(n²) rescan from a hostile upstream that never emits a `\n\n` boundary.
const MAX_SSE_BUFFER_BYTES = 4 * 1024 * 1024;

// Max play/timeline notifications processed from a single SSE frame. Each one fires
// an unbounded `void` DB (+ HTTP) task; this bounds the per-frame fan-out against a
// hostile upstream. Far above any real concurrent-session/timeline count.
const MAX_NOTIFICATIONS_PER_FRAME = 256;

// Plex's SSE feed has no defined upper time bound. Reconnect periodically to
// keep the size-cap accumulator and any undici-side state fresh.
const PERIODIC_RECYCLE_MS = 22 * 60 * 60 * 1000;

// One SSE frame's event name and its data lines joined with "\n", or null when
// it carries no data (a comment or keep-alive frame).
function parseSseFrame(frame: string): { event: string; data: string } | null {
  let event = "";
  const dataParts: string[] = [];
  for (const rawLine of frame.split("\n")) {
    const line = rawLine.trimEnd();
    if (!line || line.startsWith(":")) continue;
    const colonIdx = line.indexOf(":");
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    // Per SSE spec, a single leading space after the colon is stripped.
    let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "data") dataParts.push(value);
  }
  return dataParts.length === 0 ? null : { event, data: dataParts.join("\n") };
}

// A notification's ratingKey as the string ActiveSession.sourceItemId stores
// (Plex sends it as a string; a number is tolerated). Anything else is "not
// stated", and an event that does not name its item is applied as before.
function notificationRatingKey(value: unknown): string | undefined {
  if (typeof value === "string") return value || undefined;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

// A notification's viewOffset as a stored progressMs; null when it is missing,
// non-finite or negative, and then no progressMs is written. The guardrail-20
// movement check compares this exact value with the stored one.
function toProgressMs(viewOffset: number | undefined): bigint | null {
  return viewOffset != null && Number.isFinite(viewOffset) && viewOffset >= 0
    ? BigInt(Math.floor(viewOffset))
    : null;
}

// Reads an SSE body frame by frame until `keepReading` turns false, handing
// each complete frame (without its "\n\n" terminator) to `onFrame`. Throws
// when the stream ends or a frame outgrows MAX_SSE_BUFFER_BYTES, so the caller's
// reconnect path takes over.
export async function readSseFrames(
  body: ReadableStream<Uint8Array>,
  onFrame: (frame: string) => void,
  keepReading: () => boolean,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (keepReading()) {
    const { done, value } = await reader.read();
    if (done) {
      throw new Error("SSE stream ended");
    }
    buffer += decoder.decode(value, { stream: true });
    // SSE spec allows either LF or CRLF line endings; Plex currently emits
    // LF, but normalize defensively so the frame-boundary indexOf below
    // doesn't desync if a future Plex build switches conventions.
    if (buffer.includes("\r")) buffer = buffer.replace(/\r\n/g, "\n");

    let boundary = buffer.indexOf("\n\n");
    while (boundary !== -1) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      onFrame(frame);
      boundary = buffer.indexOf("\n\n");
    }

    // Bound the inter-frame buffer. Plex timeline frames are small JSON events;
    // a (hostile/compromised) configured Plex endpoint that streams a huge blob
    // with NO `\n\n` boundary would otherwise grow `buffer` without limit (heap
    // exhaustion) AND force an O(n²) full-buffer rescan on every chunk. Past the
    // cap the frame can't be legitimate — drop the connection so the backoff/
    // reconnect path takes over instead of accumulating.
    if (buffer.length > MAX_SSE_BUFFER_BYTES) {
      throw new Error("SSE frame exceeded buffer cap");
    }
  }
}

// The bootstrap absence sweep's finalize: absent past the grace, so no final
// tick and stoppedAt = lastSeenAt (see the poller's absence sweep) — the gap
// since lastSeenAt is not playtime (a row not seen since the boot re-anchor
// records its pre-boot lastSeenAt — recordCompletedSession's preBootLastSeenAt
// — so an outage isn't counted as pause). Each ledger mark goes AFTER its
// PlayHistory write commits (guardrail 27): a failed record must not
// ledger-lock the sessionKey for an hour with no history row — it stays
// un-finalized so the next poll re-creates the row and retries.
//
// Bounded like the poller's sweep (guardrail 31): a reconnect after an outage
// ages every active session into this one pass, and each finalize is several
// queries on the five-connection pool. skipSSE per finalize, then ONE
// history-updated and ONE sessions snapshot for the whole pass.
export async function finalizeBootstrapAbsentSessions(stale: Array<Parameters<typeof recordCompletedSession>[0]>, nowMs: number): Promise<void> {
  if (stale.length === 0) return;
  const finalized = await mapLimit(stale, STALE_FINALIZE_CONCURRENCY, async (session) => {
    try {
      const recorded = await recordCompletedSession(session, { skipSSE: true });
      markPlexSessionFinalized(session.id, nowMs);
      // A play too short to record wrote no history: not an end worth a
      // history refetch, but its row is gone, so the snapshot below still goes.
      return recorded ? "recorded" : "dropped";
    } catch (err) {
      console.warn(`[plex-events] bootstrap finalize failed for ${session.id}:`, err);
      return "failed";
    }
  });
  if (!finalized.some((r) => r !== "failed")) return;
  if (finalized.includes("recorded")) emitSSE({ type: "activity:history-updated" });
  // The plays are recorded by now; a failed snapshot read must not reject the
  // bootstrap. The next poll pushes a fresh snapshot anyway.
  await emitActiveSessionsSnapshot().catch((err: unknown) => {
    console.warn("[plex-events] sessions snapshot after the bootstrap sweep failed:", err instanceof Error ? err.message : err);
  });
}

// Debounce + dispatch for the scanner-triggered library re-sync, one per
// manager. Plex emits a TimelineEntry per touched item; coalescing inside this
// window keeps a full re-scan from N+1ing /api/sync. The trigger fires HTTP to
// the local sync route with the cron bearer token — exactly the same path the
// external cron uses, so observability + auth stay consistent.
//
// Three clocks bound the dispatch (see the constants for the why):
//   debounce — fire TIMELINE_RESYNC_DEBOUNCE_MS after the LAST event;
//   max wait — but no later than TIMELINE_RESYNC_MAX_WAIT_MS after the FIRST
//              event of the burst, so a continuous stream cannot starve it;
//   cooldown — and no sooner than TIMELINE_RESYNC_COOLDOWN_MS after the
//              previous run this manager dispatched, so a long scan yields
//              one trailing run per cooldown instead of one per lull.
// When an armed resync fires. Uncapped: the debounce after this event, never
// before the cooldown floor (`notBefore`), never after the burst's `deadline`.
// Capped (the lock-race retries are spent): the plain cooldown, unclamped by
// the deadline. Pure.
export function resyncFireAt(now: number, notBefore: number, deadline: number, capped: boolean): number {
  return capped
    ? Math.max(now + TIMELINE_RESYNC_COOLDOWN_MS, notBefore)
    : Math.min(Math.max(now + TIMELINE_RESYNC_DEBOUNCE_MS, notBefore), deadline);
}

class LibraryResyncScheduler {
  // Whether the owning manager is still running; checked on re-arm and on fire.
  // Declared + assigned in the constructor body (erasable syntax only).
  private readonly isRunning: () => boolean;
  private readonly label: () => string;
  private resyncTimer: ReturnType<typeof setTimeout> | null = null;
  // Absolute latest fire time for the burst currently being coalesced.
  private resyncDeadline = 0;
  // When this manager last dispatched a trigger that actually RAN (0 = never).
  private lastResyncFiredAt = 0;
  // Consecutive "skipped" re-arms for the burst currently waiting on the
  // orchestrator lock. Reset whenever a trigger actually runs.
  //
  // The re-arm below is rate-bounded (one probe per debounce window) but was not
  // COUNT-bounded, so a long run was shadowed by a 30-second poll for its entire
  // duration. Each probe is a loopback POST that reaches pg_try_advisory_lock,
  // and withAdvisoryLock opens its own dedicated `new Client()` for that — so a
  // 20-minute run cost ~40 Postgres connect/disconnect cycles to learn nothing,
  // on a box already reporting "Unable to start a transaction in the given time".
  // Past the cap the trigger simply waits for the ordinary cooldown, which loses
  // nothing: the run currently holding the lock is itself a full library sync.
  private resyncSkipStreak = 0;

  constructor(isRunning: () => boolean, label: () => string) {
    this.isRunning = isRunning;
    this.label = label;
  }

  // Called by the manager's stop() (token/URL change, tracking off, de-registration).
  cancel(): void {
    if (this.resyncTimer) {
      clearTimeout(this.resyncTimer);
      this.resyncTimer = null;
    }
  }

  requestLibraryResync(): void {
    // A trigger that resolved "skipped" re-arms this AFTER an await, by which
    // point stop() may have run (play-history disabled, instance de-registered
    // or re-pointed) — stop() clears the timer, but it cannot reach a re-arm
    // that happens later. Without this guard the re-arm resurrects a timer on a
    // manager no longer in the map and fires an uncancellable full sync nobody
    // requested; if the lock is still held it re-arms again, forever.
    if (!this.isRunning()) return;
    const now = Date.now();
    // Past the cap, fall back to the plain cooldown floor rather than the
    // debounce — stop polling, keep the pending resync.
    const capped = this.resyncSkipStreak >= MAX_RESYNC_SKIP_RETRIES;
    const notBefore = this.lastResyncFiredAt + TIMELINE_RESYNC_COOLDOWN_MS;
    // Past the cap an already-armed timer IS the pending resync — keep it. The
    // capped fireAt below is not clamped by resyncDeadline, so clearing and
    // re-arming it on every timeline frame pushed it a full cooldown out per
    // event, and a continuous scan starved it until the stream went quiet.
    if (capped && this.resyncTimer) return;
    if (this.resyncTimer) {
      clearTimeout(this.resyncTimer);
    } else {
      this.resyncDeadline = Math.max(now + TIMELINE_RESYNC_MAX_WAIT_MS, notBefore);
    }
    const fireAt = resyncFireAt(now, notBefore, this.resyncDeadline, capped);
    this.resyncTimer = setTimeout(() => {
      this.resyncTimer = null;
      // Re-check liveness at fire time too: a stop() between arming and firing
      // clears resyncTimer, but a timer armed and fired within one tick could
      // still slip through — never dispatch a sync for a stopped manager.
      if (!this.isRunning()) return;
      const previousFiredAt = this.lastResyncFiredAt;
      this.lastResyncFiredAt = Date.now();
      void this.triggerLibrarySync(previousFiredAt);
    }, Math.max(0, fireAt - now));
  }

  private async triggerLibrarySync(previousFiredAt: number): Promise<void> {
    // Uses the single allowed internal loopback trigger (see src/lib/internal-trigger.ts
    // and CLAUDE.md guardrail 5b), so the run goes through the same /api/sync path
    // as the external cron: auth, advisory lock, orchestrator, audit recording.
    try {
      const result = await triggerFullSync();
      // Only a trigger that RAN starts a cooldown. A "skipped" (advisory lock
      // held by a cron/admin/previous run) or "failed" trigger did no work, so
      // the stamp rolls back — otherwise a lock race would silently push the
      // next change out by a whole cooldown.
      if (result !== "ran") this.lastResyncFiredAt = previousFiredAt;
      // Streak tracks CONSECUTIVE skips only: a trigger that ran means the lock
      // was free, so the next burst starts from a clean slate.
      this.resyncSkipStreak = result === "skipped" ? this.resyncSkipStreak + 1 : 0;
      // "skipped" = the orchestrator's advisory lock was held (an in-flight
      // cron/admin/previous-SSE run). Dropping the trigger there made the
      // library change wait up to SYNC_INTERVAL (1h) — re-arm the debounce so
      // it retries once the ~minutes-long run releases the lock. Bounded: each
      // retry is one cheap loopback probe per debounce window, and stop()
      // tears the timer down. "failed" is NOT re-armed (triggerFullSync
      // already warned; a broken loopback would retry forever).
      if (result === "skipped") {
        this.requestLibraryResync();
      }
    } catch (err) {
      // triggerFullSync already swallows and warns; this is defensive.
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[plex-events] ${this.label()} timeline-triggered library sync failed: ${msg}`);
    }
  }
}

// Throttle for the active-sessions SSE snapshot. emitActiveSessionsSnapshot reads
// every ActiveSession row and broadcasts the full payload to every admin client, so
// a scrubbing client (which changes progressMs on every event) would otherwise fan
// out one full snapshot per event. Leading-edge emit + trailing-edge coalesce bounds
// it to at most one snapshot per SNAPSHOT_THROTTLE_MS while still reflecting the final
// state. The progressMs/progressUpdatedAt DB writes are NOT throttled — only the emit.
class SessionsSnapshotThrottle {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastAt = 0;

  emit(): void {
    const now = Date.now();
    const elapsed = now - this.lastAt;
    if (elapsed >= SNAPSHOT_THROTTLE_MS) {
      this.lastAt = now;
      void emitActiveSessionsSnapshot().catch((err) =>
        console.warn("[plex-events] sessions snapshot emit failed:", err instanceof Error ? err.message : err),
      );
      return;
    }
    if (this.timer) return; // trailing emit already scheduled
    this.timer = setTimeout(() => {
      this.timer = null;
      this.lastAt = Date.now();
      void emitActiveSessionsSnapshot().catch((err) =>
        console.warn("[plex-events] sessions snapshot emit failed:", err instanceof Error ? err.message : err),
      );
    }, SNAPSHOT_THROTTLE_MS - elapsed);
  }

  cancel(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

// Persists whether Summonarr can reach ONE instance's *local* Plex server.
class PlexReachabilityReporter {
  private readonly instance: MediaInstanceKey;
  // Last reachability value this process persisted. Guards the upsert + SSE
  // emit so an unchanged value (the 5s poller reports the same state every
  // tick) doesn't write the row or fan out an event on every poll. null until
  // the first persist, so a stale value in the DB is corrected on the first
  // poll/connect.
  private lastReachable: boolean | null = null;
  // Persists run one after another in call order. Two overlapping calls (the
  // bootstrap's true, the poller's false) could otherwise both pass the guard
  // while nothing was latched, and land their upserts in the other order —
  // leaving the row and the latch disagreeing, with later calls suppressed.
  private chain: Promise<void> = Promise.resolve();

  constructor(instance: MediaInstanceKey) {
    this.instance = instance;
  }

  persist(reachable: boolean): Promise<void> {
    const next = this.chain.then(() => this.write(reachable));
    this.chain = next;
    return next;
  }

  private async write(reachable: boolean): Promise<void> {
    // Each manager owns its OWN server's status: the Setting key and the SSE
    // event are both instance-qualified, so one server's manager can never
    // overwrite another's. The default's key is still exactly
    // "plexServerReachable", so a single-server deployment is unchanged.
    // No-op when the value is unchanged since this process last persisted it.
    if (this.lastReachable === reachable) return;
    // Setting is the single source of truth used by the UI to render the
    // server-reachability indicator. Store a JSON blob so we can add fields
    // (lastChangedAt etc) without a schema change.
    try {
      const key = plexSettingKey(this.instance, "ServerReachable");
      const value = JSON.stringify({ reachable, observedAt: new Date().toISOString() });
      await prisma.setting.upsert({
        where: { key },
        create: { key, value },
        update: { value },
      });
      // Only record the value as persisted after the write succeeds, so a
      // failed upsert is retried on the next call rather than silently latched.
      this.lastReachable = reachable;
      // Broadcast so the UI updates without polling.
      const { emitSSE } = await import("./sse-emitter");
      emitSSE({ type: "plex:reachability", reachable, instance: this.instance });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[plex-events] persist reachability failed: ${msg}`);
    }
  }
}

class PlexEventStreamManager {
  // Which Plex instance this manager serves ("" = the default server). One
  // manager per registry slug — see the `managers` map at the bottom.
  // Declared + assigned in the constructor body because Node strip-only TS
  // rejects constructor parameter properties (erasable syntax only).
  readonly instance: MediaInstanceKey;
  private currentUrl: string | null = null;
  private currentToken: string | null = null;
  private abortController: AbortController | null = null;
  private backoffMs = INITIAL_BACKOFF_MS;
  private running = false;
  // Set once this manager has left the map for good (tracking switched off, or
  // its slug de-registered). A reconcile suspended on its settings read when
  // that happened would otherwise resume and start a stream nothing can reach.
  private disposed = false;
  private readonly resync: LibraryResyncScheduler;
  private readonly snapshots = new SessionsSnapshotThrottle();
  private readonly reachability: PlexReachabilityReporter;
  // Coalesce concurrent reconcile() callers (boot + sync route + future paths)
  // so they can't both pass the "is anything changing?" check and end up each
  // calling stop() + start a new runLoop, leaving two SSE connections alive.
  // While one reconcile is in flight, subsequent callers set `pending`; the
  // in-flight call re-runs once after it finishes to pick up the latest state.
  private reconciling = false;
  private reconcilePending = false;
  // Bumped by every stop(). A runLoop exits once this no longer matches the
  // value it started with. Without it, a loop sleeping in its backoff when
  // stop() ran could wake after a restart with the SAME url/token, pass the
  // url/token check, and keep running beside the new loop (two SSE streams).
  private loopGeneration = 0;

  constructor(instance: MediaInstanceKey) {
    this.instance = instance;
    this.resync = new LibraryResyncScheduler(() => this.running, () => this.label());
    this.reachability = new PlexReachabilityReporter(instance);
  }

  // Short per-instance tag for warn lines: "plex" for the default server
  // (unchanged for single-server deployments), "plex:remote" for a named one.
  private label(): string {
    return mediaInstanceLabel("plex", this.instance);
  }

  // warnOnChange keys (guardrail 7b) for the two warnings a reconnect loop repeats.
  private connectionWarnKey(): string {
    return `plex-events:connection:${this.instance}`;
  }

  private bootstrapWarnKey(): string {
    return `plex-events:bootstrap:${this.instance}`;
  }

  async reconcile(): Promise<void> {
    if (this.disposed) return;
    if (this.reconciling) {
      this.reconcilePending = true;
      return;
    }
    this.reconciling = true;
    try {
      do {
        this.reconcilePending = false;
        await this.doReconcile();
      } while (this.reconcilePending);
    } finally {
      this.reconciling = false;
    }
  }

  private async doReconcile(): Promise<void> {
    // Connection keys for THIS instance — for the default instance these are
    // byte-identical to the legacy plexServerUrl/plexAdminToken. Kept as one
    // findMany over both keys (NOT getPlexConfig's findUnique-based read): the
    // poller's test harness tells this module's DB reads apart from the
    // route's own BY SHAPE — one connection-keys findMany per manager
    // reconcile, plus the map reconcile's single registry findUnique below.
    const urlKey = plexSettingKey(this.instance, "ServerUrl");
    const tokenKey = plexSettingKey(this.instance, "AdminToken");
    const [phEnabled, plexSourceEnabled, settings] = await Promise.all([
      isPlayHistoryEnabled(),
      isSourceEnabled("plex"),
      prisma.setting.findMany({
        where: { key: { in: [urlKey, tokenKey] } },
        select: { key: true, value: true },
      }),
    ]);
    // Disposed while that read was in flight: this manager is no longer in the
    // map, so a stream started now could never be stopped.
    if (this.disposed) return;

    const settingMap = new Map(settings.map((r) => [r.key, r.value]));
    const url = settingMap.get(urlKey)?.replace(/\/$/, "") ?? null;
    const token = settingMap.get(tokenKey) ?? null;

    const shouldRun = phEnabled && plexSourceEnabled && !!url && !!token;

    if (!shouldRun) {
      if (this.running) this.stop();
      return;
    }

    if (this.running && this.currentUrl === url && this.currentToken === token) {
      return;
    }

    this.stop();
    this.currentUrl = url;
    this.currentToken = token;
    this.running = true;
    this.backoffMs = INITIAL_BACKOFF_MS;
    const generation = this.loopGeneration;
    void this.runLoop().catch((err) => {
      console.warn(`[plex-events] ${this.label()} loop crashed:`, err);
      // Clear the state doReconcile checks so the next 5s reconcile restarts the
      // stream — otherwise `running` stays true and every future reconcile
      // early-returns, leaving SSE dead until process restart. Guard on the
      // url/token this loop was started with: if the config changed, a newer
      // loop owns the flag and must not be killed by a stale rejection.
      if (this.loopGeneration === generation && this.currentUrl === url && this.currentToken === token) {
        this.running = false;
      }
    });
  }

  private stop(): void {
    this.running = false;
    this.loopGeneration++;
    this.abortController?.abort();
    this.abortController = null;
    // Cancel any pending debounced resync so a stop() (token/URL change) doesn't
    // still fire a full sync after the stream is torn down.
    this.resync.cancel();
    this.snapshots.cancel();
    // The session queues are kept: a chain removes itself once settled, and a
    // restarted stream's ops for the same session must queue behind the old ones.
  }

  // Stop for good: called when this manager leaves the map (the map reconcile
  // when its slug leaves the registry, stopAllPlexEventStreams). Any reconcile
  // still in flight then returns instead of starting a stream.
  dispose(): void {
    this.disposed = true;
    this.stop();
  }

  private async runLoop(): Promise<void> {
    const startedUrl = this.currentUrl;
    const startedToken = this.currentToken;
    const startedGeneration = this.loopGeneration;
    // `running` alone is not ownership: after a stop() and a restart it is
    // true again for the NEW loop, and this one would then double the backoff
    // the restart just reset. Every check below is against this loop's start.
    const owns = () =>
      this.running &&
      this.loopGeneration === startedGeneration &&
      this.currentUrl === startedUrl &&
      this.currentToken === startedToken;

    while (owns()) {
      try {
        await this.connectAndConsume();
      } catch (err) {
        if (!owns()) break;
        // Silent first failure; warn on persistent outages so an admin sees
        // something — once per distinct error, not once per retry for as long
        // as the same outage lasts (guardrail 7b). A connection that STAYS up
        // (STABLE_CONNECTION_MS) forgets it, so the next outage warns again.
        if (this.backoffMs >= MAX_BACKOFF_MS) {
          const msg = err instanceof Error ? err.message : String(err);
          warnOnChange(this.connectionWarnKey(), msg, `[plex-events] ${this.label()} connection failing repeatedly: ${msg}`);
        }
      }
      if (!owns()) break;
      await new Promise((resolve) => setTimeout(resolve, this.backoffMs));
      if (!owns()) break;
      this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
    }
  }

  private async connectAndConsume(): Promise<void> {
    const url = this.currentUrl;
    const token = this.currentToken;
    if (!url || !token) throw new Error("not configured");

    // Capture the AbortController in a local const so the recycle timer can't
    // later end up aborting a *different* connection (e.g. a settings-change
    // restart that swapped `this.abortController` for a fresh one). The
    // recycle timer must only fire against the connection it was paired with.
    //
    // Installed BEFORE the bootstrap reconcile below — bootstrapReconcile can
    // block up to plexFetch's 60s timeout against a hung server, and a stop()
    // or settings-change restart landing in that window used to find a null
    // controller (no-op abort), then have this stale loop wake up, open an SSE
    // stream against the OLD url/token, and clobber the new loop's controller.
    const localAbort = new AbortController();
    this.abortController = localAbort;
    const recycleTimer = setTimeout(() => localAbort.abort(), PERIODIC_RECYCLE_MS);
    // Set once the stream is established; read in the finally to decide whether
    // this connection lived long enough (STABLE_CONNECTION_MS) to reset backoff.
    let connectedAt = 0;

    try {
      // Safe-start reconcile: SSE is a "from-now" feed — events that fired while
      // we were disconnected (process restart, network blip, settings change) are
      // gone forever. Before subscribing, snapshot /status/sessions and finalize
      // any DB rows Plex no longer reports. Closes the post-restart window in
      // which a ghost "PLAYING" card could linger until the 5s poller or 60s
      // stall detector caught up. Runs once per (re)connect.
      await this.bootstrapReconcile(url, token);

      // A stop()/restart may have landed during the (up to 60s) bootstrap
      // await. Re-check ownership before opening the stream: a stale loop that
      // proceeded here consumed the OLD server's events for up to the 22h
      // recycle and ledger-locked colliding session keys against the new one.
      if (!this.running || localAbort.signal.aborted || this.currentUrl !== url || this.currentToken !== token) {
        return;
      }
      const body = await this.openEventStream(url, token, localAbort.signal);
      // Stream established. Backoff is NOT reset here (nor on the first byte —
      // a flapping proxy still delivers one); the finally below resets it only
      // if this connection survives STABLE_CONNECTION_MS — and so is the
      // "failing repeatedly" warning's dedup key: a proxy that accepts and then
      // drops the stream would otherwise re-arm it every cycle (guardrail 7b).
      connectedAt = Date.now();
      await readSseFrames(body, (frame) => this.handleFrame(frame), () => this.running);
    } finally {
      clearTimeout(recycleTimer);
      // Tear this connection down on EVERY exit path — an early ownership
      // return or a loop that never read (running flipped false mid-bootstrap)
      // would otherwise leave the response socket open with no owner and no
      // timer. Aborting an already-aborted/settled controller is a no-op.
      localAbort.abort();
      // Earn the backoff reset via uptime, however this connection ended
      // (stream end, error, periodic recycle). A connection that never
      // established (connectedAt === 0) or died young keeps escalating.
      // The same uptime is what ends an outage: only then does the next one
      // warn again.
      if (connectedAt > 0 && Date.now() - connectedAt >= STABLE_CONNECTION_MS) {
        this.backoffMs = INITIAL_BACKOFF_MS;
        forgetWarnOnChange(this.connectionWarnKey());
      }
      // Clear `this.abortController` only if it still points at our local one.
      // A concurrent reconcile may have swapped it for a fresh connection's
      // controller; in that case we leave it alone so the new connection can
      // still be stopped.
      if (this.abortController === localAbort) this.abortController = null;
    }
  }

  // Subscribe to playing + timeline event types. Playing drives the Now
  // Playing card; timeline lets us invalidate the library cache when Plex's
  // scanner adds/removes items. We deliberately do NOT subscribe to
  // reachability — that reports plex.tv *remote-access* status, which is
  // irrelevant for a self-hosted server reached over LAN/VPN; local
  // reachability is derived from getPlexSessions succeeding instead (see
  // persistReachability). Other notification types (transcode.*,
  // preferences, account) are dropped server-side by the filter.
  private async openEventStream(url: string, token: string, signal: AbortSignal): Promise<ReadableStream<Uint8Array>> {
    const sseUrl = `${url}/:/eventsource/notifications?filters=playing,timeline`;
    const res = await safeFetchAdminConfigured(sseUrl, {
      headers: {
        Accept: "text/event-stream",
        // The token rides a header, never the URL, so it can't land in a proxy or access log.
        "X-Plex-Token": token,
        // Required by Plex for any client-style request.
        "X-Plex-Product": PLEX_PRODUCT,
        "X-Plex-Version": PLEX_CLIENT_VERSION,
      },
      signal,
      // SSE is a long-lived stream. The default 15s timeout would abort it
      // after one quiet minute; the default 10 MB cap would trip after a few
      // days of ping accumulation. Periodic reconnect (PERIODIC_RECYCLE_MS)
      // keeps us under both ceilings without risking a runaway counter.
      timeoutMs: PERIODIC_RECYCLE_MS + 60_000,
      maxResponseBytes: Number.MAX_SAFE_INTEGER,
    });
    if (!res.ok || !res.body) {
      throw new Error(`SSE status ${res.status}`);
    }
    return res.body;
  }

  private async bootstrapReconcile(url: string, token: string): Promise<void> {
    // Re-anchor lastSeenAt to boot time BEFORE reading the rows, so a restart's
    // downtime can't make the absence-grace check below trivially true and
    // finalize a still-playing session on the first (fragile) boot snapshot.
    // Once-guarded — only the first reconcile after process start does this.
    const reanchored = await reanchorActiveSessionsOnBoot();

    let plexSessions;
    let activeDbRows;
    try {
      [plexSessions, activeDbRows] = await Promise.all([
        getPlexSessions(url, token),
        // Scoped to THIS instance's rows. Without the serverInstance filter,
        // instance A's absence sweep would read instance B's live sessions —
        // whose keys are never in A's snapshot — and finalize them all.
        prisma.activeSession.findMany({ where: { source: "plex", serverInstance: this.instance } }),
      ]);
    } catch (err) {
      // Don't block the SSE connect on a transient Plex or DB hiccup — the 5s
      // poller will reconcile within one tick.
      // Every reconnect retries this, so an unchanged failure warns once
      // (guardrail 7b); a success below forgets it.
      const msg = err instanceof Error ? err.message : String(err);
      warnOnChange(this.bootstrapWarnKey(), msg, `[plex-events] ${this.label()} bootstrap reconcile failed: ${msg}`);
      return;
    }
    forgetWarnOnChange(this.bootstrapWarnKey());

    // A successful getPlexSessions() against the local server is authoritative
    // proof Summonarr can reach Plex — mark it reachable. This is the connect-
    // time complement to the 5s poller, which is the steady-state writer (it
    // reports true on every successful poll and false when getPlexSessions
    // throws). The lastReachable guard keeps this a no-op once true.
    void this.persistReachability(true);

    const seenKeys = new Set<string>();
    for (const s of plexSessions) {
      if (s.sessionKey) seenKeys.add(s.sessionKey);
    }

    // Release ledger entries THIS server is no longer reporting — the ghost
    // they were suppressing is actually gone, and a future play reusing the
    // key should not be invisible. Instance-scoped: another server's entries
    // are never in this snapshot and must survive it.
    clearFinalizedNotInCurrentSnapshot(this.instance, seenKeys);

    const now = new Date();
    const nowMs = now.getTime();

    // Apply the SESSION_ABSENCE_GRACE_MS window the 5s poller uses. Without
    // it, a Summonarr restart (or any SSE reconnect) that races a Plex API
    // tick where the session is briefly missing from /status/sessions
    // finalizes a session that's still playing, ledger-locks the sessionKey,
    // and prevents the next poll from re-creating the row — the "Now Playing"
    // card disappears forever from the user's perspective. lastSeenAt is the
    // wall-clock anchor for "we know it was active recently"; a sub-60s gap
    // means trust the cached state and let the next snapshot confirm.
    //
    // A failed re-anchor leaves every lastSeenAt stale by the whole downtime, so
    // the grace would be trivially true for rows that are still playing. Skip the
    // sweep entirely rather than finalize on anchors we know are wrong; the
    // poller retries the re-anchor on its next tick (guardrail 21).
    if (!reanchored) {
      console.warn("[plex-events] skipping bootstrap absence sweep — boot re-anchor did not run");
      return;
    }

    const stale = activeDbRows.filter((r) =>
      !seenKeys.has(r.sessionKey)
      && nowMs - r.lastSeenAt.getTime() >= SESSION_ABSENCE_GRACE_MS,
    );
    await finalizeBootstrapAbsentSessions(stale, nowMs);
  }

  private handleFrame(frame: string): void {
    const parsed = parseSseFrame(frame);
    if (!parsed) return;
    if (parsed.event === "playing") {
      this.handlePlaying(parsed.data);
    } else if (parsed.event === "timeline") {
      this.handleTimeline(parsed.data);
    }
  }

  // Per-session op queue. Each SSE write is a read-then-write, and two
  // notifications for one session fired unordered could commit out of order (a
  // "paused" landing after the "playing" that followed it). Every op for an id
  // runs after the previous one for that id has settled.
  private sessionQueues = new Map<string, Promise<void>>();
  private pendingSessionOps = 0;
  private enqueueSessionOp(sessionKey: string, op: () => Promise<void>): void {
    const overloadKey = `plex-events:session-ops:${this.instance}`;
    if (this.pendingSessionOps >= MAX_PENDING_SESSION_OPS) {
      warnOnChange(
        overloadKey,
        "full",
        `[plex-events] ${this.label()} is sending session events faster than they can be applied; dropping the excess (the poller still tracks sessions)`,
      );
      return;
    }
    if (this.pendingSessionOps === 0) forgetWarnOnChange(overloadKey);
    this.pendingSessionOps++;
    const id = activeSessionId("plex", this.instance, sessionKey);
    const tail = (this.sessionQueues.get(id) ?? Promise.resolve()).then(op).catch((err) => {
      // Both ops catch their own failures; this only guards the chain.
      console.warn(`[plex-events] ${this.label()} session update failed for ${id}:`, err);
    });
    this.sessionQueues.set(id, tail);
    void tail.then(() => {
      this.pendingSessionOps--;
      if (this.sessionQueues.get(id) === tail) this.sessionQueues.delete(id);
    });
  }

  private handlePlaying(payload: string): void {
    let parsed: PlayingEventData;
    try {
      parsed = JSON.parse(payload) as PlayingEventData;
    } catch {
      return;
    }

    if (!parsed || typeof parsed !== "object") return;
    const raw = parsed.PlaySessionStateNotification;
    const notifications: PlaySessionStateNotification[] = (
      Array.isArray(raw) ? raw : raw ? [raw] : []
      // Cap the per-frame fan-out. Each notification fires a `void` DB query +
      // (for stops) outbound work with no concurrency bound; a hostile/compromised
      // configured Plex could pack one frame with thousands of notifications to
      // saturate the DB pool. No real server has anywhere near this many concurrent
      // sessions, so a legit frame is never truncated.
    ).slice(0, MAX_NOTIFICATIONS_PER_FRAME);

    for (const n of notifications) {
      // A frame is the server's JSON, not our type: only a string key and a
      // numeric offset are ever used as such.
      if (!n || typeof n !== "object") continue;
      if (!isPlexSessionKey(n.sessionKey)) continue;
      const sessionKey = n.sessionKey;
      const state = typeof n.state === "string" ? n.state : undefined;
      const viewOffset = typeof n.viewOffset === "number" && Number.isFinite(n.viewOffset) ? n.viewOffset : undefined;
      const ratingKey = notificationRatingKey(n.ratingKey);
      if (state === "stopped") {
        // viewOffset is the playhead position at stop. Pass it through so the
        // PlayHistory row's progressMs reflects where the user actually left
        // off, not the last 5s-poll snapshot which can lag.
        this.enqueueSessionOp(sessionKey, () => this.finalizeStopped(sessionKey, viewOffset, ratingKey));
      } else if (state === "playing" || state === "paused" || state === "buffering") {
        // Non-stop state transitions: update ActiveSession.state in near
        // realtime so the Now Playing card flips between PLAYING / PAUSED /
        // BUFFERING within ~1s instead of waiting up to 5s for the next poll.
        // The 5s poller is still authoritative for playtimeMs accumulation,
        // full metadata refresh and an item change under one sessionKey.
        this.enqueueSessionOp(sessionKey, () => this.applyLiveStateUpdate(sessionKey, state, viewOffset, ratingKey));
      }
    }
  }

  private handleTimeline(payload: string): void {
    let parsed: TimelineEventData;
    try {
      parsed = JSON.parse(payload) as TimelineEventData;
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
    const raw = parsed.TimelineEntry;
    const entries: PlexTimelineEntry[] = (
      Array.isArray(raw) ? raw : raw ? [raw] : []
    ).slice(0, MAX_NOTIFICATIONS_PER_FRAME);
    let materialChange = false;
    for (const e of entries) {
      // A frame is the server's JSON: an entry that is not an object (or whose
      // fields are of another type) never counts as a change.
      if (!e || typeof e !== "object") continue;
      // Nothing downstream ingests non-video data: the orchestrator this
      // trigger fires walks configured movie/TV sections only, so a music or
      // photo scan (artist=8..track=10, photo=13, playlist=15 — python-plexapi
      // SEARCHTYPES) was paying full multi-source syncs for zero change. Only
      // movie=1 / show=2 / season=3 / episode=4 count; an entry WITHOUT a type
      // field still counts (tolerant default — an unexpected payload shape must
      // never silently disable the resync path).
      if (e.type != null && e.type !== 1 && e.type !== 2 && e.type !== 3 && e.type !== 4) continue;
      // Only "created" / "updated" / "deleted" terminal states change the
      // library shape we cache. "queued" and "processing" are intermediate
      // scan steps that the next terminal event supersedes — ignoring them
      // both halves the event rate and avoids triggering a sync mid-scan.
      if (e.metadataState === "created" || e.metadataState === "updated" || e.metadataState === "deleted") {
        materialChange = true;
        break;
      }
    }
    if (materialChange) {
      this.resync.requestLibraryResync();
    }
  }

  // Persist whether Summonarr can reach the *local* Plex server. Called with
  // true after a successful getPlexSessions() (SSE bootstrap + 5s poller) and
  // false when that call throws. This is NOT plex.tv remote-access status —
  // that signal is intentionally ignored (irrelevant for a self-hosted server
  // reached over LAN/VPN). Exposed to the poller via setPlexReachable().
  persistReachability(reachable: boolean): Promise<void> {
    return this.reachability.persist(reachable);
  }

  private async applyLiveStateUpdate(
    sessionKey: string,
    state: "playing" | "paused" | "buffering",
    viewOffset: number | undefined,
    ratingKey?: string,
  ): Promise<void> {
    // Instance-qualified ActiveSession id: "plex:<key>" for the default
    // instance (byte-identical to the single-server era), 3-segment for named.
    const id = activeSessionId("plex", this.instance, sessionKey);
    // Skip if this session was just finalized — a late state event arriving
    // after a stop should not resurrect the row.
    if (isPlexSessionRecentlyFinalized(id)) return;
    try {
      // Read prior state so we can refresh progressUpdatedAt on a
      // resume-to-playing transition. The 5s poll's stall detector uses
      // progressUpdatedAt as the "playhead last advanced" anchor — if we
      // flip state to playing here without refreshing, the next poll sees
      // existing.state=playing (set by us) with a progressUpdatedAt frozen
      // from before the pause, and stall-finalizes on the first tick after
      // resume. The 5s poll has its own resumedToPlaying guard for the same
      // case, but it only fires when *its* prior observation was non-playing
      // — once SSE has already pre-flipped state to playing, that guard
      // silently misses, hence this companion refresh here.
      const prior = await prisma.activeSession.findUnique({
        where: { id },
        select: { state: true, progressMs: true, sourceItemId: true },
      });
      if (!prior) return;
      // Auto-play of the next item keeps the sessionKey and changes the
      // ratingKey. This event then describes the NEW item, while the row is
      // still the previous one until the poller finalizes it (its item-changed
      // rule, planPlexContinuation). Writing the new item's near-zero playhead
      // here would make that finalize record the finished item as barely
      // started, so nothing of this event goes onto the row. The poller
      // finalizes it on its next tick whatever the anchor says.
      if (ratingKey && prior.sourceItemId && ratingKey !== prior.sourceItemId) return;
      const transitionedToPlaying = prior.state !== "playing" && state === "playing";

      // Did the playhead MOVE in this event (forward OR backward — a seek is
      // still liveness)? The 5s poller's stall detector treats
      // progressUpdatedAt as "when the playhead last moved" and finalizes a
      // still-playing session once it's >60s stale (PLEX_STALL_THRESHOLD_MS).
      // Both writers must refresh the anchor on any movement; checking for a
      // strict forward advance misses backward seeks and lets the anchor go
      // stale on an actively-scrubbed stream. A frozen ghost never emits SSE
      // events at all, so refreshing on movement here cannot keep one alive.
      const progressMs = toProgressMs(viewOffset);
      const playheadMoved = progressMs !== null && progressMs !== prior.progressMs;

      const result = await prisma.activeSession.updateMany({
        where: { id },
        data: {
          state,
          ...(progressMs !== null ? { progressMs } : {}),
          ...(transitionedToPlaying || playheadMoved ? { progressUpdatedAt: new Date() } : {}),
        },
      });
      // Push a sessions snapshot only if the row actually changed, and throttle the
      // broadcast so a scrubbing client (progressMs changes every event) can't fan a
      // full multi-session snapshot out to every admin client on each event.
      if (result.count > 0) {
        this.snapshots.emit();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[plex-events] live state update failed for ${id}: ${msg}`);
    }
  }

  /**
   * Is Plex still reporting this session key?
   *
   * Tri-state on purpose — "unknown" (no url/token, or /status/sessions threw)
   * is NOT the same answer as "absent", and the two finalizeStopped branches
   * must read it differently:
   *
   * - The existing-row branch treats unknown as absent: a real stop must win
   *   over a transient error, and the ledger entry it writes closes the
   *   re-create race behind a PlayHistory row that HAS been written.
   * - The no-row branch must NOT: nothing was written, so there is no re-create
   *   race to close, and ledgering a still-playing key there blinds the poller
   *   to the whole watch for the 1h TTL (it filters ledgered keys out before it
   *   can create the row, and clearFinalizedNotInCurrentSnapshot only releases
   *   keys ABSENT from the snapshot). Skipping the ledger on a blip costs
   *   nothing: a genuine ghost the poller then creates a row for is reaped by
   *   its independent stall detector (frozen progressUpdatedAt, 60s), which
   *   ledgers it itself, and never reaches PlayHistory under
   *   MIN_PLAY_DURATION_S.
   */
  private async stillReportedByPlex(sessionKey: string): Promise<"present" | "absent" | "unknown"> {
    if (!this.currentUrl || !this.currentToken) return "unknown";
    try {
      const sessions = await getPlexSessions(this.currentUrl, this.currentToken);
      return sessions.some((s) => s.sessionKey === sessionKey) ? "present" : "absent";
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[plex-events] stop cross-check failed for ${sessionKey}: ${msg}`);
      return "unknown";
    }
  }

  private async finalizeStopped(sessionKey: string, viewOffset: number | undefined, ratingKey?: string): Promise<void> {
    const id = activeSessionId("plex", this.instance, sessionKey);
    try {
      const existing = await prisma.activeSession.findUnique({ where: { id } });
      // Already finalized and gone: a repeated stop, or one for a key the
      // ledger already holds, has nothing to cross-check — skip the full
      // /status/sessions listing it would cost.
      if (!existing && isPlexSessionRecentlyFinalized(id)) return;
      if (!existing) {
        // No row yet does NOT mean nothing is playing: a brand-new playback has
        // no ActiveSession until the 5s poller creates one (two ticks for DLNA).
        // Marking the ledger unconditionally here made a spurious stop inside
        // that window invisible to the poller for the full 1h TTL — the poller
        // filters ledgered keys out before it can create the row, and
        // clearFinalizedNotInCurrentSnapshot only releases keys ABSENT from the
        // snapshot, so a still-playing key can never release itself. The whole
        // watch was lost. Cross-check first; only ledger a key Plex agrees is gone.
        // "Agrees" is literal: a failed cross-check ("unknown") is NOT agreement.
        // Nothing has been written here, so there is no re-create race for the
        // ledger to close — ledgering on a blip would blind the poller to a real
        // play for an hour, while NOT ledgering a genuine ghost only lets the
        // poller create a row the 60s stall detector reaps (and ledgers) itself.
        if ((await this.stillReportedByPlex(sessionKey)) !== "absent") return;
        markPlexSessionFinalized(id);
        return;
      }

      // Plex Web and several cast/mobile clients emit a spurious state="stopped"
      // SSE event on pause, app-background, or player-navigation transitions —
      // not just on real stops. Without this cross-check, every such event
      // writes a Stopped PlayHistory row, deletes the ActiveSession, and ledger-
      // locks the sessionKey so the next poll can't even resurrect it as paused.
      // Confirm against /status/sessions: if Plex still reports the session in
      // any state (playing, paused, buffering), treat the SSE as advisory and
      // let the 5s poller drive state going forward. The poller's stall
      // detector + grace window catch true stops within 60s as the backstop.
      // A network blip ("unknown") falls through and finalizes — real stops win
      // over transient errors, and the ledger entry below closes the re-create race.
      if ((await this.stillReportedByPlex(sessionKey)) === "present") return;

      const now = new Date();
      // A stop that names ANOTHER item than the row's (the next item auto-played
      // under this sessionKey and was quit before the poller saw the change)
      // carries the new item's playhead. The row is still the previous item, so
      // it is finalized from its own stored playhead, as in applyLiveStateUpdate.
      const otherItem = !!ratingKey && !!existing.sourceItemId && ratingKey !== existing.sourceItemId;
      const progressMs = otherItem ? null : toProgressMs(viewOffset);
      const finalized = applyFinalTick(existing, now, progressMs !== null ? { progressMs } : {});

      await recordCompletedSession(finalized, { stoppedAt: now });

      // Ledger AFTER the PlayHistory write commits (guardrail 27): if recordCompletedSession
      // throws, the outer catch logs and we leave the session un-finalized so the
      // poller retries — rather than ledger-locking the sessionKey for an hour with
      // no history row. Still set before the deleteMany below so the re-create race
      // with the concurrent poller stays closed on the success path.
      markPlexSessionFinalized(id);

      // SSE is the authoritative stop signal. recordCompletedSession's CAS on
      // lastSeenAt may have left the ActiveSession row in place if the poller
      // bumped lastSeenAt between our findUnique and the upsert. The
      // PlayHistory row is already written; force-clean the ActiveSession so
      // the now-playing UI clears on the next sessions snapshot. The ledger
      // entry above prevents a re-create race with the concurrent poller.
      const forced = await prisma.activeSession.deleteMany({ where: { id } })
        .then((r) => (r?.count ?? 0) > 0)
        .catch(() => false);
      // recordCompletedSession's own snapshot (or, for a short play, the one
      // after its CAS delete) ran before this force-clean; when the force-clean
      // is what removed the row, push the snapshot again so the card clears now.
      if (forced) {
        await emitActiveSessionsSnapshot().catch((snapErr: unknown) => {
          console.warn("[plex-events] sessions snapshot after a stop failed:", snapErr instanceof Error ? snapErr.message : snapErr);
        });
      }
    } catch (err) {
      console.warn(`[plex-events] finalize stop failed for ${id}:`, err);
    }
  }
}

// One manager per configured Plex instance, keyed by slug ("" = default).
// Created lazily by the map reconcile below; removed ONLY when the slug
// leaves the registry — a manager whose slug remains but whose connection
// Settings were cleared stops itself via its own doReconcile shouldRun check.
//
// Process-wide for the same reason as the ledger above. With a per-chunk map the
// boot reconcile (instrumentation chunk) and the poller (route chunk) each ran
// their OWN manager per instance: two SSE streams per server, and the boot set
// was never reconciled again — it kept streaming against the boot-time URL/token
// after a settings change and kept writing play history after tracking was
// switched off, because stopAllPlexEventStreams only reached the poller's map.
const managers = processSingleton(
  "plex-events:managers",
  () => new Map<MediaInstanceKey, PlexEventStreamManager>(),
);

// Module-level mirror of the per-manager reconcile coalescing (same do-while
// shape): the boot hook (instrumentation.ts) and the 5s poller both call
// reconcilePlexEventStream, and two overlapping whole-map passes could
// otherwise race the create/stop decision for a slug. Per-manager reconciles
// WITHIN one pass still run concurrently — this guard is only about map
// passes.
// Process-wide alongside `managers` — a per-chunk guard could not coalesce a
// boot pass with a poller pass over the one shared map.
const mapReconcile = processSingleton("plex-events:mapReconcile", () => ({ running: false, pending: false }));

async function reconcileManagerMap(): Promise<void> {
  // Registry read: exactly one setting.findUnique (key "plexInstances"); the
  // default ("") instance is always present in the result. Deliberately
  // getMediaInstances and NOT getSyncableMediaInstances — the per-instance
  // connection check belongs to each manager's own doReconcile (which reads
  // the two connection keys and decides shouldRun), and the poller's test
  // harness tells this module's DB reads apart from the route's own BY SHAPE:
  // one registry findUnique per map pass + one connection-keys findMany per
  // manager reconcile, nothing else.
  const instances = await getMediaInstances("plex");

  const known = new Set(instances.map((i) => i.slug));
  for (const [slug, mgr] of managers) {
    if (!known.has(slug)) {
      // Slug left the registry: stop the stream and drop the manager. Its
      // connection Setting rows may well still exist — that's fine; registry
      // removal is the only map-level removal trigger, and nothing re-creates
      // the manager while the slug is unregistered.
      mgr.dispose();
      managers.delete(slug);
    }
  }

  await Promise.all(
    instances.map((i) => {
      let mgr = managers.get(i.slug);
      if (!mgr) {
        mgr = new PlexEventStreamManager(i.slug);
        managers.set(i.slug, mgr);
      }
      return mgr.reconcile();
    }),
  );
}

// Stop every Plex SSE stream and drop its manager. Called when play-history tracking is
// turned OFF: the 5s poller returns early in that case and so never reaches
// reconcilePlexEventStream, and reconcileManagerMap tears down only managers whose slug
// left the REGISTRY — neither path consults the enabled flag. An already-open stream
// therefore kept receiving Plex timeline events and writing PlayHistory + ActiveSession
// rows after an admin had explicitly disabled tracking. Idempotent: a no-op once empty,
// and the next enabled poll re-creates the managers through the normal reconcile.
// dispose(), not stop(): a manager's reconcile can be suspended on its settings
// read right now, and must not resume into a stream once it is out of the map.
export function stopAllPlexEventStreams(): void {
  for (const [slug, mgr] of managers) {
    mgr.dispose();
    managers.delete(slug);
  }
}

// Idempotent: reads the instance registry plus each instance's Settings and
// starts/stops/restarts SSE connections as needed. Cheap to call repeatedly —
// the play-history poller invokes this every 5s so settings edits via the admin
// UI propagate within one tick.
export async function reconcilePlexEventStream(): Promise<void> {
  if (mapReconcile.running) {
    mapReconcile.pending = true;
    return;
  }
  mapReconcile.running = true;
  try {
    do {
      mapReconcile.pending = false;
      await reconcileManagerMap();
    } while (mapReconcile.pending);
  } finally {
    mapReconcile.running = false;
  }
}

// Report whether a local Plex server is reachable. Called by the 5s poller:
// true after a successful getPlexSessions(), false when it throws.
// Deduped + SSE-broadcast inside the manager so the UI's reachability badge
// tracks actual local connectivity rather than plex.tv remote-access status.
// Before the first reconcile creates that instance's manager this is a no-op —
// the next 5s tick reports again, so nothing is lost.
export function setPlexReachable(
  reachable: boolean,
  instance: MediaInstanceKey = DEFAULT_MEDIA_INSTANCE,
): Promise<void> {
  // Addresses THAT instance's manager, so the 5s poller's per-instance probe
  // result lands on the server it actually probed. Defaults to the default
  // instance so an older single-server call site keeps its exact behaviour.
  const mgr = managers.get(instance);
  if (!mgr) return Promise.resolve();
  return mgr.persistReachability(reachable);
}
