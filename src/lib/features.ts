import { notFound } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { processSingleton } from "@/lib/process-singleton";
import { forgetWarnOnChange, warnOnChange } from "@/lib/log-dedup";

// Central registry for admin-toggleable feature flags.
//
// Two kinds of keys show up here:
//   - "feature.*"   — Features-tab-native flags (default enabled for most).
//   - legacy keys   — existing Setting rows (e.g. motdEnabled) exposed alongside
//                     so the Features tab is one source of truth. The key is
//                     reused so old and new UIs stay in sync.
//
// All values are stored as "true" | "false" strings in the Setting table, the
// same convention used elsewhere in the app (see maintenanceEnabled,
// motdEnabled, etc). A missing row falls back to `defaultEnabled`.

// For You's cross-viewer co-watching (guardrail 40c). Exported because the
// graph build, the per-viewer pass and the history import all branch on it.
// The registry entry below takes its key from here, so the two can't drift.
export const FOR_YOU_COWATCH_FEATURE_KEY = "feature.behavior.forYouCoWatch" as const;

export type FeatureCategory = "pages" | "behaviors" | "integrations" | "admin";

export interface FeatureDefinition {
  key: string;
  label: string;
  description: string;
  category: FeatureCategory;
  defaultEnabled: boolean;
  // Optional — notes shown in the UI when the toggle is partially wired.
  note?: string;
}

// `satisfies`, not an annotation: the annotation widened every key to `string`,
// so FeatureKey was `string` and a mistyped key compiled and read as disabled.
export const FEATURE_DEFINITIONS = [
  // ── User-facing pages ──────────────────────────────────────────────────
  {
    key: "feature.page.top",
    label: "Top Rated page",
    description: "Show the /top page and its nav link.",
    category: "pages",
    defaultEnabled: true,
  },
  {
    key: "feature.page.popular",
    label: "Popular on Server page",
    description: "Show the /popular page and its nav link.",
    category: "pages",
    defaultEnabled: true,
  },
  {
    key: "feature.page.upcoming",
    label: "Upcoming page",
    description: "Show the /upcoming page and its nav link.",
    category: "pages",
    defaultEnabled: true,
  },
  {
    key: "feature.page.issues",
    label: "Issue reporting",
    description: "Show the /issues page and allow users to file issues on media.",
    category: "pages",
    defaultEnabled: true,
  },
  {
    key: "feature.page.votes",
    label: "Vote to Delete page",
    description: "Show the /votes page and allow users to vote on library deletions.",
    category: "pages",
    defaultEnabled: true,
  },
  {
    key: "feature.page.donate",
    label: "Donate page",
    description: "Show the /donate page and its nav link.",
    category: "pages",
    defaultEnabled: true,
  },
  {
    key: "feature.page.forYou",
    label: "For You",
    description: "Show the personalized \"For You\" row on the home page and the /for-you page with its nav link, seeded from watch history and watchlist. Off by default until the warm-recommendations cron has built up cache data.",
    category: "pages",
    defaultEnabled: false,
  },
  {
    key: "feature.page.recentlyAdded",
    label: "Recently Added row",
    description: "Show the \"Recently Added\" row on the home page: the newest titles on the Plex/Jellyfin servers each user can see.",
    category: "pages",
    defaultEnabled: true,
  },

  // ── Behaviors ─────────────────────────────────────────────────────────
  {
    key: "motdEnabled",
    label: "Message of the Day",
    description: "Show a one-time popup to users after login. Configure the body in Site → Message of the Day.",
    category: "behaviors",
    defaultEnabled: false,
  },
  {
    key: "playHistoryEnabled",
    label: "Play history tracking",
    description: "Record playback sessions from Plex/Jellyfin. Configure sources in Media → Play History.",
    category: "behaviors",
    defaultEnabled: false,
  },
  {
    key: "feature.behavior.activeSessions",
    label: "Active sessions widget",
    description: "Show currently-playing sessions on the admin Activity page.",
    category: "behaviors",
    defaultEnabled: true,
  },
  {
    key: "feature.behavior.activityCalendar",
    label: "Activity calendar",
    description: "Show the 365-day viewing heatmap on the admin Activity page.",
    category: "behaviors",
    defaultEnabled: true,
  },
  {
    key: "feature.behavior.watchGrades",
    label: "Request watch grades",
    description: "Grade each user A–F on whether they watch what they request, shown to admins on the Users page and the request queue. Display only — never blocks a request. Needs play history tracking; tune it in Media → Watch Grades.",
    category: "behaviors",
    defaultEnabled: true,
  },
  {
    key: "feature.behavior.watchlistAutoRequest",
    label: "Watchlist auto-request",
    description: "File a request automatically when a user adds a title to their watchlist — in Summonarr, and on their Plex watchlist (polled by the sync-plex-watchlists cron). Only for users granted an Auto-request permission; each request still goes through quota, blacklist and approval. A Plex watchlist is read with the user's own Plex sign-in (once after this is enabled) or, when Settings → Media → Plex Watchlist allows it, through your Plex server owner's account for Plex friends who opt in.",
    category: "behaviors",
    defaultEnabled: false,
  },
  {
    key: "feature.behavior.issueAutoResolve",
    label: "Auto-resolve issues",
    description: "When the replacement an admin asked for (Fix file, Pick release or Search automatically) is imported by Radarr/Sonarr, mark the issue resolved and tell the reporter. Movies and single-episode issues only — a season or whole-series issue stays open for an admin. The reporter replying reopens it.",
    category: "behaviors",
    defaultEnabled: true,
  },
  {
    key: "feature.behavior.requestComments",
    label: "Request comments",
    description: "Let a requester and the people who manage requests exchange comments on a request (\"need a different version?\"). Each side is notified through their notification preferences. Turn off to hide the threads and refuse new comments from requesters; managers can still post.",
    category: "behaviors",
    defaultEnabled: true,
  },
  {
    // Guardrail 40c. OFF by default on purpose: For You is then built ONLY
    // from each viewer's own records. Turning it off again deletes the shared
    // edges on the next warm run.
    key: FOR_YOU_COWATCH_FEATURE_KEY,
    label: "For You: shared viewing",
    description: "Also suggest titles other people on this server watched alongside the same titles (\"people here who watched X also watched Y\"). Off: For You uses only each viewer's own history, ratings, favorites, watchlist and requests. When on, a suggestion needs at least 3 people who watched both titles, never names anyone, and looks exactly like any other suggestion.",
    category: "behaviors",
    defaultEnabled: false,
  },

  // ── Integrations ──────────────────────────────────────────────────────
  // Off-switches that layer on top of config presence. A disabled integration
  // stays configured but is treated as unavailable by the app — except
  // for sign-in, which depends only on the server being configured.
  {
    key: "feature.integration.plex",
    label: "Plex",
    description: "Enable Plex library sync and availability badges. Sign-in with Plex is not affected: it stays available while the server is configured.",
    category: "integrations",
    defaultEnabled: true,
  },
  {
    key: "feature.integration.jellyfin",
    label: "Jellyfin",
    description: "Enable Jellyfin library sync and availability badges. Sign-in with Jellyfin is not affected: it stays available while the server is configured.",
    category: "integrations",
    defaultEnabled: true,
  },
  {
    key: "feature.integration.radarr",
    label: "Radarr",
    description: "Enable Radarr auto-add and availability checks for movies.",
    category: "integrations",
    defaultEnabled: true,
  },
  {
    key: "feature.integration.sonarr",
    label: "Sonarr",
    description: "Enable Sonarr auto-add and availability checks for TV shows.",
    category: "integrations",
    defaultEnabled: true,
  },
  {
    key: "feature.integration.discord",
    label: "Discord bot",
    description: "Enable Discord slash commands, linking, and notifications.",
    category: "integrations",
    defaultEnabled: true,
  },
  {
    key: "feature.integration.email",
    label: "Email notifications",
    description: "Allow the app to send transactional email via SMTP.",
    category: "integrations",
    defaultEnabled: true,
  },
  {
    key: "feature.integration.push",
    label: "Web push notifications",
    description: "Allow users to subscribe to browser push notifications.",
    category: "integrations",
    defaultEnabled: true,
  },
  {
    key: "feature.integration.webhooks",
    label: "Webhook, ntfy & Gotify channels",
    description: "Send request and issue events to the webhook, ntfy and Gotify channels configured under Settings → Notifications.",
    category: "integrations",
    defaultEnabled: true,
  },
  {
    key: "feature.integration.calendar",
    label: "Calendar feed",
    description: "Let users subscribe to an iCal (.ics) feed of upcoming release dates for their requests and watchlist from Google, Apple or Outlook calendar.",
    category: "integrations",
    defaultEnabled: true,
  },

  // ── Admin pages ───────────────────────────────────────────────────────
  {
    key: "feature.admin.stats",
    label: "Statistics page",
    description: "Show the /admin/stats page and nav link.",
    category: "admin",
    defaultEnabled: true,
  },
  {
    key: "feature.admin.activity",
    label: "Activity page",
    description: "Show the /admin/activity page and nav link.",
    category: "admin",
    defaultEnabled: true,
  },
  {
    key: "feature.admin.auditLog",
    label: "Audit Log page",
    description: "Show the /admin/audit-log page and nav link.",
    category: "admin",
    defaultEnabled: true,
  },
  {
    key: "feature.admin.backup",
    label: "Backup page",
    description: "Show the /admin/backup page and nav link.",
    category: "admin",
    defaultEnabled: true,
  },
  {
    key: "feature.admin.apiDocs",
    label: "API Docs page",
    description: "Show the /admin/api-docs OpenAPI reference and nav link.",
    category: "admin",
    defaultEnabled: true,
  },
  {
    key: "feature.admin.cleanup",
    label: "Library Cleanup page",
    description: "Show the /admin/cleanup page: titles nobody watches, ranked by configurable rules, which an admin can delete from Radarr/Sonarr after a dry run. Nothing is ever deleted automatically. Off by default.",
    category: "admin",
    defaultEnabled: false,
  },
  {
    key: "feature.admin.neverWatched",
    label: "Never Watched page",
    description: "Show the /admin/never-watched page: every movie, show and season nobody has watched in this server's recorded history, ranked by the space it takes, checked against each media server's own watch records. Read-only; deleting goes through Library Cleanup.",
    category: "admin",
    defaultEnabled: true,
  },
  {
    key: "feature.admin.watchSync",
    label: "Watch Sync page",
    description: "Show the /admin/watch-sync page: pair a Plex account with a Jellyfin user and pick a direction, and what one server counts as watched is marked played on the other, including history from before the pair was made. Add-only: nothing is ever marked unplayed. Off by default.",
    category: "admin",
    defaultEnabled: false,
  },
  {
    key: "trashGuidesEnabled",
    label: "TRaSH Guides",
    description: "Enable the TRaSH Guides admin page and nightly sync.",
    category: "admin",
    defaultEnabled: false,
  },
] as const satisfies readonly FeatureDefinition[];

export const FEATURE_KEYS = FEATURE_DEFINITIONS.map((f) => f.key);

export type FeatureKey = (typeof FEATURE_DEFINITIONS)[number]["key"];

export type FeatureFlags = Record<string, boolean>;

// What getFeatureFlags resolves: every registered key, read-only. Indexing it
// with a key the registry doesn't define fails to compile; it still passes
// wherever a plain FeatureFlags map is taken.
export type ResolvedFeatureFlags = Readonly<Record<FeatureKey, boolean>>;

// Short-lived cache for the flag rows, plus "in-flight coalescing" (callers that
// arrive while a read is running share that one read). isFeatureEnabled runs on
// every authenticated page render and many route calls, and the sync orchestrator
// fires several concurrent checks per tick — each used to be an identical
// findMany over the same tiny table (the loadSettings()/getApiKey() pattern —
// guardrail 31). /api/settings calls invalidateFeatureFlagCache() after its
// writes, so admin toggles apply immediately (Summonarr is a single long-lived
// server); the TTL only bounds staleness for out-of-band writes like a DB restore.
//
// The state is process-wide (see process-singleton.ts). A plain module-level
// variable could be copied into each route bundle, and then the invalidate call
// from /api/settings would clear only its own copy while every other bundle kept
// serving the old toggle until its TTL ran out.
const FLAG_CACHE_TTL_MS = 10_000;
const flagState = processSingleton("features:flagCache", () => ({
  cache: null as { flags: ResolvedFeatureFlags; expiresAt: number } | null,
  inflight: null as Promise<ResolvedFeatureFlags> | null,
  // Generation counter: a read that was already in flight when invalidate ran
  // holds pre-write rows; without the gen check it would re-populate the cache
  // AFTER the invalidation and serve the stale toggle for a full TTL.
  gen: 0,
}));

const STALE_FLAGS_WARN_KEY = "features:stale-flags";

export function invalidateFeatureFlagCache(): void {
  flagState.gen++;
  flagState.cache = null;
  flagState.inflight = null;
}

function computeFlags(map: Record<string, string>): ResolvedFeatureFlags {
  const out: FeatureFlags = {};
  for (const def of FEATURE_DEFINITIONS) {
    const raw = map[def.key];
    if (raw === "true") out[def.key] = true;
    else if (raw === "false") out[def.key] = false;
    else out[def.key] = def.defaultEnabled;
  }
  // Frozen: the cached map is handed to every caller, and one that wrote into
  // it would change the flags every other request sees.
  return Object.freeze(out) as ResolvedFeatureFlags;
}

/**
 * Read all feature flags (cached ~10s, one query per refresh). Missing rows fall
 * back to the registered default. Pass an already-loaded `cfg` map (from an
 * existing prisma.setting.findMany scan) to bypass the cache and query entirely.
 */
// One read of the flag rows. A failed read serves the last successful one
// (`fresh: false`, never cached): every concurrent caller shares this read, so
// one transient failure (a pool timeout) would fail every page render at once.
// Only a read the admin has not invalidated since: invalidate clears the cache,
// so a toggle is never undone. Never the registered defaults — they could
// re-enable a page or integration an admin turned off.
async function readFlags(): Promise<{ flags: ResolvedFeatureFlags; fresh: boolean }> {
  let rows;
  try {
    rows = await prisma.setting.findMany({ where: { key: { in: [...FEATURE_KEYS] } } });
  } catch (err) {
    const lastGood = flagState.cache;
    if (!lastGood) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    warnOnChange(STALE_FLAGS_WARN_KEY, detail, `[features] flag read failed, serving the last successful read: ${detail}`);
    return { flags: lastGood.flags, fresh: false };
  }
  forgetWarnOnChange(STALE_FLAGS_WARN_KEY);
  return { flags: computeFlags(Object.fromEntries(rows.map((r) => [r.key, r.value]))), fresh: true };
}

/**
 * Read all feature flags (cached ~10s, one query per refresh). Missing rows fall
 * back to the registered default. Pass an already-loaded `cfg` map (from an
 * existing prisma.setting.findMany scan) to bypass the cache and query entirely.
 * The cached map is shared by every caller and frozen: copy it to change it.
 */
export async function getFeatureFlags(cfg?: Record<string, string>): Promise<ResolvedFeatureFlags> {
  if (cfg) return computeFlags(cfg);
  if (flagState.cache && Date.now() < flagState.cache.expiresAt) return flagState.cache.flags;
  if (flagState.inflight) return flagState.inflight;
  const gen = flagState.gen;
  const inflight = (async () => {
    try {
      const { flags, fresh } = await readFlags();
      // Only cache if no invalidation happened while this read was in flight.
      if (fresh && gen === flagState.gen) flagState.cache = { flags, expiresAt: Date.now() + FLAG_CACHE_TTL_MS };
      return flags;
    } finally {
      // Clear only if a later invalidate/read hasn't already replaced the slot.
      if (gen === flagState.gen) flagState.inflight = null;
    }
  })();
  flagState.inflight = inflight;
  return inflight;
}

/**
 * Server-side check for a single feature. Uses getFeatureFlags internally, so
 * callers that already have a flag map should read it directly.
 */
export async function isFeatureEnabled(key: FeatureKey): Promise<boolean> {
  const flags = await getFeatureFlags();
  return flags[key] ?? false;
}

/**
 * Server-side page guard. Throws `notFound()` (i.e. renders the 404 page) if
 * the named feature is disabled. Call at the very top of a page's default
 * export, before any data fetching:
 *
 *   await requireFeature("feature.page.upcoming");
 */
export async function requireFeature(key: FeatureKey): Promise<void> {
  const enabled = await isFeatureEnabled(key);
  if (!enabled) notFound();
}

/** Group definitions by category for rendering. */
export function groupFeaturesByCategory(): Record<FeatureCategory, FeatureDefinition[]> {
  return {
    pages: FEATURE_DEFINITIONS.filter((f) => f.category === "pages"),
    behaviors: FEATURE_DEFINITIONS.filter((f) => f.category === "behaviors"),
    integrations: FEATURE_DEFINITIONS.filter((f) => f.category === "integrations"),
    admin: FEATURE_DEFINITIONS.filter((f) => f.category === "admin"),
  };
}
