import { defineCronRoute } from "@/lib/cron-route";
import { TRAKT_SYNC_LOCK_ID } from "@/lib/advisory-lock";
import { FOR_YOU_FEATURE_KEY, getTraktOAuthConfig, syncTraktUsers, traktRunProblems } from "@/lib/trakt-user";
import { isFeatureEnabled } from "@/lib/features";
import { WATCHLIST_AUTO_REQUEST_FEATURE_KEY } from "@/lib/auto-request";

// Per-user Trakt (src/lib/trakt-user.ts, guardrail 34c): for every connected
// user, file new titles on their Trakt watchlist as requests (watchlist
// auto-request) and import their Trakt watch history for the For You seeds. A
// no-op until the admin saves both Trakt app credentials and turns on watchlist
// auto-request or For You. Scheduled by docker-entrypoint.sh every
// TRAKT_SYNC_INTERVAL.
export const POST = defineCronRoute({
  target: "trakt",
  lockId: TRAKT_SYNC_LOCK_ID,
  // No run, no lock, no ledger row while there is nothing to do — the same
  // checks syncTraktUsers makes first (guardrail 7b).
  async skipReason() {
    if (!(await getTraktOAuthConfig())) return "Trakt not configured";
    const [autoRequestOn, forYouOn] = await Promise.all([
      isFeatureEnabled(WATCHLIST_AUTO_REQUEST_FEATURE_KEY),
      isFeatureEnabled(FOR_YOU_FEATURE_KEY),
    ]);
    return autoRequestOn || forYouOn ? null : "feature disabled";
  },
  async run({ signal, actor, elapsedMs }) {
    // Observes the lock's AbortSignal at every user and title boundary and
    // returns early on abort (guardrail 41).
    const result = await syncTraktUsers({ signal });
    // A revoked grant is the user's doing, not a run failure, so it does not degrade.
    const problems = traktRunProblems(result);
    return {
      body: { ...result, durationMs: elapsedMs(), trigger: actor.trigger },
      problems,
      error: `${problems} Trakt user sync(s) failed`,
    };
  },
});
