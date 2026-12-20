import Link from "next/link";
import { requireAppSession } from "@/lib/require-app-session";
import { getMyPlayStats, isMediaServerProvider } from "@/lib/my-watch-history";
import { resolvePosterMap, posterSrcFor } from "@/lib/poster-cache";
import { BarChart3, ChevronRight, Sparkles } from "@/components/icons";
import { EmptyState, PageHeader } from "@/components/ui/design";
import { MyStatsView, type MyStatsData } from "@/components/watch-history/my-stats-view";
import { TrackingOffState } from "@/components/watch-history/tracking-off-state";
import { isPlayHistoryEnabled } from "@/lib/play-history";
import { zonedTodayIso } from "@/lib/stats-time-zone";
import { hasPermission, Permission } from "@/lib/permissions";
import { getTranslator } from "@/lib/i18n/server";

export const dynamic = "force-dynamic";

// Personal watch-stats dashboard — the caller's OWN aggregates only.
// requireAppSession() is the per-page DB-checked login gate (guardrail 29); any
// authenticated user may view their own stats, so there is no role check. All
// scoping to the caller's linked media-server identities lives in
// getMyPlayStats (the shared chokepoint with getMyWatchHistory) — no userId
// param exists, so nothing here can widen the scope to another user.
export default async function MyStatsPage() {
  const session = await requireAppSession();
  const [t, trackingOn] = await Promise.all([getTranslator(), isPlayHistoryEnabled()]);

  // Tracking off ⇒ nothing is recorded, so the "your stats will appear here"
  // copy below would be false. Say so (the /popular gate) and skip the
  // aggregate read entirely.
  if (!trackingOn) {
    return (
      <div className="ds-page-enter">
        <PageHeader title={t("personal.stats.title")} subtitle={t("personal.stats.subtitle")} />
        <TrackingOffState
          icon={BarChart3}
          t={t}
          canOpenSettings={hasPermission(session.user.permissions, Permission.ADMIN)}
        />
      </div>
    );
  }

  const { linked, stats } = await getMyPlayStats(session.user.id);

  // Plex/Jellyfin sign-ins ARE media-server identities — for them an empty
  // result means "nothing recorded yet", not "unlinked account". Only
  // local/OIDC accounts can genuinely need linking (mirrors /watch-history).
  const serverProvider = isMediaServerProvider(session.user.provider);

  let data: MyStatsData | null = null;
  if (stats) {
    // Live TmdbCache posters are authoritative and current; fall back to the
    // PlayHistory.posterPath snapshot only for titles no longer cached (the
    // admin per-user page does the same). No unmapped-title library resolution
    // here — a rare missing poster degrades to the letter tile, which is fine
    // for a personal surface.
    const posters = await resolvePosterMap(stats.topMedia);
    data = {
      totalPlays: stats.totalPlays,
      totalWatchTimeHours: stats.totalWatchTimeHours,
      avgSessionDuration: stats.avgSessionDuration,
      lastActiveIso: stats.recentPlays[0]?.startedAt.toISOString() ?? null,
      activityCalendar: stats.activityCalendar,
      // Server-computed reference date passed as a prop — never Date.now() in
      // the client render path (guardrail 16). The statistics zone's today, as
      // the calendar's days are that zone's.
      todayIso: zonedTodayIso(new Date(), stats.timeZone),
      timeZone: stats.timeZone,
      playsByDay: stats.playsByDay,
      userHeatmap: stats.userHeatmap,
      platformBreakdown: stats.platformBreakdown,
      deviceList: stats.deviceList,
      deviceTotal: stats.deviceTotal,
      topMedia: stats.topMedia.map((m) => ({
        title: m.title,
        tmdbId: m.tmdbId,
        mediaType: m.mediaType,
        count: m.count,
        posterSrc: posterSrcFor(posters, m.tmdbId, m.mediaType, m.posterPath),
      })),
    };
  }

  return (
    <div className="ds-page-enter">
      <PageHeader title={t("personal.stats.title")} subtitle={t("personal.stats.subtitle")} />
      {!linked ? (
        <EmptyState
          icon={BarChart3}
          title={t("personal.stats.emptyTitle")}
          description={
            serverProvider ? t("personal.stats.emptyServer") : t("personal.stats.emptyUnlinked")
          }
        />
      ) : data ? (
        <>
          {data.totalPlays > 0 && (
            <Link
              href="/my-stats/wrapped"
              className="ds-card-lift"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
                marginBottom: 22,
                padding: "14px 18px",
                borderRadius: 12,
                textDecoration: "none",
                color: "#fff",
                background:
                  "linear-gradient(135deg, oklch(0.5 0.22 285) 0%, oklch(0.52 0.22 330) 55%, oklch(0.53 0.2 25) 100%)",
                boxShadow: "0 1px 4px rgba(0,0,0,0.25)",
              }}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
                <Sparkles aria-hidden style={{ width: 18, height: 18, flexShrink: 0 }} />
                <span style={{ fontSize: 15, fontWeight: 600, letterSpacing: "-0.01em" }}>
                  {t("personal.stats.yearInReview")}
                </span>
              </span>
              <ChevronRight aria-hidden style={{ width: 18, height: 18, flexShrink: 0, opacity: 0.9 }} />
            </Link>
          )}
          <MyStatsView data={data} />
        </>
      ) : null}
    </div>
  );
}
