import "server-only";
import { prisma } from "@/lib/prisma";
import type { MediaType, Prisma, RecommendationSeed } from "@/generated/prisma";
import type { TmdbMedia } from "@/lib/tmdb-types";
import { resolveLinkedMediaServerUserIds } from "@/lib/my-watch-history";
import { settleLimit } from "@/lib/concurrency";
import { getBlacklistSet } from "@/lib/blacklist";
import { batchCreateMany, BATCH_TX_TIMEOUT } from "@/lib/batch-write";
import { qualityMultiplier, withTmdbTerm } from "@/lib/recommendation-quality";
import { isFeatureEnabled } from "@/lib/features";
import { titlesHiddenFromUserId, type MediaTitleKey } from "@/lib/media-visibility";
import {
  emptyGraphResult,
  fetchFallbackPool,
  FOR_YOU_COWATCH_FEATURE_KEY,
  readCoWatchSuggestions,
  readGraphSuggestions,
  readTitleQuality,
  refreshRecommendationGraph,
  titleKey,
  toDbMediaType,
  toTmdbMediaType,
  type GraphRefreshResult,
} from "@/lib/recommendation-graph";
import { importServerWatchHistory, type ServerHistoryImportResult } from "@/lib/server-watch-history-data";

// qualityScoreOf moved to recommendation-quality.ts (the graph precomputes a
// verdict per TITLE, so the scorer can no longer live behind `server-only`).
// Re-exported here because it is this engine's prior conceptually, and every
// existing caller and test imports it from this module.
export { qualityScoreOf } from "@/lib/recommendation-quality";
export type { QualityVerdict } from "@/lib/recommendation-quality";

// "For You" recommendation engine. Seeds are drawn from a user's own watched
// PlayHistory + the media servers' own history (ServerWatchedTitle) + imported
// Trakt history + WatchlistItem + MediaRequest, weighted by what they SAID about
// a title (Trakt ratings, Jellyfin favorites) and damped for series they
// dropped. They fan out through the SERVER-WIDE recommendation graph
// (recommendation-graph.ts) — TMDB's suggestions plus the server's private
// co-watching — are scored, and cached per-user in UserRecommendation by the
// warm-recommendations cron. getUserRecommendations is the only
// live-request-path read — it never calls TMDB. Guardrails 40 and 40c.
//
// The key split is what is PER-USER and what is not. A seed's suggestion list
// and a candidate's quality verdict belong to the TITLE and are the same for
// every account, so refreshRecommendationGraph works them out once for the
// whole server, BEFORE this per-user pass. A user's pass is then just: pick
// their seeds, two indexed graph reads, and arithmetic.
//
// There is NO live fallback. This file makes no upstream call at all — not to
// TMDB, not to MDBList/OMDB — and the scheduling is what makes that safe rather
// than lossy: warmRecommendationsCache selects every user's seeds FIRST, hands
// that exact union to refreshRecommendationGraph as a REQUIRED set built without
// a per-run cap, and only then computes. A seed cannot be uncovered at compute
// time because the thing that decides what a seed is has already run.
//
// What that deliberately does NOT paper over: a source whose TMDB fetch failed
// during the build stays uncovered, and its seed contributes nothing this cycle.
// A fallback would have re-tried the same failing endpoint from the same process
// seconds later. The protection that matters is `conclusive` below — a shelf
// built from a materially incomplete seed set must never REPLACE a good one.

// "The last 300 titles you played". Note TITLES, not PlayHistory rows: one row is
// one EPISODE, so 300 rows can be a single series — the groupBy below collapses
// to distinct titles first, which is the unit a seed actually is. Counting raw
// plays instead would hand a 62-episode series 62 of the slots, which is the
// exact failure this file's selection order was rewritten to avoid.
//
// Deeper history is the point: at the original 20 slots the engine only ever saw
// a sliver of a real library.
//
// What raising this costs, now that the graph is the only supplier: every seed
// is part of the REQUIRED set, which refreshRecommendationGraph builds without a
// per-run cap (guardrail 40). So this does not grow the graph — every watched
// title was already a source via collectGraphSources — it moves titles from the
// capped speculative tail into the uncapped must-build-now tier. The bill is
// therefore paid on a COLD graph and at the 7-day TTL roll, not per run: in the
// steady state a source refreshes once every 14 runs.
//
// The two ceilings guardrail 40 requires re-checking on any change, at the
// 300 + 24 + 24 + 24 = 372 titles per user this now admits (history, watchlist,
// requests, and the loved pool — MAX_LOVED_SEEDS):
//   - MAX_REQUIRED_SOURCES (50k, a wall-clock bound) binds at ~134 zero-overlap
//     active users. Households share a library, so the real figure is far
//     higher — and overrun is a console.error naming the shortfall, never a
//     silent truncation. The loved pool rarely adds a NEW source: a loved title
//     is almost always one the viewer watched, so it is already in the graph.
//   - MAX_QUALITY_TITLES_PER_RUN (10k) is unchanged, so with more required
//     sources competing for the same verdict budget, quality convergence on a
//     cold instance takes proportionally more runs. Verdicts are spent
//     priority-first and an unrated candidate still ranks on relevance, so this
//     is a warm-up cost, not a correctness one.
// Exported so tests derive from it instead of re-pasting the number (the
// SEED_RECENCY_* precedent, and the same reason: a pin holding a literal stops
// testing the mechanism the moment the policy moves).
export const MAX_WATCH_HISTORY_SEEDS = 300;
const MAX_WATCHLIST_SEEDS = 24;
// A request is the strongest single-title signal a user can emit — they filled
// in a form asking for it — and for local/OIDC accounts with no linked media-
// server identity it is often the ONLY signal: their history reads resolve to
// zero server users, so before this pool existed those users' shelves were
// built from nothing at all. Every status seeds (even DECLINED — the admin
// vetoed the fulfilment, not the taste); the overfetch absorbs the per-
// arrInstance duplicate rows the unique key permits, collapsed newest-wins.
const MAX_REQUEST_SEEDS = 24;
const REQUEST_SEED_OVERFETCH = 3;
const SEED_RECENCY_WINDOW_MS = 180 * 24 * 60 * 60 * 1000;
// STORE the whole rated shortlist; SERVE the historical 200. The two used to be
// one number, which silently threw away paid-for work: ranks 200-299 were
// scored AND run through the ratings prior every cron, then discarded. Storing
// them costs one hundred small rows per user and buys instant backfill — when
// the read-time drift filter drops a row (watched, hidden, requested since the
// last cron), the next-ranked reserve row takes its place at the SAME render
// instead of the shelf shrinking for up to 12h.
//
// Keep MAX_STORED equal to RATING_SHORTLIST (declared below): larger would
// store unrated tails the quality prior never saw; smaller re-creates the
// discard. The serve cap is what every read surface sees — page size and the
// enrichment fan-out are tuned to it, so raise it deliberately or not at all.
const MAX_STORED_RECOMMENDATIONS_PER_USER = 300;
const MAX_SERVED_RECOMMENDATIONS = 200;
const USER_CONCURRENCY = 5;
const ACTIVE_USER_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

// ── Scoring ────────────────────────────────────────────────────────────────
// A candidate's score is the sum, over every seed that surfaced it, of
//
//     seedTypeWeight × recencyFactor(seed) × countFactor(seed) × positionFactor(item)
//
// Each factor answers a different question, and the previous single-factor model
// (position in the SEED LIST, nothing else) got two of them wrong.

// How fast a seed's influence fades with age, and how far it can fade. The floor
// is what makes deep history worth seeding at all: a pure half-life sends a
// three-year-old watch to ~0.004, so the extra slots above would buy nothing.
// At FLOOR 0.25 / half-life 400d a seed is worth 1.0 today, 0.80 at six months,
// 0.65 at a year, 0.46 at two, and never less than a quarter of a fresh one.
//
// Widened from 180d deliberately, to give older taste more of a vote. The trade
// is a COMPRESSED DYNAMIC RANGE — fresh-to-oldest falls from ~3.8x to ~2.8x —
// so the shelf carries more variety (flatter weights spread the reason slots
// across more seeds) at the cost of steering a little less on what the viewer is
// watching right now. That responsiveness is otherwise protected only here:
// selection is recency-FIRST, but once the seeds are chosen this decay is the
// only thing still ranking recent taste above old.
//
// NOTE this is NOT the same knob as SEED_RECENCY_WINDOW_MS above, which happens
// to share a name and used to share a value. That one only bounds the first
// query — the all-time top-up makes the selected set "the MAX_WATCH_HISTORY_SEEDS
// most recently played distinct titles" regardless of it — so widening THAT
// changes nothing.
//
// This replaces weighting by POSITION IN THE SEED LIST, which was ordered
// count-first — so a movie watched once last week ranked below a show binged
// years ago, and its recommendations were weighted as though it mattered less.
export const SEED_RECENCY_HALF_LIFE_MS = 400 * 24 * 60 * 60 * 1000;
export const SEED_RECENCY_FLOOR = 0.25;

// How much depth of engagement counts. PlayHistory writes one row PER EPISODE,
// so for a series this is effectively "how many episodes you played" (a movie
// contributes its rewatches). Raw counts put a 62-episode series two orders of
// magnitude above any film, so the signal is log10-compressed; the coefficient
// sets how much of that survives:
//
//     plays      1      5     10     24     40     62    200
//     at 0.3   1.00   1.21   1.30   1.41   1.48   1.54   1.69
//     at 0.4   1.00   1.28   1.40   1.55   1.64   1.72   1.92
//
// RAISED from 0.3 to 0.4: a series someone has put sixty episodes into should
// weigh appreciably more than a title they saw once, and at 0.3 it earned only
// a tenth more. The trade is deliberate — a heavy show's suggestions now sit
// higher on the shelf, so single-watch films sit lower than they did.
//
// This does NOT reopen the failure this file is designed against. That bug was
// count-first SELECTION — because of the per-episode rows, one long binge took
// every seed slot and films never seeded at all — and it is fixed at the source
// by the recency-first ordering in selectSeeds, which no coefficient here can
// undo. Depth only reweights titles recency already admitted.
//
// WHAT THIS COEFFICIENT ACTUALLY BUYS, stated plainly because the obvious
// reading of it is wrong: depth and recency MULTIPLY, so enough depth offsets
// any amount of age. The crossover — how stale a 40-episode binge must get
// before a watch from today outranks it — is ~327 days at 0.3 and ~424 days at
// 0.4. So "recency beats play count" was never absolute; it holds past the
// crossover and fails inside it, and this raise moves that line by ~3 months.
// Do not reason about it as "recency spans 4x so it dominates": the floor is
// only approached after many years, and at realistic ages recency's live range
// is far narrower than its full span. Past ~0.45 the crossover passes the
// fixture in "scoring: a fresh single watch outweighs an old binge" and that
// test — a real policy pin, not an incidental one — starts failing.
export const SEED_COUNT_WEIGHT = 0.4;

// Position of a suggestion WITHIN its seed's list. TMDB returns its behavioural
// /recommendations first and the cruder /similar after (see getMovieSuggestions),
// so this favours the former without either endpoint being named here.
//
// It exists because the list is now 40 long (SUGGESTIONS_CACHE_MAX, widened from
// 18). Scoring every entry equally meant the 40th — a weak keyword match — voted
// as loudly as the 1st, which diluted the ranking exactly as the pool grew.
// 1/(1 + i/10) is 1.0 at the head, 0.53 by the 10th and 0.20 at the 40th: sharp
// where it matters, with a long tail that still lets broad corroboration promote
// a title many seeds agree on.
const SUGGESTION_POSITION_K = 10;

// ── Language consistency ───────────────────────────────────────────────────
// Someone who watches English-language films should not have a shelf sprinkled
// with one-off Korean or Spanish titles just because a single seed pointed
// there. TMDB's /similar in particular crosses languages freely.
//
// The profile is built from the suggestion pool itself, weighted by
// contribution — NOT from the seeds, which have no language to read: seeds come
// from a PlayHistory groupBy and that table stores no language column, so
// getting one per seed would cost a TMDB details fetch each (100 per user per
// run). The pool is a sound proxy precisely because it is generated FROM the
// seeds: 95 English-ish seeds produce overwhelmingly English suggestions, and a
// lone foreign-language seed contributes a correspondingly small share.
//
// A language reaching LANGUAGE_FULL_SHARE of the weighted pool is treated as
// fully part of the viewer's taste (so a genuine anime-plus-Hollywood diet
// keeps both), and anything below that scales down toward a floor rather than
// being cut — this is a de-emphasis, not a filter, and a title corroborated by
// many seeds can still outrank on merit.
const LANGUAGE_FULL_SHARE = 0.15;
const LANGUAGE_FLOOR = 0.35;

// ── Quality prior ──────────────────────────────────────────────────────────
// Relevance ("this resembles what you watch") is not the same as worth
// watching. After relevance ranking, the top slice is re-weighted by what the
// rating sources say. The prior itself — the per-source evidence weights, the
// confidence scaling and the obscurity damp — lives in recommendation-quality.ts,
// because a title's verdict is a property of the TITLE and the graph precomputes
// it server-wide (see applyQualityPrior below).
//
// Only the shortlist is rated: rating every candidate would mean thousands of
// lookups, and anything below the shortlist was never going to be stored
// anyway. Relevance gates, quality refines. Keep this equal to
// MAX_STORED_RECOMMENDATIONS_PER_USER — see the note there.
const RATING_SHORTLIST = 300;
// ── Cold-start fallback ────────────────────────────────────────────────────
// A user with no seeds — no linked watch history, empty watchlist, no requests
// — used to get a conclusive empty: a blank page with an empty-state blurb,
// for up to 12h between crons, exactly when the app most needs to make a first
// impression. Their shelf now fills from the prewarmed trending/popular caches
// (warm-list-cache keeps them hot, so the marginal cost is ~zero), run through
// the same quality prior so it is at least a GOOD generic shelf.
//
// The honesty engineering is the load-bearing part: fallback rows are labeled
// "popular right now", never given a fabricated reason line, and never wear a
// match-tier chip — a "Top match" on a title picked for everyone would erode
// the chip's meaning everywhere. Thin shelves top up to this target the same
// way, with fallback rows ranked strictly BELOW every real pick.
const FALLBACK_SHELF_TARGET = 100;
// ── Corroboration cap ──────────────────────────────────────────────────────
// A candidate's contributions no longer sum unbounded. Sorted strongest-first,
// the i-th contribution is scaled by DECAY^i, so total amplification over the
// single best contribution is bounded by 1/(1-DECAY) = 4x.
//
// This deliberately REVERSES the original "broad corroboration wins" design.
// What that design actually selected for, at 124 seeds, was the centroid of
// the user's taste: the titles a little similar to EVERYTHING — sequels,
// same-franchise entries, the most generic picks — collected dozens of small
// contributions and deterministically owned page 1, while a strong match
// surfaced by one or two seeds could never catch up no matter how good.
// Bounding at 4x keeps corroboration meaningful (4x is still a big lead) while
// letting a first-place single-seed match compete with a wall of 40th-place
// agreements. The trade: a title genuinely adored across a whole library ranks
// somewhat lower than before — accepted, page 1 was drowning in its franchise.
const CORROBORATION_DECAY = 0.75;

// ── Abandoned-play dampening ───────────────────────────────────────────────
// The engine only ever learned from what the user LIKED — a title they started
// and demonstrably bailed on could come straight back as a recommendation.
// Sampled-but-unfinished titles (watched:false rows only; anything with a
// watched:true row is excluded upstream) are dampened, never excluded: a 15%
// abandon might be revisited someday, it just should not spend shelf rank.
//
// Two guards make it safe, and both exist for the same reason — watched:false
// is NOISY:
//   - the ratio guard is CUMULATIVE: a movie watched in two weeknight halves
//     has zero watched:true rows yet ~100% total playtime, so the per-row flag
//     alone would dampen the most normal viewing pattern there is. Only under
//     35% TOTAL playtime reads as a bail;
//   - the settle window: a pause five days ago is a pause, not a verdict. The
//     signal only counts once the last touch is two weeks old.
// A row with no usable runtime is skipped — can't judge a ratio you can't
// compute. Fires per-title only, never on a neighborhood of similar titles.
const ABANDON_DAMP = 0.3;
const ABANDON_MAX_CUMULATIVE_RATIO = 0.35;
const ABANDON_SETTLE_MS = 14 * 24 * 60 * 60 * 1000;
const ABANDON_SCAN_LIMIT = 500;

// Share of the weighted pool a language holds → its multiplier.
function languageFactor(share: number): number {
  return LANGUAGE_FLOOR + (1 - LANGUAGE_FLOOR) * Math.min(1, share / LANGUAGE_FULL_SHARE);
}

// The bands behind the "Top match" / "Strong match" chip, as fractions of the
// viewer's own ranked set.
//
// Banded by RANK, not by score. A raw score is a sum of seed weights, so its
// magnitude tracks how much history someone has rather than how good the pick
// is — two people cannot be compared, and even within one shelf the ratio to
// the top score depends on whether that top title happened to be corroborated
// by 30 seeds or 3. Rank position is the thing the engine actually asserts.
//
// The chip earns its place because SORTING HIDES THE RANKING: choose Newest or
// Highest rated and the engine's ordering is gone from the page entirely. This
// is what carries it through.
const MATCH_TIER_TOP_FRACTION = 0.1;
const MATCH_TIER_STRONG_FRACTION = 0.33;

// index is the position in the viewer's full ranked set, AFTER drift filtering
// but BEFORE any page-level type/availability filter — so narrowing to TV never
// re-labels a title that did not move.
function matchTierFor(index: number, total: number): "top" | "strong" | undefined {
  if (total <= 0) return undefined;
  // ceil, so a shelf of any size still labels its best pick rather than
  // rounding the whole top band away.
  if (index < Math.ceil(total * MATCH_TIER_TOP_FRACTION)) return "top";
  if (index < Math.ceil(total * MATCH_TIER_STRONG_FRACTION)) return "strong";
  return undefined;
}

// Watchlist is an unambiguous single-person signal (added through the Summonarr
// UI by whoever is signed in); watch-history via resolveLinkedMediaServerUserIds
// can represent a shared Plex/Jellyfin household profile. Watchlist gets a
// higher per-seed weight but fewer slots, so history still dominates volume.
const WATCHLIST_SEED_WEIGHT = 1.5;
const WATCH_HISTORY_SEED_WEIGHT = 1.0;
// Same weight as the watchlist: both are unambiguous single-person acts. The
// two never double-count — a title in several pools seeds exactly once (see
// the dedup in selectSeeds).
const REQUEST_SEED_WEIGHT = 1.5;

// ── Taste: ratings and favorites (guardrail 40c) ───────────────────────────
// What a person SAID about a title, not only that they watched it: their own
// Trakt ratings (1–10, while "use my Trakt history" is on) and their Jellyfin
// favorites. It multiplies the weight of the seed it is about:
//   - 8–10 on Trakt, or a Jellyfin favorite → LOVED, ×TASTE_LOVED_FACTOR;
//   - 5 → lukewarm, ×TASTE_MEH_FACTOR;
//   - 1–4 → NEVER a seed. "Because you watched X" about a title someone rated
//     3/10 is the worst card the shelf can produce;
//   - 6–7, or no opinion → unchanged.
// A rating outranks a favorite: it is the more explicit statement.
//
// A dislike only removes its OWN seed. It is deliberately not fanned out to the
// titles that resemble it: the 2026-08 audit rejected anti-seed neighbourhoods
// (hides concentrate in the viewer's densest taste region, so a handful can
// invert a shelf toward the periphery), and ratings would carry the same flaw.
export const TASTE_LOVED_FACTOR = 1.75;
export const TASTE_MEH_FACTOR = 0.5;
export const TASTE_LOVED_MIN_RATING = 8;
export const TASTE_DISLIKED_MAX_RATING = 4;
// A loved title too old to win one of the recency-ordered history slots still
// seeds, from a pool of its own. This is a seed cap, so it is a build-budget
// knob too (guardrail 40): it raises the per-user ceiling by this much.
export const MAX_LOVED_SEEDS = 24;

// ── Quit shows ─────────────────────────────────────────────────────────────
// PlayHistory counts episodes, so two episodes of a sixty-episode series used to
// read as a modest "liked it" seed. A series the viewer demonstrably dropped is
// DAMPENED as a seed (never dropped — they did choose to start it), judged
// against the episodes the server itself holds (TVEpisodeCache):
//   - at most QUIT_SHOW_MAX_PLAYS episode plays, AND under QUIT_SHOW_MAX_RATIO of
//     the episodes on the server — so a short series finished in four plays is
//     not "quit", and neither is a long one someone is steadily working through;
//   - the server holds at least QUIT_SHOW_MIN_EPISODES regular episodes — the
//     ratio means nothing against a two-episode download;
//   - the last watch is QUIT_SHOW_SETTLE_MS old: a show started last week is
//     being watched, not abandoned;
//   - never a LOVED title: a favorite or an 8+ rating says otherwise.
// A series not on the server (Trakt history only) is never judged.
export const QUIT_SHOW_DAMP = 0.3;
export const QUIT_SHOW_MAX_PLAYS = 4;
export const QUIT_SHOW_MAX_RATIO = 0.2;
export const QUIT_SHOW_MIN_EPISODES = 8;
export const QUIT_SHOW_SETTLE_MS = 30 * 24 * 60 * 60 * 1000;

// ── Server co-watching ─────────────────────────────────────────────────────
// "People on this server who watched the seed also watched this"
// (CoWatchSuggestion, built server-wide by recommendation-graph.ts). It adds
// candidates TMDB never suggests and corroborates the ones it does. Weighted
// below a TMDB suggestion at the same position: TMDB's lists are built from far
// more viewers than any home server has. Every edge clears a distinct-viewer
// floor at build time, so nothing here can point at one person's viewing.
// OPT-IN (feature.behavior.forYouCoWatch, default OFF): with it off, a shelf is
// built from the viewer's own records and nobody else's.
export const COWATCH_WEIGHT = 0.6;

export interface TasteSignal {
  // The title it is about, so a loved seed is built from typed fields rather
  // than by splitting its candidateKey back apart.
  tmdbId: number;
  mediaType: MediaType;
  // Multiplier on the seed's weight; 0 = vetoed (never a seed).
  factor: number;
  // The latest evidence (rated, or last watched) — orders the loved pool.
  at: Date | null;
  title: string;
  // Whether the viewer is known to have watched it, which is what lets a loved
  // title seed under the "Because you watched…" wording.
  watched: boolean;
  plays: number;
}

// A Trakt rating (1–10, or null) and a favorite flag → the seed multiplier.
// Pure — see the TASTE_* constants for the policy.
export function tasteFactor(rating: number | null, favorite: boolean): number {
  if (rating !== null) {
    if (rating <= TASTE_DISLIKED_MAX_RATING) return 0;
    if (rating >= TASTE_LOVED_MIN_RATING) return TASTE_LOVED_FACTOR;
    if (rating === 5) return TASTE_MEH_FACTOR;
    return 1;
  }
  return favorite ? TASTE_LOVED_FACTOR : 1;
}

// One viewer's taste signals by candidateKey. Pure.
export function buildTasteSignals(
  ratings: readonly { tmdbId: number; mediaType: MediaType; title: string; rating: number; ratedAt: Date }[],
  favorites: readonly { tmdbId: number; mediaType: MediaType; title: string; plays: number; lastWatchedAt: Date | null }[],
): Map<string, TasteSignal> {
  const fav = new Map<string, { tmdbId: number; mediaType: MediaType; title: string; plays: number; lastWatchedAt: Date | null }>();
  for (const f of favorites) {
    const k = candidateKey(f.tmdbId, f.mediaType);
    const prior = fav.get(k);
    if (!prior) {
      fav.set(k, { tmdbId: f.tmdbId, mediaType: f.mediaType, title: f.title, plays: f.plays, lastWatchedAt: f.lastWatchedAt });
      continue;
    }
    // The same title favorited on two servers: one signal, the larger evidence.
    prior.plays = Math.max(prior.plays, f.plays);
    if (f.lastWatchedAt && (!prior.lastWatchedAt || f.lastWatchedAt > prior.lastWatchedAt)) prior.lastWatchedAt = f.lastWatchedAt;
  }
  const out = new Map<string, TasteSignal>();
  for (const r of ratings) {
    const k = candidateKey(r.tmdbId, r.mediaType);
    const f = fav.get(k);
    const at = f?.lastWatchedAt && f.lastWatchedAt > r.ratedAt ? f.lastWatchedAt : r.ratedAt;
    out.set(k, {
      tmdbId: r.tmdbId,
      mediaType: r.mediaType,
      factor: tasteFactor(r.rating, f !== undefined),
      at,
      title: r.title,
      watched: true,
      plays: f?.plays ?? 0,
    });
  }
  for (const [k, f] of fav) {
    if (out.has(k)) continue;
    out.set(k, {
      tmdbId: f.tmdbId,
      mediaType: f.mediaType,
      factor: tasteFactor(null, true),
      at: f.lastWatchedAt,
      title: f.title,
      watched: f.plays > 0,
      plays: f.plays,
    });
  }
  return out;
}

// The half of the quit test that needs no episode count: few enough plays, and
// settled long enough. Undated ⇒ can't show it is settled; leave it alone. The
// seed selection asks the server for episode counts only for series that pass
// this. Pure — see the QUIT_SHOW_* constants.
export function couldBeQuitShow(plays: number, lastAt: Date | null, now: number): boolean {
  return plays <= QUIT_SHOW_MAX_PLAYS && lastAt !== null && now - lastAt.getTime() >= QUIT_SHOW_SETTLE_MS;
}

// Whether a series seed reads as dropped. `episodesOnServer` is null when the
// server holds none of it (never judged). Pure — the ONE home of the quit
// thresholds (couldBeQuitShow plus the ratio against the server's episodes).
export function isQuitShow(plays: number, episodesOnServer: number | null, lastAt: Date | null, now: number): boolean {
  if (!couldBeQuitShow(plays, lastAt, now)) return false;
  if (episodesOnServer === null || episodesOnServer < QUIT_SHOW_MIN_EPISODES) return false;
  return plays / episodesOnServer < QUIT_SHOW_MAX_RATIO;
}

export interface RecommendationCandidate {
  tmdbId: number;
  mediaType: MediaType;
  title: string;
  overview: string | null;
  posterPath: string | null;
  backdropPath: string | null;
  releaseDate: string | null;
  voteAverage: number;
  score: number;
  rank: number;
  // The single strongest seed that surfaced this candidate, and how many seeds
  // surfaced it in total. `score` says HOW MUCH the engine likes a title;
  // these say WHY, which is what the /for-you page shows the user.
  //
  // Nullable because a cold-start FALLBACK row has no seed to name: it carries
  // reasonSource TRENDING with the other three null (and seedCount 0), which
  // keeps the read path's all-four-non-null gate closed — the one honesty rule
  // the fallback feature hangs on is that it may never fabricate a "Because
  // you watched…". Real candidates always fill all four.
  reasonTmdbId: number | null;
  reasonTitle: string | null;
  reasonMediaType: MediaType | null;
  reasonSource: RecommendationSeed | null;
  seedCount: number;
  // Every seed behind the candidate, strongest contribution first, capped at
  // MAX_REASON_SEEDS — what "Because you watched X + N more" expands into.
  // The first entry is the reason* seed above. null for fallback rows.
  reasonSeeds: RecommendationReasonSeed[] | null;
}

// One title in a candidate's "because of" list. The four fields the reason*
// columns carry for the strongest seed, for each of them.
// The pools a seed can come from. TRENDING is the fallback rows' marker, never
// a seed — typed out here so no seed-side code has to re-check it.
export type SeedSource = Exclude<RecommendationSeed, "TRENDING">;

export interface RecommendationReasonSeed {
  tmdbId: number;
  title: string;
  mediaType: MediaType;
  source: SeedSource;
}

// How many seeds a row keeps in reasonSeeds. A popular title can be surfaced by
// dozens of a heavy viewer's seeds; past this the list stops explaining and
// starts padding, and 200 rows × the cap is what each user's shelf stores.
// seedCount still reports the true total.
export const MAX_REASON_SEEDS = 25;

function reasonSeedOf(seed: { tmdbId: number; title: string; mediaType: MediaType; source: SeedSource }): RecommendationReasonSeed {
  return { tmdbId: seed.tmdbId, title: seed.title, mediaType: seed.mediaType, source: seed.source };
}

// Strongest contribution first — the same order, and the same tie rule, that
// picks the reason* seed (a stable sort keeps the incumbent on a tie), so the
// list's first entry IS that seed. One entry per seed title: if a seed ever
// reached a candidate twice, its stronger contribution is the one kept.
export function orderReasonSeeds(
  refs: { seed: RecommendationReasonSeed; contribution: number }[],
): RecommendationReasonSeed[] {
  const sorted = [...refs].sort((a, b) => b.contribution - a.contribution);
  const seen = new Set<string>();
  const out: RecommendationReasonSeed[] = [];
  for (const { seed } of sorted) {
    const key = candidateKey(seed.tmdbId, seed.mediaType);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(seed);
    if (out.length >= MAX_REASON_SEEDS) break;
  }
  return out;
}

// The stored shape of UserRecommendation.reasonSeeds: an OBJECT wrapping the
// list. A Json column must never hold a top-level array — db-export tells a
// Postgres array column from a JSON one by JS shape alone, so an array here
// would be dumped as an array literal and the restore would fail (22P02). See
// the schema-invariants pin. `v` versions the shape for a later change.
export function storedReasonSeeds(seeds: RecommendationReasonSeed[]): Prisma.InputJsonValue {
  return { v: 1, seeds: seeds.map((s) => ({ ...s })) };
}

// Read-side guard for the JSON column: a row is only as trustworthy as the
// code that wrote it, and a malformed entry must drop out rather than render
// as "Because you watched undefined". Accepts only the { v: 1, seeds } shape.
export function parseReasonSeeds(value: unknown): RecommendationReasonSeed[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const { v, seeds } = value as Record<string, unknown>;
  if (v !== 1 || !Array.isArray(seeds)) return [];
  const out: RecommendationReasonSeed[] = [];
  for (const v of seeds) {
    if (!v || typeof v !== "object") continue;
    const { tmdbId, title, mediaType, source } = v as Record<string, unknown>;
    if (typeof tmdbId !== "number" || !Number.isInteger(tmdbId)) continue;
    if (typeof title !== "string" || title.length === 0) continue;
    if (mediaType !== "MOVIE" && mediaType !== "TV") continue;
    if (source !== "WATCH_HISTORY" && source !== "WATCHLIST" && source !== "REQUEST") continue;
    out.push({ tmdbId, title, mediaType, source });
    if (out.length >= MAX_REASON_SEEDS) break;
  }
  return out;
}

export interface Seed {
  tmdbId: number;
  mediaType: MediaType;
  weight: number;
  // Carried purely so a candidate can name its reason. The title is denormalized
  // off the seed row (PlayHistory.title / WatchlistItem.title) rather than looked
  // up later — a title watched years ago may have no TMDB cache row left.
  title: string;
  source: SeedSource;
}

// The graph's title key (recommendation-graph.ts): one shape for both halves.
const candidateKey = titleKey;

// How much a seed still counts, given when it was last watched (or added to the
// watchlist). Bounded below by SEED_RECENCY_FLOOR so old-but-real taste keeps a
// vote. An absent timestamp is treated as maximally old rather than dropped —
// the seed is genuine, we just can't date it.
function recencyFactor(at: Date | null | undefined, now: number): number {
  if (!at) return SEED_RECENCY_FLOOR;
  // Clamp negatives: a clock skew that puts a watch in the future must not
  // amplify a seed past a fresh one.
  const ageMs = Math.max(0, now - at.getTime());
  const decayed = Math.pow(0.5, ageMs / SEED_RECENCY_HALF_LIFE_MS);
  return SEED_RECENCY_FLOOR + (1 - SEED_RECENCY_FLOOR) * decayed;
}

// Repeat-watch signal, log-compressed — see SEED_COUNT_WEIGHT.
function countFactor(count: number): number {
  return 1 + SEED_COUNT_WEIGHT * Math.log10(Math.max(1, count));
}

// Weight of a single suggestion by its rank within its seed's list.
function positionFactor(index: number): number {
  return 1 / (1 + index / SUGGESTION_POSITION_K);
}

// Seeds are weighted ABSOLUTELY (by their own age and repeat count), not by
// their position in the selected list. Two consequences worth knowing:
//   - a seed's weight no longer depends on how many other seeds there are, so
//     raising MAX_WATCH_HISTORY_SEEDS cannot dilute the ones already there;
//   - the top seed is no longer pinned to exactly 1.0 — a viewer whose most
//     recent watch was months ago has uniformly lower weights. Scores are only
//     ever compared WITHIN one user, so that is immaterial to the ranking.
function weightSeeds(
  rows: { tmdbId: number; mediaType: MediaType; title: string; lastAt?: Date | null; count?: number }[],
  typeWeight: number,
  source: SeedSource,
  now: number,
): Seed[] {
  return rows.map((r) => ({
    tmdbId: r.tmdbId,
    mediaType: r.mediaType,
    title: r.title,
    source,
    weight: typeWeight * recencyFactor(r.lastAt, now) * countFactor(r.count ?? 1),
  }));
}

// One history seed candidate, before weighting.
export interface HistorySeedRow {
  tmdbId: number;
  mediaType: MediaType;
  title: string;
  lastAt: Date | null;
  count: number;
}

// Fold a user's OTHER watch records — their imported Trakt history and the
// media servers' own history (ServerWatchedTitle, guardrail 40c) — into the
// PlayHistory rows. Still AT MOST `max` titles (MAX_WATCH_HISTORY_SEEDS), so
// this pool's seed ceiling, and with it the graph's required-set budget, is
// unchanged (guardrail 40: a seed cap is a build-budget knob, and this one did
// not move). Every record competes for the same slots by recency.
//
// A title in several is ONE seed: the later watch and the LARGEST play count
// win. Never the sum — a Trakt scrobbler records the very plays the server did,
// and the server's own history repeats every play PlayHistory logged since the
// install, so summing would double (or triple) the same viewing.
//
// No extra rows ⇒ the PlayHistory rows come back exactly as given (already
// recency-ordered by the query), so an instance without them is untouched.
// Pure.
export function mergeHistorySeedRows(
  serverRows: readonly HistorySeedRow[],
  extraRows: readonly HistorySeedRow[],
  max: number,
): HistorySeedRow[] {
  if (extraRows.length === 0) return serverRows.slice(0, max);
  const byKey = new Map<string, HistorySeedRow>();
  for (const r of serverRows) byKey.set(candidateKey(r.tmdbId, r.mediaType), { ...r });
  for (const r of extraRows) {
    const key = candidateKey(r.tmdbId, r.mediaType);
    const prior = byKey.get(key);
    if (!prior) {
      byKey.set(key, { ...r });
      continue;
    }
    const priorAt = prior.lastAt?.getTime() ?? -Infinity;
    const traktAt = r.lastAt?.getTime() ?? -Infinity;
    byKey.set(key, {
      ...prior,
      lastAt: traktAt > priorAt ? r.lastAt : prior.lastAt,
      count: Math.max(prior.count, r.count),
    });
  }
  // Newest first; ties keep the server-first insertion order (stable sort).
  return [...byKey.values()]
    .sort((a, b) => (b.lastAt?.getTime() ?? -Infinity) - (a.lastAt?.getTime() ?? -Infinity))
    .slice(0, max);
}

// A connected user's imported Trakt history (src/lib/trakt-user.ts), newest
// first — only while they keep "use my Trakt history" on. Local rows, so the
// engine still makes no upstream call (guardrail 40). `tmdbIds` narrows the read
// to those titles (the read-time drift filter, see collectKnownTitleKeys).
function readTraktHistory(userId: string, take?: number, tmdbIds?: number[]) {
  return prisma.traktWatchedItem.findMany({
    where: {
      userId,
      user: { traktConnection: { is: { historySeeds: true } } },
      ...(tmdbIds ? { tmdbId: { in: tmdbIds } } : {}),
    },
    orderBy: { lastWatchedAt: "desc" },
    ...(take !== undefined ? { take } : {}),
    select: { tmdbId: true, mediaType: true, title: true, lastWatchedAt: true, plays: true },
  });
}

// The media servers' own history for the user's linked identities, newest
// first (ServerWatchedTitle — imported by server-watch-history-data.ts, so the
// engine still makes no upstream call). One title can appear once per identity
// (a Plex AND a Jellyfin account), so the read takes a multiple of the slots;
// mergeHistorySeedRows folds the duplicates.
function readServerHistory(linkedServerUserIds: string[]) {
  if (linkedServerUserIds.length === 0) return Promise.resolve([]);
  return prisma.serverWatchedTitle.findMany({
    where: { mediaServerUserId: { in: linkedServerUserIds }, plays: { gt: 0 } },
    orderBy: { lastWatchedAt: { sort: "desc", nulls: "last" } },
    take: MAX_WATCH_HISTORY_SEEDS * Math.min(linkedServerUserIds.length, 4),
    select: { tmdbId: true, mediaType: true, title: true, lastWatchedAt: true, plays: true },
  });
}

// Jellyfin favorites for the user's linked identities — every one, however old
// (an undated favorite would sort last and be cut by a recency take).
function readServerFavorites(linkedServerUserIds: string[]) {
  if (linkedServerUserIds.length === 0) return Promise.resolve([]);
  return prisma.serverWatchedTitle.findMany({
    where: { mediaServerUserId: { in: linkedServerUserIds }, favorite: true },
    select: { tmdbId: true, mediaType: true, title: true, plays: true, lastWatchedAt: true },
  });
}

// The user's own Trakt ratings — under the SAME switch as their Trakt history,
// carried in the where clause so an opted-out user's rows are never read.
function readTraktRatings(userId: string, tmdbIds?: number[]) {
  return prisma.traktRating.findMany({
    where: {
      userId,
      user: { traktConnection: { is: { historySeeds: true } } },
      ...(tmdbIds ? { tmdbId: { in: tmdbIds } } : {}),
    },
    select: { tmdbId: true, mediaType: true, title: true, rating: true, ratedAt: true },
  });
}

// Regular-season episodes the server holds per series (season 0 — specials —
// excluded), the larger of the Plex and Jellyfin counts. Only series that could
// read as quit are asked about, which keeps the IN list short.
async function episodesOnServer(tmdbIds: number[]): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  if (tmdbIds.length === 0) return out;
  const rows = await prisma.tVEpisodeCache.groupBy({
    by: ["tmdbId", "source"],
    where: { tmdbId: { in: tmdbIds }, seasonNumber: { gte: 1 } },
    _count: { _all: true },
  });
  for (const r of rows) out.set(r.tmdbId, Math.max(out.get(r.tmdbId) ?? 0, r._count._all));
  return out;
}

// The user's watched titles from PlayHistory, recency-first.
//
// NOTE the orderBy is RECENCY-first, not count-first. PlayHistory has one row
// per episode, so ordering by count would let long series crowd out every film.
// Play count still matters, but as a weight (countFactor) rather than as the
// selection key. title rides along in the aggregate so naming the seed
// ("Because you watched X") costs no second query. PlayHistory.title is the
// show/movie title — episodeTitle is a separate column — so it is already the
// right label for a TV seed. _max picks one arbitrary row's title within the
// group; every row in a (tmdbId, mediaType) group is the same title except for
// upstream renames, where the newest spelling is fine.
function groupWatchedHistory(linkedServerUserIds: string[], windowed: boolean, take: number) {
  return prisma.playHistory.groupBy({
    by: ["tmdbId", "mediaType"],
    where: {
      mediaServerUserId: { in: linkedServerUserIds },
      watched: true,
      tmdbId: { not: null },
      mediaType: { not: null },
      ...(windowed ? { startedAt: { gte: new Date(Date.now() - SEED_RECENCY_WINDOW_MS) } } : {}),
    },
    _count: { tmdbId: true },
    _max: { startedAt: true, title: true },
    orderBy: [{ _max: { startedAt: "desc" } }, { _count: { tmdbId: "desc" } }],
    take,
  });
}
type WatchedHistoryGroup = Awaited<ReturnType<typeof groupWatchedHistory>>[number];

// Everything seed selection draws on, read together.
async function readSeedInputs(userId: string, linkedServerUserIds: string[]) {
  const [windowedRows, watchlistRows, requestRows, traktRows, serverWatchedRows, favoriteRows, ratingRows] = await Promise.all([
    linkedServerUserIds.length === 0
      ? Promise.resolve([])
      : groupWatchedHistory(linkedServerUserIds, true, MAX_WATCH_HISTORY_SEEDS),
    prisma.watchlistItem.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      take: MAX_WATCHLIST_SEEDS,
      select: { tmdbId: true, mediaType: true, title: true, createdAt: true },
    }),
    // Every own request, any status (see MAX_REQUEST_SEEDS). requestedBy is the
    // row's attributed user, which covers on-behalf requests too — the row has
    // no created-by column, so "requests attributed to this user" is the finest
    // grain the schema can express.
    prisma.mediaRequest.findMany({
      where: { requestedBy: userId },
      orderBy: { createdAt: "desc" },
      take: MAX_REQUEST_SEEDS * REQUEST_SEED_OVERFETCH,
      select: { tmdbId: true, mediaType: true, title: true, createdAt: true },
    }),
    // The newest MAX_WATCH_HISTORY_SEEDS are all the merge can ever keep.
    readTraktHistory(userId, MAX_WATCH_HISTORY_SEEDS),
    readServerHistory(linkedServerUserIds),
    readServerFavorites(linkedServerUserIds),
    readTraktRatings(userId),
  ]);
  return { windowedRows, watchlistRows, requestRows, traktRows, serverWatchedRows, favoriteRows, ratingRows };
}

// History seeds track CURRENT taste. The windowed query and the all-time top-up
// together yield exactly "the most recently played MAX_WATCH_HISTORY_SEEDS
// titles": the window returns the newest of them, and the top-up extends
// backwards past 180 days only when a quiet viewer has not filled the slots.
// The window just keeps the common query small. Older titles get lower recency
// weights, so they rarely outrank recent taste; a fully dormant household (zero
// windowed rows) seeds purely from all-time history. The exclusion set
// (buildExclusionSet) stays all-time on purpose: an old watch must still never
// come back as a "new" recommendation.
async function topUpHistory(linkedServerUserIds: string[], windowedRows: WatchedHistoryGroup[]): Promise<WatchedHistoryGroup[]> {
  if (linkedServerUserIds.length === 0 || windowedRows.length >= MAX_WATCH_HISTORY_SEEDS) return windowedRows;
  // Overfetch by the windowed count: every windowed title also sits in the
  // all-time grouping, so the worst case needs that many extras to still fill
  // the remaining slots after dedup.
  const seen = new Set(windowedRows.map((r) => `${r.tmdbId}:${r.mediaType}`));
  const allTime = await groupWatchedHistory(linkedServerUserIds, false, MAX_WATCH_HISTORY_SEEDS + seen.size);
  return [
    ...windowedRows,
    ...allTime.filter((r) => !seen.has(`${r.tmdbId}:${r.mediaType}`)),
  ].slice(0, MAX_WATCH_HISTORY_SEEDS);
}

// groupBy's TS types keep tmdbId/mediaType nullable even though the where
// clause already excludes nulls, so they are narrowed here rather than cast.
// Pure.
function historySeedRowsOf(groups: WatchedHistoryGroup[]): HistorySeedRow[] {
  const out: HistorySeedRow[] = [];
  for (const r of groups) {
    if (r.tmdbId == null || r.mediaType == null) continue;
    out.push({
      tmdbId: r.tmdbId,
      mediaType: r.mediaType,
      // PlayHistory.title is NOT NULL, but _max over an empty group is typed
      // nullable; fall back to the id so a reason is never a blank string.
      title: r._max.title ?? `TMDB #${r.tmdbId}`,
      // Fetched to ORDER the groups; also used to weight each seed.
      lastAt: r._max.startedAt,
      count: r._count.tmdbId,
    });
  }
  return out;
}

// Collapse the per-arrInstance duplicates (one user may hold an HD and a 4K
// row for the same title): rows arrive newest-first, so first-wins is
// newest-wins. Pure.
function newestRequestPerTitle<R extends { tmdbId: number; mediaType: MediaType }>(rows: readonly R[]): R[] {
  const seen = new Set<string>();
  const out: R[] = [];
  for (const r of rows) {
    const key = candidateKey(r.tmdbId, r.mediaType);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
    if (out.length >= MAX_REQUEST_SEEDS) break;
  }
  return out;
}

// Series the viewer dropped (see QUIT_SHOW_*), as candidateKeys. Only series
// that could qualify on plays and age (couldBeQuitShow) are counted against the
// server, which keeps the read small. A loved series is never "quit".
async function detectQuitShows(historySeeds: HistorySeedRow[], taste: Map<string, TasteSignal>, now: number): Promise<Set<string>> {
  const candidates = historySeeds.filter(
    (r) =>
      r.mediaType === "TV" &&
      couldBeQuitShow(r.count, r.lastAt, now) &&
      (taste.get(candidateKey(r.tmdbId, r.mediaType))?.factor ?? 1) <= 1,
  );
  const episodeCounts = await episodesOnServer(candidates.map((r) => r.tmdbId));
  return new Set(
    candidates
      .filter((r) => isQuitShow(r.count, episodeCounts.get(r.tmdbId) ?? null, r.lastAt, now))
      .map((r) => candidateKey(r.tmdbId, r.mediaType)),
  );
}

// A LOVED title the recency-ordered pools did not reach (rated 9/10 years ago,
// say) still seeds, from its own pool — newest evidence first, only titles the
// viewer is known to have watched (the reason line says "Because you
// watched…"). Pure.
function lovedSeedRows(taste: Map<string, TasteSignal>, seededKeys: Set<string>) {
  return [...taste.entries()]
    .filter(([k, t]) => t.factor > 1 && t.watched && !seededKeys.has(k))
    .sort(([, a], [, b]) => (b.at?.getTime() ?? -Infinity) - (a.at?.getTime() ?? -Infinity))
    .slice(0, MAX_LOVED_SEEDS)
    .map(([, t]) => ({ tmdbId: t.tmdbId, mediaType: t.mediaType, title: t.title, lastAt: t.at, count: Math.max(1, t.plays) }));
}

async function selectSeeds(userId: string, linkedServerUserIds: string[]): Promise<Seed[]> {
  const inputs = await readSeedInputs(userId, linkedServerUserIds);

  // What the viewer said about titles: ratings and favorites (see TASTE_*).
  const taste = buildTasteSignals(inputs.ratingRows, inputs.favoriteRows);
  const vetoed = (tmdbId: number, mediaType: MediaType) => taste.get(candidateKey(tmdbId, mediaType))?.factor === 0;

  // A disliked title never seeds, and is dropped BEFORE the merge so the slot it
  // would have held goes to the next most recent watch.
  const serverHistory = historySeedRowsOf(await topUpHistory(linkedServerUserIds, inputs.windowedRows));
  const historySeeds = mergeHistorySeedRows(
    serverHistory.filter((r) => !vetoed(r.tmdbId, r.mediaType)),
    [
      ...inputs.traktRows.map((r) => ({ tmdbId: r.tmdbId, mediaType: r.mediaType, title: r.title, lastAt: r.lastWatchedAt, count: r.plays })),
      // The servers' own history (guardrail 40c) — reaches past the install.
      ...inputs.serverWatchedRows.map((r) => ({ tmdbId: r.tmdbId, mediaType: r.mediaType, title: r.title, lastAt: r.lastWatchedAt, count: r.plays })),
    ].filter((r) => !vetoed(r.tmdbId, r.mediaType)),
    MAX_WATCH_HISTORY_SEEDS,
  );

  // One `now` for the whole selection: reading the clock per seed would let a
  // slow query change the weights partway down the list.
  const now = Date.now();
  const quitKeys = await detectQuitShows(historySeeds, taste, now);

  // The app's core loop is watchlist -> request -> watch, so one title can sit
  // in all three pools at once — and it must seed exactly ONCE. Priority is
  // history > watchlist > request: once watched, everything else is fulfilled
  // bookkeeping and the history seed carries the real signal (actual recency,
  // real play count); between the two explicit signals the weights are
  // identical (1.5), so which one keeps the slot changes nothing but the
  // reason wording, and watchlist keeps it as the earlier-established pool.
  const historyKeys = new Set(historySeeds.map((r) => candidateKey(r.tmdbId, r.mediaType)));
  const unwatchedListRows = inputs.watchlistRows.filter(
    (r) => !historyKeys.has(candidateKey(r.tmdbId, r.mediaType)) && !vetoed(r.tmdbId, r.mediaType),
  );
  const listKeys = new Set(unwatchedListRows.map((r) => candidateKey(r.tmdbId, r.mediaType)));
  const novelRequestRows = newestRequestPerTitle(inputs.requestRows).filter((r) => {
    const key = candidateKey(r.tmdbId, r.mediaType);
    return !historyKeys.has(key) && !listKeys.has(key) && !vetoed(r.tmdbId, r.mediaType);
  });
  const seededKeys = new Set([...historyKeys, ...listKeys, ...novelRequestRows.map((r) => candidateKey(r.tmdbId, r.mediaType))]);

  // Taste multiplies the seed it is about, and a dropped series is dampened.
  const adjust = (seeds: Seed[]): Seed[] => {
    for (const s of seeds) {
      const k = candidateKey(s.tmdbId, s.mediaType);
      s.weight *= taste.get(k)?.factor ?? 1;
      if (quitKeys.has(k)) s.weight *= QUIT_SHOW_DAMP;
    }
    return seeds;
  };

  return [
    ...adjust(weightSeeds(historySeeds, WATCH_HISTORY_SEED_WEIGHT, "WATCH_HISTORY", now)),
    // A watchlist entry has no play count; its recency is when it was added.
    ...adjust(weightSeeds(
      unwatchedListRows.map((r) => ({ ...r, lastAt: r.createdAt })),
      WATCHLIST_SEED_WEIGHT,
      "WATCHLIST",
      now,
    )),
    // A request's recency is when it was placed.
    ...adjust(weightSeeds(
      novelRequestRows.map((r) => ({ ...r, lastAt: r.createdAt })),
      REQUEST_SEED_WEIGHT,
      "REQUEST",
      now,
    )),
    // A loved seed's type weight already carries the loved factor, so the taste
    // pass must not apply it twice.
    ...weightSeeds(lovedSeedRows(taste, seededKeys), WATCH_HISTORY_SEED_WEIGHT * TASTE_LOVED_FACTOR, "WATCH_HISTORY", now),
  ];
}

// Cap on hidden items read per user. Mirrors getUserHiddenSet's bound
// (hidden.ts): HiddenItem grows without limit, and this runs inside the cron
// AND on every /for-you render.
const MAX_EXCLUSION_HIDDEN = 10_000;

// Every title the user already KNOWS about, as candidateKeys. One reader shared
// by the compute-time exclusion AND the read-time drift filter, so the two can
// never disagree about what "already known" means — a title excluded at compute
// but not at read (or vice versa) either wastes a stored slot or resurfaces
// something the user acted on. It is wider than the chosen seeds on purpose:
// a watchlist entry or old watch that didn't make the seed list must still
// never come back as a "new" recommendation. Covers:
//   - the full watchlist and all watched history — the live PlayHistory, the
//     media servers' own history and favorites (ServerWatchedTitle, which
//     reaches back past the install), and the user's imported Trakt history
//     and ratings (while they keep it on);
//   - HiddenItem — "not interested" clicks, so a hidden title never takes up
//     a stored slot. Read DIRECTLY rather than via getUserHiddenSet: that helper lowercases
//     its keys to match attach-all's TMDB casing, while candidateKey uses the
//     Prisma enum casing — reusing it would silently never match anything;
//   - the user's own OPEN requests (PENDING/APPROVED) — recommending a title
//     whose request button 409s is a dead card. AVAILABLE stays recommendable
//     on purpose (the "On your server" filter is a feature), and a plain
//     DECLINED stays too (it is re-requestable);
//   - permanentlyDeclined requests — the request POST 403s those forever;
//   - the user's own DeletionVotes — "Because you watched X" on a title the
//     user voted to DELETE is the most jarring card the shelf can produce;
//   - the admin blacklist (global, 30s-cached in blacklist.ts) — visible but
//     unrequestable everywhere else, so a slot spent on it is wasted. Note the
//     deliberate divergence from attachAllAvailability, which KEEPS blacklisted
//     titles visible in general discovery: a browse grid states facts about the
//     catalog, a recommendation is advice to act.
//
// `onlyTmdbIds` narrows every user-scoped read to those titles. The read-time
// filter passes the stored shelf's ids: it only ever asks about ≤300 rows, and
// reading a heavy viewer's whole watch history on every home and /for-you render
// to answer that was thousands of rows a view. Same reader, same rules — a
// title outside the list simply isn't asked about. The compute-time exclusion
// passes nothing and reads everything. The blacklist is a cached global set and
// is never narrowed.
// The titles a user already knows, as candidateKeys: their own rows in a set
// built per call, and the shared blacklist read in place. The blacklist is a
// cached global set of every blacklisted title; copying it into a new set on
// every shelf read cost more than the ≤300 lookups made against it. `add`
// only ever touches the user's own set.
export interface KnownTitles {
  has(key: string): boolean;
  add(key: string): void;
}

function knownTitles(own: Set<string>, shared: ReadonlySet<string>): KnownTitles {
  return {
    has: (key) => own.has(key) || shared.has(key),
    add: (key) => {
      own.add(key);
    },
  };
}

async function collectKnownTitleKeys(
  userId: string,
  linkedServerUserIds: string[],
  onlyTmdbIds?: number[],
): Promise<KnownTitles> {
  const only = onlyTmdbIds ? { tmdbId: { in: onlyTmdbIds } } : {};
  const [watchlistRows, watchedRows, hiddenRows, requestRows, voteRows, blacklistSet, traktWatchedRows, serverWatchedRows, ratedRows] = await Promise.all([
    prisma.watchlistItem.findMany({ where: { userId, ...only }, select: { tmdbId: true, mediaType: true } }),
    linkedServerUserIds.length === 0
      ? Promise.resolve([])
      : // groupBy, not findMany + distinct: Prisma applies `distinct` in Node,
        // after fetching every row. groupBy becomes a real SQL GROUP BY, so
        // Postgres collapses a heavy viewer's thousands of rows to distinct
        // titles before sending them.
        prisma.playHistory.groupBy({
          by: ["tmdbId", "mediaType"],
          where: {
            mediaServerUserId: { in: linkedServerUserIds },
            watched: true,
            tmdbId: onlyTmdbIds ? { in: onlyTmdbIds } : { not: null },
            mediaType: { not: null },
          },
        }),
    prisma.hiddenItem.findMany({
      where: { userId, ...only },
      select: { tmdbId: true, mediaType: true },
      orderBy: { createdAt: "desc" },
      take: MAX_EXCLUSION_HIDDEN,
    }),
    prisma.mediaRequest.findMany({
      // Across every arrInstance: a request on ANY instance makes the title known.
      where: {
        requestedBy: userId,
        ...only,
        OR: [{ status: { in: ["PENDING", "APPROVED"] } }, { permanentlyDeclined: true }],
      },
      select: { tmdbId: true, mediaType: true },
    }),
    prisma.deletionVote.findMany({ where: { userId, ...only }, select: { tmdbId: true, mediaType: true } }),
    getBlacklistSet(),
    // Bounded by MAX_TRAKT_HISTORY_ITEMS at import.
    readTraktHistory(userId, undefined, onlyTmdbIds),
    // The servers' own history and favorites (guardrail 40c): a film watched
    // years before Summonarr was installed is just as watched. Bounded per
    // identity at import (MAX_SERVER_WATCHED_TITLES).
    linkedServerUserIds.length === 0
      ? Promise.resolve([])
      : prisma.serverWatchedTitle.findMany({
          where: { mediaServerUserId: { in: linkedServerUserIds }, ...only },
          select: { tmdbId: true, mediaType: true },
        }),
    // A title the viewer rated is one they already formed a view of. Bounded by
    // MAX_TRAKT_RATINGS at import.
    readTraktRatings(userId, onlyTmdbIds),
  ]);

  const own = new Set<string>();
  for (const rows of [watchlistRows, watchedRows, hiddenRows, requestRows, voteRows, traktWatchedRows, serverWatchedRows, ratedRows]) {
    for (const r of rows as readonly { tmdbId: number | null; mediaType: MediaType | null }[]) {
      if (r.tmdbId != null && r.mediaType != null) own.add(candidateKey(r.tmdbId, r.mediaType));
    }
  }
  // blacklistKey (blacklist.ts) emits the same "{tmdbId}:{MOVIE|TV}" shape as
  // candidateKey, so the cached set is consulted as is.
  return knownTitles(own, blacklistSet);
}

// Titles the user sampled and demonstrably bailed on — see the ABANDON_*
// constants for the two guards (cumulative ratio, settle window). Only
// watched:false rows can matter here: any title with a watched:true row is
// already in the exclusion set and never becomes a candidate at all.
async function collectAbandonedTitleKeys(linkedServerUserIds: string[], now: number): Promise<Set<string>> {
  if (linkedServerUserIds.length === 0) return new Set();
  const groups = await prisma.playHistory.groupBy({
    by: ["tmdbId", "mediaType"],
    where: {
      mediaServerUserId: { in: linkedServerUserIds },
      watched: false,
      tmdbId: { not: null },
      mediaType: { not: null },
    },
    _sum: { playDuration: true },
    _max: { startedAt: true, duration: true },
    // Newest abandons first: under the scan cap it is the recent bails that
    // should win the slots — a title sampled years ago has aged out of mattering.
    orderBy: [{ _max: { startedAt: "desc" } }],
    take: ABANDON_SCAN_LIMIT,
  });

  const out = new Set<string>();
  for (const g of groups) {
    if (g.tmdbId == null || g.mediaType == null) continue;
    const runtime = g._max.duration;
    if (!runtime || runtime <= 0) continue; // no usable runtime — cannot judge a ratio
    if ((g._sum.playDuration ?? 0) / runtime >= ABANDON_MAX_CUMULATIVE_RATIO) continue; // split-watch in progress
    const lastTouch = g._max.startedAt?.getTime() ?? 0;
    if (now - lastTouch < ABANDON_SETTLE_MS) continue; // still settling
    out.add(candidateKey(g.tmdbId, g.mediaType));
  }
  return out;
}

async function buildExclusionSet(userId: string, linkedServerUserIds: string[], seeds: Seed[]): Promise<KnownTitles> {
  const excluded = await collectKnownTitleKeys(userId, linkedServerUserIds);
  for (const s of seeds) {
    // REQUEST seeds do NOT fold themselves into the exclusion set. Request
    // exclusion is STATUS-BASED and lives in collectKnownTitleKeys alone
    // (PENDING/APPROVED/permanentlyDeclined out; AVAILABLE and re-requestable
    // DECLINED deliberately kept) — a blanket fold here would re-exclude the
    // kept classes the moment they became seeds, silently reversing that
    // decision. History/watchlist seeds still fold, though it is belt-and-
    // suspenders: both pools are wholly covered by collectKnownTitleKeys.
    if (s.source === "REQUEST") continue;
    excluded.add(candidateKey(s.tmdbId, s.mediaType));
  }
  return excluded;
}

// How complete a seed set has to be before its answer is allowed to REPLACE the
// user's stored shelf. Full coverage is authoritative and needs no threshold;
// this is the tolerance below it.
//
// Why a threshold at all: a partial graph build is how a shelf could silently
// get worse. Requiring "at least one suggestion arrived" is not enough, since a
// single answering seed would satisfy it during an outage.
//
// Not 1.0, deliberately: one permanently-failing source (a TMDB id that 500s
// forever) would otherwise freeze that user's shelf for good. At 0.8 a single
// dead seed among a hundred is absorbed, while a real outage — which takes
// coverage down by far more than a fifth — holds the line.
const SEED_COVERAGE_FLOOR = 0.8;

function isConclusive(seedCount: number, coveredSeeds: number, rawSuggestions: number): boolean {
  if (coveredSeeds === seedCount) return true;
  return rawSuggestions > 0 && coveredSeeds >= seedCount * SEED_COVERAGE_FLOOR;
}

export interface RecommendationComputation {
  candidates: RecommendationCandidate[];
  // Whether the answer above can be trusted as "this is what the user should see".
  // A caller that REPLACES stored state must not treat an inconclusive empty as
  // authoritative, or one bad cron run wipes every user's recommendations and
  // reports success.
  //
  // Derived from SEED COVERAGE (see isConclusive), not from whether anything came
  // back. Every seed answered ⇒ authoritative, even if the answer is empty: the
  // graph distinguishes "TMDB has nothing similar" (a covered source with no
  // edges) from "not built" (no node stamp), so an empty result is a real result.
  // Below full coverage the answer is only trusted if the overwhelming majority
  // of seeds answered AND something came of them.
  //
  // Cheap to be wrong about in the safe direction: the caller just keeps
  // yesterday's recommendations for one more cycle.
  conclusive: boolean;
}

// A candidate while it is being scored. The extra fields are bookkeeping, all
// dropped before the candidates are returned (none has a column):
//   - reasonWeight picks the strongest seed (the reason);
//   - language feeds the language profile;
//   - voteCount lets the quality prior's TMDB term see the vote count it gates
//     on — the graph's stored verdict leaves TMDB out, so this is the ONLY
//     place it can come from (withTmdbTerm);
//   - contributions hold each seed's contribution until the corroboration
//     decay-sum collapses them into the score;
//   - seedRefs become reasonSeeds; seedKeys are the distinct seeds behind the
//     candidate, so a seed that reaches it through BOTH TMDB and the server's
//     co-watching counts once in seedCount.
export interface ScoredCandidate extends RecommendationCandidate {
  reasonWeight: number;
  language?: string;
  voteCount: number;
  contributions: number[];
  seedRefs: { seed: RecommendationReasonSeed; contribution: number }[];
  seedKeys: Set<string>;
}

// ── Corroboration decay-sum ────────────────────────────────────────────────
// Collapses each candidate's contribution list into its score: strongest
// first, the i-th scaled by DECAY^i, bounding total amplification at 4x the
// best single contribution (see CORROBORATION_DECAY). Mutates in place; no I/O.
export function applyCorroboration(candidates: Iterable<{ score: number; contributions: number[] }>): void {
  for (const candidate of candidates) {
    candidate.contributions.sort((a, b) => b - a);
    let sum = 0;
    let factor = 1;
    for (const c of candidate.contributions) {
      sum += c * factor;
      factor *= CORROBORATION_DECAY;
    }
    candidate.score = sum;
  }
}

// ── Language de-emphasis ───────────────────────────────────────────────────
// Applied after the accumulation pass because the profile is only known once
// every contribution has been counted. A candidate with no language recorded
// is left alone (factor 1.0) — missing metadata is not evidence. No I/O.
export function applyLanguageProfile(
  candidates: Iterable<{ score: number; language?: string }>,
  languageWeight: ReadonlyMap<string, number>,
  totalLanguageWeight: number,
): void {
  if (totalLanguageWeight <= 0) return;
  for (const candidate of candidates) {
    if (!candidate.language) continue;
    const share = (languageWeight.get(candidate.language) ?? 0) / totalLanguageWeight;
    candidate.score *= languageFactor(share);
  }
}

// ── Abandoned-play dampening ───────────────────────────────────────────────
// A per-title multiplier, never a neighborhood effect (see ABANDON_DAMP). No I/O.
export function applyAbandonDamp(
  candidates: Iterable<{ score: number; tmdbId: number; mediaType: MediaType }>,
  abandoned: ReadonlySet<string>,
): void {
  if (abandoned.size === 0) return;
  for (const candidate of candidates) {
    if (abandoned.has(candidateKey(candidate.tmdbId, candidate.mediaType))) candidate.score *= ABANDON_DAMP;
  }
}

// One user's seed selection, resolved once and reused.
//
// warmRecommendationsCache resolves these for every user BEFORE the graph
// refresh, hands their union to the refresh as the required source set, and then
// passes each one back in here. That is the whole no-fallback guarantee in one
// sentence: the set of titles the graph must cover is not predicted, it is the
// literal set this pass will read, decided before the build ran.
//
// Re-selecting here instead would reopen a small hole — a watchlist add landing
// between the build and the compute would introduce a seed nothing had built.
export interface UserSeedPlan {
  linkedServerUserIds: string[];
  seeds: Seed[];
}

export async function selectSeedPlan(userId: string): Promise<UserSeedPlan> {
  const linkedServerUserIds = await resolveLinkedMediaServerUserIds(userId);
  return { linkedServerUserIds, seeds: await selectSeeds(userId, linkedServerUserIds) };
}

// Every candidate the seeds' suggestions vote for, with the weighted language
// tally the profile needs and the coverage `conclusive` is judged on.
interface CandidateTally {
  scored: Map<string, ScoredCandidate>;
  languageWeight: Map<string, number>;
  totalLanguageWeight: number;
  // How many seeds the graph could answer for (see `conclusive`) — knowable
  // only because coverage is a stored fact rather than the outcome of a fetch
  // just attempted.
  coveredSeeds: number;
  // Suggestions counted BEFORE exclusion: a user who has already watched every
  // suggestion is a conclusive empty (clear their stale rows), whereas zero
  // items arriving at all is the outage case. Filtering first would collapse
  // the two back together.
  rawSuggestions: number;
}

// One suggestion's vote for one candidate. Mutates the tally; no I/O.
function creditCandidate(tally: CandidateTally, excluded: KnownTitles, seed: Seed, item: TmdbMedia, contribution: number): void {
  const mediaType = toDbMediaType(item.mediaType);
  const key = candidateKey(item.id, mediaType);
  if (excluded.has(key)) return;
  const seedKey = candidateKey(seed.tmdbId, seed.mediaType);

  // Tallied AFTER the exclusion check above, deliberately: excluded titles are
  // ones the viewer has already watched or listed, so counting them would shape
  // the profile around a back catalogue that can never appear in the output
  // anyway. The profile describes the CANDIDATE pool.
  if (item.originalLanguage) {
    tally.languageWeight.set(item.originalLanguage, (tally.languageWeight.get(item.originalLanguage) ?? 0) + contribution);
    tally.totalLanguageWeight += contribution;
  }

  const existing = tally.scored.get(key);
  if (existing) {
    existing.contributions.push(contribution);
    existing.seedRefs.push({ seed: reasonSeedOf(seed), contribution });
    if (!existing.seedKeys.has(seedKey)) {
      existing.seedKeys.add(seedKey);
      existing.seedCount++;
    }
    // Keep the STRONGEST contribution as the reason, not the first one
    // encountered — seeds are not visited in weight order, so first-wins would
    // name an essentially arbitrary title. Comparing CONTRIBUTION rather than
    // raw seed weight is deliberate: a slightly weaker seed that ranks this
    // title first is a better explanation than a strong seed that had it 40th.
    // Ties keep the incumbent.
    if (contribution > existing.reasonWeight) {
      existing.reasonWeight = contribution;
      existing.reasonTmdbId = seed.tmdbId;
      existing.reasonTitle = seed.title;
      existing.reasonMediaType = seed.mediaType;
      existing.reasonSource = seed.source;
    }
    return;
  }
  tally.scored.set(key, {
    tmdbId: item.id,
    mediaType,
    title: item.title,
    overview: item.overview || null,
    posterPath: item.posterPath,
    backdropPath: item.backdropPath,
    releaseDate: item.releaseDate,
    voteAverage: item.voteAverage,
    score: contribution,
    rank: 0,
    reasonTmdbId: seed.tmdbId,
    reasonTitle: seed.title,
    reasonMediaType: seed.mediaType,
    reasonSource: seed.source,
    reasonWeight: contribution,
    seedCount: 1,
    reasonSeeds: null,
    language: item.originalLanguage ?? undefined,
    voteCount: item.voteCount ?? 0,
    contributions: [contribution],
    seedRefs: [{ seed: reasonSeedOf(seed), contribution }],
    seedKeys: new Set([seedKey]),
  });
}

// Every seed's TMDB suggestions and co-watch edges, credited to their
// candidates. No I/O.
function tallyCandidates(
  seeds: Seed[],
  graphed: ReadonlyMap<string, TmdbMedia[]>,
  coWatched: ReadonlyMap<string, TmdbMedia[]>,
  excluded: KnownTitles,
  coWatchHidden: ReadonlySet<string>,
): CandidateTally {
  const tally: CandidateTally = { scored: new Map(), languageWeight: new Map(), totalLanguageWeight: 0, coveredSeeds: 0, rawSuggestions: 0 };
  for (const seed of seeds) {
    const seedKey = candidateKey(seed.tmdbId, seed.mediaType);
    const suggestions = graphed.get(seedKey);
    // undefined, not empty: the graph has no answer for this seed. An empty list
    // IS an answer ("TMDB knows of nothing similar") and counts as covered — the
    // distinction is the node stamp, and collapsing the two would make a title
    // with genuinely no suggestions look like an outage forever.
    if (suggestions !== undefined) {
      tally.coveredSeeds++;
      // position is the index within THIS seed's suggestion list, so it has to
      // be counted over the raw list — not over the survivors of the exclusion
      // filter, which would silently promote every item sitting behind a title
      // the user had already watched.
      suggestions.forEach((item, position) => {
        tally.rawSuggestions++;
        creditCandidate(tally, excluded, seed, item, seed.weight * positionFactor(position));
      });
    }
    // The server's own co-watching (COWATCH_WEIGHT). Deliberately OUTSIDE the
    // coverage count and rawSuggestions: `conclusive` asks whether TMDB's half
    // of the graph answered, and co-watch edges must never let a shelf built
    // during a TMDB outage pass for a complete one.
    // A target held only on servers this viewer has no grant for gets no
    // co-watch credit (guardrail 35a): the edges are built from every server's
    // plays, so the credit alone would tell the viewer what a restricted server
    // holds. Skipped in place, so the positions behind it keep their factor.
    coWatched.get(seedKey)?.forEach((item, position) => {
      if (coWatchHidden.has(candidateKey(item.id, toDbMediaType(item.mediaType)))) return;
      creditCandidate(tally, excluded, seed, item, seed.weight * COWATCH_WEIGHT * positionFactor(position));
    });
  }
  return tally;
}

// Exact score ties are rare (a continuous product of factors), but when they
// happen they break by community rating rather than by Map insertion order,
// which is an artefact of seed iteration.
function byScoreThenRating(a: { score: number; voteAverage: number }, b: { score: number; voteAverage: number }): number {
  return b.score - a.score || b.voteAverage - a.voteAverage;
}

// The graph's two reads for a user's seeds. The graph is the ONLY source of
// suggestions: one pair of indexed reads returns every edge out of every seed
// this user holds, precomputed by refreshRecommendationGraph for the whole
// instance.
//
// A read failure here is not recoverable by trying somewhere else — there is
// nowhere else. It surfaces as zero coverage, which `conclusive` turns into
// "keep yesterday's shelf".
async function readSeedSuggestions(seeds: Seed[]): Promise<{ graphed: Map<string, TmdbMedia[]>; coWatched: Map<string, TmdbMedia[]> }> {
  const seedTitles = seeds.map((s) => ({ tmdbId: s.tmdbId, mediaType: s.mediaType }));
  const [graphed, coWatched] = await Promise.all([
    readGraphSuggestions(seedTitles).catch((err) => {
      console.error("[recommendations] graph read failed; this user keeps their existing shelf:", err);
      return new Map<string, TmdbMedia[]>();
    }),
    // Supplementary, and OFF by default (FOR_YOU_COWATCH_FEATURE_KEY): with the
    // switch off nothing about any other viewer is read and the shelf is the
    // viewer's own. A failed read just means no co-watch votes this cycle; it
    // never touches coverage, so it can never make a shelf look complete.
    isFeatureEnabled(FOR_YOU_COWATCH_FEATURE_KEY)
      .then((on) => (on ? readCoWatchSuggestions(seedTitles) : new Map<string, TmdbMedia[]>()))
      .catch((err) => {
        console.warn("[recommendations] co-watch read failed; ranking on TMDB suggestions alone:", err);
        return new Map<string, TmdbMedia[]>();
      }),
  ]);
  return { graphed, coWatched };
}

// The co-watch targets hidden from this viewer (guardrail 35a), as
// candidateKeys. The aggregate counts plays on every server, a restricted one
// included, so its edges can name a title the viewer can't see anywhere. The
// library is asked only when something IS hidden from this viewer (an
// unrestricted deployment, an ADMIN or a fully granted user reads no library
// row), and with no co-watch edges (the switch off) nothing is read at all.
// A failed read fails CLOSED: every target is treated as hidden, so the shelf
// ranks on TMDB suggestions alone.
async function coWatchHiddenKeys(userId: string, coWatched: ReadonlyMap<string, TmdbMedia[]>): Promise<Set<string>> {
  if (coWatched.size === 0) return new Set();
  const targets = new Map<string, MediaTitleKey>();
  for (const items of coWatched.values()) {
    for (const item of items) {
      const mediaType = toDbMediaType(item.mediaType);
      targets.set(candidateKey(item.id, mediaType), { tmdbId: item.id, mediaType });
    }
  }
  try {
    const hidden = await titlesHiddenFromUserId(userId, [...targets.values()]);
    return new Set(hidden.map((h) => candidateKey(h.tmdbId, h.mediaType)));
  } catch (err) {
    console.warn("[recommendations] co-watch visibility read failed; ranking on TMDB suggestions alone:", err instanceof Error ? err.message : err);
    return new Set(targets.keys());
  }
}

// Pure(ish) compute — no writes, and no upstream call of any kind. Returns no
// candidates for a cold-start user (zero eligible seeds). Read `conclusive`
// before acting on an empty `candidates`: the two empties mean different things.
//
// Pass `plan` whenever the caller has already selected the seeds AND built the
// graph for them (warmRecommendationsCache does both). Called without one, this
// selects its own seeds and can only report on whatever the graph happens to
// already hold — correct, but not guaranteed complete.
export async function computeRecommendationsForUser(
  userId: string,
  plan?: UserSeedPlan,
): Promise<RecommendationComputation> {
  const { linkedServerUserIds, seeds } = plan ?? (await selectSeedPlan(userId));
  if (seeds.length === 0) {
    // Cold start: no history, no watchlist, no requests. Serve the fallback
    // shelf instead of the old conclusive empty. Exclusions still apply — a
    // seedless user can still have hidden titles, deletion votes, or an admin
    // blacklist to honour.
    const known = await collectKnownTitleKeys(userId, linkedServerUserIds);
    const fallback = await buildFallbackCandidates(known, new Set(), FALLBACK_SHELF_TARGET);
    return {
      candidates: fallback.candidates.map((c, i) => ({ ...c, rank: i })),
      // Pool fetch failed ⇒ inconclusive: keep yesterday's shelf (probably last
      // cycle's fallback rows) rather than wiping it over a transient outage.
      // Pool served but everything was excluded ⇒ a real, conclusive answer.
      conclusive: fallback.poolAvailable,
    };
  }

  const [excluded, abandoned] = await Promise.all([
    buildExclusionSet(userId, linkedServerUserIds, seeds),
    collectAbandonedTitleKeys(linkedServerUserIds, Date.now()),
  ]);
  const suggestions = await readSeedSuggestions(seeds);
  const coWatchHidden = await coWatchHiddenKeys(userId, suggestions.coWatched);
  const tally = tallyCandidates(seeds, suggestions.graphed, suggestions.coWatched, excluded, coWatchHidden);

  // The post-accumulation passes, in this order: the decay-sum sets each score,
  // and the two multipliers then scale the bounded score, not the raw sum.
  applyCorroboration(tally.scored.values());
  applyLanguageProfile(tally.scored.values(), tally.languageWeight, tally.totalLanguageWeight);
  applyAbandonDamp(tally.scored.values(), abandoned);

  // ── Quality prior ───────────────────────────────────────────────────────
  // Only the shortlist is rated: rating every candidate would mean thousands of
  // lookups per user, and anything below the shortlist was never going to be
  // stored anyway. Relevance gates, quality refines.
  const shortlist = [...tally.scored.values()].sort(byScoreThenRating).slice(0, RATING_SHORTLIST);
  await applyQualityPrior(shortlist);

  const ranked = shortlist
    .sort(byScoreThenRating)
    .slice(0, MAX_STORED_RECOMMENDATIONS_PER_USER)
    .map(
      ({ reasonWeight: _reasonWeight, language: _language, voteCount: _voteCount, contributions: _contributions, seedKeys: _seedKeys, seedRefs, ...c }, i): RecommendationCandidate => ({
        ...c,
        rank: i,
        reasonSeeds: orderReasonSeeds(seedRefs),
      }),
    );

  // Thin shelf (few seeds, or a viewer who has watched most of their
  // neighborhood): top up toward the fallback target, fallback rows ranked
  // strictly AFTER every real pick. A pool failure here just skips the top-up
  // — the real candidates stand, and conclusive keeps its meaning from the
  // suggestion fan-out above, never from the fallback.
  if (ranked.length < FALLBACK_SHELF_TARGET) {
    const taken = new Set(ranked.map((c) => candidateKey(c.tmdbId, c.mediaType)));
    const fallback = await buildFallbackCandidates(excluded, taken, FALLBACK_SHELF_TARGET - ranked.length);
    for (const c of fallback.candidates) ranked.push({ ...c, rank: ranked.length });
  }

  return { candidates: ranked, conclusive: isConclusive(seeds.length, tally.coveredSeeds, tally.rawSuggestions) };
}

interface FallbackPoolResult {
  candidates: RecommendationCandidate[];
  // False when the trending/popular reads themselves failed — the caller keeps
  // yesterday's shelf rather than wiping it over a transient outage. True with
  // zero candidates is a REAL answer (everything trending is excluded/taken).
  poolAvailable: boolean;
}

// Builds up to `slots` fallback rows from the trending/popular caches, skipping
// anything the user already knows (excludedKeys) or the shelf already holds
// (takenKeys). Rows come back quality-ordered but with score 0 — the engine
// has NO relevance opinion on them, and a zero score keeps that fact in the
// data rather than inventing a comparable number.
async function buildFallbackCandidates(
  excludedKeys: { has(key: string): boolean },
  takenKeys: ReadonlySet<string>,
  slots: number,
): Promise<FallbackPoolResult> {
  if (slots <= 0) return { candidates: [], poolAvailable: true };

  let pool: TmdbMedia[];
  try {
    // Trending first (fetchFallbackPool): the dedupe below keeps the first copy,
    // so a title on both lists reads as trending.
    const read = await fetchFallbackPool();
    // A list that did not fully answer makes the whole pool an outage: a shelf
    // built from the lists that did would replace a good one as if conclusive.
    if (!read.complete) return { candidates: [], poolAvailable: false };
    pool = read.items;
  } catch (err) {
    console.warn("[recommendations] fallback pool unavailable; leaving the shelf as-is:", err);
    return { candidates: [], poolAvailable: false };
  }
  if (pool.length === 0) return { candidates: [], poolAvailable: false };

  const seen = new Set<string>();
  const picked: (RecommendationCandidate & { language?: string; voteCount: number })[] = [];
  for (const item of pool) {
    const mediaType = toDbMediaType(item.mediaType);
    const key = candidateKey(item.id, mediaType);
    if (seen.has(key) || excludedKeys.has(key) || takenKeys.has(key)) continue;
    seen.add(key);
    picked.push({
      tmdbId: item.id,
      mediaType,
      title: item.title,
      overview: item.overview || null,
      posterPath: item.posterPath,
      backdropPath: item.backdropPath,
      releaseDate: item.releaseDate,
      voteAverage: item.voteAverage,
      // Transient ordering seed: pool position, gently decayed, so the quality
      // prior refines the trending order instead of replacing it. Zeroed below
      // before the rows leave this function.
      score: 1 / (1 + picked.length / 20),
      rank: 0,
      reasonTmdbId: null,
      reasonTitle: null,
      reasonMediaType: null,
      reasonSource: "TRENDING",
      seedCount: 0,
      reasonSeeds: null,
      voteCount: item.voteCount ?? 0,
    });
    // Overfetch 2x before the quality sort so a badly-rated title near the top
    // of trending can actually be out-ranked instead of being locked in.
    if (picked.length >= slots * 2) break;
  }

  await applyQualityPrior(picked);
  picked.sort((a, b) => b.score - a.score || b.voteAverage - a.voteAverage);

  return {
    candidates: picked.slice(0, slots).map(({ voteCount: _vc, language: _l, ...c }) => ({ ...c, score: 0 })),
    poolAvailable: true,
  };
}

// Multiplies each shortlisted candidate's score by how well the rating sources
// think of it. Mutates in place; never throws — a ratings outage must degrade
// to "no quality opinion", not fail the whole recommendation run.
//
// One indexed read, no upstream call. A verdict is a property of the title, so
// refreshRecommendationGraph has already resolved one for every candidate it has
// reached; a candidate it has NOT reached simply carries no opinion and keeps its
// relevance rank. It self-corrects: the title gains its verdict on a later run.
//
// The TMDB term of the prior is deliberately NOT part of the stored verdict:
// qualityScoreOf gates it on the candidate's own vote count, which rides on the
// candidate row here, so it is re-applied per candidate rather than baked in
// (see the voteAverage: 0 note in recommendation-graph.ts).
async function applyQualityPrior(shortlist: (RecommendationCandidate & { language?: string; voteCount: number })[]): Promise<void> {
  if (shortlist.length === 0) return;

  let precomputed: Awaited<ReturnType<typeof readTitleQuality>>;
  try {
    precomputed = await readTitleQuality(
      shortlist.map((c) => ({ tmdbId: c.tmdbId, mediaType: c.mediaType })),
    );
  } catch (err) {
    console.warn("[recommendations] quality read failed; ranking on relevance alone:", err);
    return;
  }

  for (const candidate of shortlist) {
    const row = precomputed.get(candidateKey(candidate.tmdbId, candidate.mediaType));
    // No verdict — the graph has not rated this title yet. That is an ABSENCE OF
    // INFORMATION, not a bad review: leave the relevance rank alone. The
    // obscurity damp fires only on a title that WAS asked about and got nothing,
    // which is why the graph stores those two states separately.
    if (!row) continue;
    const verdict = row.quality === null ? null : { quality: row.quality, evidence: row.evidence };
    // TMDB's own score is re-blended per candidate: the stored verdict is
    // TMDB-free, and this candidate's voteAverage/voteCount are right here.
    candidate.score *= qualityMultiplier(
      withTmdbTerm(verdict, candidate.voteAverage, candidate.voteCount),
      candidate.voteCount,
    );
  }
}

// Who the cron computes for: enabled accounts that used the app recently,
// judged by authSessions.lastSeenAt. PlayHistory recency is deliberately not
// used — an account that only watches but never opens the app shouldn't cost
// work every cycle.
async function getActiveUserIds(): Promise<string[]> {
  const cutoff = new Date(Date.now() - ACTIVE_USER_WINDOW_MS);
  const rows = await prisma.user.findMany({
    where: {
      deactivatedAt: null,
      purgedAt: null,
      authSessions: { some: { lastSeenAt: { gte: cutoff } } },
    },
    // A stable cohort order, so every run walks the users the same way.
    orderBy: { id: "asc" },
    select: { id: true },
  });
  return rows.map((r) => r.id);
}

// The union of every user's seeds — the graph's REQUIRED set (guardrail 40) —
// ranked by the total weight the cohort puts on each title, heaviest first. The
// graph cuts the set at MAX_REQUIRED_SOURCES in this order, so past that
// ceiling it is the cohort's least-weighted titles that go uncovered, the same
// ones every run, rather than whichever users the query happened to list last.
// Ties by key, for a stable order. Pure.
export function requiredSeedSources(plans: readonly { seeds: readonly Seed[] }[]): { tmdbId: number; mediaType: MediaType }[] {
  const byKey = new Map<string, { tmdbId: number; mediaType: MediaType; weight: number }>();
  for (const plan of plans) {
    for (const seed of plan.seeds) {
      const key = candidateKey(seed.tmdbId, seed.mediaType);
      const prior = byKey.get(key);
      if (prior) prior.weight += seed.weight;
      else byKey.set(key, { tmdbId: seed.tmdbId, mediaType: seed.mediaType, weight: seed.weight });
    }
  }
  return [...byKey.entries()]
    .sort(([ka, a], [kb, b]) => b.weight - a.weight || (ka < kb ? -1 : ka > kb ? 1 : 0))
    .map(([, { tmdbId, mediaType }]) => ({ tmdbId, mediaType }));
}

export interface WarmRecommendationsResult {
  usersEligible: number;
  usersUpdated: number;
  usersSkipped: number;
  usersFailed: number;
  candidatesWritten: number;
  // True when the graph refresh threw outright. The fan-out is skipped in that
  // case — see below.
  graphFailed: boolean;
  graph: GraphRefreshResult;
  // Phase 0: the media servers' own history and favorites (guardrail 40c).
  // Best-effort — its failures are reported here and logged, but never fail the
  // run: seeds simply read what was stored before.
  serverHistory: ServerHistoryImportResult;
  // The history import threw outright: serverHistory is then all zeros (nothing
  // was counted), not an invented tally.
  serverHistoryFailed?: true;
}

// How the warm-recommendations cron reports a run: the problem count (above 0
// the run is degraded, X-Cron-Degraded) and the `error` it answers with.
//   - A failed graph refresh counts: no user is recomputed at all (there is no
//     live fallback, guardrail 40), so the run must not look like a clean run
//     where nobody happened to change.
//   - A history import cut short by its budget counts: server users were left
//     unread, and a first import that never fits would otherwise stay silent.
//   - So does a history import that threw, and each server or identity it
//     could not read: their seeds go stale, so the run is not a clean one.
export function warmRunProblems(result: WarmRecommendationsResult): { problems: number; error: string } {
  const historyCut = result.serverHistory.aborted;
  const historyThrew = result.serverHistoryFailed === true;
  const unreadServers = result.serverHistory.failedServers;
  const unreadIdentities = result.serverHistory.failedIdentities;
  const historyProblems = (historyCut ? 1 : 0) + (historyThrew ? 1 : 0) + unreadServers + unreadIdentities;
  const messages: string[] = [];
  if (result.graphFailed) messages.push("the recommendation graph refresh failed — no user was recomputed and every shelf was left as-is");
  else if (result.usersFailed > 0 || historyProblems === 0) messages.push(`${result.usersFailed} user(s) failed to warm`);
  if (historyThrew) messages.push("the media servers' history import failed; seeds read what was stored before");
  if (unreadServers > 0) messages.push(`${unreadServers} media server(s) could not be read for their history`);
  if (unreadIdentities > 0) messages.push(`${unreadIdentities} server user(s) could not be read for their history`);
  if (historyCut) messages.push("the media servers' history import ran out of time before every server user was read; the rest is read next run");
  return {
    problems: result.usersFailed + (result.graphFailed ? 1 : 0) + historyProblems,
    error: messages.join("; "),
  };
}

// One user's shelf, recomputed from their plan and stored: the number of rows
// written, or null when the answer was inconclusive and the stored shelf kept.
//
// NEVER let an inconclusive run replace good rows with nothing. The write is
// delete-then-insert, so an empty `candidates` produced by an incomplete graph
// would clear the user's shelf — and because the compute RESOLVES rather than
// throws, it would be counted as a successful update. Keep the stale set and
// recompute next cycle. One transaction PER USER, never one spanning all users.
async function recomputeShelf(userId: string, plan: UserSeedPlan): Promise<number | null> {
  const { candidates, conclusive } = await computeRecommendationsForUser(userId, plan);
  if (!conclusive) return null;
  await prisma.$transaction(
    async (tx) => {
      await tx.userRecommendation.deleteMany({ where: { userId } });
      if (candidates.length > 0) {
        await batchCreateMany(
          tx.userRecommendation,
          // A Json? column takes undefined (omit) for "no value" — a bare null
          // is refused by Prisma (it wants Prisma.DbNull).
          candidates.map(({ reasonSeeds, ...c }) => ({
            ...c,
            userId,
            // Wrapped in an object, never a bare array — see storedReasonSeeds.
            ...(reasonSeeds && reasonSeeds.length > 0 ? { reasonSeeds: storedReasonSeeds(reasonSeeds) } : {}),
          })),
        );
      }
    },
    { timeout: BATCH_TX_TIMEOUT },
  );
  return candidates.length;
}

export async function warmRecommendationsCache(opts: { signal?: AbortSignal } = {}): Promise<WarmRecommendationsResult> {
  // ── Phase 0: bring the servers' own watch records up to date ─────────────
  // BEFORE seeds are selected, so this run's seeds and exclusions see them. It
  // has its own time budget inside the lock's, reads incrementally (one small
  // request per Jellyfin user and one short Plex walk per server once the first
  // import is done), and never throws: an unreachable server leaves its stored
  // rows in place and the run carries on.
  let serverHistoryFailed = false;
  const serverHistory = await importServerWatchHistory({ signal: opts.signal }).catch((err): ServerHistoryImportResult => {
    console.error("[recommendations] server history import failed; seeding from what is stored:", err);
    serverHistoryFailed = true;
    return { servers: 0, identities: 0, failedServers: 0, failedIdentities: 0, unresolved: 0, aborted: false };
  });
  const historyOutcome = { serverHistory, ...(serverHistoryFailed ? { serverHistoryFailed: true as const } : {}) };

  const userIds = await getActiveUserIds();

  // ── Phase 1: decide what every user will read ────────────────────────────
  // Seeds are selected for the whole cohort BEFORE anything is built. Their
  // union is the exact set of titles the compute phase will ask the graph
  // about, which is what lets the build be a guarantee rather than a bet.
  const planResults = await settleLimit(userIds, USER_CONCURRENCY, async (userId) => ({
    userId,
    plan: await selectSeedPlan(userId),
  }));

  const plans: { userId: string; plan: UserSeedPlan }[] = [];
  let usersFailed = 0;
  for (const r of planResults) {
    if (r.status === "fulfilled") plans.push(r.value);
    else {
      usersFailed++;
      console.error("[recommendations] seed selection failed:", r.reason);
    }
  }

  const required = requiredSeedSources(plans.map((p) => p.plan));

  // ── Phase 2: build ───────────────────────────────────────────────────────
  // A throw here ABORTS the run instead of computing anyway. Without a live
  // fallback an unbuilt graph produces zero coverage for everyone, which
  // `conclusive` correctly reads as "keep yesterday's shelf" — so the fan-out
  // would be several thousand queries whose only possible outcome is to change
  // nothing. Every stored shelf survives untouched either way.
  let graph: GraphRefreshResult;
  try {
    graph = await refreshRecommendationGraph({ required, signal: opts.signal });
  } catch (err) {
    console.error("[recommendations] graph refresh failed; no user was recomputed and every shelf was left as-is:", err);
    return {
      usersEligible: userIds.length,
      usersUpdated: 0,
      usersSkipped: plans.length,
      usersFailed,
      candidatesWritten: 0,
      graphFailed: true,
      graph: emptyGraphResult(),
      ...historyOutcome,
    };
  }

  // ── Phase 3: compute and store, per user ─────────────────────────────────
  // One transaction PER USER, not one spanning all users — bounds the blast
  // radius of a single user's failure and keeps any one lock/timeout small.
  //
  // Guardrail 41: once the advisory lock has timed out, the build above has
  // already stopped (it observes the same signal), and the fan-out must too —
  // withAdvisoryLock has released the lock, so every remaining per-user pass
  // would run lock-free beside the next cron's copy. Each task checks the
  // signal before it starts; a skipped user keeps their stored shelf, exactly
  // as an inconclusive compute does.
  const results = await settleLimit(plans, USER_CONCURRENCY, async ({ userId, plan }) => {
    if (opts.signal?.aborted) return null;
    return recomputeShelf(userId, plan);
  });

  let usersUpdated = 0;
  let usersSkipped = 0;
  let candidatesWritten = 0;
  for (const r of results) {
    if (r.status === "fulfilled") {
      if (r.value === null) {
        usersSkipped++;
        continue;
      }
      usersUpdated++;
      candidatesWritten += r.value;
    } else {
      usersFailed++;
      console.error("[recommendations] per-user compute/write failed:", r.reason);
    }
  }
  if (opts.signal?.aborted) {
    console.warn(`[recommendations] aborted — the advisory lock timed out; ${usersSkipped} user(s) kept their existing recommendations`);
  } else if (usersSkipped > 0) {
    console.warn(
      `[recommendations] kept the existing recommendations for ${usersSkipped}/${userIds.length} user(s) — ` +
        "the graph could not cover enough of their seeds for the result to be trusted. Nothing was cleared.",
    );
  }
  return {
    usersEligible: userIds.length,
    usersUpdated,
    usersSkipped,
    usersFailed,
    candidatesWritten,
    graphFailed: false,
    graph,
    ...historyOutcome,
  };
}

function seedsForWire(value: unknown): { seeds?: NonNullable<TmdbMedia["recommendedBecause"]>["seeds"] } {
  const seeds = parseReasonSeeds(value);
  if (seeds.length === 0) return {};
  // parseReasonSeeds keeps only seed pools (SeedSource), never TRENDING.
  return {
    seeds: seeds.map((seed) => ({
      tmdbId: seed.tmdbId,
      title: seed.title,
      mediaType: toTmdbMediaType(seed.mediaType),
      source: seed.source,
    })),
  };
}

function rowToTmdbMedia(
  row: {
    tmdbId: number;
    mediaType: MediaType;
    title: string;
    overview: string | null;
    posterPath: string | null;
    backdropPath: string | null;
    releaseDate: string | null;
    voteAverage: number;
    reasonTmdbId: number | null;
    reasonTitle: string | null;
    reasonMediaType: MediaType | null;
    reasonSource: RecommendationSeed | null;
    seedCount: number;
    reasonSeeds?: unknown;
  },
  includeSeeds: boolean,
): TmdbMedia {
  return {
    id: row.tmdbId,
    mediaType: toTmdbMediaType(row.mediaType),
    title: row.title,
    overview: row.overview ?? "",
    posterPath: row.posterPath,
    backdropPath: row.backdropPath,
    releaseDate: row.releaseDate,
    releaseYear: row.releaseDate?.slice(0, 4) ?? null,
    voteAverage: row.voteAverage,
    // All four reason columns are written together or not at all, so one
    // null-check covers the whole object. Rows predating the columns simply
    // carry no reason and the UI omits the line — they heal on the next cron
    // run. Fallback rows (reasonSource TRENDING, other three null) rely on
    // this same gate to never grow a fabricated reason line.
    ...(row.reasonTmdbId != null && row.reasonTitle != null && row.reasonMediaType != null && row.reasonSource != null
      ? {
          recommendedBecause: {
            tmdbId: row.reasonTmdbId,
            title: row.reasonTitle,
            mediaType: toTmdbMediaType(row.reasonMediaType),
            source: row.reasonSource,
            seedCount: row.seedCount,
            // Every seed, strongest first — but ONLY for a surface that renders
            // the list (/for-you and its native mirror /api/recommendations).
            // The home rails (page.tsx, /api/home) never read it, and without
            // the gate every one of their 20 overfetched For You titles carried
            // up to MAX_REASON_SEEDS seed objects into the RSC payload and the
            // native JSON for nothing. Omitted (not []) for a row written
            // before the column existed, so a client keeps its old "+N more"
            // text instead of offering a list it can't fill.
            ...(includeSeeds ? seedsForWire(row.reasonSeeds) : {}),
          },
        }
      : {}),
    ...(row.reasonSource === "TRENDING" ? { fromTrendingFallback: true } : {}),
  };
}

// When THIS user's set was last rebuilt. Read per-user rather than from the
// global `cron:lastRun:recommendations` Setting because the cron deliberately
// skips users (inconclusive TMDB run, or dormant and out of the active cohort)
// — the global timestamp would claim a refresh they never got.
export async function getRecommendationsComputedAt(userId: string): Promise<Date | null> {
  const agg = await prisma.userRecommendation.aggregate({ where: { userId }, _max: { computedAt: true } });
  return agg._max.computedAt;
}

export interface RecommendationSeedCounts {
  watchHistorySeeds: number;
  watchlistSeeds: number;
  requestSeeds: number;
}

// How many DISTINCT seed titles produced a pick the viewer can actually SEE,
// split by pool — the number the /for-you header renders beside the pick count.
//
// Derived from the served items rather than from a `groupBy` over the table,
// because the table is the wrong population in two ways at once and both of
// them inflate the figure:
//   - the store holds a reserve BELOW the serve line (MAX_STORED_… is deeper
//     than MAX_SERVED_…), and getUserRecommendations additionally drops rows
//     the user has watched/hidden/requested since the last cron — so a groupBy
//     counts seeds whose every pick is invisible on the page it describes;
//   - grouping by (reasonSource, reasonTmdbId) alone collapses a movie seed and
//     a TV seed that share a TMDB id, since the two id spaces are independent.
//     mediaType belongs in the key.
// Taking it off the items the page is about to render makes it right by
// construction, and costs a pass over ≤200 objects instead of a query.
//
// Fallback rows never count: rowToTmdbMedia leaves `recommendedBecause` off a
// row with no seed, which is the same honesty gate the reason line hangs on.
export function summarizeRecommendationSeeds(items: TmdbMedia[]): RecommendationSeedCounts {
  const seen = new Set<string>();
  let watchHistorySeeds = 0;
  let watchlistSeeds = 0;
  let requestSeeds = 0;

  for (const item of items) {
    const why = item.recommendedBecause;
    if (!why) continue;
    const key = `${why.source}:${why.mediaType}:${why.tmdbId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (why.source === "WATCHLIST") watchlistSeeds++;
    else if (why.source === "WATCH_HISTORY") watchHistorySeeds++;
    else if (why.source === "REQUEST") requestSeeds++;
  }

  return { watchHistorySeeds, watchlistSeeds, requestSeeds };
}

export interface GetUserRecommendationsOptions {
  // Attach `recommendedBecause.seeds` (the full per-pick seed list). Default
  // OFF: only /for-you and /api/recommendations render it, and the home rails
  // would otherwise ship up to 20 × MAX_REASON_SEEDS seed objects per load that
  // nothing reads. `seedCount` and the rest of `recommendedBecause` travel
  // regardless — the "+N more" text needs the count, not the list.
  includeSeeds?: boolean;
}

// Read path for the stored shelf. Re-filters it against the user's CURRENT
// state (see collectKnownTitleKeys) so nothing they have acted on since the
// last 12h cron run shows up.
export async function getUserRecommendations(
  userId: string,
  { includeSeeds = false }: GetUserRecommendationsOptions = {},
): Promise<TmdbMedia[]> {
  const cached = await prisma.userRecommendation.findMany({
    where: { userId },
    orderBy: { rank: "asc" },
    // Only what the shelf reads. The per-pick seed list (up to MAX_REASON_SEEDS
    // objects on each stored row) is loaded only for a surface that renders it.
    select: {
      tmdbId: true,
      mediaType: true,
      title: true,
      overview: true,
      posterPath: true,
      backdropPath: true,
      releaseDate: true,
      voteAverage: true,
      reasonTmdbId: true,
      reasonTitle: true,
      reasonMediaType: true,
      reasonSource: true,
      seedCount: true,
      ...(includeSeeds ? { reasonSeeds: true } : {}),
    },
  });
  if (cached.length === 0) return [];

  const linkedServerUserIds = await resolveLinkedMediaServerUserIds(userId);
  // The SAME reader the compute-time exclusion uses (collectKnownTitleKeys), so
  // anything the user has acted on since the last cron — watched, watchlisted,
  // hidden, requested, voted to delete, or admin-blacklisted — vacates its slot
  // at the next render instead of squatting until the next 12h cycle. Asked
  // only about the stored titles: nothing else can be filtered out of them.
  const storedIds = [...new Set(cached.map((row) => row.tmdbId))];
  const currentlyKnown = await collectKnownTitleKeys(userId, linkedServerUserIds, storedIds);

  // Tier is assigned over the SERVED set, so a shelf whose top pick has since
  // been watched promotes the next title into the top band rather than leaving
  // a gap where a chip used to be.
  //
  // Serve at most MAX_SERVED_RECOMMENDATIONS of the survivors: the store holds
  // a deeper rated reserve (MAX_STORED_RECOMMENDATIONS_PER_USER) precisely so
  // drift-excluded rows BACKFILL from ranks below the serve line instantly —
  // but the slice must stay, or every render's availability/ratings enrichment
  // fan-out grows by the reserve's size for no visible benefit.
  //
  // A title held only on servers the viewer has no grant for NOW is dropped too
  // (guardrail 35a): the shelf was computed under the grants of its run, and a
  // co-watch pick (indistinguishable once stored) can name a restricted
  // server's holding. Nothing restricted, an ADMIN or a fully granted viewer
  // reads no library row.
  const hiddenNow = new Set(
    (await titlesHiddenFromUserId(userId, cached.map((row) => ({ tmdbId: row.tmdbId, mediaType: row.mediaType }))))
      .map((h) => candidateKey(h.tmdbId, h.mediaType)),
  );
  const surviving = cached.filter((row) => {
    const k = candidateKey(row.tmdbId, row.mediaType);
    return !currentlyKnown.has(k) && !hiddenNow.has(k);
  });
  const served = surviving.slice(0, MAX_SERVED_RECOMMENDATIONS);

  // Match tiers are computed over the REAL picks only. Fallback rows are
  // stored strictly after every real pick (rank order), so the real rows are
  // a prefix of `served` and indexes line up — but the denominator must be the
  // real count, or a mostly-fallback shelf would hand "Top match" chips to
  // titles picked for everyone, eroding the chip's meaning everywhere.
  const realCount = served.filter((row) => row.reasonSource !== "TRENDING").length;
  return served.map((row, i) => {
    const media = rowToTmdbMedia(row, includeSeeds);
    const tier = row.reasonSource === "TRENDING" ? undefined : matchTierFor(i, realCount);
    return tier ? { ...media, matchTier: tier } : media;
  });
}
