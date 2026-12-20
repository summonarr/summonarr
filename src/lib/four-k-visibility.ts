import "server-only";
import { prisma } from "@/lib/prisma";
import { canRequest } from "@/lib/permissions";
import { processSingleton } from "@/lib/process-singleton";
import type { SummonarrSession } from "@/lib/api-auth";

// Whether to surface 4K availability/pending state to this viewer. True only when a 4K
// Radarr/Sonarr instance is configured AND the viewer can request 4K (per-user REQUEST_4K bit
// or the server-wide request4kAll toggle). Mirrors the gate on the detail-page "Request in 4K"
// button so HD-only users are never shown 4K state they can't act on.
//
// `mediaType` scopes the check to a single backend so a page that lists only one
// type (e.g. /movies, /tv) doesn't surface 4K state for the other backend when
// only its 4K instance is configured. A list holding both types takes
// getShow4kVisibilityByType instead, applied per item.
//
// One settings query (presence checks + the server-wide flag), held for a few
// seconds, so callers can pass the result straight into attachAllAvailability
// without extra round-trips per page.
// The settings half of the answer, shared by every viewer. Pages and the
// search route ask on every render, so it is held briefly — the feature flags'
// own window — instead of re-reading (and decrypting) five rows each time. A
// saved 4K instance shows up within it. Process-wide (guardrail 27a).
const FOUR_K_CONFIG_TTL_MS = 10_000;

interface FourKConfig {
  radarr4k: boolean;
  sonarr4k: boolean;
  serverAll4k: boolean;
}

const fourKConfigCache = processSingleton("four-k-visibility:config", () => ({
  value: null as FourKConfig | null,
  expiresAt: 0,
  inflight: null as Promise<FourKConfig> | null,
}));

/** Drops the held 4K settings, so the next viewer reads them fresh. */
export function invalidateShow4kVisibilityCache(): void {
  fourKConfigCache.value = null;
  fourKConfigCache.expiresAt = 0;
  fourKConfigCache.inflight = null;
}

async function readFourKConfig(): Promise<FourKConfig> {
  const rows = await prisma.setting.findMany({
    where: { key: { in: ["radarr4kUrl", "radarr4kApiKey", "sonarr4kUrl", "sonarr4kApiKey", "request4kAll"] } },
  });
  const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return {
    radarr4k: !!(map.radarr4kUrl && map.radarr4kApiKey),
    sonarr4k: !!(map.sonarr4kUrl && map.sonarr4kApiKey),
    serverAll4k: map.request4kAll === "true",
  };
}

async function fourKConfig(): Promise<FourKConfig> {
  const cache = fourKConfigCache;
  if (cache.value && Date.now() < cache.expiresAt) return cache.value;
  if (cache.inflight) return cache.inflight;
  const inflight = readFourKConfig().then((value) => {
    // An invalidate while the read was in flight wins: nothing is stored.
    if (cache.inflight === inflight) {
      cache.value = value;
      cache.expiresAt = Date.now() + FOUR_K_CONFIG_TTL_MS;
    }
    return value;
  }).finally(() => {
    if (cache.inflight === inflight) cache.inflight = null;
  });
  cache.inflight = inflight;
  return inflight;
}

/** 4K visibility per backend: movies (Radarr 4K) and TV (Sonarr 4K) apart. */
export interface Show4kByType {
  movie: boolean;
  tv: boolean;
}

const NO_4K: Show4kByType = { movie: false, tv: false };

// Both backends' answers at once, for a list that holds movies AND TV. The OR
// of the two (getShow4kVisibility without a media type) is wrong for such a
// list: a viewer who may request 4K TV only would see 4K state on every movie
// card. Pass this to attachAllAvailability's `show4k`, which applies it per item.
export async function getShow4kVisibilityByType(session: SummonarrSession | null): Promise<Show4kByType> {
  if (!session) return NO_4K;

  const { radarr4k, sonarr4k, serverAll4k } = await fourKConfig();
  if (!radarr4k && !sonarr4k) return NO_4K;

  const perms = session.user.permissions;
  return {
    movie: radarr4k && canRequest(perms, "MOVIE", true, serverAll4k),
    tv: sonarr4k && canRequest(perms, "TV", true, serverAll4k),
  };
}

export async function getShow4kVisibility(
  session: SummonarrSession | null,
  mediaType?: "movie" | "tv",
): Promise<boolean> {
  const { movie, tv } = await getShow4kVisibilityByType(session);
  if (mediaType === "movie") return movie;
  if (mediaType === "tv") return tv;
  return movie || tv;
}

// One item's answer from attachAllAvailability's `show4k` option: a boolean
// applies to every item (a single-type list), a per-type answer by the item's
// own media type.
export function show4kForItem(show4k: boolean | Show4kByType | undefined, mediaType: string): boolean {
  if (typeof show4k !== "object") return show4k ?? false;
  return mediaType === "tv" ? show4k.tv : mediaType === "movie" ? show4k.movie : false;
}

/** Whether ANY item could show 4K state — the arr pass reads the 4K rows only then. */
export function show4kAny(show4k: boolean | Show4kByType | undefined): boolean {
  if (typeof show4k !== "object") return show4k ?? false;
  return show4k.movie || show4k.tv;
}
