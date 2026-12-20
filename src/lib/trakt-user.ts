import "server-only";
import { prisma, type PrismaTxClient } from "@/lib/prisma";
import { Prisma } from "@/generated/prisma";
import { safeFetchTrusted } from "@/lib/safe-fetch";
import { processSingleton } from "@/lib/process-singleton";
import { isFeatureEnabled } from "@/lib/features";
import { sanitizeForLog } from "@/lib/sanitize";
import { forgetWarnOnChange, warnOnChange } from "@/lib/log-dedup";
import { batchCreateMany, BATCH_TX_TIMEOUT } from "@/lib/batch-write";
import { isPrismaErrorCode } from "@/lib/prisma-errors";
import { canAutoRequest } from "@/lib/permissions";
import {
  WATCHLIST_AUTO_REQUEST_FEATURE_KEY,
  fileAutoRequestTitles,
  hasAutoRequestBit,
  type AutoRequestOutcome,
  type AutoRequestTally,
} from "@/lib/auto-request";

// A user's OWN Trakt account (guardrail 34c). Two uses, each the user's choice:
//
//   - WATCHLIST AUTO-REQUEST: the cron reads their Trakt watchlist and files new
//     titles through fileAutoRequestTitles — the same ledger, per-run cap and
//     request chokepoint as the Plex watchlist (guardrail 34b). For a Jellyfin
//     user this IS the watchlist: Jellyfin favorites only hold titles the
//     library already has, which the request chokepoint answers "already
//     available", so a Jellyfin-side watchlist can never file anything.
//   - FOR YOU SEEDS: the cron imports their Trakt watch history into
//     TraktWatchedItem and their own 1–10 ratings into TraktRating, which the
//     seed selection reads as watch history and taste (guardrail 40c). The
//     recommendation engine makes no upstream call (guardrail 40), so both
//     must be local before the warm run selects seeds.
//
// CONNECTING. OAuth device-code flow: the user is shown a short code to enter at
// trakt.tv/activate. No redirect URI to register — a self-hosted instance has no
// fixed public URL to give Trakt — and the user's Trakt password never touches
// Summonarr. The admin supplies the Trakt app's client id (the existing
// traktClientId setting) and its client secret (traktClientSecret); both are
// encrypted at rest (settings-sensitive-keys.ts).
//
// TOKENS. Stored in an Account row { provider: "trakt", providerAccountId: the
// Trakt user uuid }, whose token columns the Prisma extension encrypts on write
// (guardrail 7a — never encryptToken here). Trakt access tokens live 24 hours
// (since March 2025), so the cron refreshes one that expires within
// REFRESH_MARGIN_MS before using it; Trakt rotates the refresh token on every
// refresh, so both are written together. A refresh Trakt answers `invalid_grant`
// means the user revoked access or the grant lapsed: the token and the imported
// history are deleted and the connection reads "reauth" until they reconnect —
// the ONLY path that deletes them besides an explicit disconnect or a purge. A
// refusal of the APP's credentials (`invalid_client` — a mistyped or rotated
// client secret) is the admin's configuration, not the user's choice: it stops
// the run and deletes nothing, or one bad secret would end every connection.
//
// Every call goes to api.trakt.tv through safeFetchTrusted (guardrail 5a).

export const TRAKT_HOSTS = ["api.trakt.tv"] as const;
const TRAKT_BASE = "https://api.trakt.tv";
const TRAKT_TIMEOUT_MS = 15_000;
// The redirect_uri Trakt expects for device-code (out-of-band) grants.
const OOB_REDIRECT_URI = "urn:ietf:wg:oauth:2.0:oob";
// Where the user enters the code. Trakt returns this too; a value not on
// trakt.tv is replaced by this rather than shown to the user.
export const TRAKT_ACTIVATE_URL = "https://trakt.tv/activate";

export const TRAKT_CLIENT_ID_KEY = "traktClientId";
export const TRAKT_CLIENT_SECRET_KEY = "traktClientSecret";
export const FOR_YOU_FEATURE_KEY = "feature.page.forYou";

// Refresh an access token this close to its expiry before using it.
export const REFRESH_MARGIN_MS = 60 * 60 * 1000;
// Watchlist entries read per media type per run, newest-added first. A longer
// list is reached as earlier entries are requested or removed.
export const MAX_TRAKT_WATCHLIST_ITEMS = 500;
const WATCHLIST_PAGE_SIZE = 100;
// Watched titles kept per user, most recently watched first. Seed selection
// reads at most MAX_WATCH_HISTORY_SEEDS of them; the rest feed the "already
// watched" exclusion so an old watch never comes back as a recommendation.
export const MAX_TRAKT_HISTORY_ITEMS = 5_000;
// Minimum spacing between two history imports for one user. The history only
// feeds the For You warm run (every 12 hours by default), so importing it on
// every watch would rewrite thousands of rows per user per run for nothing.
export const TRAKT_HISTORY_MIN_INTERVAL_MS = 6 * 60 * 60 * 1000;

// ── errors ──────────────────────────────────────────────────────────────────

// Trakt refused the user's grant (refresh 400/401): they revoked Summonarr on
// trakt.tv or the refresh token lapsed. Ends the connection until they reconnect.
export class TraktTokenRevokedError extends Error {
  constructor() {
    super("Trakt rejected the stored grant");
    this.name = "TraktTokenRevokedError";
  }
}

// Trakt refused the APP's credentials on a refresh (invalid_client): the client
// id/secret in Settings is wrong. Never a reason to touch any user's grant; the
// run stops — every remaining user would fail the same way.
export class TraktClientRejectedError extends Error {
  constructor() {
    super("Trakt rejected the app's client credentials");
    this.name = "TraktClientRejectedError";
  }
}

// Trakt answered 429. The run stops — every remaining user would hit it too.
export class TraktRateLimitedError extends Error {
  constructor() {
    super("Trakt rate limited");
    this.name = "TraktRateLimitedError";
  }
}

// ── configuration ───────────────────────────────────────────────────────────

export interface TraktOAuthConfig {
  clientId: string;
  clientSecret: string;
}

// Both halves of the Trakt app's credentials, or null when either is missing —
// the client id alone (the public popular lists) cannot run an OAuth grant.
export async function getTraktOAuthConfig(): Promise<TraktOAuthConfig | null> {
  const [idRow, secretRow] = await Promise.all([
    prisma.setting.findUnique({ where: { key: TRAKT_CLIENT_ID_KEY } }),
    prisma.setting.findUnique({ where: { key: TRAKT_CLIENT_SECRET_KEY } }),
  ]);
  const clientId = idRow?.value?.trim();
  const clientSecret = secretRow?.value?.trim();
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

// What a user could use a Trakt connection for right now. `watchlist` needs the
// auto-request feature AND an AUTO_REQUEST* bit; `history` needs For You.
export interface TraktUses {
  watchlist: boolean;
  history: boolean;
}

export async function traktUsesFor(permissions: bigint): Promise<TraktUses> {
  const permitted = canAutoRequest(permissions, "MOVIE") || canAutoRequest(permissions, "TV");
  const [autoRequest, forYou] = await Promise.all([
    permitted ? isFeatureEnabled(WATCHLIST_AUTO_REQUEST_FEATURE_KEY) : Promise.resolve(false),
    isFeatureEnabled(FOR_YOU_FEATURE_KEY),
  ]);
  return { watchlist: autoRequest, history: forYou };
}

// ── HTTP ────────────────────────────────────────────────────────────────────

function traktHeaders(clientId: string, accessToken?: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    // Trakt requires a User-Agent naming the app.
    "User-Agent": "Summonarr",
    "trakt-api-version": "2",
    "trakt-api-key": clientId,
    ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
  };
}

async function traktPost(path: string, clientId: string, body: Record<string, unknown>): Promise<Response> {
  return safeFetchTrusted(`${TRAKT_BASE}${path}`, {
    allowedHosts: TRAKT_HOSTS,
    method: "POST",
    headers: traktHeaders(clientId),
    body: JSON.stringify(body),
    timeoutMs: TRAKT_TIMEOUT_MS,
  });
}

// An authenticated GET. 401 → `unauthorized` (the caller refreshes once and
// retries); 429 → TraktRateLimitedError; any other non-2xx throws.
async function traktGet(
  path: string,
  clientId: string,
  accessToken: string,
): Promise<{ unauthorized: true } | { unauthorized: false; body: unknown; headers: Headers }> {
  const res = await safeFetchTrusted(`${TRAKT_BASE}${path}`, {
    allowedHosts: TRAKT_HOSTS,
    headers: traktHeaders(clientId, accessToken),
    timeoutMs: TRAKT_TIMEOUT_MS,
  });
  if (!res.ok) discardBody(res);
  if (res.status === 401) return { unauthorized: true };
  if (res.status === 429) throw new TraktRateLimitedError();
  if (!res.ok) throw new Error(`Trakt ${path.split("?")[0]} answered ${res.status}`);
  return { unauthorized: false, body: await res.json(), headers: res.headers };
}

// A response whose body will not be read: cancelled, so it doesn't hold its
// socket until GC.
function discardBody(res: Response): void {
  res.body?.cancel().catch(() => {});
}

// ── token bookkeeping ───────────────────────────────────────────────────────

export interface TraktTokenSet {
  accessToken: string;
  refreshToken: string;
  // Absolute expiry, epoch SECONDS (Account.expires_at's unit).
  expiresAt: number;
  tokenType: string | null;
  scope: string | null;
}

// Trakt's token response → our shape; null when a required field is missing.
// `created_at` (epoch seconds) anchors `expires_in` when present. Pure.
export function parseTraktTokenResponse(raw: unknown, nowMs: number = Date.now()): TraktTokenSet | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.access_token !== "string" || r.access_token.length === 0) return null;
  if (typeof r.refresh_token !== "string" || r.refresh_token.length === 0) return null;
  const expiresIn = typeof r.expires_in === "number" && Number.isFinite(r.expires_in) && r.expires_in > 0 ? r.expires_in : 0;
  const createdAt = typeof r.created_at === "number" && Number.isFinite(r.created_at) && r.created_at > 0 ? r.created_at : Math.floor(nowMs / 1000);
  return {
    accessToken: r.access_token,
    refreshToken: r.refresh_token,
    // No expiry reported ⇒ treat as already due, so the next use refreshes.
    expiresAt: expiresIn > 0 ? Math.floor(createdAt + expiresIn) : Math.floor(nowMs / 1000),
    tokenType: typeof r.token_type === "string" ? r.token_type : null,
    scope: typeof r.scope === "string" ? r.scope : null,
  };
}

// Whether a token expiring at `expiresAt` (epoch seconds; null = unknown) must
// be refreshed before use. Pure.
export function traktTokenNeedsRefresh(expiresAt: number | null, nowMs: number = Date.now()): boolean {
  if (expiresAt === null || !Number.isFinite(expiresAt)) return true;
  return expiresAt * 1000 - nowMs <= REFRESH_MARGIN_MS;
}

type TraktAccountRow = { id: string; access_token: string | null; refresh_token: string | null; expires_at: number | null };

// What a failed refresh means, from its status and OAuth error body. Only
// `invalid_grant` is the user's grant going away (RFC 6749 §5.2; Trakt answers it
// with 400 or 401). Any other 400/401 — `invalid_client`, or a body we cannot
// read — is treated as the app's credentials being refused: it must never end a
// connection, because a mistyped client secret would otherwise end all of them
// within a day (access tokens live 24h). Anything else is transient. Pure.
export function classifyTraktRefreshFailure(status: number, body: unknown): "revoked" | "client" | "transient" {
  if (status !== 400 && status !== 401) return "transient";
  const error = body && typeof body === "object" ? (body as { error?: unknown }).error : undefined;
  return error === "invalid_grant" ? "revoked" : "client";
}

async function refreshTraktToken(cfg: TraktOAuthConfig, account: TraktAccountRow): Promise<string> {
  if (!account.refresh_token) throw new TraktTokenRevokedError();
  const res = await traktPost("/oauth/token", cfg.clientId, {
    refresh_token: account.refresh_token,
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    redirect_uri: OOB_REDIRECT_URI,
    grant_type: "refresh_token",
  });
  if (res.status === 429) {
    discardBody(res);
    throw new TraktRateLimitedError();
  }
  if (!res.ok) {
    const failure = classifyTraktRefreshFailure(res.status, await res.json().catch(() => null));
    if (failure === "revoked") throw new TraktTokenRevokedError();
    if (failure === "client") throw new TraktClientRejectedError();
    throw new Error(`Trakt token refresh answered ${res.status}`);
  }
  const tokens = parseTraktTokenResponse(await res.json());
  if (!tokens) throw new Error("Trakt token refresh returned an unusable body");
  await storeRotatedTokens(account.id, account.expires_at, tokens);
  account.access_token = tokens.accessToken;
  account.refresh_token = tokens.refreshToken;
  account.expires_at = tokens.expiresAt;
  return tokens.accessToken;
}

// Pauses before each retry of the rotated-token write.
export const TOKEN_WRITE_RETRY_DELAYS_MS = [250, 1_000] as const;

// Store a refresh's rotated tokens. Trakt has already rotated the grant, so the
// old refresh token is dead: if this write is lost, the next run sends the dead
// one, Trakt answers invalid_grant, and the connection AND its history are
// deleted (guardrail 34c) for what was a passing database fault. So the write
// is retried. Not on P2025: the account row is gone (a disconnect or a
// reconnect replaced it), and there is nothing left to store the tokens on.
//
// The write is conditional on the expiry this run read with the grant. A
// reconnect of the same Trakt account rewrites the SAME row with a new grant
// (and a new expiry); tokens rotated from the grant it replaced must not
// overwrite it. A refresh token cannot be the condition (it is encrypted at
// rest), the expiry is a plain column that every grant write moves. No match
// (P2025) therefore means the row is gone or now holds a newer grant: nothing
// to store, not an error.
async function storeRotatedTokens(accountId: string, readExpiresAt: number | null, tokens: TraktTokenSet): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      // Raw tokens — the Prisma extension encrypts both on update (guardrail 7a).
      // Written together: Trakt rotates the refresh token, so the old one is dead.
      await prisma.account.update({
        where: { id: accountId, expires_at: readExpiresAt },
        data: {
          access_token: tokens.accessToken,
          refresh_token: tokens.refreshToken,
          expires_at: tokens.expiresAt,
          ...(tokens.tokenType ? { token_type: tokens.tokenType } : {}),
          ...(tokens.scope !== null ? { scope: tokens.scope } : {}),
        },
      });
      return;
    } catch (err) {
      if (isPrismaErrorCode(err, "P2025")) return;
      if (attempt >= TOKEN_WRITE_RETRY_DELAYS_MS.length) {
        // The run's per-user error line names the user; this names the stakes.
        const reason = err instanceof Error ? err.message : String(err);
        throw new Error(`Trakt rotated the grant but storing it failed ${attempt + 1} times — the next refresh will be refused: ${reason}`);
      }
      await new Promise((r) => setTimeout(r, TOKEN_WRITE_RETRY_DELAYS_MS[attempt]));
    }
  }
}

// A Trakt client bound to one user's grant: refreshes ahead of expiry, and once
// more on a 401 before giving up.
class TraktUserClient {
  cfg: TraktOAuthConfig;
  account: TraktAccountRow;

  constructor(cfg: TraktOAuthConfig, account: TraktAccountRow) {
    this.cfg = cfg;
    this.account = account;
  }

  async token(): Promise<string> {
    if (!this.account.access_token || traktTokenNeedsRefresh(this.account.expires_at)) {
      return refreshTraktToken(this.cfg, this.account);
    }
    return this.account.access_token;
  }

  async get(path: string): Promise<{ body: unknown; headers: Headers }> {
    const first = await traktGet(path, this.cfg.clientId, await this.token());
    if (!first.unauthorized) return first;
    const retried = await traktGet(path, this.cfg.clientId, await refreshTraktToken(this.cfg, this.account));
    // A 401 on a token Trakt JUST issued is not a refused grant (only
    // invalid_grant on the refresh is, guardrail 34c): transient, retried next
    // run, never a reason to delete the connection and its history.
    if (retried.unauthorized) throw new Error(`Trakt answered 401 on ${path.split("?")[0]} with a freshly refreshed token`);
    return retried;
  }
}

// ── response parsing (pure) ─────────────────────────────────────────────────

export interface TraktListItem {
  tmdbId: number | null;
  mediaType: "MOVIE" | "TV";
  title: string;
}

function positiveInt(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;
}

function parseDate(v: unknown): Date | null {
  if (typeof v !== "string") return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

// One /sync/watchlist entry → a list item. Seasons and episodes on a watchlist
// are not requestable as such and are skipped. Pure.
export function parseTraktWatchlistEntry(entry: unknown): TraktListItem | null {
  if (!entry || typeof entry !== "object") return null;
  const e = entry as { type?: unknown; movie?: unknown; show?: unknown };
  const mediaType = e.type === "movie" ? "MOVIE" : e.type === "show" ? "TV" : null;
  if (!mediaType) return null;
  const media = (mediaType === "MOVIE" ? e.movie : e.show) as { title?: unknown; ids?: { tmdb?: unknown } } | undefined;
  if (!media || typeof media !== "object") return null;
  return {
    tmdbId: positiveInt(media.ids?.tmdb),
    mediaType,
    title: typeof media.title === "string" ? media.title.slice(0, 500) : "",
  };
}

export interface TraktWatchedRow {
  tmdbId: number;
  mediaType: "MOVIE" | "TV";
  title: string;
  plays: number;
  lastWatchedAt: Date;
}

// One /sync/watched/{movies|shows} entry → a history row; null without a TMDB
// id or a watch date (a seed is ranked by when it was watched). Pure.
export function parseTraktWatchedEntry(entry: unknown, mediaType: "MOVIE" | "TV"): TraktWatchedRow | null {
  if (!entry || typeof entry !== "object") return null;
  const e = entry as { plays?: unknown; last_watched_at?: unknown; movie?: unknown; show?: unknown };
  const media = (mediaType === "MOVIE" ? e.movie : e.show) as { title?: unknown; ids?: { tmdb?: unknown } } | undefined;
  if (!media || typeof media !== "object") return null;
  const tmdbId = positiveInt(media.ids?.tmdb);
  const lastWatchedAt = parseDate(e.last_watched_at);
  if (tmdbId === null || lastWatchedAt === null) return null;
  const title = typeof media.title === "string" && media.title.length > 0 ? media.title.slice(0, 500) : `TMDB #${tmdbId}`;
  const plays = typeof e.plays === "number" && Number.isFinite(e.plays) && e.plays > 0 ? Math.min(Math.floor(e.plays), 1_000_000) : 1;
  return { tmdbId, mediaType, title, plays, lastWatchedAt };
}

// Newest-first, one row per title (the latest watch wins a duplicate), at most
// `max` rows. Pure.
export function selectTraktHistoryRows(rows: readonly TraktWatchedRow[], max: number = MAX_TRAKT_HISTORY_ITEMS): TraktWatchedRow[] {
  const byKey = new Map<string, TraktWatchedRow>();
  for (const r of rows) {
    const key = `${r.mediaType}:${r.tmdbId}`;
    const prior = byKey.get(key);
    if (!prior || r.lastWatchedAt > prior.lastWatchedAt) byKey.set(key, r);
  }
  return [...byKey.values()]
    .sort((a, b) => b.lastWatchedAt.getTime() - a.lastWatchedAt.getTime() || a.tmdbId - b.tmdbId)
    .slice(0, max);
}

// Ratings kept per user. A rating is a deliberate act, so real lists are a few
// hundred; this only bounds a runaway response.
export const MAX_TRAKT_RATINGS = 5_000;

export interface TraktRatingRow {
  tmdbId: number;
  mediaType: "MOVIE" | "TV";
  title: string;
  // Trakt's 1–10 scale.
  rating: number;
  ratedAt: Date;
}

// One /sync/ratings/{movies|shows} entry → a rating row; null without a TMDB id,
// a 1–10 integer rating or a date. Pure.
export function parseTraktRatingEntry(entry: unknown, mediaType: "MOVIE" | "TV"): TraktRatingRow | null {
  if (!entry || typeof entry !== "object") return null;
  const e = entry as { rating?: unknown; rated_at?: unknown; movie?: unknown; show?: unknown };
  const media = (mediaType === "MOVIE" ? e.movie : e.show) as { title?: unknown; ids?: { tmdb?: unknown } } | undefined;
  if (!media || typeof media !== "object") return null;
  const tmdbId = positiveInt(media.ids?.tmdb);
  const ratedAt = parseDate(e.rated_at);
  const rating = typeof e.rating === "number" && Number.isInteger(e.rating) && e.rating >= 1 && e.rating <= 10 ? e.rating : null;
  if (tmdbId === null || ratedAt === null || rating === null) return null;
  const title = typeof media.title === "string" && media.title.length > 0 ? media.title.slice(0, 500) : `TMDB #${tmdbId}`;
  return { tmdbId, mediaType, title, rating, ratedAt };
}

// Newest-rated first, one row per title (the latest rating wins), at most `max`. Pure.
export function selectTraktRatingRows(rows: readonly TraktRatingRow[], max: number = MAX_TRAKT_RATINGS): TraktRatingRow[] {
  const byKey = new Map<string, TraktRatingRow>();
  for (const r of rows) {
    const key = `${r.mediaType}:${r.tmdbId}`;
    const prior = byKey.get(key);
    if (!prior || r.ratedAt > prior.ratedAt) byKey.set(key, r);
  }
  return [...byKey.values()]
    .sort((a, b) => b.ratedAt.getTime() - a.ratedAt.getTime() || a.tmdbId - b.tmdbId)
    .slice(0, max);
}

// The taste stamp out of /sync/last_activities: the latest of the movie and
// episode watched_at AND the movie and show rated_at — the import re-reads the
// history and the ratings when any of them moved, and skips both otherwise, so
// adding ratings costs no request on a run where nothing changed. Null when
// none is readable. Pure.
export function traktHistoryActivityStamp(activities: unknown): Date | null {
  if (!activities || typeof activities !== "object") return null;
  const a = activities as {
    movies?: { watched_at?: unknown; rated_at?: unknown };
    episodes?: { watched_at?: unknown };
    shows?: { rated_at?: unknown };
  };
  const stamps = [
    parseDate(a.movies?.watched_at),
    parseDate(a.episodes?.watched_at),
    parseDate(a.movies?.rated_at),
    parseDate(a.shows?.rated_at),
  ].filter((d): d is Date => d !== null);
  if (stamps.length === 0) return null;
  return new Date(Math.max(...stamps.map((d) => d.getTime())));
}

// Whether a user's history may be re-imported now (never imported, or the last
// import is at least TRAKT_HISTORY_MIN_INTERVAL_MS old). Pure.
export function traktHistoryImportDue(importedAt: Date | null, nowMs: number = Date.now()): boolean {
  return importedAt === null || nowMs - importedAt.getTime() >= TRAKT_HISTORY_MIN_INTERVAL_MS;
}

// ── reads ───────────────────────────────────────────────────────────────────

async function fetchWatchlist(client: TraktUserClient, signal?: AbortSignal): Promise<TraktListItem[]> {
  const items: TraktListItem[] = [];
  for (const type of ["movies", "shows"] as const) {
    let read = 0;
    for (let page = 1; read < MAX_TRAKT_WATCHLIST_ITEMS; page++) {
      if (signal?.aborted) return items;
      const { body, headers } = await client.get(`/sync/watchlist/${type}/added/desc?page=${page}&limit=${WATCHLIST_PAGE_SIZE}`);
      const rows = Array.isArray(body) ? body : [];
      for (const row of rows) {
        const item = parseTraktWatchlistEntry(row);
        if (item) items.push(item);
      }
      read += rows.length;
      const pageCount = Number(headers.get("x-pagination-page-count"));
      if (rows.length < WATCHLIST_PAGE_SIZE || (Number.isFinite(pageCount) && pageCount > 0 && page >= pageCount)) break;
    }
  }
  return items;
}

// A history or ratings listing replaces every stored row, so an answer that is
// not a list is a FAILED read — thrown, so the user's run fails and nothing is
// replaced or stamped — never an empty history.
function traktListBody(body: unknown, path: string): unknown[] {
  if (!Array.isArray(body)) throw new Error(`Trakt ${path} did not answer a list`);
  return body;
}

async function fetchWatchedHistory(client: TraktUserClient): Promise<TraktWatchedRow[]> {
  const rows: TraktWatchedRow[] = [];
  const movies = await client.get("/sync/watched/movies");
  for (const e of traktListBody(movies.body, "/sync/watched/movies")) {
    const row = parseTraktWatchedEntry(e, "MOVIE");
    if (row) rows.push(row);
  }
  // noseasons: per-show plays and last_watched_at without every episode.
  const shows = await client.get("/sync/watched/shows?extended=noseasons");
  for (const e of traktListBody(shows.body, "/sync/watched/shows")) {
    const row = parseTraktWatchedEntry(e, "TV");
    if (row) rows.push(row);
  }
  return selectTraktHistoryRows(rows);
}

// The user's own 1–10 ratings, movies and shows. Episode and season ratings are
// skipped: For You seeds whole titles.
async function fetchRatings(client: TraktUserClient): Promise<TraktRatingRow[]> {
  const rows: TraktRatingRow[] = [];
  for (const [path, mediaType] of [["/sync/ratings/movies", "MOVIE"], ["/sync/ratings/shows", "TV"]] as const) {
    const { body } = await client.get(path);
    for (const e of traktListBody(body, path)) {
      const row = parseTraktRatingEntry(e, mediaType);
      if (row) rows.push(row);
    }
  }
  return selectTraktRatingRows(rows);
}

// Lock one user's TraktConnection row (FOR UPDATE). Every transaction that
// rewrites a user's imported history takes this lock FIRST, before touching any
// TraktWatchedItem/TraktRating row, so they all acquire locks in one order.
// One Prisma.sql value, never a tagged template with a fragment (23a).
async function lockTraktConnectionInTx(tx: PrismaTxClient, userId: string): Promise<Array<{ historySeeds: boolean }>> {
  return tx.$queryRaw<Array<{ historySeeds: boolean }>>(
    Prisma.sql`SELECT "historySeeds" FROM "TraktConnection" WHERE "userId" = ${userId} FOR UPDATE`,
  );
}

// Replace one user's imported history (newest MAX_TRAKT_HISTORY_ITEMS titles)
// and ratings. Full replace in one transaction (guardrail 4): an unwatch or an
// unrate on Trakt drops the row.
//
// The history read takes seconds, and the user may switch the history off,
// disconnect, or reconnect a DIFFERENT Trakt account meanwhile — all of which
// delete these rows. So the transaction LOCKS the connection row (FOR UPDATE:
// the toggle's update and the disconnect's delete wait for it) and re-checks
// that the history is still wanted and that the grant it was read with
// (`accountId`) is still the user's before writing — the rows, the ratings and
// the import stamps together. Returns false (nothing written) otherwise.
async function replaceTraktHistory(
  userId: string,
  accountId: string,
  rows: TraktWatchedRow[],
  ratings: TraktRatingRow[],
  stamps: { activityAt: Date | null; importedAt: Date },
): Promise<boolean> {
  return prisma.$transaction(
    async (tx) => {
      const locked = await lockTraktConnectionInTx(tx, userId);
      if (locked[0]?.historySeeds !== true) return false;
      // The SAME grant: a reconnect swaps in another account's row, and the
      // history read here belongs to the old one.
      const grant = await tx.account.findFirst({ where: { id: accountId, userId, provider: "trakt" }, select: { id: true } });
      if (!grant) return false;
      await tx.traktWatchedItem.deleteMany({ where: { userId } });
      await batchCreateMany(
        tx.traktWatchedItem,
        rows.map((r) => ({ userId, tmdbId: r.tmdbId, mediaType: r.mediaType, title: r.title, plays: r.plays, lastWatchedAt: r.lastWatchedAt })),
      );
      await tx.traktRating.deleteMany({ where: { userId } });
      await batchCreateMany(
        tx.traktRating,
        ratings.map((r) => ({ userId, tmdbId: r.tmdbId, mediaType: r.mediaType, title: r.title, rating: r.rating, ratedAt: r.ratedAt })),
      );
      // The import's bookkeeping commits WITH the rows it describes, under the
      // same lock. Written later from the run's snapshot, it overwrote a reset
      // made meanwhile (a same-account reconnect, or the switch flipped off and
      // on — both delete these rows), claiming an import that no longer exists.
      await tx.traktConnection.update({
        where: { userId },
        data: { historyActivityAt: stamps.activityAt, historyImportedAt: stamps.importedAt },
      });
      return true;
    },
    { timeout: BATCH_TX_TIMEOUT },
  );
}

// ── connecting (device-code flow) ───────────────────────────────────────────
//
// The device code is a bearer secret for the pending grant, so it never leaves
// the server: it is held here, keyed by user, and the browser only ever sees
// the short user code. In-process (single long-lived server, guardrail 17) — a
// restart drops a pending connection and the user starts again.

interface PendingDeviceAuth {
  deviceCode: string;
  expiresAt: number;
  intervalMs: number;
  nextPollAt: number;
  // Reserved while a poll is talking to Trakt, so two concurrent polls cannot
  // both redeem the code (the loser would see 409 and report a failure for a
  // connection that succeeded).
  polling: boolean;
}

const pendingDeviceAuth = processSingleton("trakt-user:pendingDeviceAuth", () => new Map<string, PendingDeviceAuth>());
const MAX_PENDING_DEVICE_AUTH = 1_000;

export function __resetTraktPendingForTests(): void {
  pendingDeviceAuth.clear();
}

export interface TraktDeviceStart {
  userCode: string;
  verificationUrl: string;
  expiresIn: number;
  interval: number;
}

// Only a trakt.tv https URL is shown to the user; anything else is replaced.
export function safeVerificationUrl(raw: unknown): string {
  if (typeof raw !== "string") return TRAKT_ACTIVATE_URL;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && (u.hostname === "trakt.tv" || u.hostname.endsWith(".trakt.tv")) ? u.toString() : TRAKT_ACTIVATE_URL;
  } catch {
    return TRAKT_ACTIVATE_URL;
  }
}

export async function startTraktDeviceAuth(userId: string, cfg: TraktOAuthConfig): Promise<TraktDeviceStart> {
  const res = await traktPost("/oauth/device/code", cfg.clientId, { client_id: cfg.clientId });
  if (!res.ok) discardBody(res);
  if (res.status === 429) throw new TraktRateLimitedError();
  if (!res.ok) throw new Error(`Trakt device code answered ${res.status}`);
  const raw: unknown = await res.json();
  // A JSON null, array or scalar is as unusable as a missing field.
  const body: Record<string, unknown> = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const deviceCode = typeof body.device_code === "string" ? body.device_code : "";
  const userCode = typeof body.user_code === "string" ? body.user_code : "";
  if (!deviceCode || !userCode || userCode.length > 32) throw new Error("Trakt device code response was unusable");
  const expiresIn = typeof body.expires_in === "number" && body.expires_in > 0 ? Math.min(body.expires_in, 1800) : 600;
  const interval = typeof body.interval === "number" && body.interval > 0 ? Math.min(body.interval, 60) : 5;
  const now = Date.now();
  if (pendingDeviceAuth.size >= MAX_PENDING_DEVICE_AUTH) {
    for (const [k, v] of pendingDeviceAuth) if (v.expiresAt <= now) pendingDeviceAuth.delete(k);
    if (pendingDeviceAuth.size >= MAX_PENDING_DEVICE_AUTH) {
      const oldest = pendingDeviceAuth.keys().next().value;
      if (oldest !== undefined) pendingDeviceAuth.delete(oldest);
    }
  }
  // A new start replaces the user's previous pending code.
  pendingDeviceAuth.set(userId, {
    deviceCode,
    expiresAt: now + expiresIn * 1000,
    intervalMs: interval * 1000,
    nextPollAt: now + interval * 1000,
    polling: false,
  });
  return { userCode, verificationUrl: safeVerificationUrl(body.verification_url), expiresIn, interval };
}

export type TraktPollResult =
  | { state: "pending" }
  | { state: "connected"; username: string }
  // The code expired, was refused, or no connection is pending (start again).
  | { state: "expired" }
  | { state: "denied" }
  // That Trakt account is already connected to another Summonarr account.
  | { state: "conflict" };

// What Trakt's device-token status means (RFC 8628, Trakt's codes). Pure.
//   400: not yet authorized — keep polling at the interval;
//   429: "slow down" — widen the interval for the rest of this grant;
//   418: the user denied it;
//   404 / 409 / 410: invalid, already used, or expired — start again;
//   another non-2xx: transient — keep the grant, try again next interval.
export function deviceTokenStatus(status: number): "issued" | "pending" | "slowDown" | "denied" | "expired" | "retry" {
  if (status >= 200 && status < 300) return "issued";
  if (status === 400) return "pending";
  if (status === 429) return "slowDown";
  if (status === 418) return "denied";
  if (status === 404 || status === 409 || status === 410) return "expired";
  return "retry";
}

export async function pollTraktDeviceAuth(userId: string, cfg: TraktOAuthConfig): Promise<TraktPollResult> {
  const pending = pendingDeviceAuth.get(userId);
  const now = Date.now();
  // Ends THIS grant only: a restart of the flow while a poll was in flight put
  // a new entry under the same user, and this poll's outcome is not about it.
  const endGrant = () => {
    if (pendingDeviceAuth.get(userId) === pending) pendingDeviceAuth.delete(userId);
  };
  if (!pending || pending.expiresAt <= now) {
    endGrant();
    return { state: "expired" };
  }
  // Pace Trakt ourselves: a client polling faster than Trakt's interval (or two
  // tabs) is answered from here instead of earning the app a 429.
  if (pending.polling || now < pending.nextPollAt) return { state: "pending" };
  pending.polling = true;
  try {
    const res = await traktPost("/oauth/device/token", cfg.clientId, {
      code: pending.deviceCode,
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
    });
    const status = deviceTokenStatus(res.status);
    if (status !== "issued") {
      discardBody(res);
      if (status === "slowDown") pending.intervalMs += 5_000;
      if (status === "pending" || status === "slowDown") {
        pending.nextPollAt = Date.now() + pending.intervalMs;
        return { state: "pending" };
      }
      if (status === "denied" || status === "expired") {
        endGrant();
        return { state: status };
      }
      // Transient: keep the grant, try again on the next interval.
      pending.nextPollAt = Date.now() + pending.intervalMs;
      throw new Error(`Trakt device token answered ${res.status}`);
    }
    const tokens = parseTraktTokenResponse(await res.json());
    // The code is redeemed whatever happens next — it cannot be polled again.
    endGrant();
    if (!tokens) throw new Error("Trakt device token response was unusable");
    let result: TraktPollResult;
    try {
      const profile = await fetchTraktProfile(cfg.clientId, tokens.accessToken);
      result = await storeTraktConnection(cfg, userId, tokens, profile);
    } catch (err) {
      // The code is spent but nothing was stored: hand the grant back.
      revokeTraktToken(cfg, tokens.accessToken, userId);
      throw err;
    }
    // Nothing was stored: give the just-issued grant back rather than leave a
    // live token for someone else's Trakt account sitting at Trakt.
    if (result.state === "conflict") revokeTraktToken(cfg, tokens.accessToken, userId);
    return result;
  } finally {
    pending.polling = false;
  }
}

async function fetchTraktProfile(clientId: string, accessToken: string): Promise<{ uuid: string; username: string }> {
  const res = await traktGet("/users/settings", clientId, accessToken);
  if (res.unauthorized) throw new Error("Trakt rejected a token it just issued");
  const user = (res.body as { user?: { username?: unknown; ids?: { uuid?: unknown; slug?: unknown } } })?.user;
  const uuid = typeof user?.ids?.uuid === "string" && user.ids.uuid.length > 0 ? user.ids.uuid : null;
  const slug = typeof user?.ids?.slug === "string" && user.ids.slug.length > 0 ? user.ids.slug : null;
  const id = uuid ?? (slug ? `slug:${slug}` : null);
  if (!id || id.length > 191) throw new Error("Trakt /users/settings carried no user id");
  const username = typeof user?.username === "string" && user.username.length > 0 ? user.username : (slug ?? "trakt");
  return { uuid: id, username: username.slice(0, 100) };
}

async function storeTraktConnection(
  cfg: TraktOAuthConfig,
  userId: string,
  tokens: TraktTokenSet,
  profile: { uuid: string; username: string },
): Promise<TraktPollResult> {
  // One Trakt account backs at most one Summonarr account (the Account unique
  // key): reading someone else's watchlist into your requests is not a feature.
  // Checked inside the transaction so the upsert below can never overwrite the
  // credential of the account that already holds it.
  const connected = await prisma.$transaction(async (tx) => {
    // Serialize connects of the SAME Trakt account: under READ COMMITTED two
    // users could both read "no owner" and the second upsert's update branch
    // would write its tokens onto the first user's Account row.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(4611, hashtext(${profile.uuid}))`;
    // Lock the user's connection row BEFORE deleting anything, in the same
    // order as replaceTraktHistory (connection row first, then the history
    // rows). Taken the other way round, a history import mid-reconnect
    // deadlocked against this transaction, or wrote the OLD account's history
    // back after these deletes. With no row yet there is nothing to race: the
    // import's own locked read finds no connection and writes nothing.
    await lockTraktConnectionInTx(tx, userId);
    const owner = await tx.account.findUnique({
      where: { provider_providerAccountId: { provider: "trakt", providerAccountId: profile.uuid } },
      select: { userId: true },
    });
    if (owner && owner.userId !== userId) return null;
    // The grants this connect replaces — another Trakt account's row deleted
    // below, or this account's row overwritten by the upsert — read under the
    // lock, so each is revoked at Trakt after the commit like a disconnect's.
    // Dropped unrevoked, the old grant stayed live at Trakt with nothing here
    // holding it.
    const replaced = await tx.account.findMany({ where: { userId, provider: "trakt" }, select: { access_token: true } });
    // A reconnect with a DIFFERENT Trakt account replaces the old one. The
    // imported history is dropped either way and re-imported by the next sync,
    // so it can only ever describe the account now connected.
    await tx.account.deleteMany({ where: { userId, provider: "trakt", NOT: { providerAccountId: profile.uuid } } });
    await tx.traktWatchedItem.deleteMany({ where: { userId } });
    // Ratings go wherever the history goes (guardrail 40c): left behind, the old
    // account's low ratings would keep vetoing For You seeds.
    await tx.traktRating.deleteMany({ where: { userId } });
    // Raw tokens — the Prisma extension encrypts them on write (guardrail 7a).
    await tx.account.upsert({
      where: { provider_providerAccountId: { provider: "trakt", providerAccountId: profile.uuid } },
      create: {
        userId,
        type: "oauth",
        provider: "trakt",
        providerAccountId: profile.uuid,
        access_token: tokens.accessToken,
        refresh_token: tokens.refreshToken,
        expires_at: tokens.expiresAt,
        token_type: tokens.tokenType,
        scope: tokens.scope,
      },
      update: {
        access_token: tokens.accessToken,
        refresh_token: tokens.refreshToken,
        expires_at: tokens.expiresAt,
        token_type: tokens.tokenType,
        scope: tokens.scope,
      },
    });
    await tx.traktConnection.upsert({
      where: { userId },
      create: { userId, username: profile.username },
      // Keep the user's toggles across a reconnect; reset the sync bookkeeping.
      update: { username: profile.username, historyActivityAt: null, historyImportedAt: null, syncedAt: null, status: null },
    });
    return replaced;
  });
  if (!connected) return { state: "conflict" };
  for (const a of connected) {
    if (a.access_token && a.access_token !== tokens.accessToken) revokeTraktToken(cfg, a.access_token, userId);
  }
  return { state: "connected", username: profile.username };
}

// ── disconnecting ───────────────────────────────────────────────────────────

// Delete the grant, the connection and the imported history, then revoke the
// token at Trakt best-effort (a failed revoke never fails the disconnect — the
// grant is already useless to us). Returns whether anything was connected.
export async function disconnectTrakt(userId: string): Promise<boolean> {
  // Connection row FIRST, then the Account rows: the order storeTraktConnection,
  // replaceTraktHistory and endRevokedConnection take them in. Deleting the
  // Account rows first inverted it against a concurrent reconnect or revoked-
  // grant cleanup (each holding the connection row and waiting on Account), a
  // deadlock. One query at a time on the transaction (guardrail 23c).
  //
  // The tokens to revoke are read UNDER that lock, from the rows this
  // transaction deletes. Read before it, a reconnect landing in between had its
  // new Account row deleted here while its grant was never revoked at Trakt.
  const { removed, accounts } = await prisma.$transaction(async (tx) => {
    await lockTraktConnectionInTx(tx, userId);
    const accounts = await tx.account.findMany({
      where: { userId, provider: "trakt" },
      select: { access_token: true },
    });
    const conn = await tx.traktConnection.deleteMany({ where: { userId } });
    await tx.account.deleteMany({ where: { userId, provider: "trakt" } });
    await tx.traktWatchedItem.deleteMany({ where: { userId } });
    await tx.traktRating.deleteMany({ where: { userId } });
    return { removed: conn.count, accounts };
  });
  pendingDeviceAuth.delete(userId);
  const cfg = await getTraktOAuthConfig().catch(() => null);
  if (cfg) {
    for (const a of accounts) if (a.access_token) revokeTraktToken(cfg, a.access_token, userId);
  }
  return accounts.length > 0 || removed > 0;
}

// Revoke one token at Trakt, fire-and-forget: a failure is warned, never thrown —
// the token is already useless to us.
function revokeTraktToken(cfg: TraktOAuthConfig, token: string, userId: string): void {
  void traktPost("/oauth/revoke", cfg.clientId, { token, client_id: cfg.clientId, client_secret: cfg.clientSecret })
    .then((res) => {
      discardBody(res);
      if (!res.ok) console.warn(`[trakt] token revoke for user ${userId} answered ${res.status}`);
    })
    .catch((err: unknown) =>
      console.warn(`[trakt] token revoke for user ${userId} failed: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`),
    );
}

// ── the cron body ───────────────────────────────────────────────────────────

export interface TraktSyncResult extends AutoRequestTally {
  skipped?: "unconfigured" | "disabled";
  users: number;
  // Users whose watch history changed and was re-imported this run.
  historyImported: number;
  // Users whose grant Trakt refused — token and history deleted, "reauth".
  tokensRevoked: number;
  // Users whose Trakt data could not be read or processed this run.
  errors: number;
  // Trakt answered 429 and the run stopped early.
  rateLimited?: boolean;
  // Trakt refused the app's client credentials and the run stopped early.
  clientRejected?: boolean;
}

const CLIENT_REJECTED_WARN_KEY = "trakt:client-rejected";

export function traktRunProblems(result: TraktSyncResult): number {
  return result.errors + (result.rateLimited ? 1 : 0) + (result.clientRejected ? 1 : 0);
}

type TraktConnectionRow = {
  userId: string;
  watchlistAutoRequest: boolean;
  historySeeds: boolean;
  historyActivityAt: Date | null;
  historyImportedAt: Date | null;
  user: { id: string; role: string; permissions: bigint; name: string | null; email: string };
};

// One user's history import, when it is due and Trakt says it changed.
// Unchanged since the last import ⇒ the (large) history read is skipped.
async function importHistoryIfChanged(client: TraktUserClient, row: TraktConnectionRow, accountId: string, result: TraktSyncResult): Promise<void> {
  const { body } = await client.get("/sync/last_activities");
  const stamp = traktHistoryActivityStamp(body);
  if (stamp !== null && row.historyActivityAt !== null && stamp.getTime() === row.historyActivityAt.getTime()) return;
  const history = await fetchWatchedHistory(client);
  const ratings = await fetchRatings(client);
  // False: switched off or disconnected mid-read — nothing written, the stamps
  // included.
  if (await replaceTraktHistory(row.userId, accountId, history, ratings, { activityAt: stamp, importedAt: new Date() })) {
    result.historyImported++;
  }
}

// A revoked grant, with the account row it was read from.
class TraktGrantRevoked extends Error {
  accountId: string;
  // The expiry of the grant this run held, so the cleanup can tell it from a
  // newer grant written to the same row by a reconnect.
  expiresAt: number | null;
  constructor(accountId: string, expiresAt: number | null) {
    super("Trakt rejected the stored grant");
    this.name = "TraktGrantRevoked";
    this.accountId = accountId;
    this.expiresAt = expiresAt;
  }
}

// One user's sync. Throws what the run's error handling sorts out.
async function syncOneTraktUser(
  cfg: TraktOAuthConfig,
  row: TraktConnectionRow,
  want: { watchlist: boolean; history: boolean },
  result: TraktSyncResult,
  signal?: AbortSignal,
): Promise<{ accountId: string } | null> {
  const account = await prisma.account.findFirst({
    where: { userId: row.userId, provider: "trakt" },
    select: { id: true, access_token: true, refresh_token: true, expires_at: true },
  });
  if (!account) return null;
  const client = new TraktUserClient(cfg, account);
  try {
    if (want.watchlist) {
      const watchlist = await fetchWatchlist(client, signal);
      // The run read this user once at its start, and their turn (plus the
      // list read above) can come minutes later: file only under what holds
      // NOW — still active, still opted in, still allowed to auto-request —
      // and under their current permissions, never the run-start copy.
      const current = await prisma.traktConnection.findFirst({
        where: { userId: row.userId, user: { deactivatedAt: null, purgedAt: null } },
        select: {
          watchlistAutoRequest: true,
          user: { select: { id: true, role: true, permissions: true, name: true, email: true } },
        },
      });
      if (current?.watchlistAutoRequest && hasAutoRequestBit(current.user)) {
        await fileAutoRequestTitles(current.user, watchlist, "trakt-watchlist", result, signal);
      }
    }
    if (want.history && !signal?.aborted && traktHistoryImportDue(row.historyImportedAt)) {
      await importHistoryIfChanged(client, row, account.id, result);
    }
  } catch (err) {
    // Which grant failed travels with the error: a revocation ends only it.
    if (err instanceof TraktTokenRevokedError) throw new TraktGrantRevoked(account.id, account.expires_at);
    throw err;
  }
  // updateMany: a user who disconnected mid-run has no row left, and that is
  // not a run error. Only while the grant this run used is still theirs: a
  // reconnect mid-run reset the bookkeeping for the new account. The history
  // stamps are NOT written here (replaceTraktHistory commits them with the
  // rows): this run's snapshot of them would overwrite a reset made meanwhile.
  await prisma.traktConnection.updateMany({
    where: { userId: row.userId, user: { accounts: { some: { id: account.id, provider: "trakt" } } } },
    data: { syncedAt: new Date(), status: "ok" },
  });
  return { accountId: account.id };
}

// What one user's failure means for the run: "next" user, or "stop" (every
// remaining user would fail the same way).
async function handleUserSyncError(err: unknown, userId: string, result: TraktSyncResult): Promise<"next" | "stop"> {
  if (err instanceof TraktGrantRevoked) {
    result.tokensRevoked++;
    console.warn(`[trakt] Trakt refused the stored grant for user ${userId} — removed; they must reconnect Trakt`);
    await endRevokedConnection(userId, err.accountId, err.expiresAt);
    return "next";
  }
  result.errors++;
  await markConnection(userId, "error");
  if (err instanceof TraktClientRejectedError) {
    result.clientRejected = true;
    // Restates an unchanged condition every run until fixed (guardrail 7b).
    warnOnChange(
      CLIENT_REJECTED_WARN_KEY,
      "rejected",
      "[trakt] Trakt rejected the app's client id/secret on a token refresh — no user grant was touched; fix the Trakt credentials in Settings → Integrations",
    );
    return "stop";
  }
  if (err instanceof TraktRateLimitedError) {
    result.rateLimited = true;
    console.warn("[trakt] Trakt rate limited the sync — the remaining users wait for the next run");
    return "stop";
  }
  console.error(`[trakt] sync failed for user ${userId}: ${sanitizeForLog(err instanceof Error ? err.message : String(err))}`);
  return "next";
}

export async function syncTraktUsers(opts: { signal?: AbortSignal } = {}): Promise<TraktSyncResult> {
  const result: TraktSyncResult = {
    users: 0, requested: 0, refused: 0, alreadyHandled: 0, historyImported: 0, tokensRevoked: 0, errors: 0, outcomes: {},
  };
  const cfg = await getTraktOAuthConfig();
  if (!cfg) return { ...result, skipped: "unconfigured" };
  const [autoRequestOn, forYouOn] = await Promise.all([
    isFeatureEnabled(WATCHLIST_AUTO_REQUEST_FEATURE_KEY),
    isFeatureEnabled(FOR_YOU_FEATURE_KEY),
  ]);
  if (!autoRequestOn && !forYouOn) return { ...result, skipped: "disabled" };

  const rows: TraktConnectionRow[] = await prisma.traktConnection.findMany({
    where: {
      user: { deactivatedAt: null, purgedAt: null, accounts: { some: { provider: "trakt" } } },
    },
    select: {
      userId: true,
      watchlistAutoRequest: true,
      historySeeds: true,
      historyActivityAt: true,
      historyImportedAt: true,
      user: { select: { id: true, role: true, permissions: true, name: true, email: true } },
    },
  });

  // One user at a time (guardrail 31 — each runs sequential request filing and
  // the Prisma pool is five connections), each isolated.
  for (const row of rows) {
    if (opts.signal?.aborted) break; // guardrail 41 — return, never throw
    const want = {
      watchlist: autoRequestOn && row.watchlistAutoRequest && hasAutoRequestBit(row.user),
      history: forYouOn && row.historySeeds,
    };
    if (!want.watchlist && !want.history) continue;
    result.users++;
    try {
      if (await syncOneTraktUser(cfg, row, want, result, opts.signal)) forgetWarnOnChange(CLIENT_REJECTED_WARN_KEY);
    } catch (err) {
      if ((await handleUserSyncError(err, row.userId, result)) === "stop") break;
    }
  }
  return result;
}

async function markConnection(userId: string, status: "error" | "reauth"): Promise<void> {
  await prisma.traktConnection
    .updateMany({ where: { userId }, data: { status } })
    .catch((e: unknown) => console.error(`[trakt] status write for user ${userId} failed: ${sanitizeForLog(e instanceof Error ? e.message : String(e))}`));
}

// The grant is gone: drop the credential and the history it imported (the user
// may have revoked Summonarr on trakt.tv precisely to stop that), keep the
// connection row as "reauth" so the profile can say what happened.
//
// Only THE account whose grant was refused. A user who disconnected and
// reconnected while the run held the old token pair (disconnect revokes it, so
// the run's refresh is then refused) has a NEW account row by now; deleting
// every trakt account ended the connection they had just made. With another
// trakt account still theirs, the history and the status belong to it and are
// left alone.
async function endRevokedConnection(userId: string, accountId: string, expiresAt: number | null): Promise<void> {
  try {
    await prisma.$transaction(async (tx) => {
      // Connection row first, as replaceTraktHistory and storeTraktConnection
      // take it, so a concurrent import or reconnect serializes on it.
      await lockTraktConnectionInTx(tx, userId);
      // Only the grant this run held: a reconnect of the same Trakt account
      // rewrote the row with a new expiry, and that grant is not the refused one.
      await tx.account.deleteMany({ where: { id: accountId, userId, provider: "trakt", expires_at: expiresAt } });
      if ((await tx.account.count({ where: { userId, provider: "trakt" } })) > 0) return;
      await tx.traktWatchedItem.deleteMany({ where: { userId } });
      await tx.traktRating.deleteMany({ where: { userId } });
      await tx.traktConnection.updateMany({ where: { userId }, data: { status: "reauth", historyActivityAt: null, historyImportedAt: null } });
    });
  } catch (e) {
    console.error(`[trakt] revoked-grant cleanup for user ${userId} failed: ${sanitizeForLog(e instanceof Error ? e.message : String(e))}`);
  }
}

// ── the profile's view ──────────────────────────────────────────────────────

export interface TraktProfileState {
  // The admin configured a Trakt app (id + secret) AND the user has a use for it.
  available: boolean;
  uses: TraktUses;
  connected: boolean;
  username: string | null;
  watchlistAutoRequest: boolean;
  historySeeds: boolean;
  // "ok" | "error" | "reauth" | null (not synced yet / not connected).
  status: "ok" | "error" | "reauth" | null;
  syncedAt: string | null;
}

export async function getTraktProfileState(userId: string, permissions: bigint): Promise<TraktProfileState> {
  const [cfg, uses, conn, account] = await Promise.all([
    getTraktOAuthConfig(),
    traktUsesFor(permissions),
    prisma.traktConnection.findUnique({
      where: { userId },
      select: { username: true, watchlistAutoRequest: true, historySeeds: true, status: true, syncedAt: true },
    }),
    prisma.account.findFirst({ where: { userId, provider: "trakt" }, select: { id: true } }),
  ]);
  const status = conn?.status === "ok" || conn?.status === "error" || conn?.status === "reauth" ? conn.status : null;
  return {
    available: cfg !== null && (uses.watchlist || uses.history),
    uses,
    connected: account !== null,
    username: conn?.username ?? null,
    watchlistAutoRequest: conn?.watchlistAutoRequest ?? true,
    historySeeds: conn?.historySeeds ?? true,
    status,
    syncedAt: conn?.syncedAt?.toISOString() ?? null,
  };
}

// Re-exported for the route, which reports outcomes by name.
export type { AutoRequestOutcome };
