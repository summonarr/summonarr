// Watch sync, Plex ⇄ Jellyfin — the PURE half: which plays belong to a pair,
// and which items on the other server they mark. Zero runtime imports, so the
// unit suite pins every rule without a DB or a server. The data half is
// watch-sync-data.ts.
//
// What it does: an ADMIN pairs a Plex account (a MediaServerUser on one Plex
// server) with a Jellyfin user (a MediaServerUser on one Jellyfin server), and
// picks a direction ("both" by default):
//   - Plex → Jellyfin: every movie and episode Plex's own history COUNTED as
//     watched for that account (/status/sessions/history/all — Plex's "played"
//     threshold, never Summonarr's 80% one) is marked played in the Jellyfin
//     account, with Plex's viewedAt as the play date.
//   - Jellyfin → Plex: every item the Jellyfin user has PLAYED (Jellyfin's own
//     flag) is marked watched for the Plex account (/:/scrobble — no date can
//     be sent).
//
// Rules (guardrail 19e):
//   - ADD-ONLY in both directions. Nothing here ever marks an item unplayed:
//     neither server's record says "marked unwatched" reliably, and an unmark is
//     not recoverable.
//   - No echo. An item this sync marked on one side is never read back as a
//     source on that side (`skipItemKeys` / `skipItemIds`), and an item already
//     played on the target is recorded "already" without a write — so a mark
//     can't bounce back and forth or bump a play count.
//   - It never writes PlayHistory. A mark creates no session on either server,
//     so the play-history poller and SSE stream never see it (guardrail 19).
//   - Nothing is paired automatically. A Plex account and a Jellyfin user linked
//     to the same Summonarr user are only SUGGESTED to the admin.
//   - A title is matched by TMDB id through each server's library cache; an
//     episode by (season, episode) inside the matched series. Season 0 (specials)
//     is never matched — the two servers number specials independently, and a
//     wrong mark is worse than a missing one. Every Jellyfin copy of a title
//     (guardrail 37) is marked.

import type { PlexHistoryEntry } from "./upstream-watch";

// Plex history is re-read this far behind where the last read reached, so an
// entry Plex wrote late (a play finalized after a later one) is not skipped.
// The per-pair ledger makes the re-read free: a re-planned item is a duplicate.
export const WATCH_SYNC_HISTORY_OVERLAP_MS = 2 * 60 * 60 * 1000;
// Marks applied per pair per run. A first run (the whole history) queues
// everything at once and drains over the following runs.
export const WATCH_SYNC_BATCH = 500;
// A failed mark is retried on later runs until it has failed this many times.
export const WATCH_SYNC_MAX_ATTEMPTS = 5;
// A multi-episode file claims at most this many episode numbers (a hostile
// IndexNumberEnd can't make the index unbounded).
export const WATCH_SYNC_MAX_EPISODE_SPAN = 50;

export type WatchSyncMediaType = "MOVIE" | "TV";

export type WatchSyncDirection = "both" | "toJellyfin" | "toPlex";
export const WATCH_SYNC_DIRECTIONS: readonly WatchSyncDirection[] = ["both", "toJellyfin", "toPlex"];

export function parseWatchSyncDirection(v: unknown): WatchSyncDirection | null {
  return typeof v === "string" && (WATCH_SYNC_DIRECTIONS as readonly string[]).includes(v) ? (v as WatchSyncDirection) : null;
}

// Does a pair stored with `direction` sync toward `target`? An unknown stored
// value syncs NOTHING (fail closed: a write into someone's account needs an
// explicit direction).
export function syncsToward(direction: string | null, target: "toJellyfin" | "toPlex"): boolean {
  return direction === "both" || direction === target;
}

export interface WatchSyncPairInput {
  id: string;
  // The Plex MediaServerUser's sourceUserId: the plex.tv account id.
  plexAccountId: string;
  // Where this pair's history was last read to; null = never (full backfill).
  historyReadTo: Date | null;
}

// A Plex play that belongs to a pair, resolved to a TMDB title.
export interface WatchSyncPlay {
  tmdbId: number;
  mediaType: WatchSyncMediaType;
  // Episodes only.
  seasonNumber: number | null;
  episodeNumber: number | null;
  viewedAt: Date | null;
}

export interface PlexTitle {
  tmdbId: number;
  mediaType: WatchSyncMediaType;
}

// Plex reports the SERVER OWNER's plays under the local account id "1", never
// their plex.tv id (the play-history poller rewrites it the same way). Every
// MediaServerUser row is keyed by the plex.tv id, so the owner's history only
// matches a pair once "1" is rewritten. Unknown owner id ⇒ left as "1", which
// matches no pair.
export function normalizePlexAccountId(accountId: string | null, ownerAccountId: string | null): string | null {
  if (accountId === null) return null;
  return accountId === "1" && ownerAccountId ? ownerAccountId : accountId;
}

// Where a pair's read must go back to — its Plex history (historyReadTo) or its
// Jellyfin played list (jellyfinReadTo): undefined (all of it) on a first run,
// otherwise the read point minus the overlap.
export function readBackTo(readTo: Date | null): Date | undefined {
  return readTo === null ? undefined : new Date(readTo.getTime() - WATCH_SYNC_HISTORY_OVERLAP_MS);
}

// A pair removed and later re-created for the SAME two identities starts with
// empty ledgers, and the ledgers are the only record of which plays on either
// side this sync wrote itself (the echo guard, guardrail 19e). Read from the
// beginning, the new pair would take those marks for the user's own plays and
// write them back. So it starts reading where the removed pair stopped: at the
// removal, plus the overlap so `readBackTo` lands exactly ON the removal — every
// mark the old pair made is dated before it (a Jellyfin mark carries the Plex
// play's date, a Plex scrobble its own time, and the removal waits out any run
// in flight). null = never removed: the full backfill, as for any new pair.
// Plays from before the removal that the old pair never planned are not
// re-read — the price of never echoing. The stored point is ahead of the clock
// until the overlap has passed; nextReadPoint keeps it there (never pulls it
// back to an earlier play), so no later read reaches behind the removal.
export function readPointAfterRemoval(removedAt: Date | null): Date | null {
  return removedAt === null ? null : new Date(removedAt.getTime() + WATCH_SYNC_HISTORY_OVERLAP_MS);
}

// The newest viewedAt in a read — what every pair on that server has now been
// read to. null when the read had no dated entry (keep the previous mark).
export function newestViewedAt(entries: readonly PlexHistoryEntry[]): Date | null {
  return newestDate(entries, (e) => e.viewedAt);
}

// The latest valid date among `items`; null when none has one.
function newestDate<T>(items: readonly T[], dateOf: (item: T) => Date | null): Date | null {
  let best: number | null = null;
  for (const item of items) {
    const t = dateOf(item)?.getTime();
    if (t !== undefined && Number.isFinite(t) && (best === null || t > best)) best = t;
  }
  return best === null ? null : new Date(best);
}

// One source play → a WatchSyncPlay through its title lookup: a movie by its own
// key, an episode by its show's, with both episode numbers required. null =
// unresolved (counted by the caller, never guessed at).
function resolvePlay(
  entry: { kind: "movie" | "episode"; itemKey: string; showKey: string | null; seasonNumber: number | null; episodeNumber: number | null },
  viewedAt: Date | null,
  titleFor: (key: string) => PlexTitle | null,
): WatchSyncPlay | null {
  if (entry.kind === "movie") {
    const title = titleFor(entry.itemKey);
    if (!title || title.mediaType !== "MOVIE") return null;
    return { tmdbId: title.tmdbId, mediaType: "MOVIE", seasonNumber: null, episodeNumber: null, viewedAt };
  }
  const title = entry.showKey ? titleFor(entry.showKey) : null;
  if (!title || title.mediaType !== "TV" || entry.seasonNumber === null || entry.episodeNumber === null) return null;
  return { tmdbId: title.tmdbId, mediaType: "TV", seasonNumber: entry.seasonNumber, episodeNumber: entry.episodeNumber, viewedAt };
}

export interface PairPlaysResult {
  plays: WatchSyncPlay[];
  // This account's plays whose title is not in the Plex library cache (or that
  // carry no usable key/episode numbers) — counted, never guessed at.
  unresolved: number;
  // The oldest dated unresolved play at or after `holdSince`, if any: the read
  // point must not move past it (heldReadTo).
  heldAt: Date | null;
}

// A source play whose title the SOURCE server's library cache can't name yet
// (added since the last library sync) is held for this long: the read point
// stops just before it, so it is read again — and planned — once the library
// sync indexes the title. Past this the play is taken as never resolving
// (deleted, unmatched, in a library Summonarr doesn't sync), so a dead item
// can't hold the read point for good. The For You import's rule (40c).
export const WATCH_SYNC_UNRESOLVED_HOLD_MS = 48 * 60 * 60 * 1000;

// From when an unresolved play is still held, at `now`.
export function unresolvedHoldSince(now: Date): Date {
  return new Date(now.getTime() - WATCH_SYNC_UNRESOLVED_HOLD_MS);
}

function noteUnresolved(acc: { unresolved: number; heldAt: Date | null }, at: Date | null, holdSince: Date | null): void {
  acc.unresolved++;
  if (holdSince === null || at === null || !Number.isFinite(at.getTime()) || at.getTime() < holdSince.getTime()) return;
  if (acc.heldAt === null || at.getTime() < acc.heldAt.getTime()) acc.heldAt = at;
}

// The read point a read may move to when it held an unresolved play: just
// before that play, never past `readTo`. nextReadPoint still never moves a
// point backwards. null heldAt = no hold.
export function heldReadTo(readTo: Date | null, heldAt: Date | null): Date | null {
  if (heldAt === null) return readTo;
  const before = new Date(heldAt.getTime() - 1);
  return readTo === null || before.getTime() < readTo.getTime() ? before : readTo;
}

// The plays in one Plex server's history read that belong to `pair`: its
// account (owner id rewritten), on or after its read point minus the overlap
// (all of them on a first run), resolved to a TMDB title through the Plex
// library cache. A movie resolves by its own ratingKey, an episode by its
// show's.
export function playsForPair(
  entries: readonly PlexHistoryEntry[],
  pair: WatchSyncPairInput,
  ownerAccountId: string | null,
  plexTitleForKey: (ratingKey: string) => PlexTitle | null,
  // Plex items THIS sync marked watched for the account (Jellyfin → Plex): their
  // history entries are our own echo, never a source.
  skipItemKeys: ReadonlySet<string> = new Set(),
  // Unresolved plays at or after this are held (unresolvedHoldSince); null = none.
  holdSince: Date | null = null,
): PairPlaysResult {
  const since = pair.historyReadTo === null ? null : pair.historyReadTo.getTime() - WATCH_SYNC_HISTORY_OVERLAP_MS;
  const plays: WatchSyncPlay[] = [];
  const acc = { unresolved: 0, heldAt: null as Date | null };
  for (const e of entries) {
    if (normalizePlexAccountId(e.accountId, ownerAccountId) !== pair.plexAccountId) continue;
    // An undated entry on an incremental run can't be placed in the window;
    // the first (full) run took it.
    if (since !== null && (e.viewedAt === null || e.viewedAt.getTime() < since)) continue;
    if (skipItemKeys.has(e.itemKey)) continue;
    const play = resolvePlay(e, e.viewedAt, plexTitleForKey);
    if (play) plays.push(play);
    else noteUnresolved(acc, e.viewedAt, holdSince);
  }
  return { plays, ...acc };
}

// ── Jellyfin → Plex ─────────────────────────────────────────────────────────

// One played item from the Jellyfin user's list (upstream-watch's parser).
export interface JellyfinPlayedInput {
  kind: "movie" | "episode";
  itemKey: string;
  showKey: string | null;
  seasonNumber: number | null;
  episodeNumber: number | null;
  lastPlayedAt: Date | null;
}

export function newestPlayedAt(items: readonly JellyfinPlayedInput[]): Date | null {
  return newestDate(items, (it) => it.lastPlayedAt);
}

// The Jellyfin user's played items as plays: a movie resolves by its own item
// id, an episode by its series id, through the Jellyfin library cache. Items
// THIS sync marked played (Plex → Jellyfin) are skipped — our own echo.
export function playsFromJellyfin(
  items: readonly JellyfinPlayedInput[],
  jellyfinTitleForId: (itemId: string) => PlexTitle | null,
  skipItemIds: ReadonlySet<string> = new Set(),
  // Unresolved plays at or after this are held (unresolvedHoldSince); null = none.
  holdSince: Date | null = null,
): PairPlaysResult {
  const plays: WatchSyncPlay[] = [];
  const acc = { unresolved: 0, heldAt: null as Date | null };
  for (const it of items) {
    if (skipItemIds.has(it.itemKey)) continue;
    const play = resolvePlay(it, it.lastPlayedAt, jellyfinTitleForId);
    if (play) plays.push(play);
    else noteUnresolved(acc, it.lastPlayedAt, holdSince);
  }
  return { plays, ...acc };
}

// The TV titles a set of plays needs episode lists for (specials excluded —
// they are never matched).
export function seriesNeeded(plays: readonly WatchSyncPlay[]): number[] {
  const out = new Set<number>();
  for (const p of plays) if (p.mediaType === "TV" && p.seasonNumber !== null && p.seasonNumber > 0) out.add(p.tmdbId);
  return [...out];
}

export interface EpisodeIdRow {
  seasonNumber: number;
  episodeNumber: number;
  episodeNumberEnd: number | null;
  itemId: string;
}

// (season, episode) → every Jellyfin episode item that holds it, across every
// copy of the series. A multi-episode file answers for each number it spans.
export function indexEpisodes(rows: Iterable<EpisodeIdRow>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const r of rows) {
    const last = r.episodeNumberEnd !== null
      ? Math.min(r.episodeNumberEnd, r.episodeNumber + WATCH_SYNC_MAX_EPISODE_SPAN - 1)
      : r.episodeNumber;
    for (let n = r.episodeNumber; n <= last; n++) {
      const k = `${r.seasonNumber}:${n}`;
      const ids = out.get(k);
      if (!ids) out.set(k, [r.itemId]);
      else if (!ids.includes(r.itemId)) ids.push(r.itemId);
    }
  }
  return out;
}

// The items a set of plays can mark on the TARGET server — Jellyfin item ids, or
// Plex ratingKeys. Every copy of a title is listed.
export interface MarkTargets {
  // tmdbId → every movie item id/key for it on the pair's target server.
  movies: ReadonlyMap<number, readonly string[]>;
  // tmdbId → (season:episode → episode item ids/keys) on the target server. A
  // TV title absent here is not on that server.
  episodes: ReadonlyMap<number, ReadonlyMap<string, readonly string[]>>;
}

export interface PlannedMark {
  // A Jellyfin item id or a Plex ratingKey, per the direction.
  targetId: string;
  // The LATEST Plex viewedAt among the plays that map to this item.
  datePlayed: Date | null;
}

export interface PlanResult {
  marks: PlannedMark[];
  // Plays whose title or episode is not on the pair's Jellyfin server.
  unmatched: number;
}

export function planMarks(plays: readonly WatchSyncPlay[], targets: MarkTargets): PlanResult {
  const byItem = new Map<string, Date | null>();
  let unmatched = 0;
  const add = (id: string, at: Date | null) => {
    if (!byItem.has(id)) { byItem.set(id, at); return; }
    const prev = byItem.get(id) ?? null;
    if (at && (!prev || at > prev)) byItem.set(id, at);
  };
  for (const p of plays) {
    const ids = targetIdsFor(p, targets);
    if (ids.length === 0) { unmatched++; continue; }
    for (const id of ids) add(id, p.viewedAt);
  }
  return { marks: [...byItem].map(([targetId, datePlayed]) => ({ targetId, datePlayed })), unmatched };
}

export type WatchSyncMarkStatus = "pending" | "marked" | "already" | "missing" | "failed";

// Bounded, single-line error text for the ledger and the admin page — never a
// URL (an admin-configured server address) or a token.
export function safeWatchSyncError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw
    .replace(/https?:\/\/\S+/gi, "<url>")
    .replace(/(token|api_key|apikey)=\S+/gi, "$1=<redacted>")
    .replace(/\s+/g, " ")
    .slice(0, 300);
}

// ── Resume positions (pair.syncProgress) ─────────────────────────────────────
//
// An in-progress item ("played 12 min") is copied to the other server as a
// resume point. The rules keep it from fighting the user or itself:
//   - Only a real resume point moves: at least WATCH_SYNC_PROGRESS_MIN_MS in and
//     short of WATCH_SYNC_PROGRESS_MAX_FRACTION of the runtime (past that the
//     item is watched, which the played-state sync handles).
//   - The NEWER side wins (Plex lastViewedAt vs Jellyfin LastPlayedDate). A
//     target that has seen activity since the source's never gets overwritten:
//     the user moved on there (finished it, restarted it).
//   - A Jellyfin resume point with no date is older than a dated Plex one: a real
//     Jellyfin play always stamps one, so only a copied position lacks it.
//   - A position this sync wrote is not activity. Plex stamps a copied position
//     with the time of the copy, while Jellyfin dates a play by its START, so a
//     copy made mid-play would look newer than the play it came from. A side
//     still at the position written there is never the source, and its date never
//     blocks the other side.
//   - Within WATCH_SYNC_PROGRESS_TOLERANCE_MS nothing is written, so a copy can't
//     bounce back as a "change" on the next run.
//   - Watched beats in-progress: a target that is played with no resume point is
//     left alone, and nothing here ever clears a played flag.

export const WATCH_SYNC_PROGRESS_MIN_MS = 60_000;
export const WATCH_SYNC_PROGRESS_TOLERANCE_MS = 30_000;
export const WATCH_SYNC_PROGRESS_MAX_FRACTION = 0.95;
// Titles considered per pair per run.
export const WATCH_SYNC_PROGRESS_MAX_UNITS = 200;
// How long a written position is remembered after its last write. It only has to
// outlast the play it was copied from: the next play dates its own side anew.
export const WATCH_SYNC_POSITION_KEEP_MS = 90 * 24 * 60 * 60 * 1000;
// A FULL sync (a user moving between platforms) considers every partial watch.
export const WATCH_SYNC_FULL_PROGRESS_MAX_UNITS = 5_000;
// Batches a full sync applies per direction in one run (each is WATCH_SYNC_BATCH
// items); the run's own time budget ends it sooner on a slow server.
export const WATCH_SYNC_FULL_MAX_BATCHES = 200;

export interface ProgressState {
  positionMs: number;
  durationMs: number | null;
  // The server's last-activity stamp for this user and item; null = unknown.
  lastActivity: Date | null;
  played: boolean;
}

export function isResumePoint(s: ProgressState | null): boolean {
  if (!s || !Number.isFinite(s.positionMs) || s.positionMs < WATCH_SYNC_PROGRESS_MIN_MS) return false;
  if (s.durationMs && s.durationMs > 0 && s.positionMs / s.durationMs >= WATCH_SYNC_PROGRESS_MAX_FRACTION) return false;
  return true;
}

// Watched with no resume point: takes no position (watched beats in-progress).
// Applied to the title's latest copy AND to every copy written, since copies of
// one title can differ (one watched, one paused).
export function isWatchedWithoutResume(s: ProgressState): boolean {
  return s.played && !isResumePoint(s);
}

export interface ProgressDecision {
  target: "toJellyfin" | "toPlex";
  positionMs: number;
  // The source's activity date, to be stored with the position; null when it is
  // unknown or would move the target's own date back.
  activity: Date | null;
}

// The last position this sync wrote for a title, and the side it wrote it to.
export interface WrittenPosition {
  target: string;
  positionMs: number;
}

function activityMs(s: ProgressState): number | null {
  return s.lastActivity?.getTime() ?? null;
}

// Whether `s` still sits where this sync put it: no activity of the user's own.
function isOwnCopy(s: ProgressState, side: ProgressDecision["target"], written: WrittenPosition | null): boolean {
  return written?.target === side && Math.abs(s.positionMs - written.positionMs) <= WATCH_SYNC_PROGRESS_TOLERANCE_MS;
}

// Which side's resume point is copied: the only side holding one of the user's
// own, or — both holding one — the side with the newer activity. null when
// neither does, or when both do and which is newer can't be told.
function resumeSource(plex: ProgressState, jellyfin: ProgressState, written: WrittenPosition | null): "plex" | "jellyfin" | null {
  const plexResume = isResumePoint(plex) && !isOwnCopy(plex, "toPlex", written);
  const jfResume = isResumePoint(jellyfin) && !isOwnCopy(jellyfin, "toJellyfin", written);
  if (!plexResume && !jfResume) return null;
  if (!(plexResume && jfResume)) return plexResume ? "plex" : "jellyfin";
  const a = activityMs(plex);
  const b = activityMs(jellyfin);
  if (a === null || a === b) return null;
  if (b === null) return "plex";
  return a > b ? "plex" : "jellyfin";
}

// One title's state on each side → the write to make, if any. `direction` is
// the pair's; a side missing on a server (null) is never a target. `written` is
// the last position this sync wrote for the title.
export function decideProgress(
  plex: ProgressState | null,
  jellyfin: ProgressState | null,
  direction: string | null,
  written: WrittenPosition | null = null,
): ProgressDecision | null {
  if (!plex || !jellyfin) return null;
  const source = resumeSource(plex, jellyfin, written);
  if (!source) return null;
  const src = source === "plex" ? plex : jellyfin;
  const dst = source === "plex" ? jellyfin : plex;
  const target = source === "plex" ? "toJellyfin" : "toPlex";
  if (!syncsToward(direction, target)) return null;
  if (Math.abs(src.positionMs - dst.positionMs) <= WATCH_SYNC_PROGRESS_TOLERANCE_MS) return null;
  // Watched beats in-progress.
  if (isWatchedWithoutResume(dst)) return null;
  // The target saw activity at or after the source's: the user moved on there.
  const ts = activityMs(src);
  const td = activityMs(dst);
  const newer = td === null || (ts !== null && ts > td);
  if (!newer && !isOwnCopy(dst, target, written)) return null;
  return { target, positionMs: Math.round(src.positionMs), activity: newer ? src.lastActivity : null };
}

// The progress unit a play belongs to: a movie, or one episode of a show.
export function progressUnitKey(p: Pick<WatchSyncPlay, "tmdbId" | "mediaType" | "seasonNumber" | "episodeNumber">): string | null {
  if (p.mediaType === "MOVIE") return `m:${p.tmdbId}`;
  if (p.seasonNumber === null || p.seasonNumber < 1 || p.episodeNumber === null) return null;
  return `e:${p.tmdbId}:${p.seasonNumber}:${p.episodeNumber}`;
}

// Several copies of one title on a server: the one the user touched last.
export function latestState(states: ReadonlyArray<ProgressState>): ProgressState | null {
  let best: ProgressState | null = null;
  for (const s of states) {
    if (!best) { best = s; continue; }
    const a = s.lastActivity?.getTime() ?? -Infinity;
    const b = best.lastActivity?.getTime() ?? -Infinity;
    if (a > b || (a === b && s.positionMs > best.positionMs)) best = s;
  }
  return best;
}

// Every copy of a play's title on the target, from resolved MarkTargets.
export function targetIdsFor(p: WatchSyncPlay, targets: MarkTargets): readonly string[] {
  if (p.mediaType === "MOVIE") return targets.movies.get(p.tmdbId) ?? [];
  if (p.seasonNumber === null || p.seasonNumber < 1 || p.episodeNumber === null) return [];
  return targets.episodes.get(p.tmdbId)?.get(`${p.seasonNumber}:${p.episodeNumber}`) ?? [];
}

// ── Run budget and checkpoints ───────────────────────────────────────────────
//
// A first run can be big (a whole history, an episode walk per show). It is
// planned OLDEST FIRST in chunks of WATCH_SYNC_PLAN_CHUNK plays, and the read
// point moves to each finished chunk's newest play — so everything at or
// before the read point is queued, and a run cut short resumes exactly where
// it stopped (the next read takes only plays after the read point, less the
// overlap; the ledger absorbs the overlap). The whole run gets
// WATCH_SYNC_RUN_BUDGET_MS, below the advisory lock's 30-minute timeout, so it
// stops on its own terms and records what it did.

export const WATCH_SYNC_PLAN_CHUNK = 200;
export const WATCH_SYNC_RUN_BUDGET_MS = 20 * 60 * 1000;
export const WATCH_SYNC_STOPPED_MESSAGE = "Stopped at the run time limit; continues on the next run";
// A Plex history read that hit its cap keeps the NEWEST records: what it read is
// planned and the read point moves past the oldest plays, which were never read.
// A re-scan reads the same capped window again, so it can't bring them back.
export const WATCH_SYNC_HISTORY_TRUNCATED_MESSAGE =
  "Plex history is longer than the read cap: the oldest plays were not read and won't be marked (a re-scan reads the same capped window)";

// Oldest play first; undated plays first of all (they can't be placed after a
// read point, so a first run takes them before any dated chunk moves it).
export function oldestFirst<T extends { viewedAt: Date | null }>(plays: readonly T[]): T[] {
  return [...plays].sort((a, b) => (a.viewedAt?.getTime() ?? -Infinity) - (b.viewedAt?.getTime() ?? -Infinity));
}

// The newest dated play in a chunk — the read point once it is queued.
export function chunkReadTo(chunk: ReadonlyArray<{ viewedAt: Date | null }>): Date | null {
  return newestDate(chunk, (p) => p.viewedAt);
}

// Where a read point moves after a read that reached `readTo`. Never past
// `now`: a play dated in the future (a client or server with its clock ahead)
// would otherwise push the read point ahead of every real play to come, and
// each later read, which starts at the read point minus the overlap, would skip
// them until the clock caught up — for good, since nothing reads behind a read
// point. A point stored more than the overlap ahead of `now` is pulled back to
// it (or to the newest real play) so a pair that hit this before heals on its
// next read. A point at most the overlap ahead is KEPT: that is a removed
// pair's echo floor (readPointAfterRemoval — the removal plus the overlap), and
// pulling it back to an earlier play would send the next read behind the
// removal, onto the old pair's own marks (19e). Keeping it skips nothing: its
// read still starts at or before `now`. null = leave the stored point alone.
export function nextReadPoint(current: Date | null, readTo: Date | null, now: Date): Date | null {
  const capped = readTo !== null && readTo.getTime() > now.getTime() ? now : readTo;
  if (current !== null && current.getTime() > now.getTime() + WATCH_SYNC_HISTORY_OVERLAP_MS) return capped ?? now;
  if (capped === null || (current !== null && capped.getTime() <= current.getTime())) return null;
  return capped;
}

// Which library row OWNS each Jellyfin item id on one server, for marking. A
// title's array column can carry an id another title also holds (a conflated
// copy, a fix-match that has not settled — guardrail 37), and marking it would
// mark the OTHER title played. An id held by one title is that title's; held
// by several, it is the one title whose CANONICAL id it is; anything else is
// ambiguous and owned by nobody — a missed mark beats a wrong one (19e).
export function jellyfinIdOwners<R extends { tmdbId: number; mediaType: string; jellyfinItemId: string | null; jellyfinItemIds?: readonly string[] | null }>(
  rows: readonly R[],
): Map<string, R> {
  const holders = new Map<string, Map<string, R>>();
  for (const r of rows) {
    const title = `${r.mediaType}:${r.tmdbId}`;
    for (const id of [r.jellyfinItemId, ...(r.jellyfinItemIds ?? [])]) {
      if (!id) continue;
      let byTitle = holders.get(id);
      if (!byTitle) holders.set(id, (byTitle = new Map()));
      // The canonical holder's own row wins over a duplicate read of the title.
      if (!byTitle.has(title) || r.jellyfinItemId === id) byTitle.set(title, r);
    }
  }
  const owners = new Map<string, R>();
  for (const [id, byTitle] of holders) {
    const list = [...byTitle.values()];
    if (list.length === 1) { owners.set(id, list[0]); continue; }
    const canonical = list.filter((r) => r.jellyfinItemId === id);
    if (canonical.length === 1) owners.set(id, canonical[0]);
  }
  return owners;
}

// ── admin page ordering ──────────────────────────────────────────────────────

// A–Z ignoring case and accents, numbers in natural order ("user2" < "user10").
const NAME_COLLATOR = new Intl.Collator("en", { sensitivity: "base", numeric: true });

export function compareNames(a: string, b: string): number {
  return NAME_COLLATOR.compare(a, b);
}

// Server accounts by user name, then server, then id — a total order, so the
// page never reshuffles between loads.
export function compareServerUsers(
  a: { username: string; serverInstance: string; id: string },
  b: { username: string; serverInstance: string; id: string },
): number {
  return compareNames(a.username, b.username) || compareNames(a.serverInstance, b.serverInstance) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
