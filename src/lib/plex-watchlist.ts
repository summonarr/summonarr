import type { Prisma } from "@/generated/prisma";
import { prisma } from "@/lib/prisma";
import { safeFetchTrusted } from "@/lib/safe-fetch";
import { PLEX_CLIENT_ID, parseTmdbGuid } from "@/lib/plex";
import { plexClientIdentity } from "@/lib/plex-client-headers";
import { isFeatureEnabled } from "@/lib/features";
import { mapLimit } from "@/lib/concurrency";
import { Permission, AUTO_REQUEST_MASK, effectivePermissions } from "@/lib/permissions";
import { sanitizeForLog } from "@/lib/sanitize";
import { getMediaInstances } from "@/lib/media-instance-registry";
import { getPlexConfig } from "@/lib/plex-config";
import { mediaInstanceLabel } from "@/lib/media-instances";
import { forgetWarnOnChange, warnOnChange } from "@/lib/log-dedup";
import { processSingleton } from "@/lib/process-singleton";
import {
  AdminTokenRejectedError,
  fetchFriendUuidMap,
  fetchFriendWatchlist,
  fetchOwnerAccountId,
  fetchPlexFriends,
  friendAccountId,
  resolvePlexAccountUsers,
} from "@/lib/plex-friends-watchlist";
import {
  WATCHLIST_AUTO_REQUEST_FEATURE_KEY,
  currentAutoRequestUser,
  fileAutoRequestTitles,
  hasAutoRequestBit,
  type AutoRequestCronUser,
  type AutoRequestOutcome,
} from "@/lib/auto-request";

// Plex watchlist → auto-request (the "plex-watchlist" source of auto-request.ts).
//
// TOKEN SOURCE. Reading someone's plex.tv watchlist needs THEIR plex.tv token —
// the admin's server token cannot see it. Summonarr otherwise keeps only an HMAC
// of a Plex sign-in token (PlexTokenCache), so the token is captured at Plex
// sign-in (rememberPlexWatchlistToken, called from /api/auth/sign-in/plex) into
// an `Account` row { provider: "plex", providerAccountId: User.plexUserId }.
// Account.access_token is encrypted at rest by the Prisma extension (guardrail
// 7a — never encryptToken here), and the account purge already deletes Account
// rows. It is captured ONLY while feature.behavior.watchlistAutoRequest is on,
// so an instance that never enables the feature never stores a Plex token; a
// user signs in with Plex once after the feature is enabled to connect. A token
// plex.tv answers 401 for is deleted and the user is skipped until they sign in
// again.
//
// Endpoints (both plex.tv-hosted, fixed — safeFetchTrusted with an explicit
// allowlist, guardrail 5a):
//   GET https://discover.provider.plex.tv/library/sections/watchlist/all
//       ?X-Plex-Container-Start=&X-Plex-Container-Size=&includeGuids=1
//   GET https://metadata.provider.plex.tv/library/metadata/{ratingKey}
//       — only for an item whose list entry carried no tmdb:// guid.
//
// SERVER SOURCE (optional, Setting plexWatchlistServerSource = "true"). For a
// user with NO stored token, the cron can instead read their watchlist through
// the Plex SERVER OWNER's admin token when they are the owner's Plex friend
// (plex-friends-watchlist.ts). A user's own token always wins when present.
// Consent: the profile toggle defaults ON, so the server path reads only users
// who explicitly switched it on (User.plexWatchlistOptInAt) — unless the admin
// sets plexWatchlistServerAutoEnroll = "true". Both paths share the ledger and
// the "plex-watchlist" source, so switching between them never re-files a title.
// A rejected ADMIN token never deletes any user's Account rows (guardrail 34b).
//
// METADATA LOOKUPS. A friend's GraphQL watchlist carries NO guids, so every node
// needs one metadata.provider.plex.tv GET to learn its TMDB id — and the ledger
// (keyed by tmdbId) cannot filter before that. Results are cached in-process by
// ratingKey (see the metadata cache below) so an unchanged watchlist costs zero
// GETs on the next run. A lookup that FAILS is never cached and the title is
// retried next run; a user whose every title was lost to such failures reads
// "error" rather than "ok", and the run degrades.

export const PLEX_WATCHLIST_HOSTS = ["discover.provider.plex.tv", "metadata.provider.plex.tv"] as const;

const WATCHLIST_URL = "https://discover.provider.plex.tv/library/sections/watchlist/all";
const METADATA_URL = "https://metadata.provider.plex.tv/library/metadata/";
const PAGE_SIZE = 50;
// A watchlist bigger than this is read in part; the rest is reached as earlier
// entries are requested or removed. Bounds one user's cost per run.
export const MAX_WATCHLIST_ITEMS = 500;
const FETCH_TIMEOUT_MS = 15_000;
// Detail lookups for items without an inline guid — bounded (guardrail 31).
const METADATA_CONCURRENCY = 4;
// The per-user-per-run filing cap lives with the shared filing body in
// auto-request.ts; re-exported here for the callers and tests that read it.
export { MAX_AUTO_REQUESTS_PER_USER_PER_RUN } from "@/lib/auto-request";

// ── metadata lookup cache ────────────────────────────────────────────────────
//
// A Plex metadata ratingKey names ONE global metadata item, so its tmdb guid is
// the same whoever asks: the cache is keyed by ratingKey alone and shared across
// users, tokens and both paths. Before it, three friends with 300-title lists
// cost ~900 admin-token GETs per 30-minute run, indefinitely, even once every
// title was terminal in the ledger. Process-wide (process-singleton — a
// per-chunk Map would re-fetch once per server chunk) and bounded: at most
// METADATA_CACHE_MAX entries, the least-recently-used evicted first. A POSITIVE
// result (tmdb id found) lives METADATA_CACHE_POSITIVE_TTL_MS; a NEGATIVE one
// (Plex knows the title only by TVDB/IMDb) lives METADATA_CACHE_NEGATIVE_TTL_MS
// so a title that gains a tmdb guid is re-checked daily, not never. A FAILED
// lookup is never cached — the title is retried next run (nothing was recorded
// for it), and a restart always starts cold.
export const METADATA_CACHE_MAX = 10_000;
export const METADATA_CACHE_POSITIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const METADATA_CACHE_NEGATIVE_TTL_MS = 24 * 60 * 60 * 1000;

export interface PlexMetadataCacheEntry {
  tmdbId: number | null;
  expiresAt: number;
}

const metadataCache = processSingleton(
  "plex-watchlist:metadataCache",
  () => new Map<string, PlexMetadataCacheEntry>(),
);

// A fresh entry, moved to the most-recently-used end; an expired one is dropped.
function cachedMetadata(ratingKey: string, now: number): PlexMetadataCacheEntry | undefined {
  const hit = metadataCache.get(ratingKey);
  if (!hit) return undefined;
  metadataCache.delete(ratingKey);
  if (hit.expiresAt <= now) return undefined;
  metadataCache.set(ratingKey, hit);
  return hit;
}

function rememberMetadata(ratingKey: string, tmdbId: number | null, now: number): void {
  metadataCache.delete(ratingKey);
  if (metadataCache.size >= METADATA_CACHE_MAX) {
    // Map iterates in insertion order, and a hit re-inserts, so the first key is
    // the least recently used.
    const oldest = metadataCache.keys().next().value;
    if (oldest !== undefined) metadataCache.delete(oldest);
  }
  const ttl = tmdbId === null ? METADATA_CACHE_NEGATIVE_TTL_MS : METADATA_CACHE_POSITIVE_TTL_MS;
  metadataCache.set(ratingKey, { tmdbId, expiresAt: now + ttl });
}

/** Test seams: the cache is process-wide, so a suite must clear it between cases. */
export function __resetPlexMetadataCacheForTests(): void {
  metadataCache.clear();
}
export function __plexMetadataCacheForTests(): Map<string, PlexMetadataCacheEntry> {
  return metadataCache;
}

export class PlexTokenRevokedError extends Error {
  // The stored token plex.tv refused, set by the cron's per-user read so only
  // THAT token is removed — never one a sign-in stored meanwhile.
  rejectedToken: string | undefined = undefined;
  constructor() {
    super("plex.tv rejected the stored token (401)");
    this.name = "PlexTokenRevokedError";
  }
}

export interface PlexWatchlistItem {
  ratingKey: string;
  title: string;
  mediaType: "MOVIE" | "TV";
  tmdbId: number | null;
}

function plexHeaders(token: string): Record<string, string> {
  return {
    Accept: "application/json",
    "X-Plex-Token": token,
    ...plexClientIdentity(PLEX_CLIENT_ID),
  };
}

// The TMDB id out of a Plex Guid list: [{ id: "imdb://tt0133093" },
// { id: "tmdb://603" }, { id: "tvdb://169" }]. Only a positive integer after
// "tmdb://" counts (parseTmdbGuid, the one tmdb guid rule); anything else (no
// tmdb entry, junk, 0) is null. Pure.
export function tmdbIdFromPlexGuids(guids: unknown): number | null {
  if (!Array.isArray(guids)) return null;
  for (const g of guids) {
    const id = g && typeof g === "object" ? (g as { id?: unknown }).id : undefined;
    const n = parseTmdbGuid(typeof id === "string" ? id.trim() : id);
    if (n !== null) return n;
  }
  return null;
}

// Plex's "movie"/"show" → our MediaType; anything else (season, episode, a
// collection) is not requestable from a watchlist and is skipped.
export function mediaTypeFromPlexType(type: unknown): "MOVIE" | "TV" | null {
  if (type === "movie") return "MOVIE";
  if (type === "show") return "TV";
  return null;
}

// Plex discover ratingKeys are hex ids; anything else is refused before it is
// interpolated into a URL path.
const RATING_KEY_RE = /^[A-Za-z0-9]{1,64}$/;

// Map one Metadata entry from the watchlist list. Pure.
export function parseWatchlistEntry(entry: unknown): PlexWatchlistItem | null {
  if (!entry || typeof entry !== "object") return null;
  const e = entry as { ratingKey?: unknown; title?: unknown; type?: unknown; Guid?: unknown };
  const mediaType = mediaTypeFromPlexType(e.type);
  if (!mediaType) return null;
  if (typeof e.ratingKey !== "string" || !RATING_KEY_RE.test(e.ratingKey)) return null;
  return {
    ratingKey: e.ratingKey,
    title: typeof e.title === "string" ? e.title : "",
    mediaType,
    tmdbId: tmdbIdFromPlexGuids(e.Guid),
  };
}

// `signal` ends the request in flight, not just the loop around it: a cron
// that lost its lock otherwise waited out FETCH_TIMEOUT_MS per open request.
async function plexJson(url: string, token: string, signal?: AbortSignal): Promise<unknown> {
  const res = await safeFetchTrusted(url, {
    allowedHosts: PLEX_WATCHLIST_HOSTS,
    headers: plexHeaders(token),
    timeoutMs: FETCH_TIMEOUT_MS,
    signal,
  });
  if (res.status === 401) throw new PlexTokenRevokedError();
  if (!res.ok) throw new Error(`plex.tv answered ${res.status}`);
  return res.json();
}

// Read a user's whole plex.tv watchlist (up to MAX_WATCHLIST_ITEMS) and resolve
// each entry to a TMDB id. An entry whose list row carried no tmdb:// guid gets
// one metadata lookup; one that still has none (e.g. a title Plex knows only by
// TVDB/IMDb) comes back with tmdbId null and is skipped by the caller.
export async function fetchPlexWatchlist(token: string, opts: { signal?: AbortSignal } = {}): Promise<PlexWatchlistItem[]> {
  return (await fetchPlexWatchlistWithStats(token, opts)).items;
}

// The same read, plus how the metadata lookups went (the server path reads the
// owner's list this way and needs to know whether a failure defeated the read).
export async function fetchPlexWatchlistWithStats(
  token: string,
  opts: { signal?: AbortSignal } = {},
): Promise<{ items: PlexWatchlistItem[]; lookups: MetadataLookupStats }> {
  const items: PlexWatchlistItem[] = [];
  for (let start = 0; start < MAX_WATCHLIST_ITEMS; start += PAGE_SIZE) {
    if (opts.signal?.aborted) break;
    const url = `${WATCHLIST_URL}?X-Plex-Container-Start=${start}&X-Plex-Container-Size=${PAGE_SIZE}&includeGuids=1`;
    const data = (await plexJson(url, token, opts.signal)) as { MediaContainer?: { Metadata?: unknown; totalSize?: unknown } };
    const page = Array.isArray(data?.MediaContainer?.Metadata) ? (data.MediaContainer.Metadata as unknown[]) : [];
    for (const entry of page) {
      const item = parseWatchlistEntry(entry);
      if (item) items.push(item);
    }
    const total = typeof data?.MediaContainer?.totalSize === "number" ? data.MediaContainer.totalSize : null;
    if (page.length < PAGE_SIZE || (total !== null && start + PAGE_SIZE >= total)) break;
  }

  const lookups = await resolveMissingTmdbIds(items, token, opts.signal);
  return { items, lookups };
}

export interface MetadataLookupStats {
  // Entries that needed a metadata GET this call — the cache answered the rest.
  attempted: number;
  // Of those, lookups that failed for a reason other than a revoked token. The
  // title stays unresolved, nothing is cached for it, and it is retried next run.
  failed: number;
}

// One metadata lookup per entry whose list row carried no tmdb:// guid and whose
// ratingKey the cache cannot answer, bounded (guardrail 31). A revoked token
// fails the whole read; a single bad lookup only skips that title (it is retried
// next run — nothing was recorded or cached for it) and is counted for the
// caller, which decides whether the failures defeated the read.
export async function resolveMissingTmdbIds(
  items: PlexWatchlistItem[],
  token: string,
  signal?: AbortSignal,
): Promise<MetadataLookupStats> {
  const stats: MetadataLookupStats = { attempted: 0, failed: 0 };
  const now = Date.now();
  const unresolved: PlexWatchlistItem[] = [];
  for (const item of items) {
    if (item.tmdbId !== null) continue;
    const hit = cachedMetadata(item.ratingKey, now);
    if (hit) item.tmdbId = hit.tmdbId;
    else unresolved.push(item);
  }
  if (unresolved.length === 0 || signal?.aborted) return stats;
  // Set by the first revoked answer so the other workers stop sending the
  // dead token to plex.tv.
  let revoked = false;
  await mapLimit(unresolved, METADATA_CONCURRENCY, async (item) => {
    if (signal?.aborted || revoked) return;
    stats.attempted++;
    try {
      const data = (await plexJson(`${METADATA_URL}${encodeURIComponent(item.ratingKey)}`, token, signal)) as {
        MediaContainer?: { Metadata?: Array<{ Guid?: unknown }> };
      };
      item.tmdbId = tmdbIdFromPlexGuids(data?.MediaContainer?.Metadata?.[0]?.Guid);
      rememberMetadata(item.ratingKey, item.tmdbId, Date.now());
    } catch (err) {
      if (err instanceof PlexTokenRevokedError) {
        revoked = true;
        throw err;
      }
      // An abort is the run ending, not a failed lookup.
      if (!signal?.aborted) stats.failed++;
    }
  });
  return stats;
}

// A read is DEFEATED when lookups failed and nothing on the list resolved: an
// "ok" there would tell the user their list is read while nothing is. A list of
// titles Plex knows only by TVDB/IMDb (no failures) is a genuine, if empty,
// answer; a partial failure still files what resolved and retries the rest next
// run. Pure.
export function metadataLookupsDefeatedRead(items: readonly PlexWatchlistItem[], lookups: MetadataLookupStats): boolean {
  return lookups.failed > 0 && items.every((i) => i.tmdbId === null);
}

// ── token capture (called at Plex sign-in) ──────────────────────────────────

export async function rememberPlexWatchlistToken(userId: string, plexToken: string): Promise<void> {
  if (typeof plexToken !== "string" || plexToken.length === 0 || plexToken.length > 512) return;
  if (!(await isFeatureEnabled(WATCHLIST_AUTO_REQUEST_FEATURE_KEY))) return;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { plexUserId: true, role: true, permissions: true, plexWatchlistAutoRequest: true },
  });
  if (!user?.plexUserId) return;
  // A plex.tv token is a credential for the user's whole Plex account. Keep one
  // only for a user the cron would actually use it for: permitted AND opted in.
  // Opting out deletes it (PATCH /api/profile/auto-request).
  if (!user.plexWatchlistAutoRequest) return;
  const perms = effectivePermissions(user.role, user.permissions);
  if ((perms & (AUTO_REQUEST_MASK | Permission.ADMIN)) === 0n) return;
  const plexUserId = user.plexUserId;
  // The opt-in is re-read under the user row's lock, in the transaction that
  // stores the token. The opt-out writes that row before it deletes the token,
  // in one transaction too, so the two are decided one after the other: an
  // opt-out that committed first is seen here and nothing is stored, and one
  // that comes after waits for this write and then deletes it. Read only above,
  // an opt-out landing between the read and the write left a credential stored
  // for a user who had just opted out.
  await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ optedIn: boolean }>>`
      SELECT "plexWatchlistAutoRequest" AS "optedIn" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
    if (locked[0]?.optedIn !== true) return;
    // Raw token — the Prisma extension encrypts access_token on upsert (guardrail 7a).
    // The transaction's last statement (guardrail 23).
    await tx.account.upsert({
      where: { provider_providerAccountId: { provider: "plex", providerAccountId: plexUserId } },
      create: { userId, type: "plex", provider: "plex", providerAccountId: plexUserId, access_token: plexToken },
      update: { userId, access_token: plexToken },
    });
  });
}

/**
 * Remove the user's stored Plex token that plex.tv refused — only if it is
 * still the stored one. A Plex sign-in during the run stores a fresh token in
 * the same row (upsert by plex account id), and deleting by user alone threw
 * that one away too. The rows are locked before the decrypted values are
 * compared, so a capture can't land between the compare and the delete.
 * Answers how many rows went.
 */
async function forgetRejectedPlexToken(userId: string, rejected: string | undefined): Promise<number> {
  if (!rejected) return 0;
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "Account" WHERE "userId" = ${userId} AND "provider" = 'plex' FOR UPDATE`;
    const rows = await tx.account.findMany({ where: { userId, provider: "plex" }, select: { id: true, access_token: true } });
    const stale = rows.filter((r) => r.access_token === rejected).map((r) => r.id);
    if (stale.length === 0) return 0;
    return (await tx.account.deleteMany({ where: { id: { in: stale }, userId, provider: "plex" } })).count;
  });
}

async function storedPlexToken(userId: string): Promise<string | null> {
  const row = await prisma.account.findFirst({
    where: { userId, provider: "plex" },
    select: { access_token: true },
  });
  return row?.access_token || null;
}

// ── settings ────────────────────────────────────────────────────────────────

// "true" ⇒ the cron also reads friends' watchlists through the Plex admin token
// (plex-friends-watchlist.ts) for users without their own token.
export const PLEX_WATCHLIST_SERVER_SOURCE_KEY = "plexWatchlistServerSource";
// "true" ⇒ the server path reads every permitted friend whose profile toggle is
// on, without waiting for them to switch it on themselves (consent by admin).
export const PLEX_WATCHLIST_SERVER_AUTO_ENROLL_KEY = "plexWatchlistServerAutoEnroll";
// JSON written once per run by the server path (best-effort): per-user status
// for the profile copy and the admin card. Not admin-writable.
export const PLEX_WATCHLIST_SERVER_STATUS_KEY = "plexWatchlistServerStatus";

export type ServerWatchlistUserStatus = "ok" | "private" | "error";

export interface PlexWatchlistServerStatus {
  updatedAt: string;
  users: Record<string, ServerWatchlistUserStatus>;
  unmatchedFriends: number;
}

// Parse the stored status JSON; null for absent or malformed. Pure.
export function parsePlexWatchlistServerStatus(raw: string | null | undefined): PlexWatchlistServerStatus | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<PlexWatchlistServerStatus>;
    if (!v || typeof v !== "object" || typeof v.updatedAt !== "string") return null;
    const users: Record<string, ServerWatchlistUserStatus> = {};
    if (v.users && typeof v.users === "object") {
      for (const [id, st] of Object.entries(v.users)) {
        if (st === "ok" || st === "private" || st === "error") users[id] = st;
      }
    }
    const unmatched = typeof v.unmatchedFriends === "number" && Number.isFinite(v.unmatchedFriends) ? v.unmatchedFriends : 0;
    return { updatedAt: v.updatedAt, users, unmatchedFriends: unmatched };
  } catch {
    return null;
  }
}

async function settingIsTrue(key: string): Promise<boolean> {
  const row = await prisma.setting.findUnique({ where: { key } });
  return row?.value === "true";
}

// How the caller's Plex watchlist reaches the cron, for the profile card and
// GET /api/profile/auto-request. `hasToken` is the caller's own stored token.
export interface PlexWatchlistConnection {
  serverSource: boolean;
  // Their consent counts for the server path: the toggle is on AND they switched
  // it on themselves (plexWatchlistOptInAt) or the admin auto-enrolls. Always
  // false while the toggle is off — the cron's eligibility query requires it.
  serverOptedIn: boolean;
  // The last server-path run's verdict for them; null when it did not read them.
  serverStatus: ServerWatchlistUserStatus | null;
  connectedVia: "token" | "server" | null;
}

export async function getPlexWatchlistConnection(
  user: { id: string; plexWatchlistOptInAt: Date | null; plexWatchlistAutoRequest: boolean },
  hasToken: boolean,
): Promise<PlexWatchlistConnection> {
  const [serverSource, autoEnroll, statusRow] = await Promise.all([
    settingIsTrue(PLEX_WATCHLIST_SERVER_SOURCE_KEY),
    settingIsTrue(PLEX_WATCHLIST_SERVER_AUTO_ENROLL_KEY),
    prisma.setting.findUnique({ where: { key: PLEX_WATCHLIST_SERVER_STATUS_KEY } }),
  ]);
  // The toggle gates the answer from both sides: with auto-enroll on, a user who
  // just switched it OFF is no longer read by the cron (its eligibility query
  // requires the toggle), so they must not read as opted in or connected until a
  // later run happens to rewrite the status JSON without them.
  const serverOptedIn = user.plexWatchlistAutoRequest && (user.plexWatchlistOptInAt !== null || autoEnroll);
  const serverStatus = serverSource ? parsePlexWatchlistServerStatus(statusRow?.value)?.users[user.id] ?? null : null;
  const connectedVia = hasToken ? "token" : serverSource && serverOptedIn && serverStatus === "ok" ? "server" : null;
  return { serverSource, serverOptedIn, serverStatus, connectedVia };
}

// ── the cron body ───────────────────────────────────────────────────────────

export interface PlexWatchlistServerResult {
  // Plex instances whose owner token was used (distinct tokens).
  instances: number;
  // Distinct friends across those instances (the owner excluded).
  friends: number;
  // Accounts (friends and the owner) resolved to an active Summonarr user.
  matched: number;
  // Friends with no bridgeable id or no Summonarr account — skipped.
  unmatchedFriends: number;
  // Users whose watchlist was read through the server path this run.
  users: number;
  // Of those, users whose watchlist is private to the owner.
  private: number;
  // Instances whose admin token plex.tv rejected (401/403) — skipped this run.
  adminTokensRejected: number;
  // Instances whose friend list could not be read for any other reason.
  instanceErrors: number;
  // Metadata lookups (a friend's GraphQL nodes carry no guid) that failed this
  // run for a reason other than a rejected token; each title is retried next
  // run. A user NONE of whose titles resolved because of these is counted in
  // `errors` and reads "error", not "ok" (metadataLookupsDefeatedRead).
  lookupFailures: number;
}

export interface PlexWatchlistSyncResult {
  skipped?: "disabled";
  users: number;
  requested: number;
  refused: number;
  // Titles on a watchlist the ledger says not to retry yet (or ever).
  alreadyHandled: number;
  // Users whose stored token plex.tv rejected — the token is deleted.
  tokensRevoked: number;
  // Users whose watchlist could not be read or processed this run (either path).
  errors: number;
  // Titles due this run past the per-user per-run cap; filed on a later run.
  deferred?: number;
  outcomes: Partial<Record<AutoRequestOutcome, number>>;
  // Present only while plexWatchlistServerSource is on.
  server?: PlexWatchlistServerResult;
}

// How many problems make the run degraded (X-Cron-Degraded): user failures on
// either path, plus server instances that could not be read at all.
export function plexWatchlistRunProblems(result: PlexWatchlistSyncResult): number {
  return result.errors + (result.server ? result.server.adminTokensRejected + result.server.instanceErrors : 0);
}

type CronUser = AutoRequestCronUser;

export async function syncPlexWatchlists(opts: { signal?: AbortSignal } = {}): Promise<PlexWatchlistSyncResult> {
  const result: PlexWatchlistSyncResult = {
    users: 0, requested: 0, refused: 0, alreadyHandled: 0, tokensRevoked: 0, errors: 0, outcomes: {},
  };
  if (!(await isFeatureEnabled(WATCHLIST_AUTO_REQUEST_FEATURE_KEY))) {
    return { ...result, skipped: "disabled" };
  }

  // Active, opted-in users with a stored Plex token. The permission is checked
  // below on the EFFECTIVE mask (role presets, the ADMIN superbit), which the
  // stored column alone cannot express in SQL.
  const candidates = await prisma.user.findMany({
    where: {
      deactivatedAt: null,
      purgedAt: null,
      plexWatchlistAutoRequest: true,
      accounts: { some: { provider: "plex" } },
    },
    select: { id: true, role: true, permissions: true, name: true, email: true },
  });
  const users = candidates.filter(hasAutoRequestBit);

  // Users one at a time: each runs its own sequential request filing, and the
  // Prisma pool is five connections (guardrail 31). Per-user isolation — one
  // user's failure is counted and the run moves on.
  for (const user of users) {
    if (opts.signal?.aborted) break; // guardrail 41 — return, never throw
    result.users++;
    try {
      await syncOneUser(user, result, opts.signal);
    } catch (err) {
      // The ONLY branch that deletes Account rows: the USER's own token was
      // rejected. The server path below has its own catch and never gets here.
      if (err instanceof PlexTokenRevokedError) {
        result.tokensRevoked++;
        console.warn(`[plex-watchlist] plex.tv rejected the stored token for user ${user.id} — removed; they must sign in with Plex again`);
        await forgetRejectedPlexToken(user.id, err.rejectedToken)
          .catch((e: unknown) =>
            console.error(`[plex-watchlist] token removal failed for user ${user.id}: ${sanitizeForLog(e instanceof Error ? e.message : String(e))}`),
          );
        continue;
      }
      result.errors++;
      console.error(`[plex-watchlist] sync failed for user ${user.id}: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`);
    }
  }

  if (!opts.signal?.aborted && (await settingIsTrue(PLEX_WATCHLIST_SERVER_SOURCE_KEY))) {
    // Every user holding a token stays on the token path — own token wins, even
    // one plex.tv just rejected (they become server-eligible from the next run).
    const tokenUserIds = new Set(candidates.map((u) => u.id));
    result.server = await syncServerPath(tokenUserIds, result, opts.signal);
  }
  return result;
}

const adminTokenWarnKey = (slug: string) => `plex-watchlist:admin-token:${slug}`;

// A friend (or the owner, graphId null) reached through one instance's owner token.
type ServerTarget = { graphId: string | null; token: string; slug: string };

// Every configured instance's owner and friends, unioned and deduped by numeric
// account id (guardrail 35 — findUnique-only config reads, skip-if-unconfigured).
// A friend with no bridgeable id is counted once however many instances list
// them (`unbridged`, keyed by their GraphQL id).
async function collectServerTargets(
  server: PlexWatchlistServerResult,
  rejectToken: (token: string, slug: string) => void,
  signal: AbortSignal | undefined,
): Promise<{ targets: Map<string, ServerTarget>; friendIds: Set<string>; unbridged: Set<string> }> {
  const targets = new Map<string, ServerTarget>();
  const friendIds = new Set<string>();
  const unbridged = new Set<string>();
  const seenTokens = new Set<string>();
  for (const inst of await getMediaInstances("plex")) {
    if (signal?.aborted) break;
    const cfg = await getPlexConfig(inst.slug);
    const token = cfg.token?.trim();
    if (!token || !cfg.url?.trim()) continue;
    if (seenTokens.has(token)) continue;
    seenTokens.add(token);
    server.instances++;
    try {
      const friends = await fetchPlexFriends(token, signal);
      const uuidToId = await fetchFriendUuidMap(token, signal);
      const ownerId = await fetchOwnerAccountId(token, signal);
      forgetWarnOnChange(adminTokenWarnKey(inst.slug));
      // The owner: the admin token IS their account token — read directly, also
      // when another server's owner listed them as a friend first (a friend's
      // read is subject to their privacy setting).
      if (ownerId && targets.get(ownerId)?.graphId !== null) targets.set(ownerId, { graphId: null, token, slug: inst.slug });
      for (const f of friends) {
        const accountId = friendAccountId(f.graphId, uuidToId);
        if (!accountId) {
          unbridged.add(f.graphId.trim().toLowerCase());
          continue;
        }
        friendIds.add(accountId);
        if (!targets.has(accountId)) targets.set(accountId, { graphId: f.graphId, token, slug: inst.slug });
      }
    } catch (err) {
      // An abort mid-request ends the listing; it is not an instance failure.
      if (signal?.aborted) break;
      if (err instanceof AdminTokenRejectedError) {
        rejectToken(token, inst.slug);
        continue;
      }
      server.instanceErrors++;
      console.error(`[plex-watchlist] could not list Plex friends for ${mediaInstanceLabel("plex", inst.slug)}: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`);
    }
  }
  return { targets, friendIds, unbridged };
}

// One server-path target's watchlist: the owner's discover list read with the
// admin token, or a friend's through GraphQL. "private" when the friend keeps
// it from the owner.
async function readServerTargetWatchlist(
  target: ServerTarget,
  signal: AbortSignal | undefined,
): Promise<{ status: "private" } | { status: "read"; items: PlexWatchlistItem[]; lookups: MetadataLookupStats }> {
  if (target.graphId === null) {
    return { status: "read", ...(await fetchPlexWatchlistWithStats(target.token, { signal })) };
  }
  const list = await fetchFriendWatchlist(target.token, target.graphId, { maxItems: MAX_WATCHLIST_ITEMS, signal });
  if (list.status === "private") return { status: "private" };
  const items: PlexWatchlistItem[] = [];
  for (const node of list.nodes) {
    const item = parseWatchlistEntry({ ratingKey: node.id, title: node.title, type: node.type });
    if (item) items.push(item);
  }
  // No guid on a GraphQL node: every one is a cache hit or a lookup.
  const lookups = await resolveMissingTmdbIds(items, target.token, signal);
  return { status: "read", items, lookups };
}

type ServerUserRun = {
  server: PlexWatchlistServerResult;
  result: PlexWatchlistSyncResult;
  statuses: Record<string, ServerWatchlistUserStatus>;
  rejectToken: (token: string, slug: string) => void;
  signal: AbortSignal | undefined;
};

// Read and file one consenting user through their server-path target. Returns
// false when the run was aborted mid-user (the caller stops there).
async function syncServerUser(user: CronUser, target: ServerTarget, run: ServerUserRun): Promise<boolean> {
  const { server, result, statuses, signal } = run;
  server.users++;
  try {
    const read = await readServerTargetWatchlist(target, signal);
    if (read.status === "private") {
      statuses[user.id] = "private";
      server.private++;
      return true;
    }
    server.lookupFailures += read.lookups.failed;
    if (metadataLookupsDefeatedRead(read.items, read.lookups)) {
      // Nothing resolved and lookups failed: "ok" would be a lie. A run
      // error (the run degrades); the titles are retried next run.
      statuses[user.id] = "error";
      result.errors++;
      console.error(`[plex-watchlist] server-path sync for user ${user.id}: ${read.lookups.failed} of ${read.lookups.attempted} metadata lookup(s) failed and nothing on the watchlist could be resolved`);
      return true;
    }
    // Filed only under what holds NOW (consent, the toggle, the permission,
    // the account itself) — the eligibility read was at the run's start.
    const current = await currentAutoRequestUser(user.id, await serverConsentWhere());
    if (!current) return true;
    await fileAutoRequestTitles(current, read.items, WATCHLIST_SOURCE, result, signal);
    statuses[user.id] = "ok";
    return true;
  } catch (err) {
    if (signal?.aborted) return false; // an abort mid-request is not this user's failure
    statuses[user.id] = "error";
    // The ADMIN token was rejected mid-run (GraphQL or a metadata lookup):
    // stop using this instance. NEVER the user-token 401 branch — no Account
    // row is touched.
    if (err instanceof AdminTokenRejectedError || err instanceof PlexTokenRevokedError) {
      run.rejectToken(target.token, target.slug);
      return true;
    }
    result.errors++;
    console.error(`[plex-watchlist] server-path sync failed for user ${user.id}: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`);
    return true;
  }
}

// Who the server path may file for: the profile toggle on and, unless the
// admin auto-enrolls, explicit consent. Read fresh by each caller.
async function serverConsentWhere(): Promise<Prisma.UserWhereInput> {
  const autoEnroll = await settingIsTrue(PLEX_WATCHLIST_SERVER_AUTO_ENROLL_KEY);
  return {
    plexWatchlistAutoRequest: true,
    // Consent: the toggle defaults ON, so it alone is not consent to read a
    // watchlist for someone who may never have opened Summonarr.
    ...(autoEnroll ? {} : { plexWatchlistOptInAt: { not: null } }),
  };
}

// The consenting, permitted users among those the targets resolved to.
async function consentingServerUsers(userIds: string[]): Promise<CronUser[]> {
  const rows = await prisma.user.findMany({
    where: {
      ...(await serverConsentWhere()),
      id: { in: userIds },
      deactivatedAt: null,
      purgedAt: null,
    },
    select: { id: true, role: true, permissions: true, name: true, email: true },
  });
  return rows.filter(hasAutoRequestBit);
}

// Best-effort: an observability write must never fail the run, but a failed
// one leaves the profile and admin card on stale verdicts, so it is said.
async function persistServerStatus(status: PlexWatchlistServerStatus): Promise<void> {
  try {
    const value = JSON.stringify(status);
    await prisma.setting.upsert({
      where: { key: PLEX_WATCHLIST_SERVER_STATUS_KEY },
      create: { key: PLEX_WATCHLIST_SERVER_STATUS_KEY, value },
      update: { value },
    });
  } catch (err) {
    console.warn(`[plex-watchlist] could not save the server-path status: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`);
  }
}

async function syncServerPath(
  tokenUserIds: ReadonlySet<string>,
  result: PlexWatchlistSyncResult,
  signal: AbortSignal | undefined,
): Promise<PlexWatchlistServerResult> {
  const server: PlexWatchlistServerResult = {
    instances: 0, friends: 0, matched: 0, unmatchedFriends: 0, users: 0, private: 0, adminTokensRejected: 0, instanceErrors: 0, lookupFailures: 0,
  };
  const statuses: Record<string, ServerWatchlistUserStatus> = {};
  const rejectedTokens = new Set<string>();
  const rejectToken = (token: string, slug: string) => {
    if (rejectedTokens.has(token)) return;
    rejectedTokens.add(token);
    server.adminTokensRejected++;
    // Restates an unchanged condition every run until fixed (guardrail 7b).
    warnOnChange(
      adminTokenWarnKey(slug),
      "rejected",
      `[plex-watchlist] plex.tv rejected the Plex admin token of ${mediaInstanceLabel("plex", slug)} — friends' watchlists are not read through it until the token is fixed in Settings → Media`,
    );
  };

  const { targets, friendIds, unbridged } = await collectServerTargets(server, rejectToken, signal);
  server.friends = friendIds.size + unbridged.size;

  const resolved = targets.size > 0 && !signal?.aborted ? await resolvePlexAccountUsers([...targets.keys()]) : new Map<string, string>();
  server.matched = resolved.size;
  server.unmatchedFriends = unbridged.size + [...friendIds].filter((id) => !resolved.has(id)).length;

  // userId → the first target that resolved to them.
  const targetByUser = new Map<string, ServerTarget>();
  for (const [accountId, userId] of resolved) {
    const target = targets.get(accountId);
    if (!target || tokenUserIds.has(userId) || targetByUser.has(userId)) continue;
    targetByUser.set(userId, target);
  }

  if (targetByUser.size > 0 && !signal?.aborted) {
    const run: ServerUserRun = { server, result, statuses, rejectToken, signal };
    for (const user of await consentingServerUsers([...targetByUser.keys()])) {
      if (signal?.aborted) break; // guardrail 41
      const target = targetByUser.get(user.id);
      if (!target) continue;
      if (rejectedTokens.has(target.token)) {
        statuses[user.id] = "error";
        continue;
      }
      if (!(await syncServerUser(user, target, run))) break;
    }
  }

  // An aborted run read only some users: its map would erase everyone else's
  // last verdict (and could land after a newer run's). Keep the stored one.
  if (signal?.aborted) return server;
  await persistServerStatus({ updatedAt: new Date().toISOString(), users: statuses, unmatchedFriends: server.unmatchedFriends });
  return server;
}

// The token path. A read whose every metadata lookup failed with nothing
// resolved is a run error, as on the server path, never a quiet "ok".
async function syncOneUser(user: CronUser, result: PlexWatchlistSyncResult, signal: AbortSignal | undefined): Promise<void> {
  const token = await storedPlexToken(user.id);
  if (!token) return;
  let read: Awaited<ReturnType<typeof fetchPlexWatchlistWithStats>>;
  try {
    read = await fetchPlexWatchlistWithStats(token, { signal });
  } catch (err) {
    if (err instanceof PlexTokenRevokedError) err.rejectedToken = token;
    throw err;
  }
  const { items, lookups } = read;
  if (signal?.aborted) return;
  if (metadataLookupsDefeatedRead(items, lookups)) {
    throw new Error(`${lookups.failed} of ${lookups.attempted} metadata lookup(s) failed and nothing on the watchlist could be resolved`);
  }
  // Filed only under what holds NOW (the toggle, the permission, the account
  // itself) — the candidate read was at the run's start.
  const current = await currentAutoRequestUser(user.id, { plexWatchlistAutoRequest: true });
  if (!current) return;
  await fileAutoRequestTitles(current, items, WATCHLIST_SOURCE, result, signal);
}

// Both paths file under one source string, so switching a user between them
// never re-files a title (the ledger is keyed on it).
const WATCHLIST_SOURCE = "plex-watchlist";
