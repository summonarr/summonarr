import { WARM_LIST_CACHE_LOCK_ID } from "@/lib/advisory-lock";
import { defineCronRoute } from "@/lib/cron-route";
import {
  getTrendingChecked, getPopularMoviesChecked, getPopularTVChecked,
  getUpcomingMoviesChecked, getUpcomingTVChecked, getOnTheAirTVChecked,
  getTopRatedWithStatus,
  getPopularMoviesPage, getPopularTVPage,
  getMovieGenres, getTVGenres, getWatchProviders,
  type PagedList,
} from "@/lib/tmdb";
import { getTraktPopularWithStatus } from "@/lib/trakt";
import { getMdblistTopRatedWithStatus } from "@/lib/mdblist";

// A cron's MDBList calls stop at the reserve kept for pages (guardrail 31b).
const BACKGROUND_MDBLIST = { background: true } as const;

// Every list this job warms, once. `name` is the key its item count is reported
// under in the response and the audit row, and what a failure is logged as.
// There is no try/catch on purpose: a failed fetch must reject, so the
// Promise.allSettled below counts it as an error and the run is recorded as
// not ok.
//
// The paged lists (TMDB, Trakt) absorb a failed page and answer with what they
// got (an empty list on an outage, a lockout or a backoff), so they are read
// with their `complete` flag and an incomplete list rejects here. Partial
// counts too: only a complete list is written to the cache, so a list with
// items but a failed page was served, not warmed.
//
// Except a DELIBERATE stop: MDBList paused or holding the reserve kept for pages
// (guardrail 31b), its key missing or refused, Trakt's rate-limit lockout. The
// source says so (`skipped`) and has already said why once (guardrail 7b), so
// the list is reported as skipped — no error line, not a problem for the run.
// A list that is incomplete for any other reason still rejects.
type WarmSkip = { skipped: string };
type WarmOutcome = readonly unknown[] | WarmSkip;

const warmed = (load: () => Promise<PagedList & { skipped?: string; reason?: string }>) => async (): Promise<WarmOutcome> => {
  const { items, complete, skipped, reason } = await load();
  if (complete) return items;
  if (skipped !== undefined) return { skipped };
  throw new Error(`the source did not answer every page (${items.length} item(s), not cached)${reason ? ` — ${reason}` : ""}`);
};

const isSkip = (o: WarmOutcome): o is WarmSkip => !Array.isArray(o);

const WARM_TASKS: ReadonlyArray<{ name: string; fn: () => Promise<WarmOutcome> }> = [
  { name: "trending", fn: warmed(getTrendingChecked) },
  { name: "popularMovies", fn: warmed(getPopularMoviesChecked) },
  { name: "popularTV", fn: warmed(getPopularTVChecked) },
  { name: "upcomingMovies", fn: warmed(getUpcomingMoviesChecked) },
  { name: "upcomingTV", fn: warmed(getUpcomingTVChecked) },
  { name: "onAirTV", fn: warmed(getOnTheAirTVChecked) },
  { name: "topRatedMovies", fn: warmed(() => getTopRatedWithStatus("movie")) },
  { name: "topRatedTV", fn: warmed(() => getTopRatedWithStatus("tv")) },
  { name: "popularMoviesPage1", fn: () => getPopularMoviesPage(1).then((r) => r.items) },
  { name: "popularTVPage1", fn: () => getPopularTVPage(1).then((r) => r.items) },
  { name: "movieGenres", fn: getMovieGenres },
  { name: "tvGenres", fn: getTVGenres },
  { name: "watchProviders", fn: () => getWatchProviders("movie") },
  { name: "traktPopularMovies", fn: warmed(() => getTraktPopularWithStatus("movie")) },
  { name: "traktPopularTV", fn: warmed(() => getTraktPopularWithStatus("tv")) },
  { name: "mdblistMovies", fn: warmed(() => getMdblistTopRatedWithStatus("movie", BACKGROUND_MDBLIST)) },
  { name: "mdblistTV", fn: warmed(() => getMdblistTopRatedWithStatus("tv", BACKGROUND_MDBLIST)) },
];

export const POST = defineCronRoute({
  target: "list-cache",
  lockId: WARM_LIST_CACHE_LOCK_ID,
  cacheWarm: true,
  async run({ elapsedMs }) {
    const results = await Promise.allSettled(WARM_TASKS.map((task) => task.fn()));

    const counts: Record<string, number> = {};
    const skipped: Record<string, string> = {};
    let errorCount = 0;
    results.forEach((r, i) => {
      const { name } = WARM_TASKS[i];
      if (r.status === "fulfilled") {
        if (isSkip(r.value)) {
          counts[name] = 0;
          skipped[name] = r.value.skipped;
        } else {
          counts[name] = r.value.length;
        }
        return;
      }
      counts[name] = 0;
      errorCount++;
      console.error(
        `[warm-list-cache] ${name} failed:`,
        r.reason instanceof Error ? r.reason.message : String(r.reason),
      );
    });

    const totalItems = Object.values(counts).reduce((s, n) => s + n, 0);
    return {
      body: { ...counts, totalItems, errors: errorCount, skipped, durationMs: elapsedMs() },
      problems: errorCount,
      error: `${errorCount} of ${WARM_TASKS.length} list fetches failed`,
    };
  },
});
