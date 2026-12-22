// Unit tests for src/lib/recommendations.ts — the "For You" engine
// (computeRecommendationsForUser, warmRecommendationsCache,
// getUserRecommendations). Pinned here:
//   - cold start (zero seeds) short-circuits before any TMDB call;
//   - only watched:true PlayHistory rows seed the engine;
//   - history seeding reads the last 180 days first, then tops up any unused
//     slots from all-time history (an old binge fills a tail slot but cannot
//     outrank recent watches) — while the exclusion set stays all-time;
//   - scoring = seedTypeWeight × recency(seed age) × count(plays, log-compressed)
//     × position(rank within the seed's suggestion list), summed across every
//     seed that surfaced a candidate (multi-seed corroboration), with watchlist
//     seeds (1.5x) outweighing watch-history seeds (1.0x) at equal recency.
//     Each factor is pinned by a test that fails if it is neutralised: dropping
//     positional decay, dropping recency, or un-compressing the play count all
//     break at least one assertion — the last of those being the bug where a
//     long-ago 40-episode binge outranks something watched two days ago;
//   - the match-strength band is assigned by RANK over the viewer's surviving
//     set (top 10% / top 33%), independently of whether a row carries a reason;
//   - seed SELECTION is recency-first (the last MAX_WATCH_HISTORY_SEEDS titles
//     played), so a heavy series can no longer occupy the slots on play count
//     alone. The stub's
//     groupBy honours args.orderBy for exactly this reason — hardcoding a sort
//     there made the real query's ordering untestable;
//   - candidate languages that barely feature in the weighted pool are
//     de-emphasised toward a floor (never filtered), a substantial second
//     language is untouched, and an unknown language is left alone;
//   - a multi-source ratings prior re-weights the shortlist, TMDB's own score
//     included (its voteCount gate once read a field the prior forgot to pass —
//     the reintroduction mutation is pinned), with an UNRATED-with-audience
//     title strictly neutral, unrated-obscure damped by exactly OBSCURITY_DAMP,
//     and a ratings outage degrading to relevance-only rather than failing the
//     run. The prior is EVIDENCE-WEIGHTED and IMDb-led: IMDb's weight grows
//     with its vote count (comma-formatted OMDB counts included) and the
//     multiplier's strength scales with total evidence — both the votes-ignored
//     and confidence-dropped mutations flip a pinned ordering. Letterboxd, MAL
//     and RT-audience now participate; mdblistScore and rogerEbert stay
//     excluded by pin. Ratings are served from a seeded cache, so no test
//     reaches MDBList or OMDB;
//   - the exclusion set and the read-time drift filter share ONE reader
//     (collectKnownTitleKeys): hidden titles (enum-cased — the lowercase fold
//     is a pinned mutation), open PENDING/APPROVED requests, permanentlyDeclined
//     requests, own DeletionVotes and the admin blacklist are all out at
//     compute AND at read, while AVAILABLE and re-requestable DECLINED stay;
//   - the store holds the whole rated shortlist (300) while at most 200 are
//     served, so a drift exclusion backfills from the reserve at the same
//     render; and a title in both the watchlist and watch history seeds ONCE
//     (history wins);
//   - corroboration is decay-summed strongest-first (CORROBORATION_DECAY),
//     bounding any candidate's amplification at 4x its best contribution —
//     both the neutralised-decay and unsorted-contributions mutations are
//     pinned;
//   - the user's own requests are a third seed pool (REQUEST, weight 1.5,
//     capped 24 newest-first, per-arrInstance rows collapsed newest-wins,
//     every status seeding) — deduped history > watchlist > request, and
//     request seeds never self-fold into the exclusion set, so the kept
//     AVAILABLE/DECLINED classes stay recommendable even while seeding;
//   - a seedless user gets an HONEST fallback shelf from the trending/popular
//     caches: reasonSource TRENDING with null reason ids (the all-four gate
//     stays closed — fabricating them is a pinned mutation), seedCount 0,
//     stored score 0, never a match chip, ordered by trending-position ×
//     quality, exclusions still applied, and a pool outage reads INCONCLUSIVE
//     so yesterday's shelf survives; thin shelves top up the same way with
//     fallback ranked strictly below every real pick;
//   - a settled low-completion bail (watched:false only, cumulative playtime
//     under 35%, last touch 14+ days old) dampens THAT title by ABANDON_DAMP,
//     with the split-watch, fresh-pause and no-runtime guards each pinned by
//     mutation — and the playHistory.groupBy stub honours where.watched, so
//     the abandoned query cannot silently read the seed query's rows;
//   - the exclusion set is wider than the chosen seeds — an unseeded
//     watchlist/watched title is still excluded from suggestions;
//   - warmRecommendationsCache does one $transaction PER eligible user (never
//     one spanning all users) and the active-user cohort excludes
//     deactivated/purged/dormant accounts;
//   - getUserRecommendations re-filters the cache against CURRENT
//     watchlist/watched state at read time (drift since the last cron run),
//     and skips those queries entirely when the cache is empty;
//   - each candidate records WHY it was picked — the strongest seed that
//     surfaced it (not the first one encountered) plus the corroborating seed
//     count — and summarizeRecommendationSeeds counts the distinct seeds behind
//     the SERVED picks per pool, so a row predating those columns degrades to no
//     reason at all.
//
// No DB or network: every Prisma model recommendations.ts touches (directly,
// or transitively via resolveLinkedMediaServerUserIds / getMovieSuggestions /
// getTVSuggestions) is shadowed in-memory (tests/_helpers.mts).
// globalThis.fetch is scripted for TMDB's /similar and /recommendations
// endpoints, and dns/promises.lookup is stubbed so safeFetchTrusted's SSRF
// resolver never issues a real lookup for api.themoviedb.org.
import { test, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { readFileSync } from "node:fs";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32); // prisma.ts pulls in token-crypto
process.env.TMDB_READ_TOKEN = "test-tmdb-token"; // tmdbAuth() reads this directly, no Setting lookup

// Freeze the clock BEFORE the module graph loads (imports below are DYNAMIC —
// static imports would hoist above this): the active-user cutoff and every
// fixture's relative createdAt/startedAt/lastSeenAt read the mocked Date.
const T0 = Date.UTC(2026, 0, 15, 12, 0, 0);
mock.timers.enable({ apis: ["Date"], now: T0 });
const DAY_MS = 24 * 60 * 60 * 1000;

// ── DNS stub (see tests/omdb-quota.test.mts for the rationale) ──────────────
const fakeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;
if ((dns as { lookup: unknown }).lookup !== fakeLookup) {
  throw new Error("could not stub dns.lookup — aborting before a real DNS query can leave the process");
}

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel, shadowPrismaClientMethod } = await import("./_helpers.mts");
const { computeRecommendationsForUser, selectSeedPlan, warmRecommendationsCache, getUserRecommendations, getRecommendationsComputedAt, summarizeRecommendationSeeds, qualityScoreOf, orderReasonSeeds, parseReasonSeeds, storedReasonSeeds, MAX_REASON_SEEDS, SEED_RECENCY_HALF_LIFE_MS, SEED_RECENCY_FLOOR, SEED_COUNT_WEIGHT, MAX_WATCH_HISTORY_SEEDS, mergeHistorySeedRows, tasteFactor, isQuitShow, TASTE_MEH_FACTOR, TASTE_LOVED_FACTOR, QUIT_SHOW_SETTLE_MS, applyCorroboration, applyLanguageProfile, applyAbandonDamp, requiredSeedSources, warmRunProblems } =
  await import("../src/lib/recommendations.ts");
const { invalidateBlacklistCache } = await import("../src/lib/blacklist.ts");
const { invalidateFeatureFlagCache } = await import("../src/lib/features.ts");
const { refreshRecommendationGraph, prewarmSuggestionEdges, judgeSourcePage } = await import("../src/lib/recommendation-graph.ts");
const { getOmdbRatings, isOmdbQuotaLocked } = await import("../src/lib/omdb.ts");
const { __resetTmdbBackoffsForTests } = await import("../src/lib/tmdb.ts");

// ── in-memory tables ─────────────────────────────────────────────────────────
type MT = "MOVIE" | "TV";
interface UserRow {
  id: string;
  plexUserId: string | null;
  jellyfinUserId: string | null;
  deactivatedAt: Date | null;
  purgedAt: Date | null;
  // Per-server view grants (guardrail 35), read by the visibility resolver.
  mediaServerGrants?: unknown;
}
interface AuthSessionRow {
  userId: string;
  lastSeenAt: Date;
}
interface MediaServerUserRow {
  id: string;
  source: string;
  sourceUserId: string;
  userId: string | null;
  manualUserLink?: boolean;
}
interface PlayHistoryRow {
  mediaServerUserId: string;
  tmdbId: number | null;
  mediaType: MT | null;
  watched: boolean;
  startedAt: Date;
  // PlayHistory.title is NOT NULL in the schema; optional here only so the
  // fixtures that predate the reason columns stay readable. Defaulted below.
  title?: string;
  // Playback metrics for the abandoned-play query (watched:false rows).
  playDuration?: number;
  duration?: number;
}
interface WatchlistRow {
  userId: string;
  tmdbId: number;
  mediaType: MT;
  createdAt: Date;
  title?: string;
}
interface UserRecRow {
  id: string;
  userId: string;
  tmdbId: number;
  mediaType: MT;
  title: string;
  overview: string | null;
  posterPath: string | null;
  backdropPath: string | null;
  releaseDate: string | null;
  voteAverage: number;
  score: number;
  rank: number;
  computedAt: Date;
  // Optional so the pre-existing cache fixtures below stay terse; the stub
  // defaults them to null, which is exactly what a row written before the
  // reason columns existed carries.
  reasonTmdbId?: number | null;
  reasonTitle?: string | null;
  reasonMediaType?: MT | null;
  reasonSource?: "WATCH_HISTORY" | "WATCHLIST" | null;
  seedCount?: number;
  reasonSeeds?: unknown;
}

interface HiddenRow { userId: string; tmdbId: number; mediaType: MT; createdAt: Date }
interface RequestRow {
  requestedBy: string;
  tmdbId: number;
  mediaType: MT;
  status: "PENDING" | "APPROVED" | "DECLINED" | "AVAILABLE";
  permanentlyDeclined: boolean;
  // Seed-query columns; defaulted in the stub so exclusion-only fixtures stay terse.
  title?: string;
  createdAt?: Date;
}
interface VoteRow { userId: string; tmdbId: number; mediaType: MT }
interface BlacklistRow { tmdbId: number; mediaType: MT }

let users: UserRow[] = [];
let authSessions: AuthSessionRow[] = [];
let mediaServerUsers: MediaServerUserRow[] = [];
let playHistoryRows: PlayHistoryRow[] = [];
let watchlistRows: WatchlistRow[] = [];
let userRecRows: UserRecRow[] = [];
let hiddenItems: HiddenRow[] = [];
let mediaRequests: RequestRow[] = [];
let deletionVotes: VoteRow[] = [];
let blacklistItems: BlacklistRow[] = [];
let transactionCalls = 0;
// Transactions that actually WROTE UserRecommendation. The graph refresh now
// opens transactions of its own in the same run (it rebuilds the server-wide
// suggestion edges before the per-user fan-out), so a bare transaction count no
// longer isolates the "one transaction PER USER, never one spanning all users"
// pin. Derived from whether the callback increased the userRecommendation
// deleteMany counter, which is what actually distinguishes a per-user write from
// one big one — the graph's own transactions complete before any user pass
// starts, so they can never be miscounted here.
let userRecTransactionCalls = 0;
let userRecDeletes = 0;
let watchlistFindManyCalls = 0;

// ── prisma.user ───────────────────────────────────────────────────────────
shadowPrismaModel(prisma, "user", {
  findUnique: async (args: { where: { id: string } }) => {
    const u = users.find((x) => x.id === args.where.id);
    return u
      ? { plexUserId: u.plexUserId, jellyfinUserId: u.jellyfinUserId, role: "USER", permissions: 0n, mediaServerGrants: u.mediaServerGrants ?? null }
      : null;
  },
  findMany: async (args: {
    where: { deactivatedAt: null; purgedAt: null; authSessions: { some: { lastSeenAt: { gte: Date } } } } | { OR: unknown[] };
  }) => {
    // The co-watch-off cleanup's read of every account with a provider subject.
    if ("OR" in args.where) {
      return users
        .filter((u) => u.plexUserId !== null || u.jellyfinUserId !== null)
        .map((u) => ({ id: u.id, plexUserId: u.plexUserId, jellyfinUserId: u.jellyfinUserId }));
    }
    const cutoff = args.where.authSessions.some.lastSeenAt.gte;
    return users
      .filter((u) => u.deactivatedAt === null && u.purgedAt === null)
      .filter((u) => authSessions.some((s) => s.userId === u.id && s.lastSeenAt.getTime() >= cutoff.getTime()))
      .map((u) => ({ id: u.id }));
  },
});

// ── prisma.mediaServerUser (resolveLinkedMediaServerUserIds) ───────────────
shadowPrismaModel(prisma, "mediaServerUser", {
  findMany: async (args: { where: { OR: Array<{ userId?: string; source?: string; sourceUserId?: string }> } | { id: { in: string[] } } }) => {
    const where = args.where;
    // The co-watch-off cleanup reads identities by id.
    if ("id" in where) {
      return mediaServerUsers
        .filter((m) => where.id.in.includes(m.id))
        .map((m) => ({ id: m.id, userId: m.userId, manualUserLink: m.manualUserLink ?? false, source: m.source, sourceUserId: m.sourceUserId }));
    }
    return mediaServerUsers
      .filter((m) =>
        where.OR.some((cond) =>
          cond.userId !== undefined ? m.userId === cond.userId : m.source === cond.source && m.sourceUserId === cond.sourceUserId,
        ),
      )
      .map((m) => ({ id: m.id }));
  },
});

// ── prisma.playHistory (seed groupBy + exclusion/drift findMany) ──────────
shadowPrismaModel(prisma, "playHistory", {
  groupBy: async (args: {
    // mediaServerUserId is ABSENT on collectGraphSources' read: the graph is
    // server-wide, so it groups every watched title regardless of whose it is.
    where: { mediaServerUserId?: { in: string[] }; watched: boolean; startedAt?: { gte: Date } };
    take: number;
    _sum?: { playDuration?: true };
    _max?: { startedAt?: true; title?: true; duration?: true };
    orderBy?: ({ _count?: { tmdbId: "desc" } } | { _max?: { startedAt: "desc" } })[];
  }) => {
    const ids = args.where.mediaServerUserId ? new Set(args.where.mediaServerUserId.in) : null;
    const cutoff = args.where.startedAt?.gte.getTime();
    // HONOUR where.watched. This stub used to hardcode `p.watched` (truthy),
    // which silently served the watched:FALSE abandoned-play query the same
    // rows as the seed query — the abandoned test would then dampen nothing
    // and the guard branches would be exercised against the wrong data.
    const eligible = playHistoryRows.filter(
      (p) =>
        (ids === null || ids.has(p.mediaServerUserId)) &&
        p.watched === args.where.watched &&
        p.tmdbId != null &&
        p.mediaType != null &&
        (cutoff === undefined || p.startedAt.getTime() >= cutoff),
    );
    // _max.title rides along with _max.startedAt exactly as the real aggregate
    // does — the engine names a seed off it, so a stub that omitted it would
    // silently exercise the "TMDB #<id>" fallback instead of the real path.
    const groups = new Map<
      string,
      { tmdbId: number; mediaType: MT; count: number; max: number; title: string; playSum: number; maxDuration: number | null }
    >();
    for (const r of eligible) {
      const key = `${r.tmdbId}:${r.mediaType}`;
      const title = r.title ?? `Watched ${r.tmdbId}`;
      const g = groups.get(key);
      if (g) {
        g.count++;
        g.playSum += r.playDuration ?? 0;
        if (r.duration != null && (g.maxDuration === null || r.duration > g.maxDuration)) g.maxDuration = r.duration;
        if (r.startedAt.getTime() > g.max) {
          g.max = r.startedAt.getTime();
          g.title = title;
        }
      } else {
        groups.set(key, {
          tmdbId: r.tmdbId as number,
          mediaType: r.mediaType as MT,
          count: 1,
          max: r.startedAt.getTime(),
          title,
          playSum: r.playDuration ?? 0,
          maxDuration: r.duration ?? null,
        });
      }
    }
    // HONOUR args.orderBy rather than assuming one. This stub used to hardcode
    // count-first, which silently made the selection ORDER untestable: a change
    // to the real query's orderBy could not move a single assertion here.
    const comparators = (args.orderBy ?? [{ _count: { tmdbId: "desc" as const } }]).map((clause) =>
      "_count" in clause && clause._count
        ? (a: { count: number }, b: { count: number }) => b.count - a.count
        : (a: { max: number }, b: { max: number }) => b.max - a.max,
    );
    return [...groups.values()]
      .sort((a, b) => {
        for (const cmp of comparators) {
          const d = cmp(a, b);
          if (d !== 0) return d;
        }
        return 0;
      })
      .slice(0, args.take)
      .map((g) => ({
        tmdbId: g.tmdbId,
        mediaType: g.mediaType,
        _count: { tmdbId: g.count },
        // Real groupBy returns only the requested aggregates; serving _sum
        // unconditionally is harmless here because the callers destructure by name.
        _sum: { playDuration: g.playSum },
        _max: { startedAt: new Date(g.max), title: g.title, duration: g.maxDuration },
      }));
  },
  findMany: async (args: { where: { mediaServerUserId: { in: string[] } } }) => {
    const ids = new Set(args.where.mediaServerUserId.in);
    const eligible = playHistoryRows.filter((p) => ids.has(p.mediaServerUserId) && p.watched && p.tmdbId != null && p.mediaType != null);
    const seen = new Set<string>();
    const out: { tmdbId: number; mediaType: MT }[] = [];
    for (const r of eligible) {
      const key = `${r.tmdbId}:${r.mediaType}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ tmdbId: r.tmdbId as number, mediaType: r.mediaType as MT });
    }
    return out;
  },
});

// ── prisma.watchlistItem ────────────────────────────────────────────────────
shadowPrismaModel(prisma, "watchlistItem", {
  // `where` is ABSENT on collectGraphSources' read — the graph seeds from every
  // user's watchlist, not one account's.
  findMany: async (args: { where?: { userId: string }; orderBy?: { createdAt: "desc" }; take?: number }) => {
    watchlistFindManyCalls++;
    let rows = args.where ? watchlistRows.filter((w) => w.userId === args.where!.userId) : [...watchlistRows];
    if (args.orderBy?.createdAt === "desc") rows = [...rows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    if (args.take != null) rows = rows.slice(0, args.take);
    return rows.map((r) => ({
      tmdbId: r.tmdbId,
      mediaType: r.mediaType,
      title: r.title ?? `Listed ${r.tmdbId}`,
      createdAt: r.createdAt,
    }));
  },
});

// ── prisma.userRecommendation (cache read + cron write) ────────────────────
shadowPrismaModel(prisma, "userRecommendation", {
  findMany: async (args: { where: { userId: string }; orderBy?: { rank: "asc" } }) => {
    let rows = userRecRows.filter((r) => r.userId === args.where.userId);
    if (args.orderBy?.rank === "asc") rows = [...rows].sort((a, b) => a.rank - b.rank);
    return rows.map((r) => ({
      ...r,
      reasonTmdbId: r.reasonTmdbId ?? null,
      reasonTitle: r.reasonTitle ?? null,
      reasonMediaType: r.reasonMediaType ?? null,
      reasonSource: r.reasonSource ?? null,
      seedCount: r.seedCount ?? 1,
    }));
  },
  // getRecommendationsComputedAt: newest build time for this user. The seed
  // counts have NO query behind them any more — summarizeRecommendationSeeds is
  // pure over the served items (see its own tests), so there is deliberately no
  // userRecommendation.groupBy stub here: re-adding one would let a regression
  // that reintroduces the table-wide query pass silently.
  aggregate: async (args: { where: { userId: string } }) => {
    const rows = userRecRows.filter((r) => r.userId === args.where.userId);
    const max = rows.reduce<Date | null>(
      (acc, r) => (acc === null || r.computedAt.getTime() > acc.getTime() ? r.computedAt : acc),
      null,
    );
    return { _max: { computedAt: max } };
  },
  deleteMany: async (args: { where: { userId: string } | { OR: Array<{ mediaType: MT; tmdbId: { in: number[] } }> } }) => {
    const where = args.where;
    const before = userRecRows.length;
    if ("OR" in where) {
      // The co-watch-off cleanup: every user's stored picks of these titles.
      userRecRows = userRecRows.filter((r) => !where.OR.some((c) => c.mediaType === r.mediaType && c.tmdbId.in.includes(r.tmdbId)));
      return { count: before - userRecRows.length };
    }
    userRecDeletes++;
    userRecRows = userRecRows.filter((r) => r.userId !== where.userId);
    return { count: before - userRecRows.length };
  },
  createMany: async (args: { data: UserRecRow[] }) => {
    userRecRows.push(...args.data);
    return { count: args.data.length };
  },
});

// batchCreateMany calls tx.createMany directly (not a delegate lookup), and
// warmRecommendationsCache's $transaction callback receives `tx` — shadowing
// $transaction to just invoke the callback with `prisma` itself means
// tx.userRecommendation resolves to the same shadowed delegate above.
shadowPrismaClientMethod(prisma, "$transaction", async (fn: (tx: unknown) => Promise<unknown>) => {
  transactionCalls++;
  const before = userRecDeletes;
  const out = await fn(prisma);
  if (userRecDeletes > before) userRecTransactionCalls++;
  return out;
});

// ── prisma.setting ──────────────────────────────────────────────────────────
// No MDBList/OMDB key configured. Both clients short-circuit on a null key
// (`if (!apiKey) return`), so the quality prior runs on CACHED ratings alone and
// this suite can never reach the network — while still exercising the real
// attachRatingsUnified path rather than a stub of it.
// `omdbKeyConfigured` switches on a key so the OMDB path can actually be
// reached — needed only by the transport-failure test at the bottom of the file.
let omdbKeyConfigured = false;
// The same for MDBList — needed only by the MDBList-storm verdict tests at the
// very end of the file.
let mdblistKeyConfigured = false;
// feature.behavior.forYouCoWatch (guardrail 40c) — OFF unless a test turns it on,
// exactly like a fresh install. Call setCoWatch, which also drops the flag cache.
let coWatchOn = false;
// The media-server registry Settings (plexInstances / jellyfinInstances), read
// by the per-viewer visibility resolver. Empty = no named server, nothing restricted.
const registrySettings = new Map<string, string>();
function setCoWatch(on: boolean): void {
  coWatchOn = on;
  invalidateFeatureFlagCache();
}
shadowPrismaModel(prisma, "setting", {
  findUnique: async (args: { where: { key: string } }) =>
    registrySettings.has(args.where.key) ? { key: args.where.key, value: registrySettings.get(args.where.key) }
    : omdbKeyConfigured && args.where.key === "omdbApiKey" ? { key: "omdbApiKey", value: "test-omdb-key" }
    : mdblistKeyConfigured && args.where.key === "mdblistApiKey" ? { key: "mdblistApiKey", value: "test-mdblist-key" }
    : null,
  findMany: async (args?: { where?: { key?: { in?: string[] } } }) =>
    coWatchOn && args?.where?.key?.in?.includes("feature.behavior.forYouCoWatch")
      ? [{ key: "feature.behavior.forYouCoWatch", value: "true" }]
      : [],
});

// ── exclusion sources (collectKnownTitleKeys) ───────────────────────────────
shadowPrismaModel(prisma, "hiddenItem", {
  findMany: async (args: { where: { userId: string } }) =>
    hiddenItems
      .filter((r) => r.userId === args.where.userId)
      .map((r) => ({ tmdbId: r.tmdbId, mediaType: r.mediaType })),
});
shadowPrismaModel(prisma, "mediaRequest", {
  // THREE query shapes share this delegate, told apart by the where clause:
  //   - collectKnownTitleKeys' exclusion read: requestedBy + (status in [...]
  //     OR permanentlyDeclined) — status-filtered;
  //   - selectSeeds' seed read: requestedBy alone, newest-first with a take —
  //     every status seeds.
  //   - collectGraphSources' server-wide read: no `where` at all.
  findMany: async (args: {
    where?: {
      requestedBy: string;
      OR?: [{ status: { in: string[] } }, { permanentlyDeclined: boolean }];
    };
    orderBy?: { createdAt: "desc" };
    take?: number;
  }) => {
    let rows = args.where ? mediaRequests.filter((r) => r.requestedBy === args.where!.requestedBy) : [...mediaRequests];
    if (args.where?.OR) {
      const or = args.where.OR;
      return rows
        .filter((r) => or[0].status.in.includes(r.status) || r.permanentlyDeclined === or[1].permanentlyDeclined)
        .map((r) => ({ tmdbId: r.tmdbId, mediaType: r.mediaType }));
    }
    if (args.orderBy?.createdAt === "desc") {
      rows = [...rows].sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0));
    }
    if (args.take != null) rows = rows.slice(0, args.take);
    return rows.map((r) => ({
      tmdbId: r.tmdbId,
      mediaType: r.mediaType,
      title: r.title ?? `Requested ${r.tmdbId}`,
      createdAt: r.createdAt ?? new Date(T0),
    }));
  },
});
shadowPrismaModel(prisma, "deletionVote", {
  findMany: async (args: { where: { userId: string } }) =>
    deletionVotes
      .filter((r) => r.userId === args.where.userId)
      .map((r) => ({ tmdbId: r.tmdbId, mediaType: r.mediaType })),
});
// ── prisma.traktWatchedItem (a connected user's imported Trakt history) ──────
type TraktWatchedRow = { userId: string; tmdbId: number; mediaType: MT; title: string; plays: number; lastWatchedAt: Date };
let traktWatchedRows: TraktWatchedRow[] = [];
// Users whose "use my Trakt history" toggle is OFF. The seed and exclusion reads
// must carry the toggle IN their where clause: a reader that drops it is served
// an opted-out user's rows here and fails the opt-out test.
let traktHistoryOff = new Set<string>();
let traktReadTakes: Array<number | undefined> = [];
shadowPrismaModel(prisma, "traktWatchedItem", {
  findMany: async (args: {
    where: { userId: string; user?: { traktConnection?: { is?: { historySeeds?: boolean } } } };
    orderBy?: { lastWatchedAt: "desc" };
    take?: number;
  }) => {
    traktReadTakes.push(args.take);
    const gated = args.where.user?.traktConnection?.is?.historySeeds === true;
    let rows = traktWatchedRows.filter((r) => r.userId === args.where.userId && !(gated && traktHistoryOff.has(r.userId)));
    if (args.orderBy?.lastWatchedAt === "desc") rows = [...rows].sort((a, b) => b.lastWatchedAt.getTime() - a.lastWatchedAt.getTime());
    if (args.take != null) rows = rows.slice(0, args.take);
    return rows.map((r) => ({ tmdbId: r.tmdbId, mediaType: r.mediaType, title: r.title, lastWatchedAt: r.lastWatchedAt, plays: r.plays }));
  },
});
shadowPrismaModel(prisma, "blacklistItem", {
  findMany: async () => blacklistItems.map((r) => ({ tmdbId: r.tmdbId, mediaType: r.mediaType })),
});

// ── guardrail 40c inputs: the servers' own history, Trakt ratings, episodes ──
type ServerWatchedRow = { mediaServerUserId: string; tmdbId: number; mediaType: MT; title: string; plays: number; lastWatchedAt: Date | null; favorite: boolean };
let serverWatchedRows: ServerWatchedRow[] = [];
shadowPrismaModel(prisma, "serverWatchedTitle", {
  findMany: async (args: {
    where: { mediaServerUserId: { in: string[] }; plays?: { gt: number }; favorite?: boolean };
    orderBy?: { lastWatchedAt: { sort: "desc"; nulls: "last" } };
    take?: number;
  }) => {
    const ids = new Set(args.where.mediaServerUserId.in);
    let rows = serverWatchedRows.filter(
      (r) =>
        ids.has(r.mediaServerUserId) &&
        (args.where.plays === undefined || r.plays > args.where.plays.gt) &&
        (args.where.favorite === undefined || r.favorite === args.where.favorite),
    );
    if (args.orderBy) rows = [...rows].sort((a, b) => (b.lastWatchedAt?.getTime() ?? -Infinity) - (a.lastWatchedAt?.getTime() ?? -Infinity));
    if (args.take != null) rows = rows.slice(0, args.take);
    return rows.map((r) => ({ ...r }));
  },
  groupBy: async () => [...new Set(serverWatchedRows.map((r) => r.mediaServerUserId))].map((mediaServerUserId) => ({ mediaServerUserId })),
  deleteMany: async (args: { where: { mediaServerUserId: { in: string[] } } }) => {
    const before = serverWatchedRows.length;
    serverWatchedRows = serverWatchedRows.filter((r) => !args.where.mediaServerUserId.in.includes(r.mediaServerUserId));
    return { count: before - serverWatchedRows.length };
  },
});
let serverWatchCursorIds: string[] = [];
shadowPrismaModel(prisma, "serverWatchCursor", {
  findMany: async () => serverWatchCursorIds.map((mediaServerUserId) => ({ mediaServerUserId })),
  deleteMany: async (args: { where: { mediaServerUserId: { in: string[] } } }) => {
    const before = serverWatchCursorIds.length;
    serverWatchCursorIds = serverWatchCursorIds.filter((id) => !args.where.mediaServerUserId.in.includes(id));
    return { count: before - serverWatchCursorIds.length };
  },
});
type TraktRatingFixture = { userId: string; tmdbId: number; mediaType: MT; title: string; rating: number; ratedAt: Date };
let traktRatingRows: TraktRatingFixture[] = [];
shadowPrismaModel(prisma, "traktRating", {
  // Gated exactly like the history read: the toggle must ride in the where.
  findMany: async (args: { where: { userId: string; user?: { traktConnection?: { is?: { historySeeds?: boolean } } } } }) => {
    const gated = args.where.user?.traktConnection?.is?.historySeeds === true;
    return traktRatingRows
      .filter((r) => r.userId === args.where.userId && !(gated && traktHistoryOff.has(r.userId)))
      .map((r) => ({ tmdbId: r.tmdbId, mediaType: r.mediaType, title: r.title, rating: r.rating, ratedAt: r.ratedAt }));
  },
});
let episodeCacheRows: { source: string; tmdbId: number; seasonNumber: number; episodeNumber: number }[] = [];
shadowPrismaModel(prisma, "tVEpisodeCache", {
  groupBy: async (args: { where: { tmdbId: { in: number[] }; seasonNumber: { gte: number } } }) => {
    const ids = new Set(args.where.tmdbId.in);
    const counts = new Map<string, { tmdbId: number; source: string; n: number }>();
    for (const e of episodeCacheRows) {
      if (!ids.has(e.tmdbId) || e.seasonNumber < args.where.seasonNumber.gte) continue;
      const k = `${e.tmdbId}:${e.source}`;
      const g = counts.get(k) ?? { tmdbId: e.tmdbId, source: e.source, n: 0 };
      g.n++;
      counts.set(k, g);
    }
    return [...counts.values()].map((g) => ({ tmdbId: g.tmdbId, source: g.source, _count: { _all: g.n } }));
  },
});

// ── the SERVER-WIDE recommendation graph (recommendation-graph.ts) ──────────
// TitleSuggestion holds the precomputed edges, RecommendationTitle the per-title
// node (refresh bookkeeping + the quality verdict). Both start empty in every
// test. Most tests go through computeSeeded (below), which runs the REAL graph
// build against the scripted TMDB fetch first. The graph-specific tests seed
// these tables directly to probe a partly-built graph.
interface EdgeRow {
  sourceTmdbId: number;
  sourceMediaType: MT;
  tmdbId: number;
  mediaType: MT;
  position: number;
  title: string;
  overview: string | null;
  posterPath: string | null;
  backdropPath: string | null;
  releaseDate: string | null;
  voteAverage: number;
  voteCount: number;
  originalLanguage: string | null;
}
interface NodeRow {
  tmdbId: number;
  mediaType: MT;
  releaseDate: string | null;
  suggestionsRefreshedAt: Date | null;
  suggestionCount: number;
  quality: number | null;
  evidence: number;
  qualityRatedAt: Date | null;
}
let edgeRows: EdgeRow[] = [];
let nodeRows: NodeRow[] = [];
let libraryRows: { tmdbId: number; mediaType: MT; serverInstance: string }[] = [];

// Seeds one source's edge list plus the node stamp that marks it COVERED — the
// two together are what let readGraphSuggestions answer without a TMDB call, and
// the stamp alone is what distinguishes "TMDB has nothing for this title" from
// "not built yet".
function seedGraph(
  source: { tmdbId: number; mediaType: MT },
  suggestions: { tmdbId: number; mediaType: MT; voteAverage?: number; voteCount?: number; originalLanguage?: string }[],
  refreshedAt: Date = new Date(T0),
): void {
  nodeRows.push({
    tmdbId: source.tmdbId,
    mediaType: source.mediaType,
    releaseDate: null,
    suggestionsRefreshedAt: refreshedAt,
    suggestionCount: suggestions.length,
    quality: null,
    evidence: 0,
    qualityRatedAt: null,
  });
  suggestions.forEach((sug, position) => {
    edgeRows.push({
      sourceTmdbId: source.tmdbId,
      sourceMediaType: source.mediaType,
      tmdbId: sug.tmdbId,
      mediaType: sug.mediaType,
      position,
      title: sug.mediaType === "MOVIE" ? `Movie ${sug.tmdbId}` : `Show ${sug.tmdbId}`,
      overview: `overview ${sug.tmdbId}`,
      posterPath: `/poster${sug.tmdbId}.jpg`,
      backdropPath: `/backdrop${sug.tmdbId}.jpg`,
      releaseDate: "2020-01-01",
      voteAverage: sug.voteAverage ?? 7,
      voteCount: sug.voteCount ?? 0,
      originalLanguage: sug.originalLanguage ?? null,
    });
  });
}

// Stores a precomputed verdict for a candidate. `quality: null` with a stamped
// qualityRatedAt is the "asked, nobody answered" state the obscurity damp reads.
function seedVerdict(tmdbId: number, mediaType: MT, quality: number | null, evidence: number): void {
  const existing = nodeRows.find((n) => n.tmdbId === tmdbId && n.mediaType === mediaType);
  if (existing) {
    existing.quality = quality;
    existing.evidence = evidence;
    existing.qualityRatedAt = new Date(T0);
    return;
  }
  nodeRows.push({
    tmdbId,
    mediaType,
    releaseDate: null,
    suggestionsRefreshedAt: null,
    suggestionCount: 0,
    quality,
    evidence,
    qualityRatedAt: new Date(T0),
  });
}

type KeyPair = { tmdbId: number; mediaType: MT };
const matchesAny = (row: KeyPair, or: KeyPair[]) =>
  or.some((c) => c.tmdbId === row.tmdbId && c.mediaType === row.mediaType);

let edgeFindManyCalls = 0;
shadowPrismaModel(prisma, "titleSuggestion", {
  // Counted: the whole point of the edge table is ONE read for every seed a user
  // holds, in place of one cache read per seed.
  findMany: async (args: { where: { OR: { sourceTmdbId: number; sourceMediaType: MT }[] } }) => (
    edgeFindManyCalls++,
    edgeRows.filter((e) =>
      args.where.OR.some((c) => c.sourceTmdbId === e.sourceTmdbId && c.sourceMediaType === e.sourceMediaType),
    )
  ),
  groupBy: async (args: { where: { OR: { sourceTmdbId: number; sourceMediaType: MT }[] } }) => {
    const seen = new Set<string>();
    const out: KeyPair[] = [];
    for (const e of edgeRows) {
      if (!args.where.OR.some((c) => c.sourceTmdbId === e.sourceTmdbId && c.sourceMediaType === e.sourceMediaType)) continue;
      const k = `${e.tmdbId}:${e.mediaType}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ tmdbId: e.tmdbId, mediaType: e.mediaType });
    }
    return out;
  },
  deleteMany: async (args: { where: { OR: { sourceTmdbId: number; sourceMediaType: MT }[] } }) => {
    const before = edgeRows.length;
    edgeRows = edgeRows.filter(
      (e) => !args.where.OR.some((c) => c.sourceTmdbId === e.sourceTmdbId && c.sourceMediaType === e.sourceMediaType),
    );
    return { count: before - edgeRows.length };
  },
  createMany: async (args: { data: EdgeRow[] }) => {
    for (const row of args.data) assertFitsEdgeColumns(row);
    edgeRows.push(...args.data);
    return { count: args.data.length };
  },
});

// Postgres refuses a value wider than its VarChar column, which fails the whole
// INSERT (and with it the page's transaction). The stubs refuse it the same way,
// so an unclamped write fails here exactly as it would against the database.
function tooLong(value: string | null | undefined, max: number): boolean {
  return typeof value === "string" && Array.from(value).length > max;
}
function assertFitsEdgeColumns(row: { title: string; posterPath: string | null; backdropPath: string | null; releaseDate: string | null; originalLanguage: string | null }): void {
  if (tooLong(row.title, 500) || tooLong(row.posterPath, 500) || tooLong(row.backdropPath, 500) || tooLong(row.releaseDate, 16) || tooLong(row.originalLanguage, 16)) {
    throw new Error("value too long for type character varying");
  }
}

// The server's co-watch edges (guardrail 40c) — same row shape as an edge, plus
// the viewer count.
let coWatchRows: (EdgeRow & { viewers: number })[] = [];
let coWatchDeletes = 0;
let coWatchReads = 0;
shadowPrismaModel(prisma, "coWatchSuggestion", {
  findMany: async (args: { where: { OR: { sourceTmdbId: number; sourceMediaType: MT }[] } }) => (
    coWatchReads++,
    coWatchRows.filter((e) => args.where.OR.some((c) => c.sourceTmdbId === e.sourceTmdbId && c.sourceMediaType === e.sourceMediaType))
  ),
  groupBy: async (args: { where?: { OR: { sourceTmdbId: number; sourceMediaType: MT }[] } }) => {
    const seen = new Set<string>();
    const out: KeyPair[] = [];
    for (const e of coWatchRows) {
      // No where: every target (the co-watch-off cleanup).
      if (args.where && !args.where.OR.some((c) => c.sourceTmdbId === e.sourceTmdbId && c.sourceMediaType === e.sourceMediaType)) continue;
      const k = `${e.tmdbId}:${e.mediaType}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ tmdbId: e.tmdbId, mediaType: e.mediaType });
    }
    return out;
  },
  deleteMany: async () => {
    coWatchDeletes++;
    const n = coWatchRows.length;
    coWatchRows = [];
    return { count: n };
  },
  createMany: async (args: { data: (EdgeRow & { viewers: number })[] }) => {
    for (const row of args.data) assertFitsEdgeColumns(row);
    coWatchRows.push(...args.data);
    return { count: args.data.length };
  },
});

function seedCoWatch(
  source: { tmdbId: number; mediaType: MT },
  targets: { tmdbId: number; mediaType: MT; title?: string }[],
): void {
  targets.forEach((t, position) => {
    coWatchRows.push({
      sourceTmdbId: source.tmdbId,
      sourceMediaType: source.mediaType,
      tmdbId: t.tmdbId,
      mediaType: t.mediaType,
      position,
      viewers: 3,
      title: t.title ?? `CoWatched ${t.tmdbId}`,
      overview: null,
      posterPath: null,
      backdropPath: null,
      releaseDate: null,
      voteAverage: 7,
      voteCount: 500,
      originalLanguage: "en",
    });
  });
}

shadowPrismaModel(prisma, "recommendationTitle", {
  // Three query shapes share this delegate, discriminated by the where clause:
  //   - readGraphSuggestions' covered-source probe (OR of keys + a non-null
  //     suggestionsRefreshedAt);
  //   - readTitleQuality / the refresh triage (OR of keys, no extra predicate);
  //   - refreshQualityVerdicts' stale scan (OR over qualityRatedAt).
  findMany: async (args: {
    where: {
      OR?: (KeyPair | { qualityRatedAt: null | { lt: Date } })[];
      suggestionsRefreshedAt?: { not: null };
    };
    orderBy?: { suggestionsRefreshedAt?: "asc" };
    take?: number;
  }) => {
    const or = args.where.OR;
    // sweepOrphanSources' scan: every BUILT source, no key filter at all. The
    // order is honoured (oldest stamp first) because WHICH slice a capped take
    // returns is the point of it.
    if (or === undefined) {
      let rows = nodeRows.filter((n) => n.suggestionsRefreshedAt !== null);
      if (args.orderBy?.suggestionsRefreshedAt === "asc") {
        rows = [...rows].sort((a, b) => a.suggestionsRefreshedAt!.getTime() - b.suggestionsRefreshedAt!.getTime());
      }
      return args.take != null ? rows.slice(0, args.take) : rows;
    }
    if (or.length > 0 && "qualityRatedAt" in or[0]) {
      const staleBefore = or
        .map((c) => ("qualityRatedAt" in c && c.qualityRatedAt !== null ? c.qualityRatedAt.lt : null))
        .find((d): d is Date => d instanceof Date);
      let rows = nodeRows.filter(
        (n) => n.qualityRatedAt === null || (staleBefore != null && n.qualityRatedAt.getTime() < staleBefore.getTime()),
      );
      rows = [...rows].sort((a, b) => (a.qualityRatedAt?.getTime() ?? -1) - (b.qualityRatedAt?.getTime() ?? -1));
      if (args.take != null) rows = rows.slice(0, args.take);
      return rows;
    }
    const keys = or as KeyPair[];
    return nodeRows.filter(
      (n) =>
        matchesAny(n, keys) &&
        (args.where.suggestionsRefreshedAt === undefined || n.suggestionsRefreshedAt !== null),
    );
  },
  count: async (args: { where: { OR: KeyPair[]; suggestionsRefreshedAt?: { not: null } } }) =>
    nodeRows.filter(
      (n) =>
        matchesAny(n, args.where.OR) &&
        (args.where.suggestionsRefreshedAt === undefined || n.suggestionsRefreshedAt !== null),
    ).length,
  groupBy: async () => [],
  createMany: async (args: { data: { tmdbId: number; mediaType: MT; releaseDate: string | null }[] }) => {
    if (args.data.some((row) => tooLong(row.releaseDate, 16))) throw new Error("value too long for type character varying");
    let count = 0;
    for (const row of args.data) {
      if (nodeRows.some((n) => n.tmdbId === row.tmdbId && n.mediaType === row.mediaType)) continue;
      nodeRows.push({
        tmdbId: row.tmdbId,
        mediaType: row.mediaType,
        releaseDate: row.releaseDate ?? null,
        suggestionsRefreshedAt: null,
        suggestionCount: 0,
        quality: null,
        evidence: 0,
        qualityRatedAt: null,
      });
      count++;
    }
    return { count };
  },
  upsert: async (args: {
    where: { tmdbId_mediaType: KeyPair };
    create: Partial<NodeRow> & KeyPair;
    update: Partial<NodeRow>;
  }) => {
    const k = args.where.tmdbId_mediaType;
    const existing = nodeRows.find((n) => n.tmdbId === k.tmdbId && n.mediaType === k.mediaType);
    if (existing) {
      Object.assign(existing, args.update);
      return existing;
    }
    const row: NodeRow = {
      releaseDate: null,
      suggestionsRefreshedAt: null,
      suggestionCount: 0,
      quality: null,
      evidence: 0,
      qualityRatedAt: null,
      ...args.create,
      tmdbId: k.tmdbId,
      mediaType: k.mediaType,
    };
    nodeRows.push(row);
    return row;
  },
  updateMany: async (args: { where: { OR: KeyPair[] }; data: Partial<NodeRow> }) => {
    let count = 0;
    for (const n of nodeRows) {
      if (!matchesAny(n, args.where.OR)) continue;
      Object.assign(n, args.data);
      count++;
    }
    return { count };
  },
  update: async (args: { where: { tmdbId_mediaType: KeyPair }; data: Partial<NodeRow> }) => {
    const k = args.where.tmdbId_mediaType;
    const existing = nodeRows.find((n) => n.tmdbId === k.tmdbId && n.mediaType === k.mediaType);
    if (!existing) throw new Error("RecommendationTitle row not found");
    Object.assign(existing, args.data);
    return existing;
  },
});

// collectAllLibraryItems walks both library tables; one shared row set is enough
// here (the helper dedupes across sources anyway).
let libraryThrows = false;
// The visibility resolver's holdings reads (titlesHiddenFromViewer): keyed by
// title, filtered by serverInstance IN / NOT IN. Kept apart from libraryRows so
// a title placed here never becomes a graph source.
let visibilityLibraryRows: { tmdbId: number; mediaType: MT; serverInstance: string }[] = [];
type InstanceFilter = { in?: string[]; notIn?: string[] };
const libraryFindMany = async (args: {
  where: { mediaType: MT; OR?: Array<{ mediaType: MT; tmdbId: { in: number[] } }>; serverInstance?: InstanceFilter };
  take: number;
}) => {
  const instance = args.where.serverInstance;
  if (instance) {
    return visibilityLibraryRows
      .filter((r) => args.where.OR?.some((c) => c.mediaType === r.mediaType && c.tmdbId.in.includes(r.tmdbId)))
      .filter((r) => (instance.in ? instance.in.includes(r.serverInstance) : !instance.notIn?.includes(r.serverInstance)))
      .map((r) => ({ tmdbId: r.tmdbId, mediaType: r.mediaType }));
  }
  // The cheapest way to make refreshRecommendationGraph throw outright:
  // collectGraphSources walks the library, and nothing above it catches.
  if (libraryThrows) throw new Error("library read failed");
  // A follow-up page (bounded after the last key) is always empty here.
  return args.where.OR !== undefined ? [] : libraryRows.filter((r) => r.mediaType === args.where.mediaType).slice(0, args.take);
};
shadowPrismaModel(prisma, "plexLibraryItem", { findMany: libraryFindMany });
shadowPrismaModel(prisma, "jellyfinLibraryItem", { findMany: async () => [] });

// ── tmdbCache ───────────────────────────────────────────────────────────────
// findUnique serves only the list rows a test seeded in listCacheRows (every
// other key misses — suggestion-cache correctness is tmdb.ts's concern, not this
// file's). findMany serves the ratings rows, because it is
// what readCachedRatings reads: seeding `ratingRows` lets the quality prior be
// driven deterministically with zero network — MDBList/OMDB are only consulted
// for keys the cache misses, and here it never misses for a seeded title.
let ratingRows: { key: string; data: string; expiresAt: Date }[] = [];
let ratingsCacheReads = 0;
// Warm list rows for the cold-start fallback (trending:week / movies:popular /
// tv:popular). Empty in most tests, so getTrending & co fetch through the
// scripted TMDB mock (which answers unknown paths with empty pages) and the
// fallback pool reads as UNAVAILABLE — the pre-fallback status quo.
let listCacheRows = new Map<string, unknown>();
shadowPrismaModel(prisma, "tmdbCache", {
  findUnique: async (args: { where: { key: string } }) => {
    const seeded = listCacheRows.get(args.where.key);
    if (seeded === undefined) return null;
    return { key: args.where.key, data: JSON.stringify(seeded), cachedAt: new Date(T0), expiresAt: new Date(T0 + 7 * DAY_MS) };
  },
  findMany: async (args: { where: { key: { in: string[] } } }) => {
    // Counted: this is the ratings cache read, i.e. the per-user ratings query
    // the precomputed verdicts exist to remove. A test that seeds a verdict for
    // every candidate asserts this stays at zero.
    ratingsCacheReads++;
    const wanted = new Set(args.where.key.in);
    return ratingRows.filter((r) => wanted.has(r.key));
  },
  // Writes PERSIST, so a cache warmed inside a test is warm for the rest of it.
  // That is what makes the fallback pool's warm-then-read guarantee observable:
  // refreshRecommendationGraph reads trending/popular (filling these rows), and
  // the compute path's own read then has to be a hit rather than a fetch.
  upsert: async (args: { where: { key: string }; create?: { data?: string }; update?: { data?: string } }) => {
    const raw = args.create?.data ?? args.update?.data;
    if (typeof raw === "string") {
      try {
        listCacheRows.set(args.where.key, JSON.parse(raw));
      } catch {
        // not a shape this stub serves back; the write is simply dropped
      }
    }
    return {};
  },
  deleteMany: async () => ({ count: 0 }),
});

// Writes an MDBList-shaped ratings row for a title, fresh (never stale) so
// attachRatingsUnified serves it without attempting a revalidation fetch.
function seedRatings(
  tmdbId: number,
  mediaType: "movie" | "tv",
  ratings: Record<string, unknown>,
): void {
  ratingRows.push({
    key: `mdblist:tmdb:${mediaType}:${tmdbId}`,
    data: JSON.stringify(ratings),
    expiresAt: new Date(T0 + 7 * DAY_MS),
  });
}

// ── scripted TMDB fetch ──────────────────────────────────────────────────────
// Keyed by "movie:<id>" / "tv:<id>"; the same result set answers BOTH /similar
// and /recommendations for that seed (getMovieSuggestions/getTVSuggestions
// already dedupe the two responses by id, so duplicating content across them
// doesn't double-count).
const suggestionsFor = new Map<string, RawFixture[]>();
interface RawFixture {
  id: number;
  title?: string;
  name?: string;
  overview?: string;
  poster_path?: string;
  backdrop_path?: string;
  release_date?: string;
  first_air_date?: string;
  vote_average?: number;
  vote_count?: number;
  // Present on TMDB's real list payloads, which is why the language profile
  // costs no extra request — normalizeMovie/normalizeTV carry it straight
  // through onto the suggestion items.
  original_language?: string;
  // /trending/all/week is a MIXED list — normalizeTrending discriminates on
  // this, and an entry without it is dropped (which would leave the pool empty,
  // and an empty pool is never cached).
  media_type?: "movie" | "tv";
}
function movieItem(id: number): RawFixture {
  return {
    id,
    title: `Movie ${id}`,
    overview: `overview ${id}`,
    poster_path: `/poster${id}.jpg`,
    backdrop_path: `/backdrop${id}.jpg`,
    release_date: "2020-01-01",
    vote_average: 7,
  };
}
function tvItem(id: number): RawFixture {
  return {
    id,
    name: `Show ${id}`,
    overview: `overview ${id}`,
    poster_path: `/poster${id}.jpg`,
    backdrop_path: `/backdrop${id}.jpg`,
    first_air_date: "2020-01-01",
    vote_average: 7,
  };
}

// Trending/popular payloads, by path suffix. Separate from suggestionsFor
// because these are LIST endpoints with no seed id in the path.
const listFixtures = new Map<string, RawFixture[]>();

const fetchCalls: string[] = [];
// Simulates TMDB being unreachable. A network failure rejects inside the
// suggestions loader, which the graph reads as a FAILED source (never stamped);
// the rails still get an empty list from getMovieSuggestions/getTVSuggestions.
let tmdbOutage = false;
// An outage that ends partway through a run: the next N suggestion requests
// fail, then TMDB answers again.
let tmdbSuggestionFailures = 0;
// Sources ("movie:<id>") whose /similar and /recommendations always fail.
const failingSuggestionSources = new Set<string>();
// Titles TMDB answers 404 for (a deleted or merged id).
const missingSuggestionSources = new Set<string>();
let omdbTimesOut = false;
// MDBList (only reachable once mdblistKeyConfigured is set): "timeout" throws
// the shape safe-fetch turns into SafeFetchError("timeout"); "answer" replies
// to a batch POST with a row per requested id that carries no ratings.
let mdblistReply: "timeout" | "answer" | "refused" = "answer";
let mdblistCalls = 0;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  fetchCalls.push(url.pathname);
  if (omdbTimesOut && url.hostname === "www.omdbapi.com") {
    // The shape safe-fetch discriminates on to raise SafeFetchError("timeout").
    const err = new Error("The operation was aborted due to timeout");
    err.name = "TimeoutError";
    throw err;
  }
  if (url.hostname === "api.mdblist.com") {
    mdblistCalls++;
    if (mdblistReply === "timeout") {
      const err = new Error("The operation was aborted due to timeout");
      err.name = "TimeoutError";
      throw err;
    }
    if (mdblistReply === "refused") {
      return new Response(JSON.stringify({ error: "Invalid API key!" }), { status: 403, headers: { "content-type": "application/json" } });
    }
    const ids = init?.body ? (JSON.parse(String(init.body)) as { ids: number[] }).ids : [];
    return new Response(JSON.stringify(ids.map((id) => ({ tmdb_id: id, ratings: [] }))), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  if (tmdbOutage) throw new TypeError("fetch failed");
  if (tmdbSuggestionFailures > 0 && /\/(similar|recommendations)$/.test(url.pathname)) {
    tmdbSuggestionFailures--;
    throw new TypeError("fetch failed");
  }
  const failing = url.pathname.match(/\/(movie|tv)\/(\d+)\/(similar|recommendations)$/);
  if (failing && failingSuggestionSources.has(`${failing[1]}:${failing[2]}`)) throw new TypeError("fetch failed");
  if (failing && missingSuggestionSources.has(`${failing[1]}:${failing[2]}`)) {
    return new Response(JSON.stringify({ status_message: "not found" }), { status: 404, headers: { "content-type": "application/json" } });
  }
  // Not anchored to the start: TMDB's real paths carry a version prefix
  // (/3/movie/{id}/similar) — match the suffix shape regardless of it.
  const listed = [...listFixtures.entries()].find(([path]) => url.pathname.endsWith(path));
  const match = url.pathname.match(/\/(movie|tv)\/(\d+)\/(similar|recommendations)$/);
  const items = match ? (suggestionsFor.get(`${match[1]}:${match[2]}`) ?? []) : (listed?.[1] ?? []);
  return new Response(JSON.stringify({ page: 1, results: items, total_pages: 1, total_results: items.length }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}) as typeof fetch;

// ── seed-weight derivation ───────────────────────────────────────────────────
// Every expected score below is COMPUTED from the engine's own constants rather
// than frozen as a literal. The literals were correct but they pinned the
// CONSTANT, not the mechanism: a deliberate half-life change (180d -> 400d) broke
// thirteen tests that had no opinion about the half-life at all, and the only
// way to fix them was to paste in new magic numbers — which is how a pin quietly
// stops testing anything. These derivations still fail if recency, count,
// position or the damp is dropped, which is what they exist for.
//
// Mirrors recencyFactor / countFactor / positionFactor in recommendations.ts.
const recency = (days: number) =>
  SEED_RECENCY_FLOOR + (1 - SEED_RECENCY_FLOOR) * Math.pow(0.5, (days * DAY_MS) / SEED_RECENCY_HALF_LIFE_MS);
const countF = (plays: number) => 1 + SEED_COUNT_WEIGHT * Math.log10(Math.max(1, plays));
const positionF = (i: number) => 1 / (1 + i / 10);
const OBSCURITY = 0.9;

// Policy bound, so a value drifting to "never fades" or "fades instantly" still
// fails even though every derivation above would follow it.
test("seed recency policy: the half-life stays within a defensible band", () => {
  const days = SEED_RECENCY_HALF_LIFE_MS / DAY_MS;
  assert.ok(days >= 90 && days <= 730, `half-life must stay within 3-24 months, got ${days}d`);
  assert.ok(SEED_RECENCY_FLOOR > 0 && SEED_RECENCY_FLOOR < 0.5, "the floor must keep old taste alive without flattening recency");
  assert.ok(recency(0) === 1, "a watch today is worth exactly 1.0");
  assert.ok(recency(3650) > SEED_RECENCY_FLOOR, "the floor is approached, never crossed");
});

// Same shape, for the two knobs the "deeper history, weigh episodes more" change
// moved. Both are policy, so both need a band a derivation cannot follow.
test("seed depth policy: episode depth counts, but stays under the crossover that would swallow recency", () => {
  assert.ok(SEED_COUNT_WEIGHT > 0, "depth must count for something — at 0 a 60-episode show equals a single watch");
  // Depth and recency MULTIPLY, so enough depth offsets any age. Past ~0.45 the
  // crossover (how stale a 40-episode binge must get before a watch from today
  // outranks it) passes the 500-day fixture in "scoring: a fresh single watch
  // outweighs an old binge" and that pin starts failing. Guard the boundary
  // here so the failure arrives as this named policy test rather than as a
  // confusing ordering assertion two hundred lines away.
  assert.ok(SEED_COUNT_WEIGHT <= 0.45, `past 0.45 an old binge outranks fresh taste, got ${SEED_COUNT_WEIGHT}`);
  assert.equal(countF(1), 1, "a single play is the unit — never a penalty");
  assert.ok(countF(10) < countF(60), "more episodes played is always more weight");
  // log-compressed, not linear: 60x the rows must not be anywhere near 60x the
  // weight. That compression is what stops per-episode rows owning the shelf.
  assert.ok(countF(60) < 3, `depth must stay compressed, got ${countF(60)}x for 60 plays`);
});

test("seed depth policy: a 60-episode show is worth MATERIALLY more than a single watch", () => {
  // The pin for the actual ask. At the previous 0.3 coefficient a show someone
  // had put sixty episodes into earned 1.53x a title they saw once, which is
  // close enough to nothing that heavy shows barely moved the shelf; 0.4 makes
  // it 1.71x. Reverting the coefficient fails HERE, by name.
  assert.ok(
    countF(60) / countF(1) >= 1.6,
    `sixty episodes must be worth >=1.6x one watch, got ${(countF(60) / countF(1)).toFixed(3)}x`,
  );
});

test("seed cap policy: history seeds stay deep enough to matter and bounded enough to build", () => {
  // Deep: at the original 20 the engine saw a sliver of a real library.
  // Bounded: every seed joins the REQUIRED set, which refreshRecommendationGraph
  // builds uncapped, against MAX_REQUIRED_SOURCES (50k, a wall-clock bound).
  // 300 + 24 watchlist + 24 request = 348/user, which binds at ~144
  // zero-overlap active users — see the constant's own comment.
  assert.ok(
    MAX_WATCH_HISTORY_SEEDS >= 100 && MAX_WATCH_HISTORY_SEEDS <= 1000,
    `history seed cap must stay within 100-1000 titles, got ${MAX_WATCH_HISTORY_SEEDS}`,
  );
});

// ── shared fixtures ──────────────────────────────────────────────────────────
function daysAgo(n: number): Date {
  return new Date(T0 - n * DAY_MS);
}

// Runs a compute the way the CRON runs one, which since the fallback was removed
// is the only way it is ever run for real: select the user's seeds, build the
// graph for exactly that union, then compute against it. The engine has no live
// path — a seed the graph cannot answer for contributes nothing — so a test that
// skipped the build would be testing an unbuilt graph, not the engine.
//
// Deliberately the REAL refresh rather than a hand-seeded fixture: it keeps the
// scripted-TMDB fixtures every test below is written around, and it means each
// of them also exercises the build-then-read contract end to end. Tests that
// want to probe an incompletely-built graph seed edgeRows/nodeRows directly and
// call computeRecommendationsForUser themselves.
async function computeSeeded(userId: string) {
  const plan = await selectSeedPlan(userId);
  await refreshRecommendationGraph({
    required: plan.seeds.map((s) => ({ tmdbId: s.tmdbId, mediaType: s.mediaType })),
  });
  return computeRecommendationsForUser(userId, plan);
}

beforeEach(() => {
  users = [];
  authSessions = [];
  mediaServerUsers = [];
  playHistoryRows = [];
  watchlistRows = [];
  userRecRows = [];
  hiddenItems = [];
  listCacheRows = new Map();
  mediaRequests = [];
  deletionVotes = [];
  blacklistItems = [];
  traktWatchedRows = [];
  traktHistoryOff = new Set();
  traktReadTakes = [];
  serverWatchedRows = [];
  serverWatchCursorIds = [];
  traktRatingRows = [];
  episodeCacheRows = [];
  coWatchRows = [];
  coWatchDeletes = 0;
  coWatchReads = 0;
  registrySettings.clear();
  visibilityLibraryRows = [];
  setCoWatch(false);
  // blacklist.ts caches its resolved set module-globally for 30s — without this
  // a test's blacklist rows leak into every later test in the file.
  invalidateBlacklistCache();
  suggestionsFor.clear();
  listFixtures.clear();
  // A test that takes TMDB down leaves tmdb.ts's process-wide list backoff set
  // (the frozen clock never lets it lapse); the next test starts clean.
  __resetTmdbBackoffsForTests();
  ratingRows = [];
  fetchCalls.length = 0;
  tmdbOutage = false;
  tmdbSuggestionFailures = 0;
  failingSuggestionSources.clear();
  missingSuggestionSources.clear();
  transactionCalls = 0;
  userRecTransactionCalls = 0;
  userRecDeletes = 0;
  watchlistFindManyCalls = 0;
  edgeRows = [];
  nodeRows = [];
  libraryRows = [];
  ratingsCacheReads = 0;
  edgeFindManyCalls = 0;
  libraryThrows = false;
});

// ── cold start ───────────────────────────────────────────────────────────────

test("TV seeds route through getTVSuggestions and round-trip the Prisma MediaType enum correctly", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [{ mediaServerUserId: "msu1", tmdbId: 40, mediaType: "TV", watched: true, startedAt: daysAgo(1) }];
  suggestionsFor.set("tv:40", [tvItem(900)]);

  const result = await computeSeeded("u1");
  assert.deepEqual(result.candidates.map((c) => ({ tmdbId: c.tmdbId, mediaType: c.mediaType })), [{ tmdbId: 900, mediaType: "TV" }]);
  assert.ok(fetchCalls.some((p) => p.endsWith("/tv/40/similar") || p.endsWith("/tv/40/recommendations")));
});

test("cold start with the fallback pool UNAVAILABLE: empty and INCONCLUSIVE — yesterday's shelf survives the outage", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  // No list caches seeded and the scripted fetch answers trending/popular with
  // empty pages — the pool reads as unavailable. Before the fallback existed
  // this was a CONCLUSIVE empty; now conclusive=false, so a transient TMDB
  // outage can no longer wipe a cold-start user's previous (fallback) shelf.
  const result = await computeSeeded("u1");
  assert.deepEqual(result.candidates, []);
  assert.equal(result.conclusive, false);
  // No seed fan-out happened — only the fallback pool reads.
  assert.ok(!fetchCalls.some((pth) => /\/(similar|recommendations)$/.test(pth)), "no suggestion fetches without seeds");
});

// ── seed selection ───────────────────────────────────────────────────────────

test("only watched:true rows seed the engine — a merely-sampled (watched:false) title never becomes a seed", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1) },
    { mediaServerUserId: "msu1", tmdbId: 99, mediaType: "MOVIE", watched: false, startedAt: daysAgo(0) },
  ];
  suggestionsFor.set("movie:10", [movieItem(500)]);
  suggestionsFor.set("movie:99", [movieItem(600)]); // must never be fetched — 99 isn't a seed

  const result = await computeSeeded("u1");
  assert.deepEqual(result.candidates.map((c) => c.tmdbId), [500]);
  assert.ok(!fetchCalls.some((p) => p.startsWith("/movie/99/")), "watched:false row must not become a seed");
});

test("seed recency window: an old episode binge outside 180 days seeds BEHIND the recent watch (top-up), never past it, and stays EXCLUDED", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [
    // A three-row "binge" 400 days ago — unwindowed it would outrank the recent
    // watch on count and take seed index 0 (the highest weight). With the
    // windowed-first + all-time top-up, it still seeds (busy users with sparse
    // recent history must not lose their pool) but only in a TAIL slot: the
    // recent watch keeps index 0 and the higher weight.
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "TV", watched: true, startedAt: daysAgo(400) },
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "TV", watched: true, startedAt: daysAgo(401) },
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "TV", watched: true, startedAt: daysAgo(402) },
    { mediaServerUserId: "msu1", tmdbId: 20, mediaType: "TV", watched: true, startedAt: daysAgo(2) },
  ];
  // Distinct suggestions per seed prove the ordering: 222 (from the recent
  // watch's higher-weight slot) must rank ahead of 111 (from the binge's tail
  // slot). The old watch itself must still be excluded (exclusion is all-time)
  // — 10 arriving as a suggestion must not surface.
  suggestionsFor.set("tv:10", [tvItem(111)]);
  suggestionsFor.set("tv:20", [tvItem(222), tvItem(10)]);

  const result = await computeSeeded("u1");

  assert.deepEqual(
    result.candidates.map((c) => c.tmdbId),
    [222, 111],
    "the recent watch's suggestion must outrank the topped-up binge's",
  );
  assert.ok(fetchCalls.some((p) => p.includes("/tv/10/")), "the beyond-window title tops up the unused seed slots");
});

test("windowed-first top-up: a busy user's few recent watches keep the TOP slots while old favorites fill the tail", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [
    // Old favorite watched 3× (all-time count winner) vs one recent watch.
    { mediaServerUserId: "msu1", tmdbId: 50, mediaType: "MOVIE", watched: true, startedAt: daysAgo(300) },
    { mediaServerUserId: "msu1", tmdbId: 50, mediaType: "MOVIE", watched: true, startedAt: daysAgo(301) },
    { mediaServerUserId: "msu1", tmdbId: 50, mediaType: "MOVIE", watched: true, startedAt: daysAgo(302) },
    { mediaServerUserId: "msu1", tmdbId: 60, mediaType: "MOVIE", watched: true, startedAt: daysAgo(3) },
  ];
  suggestionsFor.set("movie:50", [movieItem(555)]);
  suggestionsFor.set("movie:60", [movieItem(666)]);

  const result = await computeSeeded("u1");

  // Both seed — but the recent watch is weighted on its OWN age, so it wins
  // despite the old favorite having 3x the plays. This is the case the scoring
  // rework is for: under the previous list-position taper the count-ordered
  // binge took slot 0 and outranked a watch from three days ago.
  assert.deepEqual(
    result.candidates.map((c) => c.tmdbId),
    [666, 555],
    "recent taste ranks first; the topped-up old favorite trails",
  );
  // Seed dedup across the two groupings: 60 sits in BOTH the windowed and the
  // all-time result, so a missing dedup would seed it twice and double 666's
  // score. Derivations (see the scoring block in recommendations.ts) — the
  // trailing ×0.9 is OBSCURITY_DAMP: these fixtures carry vote_count 0 and no
  // seeded ratings, so every candidate here is unrated-obscure:
  //   666 = 1.0 × recency(3d)   × count(1) × position(0) × 0.9 = 0.8922469…
  //   555 = 1.0 × recency(300d) × count(3) × position(0) × 0.9 = 0.5002498…
  const byId = new Map(result.candidates.map((c) => [c.tmdbId, c]));
  const near = (actual: number, expected: number, msg: string) =>
    assert.ok(Math.abs(actual - expected) < 1e-9, `${msg} (got ${actual}, want ~${expected})`);
  near(byId.get(666)!.score, recency(3) * countF(1) * OBSCURITY, "one contribution — a duplicated seed would double this");
  near(byId.get(555)!.score, recency(300) * countF(3) * OBSCURITY, "the older, more-watched seed contributes less");
  assert.ok(byId.get(666)!.score < 1.5, "a doubled seed would land far above this");
});

test("seed recency window: ONLY-old history falls back to all-time seeding instead of clearing the shelf", async () => {
  // A dormant household (nothing watched in 180 days, empty watchlist) must not
  // collapse to zero seeds: that reads as a CONCLUSIVE empty and would clear an
  // established shelf. All-time seeding is the fallback, not the default.
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(400) },
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(390) },
  ];
  suggestionsFor.set("movie:10", [movieItem(333)]);

  const result = await computeSeeded("u1");

  assert.deepEqual(result.candidates.map((c) => c.tmdbId), [333]);
  assert.equal(result.conclusive, true);
});

// ── scoring: ranking, recency interpolation, seed-type weight, corroboration ─

test("scoring: recency + compressed play-count per seed, positional decay per suggestion, watchlist (1.5x) over history, and multi-seed corroboration", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];

  // Two history seeds: tmdbId 10 watched twice (last 1d ago), tmdbId 20 watched
  // once (3d ago). One watchlist seed, tmdbId 30, added today. Seed weights are
  // now ABSOLUTE — typeWeight × recency(age) × count(plays) — so they no longer
  // depend on how many seeds there are or what order they were selected in:
  //   seed 10 = 1.0 × recency(1d) × count(2) = 1.0871661…
  //   seed 20 = 1.0 × recency(3d) × count(1) = 0.9913855…
  //   seed 30 = 1.5 × recency(0d) × count(1) = 1.5
  playHistoryRows = [
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(5) },
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1) },
    { mediaServerUserId: "msu1", tmdbId: 20, mediaType: "MOVIE", watched: true, startedAt: daysAgo(3) },
  ];
  watchlistRows = [{ userId: "u1", tmdbId: 30, mediaType: "MOVIE", createdAt: daysAgo(0) }];

  // Candidate 999 is corroborated by all three seeds; 888 only by seed 20.
  suggestionsFor.set("movie:10", [movieItem(999)]);
  suggestionsFor.set("movie:20", [movieItem(999), movieItem(888)]);
  suggestionsFor.set("movie:30", [movieItem(999)]);

  const result = await computeSeeded("u1");
  const byId = new Map(result.candidates.map((c) => [c.tmdbId, c]));
  const near = (actual: number | undefined, expected: number, msg: string) =>
    assert.ok(actual !== undefined && Math.abs(actual - expected) < 1e-9, `${msg} (got ${actual}, want ~${expected})`);

  // 999 is first in all three lists, so it collects each seed's full weight —
  // decay-summed strongest-first (1.5 + 0.75×1.0871661 + 0.5625×0.9913855),
  // × 0.9 OBSCURITY_DAMP (unrated zero-vote fixtures). An unbounded sum would
  // read 3.2206964699785716 here — the difference IS the corroboration cap.
  near(byId.get(999)?.score, (1.5 + 0.75 * (recency(1) * countF(2)) + 0.5625 * (recency(3) * countF(1))) * OBSCURITY, "corroboration decay-sums every seed's contribution");
  assert.ok(byId.get(999)!.score < (1.5 + recency(1) * countF(2) + recency(3) * countF(1)) * OBSCURITY, "strictly below the unbounded sum");

  // 888 sits SECOND in seed 20's list, so it is discounted by position(1) =
  // 1/(1 + 1/10). Without positional decay it would score seed 20's full
  // damped weight (0.9913855 × 0.9) — the assertion below distinguishes the two.
  near(byId.get(888)?.score, recency(3) * countF(1) * positionF(1) * OBSCURITY, "a later suggestion in the same list is worth less");
  assert.ok(
    byId.get(888)!.score < recency(3) * countF(1) * OBSCURITY,
    "position 1 must score strictly below the seed's full (damped) weight",
  );

  assert.deepEqual(result.candidates.map((c) => c.tmdbId), [999, 888]); // ranked by score desc
  assert.equal(byId.get(999)?.rank, 0);
  assert.equal(byId.get(888)?.rank, 1);
});

test("scoring: a fresh single watch outweighs an old binge — recency beats raw play count", async () => {
  // The compression in countFactor is what makes this true. PlayHistory writes
  // one row PER EPISODE, so an unweighted count puts a 40-episode series ~40x
  // above any film and the shelf becomes whatever was binged longest ago.
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [
    ...Array.from({ length: 40 }, (_, i) => ({
      mediaServerUserId: "msu1", tmdbId: 70, mediaType: "TV" as MT, watched: true, startedAt: daysAgo(500 + i),
    })),
    { mediaServerUserId: "msu1", tmdbId: 80, mediaType: "MOVIE", watched: true, startedAt: daysAgo(2) },
  ];
  suggestionsFor.set("tv:70", [tvItem(700)]);
  suggestionsFor.set("movie:80", [movieItem(800)]);

  const result = await computeSeeded("u1");
  assert.deepEqual(
    result.candidates.map((c) => c.tmdbId),
    [800, 700],
    "the recent movie's suggestion outranks the long-ago 40-episode binge's",
  );

  // The binge is not silenced, just outweighed — it still carries more than the
  // floor, because count DOES contribute. Both halves matter: a countFactor of
  // 1 would make this equal to any single old watch, and an uncompressed one
  // would put it back on top.
  const byId = new Map(result.candidates.map((c) => [c.tmdbId, c]));
  assert.ok(byId.get(700)!.score > 0.25, "an old binge still votes");
  assert.ok(byId.get(700)!.score < byId.get(800)!.score, "but never above fresh taste");
});

test("scoring: with recency held equal, the show with more episodes played ranks higher", async () => {
  // The formula pins live beside the other policy tests; this pins the WIRING —
  // that _count.tmdbId reaches countFactor and changes the ranked order. Both
  // shows were last played the same day, so recency cancels exactly and depth
  // is the only thing left that can separate them.
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [
    // 60 episodes of one show…
    ...Array.from({ length: 60 }, () => ({
      mediaServerUserId: "msu1", tmdbId: 70, mediaType: "TV" as MT, watched: true, startedAt: daysAgo(5),
    })),
    // …and a single episode of another, the same day.
    { mediaServerUserId: "msu1", tmdbId: 71, mediaType: "TV", watched: true, startedAt: daysAgo(5) },
  ];
  suggestionsFor.set("tv:70", [tvItem(700)]);
  suggestionsFor.set("tv:71", [tvItem(710)]);

  const result = await computeSeeded("u1");
  assert.deepEqual(
    result.candidates.map((c) => c.tmdbId),
    [700, 710],
    "the deeply-watched show's suggestion outranks the one-episode show's",
  );

  // Same recency, same position, same damp — so the score ratio IS the depth
  // ratio. Asserted numerically because the ORDER alone would still pass with a
  // depth factor of 1.0000001.
  const byId = new Map(result.candidates.map((c) => [c.tmdbId, c]));
  const ratio = byId.get(700)!.score / byId.get(710)!.score;
  assert.ok(
    Math.abs(ratio - countF(60) / countF(1)) < 1e-9,
    `the ranking gap must be exactly the depth factor, got ${ratio}`,
  );
  assert.ok(ratio >= 1.6, `and it must be material, got ${ratio.toFixed(3)}x`);
});

// ── the stored "why" ─────────────────────────────────────────────────────────

test("reason: a candidate names the STRONGEST seed that surfaced it, not the first one seen", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];

  // Seeds are concatenated history-then-watchlist, so the history seed is
  // encountered FIRST while the watchlist seed (1.5x) is the heavier one. A
  // first-wins implementation would name "The Weak One" here — the failure this
  // test exists to catch, since the resulting page still looks plausible.
  playHistoryRows = [
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(5), title: "The Weak One" },
  ];
  watchlistRows = [{ userId: "u1", tmdbId: 30, mediaType: "MOVIE", createdAt: daysAgo(0), title: "The Strong One" }];

  suggestionsFor.set("movie:10", [movieItem(999)]);
  suggestionsFor.set("movie:30", [movieItem(999)]);

  const { candidates } = await computeSeeded("u1");
  assert.equal(candidates.length, 1);
  const c = candidates[0];
  // Decay-summed strongest-first: (1.5 + 0.75 × 0.9856975(history, 5d)) × 0.9
  // OBSCURITY_DAMP, both contributions at position 0.
  assert.ok(Math.abs(c.score - (1.5 + 0.75 * recency(5)) * OBSCURITY) < 1e-9, `score was ${c.score}`);
  assert.equal(c.reasonTitle, "The Strong One");
  assert.equal(c.reasonTmdbId, 30);
  assert.equal(c.reasonSource, "WATCHLIST");
  assert.equal(c.reasonMediaType, "MOVIE");
  assert.equal(c.seedCount, 2, "both seeds corroborated it");
});

test("reason: a WEAKER later seed does not steal the reason, and seedCount still counts it", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];

  // Reverse of the case above: the heaviest seed comes first (seed 10: two
  // plays, 1 day ago) and seed 20 is strictly lighter (one play, 3 days ago).
  // There is no watchlist seed (1.5x) in this fixture, so nothing can outweigh
  // the incumbent.
  playHistoryRows = [
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1), title: "Top Seed" },
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(2), title: "Top Seed" },
    { mediaServerUserId: "msu1", tmdbId: 20, mediaType: "MOVIE", watched: true, startedAt: daysAgo(3), title: "Lesser Seed" },
  ];
  suggestionsFor.set("movie:10", [movieItem(999)]);
  suggestionsFor.set("movie:20", [movieItem(999)]);

  const { candidates } = await computeSeeded("u1");
  assert.equal(candidates[0].reasonTitle, "Top Seed");
  assert.equal(candidates[0].reasonSource, "WATCH_HISTORY");
  assert.equal(candidates[0].seedCount, 2);
});

test("reasonSeeds: every corroborating seed is kept, strongest first, and the first IS the reason seed", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];

  // Same fixture as the strongest-reason test above: the watchlist seed (1.5x)
  // outweighs the history seed even though history is visited first.
  playHistoryRows = [
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(5), title: "The Weak One" },
  ];
  watchlistRows = [{ userId: "u1", tmdbId: 30, mediaType: "MOVIE", createdAt: daysAgo(0), title: "The Strong One" }];
  suggestionsFor.set("movie:10", [movieItem(999)]);
  suggestionsFor.set("movie:30", [movieItem(999)]);

  const { candidates } = await computeSeeded("u1");
  const c = candidates[0];
  assert.deepEqual(c.reasonSeeds, [
    { tmdbId: 30, title: "The Strong One", mediaType: "MOVIE", source: "WATCHLIST" },
    { tmdbId: 10, title: "The Weak One", mediaType: "MOVIE", source: "WATCH_HISTORY" },
  ]);
  assert.equal(c.reasonSeeds![0].tmdbId, c.reasonTmdbId, "list head and reason* columns agree");
  assert.equal(c.reasonSeeds!.length, c.seedCount);
});

test("orderReasonSeeds: strongest first, ties keep visit order, one entry per seed, capped", () => {
  const s = (id: number) => ({ tmdbId: id, title: `t${id}`, mediaType: "MOVIE" as const, source: "WATCH_HISTORY" as const });
  assert.deepEqual(
    orderReasonSeeds([
      { seed: s(1), contribution: 1 },
      { seed: s(2), contribution: 3 },
      { seed: s(3), contribution: 1 },
      { seed: s(2), contribution: 0.5 },
    ]).map((x) => x.tmdbId),
    [2, 1, 3],
  );
  const many = Array.from({ length: MAX_REASON_SEEDS + 10 }, (_, i) => ({ seed: s(i + 1), contribution: 1 }));
  assert.equal(orderReasonSeeds(many).length, MAX_REASON_SEEDS);
});

test("parseReasonSeeds drops malformed entries and fallback markers instead of rendering them", () => {
  assert.deepEqual(parseReasonSeeds(null), []);
  assert.deepEqual(parseReasonSeeds({ not: "the shape" }), []);
  // A bare array is NOT the stored shape (and must never be — db-export).
  assert.deepEqual(parseReasonSeeds([{ tmdbId: 1, title: "Bare", mediaType: "TV", source: "REQUEST" }]), []);
  assert.deepEqual(parseReasonSeeds({ v: 2, seeds: [] }), []);
  assert.deepEqual(
    parseReasonSeeds({ v: 1, seeds: [
      { tmdbId: 1, title: "Good", mediaType: "TV", source: "REQUEST" },
      { tmdbId: "2", title: "Bad id", mediaType: "MOVIE", source: "WATCHLIST" },
      { tmdbId: 3, title: "", mediaType: "MOVIE", source: "WATCHLIST" },
      { tmdbId: 4, title: "Bad type", mediaType: "movie", source: "WATCHLIST" },
      { tmdbId: 5, title: "Trending", mediaType: "MOVIE", source: "TRENDING" },
      null,
    ] }),
    [{ tmdbId: 1, title: "Good", mediaType: "TV", source: "REQUEST" }],
  );
});

test("getUserRecommendations serves the seed list as recommendedBecause.seeds, lowercase types", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  userRecRows = [
    {
      id: "r1", userId: "u1", tmdbId: 501, mediaType: "MOVIE", title: "Pick",
      overview: null, posterPath: null, backdropPath: null, releaseDate: "2021-05-05",
      voteAverage: 7, score: 2, rank: 0, computedAt: daysAgo(0),
      reasonTmdbId: 10, reasonTitle: "Lead", reasonMediaType: "MOVIE",
      reasonSource: "WATCH_HISTORY", seedCount: 30,
      reasonSeeds: storedReasonSeeds([
        { tmdbId: 10, title: "Lead", mediaType: "MOVIE", source: "WATCH_HISTORY" },
        { tmdbId: 20, title: "Second", mediaType: "TV", source: "WATCHLIST" },
      ]),
    },
  ];
  const out = await getUserRecommendations("u1", { includeSeeds: true });
  assert.deepEqual(out[0].recommendedBecause?.seeds, [
    { tmdbId: 10, title: "Lead", mediaType: "movie", source: "WATCH_HISTORY" },
    { tmdbId: 20, title: "Second", mediaType: "tv", source: "WATCHLIST" },
  ]);
  // The list is capped; the true total still travels for "and N more".
  assert.equal(out[0].recommendedBecause?.seedCount, 30);
});

// The list is OPT-IN. The home rails (src/app/(app)/page.tsx and /api/home)
// read the shelf with the default and render neither the list nor anything
// derived from it, so an unconditional attach shipped up to 20 × MAX_REASON_SEEDS
// seed objects per home load — into the RSC payload and the native JSON — for
// nothing. `seedCount` and the rest of the reason still travel on the default
// path: the "+N more" text needs the count, not the list.
test("getUserRecommendations: recommendedBecause.seeds travels ONLY with includeSeeds — the default keeps seedCount and drops the list", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  userRecRows = [
    {
      id: "r1", userId: "u1", tmdbId: 501, mediaType: "MOVIE", title: "Pick",
      overview: null, posterPath: null, backdropPath: null, releaseDate: "2021-05-05",
      voteAverage: 7, score: 2, rank: 0, computedAt: daysAgo(0),
      reasonTmdbId: 10, reasonTitle: "Lead", reasonMediaType: "MOVIE",
      reasonSource: "WATCH_HISTORY", seedCount: 30,
      reasonSeeds: storedReasonSeeds([
        { tmdbId: 10, title: "Lead", mediaType: "MOVIE", source: "WATCH_HISTORY" },
        { tmdbId: 20, title: "Second", mediaType: "TV", source: "WATCHLIST" },
      ]),
    },
  ];

  const byDefault = await getUserRecommendations("u1");
  const why = byDefault[0].recommendedBecause;
  assert.ok(why, "the reason itself still travels on the default path");
  assert.ok(!("seeds" in why), "the seed list does not — no key at all, not an empty array");
  assert.equal(why.seedCount, 30, "the true total still travels for the '+N more' text");
  assert.equal(why.tmdbId, 10);
  assert.equal(why.title, "Lead");

  const explicitOff = await getUserRecommendations("u1", { includeSeeds: false });
  assert.ok(!("seeds" in explicitOff[0].recommendedBecause!));

  const withSeeds = await getUserRecommendations("u1", { includeSeeds: true });
  assert.equal(withSeeds[0].recommendedBecause?.seeds?.length, 2);
});

// Which read surfaces opt in is pinned by SOURCE: the consumers are a server
// component and three route handlers with no harness in this file, and the
// home rails' harness (tests/discovery-routes.test.mts) serves an empty shelf.
// The two that render the list ask for it; the two home rails must not.
test("includeSeeds: /for-you and /api/recommendations opt in; the home page and /api/home take the default", () => {
  const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  const optIn = /getUserRecommendations\([^)]*\{\s*includeSeeds:\s*true\s*\}/;
  for (const p of ["src/app/(app)/for-you/page.tsx", "src/app/api/recommendations/route.ts"]) {
    assert.match(src(p), optIn, `${p} renders the seed list and must ask for it`);
  }
  for (const p of ["src/app/(app)/page.tsx", "src/app/api/home/route.ts"]) {
    const s = src(p);
    assert.match(s, /getUserRecommendations\(/, `${p} still reads the shelf`);
    assert.ok(!/includeSeeds/.test(s), `${p} renders no seed list and must not ship one`);
  }
});

// The cron's WRITE of reasonSeeds, end to end. Until this test the only
// stored-shape assertion was a hand-built row, so a writer storing a BARE ARRAY
// — the Postgres 22P02 restore failure the schema comment and the db-export
// discriminator exist to prevent — or storing nothing at all passed every test
// (the fake createMany records whatever shape arrives). Warm, then read the
// stored row AND the wire back.
test("warmRecommendationsCache stores reasonSeeds as the { v: 1, seeds } OBJECT, and getUserRecommendations reads it back", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  authSessions = [{ userId: "u1", lastSeenAt: daysAgo(0) }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  // Watchlist (1.5x) outweighs history, so the STORED order is checked too:
  // strongest first, and the head agrees with the reason* columns.
  playHistoryRows = [
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(5), title: "The Weak One" },
  ];
  watchlistRows = [{ userId: "u1", tmdbId: 30, mediaType: "MOVIE", createdAt: daysAgo(0), title: "The Strong One" }];
  suggestionsFor.set("movie:10", [movieItem(999)]);
  suggestionsFor.set("movie:30", [movieItem(999)]);

  const result = await warmRecommendationsCache();
  assert.equal(result.usersUpdated, 1);

  const stored = userRecRows.filter((r) => r.userId === "u1" && r.tmdbId === 999);
  assert.equal(stored.length, 1);
  const seeds = [
    { tmdbId: 30, title: "The Strong One", mediaType: "MOVIE", source: "WATCHLIST" },
    { tmdbId: 10, title: "The Weak One", mediaType: "MOVIE", source: "WATCH_HISTORY" },
  ];
  assert.ok(stored[0].reasonSeeds !== undefined && stored[0].reasonSeeds !== null, "the write must happen at all");
  assert.ok(!Array.isArray(stored[0].reasonSeeds), "a Json column must never hold a top-level array (db-export 22P02)");
  assert.deepEqual(stored[0].reasonSeeds, { v: 1, seeds });
  assert.equal(stored[0].reasonTmdbId, 30, "the list head IS the reason seed");

  const served = (await getUserRecommendations("u1", { includeSeeds: true })).find((m) => m.id === 999);
  assert.ok(served);
  assert.deepEqual(
    served.recommendedBecause?.seeds,
    seeds.map((s) => ({ ...s, mediaType: "movie" })),
  );
  assert.equal(served.recommendedBecause?.seedCount, 2);
});

test("reason: a TV seed's reason keeps its own mediaType, independent of the recommended title's", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [
    { mediaServerUserId: "msu1", tmdbId: 40, mediaType: "TV", watched: true, startedAt: daysAgo(1), title: "Some Show" },
  ];
  suggestionsFor.set("tv:40", [tvItem(900)]);

  const { candidates } = await computeSeeded("u1");
  assert.equal(candidates[0].mediaType, "TV");
  assert.equal(candidates[0].reasonMediaType, "TV");
  assert.equal(candidates[0].reasonTitle, "Some Show");
});

test("getUserRecommendations surfaces the reason, and omits it entirely for a pre-column row", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  userRecRows = [
    {
      id: "r1", userId: "u1", tmdbId: 501, mediaType: "MOVIE", title: "With Reason",
      overview: null, posterPath: null, backdropPath: null, releaseDate: "2021-05-05",
      voteAverage: 7, score: 2, rank: 0, computedAt: daysAgo(0),
      reasonTmdbId: 10, reasonTitle: "Because Of This", reasonMediaType: "MOVIE",
      reasonSource: "WATCH_HISTORY", seedCount: 3,
    },
    // Written before the columns existed: every reason field null. It must come
    // back WITHOUT a recommendedBecause key rather than with a half-built one.
    {
      id: "r2", userId: "u1", tmdbId: 502, mediaType: "MOVIE", title: "No Reason",
      overview: null, posterPath: null, backdropPath: null, releaseDate: "2019-01-01",
      voteAverage: 6, score: 1, rank: 1, computedAt: daysAgo(0),
    },
  ];

  const out = await getUserRecommendations("u1");
  assert.deepEqual(out.map((m) => m.id), [501, 502]);
  assert.deepEqual(out[0].recommendedBecause, {
    tmdbId: 10,
    title: "Because Of This",
    mediaType: "movie", // DB enum → TmdbMedia's lowercase union
    source: "WATCH_HISTORY",
    seedCount: 3,
  });
  assert.equal(out[1].recommendedBecause, undefined);
});

test("matchTier: bands are assigned by RANK over the viewer's whole set, top 10% then top 33%", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  const base = {
    userId: "u1", mediaType: "MOVIE" as MT, overview: null, posterPath: null,
    backdropPath: null, releaseDate: null, voteAverage: 0, computedAt: new Date(T0),
  };
  // 20 picks: ceil(20 × 0.10) = 2 "top", then up to ceil(20 × 0.33) = 7 "strong",
  // so ranks 0-1 are top, 2-6 strong, 7-19 unlabelled.
  userRecRows = Array.from({ length: 20 }, (_, i) => ({
    ...base, id: `r${i}`, tmdbId: 100 + i, title: `T${i}`, score: 20 - i, rank: i,
  }));

  const out = await getUserRecommendations("u1");
  assert.equal(out.length, 20);
  assert.deepEqual(out.slice(0, 2).map((m) => m.matchTier), ["top", "top"]);
  assert.deepEqual(out.slice(2, 7).map((m) => m.matchTier), ["strong", "strong", "strong", "strong", "strong"]);
  assert.deepEqual(
    out.slice(7).map((m) => m.matchTier),
    Array(13).fill(undefined),
    "the long tail carries no chip — a label everything gets says nothing",
  );
});

test("matchTier: a one-pick shelf still labels its best", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  userRecRows = [
    {
      id: "solo", userId: "u1", tmdbId: 11, mediaType: "MOVIE", title: "Only Pick",
      overview: null, posterPath: null, backdropPath: null, releaseDate: null,
      voteAverage: 0, score: 9, rank: 0, computedAt: new Date(T0),
    },
  ];
  // ceil(1 × 0.1) = 1, so the single pick is labelled. Flooring would round the
  // top band away entirely and a small shelf would carry no chips at all.
  const out = await getUserRecommendations("u1");
  assert.deepEqual(out.map((m) => m.matchTier), ["top"]);
});

test("matchTier: bands are computed over the SURVIVING set, not the stored one", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  const base = {
    userId: "u1", mediaType: "MOVIE" as MT, overview: null, posterPath: null,
    backdropPath: null, releaseDate: null, voteAverage: 0, computedAt: new Date(T0),
  };
  // 20 stored, but the viewer has since watched the bottom 10 — so 10 survive.
  userRecRows = Array.from({ length: 20 }, (_, i) => ({
    ...base, id: `r${i}`, tmdbId: 100 + i, title: `T${i}`, score: 20 - i, rank: i,
  }));
  playHistoryRows = Array.from({ length: 10 }, (_, i) => ({
    mediaServerUserId: "msu1", tmdbId: 110 + i, mediaType: "MOVIE" as MT,
    watched: true, startedAt: daysAgo(1), title: `T${10 + i}`,
  }));

  const out = await getUserRecommendations("u1");
  assert.equal(out.length, 10, "the watched half is filtered out first");

  // Sized to 10 survivors: ceil(10 × 0.1) = 1 top, ceil(10 × 0.33) = 4 → ranks
  // 1-3 strong. Sizing to the stored 20 instead would give 2 top and 7 strong,
  // so index 1 is the discriminator — "top" there means the band was computed
  // against rows the viewer can no longer see.
  assert.deepEqual(
    out.map((m) => m.matchTier),
    ["top", "strong", "strong", "strong", undefined, undefined, undefined, undefined, undefined, undefined],
  );
  assert.equal(out[1].matchTier, "strong", "banding against the pre-drift set would make this 'top'");
});

test("matchTier: a pre-reason row is still banded — rank is known even when the why is not", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  userRecRows = [
    {
      id: "old", userId: "u1", tmdbId: 42, mediaType: "MOVIE", title: "Pre-migration",
      overview: null, posterPath: null, backdropPath: null, releaseDate: null,
      voteAverage: 0, score: 5, rank: 0, computedAt: new Date(T0),
    },
  ];
  const out = await getUserRecommendations("u1");
  assert.equal(out[0].recommendedBecause, undefined);
  assert.equal(out[0].matchTier, "top", "the two labels are independent");
});

test("summarizeRecommendationSeeds: DISTINCT seeds per pool", () => {
  const seed = (source: string, mediaType: "movie" | "tv", tmdbId: number) => ({
    recommendedBecause: { tmdbId, title: `s${tmdbId}`, mediaType, source, seedCount: 1 },
  });
  const seeds = summarizeRecommendationSeeds([
    // Two picks from ONE watched seed — it must count once, not twice.
    { id: 1, ...seed("WATCH_HISTORY", "movie", 10) },
    { id: 2, ...seed("WATCH_HISTORY", "movie", 10) },
    { id: 3, ...seed("WATCH_HISTORY", "movie", 11) },
    { id: 4, ...seed("WATCHLIST", "movie", 30) },
    { id: 5, ...seed("REQUEST", "tv", 40) },
    // A fallback pick (rowToTmdbMedia omits recommendedBecause) counts nowhere.
    { id: 6, fromTrendingFallback: true },
  ] as never);

  assert.equal(seeds.watchHistorySeeds, 2, "seeds 10 and 11 — NOT 3 picks");
  assert.equal(seeds.watchlistSeeds, 1);
  assert.equal(seeds.requestSeeds, 1);
});

// The seed key is (source, mediaType, tmdbId). Dropping mediaType — which the
// old table-wide groupBy did, since it grouped on (reasonSource, reasonTmdbId)
// alone — collapses these two into one seed, because TMDB's movie and TV id
// spaces are independent and both dense at low ids.
test("summarizeRecommendationSeeds: a movie seed and a TV seed sharing a TMDB id are TWO seeds", () => {
  const seeds = summarizeRecommendationSeeds([
    { id: 1, recommendedBecause: { tmdbId: 1399, title: "movie 1399", mediaType: "movie", source: "WATCH_HISTORY", seedCount: 1 } },
    { id: 2, recommendedBecause: { tmdbId: 1399, title: "tv 1399", mediaType: "tv", source: "WATCH_HISTORY", seedCount: 1 } },
  ] as never);

  assert.equal(seeds.watchHistorySeeds, 2);
});

test("summarizeRecommendationSeeds: nothing to count reports zeroes rather than throwing", () => {
  assert.deepEqual(summarizeRecommendationSeeds([]), {
    watchHistorySeeds: 0,
    watchlistSeeds: 0,
    requestSeeds: 0,
  });
});

// The whole point of counting off the served items: a seed whose only pick the
// drift filter just removed must stop being advertised in the header. A query
// over the table cannot see that, and reported the seed anyway.
test("summarizeRecommendationSeeds over getUserRecommendations: a drift-excluded pick takes its seed with it", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  const base = {
    userId: "u1", mediaType: "MOVIE" as MT, title: "t", overview: null,
    posterPath: null, backdropPath: null, releaseDate: null, voteAverage: 0, seedCount: 1,
  };
  userRecRows = [
    { ...base, id: "a", tmdbId: 1, score: 3, rank: 0, computedAt: daysAgo(2), reasonTmdbId: 10, reasonTitle: "A", reasonMediaType: "MOVIE", reasonSource: "WATCH_HISTORY" },
    { ...base, id: "b", tmdbId: 2, score: 2, rank: 1, computedAt: daysAgo(2), reasonTmdbId: 11, reasonTitle: "B", reasonMediaType: "MOVIE", reasonSource: "WATCH_HISTORY" },
  ];

  assert.equal(summarizeRecommendationSeeds(await getUserRecommendations("u1")).watchHistorySeeds, 2);

  // The user watchlists pick #2 after the cron ran: getUserRecommendations drops
  // the row, so seed 11 is no longer behind anything the page shows.
  watchlistRows = [{ userId: "u1", tmdbId: 2, mediaType: "MOVIE", createdAt: daysAgo(0) }];
  const after = await getUserRecommendations("u1");
  assert.deepEqual(after.map((m) => m.id), [1]);
  assert.equal(summarizeRecommendationSeeds(after).watchHistorySeeds, 1);
});

test("getRecommendationsComputedAt: the newest build time for this user only", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  const base = {
    userId: "u1", mediaType: "MOVIE" as MT, title: "t", overview: null,
    posterPath: null, backdropPath: null, releaseDate: null, voteAverage: 0, seedCount: 1,
  };
  userRecRows = [
    { ...base, id: "a", tmdbId: 1, score: 3, rank: 0, computedAt: daysAgo(2) },
    { ...base, id: "b", tmdbId: 2, score: 2, rank: 1, computedAt: daysAgo(1) },
    // Another user's newer build must not leak in.
    { ...base, userId: "u2", id: "c", tmdbId: 3, score: 9, rank: 0, computedAt: daysAgo(0) },
  ];

  assert.equal((await getRecommendationsComputedAt("u1"))?.getTime(), daysAgo(1).getTime());
});

test("getRecommendationsComputedAt: a user with no cached picks reports null rather than throwing", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  assert.equal(await getRecommendationsComputedAt("u1"), null);
});

// ── exclusion widening: hidden / requests / votes / blacklist ────────────────

test("exclusion: a hidden title never enters the stored set, and hiding later vacates its slot at read time", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1), title: "Seed" },
  ];
  suggestionsFor.set("movie:10", [movieItem(111), movieItem(222)]);
  // Enum-cased mediaType, exactly as the DB stores it. The compute fold must
  // match candidateKey's enum casing — folding through getUserHiddenSet's
  // lowercase keyspace would silently never match (the casing trap).
  hiddenItems = [{ userId: "u1", tmdbId: 111, mediaType: "MOVIE", createdAt: daysAgo(0) }];

  const { candidates } = await computeSeeded("u1");
  assert.deepEqual(candidates.map((c) => c.tmdbId), [222], "the hidden title is excluded at COMPUTE");

  // Read-time drift: a row stored before the hide must vacate on the next render.
  userRecRows = [
    { id: "a", userId: "u1", tmdbId: 111, mediaType: "MOVIE", title: "Hidden Later", overview: null, posterPath: null, backdropPath: null, releaseDate: null, voteAverage: 5, score: 2, rank: 0, computedAt: daysAgo(0) },
    { id: "b", userId: "u1", tmdbId: 333, mediaType: "MOVIE", title: "Still Fine", overview: null, posterPath: null, backdropPath: null, releaseDate: null, voteAverage: 5, score: 1, rank: 1, computedAt: daysAgo(0) },
  ];
  const served = await getUserRecommendations("u1");
  assert.deepEqual(served.map((m) => m.id), [333], "the hidden row is dropped at READ, tier reassigned over survivors");
  assert.equal(served[0].matchTier, "top", "the survivor inherits the top band");
});

test("exclusion: open requests are out, AVAILABLE and re-requestable DECLINED stay in", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1), title: "Seed" },
  ];
  suggestionsFor.set("movie:10", [movieItem(1), movieItem(2), movieItem(3), movieItem(4), movieItem(5)]);
  mediaRequests = [
    { requestedBy: "u1", tmdbId: 1, mediaType: "MOVIE", status: "PENDING", permanentlyDeclined: false },
    { requestedBy: "u1", tmdbId: 2, mediaType: "MOVIE", status: "APPROVED", permanentlyDeclined: false },
    // AVAILABLE deliberately stays: "On your server" filtering is a feature,
    // and the request lifecycle already ran its course.
    { requestedBy: "u1", tmdbId: 3, mediaType: "MOVIE", status: "AVAILABLE", permanentlyDeclined: false },
    // Plain DECLINED stays: it is re-requestable.
    { requestedBy: "u1", tmdbId: 4, mediaType: "MOVIE", status: "DECLINED", permanentlyDeclined: false },
    // permanentlyDeclined goes: the request POST 403s it forever.
    { requestedBy: "u1", tmdbId: 5, mediaType: "MOVIE", status: "DECLINED", permanentlyDeclined: true },
  ];

  const { candidates } = await computeSeeded("u1");
  assert.deepEqual(
    candidates.map((c) => c.tmdbId).sort((a, b) => a - b),
    [3, 4],
    "PENDING/APPROVED/permanentlyDeclined excluded; AVAILABLE and plain DECLINED kept",
  );
});

test("exclusion: another user's requests and votes do NOT poison this user's shelf", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1), title: "Seed" },
  ];
  suggestionsFor.set("movie:10", [movieItem(111)]);
  mediaRequests = [{ requestedBy: "someone-else", tmdbId: 111, mediaType: "MOVIE", status: "PENDING", permanentlyDeclined: false }];
  deletionVotes = [{ userId: "someone-else", tmdbId: 111, mediaType: "MOVIE" }];

  const { candidates } = await computeSeeded("u1");
  assert.deepEqual(candidates.map((c) => c.tmdbId), [111], "exclusions are strictly per-user (blacklist aside)");
});

test("exclusion: own DeletionVotes and the admin blacklist are out, at compute AND at read", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1), title: "Seed" },
  ];
  suggestionsFor.set("movie:10", [movieItem(111), movieItem(222), movieItem(333)]);
  deletionVotes = [{ userId: "u1", tmdbId: 111, mediaType: "MOVIE" }];
  blacklistItems = [{ tmdbId: 222, mediaType: "MOVIE" }];

  const { candidates } = await computeSeeded("u1");
  assert.deepEqual(candidates.map((c) => c.tmdbId), [333]);

  // Read-time: rows stored before the vote/blacklisting vacate on render.
  userRecRows = [111, 222, 333].map((id, i) => ({
    id: `r${id}`, userId: "u1", tmdbId: id, mediaType: "MOVIE" as MT, title: `T${id}`,
    overview: null, posterPath: null, backdropPath: null, releaseDate: null,
    voteAverage: 5, score: 3 - i, rank: i, computedAt: daysAgo(0),
  }));
  const served = await getUserRecommendations("u1");
  assert.deepEqual(served.map((m) => m.id), [333]);
});

// ── store 300 / serve 200 ─────────────────────────────────────────────────────

test("store/serve split: the rated reserve is stored, at most 200 are served, and drift backfills from the reserve", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  authSessions = [{ userId: "u1", lastSeenAt: daysAgo(0) }];
  // 6 seeds × 40 distinct suggestions = 240 candidates — above the old 200 cap,
  // below the shortlist, so the stored count itself proves the raise.
  playHistoryRows = Array.from({ length: 6 }, (_, i) => ({
    mediaServerUserId: "msu1", tmdbId: 10 + i, mediaType: "MOVIE" as MT,
    watched: true, startedAt: daysAgo(1), title: `Seed ${i}`,
  }));
  for (let i = 0; i < 6; i++) {
    suggestionsFor.set(
      `movie:${10 + i}`,
      Array.from({ length: 40 }, (_, j) => movieItem(1000 + i * 40 + j)),
    );
  }

  await warmRecommendationsCache();
  const stored = userRecRows.filter((r) => r.userId === "u1");
  assert.equal(stored.length, 240, "everything scored+rated is stored (old cap was 200)");

  const served = await getUserRecommendations("u1");
  assert.equal(served.length, 200, "the serve cap holds regardless of reserve size");

  // Drift: hide a served row — the reserve backfills at the SAME render, so the
  // count stays 200 instead of shrinking until the next cron.
  hiddenItems = [{ userId: "u1", tmdbId: served[0].id, mediaType: "MOVIE", createdAt: daysAgo(0) }];
  const afterHide = await getUserRecommendations("u1");
  assert.equal(afterHide.length, 200, "a drift exclusion backfills from the stored reserve");
  assert.ok(!afterHide.some((m) => m.id === served[0].id), "the hidden row itself is gone");
});

// ── quality prior: the TMDB vote term is alive, and obscurity is damped ──────

test("quality: TMDB's own score now participates — a well-voted 8.5 outranks a 10-vote nobody", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1), title: "Seed" },
  ];
  // Same seed. The obscure one sits FIRST (higher relevance via position);
  // only the TMDB vote term can flip the order — no external ratings seeded.
  // Before the voteCount fix both were q===null and the order never flipped.
  suggestionsFor.set("movie:10", [
    { ...movieItem(111), vote_average: 9.9, vote_count: 10 },   // 10 voters — noise
    { ...movieItem(222), vote_average: 8.5, vote_count: 5000 }, // real acclaim
  ]);

  const { candidates } = await computeSeeded("u1");
  const byId = new Map(candidates.map((c) => [c.tmdbId, c]));
  // 222: TMDB term at 5000 votes → weight 0.75×5000/6000 = 0.625, so
  //      confidence 0.625/1.625 and q = 0.85:
  //      ×(1 + 0.9×(0.625/1.625)×0.20) = ×1.06923; at position 1 (1/1.1) → 0.9720×w
  // 111: q = null (10 < 50 votes) → OBSCURITY_DAMP ×0.9 at position 0 → 0.9×w
  assert.deepEqual(candidates.map((c) => c.tmdbId), [222, 111], "the vote term reorders; dead voteCount could not");
  const w = recency(1) * countF(1); // seed weight at 1d, count 1
  assert.ok(Math.abs(byId.get(222)!.score - w * (1 / 1.1) * (1 + 0.9 * (0.625 / 1.625) * (0.85 - 0.65))) < 1e-9, `got ${byId.get(222)!.score}`);
  assert.ok(Math.abs(byId.get(111)!.score - w * 0.9) < 1e-9, `got ${byId.get(111)!.score}`);
});

test("quality: unrated-obscure is damped by exactly OBSCURITY_DAMP — a real audience never is", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1), title: "Seed" },
  ];
  suggestionsFor.set("movie:10", [
    { ...movieItem(111), vote_count: 0 },                        // unrated-obscure → ×0.9
    { ...movieItem(222), vote_average: 7.0, vote_count: 5000 },  // unrated by providers, real audience → tmdb term
  ]);
  seedRatings(333, "movie", {}); // unrelated row; must not affect anything

  const { candidates } = await computeSeeded("u1");
  const byId = new Map(candidates.map((c) => [c.tmdbId, c]));
  const w = recency(1) * countF(1);
  assert.ok(Math.abs(byId.get(111)!.score - w * 0.9) < 1e-9, "obscure: damped by exactly OBSCURITY_DAMP");
  // 222: TMDB-only evidence 0.625 (5000 votes), q = 0.7 →
  //      ×(1 + 0.9×(0.625/1.625)×0.05) = ×1.01731, at position 1 → w × (1/1.1) × 1.01731
  assert.ok(Math.abs(byId.get(222)!.score - w * (1 / 1.1) * (1 + 0.9 * (0.625 / 1.625) * (0.7 - 0.65))) < 1e-9, "a real audience is never damped");
});

// ── watchlist ∩ history seed dedup ────────────────────────────────────────────

test("seed dedup: a watched title's stale watchlist entry does not double-seed", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  // The core loop: the user watchlisted title 10, then watched it twice. The
  // WatchlistItem row survives (watching never deletes it), so before the dedup
  // this title seeded TWICE — 1.0×recency×count(2) + 1.5×recency ≈ 2.5x any
  // single-source seed, silently tilting every engaged user's shelf toward
  // whatever they most recently got through their list.
  playHistoryRows = [
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1), title: "Both Pools" },
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(2), title: "Both Pools" },
  ];
  watchlistRows = [{ userId: "u1", tmdbId: 10, mediaType: "MOVIE", createdAt: daysAgo(0), title: "Both Pools" }];
  suggestionsFor.set("movie:10", [movieItem(999)]);

  const { candidates } = await computeSeeded("u1");
  assert.equal(candidates.length, 1);
  const c = candidates[0];
  // Exactly ONE contribution, from the HISTORY seed (the fulfilled list entry is
  // bookkeeping; history carries the real recency + count):
  // 1.0 × recency(1d) × count(2) × position(0) × 0.9 damp = 0.97844950…
  assert.ok(Math.abs(c.score - recency(1) * countF(2) * OBSCURITY) < 1e-9, `got ${c.score} — a double-seed would roughly double this`);
  assert.equal(c.seedCount, 1, "one seed, not two");
  assert.equal(c.reasonSource, "WATCH_HISTORY", "the history seed wins the dedup");
});

// ── request seeds ─────────────────────────────────────────────────────────────

test("request seeds: a serverless account's requests build the shelf, worded as requests", async () => {
  // Local/OIDC accounts with no linked media-server identity resolve to zero
  // server users — before this pool their shelves were built from nothing.
  users = [{ id: "u1", plexUserId: null, jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = []; // nothing links — the history arm short-circuits
  mediaRequests = [
    { requestedBy: "u1", tmdbId: 10, mediaType: "MOVIE", status: "AVAILABLE", permanentlyDeclined: false, title: "Fulfilled Want", createdAt: daysAgo(1) },
    // Even a DECLINED request seeds: the admin vetoed the fulfilment, not the taste.
    { requestedBy: "u1", tmdbId: 20, mediaType: "MOVIE", status: "DECLINED", permanentlyDeclined: false, title: "Vetoed Want", createdAt: daysAgo(3) },
  ];
  suggestionsFor.set("movie:10", [movieItem(111)]);
  suggestionsFor.set("movie:20", [movieItem(222)]);

  const { candidates, conclusive } = await computeSeeded("u1");
  assert.equal(conclusive, true);
  const byId = new Map(candidates.map((c) => [c.tmdbId, c]));
  assert.equal(byId.get(111)!.reasonSource, "REQUEST");
  assert.equal(byId.get(111)!.reasonTitle, "Fulfilled Want");
  // Weight: 1.5 (request) × recency(1d) × count(1) × pos(0) × 0.9 damp.
  assert.ok(Math.abs(byId.get(111)!.score - 1.5 * recency(1) * countF(1) * OBSCURITY) < 1e-9, `got ${byId.get(111)!.score}`);
  assert.ok(byId.get(111)!.score > byId.get(222)!.score, "the fresher request weighs more");
});

// ── Trakt history (src/lib/trakt-user.ts, guardrail 34c) ───────────────────
// A connected user's imported Trakt history is WATCH HISTORY: it seeds under the
// same weight and cap as the server's, and its titles are "already watched".

test("trakt history: a serverless account's Trakt history seeds the shelf as watch history", async () => {
  users = [{ id: "u1", plexUserId: null, jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = []; // no server identity — before Trakt, history seeded nothing
  traktWatchedRows = [{ userId: "u1", tmdbId: 10, mediaType: "MOVIE", title: "Watched On Trakt", plays: 1, lastWatchedAt: daysAgo(1) }];
  suggestionsFor.set("movie:10", [movieItem(111)]);

  const { candidates, conclusive } = await computeSeeded("u1");
  assert.equal(conclusive, true);
  const c = candidates.find((x) => x.tmdbId === 111)!;
  assert.ok(c, "the Trakt seed's suggestion is on the shelf");
  assert.equal(c.reasonSource, "WATCH_HISTORY");
  assert.equal(c.reasonTitle, "Watched On Trakt");
  // History weight (1) × recency(1d) × count(1) × pos(0) × the obscurity damp.
  assert.ok(Math.abs(c.score - recency(1) * countF(1) * OBSCURITY) < 1e-9, `got ${c.score}`);
  // The seed read never asks for more than the history cap can keep.
  assert.ok(traktReadTakes.includes(MAX_WATCH_HISTORY_SEEDS), `seed read take: ${JSON.stringify(traktReadTakes)}`);
});

test("trakt history: a title in BOTH histories seeds once — the later watch and the larger count, never the sum", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  // Three server plays ten days ago; a Trakt scrobbler recorded five, the latest two days ago.
  playHistoryRows = [1, 2, 3].map((n) => ({
    mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE" as MT, watched: true, startedAt: daysAgo(10 + n / 10), title: "Both Places",
  }));
  traktWatchedRows = [{ userId: "u1", tmdbId: 10, mediaType: "MOVIE", title: "Both Places", plays: 5, lastWatchedAt: daysAgo(2) }];
  suggestionsFor.set("movie:10", [movieItem(111)]);

  const { candidates } = await computeSeeded("u1");
  const c = candidates.find((x) => x.tmdbId === 111)!;
  assert.equal(c.seedCount, 1, "one title, one seed");
  // max(3, 5) plays at the later watch — summing (8) would double-count scrobbled plays.
  assert.ok(Math.abs(c.score - recency(2) * countF(5) * OBSCURITY) < 1e-9, `got ${c.score}`);
});

test("trakt history: watched-on-Trakt titles are never recommended, and an opted-out history is neither seed nor exclusion", async () => {
  users = [{ id: "u1", plexUserId: null, jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [];
  watchlistRows = [{ userId: "u1", tmdbId: 20, mediaType: "MOVIE", createdAt: daysAgo(1), title: "Listed" }];
  suggestionsFor.set("movie:20", [movieItem(222), movieItem(333)]);
  traktWatchedRows = [
    // Already watched on Trakt — must not come back as a recommendation.
    { userId: "u1", tmdbId: 222, mediaType: "MOVIE", title: "Seen On Trakt", plays: 1, lastWatchedAt: daysAgo(30) },
    { userId: "u1", tmdbId: 10, mediaType: "MOVIE", title: "Trakt Seed", plays: 1, lastWatchedAt: daysAgo(3) },
  ];
  suggestionsFor.set("movie:10", [movieItem(444)]);
  suggestionsFor.set("movie:222", [movieItem(555)]);

  const on = new Set((await computeSeeded("u1")).candidates.map((c) => c.tmdbId));
  assert.ok(!on.has(222), "a title watched on Trakt is excluded");
  assert.ok(on.has(333) && on.has(444), "the watchlist and Trakt seeds both contribute");

  traktHistoryOff = new Set(["u1"]);
  const off = new Set((await computeSeeded("u1")).candidates.map((c) => c.tmdbId));
  assert.ok(off.has(222), "with the toggle off the Trakt history excludes nothing");
  assert.ok(!off.has(444) && !off.has(555), "and seeds nothing");
});

test("trakt history: a title watched on Trakt SINCE the last cron leaves the stored shelf at read time (drift filter) — unless the toggle is off", async () => {
  // The read-time filter reads ONLY the exclusion set (collectKnownTitleKeys),
  // never the seeds — so this is the pin on the Trakt rows being in it.
  users = [{ id: "u1", plexUserId: null, jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [];
  userRecRows = [storedRec("u1", 600), { ...storedRec("u1", 700), rank: 1 }];
  traktWatchedRows = [{ userId: "u1", tmdbId: 600, mediaType: "MOVIE", title: "Watched On Trakt", plays: 1, lastWatchedAt: daysAgo(0) }];

  assert.deepEqual((await getUserRecommendations("u1")).map((m) => m.id), [700]);
  traktHistoryOff = new Set(["u1"]);
  assert.deepEqual((await getUserRecommendations("u1")).map((m) => m.id), [600, 700]);
});

test("mergeHistorySeedRows: at most the cap, newest first across both sources; no Trakt rows ⇒ the server rows untouched", () => {
  const cap = MAX_WATCH_HISTORY_SEEDS;
  const server = Array.from({ length: cap }, (_, i) => ({
    tmdbId: 1 + i, mediaType: "MOVIE" as MT, title: `S${i}`, lastAt: daysAgo(100 + i), count: 1,
  }));
  // Identity without Trakt: same rows, same order — an instance without Trakt sees no change.
  assert.deepEqual(mergeHistorySeedRows(server, [], cap), server);

  const trakt = Array.from({ length: 10 }, (_, i) => ({
    tmdbId: 50_000 + i, mediaType: "TV" as MT, title: `T${i}`, lastAt: daysAgo(1 + i), count: 7,
  }));
  const merged = mergeHistorySeedRows(server, trakt, cap);
  assert.equal(merged.length, cap, "the per-user history ceiling (and the graph budget it sets) does not grow");
  assert.deepEqual(merged.slice(0, 10).map((r) => r.tmdbId), trakt.map((r) => r.tmdbId), "the fresher Trakt titles take the top slots");
  assert.ok(!merged.some((r) => r.tmdbId > cap - 10 && r.tmdbId <= cap), "the ten oldest server titles fell off the end");
});

test("request seeds: one title in all three pools seeds ONCE — history > watchlist > request", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1), title: "Everywhere" },
  ];
  watchlistRows = [{ userId: "u1", tmdbId: 10, mediaType: "MOVIE", createdAt: daysAgo(0), title: "Everywhere" }];
  mediaRequests = [
    { requestedBy: "u1", tmdbId: 10, mediaType: "MOVIE", status: "AVAILABLE", permanentlyDeclined: false, title: "Everywhere", createdAt: daysAgo(0) },
    // And a watchlist∩request pair on a second title: watchlist keeps the slot.
    { requestedBy: "u1", tmdbId: 30, mediaType: "MOVIE", status: "PENDING", permanentlyDeclined: false, title: "Listed+Requested", createdAt: daysAgo(0) },
  ];
  watchlistRows.push({ userId: "u1", tmdbId: 30, mediaType: "MOVIE", createdAt: daysAgo(2), title: "Listed+Requested" });
  suggestionsFor.set("movie:10", [movieItem(111)]);
  suggestionsFor.set("movie:30", [movieItem(222)]);

  const { candidates } = await computeSeeded("u1");
  const byId = new Map(candidates.map((c) => [c.tmdbId, c]));
  // 111: exactly one contribution from the HISTORY seed.
  assert.equal(byId.get(111)!.seedCount, 1);
  assert.equal(byId.get(111)!.reasonSource, "WATCH_HISTORY");
  assert.ok(Math.abs(byId.get(111)!.score - recency(1) * countF(1) * OBSCURITY) < 1e-9, "a triple-pool title contributes once");
  // 222: exactly one contribution, and the WATCHLIST seed kept the slot.
  assert.equal(byId.get(222)!.seedCount, 1);
  assert.equal(byId.get(222)!.reasonSource, "WATCHLIST");
});

test("request seeds: per-arrInstance duplicate rows collapse to one seed, newest wins", async () => {
  users = [{ id: "u1", plexUserId: null, jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  // The same title requested on the default AND the 4K instance (the unique
  // key permits one row per instance). One seed, dated by the newer row.
  mediaRequests = [
    { requestedBy: "u1", tmdbId: 10, mediaType: "MOVIE", status: "APPROVED", permanentlyDeclined: false, title: "Both Instances", createdAt: daysAgo(10) },
    { requestedBy: "u1", tmdbId: 10, mediaType: "MOVIE", status: "PENDING", permanentlyDeclined: false, title: "Both Instances", createdAt: daysAgo(2) },
  ];
  suggestionsFor.set("movie:10", [movieItem(111)]);

  const { candidates } = await computeSeeded("u1");
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].seedCount, 1, "two instance rows are one want");
  // Weight dated by the NEWER row (2d), not the older (10d).
  assert.ok(Math.abs(candidates[0].score - 1.5 * recency(2) * OBSCURITY) < 1e-9, `got ${candidates[0].score}`);
});

test("request seeds: the pool is capped at 24, newest first — a request-hoarder cannot monopolise the fan-out", async () => {
  users = [{ id: "u1", plexUserId: null, jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  // 30 distinct requested titles, strictly newer for lower ids. Only the 24
  // newest may seed: without the cap, every request a power user has ever
  // placed would fan out to TMDB on every cron run.
  mediaRequests = Array.from({ length: 30 }, (_, i) => ({
    requestedBy: "u1", tmdbId: 100 + i, mediaType: "MOVIE" as MT, status: "AVAILABLE" as const,
    permanentlyDeclined: false, title: `Req ${i}`, createdAt: daysAgo(i + 1),
  }));
  for (let i = 0; i < 30; i++) suggestionsFor.set(`movie:${100 + i}`, []);

  // On the SEED PLAN rather than on fetches — see the note in the "seed
  // SELECTION is the last MAX_WATCH_HISTORY_SEEDS titles played" test for why a
  // fetch stopped being an observable of selection once the live path went away.
  const { seeds } = await selectSeedPlan("u1");
  const seeded = new Set(seeds.map((sd) => sd.tmdbId));

  assert.equal(seeds.length, 24, "exactly the cap");
  assert.ok(seeded.has(100), "the newest request seeds");
  assert.ok(seeded.has(123), "the 24th-newest seeds");
  assert.ok(!seeded.has(124), "the 25th-newest does not");
});

test("request seeds: an AVAILABLE request seeds WITHOUT self-excluding — the kept classes stay recommendable", async () => {
  users = [{ id: "u1", plexUserId: null, jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  // Title 10 is an AVAILABLE request (deliberately KEPT recommendable by the
  // exclusion policy) and now also a seed. The blanket seed-fold would have
  // silently re-excluded it the moment it seeded — reversing that decision.
  mediaRequests = [
    { requestedBy: "u1", tmdbId: 10, mediaType: "MOVIE", status: "AVAILABLE", permanentlyDeclined: false, title: "Kept", createdAt: daysAgo(1) },
    { requestedBy: "u1", tmdbId: 20, mediaType: "MOVIE", status: "PENDING", permanentlyDeclined: false, title: "Open", createdAt: daysAgo(1) },
  ];
  // Seed 20's list contains BOTH request titles.
  suggestionsFor.set("movie:20", [movieItem(10), movieItem(30)]);
  suggestionsFor.set("movie:10", []);

  const { candidates } = await computeSeeded("u1");
  const ids = candidates.map((c) => c.tmdbId).sort((a, b) => a - b);
  assert.deepEqual(ids, [10, 30], "the AVAILABLE request title survives as a candidate; the PENDING one is excluded by status");
});

// ── cold-start fallback ───────────────────────────────────────────────────────

function seedFallbackPool(): void {
  const entry = (id: number, title: string, voteAverage: number, voteCount: number) => ({
    id, mediaType: "movie", title, overview: "o", posterPath: `/p${id}.jpg`, backdropPath: null,
    releaseDate: "2024-01-01", releaseYear: "2024", voteAverage, voteCount,
  });
  listCacheRows.set("trending:week", [entry(901, "Trend A", 7.2, 900), entry(902, "Trend B", 5.1, 800), entry(903, "Trend C", 8.1, 1200)]);
  listCacheRows.set("movies:popular", [entry(904, "Pop Movie", 6.9, 700)]);
  listCacheRows.set("tv:popular", []);
}

test("cold start with a PARTIAL pool: one list failing makes the shelf inconclusive — the stored shelf is kept", async () => {
  users = [{ id: "u1", plexUserId: null, jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  seedFallbackPool();
  // Trending is cached; the two popular lists have to be fetched, and TMDB is down.
  listCacheRows.delete("movies:popular");
  listCacheRows.delete("tv:popular");
  tmdbOutage = true;
  try {
    const { candidates, conclusive } = await computeSeeded("u1");
    assert.equal(conclusive, false, "a partly failed pool is not an answer");
    assert.deepEqual(candidates, []);
  } finally {
    tmdbOutage = false;
    __resetTmdbBackoffsForTests();
  }
});

test("cold start with a warm pool: an honest TRENDING shelf — no reasons, no chips, score 0", async () => {
  users = [{ id: "u1", plexUserId: null, jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  seedFallbackPool();
  // Exclusions still apply to a seedless user: 904 is hidden.
  hiddenItems = [{ userId: "u1", tmdbId: 904, mediaType: "MOVIE", createdAt: daysAgo(0) }];

  const { candidates, conclusive } = await computeSeeded("u1");
  assert.equal(conclusive, true, "a served pool is an authoritative answer");
  assert.deepEqual(
    candidates.map((c) => c.tmdbId).sort((a, b) => a - b),
    [901, 902, 903],
    "pool minus the hidden title",
  );
  for (const c of candidates) {
    assert.equal(c.reasonSource, "TRENDING");
    assert.equal(c.reasonTmdbId, null, "no fabricated reason");
    assert.equal(c.seedCount, 0);
    assert.equal(c.score, 0, "the engine has no relevance opinion on a fallback row");
  }
  // The order BLENDS trending position with quality — the prior refines the
  // trending order, it does not replace it. Transient score = poolPos × mult,
  // where mult = 1 + 0.9 × conf × (q − 0.65) over TMDB-only evidence
  // (weight 0.75×votes/(votes+1000), conf = weight/(weight+1)):
  //   901 (7.2 @ 900):  1.0000 × (1 + 0.9×0.2621×0.07)  = 1.0000 × 1.0165 = 1.0165
  //   902 (5.1 @ 800):  0.9524 × (1 − 0.9×0.2500×0.14)  = 0.9524 × 0.9685 = 0.9224
  //   903 (8.1 @ 1200): 0.9091 × (1 + 0.9×0.2903×0.16)  = 0.9091 × 1.0418 = 0.9471
  // So 902's genuinely bad rating drops it below 903 (the refinement), while
  // 903's mild edge does NOT overturn 901's two-slot trending lead. A pure
  // quality sort here would mean trending rank carries no signal at all.
  assert.deepEqual(candidates.map((c) => c.tmdbId), [901, 903, 902]);

  // Read path: labeled, tierless, reasonless.
  userRecRows = candidates.map((c, i) => ({
    id: `f${i}`, userId: "u1", tmdbId: c.tmdbId, mediaType: c.mediaType, title: c.title,
    overview: c.overview, posterPath: c.posterPath, backdropPath: c.backdropPath,
    releaseDate: c.releaseDate, voteAverage: c.voteAverage, score: c.score, rank: i,
    computedAt: daysAgo(0), reasonTmdbId: null, reasonTitle: null, reasonMediaType: null,
    reasonSource: "TRENDING" as never, seedCount: 0,
  }));
  const served = await getUserRecommendations("u1");
  assert.equal(served.length, 3);
  for (const m of served) {
    assert.equal((m as { fromTrendingFallback?: boolean }).fromTrendingFallback, true);
    assert.equal(m.matchTier, undefined, "a title picked for everyone never wears a match chip");
    assert.equal(m.recommendedBecause, undefined, "the all-four gate stays closed");
  }
});

test("thin shelf: fallback tops up BELOW every real pick, and tiers count only the real prefix", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1), title: "Seed" },
  ];
  suggestionsFor.set("movie:10", [movieItem(111), movieItem(222)]);
  seedFallbackPool();

  const { candidates } = await computeSeeded("u1");
  // 2 real + 4 fallback (whole pool fits inside the target).
  assert.equal(candidates.length, 6);
  assert.deepEqual(candidates.slice(0, 2).map((c) => c.reasonSource), ["WATCH_HISTORY", "WATCH_HISTORY"], "real picks first");
  assert.ok(candidates.slice(2).every((c) => c.reasonSource === "TRENDING"), "fallback strictly after");
  assert.deepEqual(candidates.map((c) => c.rank), [0, 1, 2, 3, 4, 5], "ranks are continuous across the boundary");

  // Read path: tiers over the 2 real rows only — ceil(2×0.1)=1 top — and never
  // on a TRENDING row even though the shelf is mostly fallback.
  userRecRows = candidates.map((c, i) => ({
    id: `m${i}`, userId: "u1", tmdbId: c.tmdbId, mediaType: c.mediaType, title: c.title,
    overview: c.overview, posterPath: c.posterPath, backdropPath: c.backdropPath,
    releaseDate: c.releaseDate, voteAverage: c.voteAverage, score: c.score, rank: i,
    computedAt: daysAgo(0), reasonTmdbId: c.reasonTmdbId, reasonTitle: c.reasonTitle,
    reasonMediaType: c.reasonMediaType, reasonSource: c.reasonSource as never, seedCount: c.seedCount,
  }));
  const served = await getUserRecommendations("u1");
  assert.deepEqual(
    served.map((m) => m.matchTier),
    ["top", undefined, undefined, undefined, undefined, undefined],
    "one real top-band pick; the fallback majority earns nothing",
  );
});

// ── corroboration cap ─────────────────────────────────────────────────────────

test("corroboration: amplification is decay-bounded — equal agreements can never sum unbounded", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  // Four equally-fresh seeds ALL pointing at candidate 999 first; a fifth seed
  // points only at candidate 111. Under the old unbounded sum 999 scored 4w;
  // decay-summed it scores w×(1 + 0.75 + 0.5625 + 0.421875) = 2.734375w — the
  // shape of the franchise-centroid fix: agreement still wins, but at a bounded
  // premium, so it can no longer bury every strong single-seed match under a
  // wall of small corroborations.
  playHistoryRows = Array.from({ length: 5 }, (_, i) => ({
    mediaServerUserId: "msu1", tmdbId: 10 + i, mediaType: "MOVIE" as MT,
    watched: true, startedAt: daysAgo(1), title: `Seed ${i}`,
  }));
  for (let i = 0; i < 4; i++) suggestionsFor.set(`movie:${10 + i}`, [movieItem(999)]);
  suggestionsFor.set("movie:14", [movieItem(111)]);

  const { candidates } = await computeSeeded("u1");
  const byId = new Map(candidates.map((c) => [c.tmdbId, c]));
  const w = recency(1) * countF(1); // each seed's weight at 1d, count 1
  assert.ok(Math.abs(byId.get(999)!.score - 2.734375 * (recency(1) * countF(1)) * OBSCURITY) < 1e-9, `got ${byId.get(999)!.score}`);
  assert.ok(byId.get(999)!.score < 4 * w * 0.9, "strictly below the unbounded sum");
  // The bound itself: even infinite equal corroborations converge to 4x one seed.
  assert.ok(byId.get(999)!.score < 4 * w * 0.9, "the 1/(1-0.75) = 4x ceiling holds");
  assert.ok(Math.abs(byId.get(111)!.score - w * 0.9) < 1e-9, "a single contribution is untouched by the decay");
  assert.equal(byId.get(999)!.seedCount, 4, "seedCount still reports every corroborator");
});

// ── abandoned-play dampening ──────────────────────────────────────────────────

test("abandoned: a settled low-completion bail dampens THAT title 0.3x — split-watch and fresh pauses do not", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [
    // The seed (watched, so it seeds and is excluded as a candidate).
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1), title: "Seed" },
    // 111: bailed at 15%, last touch 30d ago → DAMPENED.
    { mediaServerUserId: "msu1", tmdbId: 111, mediaType: "MOVIE", watched: false, startedAt: daysAgo(30), title: "Bailed", playDuration: 1080, duration: 7200 },
    // 222: two half-watches summing 90% — the weeknight split → NOT dampened.
    { mediaServerUserId: "msu1", tmdbId: 222, mediaType: "MOVIE", watched: false, startedAt: daysAgo(31), title: "Split A", playDuration: 3200, duration: 7200 },
    { mediaServerUserId: "msu1", tmdbId: 222, mediaType: "MOVIE", watched: false, startedAt: daysAgo(30), title: "Split B", playDuration: 3300, duration: 7200 },
    // 333: bailed at 10% but only 5 days ago — inside the settle window → NOT dampened.
    { mediaServerUserId: "msu1", tmdbId: 333, mediaType: "MOVIE", watched: false, startedAt: daysAgo(5), title: "Fresh Pause", playDuration: 720, duration: 7200 },
    // 444: no runtime recorded → ratio unjudgeable → NOT dampened.
    { mediaServerUserId: "msu1", tmdbId: 444, mediaType: "MOVIE", watched: false, startedAt: daysAgo(30), title: "No Runtime", playDuration: 700 },
  ];
  suggestionsFor.set("movie:10", [movieItem(111), movieItem(222), movieItem(333), movieItem(444)]);

  const { candidates } = await computeSeeded("u1");
  const byId = new Map(candidates.map((c) => [c.tmdbId, c]));
  const w = recency(1) * countF(1) * OBSCURITY; // seed weight × obscurity damp, at each position
  const pos = (i: number) => 1 / (1 + i / 10);
  assert.ok(Math.abs(byId.get(111)!.score - w * pos(0) * 0.3) < 1e-9, "the settled bail is dampened by exactly ABANDON_DAMP");
  assert.ok(Math.abs(byId.get(222)!.score - w * pos(1)) < 1e-9, "cumulative 90% playtime reads as in-progress, not abandoned");
  assert.ok(Math.abs(byId.get(333)!.score - w * pos(2)) < 1e-9, "a 5-day-old pause has not settled into a verdict");
  assert.ok(Math.abs(byId.get(444)!.score - w * pos(3)) < 1e-9, "no runtime, no judgement");
});

// ── seed selection is recency-first ──────────────────────────────────────────

test("seed SELECTION is the last MAX_WATCH_HISTORY_SEEDS titles played — a heavy old binge no longer takes a slot", async () => {
  // The selection key used to be play count, and PlayHistory writes one row per
  // EPISODE, so a long series could occupy the top slots forever while recent
  // films never seeded at all. The cap has to BITE for this to be observable,
  // so there are more distinct titles here than there are slots.
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  const BINGE_NEWEST_DAYS = 150;
  // Quarter-day steps so every one of the MAX_WATCH_HISTORY_SEEDS titles lands
  // INSIDE the 180-day window AND newer than the binge. Both halves are
  // load-bearing: a tail outside the window would be re-admitted by the
  // all-time top-up in recency order, and a tail older than the binge would let
  // recency (not the cap) be what excludes it — either way the test would pass
  // under count-first ordering too and prove nothing. Asserted below.
  const STEP_DAYS = 0.25;
  const oldestRecentDays = 1 + (MAX_WATCH_HISTORY_SEEDS - 1) * STEP_DAYS;
  assert.ok(oldestRecentDays < 180, "every recent title must sit inside the 180-day window");
  assert.ok(oldestRecentDays < BINGE_NEWEST_DAYS, "every recent title must be NEWER than the binge");

  playHistoryRows = [
    // Exactly MAX_WATCH_HISTORY_SEEDS recent titles, one play each.
    ...Array.from({ length: MAX_WATCH_HISTORY_SEEDS }, (_, i) => ({
      mediaServerUserId: "msu1", tmdbId: 1000 + i, mediaType: "MOVIE" as MT,
      watched: true, startedAt: daysAgo(1 + i * STEP_DAYS), title: `Recent ${i}`,
    })),
    // A series with 50 plays, INSIDE the 180-day window but older than every
    // title above. Under count-first it was seed #1 by a wide margin and pushed
    // the oldest recent title out; under recency-first it is one past the cap
    // and never seeds.
    ...Array.from({ length: 50 }, (_, i) => ({
      mediaServerUserId: "msu1", tmdbId: 5000, mediaType: "TV" as MT,
      watched: true, startedAt: daysAgo(BINGE_NEWEST_DAYS + i), title: "Heavy Binge",
    })),
  ];
  for (let i = 0; i < MAX_WATCH_HISTORY_SEEDS; i++) suggestionsFor.set(`movie:${1000 + i}`, [movieItem(9000 + i)]);
  suggestionsFor.set("tv:5000", [tvItem(9999)]);

  // Asserted on the SEED PLAN, not on which titles got fetched. Since the engine
  // lost its live path, the fan-out is the graph build — and that builds every
  // library/history title it can reach, seeded or not, so a fetch no longer
  // tells you anything about selection. The plan is what selection produces and
  // what the build is handed, so it is now both the more direct observable and
  // the correct one.
  const { seeds } = await selectSeedPlan("u1");
  const seeded = new Set(seeds.map((sd) => `${sd.mediaType}:${sd.tmdbId}`));

  assert.equal(seeds.length, MAX_WATCH_HISTORY_SEEDS, "exactly the cap");
  assert.ok(seeded.has("MOVIE:1000"), "the most recent title seeds");
  assert.ok(
    seeded.has(`MOVIE:${1000 + MAX_WATCH_HISTORY_SEEDS - 1}`),
    "the last title inside the cap seeds",
  );
  assert.ok(
    !seeded.has("TV:5000"),
    `the 50-play binge is #${MAX_WATCH_HISTORY_SEEDS + 1} by recency and must NOT seed, despite dwarfing every other title on play count`,
  );
});

// ── language consistency ─────────────────────────────────────────────────────

test("language: a one-off foreign title is de-emphasised, but a substantial second language is kept", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  // 13 equally-recent seeds, each contributing EXACTLY ONE suggestion at
  // position 0. That is what makes this test about language and nothing else:
  // seed weights are identical and positional decay is constant, so any score
  // difference can only come from the language factor. (An earlier version let
  // the foreign titles sit at position 1, and passed with the factor disabled —
  // positional decay alone explained the gap.)
  playHistoryRows = Array.from({ length: 13 }, (_, i) => ({
    mediaServerUserId: "msu1", tmdbId: 10 + i, mediaType: "MOVIE" as MT,
    watched: true, startedAt: daysAgo(1), title: `Seed ${i}`,
  }));
  // 10 English, 2 Japanese (a real second taste, 2/13 = 15.4% — just over
  // LANGUAGE_FULL_SHARE), 1 Korean (1/13 = 7.7% — a one-off, well under it).
  for (let i = 0; i < 10; i++) suggestionsFor.set(`movie:${10 + i}`, [{ ...movieItem(500 + i), original_language: "en" }]);
  suggestionsFor.set("movie:20", [{ ...movieItem(600), original_language: "ja" }]);
  suggestionsFor.set("movie:21", [{ ...movieItem(601), original_language: "ja" }]);
  suggestionsFor.set("movie:22", [{ ...movieItem(700), original_language: "ko" }]);

  const { candidates } = await computeSeeded("u1");
  const byId = new Map(candidates.map((c) => [c.tmdbId, c]));
  const en = byId.get(500)!;
  const ja = byId.get(600)!;
  const ko = byId.get(700)!;

  // ja clears the full-share threshold, so it is NOT discounted at all.
  assert.ok(Math.abs(ja.score - en.score) < 1e-9, "a substantial second language is untouched");

  // ko is under the threshold: factor = 0.35 + 0.65 × (1/13) / 0.15 = 0.6833…
  assert.ok(ko.score < ja.score, "the one-off language is de-emphasised");
  assert.ok(
    Math.abs(ko.score / en.score - (0.35 + 0.65 * (1 / 13) / 0.15)) < 1e-9,
    `expected the documented factor, got ratio ${ko.score / en.score}`,
  );

  // De-emphasis is a MULTIPLIER, not a filter: the Korean title still appears.
  assert.ok(ko.score > 0, "a de-emphasised language is still present, not removed");
});

test("language: with only one language present, nothing is penalised", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1), title: "Seed" },
  ];
  suggestionsFor.set("movie:10", [{ ...movieItem(555), original_language: "en" }]);

  const { candidates } = await computeSeeded("u1");
  // Share is 1.0, so languageFactor is exactly 1 and the score is the raw
  // contribution times only OBSCURITY_DAMP (unrated, vote_count 0) — a
  // monolingual viewer must not be silently scaled down by LANGUAGE.
  // 1.0 (type) × recency(1d) × count(1) × position(0) × 0.9
  //   = recency(1d) × 0.9
  assert.ok(Math.abs(candidates[0].score - recency(1) * OBSCURITY) < 1e-12, `score was ${candidates[0].score}`);
});

test("language: a title with no language recorded is left alone", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = Array.from({ length: 6 }, (_, i) => ({
    mediaServerUserId: "msu1", tmdbId: 10 + i, mediaType: "MOVIE" as MT,
    watched: true, startedAt: daysAgo(1), title: `Seed ${i}`,
  }));
  for (let i = 0; i < 5; i++) suggestionsFor.set(`movie:${10 + i}`, [{ ...movieItem(500 + i), original_language: "en" }]);
  // No original_language on this one — missing metadata is not evidence of
  // anything, so it must not be treated as a rare language and demoted.
  suggestionsFor.set("movie:15", [movieItem(900)]);

  const { candidates } = await computeSeeded("u1");
  const unknown = candidates.find((c) => c.tmdbId === 900)!;
  const english = candidates.find((c) => c.tmdbId === 500)!;
  assert.ok(Math.abs(unknown.score - english.score) < 1e-9, "an unknown language scores exactly as the dominant one");
});

// ── quality prior ────────────────────────────────────────────────────────────

test("quality: better-rated candidates outrank equally-relevant worse-rated ones", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1), title: "Seed" },
  ];
  // Same seed, adjacent positions — so relevance is near-identical and the
  // acclaimed title starts marginally BEHIND on position alone. Only the
  // ratings can reorder them, which is the point of the test.
  suggestionsFor.set("movie:10", [
    { ...movieItem(111), original_language: "en" }, // panned, but listed first
    { ...movieItem(222), original_language: "en" }, // acclaimed, listed second
  ]);
  seedRatings(111, "movie", { imdbRating: "3.1", rottenTomatoes: "18", metacritic: "24" });
  seedRatings(222, "movie", { imdbRating: "8.6", rottenTomatoes: "94", metacritic: "88" });

  const { candidates } = await computeSeeded("u1");
  assert.deepEqual(
    candidates.map((c) => c.tmdbId),
    [222, 111],
    "the acclaimed title overtakes despite starting lower on relevance",
  );
});

test("quality: an unrated title is neutral — never penalised against a rated one", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1), title: "Seed" },
  ];
  suggestionsFor.set("movie:10", [
    { ...movieItem(111), original_language: "en" }, // rated BADLY, listed first
    { ...movieItem(222), original_language: "en" }, // no ratings at all, second
  ]);
  seedRatings(111, "movie", { imdbRating: "2.0", rottenTomatoes: "9", metacritic: "12" });

  const { candidates } = await computeSeeded("u1");
  // Ratings coverage is partial by design (OMDB is quota-bound), so "unrated"
  // must never be read as "bad" — otherwise the shelf silently becomes
  // whatever the rating providers happened to cover.
  assert.deepEqual(
    candidates.map((c) => c.tmdbId),
    [222, 111],
    "the unrated title keeps its full relevance score and passes the panned one",
  );
});

test("quality: a ratings outage degrades to relevance-only instead of failing the run", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1), title: "Seed" },
  ];
  suggestionsFor.set("movie:10", [movieItem(111), movieItem(222)]);

  // The ratings read itself throws — a DB blip, a provider client fault.
  const original = prisma.tmdbCache.findMany;
  (prisma.tmdbCache as { findMany: unknown }).findMany = async () => {
    throw new Error("ratings backend unavailable");
  };
  try {
    const { candidates, conclusive } = await computeSeeded("u1");
    assert.equal(conclusive, true, "a ratings failure must not be read as a TMDB outage");
    assert.deepEqual(candidates.map((c) => c.tmdbId), [111, 222], "relevance order stands");
  } finally {
    (prisma.tmdbCache as { findMany: unknown }).findMany = original;
  }
});

test("quality: IMDb vote depth decides — a million-vote 8.6 overtakes a 200-vote 9.2", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1), title: "Seed" },
  ];
  // The thin-stellar title sits FIRST (higher relevance via position); only
  // vote-depth weighting can flip the order. Both mutations this pin exists
  // for restore the old behavior and fail it: ignore the vote counts (every
  // IMDb rating at anchor weight) and 111's 9.2 wins on raw score; drop the
  // confidence scaling (multiplier at full strength regardless of evidence)
  // and it wins the same way. Under the pre-rework flat mean it also won —
  // this test fails on that code, which is how it earns its keep.
  suggestionsFor.set("movie:10", [
    { ...movieItem(111), original_language: "en" }, // stellar on paper, 200 voters
    { ...movieItem(222), original_language: "en" }, // a hair lower, a million voters
  ]);
  seedRatings(111, "movie", { imdbRating: "9.2", imdbVotes: "200" });
  // OMDB delivers counts comma-formatted — this exercises that parse in situ.
  seedRatings(222, "movie", { imdbRating: "8.6", imdbVotes: "1,000,000" });

  const { candidates } = await computeSeeded("u1");
  assert.deepEqual(
    candidates.map((c) => c.tmdbId),
    [222, 111],
    "the deep-voted verdict overtakes the thin one despite starting lower on relevance",
  );

  // Exact scores: IMDb is the only participating source (movieItem carries no
  // vote_count, so the TMDB term abstains), weight 3×votes/(votes+5000),
  // confidence ev/(ev+1), multiplier 1 + 0.9×conf×(q−0.65).
  const byId = new Map(candidates.map((c) => [c.tmdbId, c]));
  const w = recency(1) * countF(1); // seed weight at 1d, count 1
  const conf = (ev: number) => ev / (ev + 1);
  const thin = 3 * (200 / 5200);
  const deep = 3 * (1_000_000 / 1_005_000);
  assert.ok(
    Math.abs(byId.get(111)!.score - w * (1 + 0.9 * conf(thin) * (0.92 - 0.65))) < 1e-9,
    `got ${byId.get(111)!.score}`,
  );
  assert.ok(
    Math.abs(byId.get(222)!.score - w * (1 / 1.1) * (1 + 0.9 * conf(deep) * (0.86 - 0.65))) < 1e-9,
    `got ${byId.get(222)!.score}`,
  );
});

test("qualityScoreOf: IMDb anchors by vote depth; comma counts parse; the excluded aggregates stay out", () => {
  const base = {
    id: 1, mediaType: "movie" as const, title: "", overview: "",
    posterPath: null, backdropPath: null, releaseDate: null, releaseYear: null,
    voteAverage: 0,
  };

  // Deep-voted IMDb outweighs a contradicting thin source ~6:1 — the blend
  // lands IMDb-side, not at the flat mean (0.6) the old prior produced.
  const deep = 3 * (1_000_000 / 1_005_000);
  const v = qualityScoreOf({ ...base, imdbRating: "8.0", imdbVotes: "1000000", traktRating: "40" })!;
  assert.ok(Math.abs(v.quality - (0.8 * deep + 0.4 * 0.5) / (deep + 0.5)) < 1e-9, `got ${v.quality}`);
  assert.ok(v.quality > 0.72, "IMDb-led: a lone Trakt 40% cannot drag an anchored 8.0 toward it");
  assert.ok(Math.abs(v.evidence - (deep + 0.5)) < 1e-9, `got ${v.evidence}`);

  // OMDB's comma-formatted count and MDBList's bare form are the same number.
  assert.deepEqual(
    qualityScoreOf({ ...base, imdbRating: "8.0", imdbVotes: "1,000,000" }),
    qualityScoreOf({ ...base, imdbRating: "8.0", imdbVotes: "1000000" }),
  );

  // A rating with no usable count is trusted at the flat unknown-votes weight
  // — never anchor strength on unproven depth, never dropped either.
  for (const votes of [undefined, null, "N/A", "0"]) {
    const u = qualityScoreOf({ ...base, imdbRating: "8.0", imdbVotes: votes })!;
    assert.equal(u.evidence, 1, `votes=${String(votes)} must read as unknown`);
    assert.equal(u.quality, 0.8);
  }

  // The three newly-admitted community sources participate on their own scales.
  const lb = qualityScoreOf({ ...base, letterboxdRating: "4.6" })!;
  assert.ok(Math.abs(lb.quality - 4.6 / 5) < 1e-12);
  assert.equal(lb.evidence, 0.75);
  const mal = qualityScoreOf({ ...base, malRating: "8.4" })!;
  assert.ok(Math.abs(mal.quality - 0.84) < 1e-12);
  assert.equal(mal.evidence, 0.75);
  const aud = qualityScoreOf({ ...base, rtAudienceScore: "88%" })!;
  assert.ok(Math.abs(aud.quality - 0.88) < 1e-12);
  assert.equal(aud.evidence, 0.5);

  // Deliberately excluded: mdblistScore aggregates the same per-source ratings
  // already blended (admitting it double-counts them), and Ebert is a single
  // critic on a 4-star scale. Alone they must produce NO verdict.
  assert.equal(qualityScoreOf({ ...base, mdblistScore: "95", rogerEbertRating: "4" }), null);
});

// ── exclusion wider than the chosen seeds ────────────────────────────────────

test("exclusion covers the FULL current watchlist and watched-set, not just the chosen seeds", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1) },
    // Watched, and must never come back as a suggestion.
    { mediaServerUserId: "msu1", tmdbId: 700, mediaType: "MOVIE", watched: true, startedAt: daysAgo(9) },
  ];
  // 6 watchlist rows. 800 is on the watchlist, so it must be excluded too.
  watchlistRows = [
    { userId: "u1", tmdbId: 301, mediaType: "MOVIE", createdAt: daysAgo(0) },
    { userId: "u1", tmdbId: 302, mediaType: "MOVIE", createdAt: daysAgo(1) },
    { userId: "u1", tmdbId: 303, mediaType: "MOVIE", createdAt: daysAgo(2) },
    { userId: "u1", tmdbId: 304, mediaType: "MOVIE", createdAt: daysAgo(3) },
    { userId: "u1", tmdbId: 305, mediaType: "MOVIE", createdAt: daysAgo(4) },
    { userId: "u1", tmdbId: 800, mediaType: "MOVIE", createdAt: daysAgo(5) },
  ];
  // Seed 10's suggestions include both of those plus one genuinely new title.
  suggestionsFor.set("movie:10", [movieItem(700), movieItem(800), movieItem(555)]);
  for (const id of [301, 302, 303, 304, 305]) suggestionsFor.set(`movie:${id}`, []);

  const result = await computeSeeded("u1");
  assert.deepEqual(result.candidates.map((c) => c.tmdbId).sort((a, b) => a - b), [555]);
  // Seed 10 answered, so this empty-after-exclusion answer is trustworthy.
  assert.equal(result.conclusive, true);
});

// ── warmRecommendationsCache: per-user transactions + active cohort ─────────

test("warmRecommendationsCache: one $transaction per eligible user, and the active cohort excludes deactivated/purged/dormant accounts", async () => {
  users = [
    { id: "active", plexUserId: "p-active", jellyfinUserId: null, deactivatedAt: null, purgedAt: null },
    { id: "dormant", plexUserId: "p-dormant", jellyfinUserId: null, deactivatedAt: null, purgedAt: null },
    { id: "deactivated", plexUserId: "p-deact", jellyfinUserId: null, deactivatedAt: daysAgo(2), purgedAt: null },
    { id: "purged", plexUserId: "p-purged", jellyfinUserId: null, deactivatedAt: daysAgo(10), purgedAt: daysAgo(9) },
  ];
  mediaServerUsers = [
    { id: "msu-active", source: "plex", sourceUserId: "p-active", userId: "active" },
    { id: "msu-dormant", source: "plex", sourceUserId: "p-dormant", userId: "dormant" },
  ];
  authSessions = [
    { userId: "active", lastSeenAt: daysAgo(1) }, // within the 30-day window
    { userId: "dormant", lastSeenAt: daysAgo(45) }, // outside the window
    { userId: "deactivated", lastSeenAt: daysAgo(1) },
    { userId: "purged", lastSeenAt: daysAgo(1) },
  ];
  playHistoryRows = [{ mediaServerUserId: "msu-active", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1) }];
  suggestionsFor.set("movie:10", [movieItem(500)]);

  const result = await warmRecommendationsCache();

  assert.equal(result.usersEligible, 1, "only the active, non-deactivated, non-purged, recently-seen user is eligible");
  assert.equal(result.usersUpdated, 1);
  assert.equal(result.usersFailed, 0);
  assert.equal(result.usersSkipped, 0);
  assert.equal(result.candidatesWritten, 1);
  assert.equal(userRecTransactionCalls, 1, "exactly one transaction — never one spanning all users");
  assert.deepEqual(
    userRecRows.map((r) => [r.userId, r.tmdbId]),
    [["active", 500]],
  );
});

// ── getUserRecommendations: read path + drift re-filtering ──────────────────

test("getUserRecommendations: an empty cache returns [] without querying current watchlist/history state", async () => {
  const result = await getUserRecommendations("nobody-cached");
  assert.deepEqual(result, []);
  assert.equal(watchlistFindManyCalls, 0);
});

test("getUserRecommendations: drift re-filtering drops a cached candidate the user has SINCE watchlisted or watched", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  userRecRows = [
    {
      id: "r1", userId: "u1", tmdbId: 500, mediaType: "MOVIE", title: "Since Watchlisted",
      overview: "o", posterPath: "/p.jpg", backdropPath: "/b.jpg", releaseDate: "2020-01-01",
      voteAverage: 7, score: 3, rank: 0, computedAt: daysAgo(1),
    },
    {
      id: "r2", userId: "u1", tmdbId: 600, mediaType: "MOVIE", title: "Since Watched",
      overview: "o", posterPath: "/p.jpg", backdropPath: "/b.jpg", releaseDate: "2020-01-01",
      voteAverage: 7, score: 2, rank: 1, computedAt: daysAgo(1),
    },
    {
      id: "r3", userId: "u1", tmdbId: 700, mediaType: "MOVIE", title: "Still Fresh",
      overview: "o", posterPath: "/p.jpg", backdropPath: "/b.jpg", releaseDate: "2020-01-01",
      voteAverage: 7, score: 1, rank: 2, computedAt: daysAgo(1),
    },
  ];
  // Drift since the cron last ran: the user watchlisted 500 and watched 600.
  watchlistRows = [{ userId: "u1", tmdbId: 500, mediaType: "MOVIE", createdAt: daysAgo(0) }];
  playHistoryRows = [{ mediaServerUserId: "msu1", tmdbId: 600, mediaType: "MOVIE", watched: true, startedAt: daysAgo(0) }];

  const result = await getUserRecommendations("u1");
  assert.deepEqual(
    result.map((m) => m.id),
    [700],
  );
  const only = result[0];
  assert.equal(only.mediaType, "movie"); // lowercased for TmdbMedia, unlike the Prisma enum
  assert.equal(only.releaseYear, "2020"); // derived from releaseDate, not stored separately
});

test("getUserRecommendations asks about the STORED titles only — every user-scoped read is narrowed to their ids", async () => {
  // The read-time filter only ever decides about the stored shelf, so reading a
  // heavy viewer's whole history on every home and /for-you render was waste.
  // The compute-time exclusion still reads everything (same reader, no list).
  linkUser();
  userRecRows = [storedRec("u1", 500), { ...storedRec("u1", 700), id: "r700", mediaType: "TV", rank: 1 }];
  type Where = { where?: { tmdbId?: unknown } };
  const reads: { name: string; tmdbId: unknown }[] = [];
  const spies: [Record<string, unknown>, string, string][] = [
    [prisma.watchlistItem as never, "findMany", "watchlist"],
    [prisma.playHistory as never, "groupBy", "playHistory"],
    [prisma.hiddenItem as never, "findMany", "hidden"],
    [prisma.mediaRequest as never, "findMany", "requests"],
    [prisma.deletionVote as never, "findMany", "votes"],
    [prisma.traktWatchedItem as never, "findMany", "traktHistory"],
    [prisma.serverWatchedTitle as never, "findMany", "serverHistory"],
    [prisma.traktRating as never, "findMany", "traktRatings"],
  ];
  const originals = spies.map(([model, method]) => model[method]);
  spies.forEach(([model, method, name], i) => {
    const real = originals[i] as (a: Where) => unknown;
    model[method] = (args: Where) => {
      reads.push({ name, tmdbId: args.where?.tmdbId });
      return real(args);
    };
  });
  try {
    await getUserRecommendations("u1");
    assert.deepEqual(reads.map((r) => r.name).sort(), spies.map(([, , name]) => name).sort(), "every user-scoped reader ran once");
    for (const r of reads) assert.deepEqual(r.tmdbId, { in: [500, 700] }, `${r.name} is narrowed to the stored ids`);

    reads.length = 0;
    await computeRecommendationsForUser("u1");
    const exclusion = reads.filter((r) => r.name === "hidden" || r.name === "votes");
    assert.ok(exclusion.length > 0);
    for (const r of exclusion) assert.equal(r.tmdbId, undefined, `the compute-time ${r.name} read is not narrowed`);
  } finally {
    spies.forEach(([model, method], i) => { model[method] = originals[i]; });
  }
});

// ── inconclusive vs legitimately-empty ──────────────────────────────────────

function storedRec(userId: string, tmdbId: number): UserRecRow {
  return {
    id: `rec-${userId}-${tmdbId}`, userId, tmdbId, mediaType: "MOVIE",
    title: `Movie ${tmdbId}`, overview: null, posterPath: null, backdropPath: null,
    releaseDate: null, voteAverage: 7, score: 1, rank: 0, computedAt: daysAgo(1),
  };
}

test("a TMDB outage yields an INCONCLUSIVE empty, not an authoritative one", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [{ mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1) }];
  suggestionsFor.set("movie:10", [movieItem(500)]);
  tmdbOutage = true;

  const result = await computeSeeded("u1");
  assert.deepEqual(result.candidates, []);
  assert.equal(result.conclusive, false, "seeds existed but nothing came back — the caller must not trust this empty");
});

test("upstream answering with everything already excluded is a CONCLUSIVE empty", async () => {
  // The discrimination that matters: empty alone must not imply inconclusive, or
  // a user who has genuinely watched every suggestion keeps stale rows forever.
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1) },
    { mediaServerUserId: "msu1", tmdbId: 700, mediaType: "MOVIE", watched: true, startedAt: daysAgo(9) },
  ];
  suggestionsFor.set("movie:10", [movieItem(700)]); // the only suggestion is already watched

  const result = await computeSeeded("u1");
  assert.deepEqual(result.candidates, []);
  assert.equal(result.conclusive, true, "a real answer that filters down to nothing is authoritative");
});

// ── warmRecommendationsCache: never replace good rows with an outage ────────

test("warmRecommendationsCache: a TMDB outage KEEPS existing recommendations and opens no transaction", async () => {
  // The write is delete-then-insert, so an inconclusive empty used to clear the
  // shelf — and, because the compute resolves rather than throws, be counted as a
  // successful update. Every active user would be wiped by one bad cron run.
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  authSessions = [{ userId: "u1", lastSeenAt: daysAgo(1) }];
  playHistoryRows = [{ mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1) }];
  userRecRows = [storedRec("u1", 500), storedRec("u1", 501)];
  tmdbOutage = true;

  const result = await warmRecommendationsCache();

  assert.deepEqual(userRecRows.map((r) => r.tmdbId).sort((a, b) => a - b), [500, 501], "yesterday's recommendations must survive");
  assert.equal(userRecTransactionCalls, 0, "no destructive replace may even be attempted");
  assert.equal(result.usersSkipped, 1);
  assert.equal(result.usersUpdated, 0, "a skipped user must NOT be reported as updated");
  assert.equal(result.candidatesWritten, 0);
});

test("warmRecommendationsCache: a CONCLUSIVE empty still clears the user's stale rows", async () => {
  // Counterpart to the test above — pins that the guard did not simply stop the
  // cron from ever clearing anything.
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  authSessions = [{ userId: "u1", lastSeenAt: daysAgo(1) }];
  playHistoryRows = [
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1) },
    { mediaServerUserId: "msu1", tmdbId: 700, mediaType: "MOVIE", watched: true, startedAt: daysAgo(9) },
  ];
  suggestionsFor.set("movie:10", [movieItem(700)]);
  userRecRows = [storedRec("u1", 500)];

  const result = await warmRecommendationsCache();

  assert.deepEqual(userRecRows, [], "an authoritative empty answer must clear the shelf");
  assert.equal(userRecTransactionCalls, 1);
  assert.equal(result.usersUpdated, 1);
  assert.equal(result.usersSkipped, 0);
});

// ── the server-wide graph: no per-user upstream query ───────────────────────
// These are the pins for the split the engine hangs on — a seed's suggestion
// list and a candidate's quality verdict are properties of the TITLE, computed
// once for the whole server, so a user's pass must reach neither TMDB nor the
// ratings cache when the graph covers them.

test("graph-served seeds: the engine reads the precomputed edges and makes NO TMDB request", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [{ mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1) }];
  // The scripted fetch would answer this seed too — if the engine asked. It must not.
  suggestionsFor.set("movie:10", [movieItem(999)]);
  seedGraph({ tmdbId: 10, mediaType: "MOVIE" }, [{ tmdbId: 500, mediaType: "MOVIE" }]);

  const { candidates, conclusive } = await computeRecommendationsForUser("u1");

  assert.deepEqual(candidates.map((c) => c.tmdbId), [500], "the graph's edge won, not the live fetch");
  assert.equal(conclusive, true);
  assert.equal(
    fetchCalls.some((p) => /\/(similar|recommendations)$/.test(p)),
    false,
    "a graph-covered seed must not be fanned out to TMDB per user",
  );
});

test("after a refresh, a compute makes NO upstream call at all — the pool read is a warm hit too", async () => {
  // The suggestion fan-out is not quite the whole story: buildFallbackCandidates
  // tops a thin shelf up from trending/popular DURING the compute. Those are
  // instance-wide coalesced caches rather than per-user work, but on a cold one
  // the first user of a cycle would still pay for the fetch — so the refresh
  // reads them itself (warmFallbackPool), immediately before the fan-out. This
  // pins that ordering by its only observable consequence.
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [{ mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1) }];
  suggestionsFor.set("movie:10", [movieItem(500)]);
  // A pool with something in it. An EMPTY pool is deliberately never cached
  // (tmdb.ts's don't-cache-an-empty guard), so it can never be warm and this
  // test would pass for the wrong reason — it would be measuring an absent
  // feature rather than a warm one.
  listFixtures.set("/trending/all/week", [{ ...movieItem(901), media_type: "movie" as const }]);
  listFixtures.set("/movie/popular", [movieItem(902)]);
  listFixtures.set("/tv/popular", [tvItem(903)]);

  await refreshRecommendationGraph({ required: [{ tmdbId: 10, mediaType: "MOVIE" }] });
  assert.ok(
    fetchCalls.some((p) => p.includes("/trending/all/week")),
    "the refresh is what pays for the pool",
  );
  fetchCalls.length = 0;

  const { candidates } = await computeRecommendationsForUser("u1");

  assert.equal(candidates[0]?.tmdbId, 500, "the real pick leads");
  assert.ok(
    candidates.slice(1).every((c) => c.reasonSource === "TRENDING"),
    "and the thin shelf was topped up from the pool — i.e. the pool path really did run",
  );
  assert.deepEqual(fetchCalls, [], "the compute path makes NO upstream call of any kind");
});

test("graph-served seeds: ONE edge query covers every seed, not one per seed", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1) },
    { mediaServerUserId: "msu1", tmdbId: 11, mediaType: "MOVIE", watched: true, startedAt: daysAgo(2) },
    { mediaServerUserId: "msu1", tmdbId: 12, mediaType: "TV", watched: true, startedAt: daysAgo(3) },
  ];
  seedGraph({ tmdbId: 10, mediaType: "MOVIE" }, [{ tmdbId: 500, mediaType: "MOVIE" }]);
  seedGraph({ tmdbId: 11, mediaType: "MOVIE" }, [{ tmdbId: 501, mediaType: "MOVIE" }]);
  seedGraph({ tmdbId: 12, mediaType: "TV" }, [{ tmdbId: 502, mediaType: "TV" }]);

  const { candidates } = await computeRecommendationsForUser("u1");

  assert.deepEqual(candidates.map((c) => c.tmdbId).sort((a, b) => a - b), [500, 501, 502]);
  assert.equal(edgeFindManyCalls, 1, "three seeds, one query");
});

test("a graph-covered seed with ZERO suggestions is not re-fetched — covered is not the same as edge-bearing", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [{ mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1) }];
  suggestionsFor.set("movie:10", [movieItem(999)]);
  // Stamped as refreshed, but TMDB genuinely had nothing for it: no edges.
  seedGraph({ tmdbId: 10, mediaType: "MOVIE" }, []);

  const { candidates, conclusive } = await computeRecommendationsForUser("u1");

  assert.deepEqual(candidates, [], "an edgeless covered seed contributes nothing");
  assert.equal(
    conclusive,
    true,
    "but it is a real ANSWER, not an outage: full coverage is authoritative even when the answer is empty",
  );
  assert.equal(
    fetchCalls.some((p) => /\/movie\/10\//.test(p)),
    false,
    "without the node probe this seed would look uncovered and re-fetch for every user, forever",
  );
});

test("an uncovered seed contributes NOTHING and makes the run inconclusive — the build is what closes the gap", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [{ mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1) }];
  // A watchlist entry added since the last graph refresh — the case the removed
  // fallback used to cover.
  watchlistRows = [{ userId: "u1", tmdbId: 20, mediaType: "MOVIE", createdAt: daysAgo(0) }];
  seedGraph({ tmdbId: 10, mediaType: "MOVIE" }, [{ tmdbId: 500, mediaType: "MOVIE" }]);
  suggestionsFor.set("movie:10", [movieItem(500)]);
  suggestionsFor.set("movie:20", [movieItem(501)]);

  // Computing against the graph AS IT STANDS: seed 20 is uncovered and there is
  // nowhere else to look, so it contributes nothing…
  const bare = await computeRecommendationsForUser("u1");
  assert.deepEqual(bare.candidates.map((c) => c.tmdbId), [500]);
  assert.equal(
    fetchCalls.some((p) => /\/movie\/20\//.test(p)),
    false,
    "and NOTHING reaches TMDB to make up the difference — that is the point of the cutover",
  );
  // …and the half-covered answer is refused the right to replace the shelf.
  assert.equal(bare.conclusive, false, "1 of 2 seeds covered is below the coverage floor");

  // The cron shape closes it: seeds are selected first, the graph is built for
  // exactly that union, and only then is anything computed.
  const seeded = await computeSeeded("u1");
  assert.deepEqual(seeded.candidates.map((c) => c.tmdbId).sort((a, b) => a - b), [500, 501]);
  assert.equal(seeded.conclusive, true, "full coverage is authoritative");
});

test("a precomputed quality verdict re-ranks the shelf WITHOUT any ratings query", async () => {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [{ mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1) }];
  // 500 leads on relevance (position 0 beats position 1)…
  seedGraph({ tmdbId: 10, mediaType: "MOVIE" }, [
    { tmdbId: 500, mediaType: "MOVIE", voteCount: 5000 },
    { tmdbId: 501, mediaType: "MOVIE", voteCount: 5000 },
  ]);
  // …and loses it to the stored verdicts, which is the prior doing its job.
  seedVerdict(500, "MOVIE", 0.2, 3);
  seedVerdict(501, "MOVIE", 1.0, 3);

  const { candidates } = await computeRecommendationsForUser("u1");

  assert.deepEqual(candidates.map((c) => c.tmdbId), [501, 500], "the quality prior overturned the relevance order");
  assert.equal(ratingsCacheReads, 0, "every candidate already had a verdict — nothing may re-derive it per user");
});

test("a stored null verdict damps; a title the graph has not rated is left completely alone", async () => {
  // The two null states, which is the whole reason qualityRatedAt is a separate
  // column. With no live lookup left to paper over the difference, collapsing
  // them would silently penalise every title the ratings pass has not reached
  // yet — i.e. most of a young instance's catalogue.
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [{ mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1) }];
  seedGraph({ tmdbId: 10, mediaType: "MOVIE" }, [
    // voteAverage 0 throughout, so TMDB abstains from the prior for all three
    // and the ONLY multiplier in play is the damp this test is measuring.
    // ASKED, and nobody answered — the damp's actual meaning.
    { tmdbId: 500, mediaType: "MOVIE", voteAverage: 0, voteCount: 0 },
    // NOT YET ASKED. Just as obscure, and must be untouched.
    { tmdbId: 501, mediaType: "MOVIE", voteAverage: 0, voteCount: 0 },
    // The control: not asked either, but with a real audience. Pins the base.
    { tmdbId: 502, mediaType: "MOVIE", voteAverage: 0, voteCount: 5000 },
  ]);
  seedVerdict(500, "MOVIE", null, 0);

  const { candidates } = await computeRecommendationsForUser("u1");
  const score = new Map(candidates.map((c) => [c.tmdbId, c.score]));

  assert.equal(ratingsCacheReads, 0, "nothing may reach the ratings path — there is no live path any more");
  // 502 sits at position 2 and is untouched, so it pins the seed's base weight:
  // base = score(502) x positionFactor(2)^-1 = score(502) x 1.2.
  const base = (score.get(502) ?? 0) * 1.2;
  assert.ok(base > 0);
  assert.ok(
    Math.abs((score.get(500) ?? 0) - base * 0.9) < 1e-9,
    "a STORED null verdict damps the obscure candidate by exactly OBSCURITY_DAMP",
  );
  assert.ok(
    Math.abs((score.get(501) ?? 0) - base / 1.1) < 1e-9,
    "an UNRATED candidate keeps its relevance score exactly — absence of data is not a bad review",
  );
});

test("a node that exists only as a SUGGESTION SOURCE is not read as an unrated verdict", async () => {
  // 500 is a library title the graph has built edges FOR, so it already has a
  // node row — with suggestionsRefreshedAt stamped and qualityRatedAt still
  // null. It is also, separately, a candidate here. Reading that row as a
  // verdict would declare "asked, nobody answered" about a title nobody has
  // asked about, and damp it for being obscure on no evidence at all.
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [{ mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1) }];
  seedGraph({ tmdbId: 10, mediaType: "MOVIE" }, [
    { tmdbId: 500, mediaType: "MOVIE", voteAverage: 0, voteCount: 0 },
    { tmdbId: 501, mediaType: "MOVIE", voteAverage: 0, voteCount: 0 },
  ]);
  seedGraph({ tmdbId: 500, mediaType: "MOVIE" }, [{ tmdbId: 900, mediaType: "MOVIE" }]);

  const { candidates } = await computeRecommendationsForUser("u1");
  const score = new Map(candidates.map((c) => [c.tmdbId, c.score]));

  // 500 and 501 are equally unrated and sit at positions 0 and 1, so relevance
  // alone puts them exactly 1.1x apart. Only a spurious damp on 500 moves that.
  assert.ok(
    Math.abs((score.get(500) ?? 0) / (score.get(501) ?? 1) - 1.1) < 1e-9,
    "a source-only node must not stand in for a verdict",
  );
});

// ── refreshRecommendationGraph: the server-wide build ───────────────────────

test("refreshRecommendationGraph builds edges for library and seed-pool titles, stamps the node, and skips them next run", async () => {
  libraryRows = [{ tmdbId: 10, mediaType: "MOVIE", serverInstance: "" }];
  watchlistRows = [{ userId: "u1", tmdbId: 20, mediaType: "MOVIE", createdAt: daysAgo(1) }];
  suggestionsFor.set("movie:10", [movieItem(500)]);
  suggestionsFor.set("movie:20", [movieItem(501)]);

  const first = await refreshRecommendationGraph();

  assert.equal(first.sourcesRefreshed, 2, "both the library title and the watchlist title were built");
  assert.equal(first.edgesWritten, 2);
  assert.equal(transactionCalls, 1, "one page, one transaction — the scoped delete and its replacement rows are atomic");
  assert.deepEqual(
    edgeRows.map((e) => [e.sourceTmdbId, e.tmdbId]).sort((a, b) => a[0] - b[0]),
    [[10, 500], [20, 501]],
  );
  // The suggestion TARGETS registered themselves as nodes — that is what makes
  // the ratings pass a bounded indexed scan instead of a distinct-over-edges.
  assert.deepEqual(
    nodeRows.filter((n) => n.suggestionsRefreshedAt === null).map((n) => n.tmdbId).sort((a, b) => a - b),
    [500, 501],
  );

  fetchCalls.length = 0;
  const second = await refreshRecommendationGraph();
  assert.equal(second.sourcesRefreshed, 0, "a fresh source is not rebuilt");
  assert.equal(second.sourcesSkipped, 2);
  assert.equal(
    fetchCalls.some((p) => /\/(similar|recommendations)$/.test(p)),
    false,
    "and costs no TMDB request",
  );
});

test("refreshRecommendationGraph: a TMDB outage stamps NOTHING — an empty page is never mistaken for 'no suggestions'", async () => {
  libraryRows = [{ tmdbId: 10, mediaType: "MOVIE", serverInstance: "" }];
  suggestionsFor.set("movie:10", [movieItem(500)]);
  tmdbOutage = true;

  const result = await refreshRecommendationGraph();

  assert.equal(result.sourcesRefreshed, 0);
  assert.equal(edgeRows.length, 0, "no edges");
  assert.equal(nodeRows.length, 0, "and crucially no node stamp — a stamped zero would serve 'no suggestions' for a week");

  // The next run, with TMDB back, builds it.
  tmdbOutage = false;
  const recovered = await refreshRecommendationGraph();
  assert.equal(recovered.sourcesRefreshed, 1);
  assert.deepEqual(edgeRows.map((e) => e.tmdbId), [500]);
});

test("refreshRecommendationGraph sweeps a source that has left the server, and keeps its verdict", async () => {
  // 10 is still in the library; 11 was removed from it and nobody has watched,
  // watchlisted or requested it — nothing will ever list it as a source again,
  // so its edges would sit there at full width forever.
  libraryRows = [{ tmdbId: 10, mediaType: "MOVIE", serverInstance: "" }];
  suggestionsFor.set("movie:10", [movieItem(500)]);
  seedGraph({ tmdbId: 10, mediaType: "MOVIE" }, [{ tmdbId: 500, mediaType: "MOVIE" }]);
  seedGraph({ tmdbId: 11, mediaType: "MOVIE" }, [{ tmdbId: 501, mediaType: "MOVIE" }]);
  seedVerdict(11, "MOVIE", 0.8, 3);

  const result = await refreshRecommendationGraph();

  assert.equal(result.sourcesSwept, 1);
  assert.deepEqual(edgeRows.map((e) => e.sourceTmdbId), [10], "only the departed source's edges went");
  const node11 = nodeRows.find((n) => n.tmdbId === 11);
  assert.equal(node11?.suggestionsRefreshedAt, null, "cleared, so the sweep is idempotent");
  assert.equal(node11?.quality, 0.8, "but the verdict survives — 11 can still be somebody else's suggestion");
});

// ── the scheduling contract that replaced the fallback ──────────────────────

test("warmRecommendationsCache builds the graph from the seed union BEFORE computing — a first-ever run already yields a shelf", async () => {
  // The cold-graph case. Before the cutover this worked because the compute
  // could fetch what the graph lacked; now it works because the build is handed
  // the exact seed set the compute is about to read, and runs first. Nothing is
  // pre-seeded here: edgeRows and nodeRows start empty.
  users = [{ id: "active", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  authSessions = [{ userId: "active", lastSeenAt: daysAgo(1) }];
  mediaServerUsers = [{ id: "msu-active", source: "plex", sourceUserId: "p1", userId: "active" }];
  playHistoryRows = [{ mediaServerUserId: "msu-active", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1) }];
  watchlistRows = [{ userId: "active", tmdbId: 20, mediaType: "MOVIE", createdAt: daysAgo(0) }];
  suggestionsFor.set("movie:10", [movieItem(500)]);
  suggestionsFor.set("movie:20", [movieItem(501)]);

  const result = await warmRecommendationsCache();

  assert.equal(result.graph.requiredSources, 2, "both seeds were demanded of the build");
  assert.equal(result.graph.requiredCovered, 2, "and both were covered before anything was computed");
  assert.equal(result.usersUpdated, 1);
  assert.equal(result.usersSkipped, 0);
  assert.deepEqual(userRecRows.map((r) => r.tmdbId).sort((a, b) => a - b), [500, 501]);
});

test("warmRecommendationsCache: a graph refresh that THROWS recomputes nobody and leaves every shelf standing", async () => {
  // Without a live path an unbuilt graph covers nothing, which `conclusive`
  // correctly reads as "keep yesterday's shelf" — so running the fan-out anyway
  // would be thousands of queries whose only possible outcome is no change.
  // The run aborts instead, and says so.
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  authSessions = [{ userId: "u1", lastSeenAt: daysAgo(1) }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [{ mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1) }];
  suggestionsFor.set("movie:10", [movieItem(500)]);
  userRecRows = [storedRec("u1", 777)];
  libraryThrows = true;

  const result = await warmRecommendationsCache();

  assert.equal(result.graphFailed, true, "and the cron is told, so it can go red");
  assert.equal(result.usersUpdated, 0);
  assert.equal(result.usersSkipped, 1);
  assert.equal(userRecTransactionCalls, 0, "no destructive replace may even be attempted");
  assert.deepEqual(userRecRows.map((r) => r.tmdbId), [777], "yesterday's shelf survives untouched");
});

test("the coverage floor is a floor, not a demand for perfection — one dead seed does not freeze a shelf", async () => {
  // A source that permanently fails to build (a TMDB id that errors forever)
  // must not be able to hold a user's shelf hostage. Ten seeds, nine covered:
  // 0.9 clears SEED_COVERAGE_FLOOR, so the answer stands.
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = Array.from({ length: 10 }, (_, i) => ({
    mediaServerUserId: "msu1", tmdbId: 10 + i, mediaType: "MOVIE" as MT,
    watched: true, startedAt: daysAgo(i + 1), title: `Watched ${i}`,
  }));
  for (let i = 0; i < 9; i++) seedGraph({ tmdbId: 10 + i, mediaType: "MOVIE" }, [{ tmdbId: 500 + i, mediaType: "MOVIE" }]);

  const { candidates, conclusive } = await computeRecommendationsForUser("u1");

  assert.equal(candidates.length, 9);
  assert.equal(conclusive, true, "9 of 10 covered is above the floor — the answer is trusted");
});

// ── prewarmSuggestionEdges: the same edges, built earlier ───────────────────

test("prewarmSuggestionEdges builds the graph on the library cron's cadence, and the recommendations run then finds it warm", async () => {
  // The point of the pass: a library title nobody has watched yet is already
  // covered, so the day somebody does watch it the required build is a no-op.
  libraryRows = [
    { tmdbId: 10, mediaType: "MOVIE", serverInstance: "" },
    { tmdbId: 11, mediaType: "MOVIE", serverInstance: "" },
  ];
  suggestionsFor.set("movie:10", [movieItem(500)]);
  suggestionsFor.set("movie:11", [movieItem(501)]);

  const warmed = await prewarmSuggestionEdges();

  assert.equal(warmed.refreshed, 2);
  assert.equal(warmed.edgesWritten, 2);
  assert.deepEqual(
    edgeRows.map((e) => [e.sourceTmdbId, e.tmdbId]).sort((a, b) => a[0] - b[0]),
    [[10, 500], [11, 501]],
  );

  // Somebody watches 10. Its edges already exist, so the required build has
  // nothing to fetch — which is the whole benefit, and the thing that must not
  // be confused with the build being skippable.
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [{ mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1) }];
  fetchCalls.length = 0;

  const graph = await refreshRecommendationGraph({ required: [{ tmdbId: 10, mediaType: "MOVIE" }] });

  assert.equal(graph.requiredCovered, 1, "covered — by the earlier pass");
  assert.equal(graph.sourcesRefreshed, 0, "and rebuilt by nobody");
  assert.equal(
    fetchCalls.some((p) => /\/(similar|recommendations)$/.test(p)),
    false,
    "the required build cost no TMDB request at all",
  );
});

test("prewarmSuggestionEdges is an ACCELERANT, not a substitute — the required build still runs when it has not", async () => {
  // The failure this guards against is a future optimisation that says "the
  // library cron warms the graph, so the recommendations run can trust it".
  // Nothing may assume the prewarm reached a title: it is capped, it runs on a
  // different (daily) schedule, and it can fail on its own.
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [{ mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1) }];
  suggestionsFor.set("movie:10", [movieItem(500)]);
  // No prewarm has run: the graph is empty. (.length, not deepEqual([]) —
  // deepEqual narrows edgeRows to never[] for the rest of the test.)
  assert.equal(edgeRows.length, 0);

  const graph = await refreshRecommendationGraph({ required: [{ tmdbId: 10, mediaType: "MOVIE" }] });

  assert.equal(graph.sourcesRefreshed, 1, "the required build fetched it itself");
  assert.equal(graph.requiredCovered, 1);
  assert.deepEqual(edgeRows.map((e) => e.tmdbId), [500]);
});

test("prewarmSuggestionEdges reaches sources a required set never can — an INACTIVE user's history", async () => {
  // A required set is built from ACTIVE users' seeds. Someone who has not opened
  // the app in a month is out of that cohort entirely, so this pass is the only
  // thing that covers their history before they sign back in.
  users = [{ id: "dormant", plexUserId: "p9", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu9", source: "plex", sourceUserId: "p9", userId: "dormant" }];
  playHistoryRows = [{ mediaServerUserId: "msu9", tmdbId: 42, mediaType: "MOVIE", watched: true, startedAt: daysAgo(40) }];
  suggestionsFor.set("movie:42", [movieItem(777)]);

  const warmed = await prewarmSuggestionEdges();

  assert.equal(warmed.refreshed, 1);
  assert.deepEqual(edgeRows.map((e) => [e.sourceTmdbId, e.tmdbId]), [[42, 777]]);
});

// ── the verdict pass refreshes inside the run ───────────────────────────────

test("the verdict pass refreshes stale ratings INSIDE the run — nothing is handed to after()", async () => {
  // blocking:true alone still defers every stale row's refresh to after(), and
  // Next starts all of a request's after() callbacks together once the response
  // closes. One callback per 200-title batch let a run release ~50 batches of
  // MDBList POSTs and OMDB/TMDB refreshes at once (observed live as MDBList 503s
  // and a wall of TMDB 429s). This file calls the pass outside any request
  // scope, where after() throws — so a regression surfaces here as a failed
  // batch instead of a quietly deferred one.
  nodeRows.push({
    tmdbId: 600,
    mediaType: "MOVIE",
    releaseDate: null,
    suggestionsRefreshedAt: null,
    suggestionCount: 0,
    quality: null,
    evidence: 0,
    qualityRatedAt: null,
  });
  // Stale, so the pass has a refresh to schedule. No MDBList key is configured,
  // so that refresh returns without touching the network once it runs.
  ratingRows.push({
    key: "mdblist:tmdb:movie:600",
    data: JSON.stringify({ imdbRating: "8.1", imdbVotes: "250,000", rottenTomatoes: "91" }),
    expiresAt: new Date(T0 - DAY_MS),
  });

  const result = await refreshRecommendationGraph();

  assert.equal(result.ratingsFailed, 0, "the batch did not fail on an after() outside a request scope");
  assert.equal(result.titlesRated, 1);
  const node = nodeRows.find((n) => n.tmdbId === 600);
  assert.ok(node?.qualityRatedAt, "the verdict was written from the stale-served row");
  assert.notEqual(node?.quality, null);
});

// ── a failed ratings lookup is not a verdict ────────────────────────────────
// ORDER-DEPENDENT and deliberately LAST in the file: it trips omdb.ts's
// module-global lockout, which has no reset export and holds for an hour of
// mocked time that this file never advances.

test("a null verdict is NOT stamped while a provider is locked out — an outage must not earn a week-long 'nobody answered'", async () => {
  // attachRatingsUnified swallows its own upstream failures, so it returns the
  // full item list whether the lookup worked or not. Without this guard every
  // title in the batch got qualityRatedAt stamped with a null quality, which the
  // obscurity damp then reads as evidence and multiplies by OBSCURITY_DAMP — a
  // network blip quietly demoting every sub-50-vote candidate it touched, for a
  // full QUALITY_TTL_MS.
  omdbKeyConfigured = true;
  omdbTimesOut = true;
  // omdb.ts memoizes the API key for API_KEY_TTL_MS (30s) and the clock has been
  // frozen at T0 all file, so earlier tests have a "no key configured" memo
  // pinned. Step past it or getOmdbRatings short-circuits before the network.
  mock.timers.setTime(T0 + 60_000);

  // Trip the breaker first — this is the coupling: without omdb.ts counting
  // transport failures, a timeout storm never sets the flag this guard reads.
  // A run must span time to trip it (one parallel burst is a blip), and each
  // sequential timeout takes 10s in real life.
  for (let i = 0; i < 5; i++) {
    await getOmdbRatings(`tt900000${i}`).catch(() => {});
    mock.timers.tick(10_000);
  }
  assert.equal(isOmdbQuotaLocked(), true, "precondition: the provider is known-unreachable");

  libraryRows = [{ tmdbId: 10, mediaType: "MOVIE", serverInstance: "" }];
  suggestionsFor.set("movie:10", [movieItem(500)]);

  const result = await refreshRecommendationGraph();

  assert.ok(result.verdictsDeferred > 0, "the unanswerable titles were deferred, not stamped");
  assert.equal(result.titlesRated, 0, "and none of them counted as rated");
  for (const node of nodeRows) {
    assert.equal(
      node.qualityRatedAt,
      null,
      "no node may carry a verdict earned by an outage — they are re-asked next run",
    );
  }
});

// ── edge write: Postgres-side timeouts and the failure / slow-page logs ─────
//
// Production logged a bare P2028 naming recommendationTitle.createMany, while
// the 39s actually went into the edge delete/insert before it. The page write
// now sets Postgres timeouts first and, on failure, logs which run, the cause
// and the time per step — once, with the old edges left in place.

const { Prisma: PrismaNs } = await import("../src/generated/prisma/index.js");

// The exact shape Prisma 7.10 + adapter-pg throws for a lock_timeout cancel
// (captured from a live Postgres 17).
function lockTimeoutError(): Error {
  return new PrismaNs.PrismaClientKnownRequestError(
    "\nInvalid `prisma.titleSuggestion.createMany()` invocation:\n\n\nDatabase error. Code: `55P03`. Message: `canceling statement due to lock timeout`",
    {
      code: "P2039",
      clientVersion: "7.10.1",
      meta: { modelName: "TitleSuggestion", driverAdapterError: { cause: { originalCode: "55P03", kind: "postgres" } } },
    },
  );
}

async function withConsole(run: () => Promise<void>): Promise<{ errors: unknown[][]; warns: unknown[][] }> {
  const errors: unknown[][] = [];
  const warns: unknown[][] = [];
  const realError = console.error;
  const realWarn = console.warn;
  console.error = (...args: unknown[]) => void errors.push(args);
  console.warn = (...args: unknown[]) => void warns.push(args);
  try {
    await run();
  } finally {
    console.error = realError;
    console.warn = realWarn;
  }
  return { errors, warns };
}

const edgeWriteLines = (lines: unknown[][], marker: string) =>
  lines.filter((args) => typeof args[0] === "string" && (args[0] as string).includes(marker));

test("edge write: Postgres timeouts are the transaction's FIRST statement, as SET LOCAL", async () => {
  libraryRows = [{ tmdbId: 10, mediaType: "MOVIE", serverInstance: "" }];
  suggestionsFor.set("movie:10", [movieItem(500)]);
  const order: string[] = [];
  const raw: { text: string; values: unknown[] }[] = [];
  const realExecuteRaw = (prisma as unknown as Record<string, unknown>).$executeRaw;
  const realDelete = prisma.titleSuggestion.deleteMany;
  (prisma as unknown as Record<string, unknown>).$executeRaw = async (q: { text: string; values: unknown[] }) => {
    order.push("executeRaw");
    raw.push({ text: q.text, values: q.values });
    return 0;
  };
  (prisma.titleSuggestion as { deleteMany: unknown }).deleteMany = async (args: never) => {
    order.push("deleteMany");
    return (realDelete as (a: never) => Promise<unknown>)(args);
  };
  try {
    const result = await refreshRecommendationGraph();
    assert.equal(result.sourcesRefreshed, 1);
  } finally {
    (prisma as unknown as Record<string, unknown>).$executeRaw = realExecuteRaw;
    (prisma.titleSuggestion as { deleteMany: unknown }).deleteMany = realDelete;
  }
  assert.deepEqual(order.slice(0, 2), ["executeRaw", "deleteMany"], "timeouts go first, before the delete takes any lock");
  assert.match(raw[0].text, /set_config\('statement_timeout', \$1, true\), set_config\('lock_timeout', \$2, true\)/);
  assert.deepEqual(raw[0].values, ["20000ms", "10000ms"]);
});

test("edge write: a failed page logs ONE line — run, cause, time per step — and stamps nothing", async () => {
  libraryRows = [{ tmdbId: 10, mediaType: "MOVIE", serverInstance: "" }];
  suggestionsFor.set("movie:10", [movieItem(500)]);

  const realCreate = prisma.titleSuggestion.createMany;
  (prisma.titleSuggestion as { createMany: unknown }).createMany = async () => {
    mock.timers.tick(10_000);
    throw lockTimeoutError();
  };
  let result!: Awaited<ReturnType<typeof refreshRecommendationGraph>>;
  const { errors } = await withConsole(async () => {
    try {
      result = await refreshRecommendationGraph();
    } finally {
      (prisma.titleSuggestion as { createMany: unknown }).createMany = realCreate;
    }
  });

  assert.equal(result.sourcesFailed, 1);
  assert.equal(result.sourcesRefreshed, 0);
  const lines = edgeWriteLines(errors, "edge write failed");
  assert.equal(lines.length, 1, "one line per failed page — the caller does not log it again");
  assert.equal(lines[0].length, 1, "a classified cause logs the line alone, not the whole Prisma error");
  const line = lines[0][0] as string;
  assert.match(line, /^\[recommendation-graph\] edge write failed \(speculative\) for 1 sources, 1 edges: /);
  assert.match(line, /waited past the 10\.0s lock timeout for rows another transaction holds/);
  assert.match(
    line,
    /Time by step: start transaction 0\.0s, set timeouts 0\.0s, delete old edges 0\.0s, insert 1 edges 10\.0s\./,
    "the step that took the time is named, not the one after it",
  );
  // The stub transaction cannot roll back; what matters here is that nothing
  // past the failure ran: no new target node, no stamp.
  assert.equal(nodeRows.some((n) => n.tmdbId === 500), false, "no target node from the failed page");
  assert.equal(nodeRows.find((n) => n.tmdbId === 10)?.suggestionsRefreshedAt ?? null, null, "the source is not stamped as built");
});

test("edge write: an unclassified failure keeps the full error beside the line", async () => {
  libraryRows = [{ tmdbId: 10, mediaType: "MOVIE", serverInstance: "" }];
  suggestionsFor.set("movie:10", [movieItem(500)]);
  const boom = new Error("something new");
  const realCreate = prisma.titleSuggestion.createMany;
  (prisma.titleSuggestion as { createMany: unknown }).createMany = async () => {
    throw boom;
  };
  const { errors } = await withConsole(async () => {
    try {
      await refreshRecommendationGraph();
    } finally {
      (prisma.titleSuggestion as { createMany: unknown }).createMany = realCreate;
    }
  });
  const lines = edgeWriteLines(errors, "edge write failed");
  assert.equal(lines.length, 1);
  assert.match(lines[0][0] as string, /: something new\. Time by step: /);
  assert.equal(lines[0][1], boom, "an unknown cause keeps its stack");
});

test("edge write: a slow page warns ONCE per pass, naming the slowest page's steps", async () => {
  // Two pages' worth of sources, each page slow — still one warning.
  libraryRows = Array.from({ length: 60 }, (_, i) => ({ tmdbId: 1000 + i, mediaType: "MOVIE" as const, serverInstance: "" }));
  for (let i = 0; i < 60; i++) suggestionsFor.set(`movie:${1000 + i}`, [movieItem(5000 + i)]);
  let pageNo = 0;
  const realCreate = prisma.titleSuggestion.createMany;
  (prisma.titleSuggestion as { createMany: unknown }).createMany = async (args: never) => {
    pageNo++;
    mock.timers.tick(pageNo === 1 ? 11_000 : 14_000);
    return (realCreate as (a: never) => Promise<unknown>)(args);
  };
  const { warns, errors } = await withConsole(async () => {
    try {
      await refreshRecommendationGraph();
    } finally {
      (prisma.titleSuggestion as { createMany: unknown }).createMany = realCreate;
    }
  });
  assert.equal(pageNo, 2, "two pages were written");
  assert.equal(edgeWriteLines(errors, "edge write failed").length, 0);
  const slow = edgeWriteLines(warns, "slowest edge write");
  assert.equal(slow.length, 1, "one warning per pass, never one per page");
  assert.match(slow[0][0] as string, /slowest edge write \(speculative\) took 14\.0s of the 30\.0s limit\. Time by step: .*insert 10 edges 14\.0s/);
});

test("edge write: a healthy page logs nothing", async () => {
  libraryRows = [{ tmdbId: 10, mediaType: "MOVIE", serverInstance: "" }];
  suggestionsFor.set("movie:10", [movieItem(500)]);
  const { warns, errors } = await withConsole(async () => {
    await refreshRecommendationGraph();
  });
  assert.equal(edgeWriteLines(warns, "slowest edge write").length, 0);
  assert.equal(edgeWriteLines(errors, "edge write failed").length, 0);
});

test("edge write: an over-long title is cut to its column and an unfit path, date or language dropped — the page still writes", async () => {
  // One value wider than its VarChar column failed the whole page, every run:
  // the page's sources are never stamped, so they sort first again.
  suggestionsFor.set("movie:10", [{
    ...movieItem(500),
    title: "x".repeat(600),
    backdrop_path: `/${"b".repeat(600)}.jpg`,
    release_date: "2020-01-01T00:00:00.000Z",
    original_language: "x".repeat(20),
  }]);
  const graph = await refreshRecommendationGraph({ required: [{ tmdbId: 10, mediaType: "MOVIE" }] });
  assert.equal(graph.sourcesFailed, 0);
  assert.equal(graph.sourcesRefreshed, 1);
  const edge = edgeRows.find((e) => e.tmdbId === 500)!;
  assert.equal(edge.title, "x".repeat(500));
  assert.equal(edge.backdropPath, null);
  assert.equal(edge.releaseDate, null);
  assert.equal(edge.originalLanguage, null);
  assert.equal(edge.posterPath, "/poster500.jpg", "a value that fits is kept as is");
  assert.ok(nodeRows.find((n) => n.tmdbId === 10)?.suggestionsRefreshedAt, "the source is stamped");
});

test("a never-built block of sources TMDB has nothing for is stamped once a later page answers — not re-fetched every run", async () => {
  // Never-built sources sort first, so fifty of them filled the first page, which
  // came back all-empty and read as an outage: nothing stamped, two uncached TMDB
  // calls per source, every run, forever.
  const empties = Array.from({ length: 50 }, (_, i) => ({ tmdbId: 7000 + i, mediaType: "MOVIE" as MT }));
  suggestionsFor.set("movie:7100", [movieItem(800)]);
  suggestionsFor.set("movie:7101", [movieItem(801)]);
  const required = [...empties, { tmdbId: 7100, mediaType: "MOVIE" as MT }, { tmdbId: 7101, mediaType: "MOVIE" as MT }];

  const graph = await refreshRecommendationGraph({ required });

  assert.equal(graph.requiredCovered, 52, "the empty block is covered, as known-empty");
  for (const e of empties) {
    const node = nodeRows.find((n) => n.tmdbId === e.tmdbId);
    assert.ok(node?.suggestionsRefreshedAt, `${e.tmdbId} is stamped`);
    assert.equal(node.suggestionCount, 0);
  }
  fetchCalls.length = 0;
  await refreshRecommendationGraph({ required });
  assert.equal(fetchCalls.some((p) => /\/(similar|recommendations)$/.test(p)), false, "the next run asks TMDB nothing");
});

test("an outage that ends between pages stamps no false zero — the carried sources are asked again and get their real lists", async () => {
  // Every suggestion request of the first page fails, then TMDB answers. The
  // failed sources are asked again with the next page; stamping them from the
  // failure would write fifty wrong "nothing"s for a week.
  const first = Array.from({ length: 50 }, (_, i) => ({ tmdbId: 7200 + i, mediaType: "MOVIE" as MT }));
  for (const s of first) suggestionsFor.set(`movie:${s.tmdbId}`, [movieItem(s.tmdbId + 10_000)]);
  suggestionsFor.set("movie:7300", [movieItem(17_300)]);
  tmdbSuggestionFailures = 100;

  const graph = await refreshRecommendationGraph({ required: [...first, { tmdbId: 7300, mediaType: "MOVIE" }] });

  assert.equal(tmdbSuggestionFailures, 0, "precondition: the whole first page failed");
  for (const s of first) {
    assert.ok(edgeRows.some((e) => e.sourceTmdbId === s.tmdbId && e.tmdbId === s.tmdbId + 10_000), `${s.tmdbId} got its real list`);
  }
  assert.equal(nodeRows.filter((n) => n.suggestionsRefreshedAt !== null && n.suggestionCount === 0).length, 0, "no zero was stamped");
  assert.equal(graph.requiredCovered, 51);
});

test("a source whose TMDB fetch FAILS keeps its old edges and its old stamp, even when a neighbour on the page answers", async () => {
  // getMovieSuggestions used to turn a failed fetch into [], and a neighbour's
  // answer made the page conclusive — so the failure was stamped as "TMDB has
  // nothing similar", deleting the source's edges for a week.
  const builtAt = new Date(T0 - 30 * DAY_MS);
  seedGraph({ tmdbId: 10, mediaType: "MOVIE" }, [{ tmdbId: 500, mediaType: "MOVIE" }], builtAt);
  suggestionsFor.set("movie:11", [movieItem(600)]);
  failingSuggestionSources.add("movie:10");

  const graph = await refreshRecommendationGraph({ required: [{ tmdbId: 10, mediaType: "MOVIE" }, { tmdbId: 11, mediaType: "MOVIE" }] });

  const failed = nodeRows.find((n) => n.tmdbId === 10)!;
  assert.equal(failed.suggestionsRefreshedAt?.getTime(), builtAt.getTime(), "the failed source is not stamped");
  assert.equal(failed.suggestionCount, 1);
  assert.deepEqual(edgeRows.filter((e) => e.sourceTmdbId === 10).map((e) => e.tmdbId), [500], "its old edges are kept");
  assert.ok(edgeRows.some((e) => e.sourceTmdbId === 11 && e.tmdbId === 600), "the neighbour is written");
  assert.equal(graph.sourcesFailed, 1);
  assert.equal(graph.sourcesRefreshed, 1);
  assert.equal(graph.sourcesRefreshed + graph.sourcesSkipped + graph.sourcesFailed, graph.sources, "every source is counted once");
});

test("judgeSourcePage: a failure or an inconclusive empty is carried ONCE, then counted; only answers on a conclusive page are written", () => {
  const src = (id: number) => ({ tmdbId: id, mediaType: "MOVIE" as MT });
  const ok = (ids: number[]) => ({ kind: "ok" as const, value: ids.map((id) => ({ id, mediaType: "movie" as const, title: "", overview: "", posterPath: null, backdropPath: null, releaseDate: null, releaseYear: null, voteAverage: 0 })) });
  const failed = { kind: "failed" as const, error: new Error("down") };

  const conclusive = judgeSourcePage([src(1), src(2), src(3)], [ok([9]), ok([]), failed], 0);
  assert.deepEqual(conclusive.write.map((w) => [w.source.tmdbId, w.suggestions.length]), [[1, 1], [2, 0]], "a zero beside an answer is real");
  assert.deepEqual(conclusive.carry, [{ source: src(3), failed: true }], "a failure is asked again with the next page");

  const quiet = judgeSourcePage([src(3), src(4)], [failed, ok([])], 1);
  assert.equal(quiet.write.length, 0, "an all-empty page writes nothing");
  assert.equal(quiet.failed, 1, "a carried source that fails again is counted failed");
  assert.deepEqual(quiet.carry, [{ source: src(4), failed: false }]);
  assert.equal(quiet.skipped, 0);
});

test("a REQUIRED seed TMDB answers with nothing is stamped even when nothing on its page came back", async () => {
  // A lone required seed (or a last-page leftover) has no neighbour to answer
  // beside it, and the speculative pass never sees a required key, so the page
  // rule left it unstamped every run and its user under the coverage floor.
  const graph = await refreshRecommendationGraph({ required: [{ tmdbId: 7400, mediaType: "MOVIE" }] });
  assert.equal(graph.requiredCovered, 1, "a successful empty answer covers the seed");
  const node = nodeRows.find((n) => n.tmdbId === 7400);
  assert.ok(node?.suggestionsRefreshedAt, "the seed is stamped");
  assert.equal(node.suggestionCount, 0);

  const src = (id: number) => ({ tmdbId: id, mediaType: "MOVIE" as MT });
  const failed = { kind: "failed" as const, error: new Error("down") };
  const judged = judgeSourcePage([src(1), src(2)], [{ kind: "ok" as const, value: [] }, failed], 0, { emptyIsAnswer: true });
  assert.deepEqual(judged.write.map((w) => w.source.tmdbId), [1]);
  assert.deepEqual(judged.carry, [{ source: src(2), failed: true }], "a failure is still never written");
});

test("a seed TMDB no longer has is stamped with no suggestions, so its user is not held under the coverage floor", async () => {
  missingSuggestionSources.add("movie:7401");
  const graph = await refreshRecommendationGraph({ required: [{ tmdbId: 7401, mediaType: "MOVIE" }] });
  assert.equal(graph.requiredCovered, 1);
  assert.equal(graph.sourcesFailed, 0);
  const node = nodeRows.find((n) => n.tmdbId === 7401);
  assert.ok(node?.suggestionsRefreshedAt, "the seed is stamped");
  assert.equal(node.suggestionCount, 0);

  // Without vouching for a neighbour: its 404 doesn't make an empty answer real.
  const src = (id: number) => ({ tmdbId: id, mediaType: "MOVIE" as MT });
  const judged = judgeSourcePage([src(1), src(2)], [{ kind: "missing" }, { kind: "ok", value: [] }], 0);
  assert.deepEqual(judged.write.map((w) => w.source.tmdbId), [1]);
  assert.deepEqual(judged.carry, [{ source: src(2), failed: false }]);
});

test("a title first created as a SOURCE gets its release date once it shows up as a suggestion target", async () => {
  // createMany skipDuplicates never touches an existing node, so a source node
  // (created with no date) kept a null date for good — and the ratings pass
  // sent the providers no date.
  seedGraph({ tmdbId: 700, mediaType: "MOVIE" }, [], new Date(T0));
  nodeRows.push({ tmdbId: 701, mediaType: "MOVIE", releaseDate: "1999-01-01", suggestionsRefreshedAt: null, suggestionCount: 0, quality: null, evidence: 0, qualityRatedAt: null });
  suggestionsFor.set("movie:10", [movieItem(700), movieItem(701)]);

  await refreshRecommendationGraph({ required: [{ tmdbId: 10, mediaType: "MOVIE" }] });

  assert.equal(nodeRows.find((n) => n.tmdbId === 700)?.releaseDate, "2020-01-01", "the missing date is filled");
  assert.equal(nodeRows.find((n) => n.tmdbId === 701)?.releaseDate, "1999-01-01", "an existing date is never overwritten");
});

test("the orphan sweep reads OLDEST stamps first — an orphan past the read cap is still reached", async () => {
  // More built sources than the sweep reads at once (MAX_GRAPH_SOURCES, 20k):
  // an unordered take examined an arbitrary slice, so an orphan could sit past
  // it run after run. Every node here is an orphan (nothing lists any of them),
  // so the sweep takes its first MAX_ORPHAN_SWEEP_PER_RUN (2k) in scan order —
  // and the oldest, appended LAST, must be among them.
  for (let i = 0; i < 20_000; i++) {
    nodeRows.push({
      tmdbId: 100_000 + i, mediaType: "MOVIE", releaseDate: null, suggestionsRefreshedAt: new Date(T0 - DAY_MS),
      suggestionCount: 1, quality: null, evidence: 0, qualityRatedAt: new Date(T0),
    });
  }
  nodeRows.push({
    tmdbId: 99, mediaType: "MOVIE", releaseDate: null, suggestionsRefreshedAt: new Date(T0 - 90 * DAY_MS),
    suggestionCount: 1, quality: 0.7, evidence: 2, qualityRatedAt: new Date(T0),
  });

  const result = await refreshRecommendationGraph();

  assert.equal(result.sourcesSwept, 2_000);
  const oldest = nodeRows.find((n) => n.tmdbId === 99)!;
  assert.equal(oldest.suggestionsRefreshedAt, null, "the oldest orphan is swept");
  assert.equal(oldest.quality, 0.7, "and keeps its verdict");
});

test("the orphan sweep observes the lock's signal: an aborted run sweeps nothing (guardrail 41)", async () => {
  libraryRows = [{ tmdbId: 10, mediaType: "MOVIE", serverInstance: "" }];
  seedGraph({ tmdbId: 10, mediaType: "MOVIE" }, [{ tmdbId: 500, mediaType: "MOVIE" }]);
  seedGraph({ tmdbId: 11, mediaType: "MOVIE" }, [{ tmdbId: 501, mediaType: "MOVIE" }]);

  const result = await refreshRecommendationGraph({ signal: AbortSignal.abort() });

  assert.equal(result.sourcesSwept, 0);
  assert.ok(nodeRows.find((n) => n.tmdbId === 11)?.suggestionsRefreshedAt, "the departed source is left for a later run");
  assert.ok(edgeRows.some((e) => e.sourceTmdbId === 11));

  // Aborted DURING the sweep: the page in flight finishes, the next is not started.
  nodeRows = [];
  edgeRows = [];
  for (let i = 0; i < 100; i++) seedGraph({ tmdbId: 2000 + i, mediaType: "MOVIE" }, []);
  const controller = new AbortController();
  const realUpdateMany = prisma.recommendationTitle.updateMany;
  (prisma.recommendationTitle as { updateMany: unknown }).updateMany = async (args: never) => {
    controller.abort();
    return (realUpdateMany as (a: never) => Promise<unknown>)(args);
  };
  try {
    const midway = await refreshRecommendationGraph({ signal: controller.signal });
    assert.equal(midway.sourcesSwept, 50, "one page of the two, then it returns");
  } finally {
    (prisma.recommendationTitle as { updateMany: unknown }).updateMany = realUpdateMany;
  }
});

test("a failed orphan sweep is reported, not fatal — the verdicts run and every user is still recomputed", async () => {
  // The sweep is cleanup after the required edges are already written; a
  // transient error in it used to throw out of the refresh, which recomputes
  // nobody. (A throw from the BUILD still aborts the run — see the
  // library-read test above.)
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  authSessions = [{ userId: "u1", lastSeenAt: daysAgo(1) }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
  playHistoryRows = [{ mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1) }];
  suggestionsFor.set("movie:10", [movieItem(500)]);
  seedGraph({ tmdbId: 11, mediaType: "MOVIE" }, [{ tmdbId: 501, mediaType: "MOVIE" }]); // departed

  const realUpdateMany = prisma.recommendationTitle.updateMany;
  (prisma.recommendationTitle as { updateMany: unknown }).updateMany = async () => {
    throw new Error("Unable to start a transaction in the given time");
  };
  let result!: Awaited<ReturnType<typeof warmRecommendationsCache>>;
  const { warns } = await withConsole(async () => {
    try {
      result = await warmRecommendationsCache();
    } finally {
      (prisma.recommendationTitle as { updateMany: unknown }).updateMany = realUpdateMany;
    }
  });

  assert.equal(result.graphFailed, false);
  assert.equal(result.graph.sweepFailed, true, "the failure is reported in the run's result");
  assert.equal(result.usersUpdated, 1);
  assert.deepEqual(userRecRows.map((r) => r.tmdbId), [500]);
  assert.equal(edgeWriteLines(warns, "orphan sweep failed").length, 1);
});

// ═══ guardrail 40c: the viewer's other records, taste, quit shows, co-watch ══

// The co-watch build's one aggregate runs in Postgres; here it is scripted.
// Accepts both $queryRaw call shapes (guardrail 23a).
let coWatchQueryRows: { srcId: number; srcType: string; dstId: number; dstType: string; together: number; position: number }[] = [];
let coWatchQueries = 0;
let lastCoWatchQuery: { text: string; values: unknown[] } | null = null;
shadowPrismaClientMethod(prisma, "$queryRaw", async (q: unknown) => {
  coWatchQueries++;
  const query = q as { text?: unknown; values?: unknown[] };
  if (typeof query.text === "string") lastCoWatchQuery = { text: query.text, values: query.values ?? [] };
  return coWatchQueryRows;
});
// The verdict pass writes each batch with ONE UPDATE … FROM (VALUES …), passed
// as a single Prisma.sql value (guardrail 23a). Applied to nodeRows here, so the
// verdict tests read real stamps; every other statement (the SET LOCAL
// timeouts, set_config) is a no-op. verdictWrites records the rows per statement.
// The node writer's release-date fill (… SET "releaseDate" … WHERE … IS NULL) is
// applied too, to rows whose date is still null.
let verdictWrites: number[] = [];
shadowPrismaClientMethod(prisma, "$executeRaw", async (q: unknown) => {
  const query = q as { text?: unknown; values?: unknown[] };
  if (typeof query.text !== "string" || !query.text.includes('UPDATE "RecommendationTitle"')) return 0;
  if (query.text.includes('SET "releaseDate"')) {
    const values = query.values ?? [];
    let filled = 0;
    for (let i = 0; i < values.length; i += 3) {
      const [tmdbId, mediaType, releaseDate] = values.slice(i, i + 3) as [number, MT, string];
      const node = nodeRows.find((n) => n.tmdbId === tmdbId && n.mediaType === mediaType);
      if (!node || node.releaseDate !== null) continue;
      node.releaseDate = releaseDate;
      filled++;
    }
    return filled;
  }
  const [ratedAt, ...rest] = query.values ?? [];
  let updated = 0;
  verdictWrites.push(rest.length / 4);
  for (let i = 0; i < rest.length; i += 4) {
    const [tmdbId, mediaType, quality, evidence] = rest.slice(i, i + 4) as [number, MT, number | null, number];
    const node = nodeRows.find((n) => n.tmdbId === tmdbId && n.mediaType === mediaType);
    if (!node) continue;
    node.quality = quality;
    node.evidence = evidence;
    node.qualityRatedAt = ratedAt as Date;
    updated++;
  }
  return updated;
});

function linkUser(): void {
  users = [{ id: "u1", plexUserId: "p1", jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  mediaServerUsers = [{ id: "msu1", source: "plex", sourceUserId: "p1", userId: "u1" }];
}
const realPicks = (r: { candidates: { tmdbId: number; reasonSource: string | null }[] }) =>
  r.candidates.filter((c) => c.reasonSource !== "TRENDING").map((c) => c.tmdbId);

test("40c server history: a title watched BEFORE the install seeds, and is never recommended back", async () => {
  linkUser();
  // No PlayHistory at all — everything this viewer watched predates Summonarr.
  serverWatchedRows = [
    { mediaServerUserId: "msu1", tmdbId: 10, mediaType: "MOVIE", title: "Old Favourite", plays: 2, lastWatchedAt: daysAgo(400), favorite: false },
    { mediaServerUserId: "msu1", tmdbId: 11, mediaType: "MOVIE", title: "Seen Long Ago", plays: 1, lastWatchedAt: daysAgo(900), favorite: false },
    // Another person's identity on the same server: not this viewer's taste.
    { mediaServerUserId: "msu-other", tmdbId: 90, mediaType: "MOVIE", title: "Someone Else's", plays: 5, lastWatchedAt: daysAgo(1), favorite: false },
  ];
  suggestionsFor.set("movie:10", [movieItem(11), movieItem(12)]);
  suggestionsFor.set("movie:90", [movieItem(91)]);

  const result = await computeSeeded("u1");
  assert.deepEqual(realPicks(result), [12], "12 from the pre-install seed; 11 was watched on the server, so it is never 'new'");
  assert.equal(result.candidates.find((c) => c.tmdbId === 12)!.reasonTitle, "Old Favourite");
});

test("40c server history: the READ-TIME filter drops a stored pick the viewer has since been found to have watched on the server", async () => {
  // Read through getUserRecommendations, which folds no seeds: the server
  // history reader itself is what must exclude it.
  linkUser();
  userRecRows = [
    { id: "r1", userId: "u1", tmdbId: 11, mediaType: "MOVIE", title: "Seen Long Ago", overview: null, posterPath: null, backdropPath: null, releaseDate: null, voteAverage: 7, score: 2, rank: 0, computedAt: new Date(T0) },
    { id: "r2", userId: "u1", tmdbId: 12, mediaType: "MOVIE", title: "New", overview: null, posterPath: null, backdropPath: null, releaseDate: null, voteAverage: 7, score: 1, rank: 1, computedAt: new Date(T0) },
  ];
  serverWatchedRows = [{ mediaServerUserId: "msu1", tmdbId: 11, mediaType: "MOVIE", title: "Seen Long Ago", plays: 1, lastWatchedAt: daysAgo(900), favorite: false }];
  assert.deepEqual((await getUserRecommendations("u1")).map((m) => m.id), [12]);
  // A favorite with no plays is still a title the viewer knows.
  serverWatchedRows = [{ mediaServerUserId: "msu1", tmdbId: 12, mediaType: "MOVIE", title: "New", plays: 0, lastWatchedAt: null, favorite: true }];
  assert.deepEqual((await getUserRecommendations("u1")).map((m) => m.id), [11]);
  // A Trakt rating means they have seen it too.
  serverWatchedRows = [];
  traktRatingRows = [{ userId: "u1", tmdbId: 11, mediaType: "MOVIE", title: "Seen Long Ago", rating: 6, ratedAt: daysAgo(10) }];
  assert.deepEqual((await getUserRecommendations("u1")).map((m) => m.id), [12]);
});

test("40c ratings: a title rated 4 or lower never seeds — and only while the Trakt switch is on", async () => {
  linkUser();
  playHistoryRows = [
    { mediaServerUserId: "msu1", tmdbId: 20, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1) },
    { mediaServerUserId: "msu1", tmdbId: 21, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1) },
  ];
  suggestionsFor.set("movie:20", [movieItem(200)]);
  suggestionsFor.set("movie:21", [movieItem(210)]);
  traktRatingRows = [{ userId: "u1", tmdbId: 20, mediaType: "MOVIE", title: "Hated It", rating: 3, ratedAt: daysAgo(1) }];

  assert.deepEqual(realPicks(await computeSeeded("u1")), [210], "no 'Because you watched Hated It'");

  traktHistoryOff.add("u1");
  assert.deepEqual(realPicks(await computeSeeded("u1")).sort(), [200, 210], "switch off ⇒ the rating is not read at all");
});

test("40c ratings + favorites: a LOVED title outweighs a slightly fresher ordinary one", async () => {
  linkUser();
  playHistoryRows = [
    { mediaServerUserId: "msu1", tmdbId: 30, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1) },
    { mediaServerUserId: "msu1", tmdbId: 31, mediaType: "MOVIE", watched: true, startedAt: daysAgo(40) },
  ];
  suggestionsFor.set("movie:30", [movieItem(300)]);
  suggestionsFor.set("movie:31", [movieItem(310)]);
  assert.deepEqual(realPicks(await computeSeeded("u1")), [300, 310], "baseline: recency decides");

  traktRatingRows = [{ userId: "u1", tmdbId: 31, mediaType: "MOVIE", title: "Loved", rating: 9, ratedAt: daysAgo(40) }];
  assert.deepEqual(realPicks(await computeSeeded("u1")), [310, 300], "a 9/10 lifts its seed");

  // A Jellyfin favorite says the same thing.
  traktRatingRows = [];
  serverWatchedRows = [{ mediaServerUserId: "msu1", tmdbId: 31, mediaType: "MOVIE", title: "Loved", plays: 1, lastWatchedAt: daysAgo(40), favorite: true }];
  assert.deepEqual(realPicks(await computeSeeded("u1")), [310, 300], "a favorite lifts its seed");
});

test("40c loved pool: a loved title too old for the history slots still seeds, as WATCH_HISTORY; a 7/10 does not", async () => {
  linkUser();
  playHistoryRows = [{ mediaServerUserId: "msu1", tmdbId: 40, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1) }];
  suggestionsFor.set("movie:40", [movieItem(400)]);
  suggestionsFor.set("movie:41", [movieItem(410)]);
  suggestionsFor.set("movie:42", [movieItem(420)]);
  traktRatingRows = [
    { userId: "u1", tmdbId: 41, mediaType: "MOVIE", title: "All-Time Great", rating: 10, ratedAt: daysAgo(2000) },
    { userId: "u1", tmdbId: 42, mediaType: "MOVIE", title: "Fine", rating: 7, ratedAt: daysAgo(2000) },
  ];
  const result = await computeSeeded("u1");
  assert.deepEqual(realPicks(result).sort(), [400, 410]);
  const pick = result.candidates.find((c) => c.tmdbId === 410)!;
  assert.equal(pick.reasonTitle, "All-Time Great");
  assert.equal(pick.reasonSource, "WATCH_HISTORY", "the wire keeps its three seed labels — no new enum value reaches the apps");
});

test("40c quit shows: a series dropped after two episodes is dampened — never when recent, short or loved", async () => {
  linkUser();
  const setup = (opts: { lastDays: number; episodes: number }) => {
    playHistoryRows = [
      { mediaServerUserId: "msu1", tmdbId: 50, mediaType: "TV", watched: true, startedAt: daysAgo(opts.lastDays) },
      { mediaServerUserId: "msu1", tmdbId: 50, mediaType: "TV", watched: true, startedAt: daysAgo(opts.lastDays + 1) },
      { mediaServerUserId: "msu1", tmdbId: 51, mediaType: "MOVIE", watched: true, startedAt: daysAgo(opts.lastDays) },
    ];
    episodeCacheRows = Array.from({ length: opts.episodes }, (_, i) => ({ source: "plex", tmdbId: 50, seasonNumber: 1, episodeNumber: i + 1 }));
    // Specials never count toward the series' length.
    episodeCacheRows.push(...Array.from({ length: 30 }, (_, i) => ({ source: "plex", tmdbId: 50, seasonNumber: 0, episodeNumber: i + 1 })));
  };
  suggestionsFor.set("tv:50", [tvItem(500)]);
  suggestionsFor.set("movie:51", [movieItem(510)]);

  // Two plays out of 20 episodes, last touched two months ago: dropped.
  setup({ lastDays: 60, episodes: 20 });
  assert.deepEqual(realPicks(await computeSeeded("u1")), [510, 500], "the dropped series' suggestion sinks");

  // Without the damp the two plays out-vote the single movie watch.
  setup({ lastDays: 60, episodes: 4 });
  assert.deepEqual(realPicks(await computeSeeded("u1")), [500, 510], "a 4-episode download is too short to judge");
  setup({ lastDays: 5, episodes: 20 });
  assert.deepEqual(realPicks(await computeSeeded("u1")), [500, 510], "started last week is being watched, not abandoned");
  setup({ lastDays: 60, episodes: 20 });
  traktRatingRows = [{ userId: "u1", tmdbId: 50, mediaType: "TV", title: "Loved Show", rating: 9, ratedAt: daysAgo(60) }];
  assert.deepEqual(realPicks(await computeSeeded("u1")), [500, 510], "a loved series is never 'quit'");
});

test("40c co-watch is OFF by default: no other viewer's data is read, and the build clears any old edges", async () => {
  linkUser();
  playHistoryRows = [{ mediaServerUserId: "msu1", tmdbId: 60, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1) }];
  suggestionsFor.set("movie:60", [movieItem(600)]);
  seedCoWatch({ tmdbId: 60, mediaType: "MOVIE" }, [{ tmdbId: 601, mediaType: "MOVIE" }]);

  const result = await computeSeeded("u1");
  assert.deepEqual(realPicks(result), [600]);
  assert.equal(coWatchReads, 0, "the per-viewer pass never reads the shared edges while the switch is off");
  assert.equal(coWatchQueries, 0, "the build never runs the cross-viewer aggregate while the switch is off");
  assert.equal(coWatchRows.length, 0, "edges left by an earlier 'on' are deleted, so no shared signal outlives the switch");
  assert.ok(coWatchDeletes > 0);
});

test("40c co-watch switched OFF: stored picks of co-watch targets go, and unlinked identities' server history is deleted", async () => {
  linkUser();
  users.push({ id: "u2", plexUserId: "p2", jellyfinUserId: null, deactivatedAt: null, purgedAt: null });
  mediaServerUsers.push(
    // Linked by the provider subject on an unpinned row: kept.
    { id: "msu2", source: "plex", sourceUserId: "p2", userId: null },
    // Linked to no account: deleted.
    { id: "msu3", source: "jellyfin", sourceUserId: "j3", userId: null },
    // The subject matches, but an admin pinned it unlinked: deleted.
    { id: "msu4", source: "plex", sourceUserId: "p2", userId: null, manualUserLink: true },
  );
  const watched = (id: string) => ({ mediaServerUserId: id, tmdbId: 900, mediaType: "MOVIE" as MT, title: "T", plays: 1, lastWatchedAt: daysAgo(400), favorite: false });
  serverWatchedRows = [watched("msu1"), watched("msu2"), watched("msu3"), watched("msu4")];
  serverWatchCursorIds = ["msu1", "msu2", "msu3", "msu4"];
  // An earlier "on" left an edge to 601, and stored shelves that may owe it.
  seedCoWatch({ tmdbId: 60, mediaType: "MOVIE" }, [{ tmdbId: 601, mediaType: "MOVIE" }]);
  userRecRows = [storedRec("u1", 601), storedRec("u1", 700), storedRec("u2", 601)];

  await refreshRecommendationGraph();

  assert.deepEqual(userRecRows.map((r) => `${r.userId}:${r.tmdbId}`), ["u1:700"], "every stored pick of a co-watch target is dropped; the rest stay");
  assert.equal(coWatchRows.length, 0);
  assert.deepEqual(serverWatchedRows.map((r) => r.mediaServerUserId), ["msu1", "msu2"], "only linked identities keep their imported history");
  assert.deepEqual(serverWatchCursorIds, ["msu1", "msu2"], "and their read points, so a later link imports from the start");
});

test("the stored shelf drops a title held only on a server the viewer has no grant for now (guardrail 35a)", async () => {
  users = [{ id: "u1", plexUserId: null, jellyfinUserId: null, deactivatedAt: null, purgedAt: null }];
  userRecRows = [storedRec("u1", 601), storedRec("u1", 602)];
  registrySettings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote", restricted: true }]));
  visibilityLibraryRows = [
    { tmdbId: 601, mediaType: "MOVIE", serverInstance: "remote" },
    { tmdbId: 602, mediaType: "MOVIE", serverInstance: "" },
  ];
  assert.deepEqual((await getUserRecommendations("u1")).map((m) => m.id), [602]);
  users[0]!.mediaServerGrants = { plex: { remote: { view: true } } };
  assert.deepEqual((await getUserRecommendations("u1")).map((m) => m.id).sort(), [601, 602], "a granted viewer keeps it");
});

test("40c co-watch ON: an edge adds a pick under the viewer's own seed, from local caches only", async () => {
  linkUser();
  setCoWatch(true);
  playHistoryRows = [{ mediaServerUserId: "msu1", tmdbId: 60, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1) }];
  suggestionsFor.set("movie:60", [movieItem(600)]);
  coWatchQueryRows = [{ srcId: 60, srcType: "MOVIE", dstId: 601, dstType: "MOVIE", together: 3, position: 0 }];
  ratingRows.push({
    key: "movie:601:details",
    data: JSON.stringify({ id: 601, mediaType: "movie", title: "Co-Watched", overview: "", posterPath: "/p.jpg", backdropPath: null, releaseDate: "2021-01-01", voteAverage: 7, voteCount: 900, originalLanguage: "en" }),
    expiresAt: new Date(T0 + DAY_MS),
  });
  try {
    const result = await computeSeeded("u1");
    assert.deepEqual(realPicks(result).sort(), [600, 601]);
    const pick = result.candidates.find((c) => c.tmdbId === 601)!;
    assert.equal(pick.reasonTmdbId, 60, "named by the viewer's OWN seed — never 'people here watched'");
    assert.equal(pick.title, "Co-Watched");
    assert.ok(!fetchCalls.some((p) => p.includes("/movie/601")), "the display fields came from the local cache, not TMDB");
    assert.equal(pick.score < result.candidates.find((c) => c.tmdbId === 600)!.score, true, "weighted below a TMDB pick at the same position");
  } finally {
    coWatchQueryRows = [];
  }
});

test("40c co-watch SQL: each person pairs only a capped set of titles, and a capped run holds the non-viewer floor on the uncapped counts", async () => {
  // Pairing is a per-person self-join, so its cost is the sum of (titles per
  // person)². The cap can only under-count `together`, which is safe for the
  // "≥ 3 watched both" floor but NOT for "≥ 2 did not": once anyone is capped,
  // that floor must read the uncapped viewer counts. The SQL runs in Postgres
  // (verified there); here its shape is pinned.
  setCoWatch(true);
  lastCoWatchQuery = null;
  await refreshRecommendationGraph();
  const q = lastCoWatchQuery as { text: string; values: unknown[] } | null;
  assert.ok(q, "the co-watch aggregate ran");
  const sql = q.text.replace(/\s+/g, " ");
  assert.match(sql, /ROW_NUMBER\(\) OVER \( PARTITION BY p\.person ORDER BY p\.at DESC NULLS LAST/);
  const cap = sql.match(/FROM ranked_pt WHERE rn <= \$(\d+)/);
  assert.ok(cap, "pt keeps only the ranked prefix");
  assert.equal(q.values[Number(cap[1]) - 1], 500);
  assert.match(sql, /pairs AS \( .* FROM pt a JOIN pt b ON a\.person = b\.person/, "pairs are built from the CAPPED set");
  assert.match(sql, /AND \(NOT capped\.hit OR LEAST\(ps\.viewers, pd\.viewers\) <= people\.total - \$\d+\)/);
  // Inlined, the one-row aggregate was re-run once per candidate pair.
  assert.match(sql, /people AS MATERIALIZED \(/);
});

test("40c co-watch OFF with no TMDB token: the build makes nothing, but still deletes the shared edges", async () => {
  seedCoWatch({ tmdbId: 60, mediaType: "MOVIE" }, [{ tmdbId: 601, mediaType: "MOVIE" }]);
  const queriesBefore = coWatchQueries;
  const token = process.env.TMDB_READ_TOKEN;
  delete process.env.TMDB_READ_TOKEN;
  try {
    const stats = await refreshRecommendationGraph();
    assert.equal(stats.sources, 0, "nothing is built without TMDB");
  } finally {
    process.env.TMDB_READ_TOKEN = token;
  }
  assert.equal(coWatchRows.length, 0, "no shared signal outlives the switch, token or not");
  assert.equal(coWatchQueries, queriesBefore, "the cross-viewer aggregate never ran");
});

test("40c co-watch never counts toward seed coverage — it cannot make a TMDB-outage shelf look complete", async () => {
  linkUser();
  setCoWatch(true);
  playHistoryRows = [{ mediaServerUserId: "msu1", tmdbId: 60, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1) }];
  // The graph has NOT been built for the seed (no TMDB edges, no node stamp),
  // but a co-watch edge exists.
  seedCoWatch({ tmdbId: 60, mediaType: "MOVIE" }, [{ tmdbId: 601, mediaType: "MOVIE" }]);
  const result = await computeRecommendationsForUser("u1");
  assert.equal(result.conclusive, false, "an uncovered seed stays uncovered");
  assert.ok(result.candidates.some((c) => c.tmdbId === 601), "the co-watch vote itself still counts");
});

test("40c co-watch SQL: a person is the linked account (FK, then the provider subject on an unpinned row), else the provider identity — never one row per server", async () => {
  // The distinct-viewer floors (≥ 3 watched both, ≥ 2 did not, ≥ 5 people)
  // count PEOPLE. Counted per MediaServerUser row, a subject-linked identity
  // without the FK beside its account's own rows, or one plex.tv account on two
  // Plex servers, filled several seats. The SQL runs in Postgres; its person
  // expression is pinned here piece by piece.
  setCoWatch(true);
  lastCoWatchQuery = null;
  await refreshRecommendationGraph();
  const q = lastCoWatchQuery as { text: string; values: unknown[] } | null;
  assert.ok(q, "the co-watch aggregate ran");
  const sql = q.text.replace(/\s+/g, " ");
  assert.match(
    sql,
    /person_titles AS \( SELECT COALESCE\( m\."userId", up\."id", uj\."id", CASE WHEN .* ELSE m\."source" \|\| ':' \|\| m\."sourceUserId" END \) AS person,/,
    "FK, then the Plex subject's account, then the Jellyfin subject's, then source:sourceUserId (one plex.tv account across servers)",
  );
  // A Plex owner's phantom local "1" row (plex.tv down when it was created) is
  // the owner: it takes the person key of that server's owner row (the one with
  // isServerAdmin), so the owner never fills two seats. With no owner row known
  // it is keyed per server, so two servers' owners stay two people.
  assert.match(
    sql,
    /CASE WHEN m\."source" = 'plex' AND m\."sourceUserId" = '1' THEN COALESCE\(ow\.person, m\."source" \|\| ':' \|\| m\."serverInstance" \|\| ':' \|\| m\."sourceUserId"\) ELSE/,
  );
  assert.match(
    sql,
    /LEFT JOIN LATERAL \( SELECT COALESCE\(o\."userId", uo\."id", o\."source" \|\| ':' \|\| o\."sourceUserId"\) AS person FROM "MediaServerUser" o LEFT JOIN "User" uo ON o\."userId" IS NULL AND o\."manualUserLink" = false AND uo\."plexUserId" = o\."sourceUserId" WHERE m\."source" = 'plex' AND m\."sourceUserId" = '1' AND o\."source" = 'plex' AND o\."serverInstance" = m\."serverInstance" AND o\."isServerAdmin" = true AND o\."sourceUserId" <> '1'/,
    "the owner row is found on the SAME server, by its admin flag, never the phantom row itself",
  );
  assert.doesNotMatch(sql, /m\."id"\) AS person/, "a MediaServerUser row id is never a person");
  // The subject branches are AUTOMATIC resolution: they skip a row an admin
  // pinned (guardrail 34), so a manual unlink stays its own identity.
  assert.match(
    sql,
    /LEFT JOIN "User" up ON m\."userId" IS NULL AND m\."manualUserLink" = false AND m\."source" = 'plex' AND up\."plexUserId" = m\."sourceUserId"/,
  );
  assert.match(
    sql,
    /LEFT JOIN "User" uj ON m\."userId" IS NULL AND m\."manualUserLink" = false AND m\."source" = 'jellyfin' AND uj\."jellyfinUserId" = m\."sourceUserId"/,
  );
  // No deactivated/purged filter on the subject join: the linkage rule never
  // filters on it (guardrail 34), so a person doesn't split when one is set.
  assert.doesNotMatch(sql, /deactivatedAt|purgedAt/);
});

test("40c co-watch ON: a target held only on a server the viewer has no grant for earns no co-watch credit (guardrail 35a)", async () => {
  linkUser();
  setCoWatch(true);
  playHistoryRows = [{ mediaServerUserId: "msu1", tmdbId: 60, mediaType: "MOVIE", watched: true, startedAt: daysAgo(1) }];
  // 601 is held only on the restricted "remote" server; 602 on the default one.
  seedCoWatch({ tmdbId: 60, mediaType: "MOVIE" }, [
    { tmdbId: 601, mediaType: "MOVIE" },
    { tmdbId: 602, mediaType: "MOVIE" },
  ]);
  registrySettings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote", restricted: true }]));
  visibilityLibraryRows = [
    { tmdbId: 601, mediaType: "MOVIE", serverInstance: "remote" },
    { tmdbId: 602, mediaType: "MOVIE", serverInstance: "" },
  ];

  const ungranted = await computeRecommendationsForUser("u1");
  assert.ok(!ungranted.candidates.some((c) => c.tmdbId === 601), "the restricted server's holding is never surfaced through co-watching");
  const visible = ungranted.candidates.find((c) => c.tmdbId === 602);
  assert.ok(visible, "a target the viewer can see still counts");

  // The same edges, with the grant: both count, and 602's credit is unchanged
  // (a hidden target is skipped in place, never shifting the ones behind it).
  users[0]!.mediaServerGrants = { plex: { remote: { view: true } } };
  const granted = await computeRecommendationsForUser("u1");
  assert.ok(granted.candidates.some((c) => c.tmdbId === 601), "a granted viewer sees it");
  assert.equal(granted.candidates.find((c) => c.tmdbId === 602)!.score, visible.score);

  // Also held on a server the viewer CAN see: not hidden.
  users[0]!.mediaServerGrants = null;
  visibilityLibraryRows.push({ tmdbId: 601, mediaType: "MOVIE", serverInstance: "" });
  const alsoVisible = await computeRecommendationsForUser("u1");
  assert.ok(alsoVisible.candidates.some((c) => c.tmdbId === 601));
});

test("scoring passes: the decay-sum is strongest-first and bounded; language and abandon are per-title multipliers", () => {
  // The three post-accumulation passes, on their own.
  const a = { score: 0, contributions: [1, 2] };
  const flood = { score: 0, contributions: Array.from({ length: 200 }, () => 1) };
  applyCorroboration([a, flood]);
  assert.equal(a.score, 2 + 1 * 0.75, "sorted strongest first before decaying");
  assert.ok(flood.score < 4 && flood.score > 3.9, `200 equal agreements stay under 4x one: ${flood.score}`);

  const en = { score: 1, language: "en" };
  const ko = { score: 1, language: "ko" };
  const unknown = { score: 1 };
  applyLanguageProfile([en, ko, unknown], new Map([["en", 9], ["ko", 1]]), 10);
  assert.equal(en.score, 1, "a language at or past the full share is untouched");
  assert.ok(ko.score < 1 && ko.score > 0.35, `a minor language is damped toward the floor, never cut: ${ko.score}`);
  assert.equal(unknown.score, 1, "no language recorded is not evidence");
  const untouched = { score: 1, language: "ko" };
  applyLanguageProfile([untouched], new Map(), 0);
  assert.equal(untouched.score, 1, "no profile, no damp");

  const bailed = { score: 1, tmdbId: 5, mediaType: "MOVIE" as MT };
  const kept = { score: 1, tmdbId: 5, mediaType: "TV" as MT };
  applyAbandonDamp([bailed, kept], new Set(["5:MOVIE"]));
  assert.equal(bailed.score, 0.3);
  assert.equal(kept.score, 1, "keyed by title AND type");
});

test("requiredSeedSources: the cohort's union is ranked by total seed weight, so a cut at the ceiling drops the least-wanted titles, the same ones every run", () => {
  const seed = (tmdbId: number, weight: number, mediaType: MT = "MOVIE") => ({ tmdbId, mediaType, weight, title: `T${tmdbId}`, source: "WATCH_HISTORY" as const });
  const required = requiredSeedSources([
    { seeds: [seed(5, 0.2), seed(2, 1.0), seed(1, 0.9)] },
    { seeds: [seed(3, 0.5, "TV"), seed(1, 0.9), seed(3, 0.5)] },
  ]);
  assert.deepEqual(
    required.map((r) => `${r.tmdbId}:${r.mediaType}`),
    ["1:MOVIE", "2:MOVIE", "3:MOVIE", "3:TV", "5:MOVIE"],
    "1 is wanted by two users (1.8 in all); the 0.5 tie breaks by key; the lightest comes last",
  );
});

test("40c pure: tasteFactor tiers, and a rating outranks a favorite", () => {
  assert.equal(tasteFactor(3, false), 0);
  assert.equal(tasteFactor(4, true), 0, "a favorite cannot rescue a 4/10");
  assert.equal(tasteFactor(5, false), TASTE_MEH_FACTOR);
  assert.equal(tasteFactor(7, true), 1, "the explicit 7 wins over the heart");
  assert.equal(tasteFactor(8, false), TASTE_LOVED_FACTOR);
  assert.equal(tasteFactor(null, true), TASTE_LOVED_FACTOR);
  assert.equal(tasteFactor(null, false), 1);
  const now = T0;
  const old = new Date(now - QUIT_SHOW_SETTLE_MS - DAY_MS);
  assert.equal(isQuitShow(2, 20, old, now), true);
  assert.equal(isQuitShow(5, 100, old, now), false, "more than QUIT_SHOW_MAX_PLAYS");
  assert.equal(isQuitShow(2, 9, old, now), false, "2/9 is not under the ratio");
  assert.equal(isQuitShow(2, null, old, now), false, "not on the server ⇒ never judged");
  assert.equal(isQuitShow(2, 20, null, now), false, "undated ⇒ not provably settled");
});

// ═══ an MDBList storm's FIRST verdict batch earns no verdict ═════════════════
// ORDER-DEPENDENT and deliberately at the very end: the jump below expires the
// OMDb lockout an earlier test tripped and the 30s API-key memos, and these
// tests leave MDBList's process-wide failure count where they put it.
//
// The MDBList breaker trips on the fifth failure in a row, and one verdict batch
// sends about two requests (a movie POST, a TV POST). Without a
// per-batch failure signal the first batch of a storm read MDBList as answering
// and stamped a week-long null verdict on every title it touched.

const { isMdblistQuotaLocked } = await import("../src/lib/mdblist.ts");

function unratedNode(tmdbId: number, mediaType: MT): NodeRow {
  return {
    tmdbId,
    mediaType,
    releaseDate: null,
    suggestionsRefreshedAt: null,
    suggestionCount: 0,
    quality: null,
    evidence: 0,
    qualityRatedAt: null,
  };
}

function useMdblistOnly(reply: "timeout" | "answer" | "refused"): void {
  // Past the OMDb lockout (an hour) and every 30s memo, with OMDb off: an
  // MDBList-only instance, so a null verdict is MDBList's answer alone.
  mock.timers.tick(2 * 60 * 60 * 1000);
  omdbKeyConfigured = false;
  omdbTimesOut = false;
  mdblistKeyConfigured = true;
  mdblistReply = reply;
  mdblistCalls = 0;
}

test("verdict pass: MDBList answered with no ratings ⇒ the null verdict IS stamped", async () => {
  useMdblistOnly("answer");
  nodeRows.push(unratedNode(910, "MOVIE"), unratedNode(911, "TV"));
  verdictWrites = [];
  try {
    const result = await refreshRecommendationGraph();
    assert.ok(mdblistCalls > 0, "precondition: MDBList was asked");
    assert.equal(result.verdictsDeferred, 0);
    assert.equal(result.titlesRated, 2, "MDBList answered — 'asked, nobody had ratings' is a verdict");
    assert.deepEqual(verdictWrites, [2], "ONE statement writes the whole batch, never a round trip per title");
    for (const node of nodeRows) {
      assert.ok(node.qualityRatedAt, "stamped");
      assert.equal(node.quality, null);
    }
  } finally {
    mdblistKeyConfigured = false;
  }
});

test("verdict pass: MDBList timing out in the FIRST batch of a storm, breaker not yet tripped ⇒ nothing is stamped", async () => {
  useMdblistOnly("timeout");
  nodeRows.push(unratedNode(920, "MOVIE"), unratedNode(921, "TV"));
  verdictWrites = [];
  try {
    const result = await refreshRecommendationGraph();
    assert.deepEqual(verdictWrites, [], "a batch whose verdicts are all deferred writes nothing at all");
    assert.equal(mdblistCalls, 2, "a movie POST and a TV POST — both timed out (no single-title probe follows a batch)");
    assert.equal(isMdblistQuotaLocked({ background: true }), false, "precondition: two failures do not trip the breaker");
    assert.equal(result.titlesRated, 0);
    assert.equal(result.verdictsDeferred, 2, "both titles are re-asked next run");
    for (const node of nodeRows) {
      assert.equal(node.qualityRatedAt, null, "no week-long verdict earned by a timeout");
    }
  } finally {
    mdblistKeyConfigured = false;
    mdblistReply = "answer";
  }
});

test("verdict pass: a REAL verdict earned while MDBList was not answering is written, but stamped to be re-derived within a day", async () => {
  // Guardrail 40 writes a real verdict however the batch fared; but one built
  // while a provider was down may rest on fewer sources than the title has, and
  // used to be trusted for the whole week.
  useMdblistOnly("timeout");
  nodeRows.push(unratedNode(940, "MOVIE"), unratedNode(941, "MOVIE"));
  // 940's ratings are already cached; 941 has none, and its MDBList batch times out.
  seedRatings(940, "movie", {
    imdbId: null, imdbRating: "8.0", imdbVotes: "100000", rottenTomatoes: "90%", rtAudienceScore: null, metacritic: null,
    traktRating: null, letterboxdRating: null, mdblistScore: null, malRating: null, rogerEbertRating: null, releasedDigital: null, trailerUrl: null,
  });
  try {
    const result = await refreshRecommendationGraph();
    const rated = nodeRows.find((n) => n.tmdbId === 940)!;
    assert.notEqual(rated.quality, null, "the real verdict is written");
    assert.equal(Date.now() - rated.qualityRatedAt!.getTime(), 6 * DAY_MS, "stamped to fall stale after a day, not a week");
    assert.equal(nodeRows.find((n) => n.tmdbId === 941)!.qualityRatedAt, null, "the null is deferred");
    assert.equal(result.verdictsDeferred, 1);
  } finally {
    mdblistKeyConfigured = false;
    mdblistReply = "answer";
  }
});

// LAST: MDBList's refusal latches the harness's MDBList key for an hour.
test("verdict pass: a REFUSED MDBList key is MDBList not answering — no null verdict is stamped", async () => {
  useMdblistOnly("refused");
  nodeRows.push(unratedNode(950, "MOVIE"));
  try {
    const result = await refreshRecommendationGraph();
    assert.ok(mdblistCalls > 0, "precondition: MDBList was asked, and refused the key");
    assert.equal(result.verdictsDeferred, 1);
    assert.equal(nodeRows.find((n) => n.tmdbId === 950)!.qualityRatedAt, null, "an outage of configuration earns no 'nobody answered'");
  } finally {
    mdblistKeyConfigured = false;
    mdblistReply = "answer";
  }
});

test("warm-recommendations: a history import cut short by its budget is a degraded run, beside failed users and a failed graph", () => {
  const base = {
    usersEligible: 3, usersUpdated: 3, usersSkipped: 0, usersFailed: 0, candidatesWritten: 9, graphFailed: false,
    graph: {} as never,
    serverHistory: { servers: 1, identities: 1, failedServers: 0, failedIdentities: 0, unresolved: 0, aborted: false },
  };
  assert.equal(warmRunProblems(base).problems, 0);
  const cut = warmRunProblems({ ...base, serverHistory: { ...base.serverHistory, aborted: true } });
  assert.equal(cut.problems, 1);
  assert.match(cut.error, /history import ran out of time/);
  assert.doesNotMatch(cut.error, /0 user\(s\) failed/, "no invented user failure");
  const both = warmRunProblems({ ...base, usersFailed: 2, graphFailed: true, serverHistory: { ...base.serverHistory, aborted: true } });
  assert.equal(both.problems, 4);
  assert.match(both.error, /graph refresh failed.*history import/);
  assert.equal(warmRunProblems({ ...base, usersFailed: 2 }).error, "2 user(s) failed to warm");
});

test("warm-recommendations: a history import that threw, or left servers or users unread, is a degraded run", () => {
  const base = {
    usersEligible: 3, usersUpdated: 3, usersSkipped: 0, usersFailed: 0, candidatesWritten: 9, graphFailed: false,
    graph: {} as never,
    serverHistory: { servers: 0, identities: 0, failedServers: 0, failedIdentities: 0, unresolved: 0, aborted: false },
  };
  const threw = warmRunProblems({ ...base, serverHistoryFailed: true });
  assert.equal(threw.problems, 1, "a thrown phase 0 is not a clean run");
  assert.match(threw.error, /history import failed/);
  assert.doesNotMatch(threw.error, /0 user\(s\) failed/);
  const unread = warmRunProblems({ ...base, serverHistory: { ...base.serverHistory, failedServers: 1, failedIdentities: 2 } });
  assert.equal(unread.problems, 3);
  assert.match(unread.error, /1 media server\(s\).*2 server user\(s\)/);
});
