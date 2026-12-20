import { warmRecommendationsCache, warmRunProblems } from "@/lib/recommendations";
import { WARM_RECOMMENDATIONS_LOCK_ID } from "@/lib/advisory-lock";
import { defineCronRoute } from "@/lib/cron-route";

export const POST = defineCronRoute({
  target: "recommendations",
  lockId: WARM_RECOMMENDATIONS_LOCK_ID,
  cacheWarm: true,
  async run({ signal }) {
    const result = await warmRecommendationsCache({ signal });
    // A failed graph refresh, failed users or a history import cut short all
    // count: none of them is a clean run where nobody happened to change.
    const outcome = warmRunProblems(result);
    return { body: { ...result }, problems: outcome.problems, error: outcome.error };
  },
});
