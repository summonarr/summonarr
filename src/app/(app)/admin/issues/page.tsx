import { authActive } from "@/lib/auth";
import { enforceMaintenance } from "@/lib/require-app-session";
import { hasPermission, Permission } from "@/lib/permissions";
import { hasRole } from "@/lib/api-auth";
import { prisma } from "@/lib/prisma";
import { posterUrl } from "@/lib/tmdb";
import { redirect } from "next/navigation";
import Link from "next/link";
import { IssueActions } from "@/components/admin/issue-actions";
import { IssueCardShell } from "@/components/admin/issue-card-shell";
import { IssueClaimButton } from "@/components/admin/issue-claim-button";
import { DesktopIssueThread, MobileIssueThread } from "@/components/issues/desktop-issue-thread";
import { IssuePlaybackContext } from "@/components/issues/issue-playback-context";
import Image from "next/image";
import { Film, Tv2, MessageSquare } from "@/components/icons";
import { IssueFixMatchButton } from "@/components/admin/issue-fix-match-button";
import { LiveRefresh } from "@/components/live-refresh";
import { isFeatureEnabled, requireFeature } from "@/lib/features";
import { getSyncableArrInstances } from "@/lib/arr-instance-registry";
import { arrHoldersByTmdbId } from "@/lib/arr-manage-links";
import { Chip, EmptyState, PageHeader } from "@/components/ui/design";
import { LocalDateText } from "@/components/local-date";
import { ISSUE_STATUS_TONE, ISSUE_STATUS_LABEL_KEY, ISSUE_TYPE_LABEL_KEY } from "@/lib/status-labels";
import { getTranslator } from "@/lib/i18n/server";
import type { Translator } from "@/lib/i18n/translate";
import type { CSSProperties, ReactNode } from "react";
import { groupIssues } from "@/lib/issue-groups";
import { nameOrEmail } from "@/lib/display-name";
import { first, type PageSearchParams } from "@/lib/search-params";

// The TV scope chip ("Season 2", "Episode S02E05"). Only called for a non-FULL
// scope; the number tails are omitted when the column is null, as before.
function scopeLabel(
  t: Translator,
  issue: { scope: string; seasonNumber: number | null; episodeNumber: number | null },
): string {
  if (issue.scope === "SEASON") {
    return issue.seasonNumber != null
      ? t("adminQueue.issues.scope.seasonN", { number: issue.seasonNumber })
      : t("adminQueue.issues.scope.season");
  }
  if (issue.scope === "EPISODE") {
    return issue.seasonNumber != null && issue.episodeNumber != null
      ? t("adminQueue.issues.scope.episodeCode", {
          code: `S${String(issue.seasonNumber).padStart(2, "0")}E${String(issue.episodeNumber).padStart(2, "0")}`,
        })
      : t("adminQueue.issues.scope.episode");
  }
  return t("adminQueue.issues.scope.full");
}

// Issue type label: translated when the type is known, the raw enum otherwise.
function issueTypeLabel(t: Translator, issueType: string): string {
  const key = ISSUE_TYPE_LABEL_KEY[issueType];
  return key ? t(key) : issueType;
}

const VALID_FILTERS = ["ALL", "OPEN", "IN_PROGRESS", "RESOLVED"] as const;

// Row budget for the list. Applied per-status (see the query below), so it is
// only reachable on a single tab holding this many issues rather than across
// the whole table. When it IS exceeded the UI says so rather than silently
// showing a short list under a full count.
const ISSUE_LIST_CAP = 500;
type FilterValue = (typeof VALID_FILTERS)[number];

// The issue include every read on this page uses, so a deep-linked issue
// fetched on its own has the same shape as the listed ones.
const ISSUE_INCLUDE = {
  user: { select: { name: true, email: true } },
  claimedUser: { select: { name: true, email: true } },
  _count: { select: { messages: true } },
} as const;

// Which of these titles are in the Plex / Jellyfin library, as `tmdbId:mediaType`
// sets. Built for every media type (movies AND TV) — if a title is missing from
// these sets, Fix Match wrongly tells the admin "This item is not in any synced
// library".
async function libraryPresence(pairs: readonly { tmdbId: number; mediaType: "MOVIE" | "TV" }[]) {
  if (pairs.length === 0) return { plexSet: new Set<string>(), jellyfinSet: new Set<string>() };
  const where = { OR: pairs.map(({ tmdbId, mediaType }) => ({ tmdbId, mediaType })) };
  const select = { tmdbId: true, mediaType: true } as const;
  const [plexItems, jellyfinItems] = await Promise.all([
    prisma.plexLibraryItem.findMany({ where, select }),
    prisma.jellyfinLibraryItem.findMany({ where, select }),
  ]);
  return {
    plexSet: new Set(plexItems.map((i) => `${i.tmdbId}:${i.mediaType}`)),
    jellyfinSet: new Set(jellyfinItems.map((i) => `${i.tmdbId}:${i.mediaType}`)),
  };
}

// ── Shared pieces of the card, the mobile detail and the side panel ─────────

function StatusChip({ t, status }: { t: Translator; status: string }) {
  return <Chip tone={ISSUE_STATUS_TONE[status]}>{t(ISSUE_STATUS_LABEL_KEY[status] ?? status)}</Chip>;
}

// "Reported by <name> · <date>", the mobile detail's and the side panel's line.
function ReportedByLine({ t, issue, style }: { t: Translator; issue: { user: { name: string | null; email: string }; createdAt: Date }; style: CSSProperties }) {
  return (
    <p className="ds-mono" style={style}>
      {t("adminQueue.issues.reportedBy", { name: nameOrEmail(issue.user) })} ·{" "}
      <LocalDateText iso={issue.createdAt.toISOString()} />
    </p>
  );
}

function ClaimedByLine({ t, claimedUser, style }: { t: Translator; claimedUser: { name: string | null; email: string } | null; style: CSSProperties }) {
  return (
    <p className="ds-mono" style={style}>
      {t("adminQueue.issues.claimedBy", { name: claimedUser ? nameOrEmail(claimedUser) : t("adminQueue.issues.unknown") })}
    </p>
  );
}

function IssueResolution({ t, resolution, style }: { t: Translator; resolution: string; style: CSSProperties }) {
  return (
    <p className="italic" style={style}>
      {t("adminQueue.issues.resolution", { resolution })}
    </p>
  );
}

// The older reports a card stands for, each linking to its own detail and
// thread: the card's actions change the newest report only.
function OtherReports({
  t,
  members,
  hrefFor,
}: {
  t: Translator;
  members: readonly { id: string; user: { name: string | null; email: string }; createdAt: Date }[];
  hrefFor: (id: string) => string;
}) {
  return (
    <nav aria-label={t("adminQueue.issues.otherReports")} className="ds-mono" style={{ fontSize: 10.5, color: "var(--ds-fg-subtle)", margin: "4px 0 0 12px" }}>
      {t("adminQueue.issues.otherReports")}:{" "}
      {members.map((m, i) => (
        <span key={m.id}>
          {i > 0 && " · "}
          <Link href={hrefFor(m.id)} scroll={false} className="hover:underline" style={{ color: "var(--ds-fg-muted)" }}>
            {nameOrEmail(m.user)}
          </Link>{" "}
          <LocalDateText iso={m.createdAt.toISOString()} />
        </span>
      ))}
    </nav>
  );
}

// Everything the page reads: the tab's issues (capped), the per-status counts,
// the selected issue (from the list, or read on its own for a deep link), the
// library presence of every listed title, and, for an ADMIN, which Radarr/Sonarr
// instances hold each one.
async function loadIssuesPageData({ filter, selectedId, isAdmin }: {
  filter: FilterValue;
  selectedId: string | undefined;
  isAdmin: boolean;
}) {
  const [issueRows, statusCounts, radarrInstances, sonarrInstances, radarrOn, sonarrOn] = await Promise.all([
    // Filter by status in SQL, not in JS. If we fetched 500 rows of every
    // status and filtered afterwards, a busy tab could show a count of "620"
    // over a list missing its older issues. Filtering here spends the whole
    // 500-row budget on the tab being viewed.
    prisma.issue.findMany({
      where: filter === "ALL" ? undefined : { status: filter },
      include: ISSUE_INCLUDE,
      orderBy: { createdAt: "desc" },
      // One row past the cap, read only to tell "exactly the cap" from "more".
      take: ISSUE_LIST_CAP + 1,
    }),
    prisma.issue.groupBy({ by: ["status"], _count: { status: true } }),
    getSyncableArrInstances("radarr"),
    getSyncableArrInstances("sonarr"),
    // The Manage icon opens routes that answer 404 while the integration is
    // switched off (arrGate), and the synced cache rows it reads outlive the
    // switch-off — so the flag, not the cache, decides whether it shows.
    isFeatureEnabled("feature.integration.radarr").catch(() => false),
    isFeatureEnabled("feature.integration.sonarr").catch(() => false),
  ]);

  const capped = issueRows.length > ISSUE_LIST_CAP;
  const allIssues = capped ? issueRows.slice(0, ISSUE_LIST_CAP) : issueRows;

  // Configured-instance options for the Fix file window's instance picker.
  const radarrOptions = radarrInstances.map((i) => ({ slug: i.slug, name: i.name }));
  const sonarrOptions = sonarrInstances.map((i) => ({ slug: i.slug, name: i.name }));
  const instancesFor = (mediaType: string) => (mediaType === "MOVIE" ? radarrOptions : sonarrOptions);

  let selectedIssue = selectedId ? allIssues.find((i) => i.id === selectedId) ?? null : null;
  if (selectedId && !selectedIssue) {
    selectedIssue = await prisma.issue.findUnique({ where: { id: selectedId }, include: ISSUE_INCLUDE });
  }

  // Library presence for every listed title, and for selectedIssue too: a
  // deep link (?selected=<id> from an issue-reply email or push) can point at
  // an issue that is not in the current tab's list, and its side panel needs
  // the same check.
  const allLibraryPairs = [...new Map(
    [...allIssues, ...(selectedIssue ? [selectedIssue] : [])]
      .map((i) => [`${i.tmdbId}:${i.mediaType}`, { tmdbId: i.tmdbId, mediaType: i.mediaType }])
  ).values()];
  const { plexSet, jellyfinSet } = await libraryPresence(allLibraryPairs);

  // ADMIN only: which configured Radarr/Sonarr instances hold each listed title,
  // for the per-instance "Manage" icon — the synced wanted/available cache rows
  // (arrInstancesForTitle's rule, one read per table for the whole list; no live
  // call — the manager resolves the title live when it opens).
  const movieIds = [...new Set(allLibraryPairs.filter((p) => p.mediaType === "MOVIE").map((p) => p.tmdbId))];
  const tvIds = [...new Set(allLibraryPairs.filter((p) => p.mediaType === "TV").map((p) => p.tmdbId))];
  const holderSelect = { tmdbId: true, arrInstance: true } as const;
  const readRadarr = isAdmin && radarrOn && movieIds.length > 0;
  const readSonarr = isAdmin && sonarrOn && tvIds.length > 0;
  const [radarrWanted, radarrAvailable, sonarrWanted, sonarrAvailable] = await Promise.all([
    readRadarr ? prisma.radarrWantedItem.findMany({ where: { tmdbId: { in: movieIds } }, select: holderSelect }) : [],
    readRadarr ? prisma.radarrAvailableItem.findMany({ where: { tmdbId: { in: movieIds } }, select: holderSelect }) : [],
    readSonarr ? prisma.sonarrWantedItem.findMany({ where: { tmdbId: { in: tvIds } }, select: holderSelect }) : [],
    readSonarr ? prisma.sonarrAvailableItem.findMany({ where: { tmdbId: { in: tvIds } }, select: holderSelect }) : [],
  ]);
  // Holders only for a switched-on service: the cached rows of a switched-off
  // one would draw a Manage icon whose every read 404s.
  const radarrHolders = arrHoldersByTmdbId(radarrOn ? radarrOptions : [], [...radarrWanted, ...radarrAvailable]);
  const sonarrHolders = arrHoldersByTmdbId(sonarrOn ? sonarrOptions : [], [...sonarrWanted, ...sonarrAvailable]);
  const manageFor = (tmdbId: number, mediaType: string) => {
    const holders = (mediaType === "MOVIE" ? radarrHolders : sonarrHolders).get(tmdbId);
    return isAdmin && holders ? { tmdbId, holders } : undefined;
  };

  return { allIssues, capped, statusCounts, selectedIssue, plexSet, jellyfinSet, instancesFor, manageFor };
}

export default async function AdminIssuesPage({
  searchParams,
}: {
  searchParams: Promise<PageSearchParams>;
}) {
  await requireFeature("feature.page.issues");
  const session = await authActive();
  if (!session || !hasPermission(session.user.permissions, Permission.MANAGE_ISSUES)) redirect("/");
  // A MANAGE_ISSUES delegate is no admin: the maintenance wall applies here too.
  await enforceMaintenance(session);
  const currentUserId = session.user.id;
  // Fix file's read-and-delete of the files on disk, and the Open-in-Radarr/
  // Sonarr links, are ADMIN-only: their routes are withAdmin, which checks the
  // exact role label (hasRole), never the ADMIN bit — so this is the same rule,
  // or a bit-only holder would be shown controls its every call is refused.
  // MANAGE_ISSUES alone keeps the search and the release list. Read from the
  // DB-checked authActive() session above.
  const isAdmin = hasRole(session.user.role, "ADMIN");
  const t = await getTranslator();

  const sp = await searchParams;
  // A repeated key arrives as an array at runtime; take the first value.
  const selectedId = first(sp.selected);
  const rawFilter = first(sp.filter);
  const filter: FilterValue = VALID_FILTERS.includes(rawFilter as FilterValue)
    ? (rawFilter as FilterValue)
    : "OPEN";

  const { allIssues, capped, statusCounts, selectedIssue, plexSet, jellyfinSet, instancesFor, manageFor } =
    await loadIssuesPageData({ filter, selectedId, isAdmin });

  const countFor = (status: string) =>
    statusCounts.find((s) => s.status === status)?._count.status ?? 0;

  const groups = groupIssues(allIssues);

  const tabs: { label: string; value: FilterValue; count: number }[] = [
    { label: t(ISSUE_STATUS_LABEL_KEY.OPEN), value: "OPEN", count: countFor("OPEN") },
    { label: t(ISSUE_STATUS_LABEL_KEY.IN_PROGRESS), value: "IN_PROGRESS", count: countFor("IN_PROGRESS") },
    { label: t(ISSUE_STATUS_LABEL_KEY.RESOLVED), value: "RESOLVED", count: countFor("RESOLVED") },
    // Sum of the uncapped groupBy, not allIssues.length — the list is capped
    // at ISSUE_LIST_CAP, so its length would undercount a large table.
    { label: t("requests.filter.all"), value: "ALL", count: statusCounts.reduce((n, c) => n + c._count.status, 0) },
  ];

  function issueHref(id: string): string {
    return `/admin/issues?filter=${filter}&selected=${id}`;
  }

  type ListedIssue = (typeof allIssues)[number];

  // The claim control, beside the actions in the mobile detail and the side panel.
  function claimFor(issue: ListedIssue) {
    return (
      <IssueClaimButton
        key={`claim-${issue.id}`}
        issueId={issue.id}
        claimedBy={issue.claimedBy}
        claimerName={issue.claimedUser ? nameOrEmail(issue.claimedUser) : null}
        currentUserId={currentUserId}
      />
    );
  }

  // One issue's action rows, built one way for the list card, the mobile detail
  // and the side panel. The card passes nothing: it keeps the rows at its end
  // and leaves the claim to the detail below it.
  function issueActionsFor(
    issue: ListedIssue,
    opts: { key?: string; align?: "start"; claim?: ReactNode } = {},
  ) {
    const lib = `${issue.tmdbId}:${issue.mediaType}`;
    return (
      <IssueActions
        key={opts.key}
        issueId={issue.id}
        currentStatus={issue.status}
        mediaType={issue.mediaType}
        tvdbId={issue.tvdbId}
        scope={issue.scope}
        seasonNumber={issue.seasonNumber}
        episodeNumber={issue.episodeNumber}
        libraryConfirmed={plexSet.has(lib) || jellyfinSet.has(lib)}
        instances={instancesFor(issue.mediaType)}
        isAdmin={isAdmin}
        manage={manageFor(issue.tmdbId, issue.mediaType)}
        align={opts.align}
        claim={opts.claim}
        fixMatch={issue.issueType === "WRONG_MATCH" ? (
          <IssueFixMatchButton
            key={`fix-${issue.id}`}
            issueId={issue.id}
            tmdbId={issue.tmdbId}
            mediaType={issue.mediaType}
            title={issue.title}
            onPlex={plexSet.has(lib)}
            onJellyfin={jellyfinSet.has(lib)}
          />
        ) : undefined}
      />
    );
  }

  const selectedInList = selectedIssue != null && groups.some((g) => g.representative.id === selectedIssue.id);

  // Below xl the side panel is hidden, so the selected issue's claim control
  // (and, for a deep link to an issue outside this tab, the whole issue) is
  // rendered inline instead. `standalone` = the issue has no card in the list:
  // show its header, actions and thread too; otherwise the card above already
  // carries those and this adds only the claim state.
  function renderMobileDetail(standalone: boolean) {
    if (!selectedIssue) return null;
    const sel = selectedIssue;
    return (
      <div
        className="xl:hidden"
        style={{
          marginTop: standalone ? 0 : 6,
          marginBottom: standalone ? 16 : 0,
          padding: 12,
          background: "var(--ds-bg-2)",
          border: "1px solid var(--ds-border)",
          borderRadius: 8,
        }}
      >
        {standalone && (
          <>
            <div className="flex items-center flex-wrap" style={{ gap: 6 }}>
              <p className="font-semibold" style={{ fontSize: 14, color: "var(--ds-fg)", margin: 0 }}>
                {sel.title}
              </p>
              <StatusChip t={t} status={sel.status} />
              <Chip>{issueTypeLabel(t, sel.issueType)}</Chip>
              {sel.mediaType === "TV" && sel.scope !== "FULL" && <Chip>{scopeLabel(t, sel)}</Chip>}
            </div>
            <ReportedByLine t={t} issue={sel} style={{ marginTop: 4, fontSize: 10.5, color: "var(--ds-fg-subtle)" }} />
            {sel.note && (
              <p
                className="whitespace-pre-wrap"
                style={{
                  marginTop: 8,
                  padding: "6px 10px",
                  borderRadius: 4,
                  background: "var(--ds-bg-1)",
                  fontSize: 12,
                  color: "var(--ds-fg-muted)",
                }}
              >
                {sel.note}
              </p>
            )}
            <IssuePlaybackContext value={sel.playbackContext} t={t} />
            {sel.resolution && (
              <IssueResolution
                t={t}
                resolution={sel.resolution}
                style={{ marginTop: 6, fontSize: 12, color: "color-mix(in oklab, var(--ds-success) 85%, var(--ds-fg))" }}
              />
            )}
          </>
        )}
        {sel.claimedBy && (
          <ClaimedByLine
            t={t}
            claimedUser={sel.claimedUser}
            style={{ marginTop: standalone ? 4 : 0, marginBottom: 8, fontSize: 10.5, color: "var(--ds-accent-text)" }}
          />
        )}
        {standalone ? (
          <div style={{ marginTop: 10 }}>
            {issueActionsFor(sel, { key: `actions-${sel.id}`, align: "start", claim: claimFor(sel) })}
          </div>
        ) : (
          // The card above carries the issue's actions; only the claim is added here.
          claimFor(sel)
        )}
        {standalone && (
          <div style={{ marginTop: 12 }}>
            <MobileIssueThread key={sel.id} issueId={sel.id} />
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="ds-page-enter">
      <LiveRefresh
        on={[
          "issue:new",
          "issue:updated",
          "issue:deleted",
          "issuemessage:created",
        ]}
      />
      <PageHeader
        title={t("nav.tab.issues")}
        subtitle={t("adminQueue.issues.subtitle")}
      />

      <div
        className="ds-no-scrollbar flex overflow-x-auto max-w-full"
        style={{
          padding: 2,
          background: "var(--ds-bg-1)",
          border: "1px solid var(--ds-border)",
          borderRadius: 8,
          marginBottom: 20,
        }}
      >
        {tabs.map((tab) => {
          const active = filter === tab.value;
          return (
            <Link
              key={tab.value}
              href={`?filter=${tab.value}`}
              aria-current={active ? "page" : undefined}
              className="ds-hover-tint inline-flex items-center gap-1.5 whitespace-nowrap font-medium transition-colors"
              style={{
                padding: "5px 12px",
                borderRadius: 6,
                fontSize: 12,
                background: active ? "var(--ds-bg-3)" : "transparent",
                color: active ? "var(--ds-fg)" : "var(--ds-fg-muted)",
              }}
            >
              {tab.label}
              <span
                className="ds-mono"
                style={{
                  fontSize: 10,
                  padding: "0 5px",
                  borderRadius: 3,
                  background: active
                    ? "var(--ds-accent-soft)"
                    : "var(--ds-bg-3)",
                  color: active ? "var(--ds-accent-text)" : "var(--ds-fg-subtle)",
                }}
              >
                {tab.count}
              </span>
            </Link>
          );
        })}
      </div>

      {capped && (
        <p
          role="status"
          className="ds-mono"
          style={{ fontSize: 11, color: "var(--ds-fg-subtle)", marginBottom: 10 }}
        >
          {t("adminQueue.issues.capped", { count: ISSUE_LIST_CAP })}
        </p>
      )}

      {/* A deep-linked `?selected=` issue (issue-reply email/push, no filter)
          resolves through the findUnique fallback even when the default tab is
          empty — keep the grid so its side panel still renders. */}
      {groups.length === 0 && !selectedIssue ? (
        <EmptyIssues title={t("adminQueue.issues.empty")} />
      ) : (
        <div className="xl:grid xl:grid-cols-[1fr_480px] xl:gap-6 xl:items-start">
          <div className="min-w-0">
            {selectedIssue && !selectedInList && renderMobileDetail(true)}
            {groups.length === 0 && <EmptyIssues title={t("adminQueue.issues.empty")} />}
            <div className="flex flex-col gap-3">
              {groups.map(({ representative: issue, members, count, reporterNames }) => {
                const poster = posterUrl(issue.posterPath, "w342");
                const isSelected = issue.id === selectedId;
                return (
                  <div
                    key={issue.id}
                    className={isSelected ? "ring-1 ring-indigo-500/30 rounded-lg" : undefined}
                  >
                    <IssueCardShell
                      issueId={issue.id}
                      messageCount={issue._count.messages}
                      initialOpen={isSelected}
                    >
                      <div className="relative w-10 h-14 shrink-0 rounded bg-zinc-700 overflow-hidden mt-0.5">
                        {poster ? (
                          <Image src={poster} alt={issue.title} fill className="object-cover" sizes="40px" />
                        ) : (
                          <div className="absolute inset-0 flex items-center justify-center text-zinc-500">
                            {issue.mediaType === "MOVIE" ? <Film className="w-4 h-4" /> : <Tv2 className="w-4 h-4" />}
                          </div>
                        )}
                      </div>

                      {/* grow + a real basis, not flex-1: with a 0 basis the row
                          wrapped only once the actions ALONE overflowed it, so a
                          ~490px action bar (Fix file · Manage · In progress ·
                          Resolve) left the title ~100px at a 1024px viewport. */}
                      <Link
                        href={issueHref(issue.id)}
                        scroll={false}
                        className="grow basis-40 min-w-0 block rounded transition-colors"
                        style={{ margin: -4, padding: 4 }}
                      >
                        <div
                          className="flex items-center flex-wrap"
                          style={{ gap: 6 }}
                        >
                          <p
                            className="font-medium truncate"
                            style={{ color: "var(--ds-fg)", margin: 0 }}
                          >
                            {issue.title}
                          </p>
                          <Chip>
                            {issueTypeLabel(t, issue.issueType)}
                          </Chip>
                          {issue.mediaType === "TV" && issue.scope !== "FULL" && (
                            <Chip>{scopeLabel(t, issue)}</Chip>
                          )}
                          {count > 1 && (
                            <Chip tone="pending">{t("adminQueue.issues.reports", { count })}</Chip>
                          )}
                        </div>
                        <p
                          className="ds-mono"
                          style={{
                            fontSize: 10.5,
                            color: "var(--ds-fg-subtle)",
                            marginTop: 4,
                          }}
                        >
                          {issue.mediaType === "MOVIE" ? t("requests.mediaType.movie") : t("requests.mediaType.tv")}
                          {" · "}
                          <span style={{ color: "var(--ds-fg-muted)" }}>
                            {count > 1
                              ? `${reporterNames.slice(0, 2).join(", ")}${reporterNames.length > 2 ? t("adminQueue.issues.more", { count: reporterNames.length - 2 }) : ""}`
                              : t("adminQueue.issues.by", { name: nameOrEmail(issue.user) })}
                          </span>
                          {" · "}
                          <LocalDateText iso={issue.createdAt.toISOString()} />
                        </p>
                        {issue.note && (
                          <p
                            style={{
                              marginTop: 6,
                              padding: "6px 10px",
                              borderRadius: 4,
                              background: "var(--ds-bg-1)",
                              fontSize: 11.5,
                              color: "var(--ds-fg-muted)",
                              maxWidth: "32rem",
                            }}
                          >
                            {issue.note}
                          </p>
                        )}
                        <IssuePlaybackContext value={issue.playbackContext} t={t} />
                        {issue.resolution && (
                          <IssueResolution
                            t={t}
                            resolution={issue.resolution}
                            style={{ marginTop: 4, fontSize: 11, color: "color-mix(in oklab, var(--ds-success) 80%, var(--ds-fg))" }}
                          />
                        )}
                      </Link>

                      <div className="hidden sm:inline-flex shrink-0">
                        <StatusChip t={t} status={issue.status} />
                      </div>

                      <div className="contents xl:hidden">
                        {issueActionsFor(issue)}
                      </div>
                    </IssueCardShell>
                    {count > 1 && <OtherReports t={t} members={members.slice(1)} hrefFor={issueHref} />}
                    {isSelected && renderMobileDetail(false)}
                  </div>
                );
              })}
            </div>
          </div>

          <aside className="hidden xl:block sticky top-6 h-[calc(100dvh-52px-3rem)]">
            {selectedIssue ? (
              <IssueSidePanel
                t={t}
                selectedIssue={selectedIssue}
                actions={issueActionsFor(selectedIssue, {
                  key: `actions-${selectedIssue.id}`,
                  align: "start",
                  claim: claimFor(selectedIssue),
                })}
              />
            ) : (
              <SelectIssuePrompt t={t} />
            )}
          </aside>
        </div>
      )}
    </div>
  );
}

// The xl side panel for the selected issue: header, note, resolution, its
// actions (built by the page, which owns them) and the thread.
function IssueSidePanel({
  t,
  selectedIssue,
  actions,
}: {
  t: Translator;
  selectedIssue: {
    id: string; title: string; posterPath: string | null; mediaType: string; status: string; issueType: string;
    scope: string; seasonNumber: number | null; episodeNumber: number | null; note: string | null; resolution: string | null;
    playbackContext: unknown; claimedBy: string | null; createdAt: Date;
    user: { name: string | null; email: string }; claimedUser: { name: string | null; email: string } | null;
  };
  actions: ReactNode;
}) {
  return (
    <div
      className="h-full flex flex-col overflow-hidden"
      style={{
        background: "var(--ds-bg-2)",
        border: "1px solid var(--ds-border)",
        borderRadius: 8,
      }}
    >
      <div
        className="flex-shrink-0 overflow-y-auto"
        style={{
          padding: 18,
          borderBottom: "1px solid var(--ds-border)",
        }}
      >
        <div className="flex items-start" style={{ gap: 14 }}>
          <div
            className="relative shrink-0 overflow-hidden"
            style={{
              width: 64,
              aspectRatio: "2 / 3",
              borderRadius: 4,
              background: "var(--ds-bg-3)",
            }}
          >
            {(() => {
              const poster = posterUrl(
                selectedIssue.posterPath,
                "w342",
              );
              return poster ? (
                <Image
                  src={poster}
                  alt={selectedIssue.title}
                  fill
                  className="object-cover"
                  sizes="64px"
                />
              ) : (
                <div
                  className="absolute inset-0 flex items-center justify-center"
                  style={{ color: "var(--ds-fg-subtle)" }}
                >
                  {selectedIssue.mediaType === "MOVIE" ? (
                    <Film style={{ width: 20, height: 20 }} />
                  ) : (
                    <Tv2 style={{ width: 20, height: 20 }} />
                  )}
                </div>
              );
            })()}
          </div>
          <div className="flex-1 min-w-0">
            <p
              className="font-semibold"
              style={{ fontSize: 14, color: "var(--ds-fg)", margin: 0 }}
            >
              {selectedIssue.title}
            </p>
            <div
              className="flex items-center flex-wrap"
              style={{ gap: 6, marginTop: 4 }}
            >
              <StatusChip t={t} status={selectedIssue.status} />
              <Chip>
                {issueTypeLabel(t, selectedIssue.issueType)}
              </Chip>
              {selectedIssue.mediaType === "TV" &&
                selectedIssue.scope !== "FULL" && (
                  <Chip>{scopeLabel(t, selectedIssue)}</Chip>
                )}
            </div>
            <ReportedByLine t={t} issue={selectedIssue} style={{ marginTop: 4, fontSize: 10.5, color: "var(--ds-fg-subtle)" }} />
            {selectedIssue.claimedBy && (
              <ClaimedByLine
                t={t}
                claimedUser={selectedIssue.claimedUser}
                style={{ marginTop: 2, fontSize: 10.5, color: "var(--ds-accent-text)" }}
              />
            )}
          </div>
        </div>
        {selectedIssue.note && (
          <p
            className="whitespace-pre-wrap"
            style={{
              marginTop: 12,
              padding: "8px 12px",
              borderRadius: 4,
              background: "var(--ds-bg-1)",
              borderLeft:
                "2px solid color-mix(in oklab, var(--ds-warning) 40%, transparent)",
              fontSize: 12,
              color: "var(--ds-fg-muted)",
            }}
          >
            {selectedIssue.note}
          </p>
        )}
        <IssuePlaybackContext value={selectedIssue.playbackContext} t={t} />
        {selectedIssue.resolution && (
          <IssueResolution
            t={t}
            resolution={selectedIssue.resolution}
            style={{ marginTop: 8, fontSize: 12, color: "color-mix(in oklab, var(--ds-success) 85%, var(--ds-fg))" }}
          />
        )}

        <div style={{ marginTop: 16 }}>
          {actions}
        </div>
      </div>
      <DesktopIssueThread key={selectedIssue.id} issueId={selectedIssue.id} />
    </div>
  );
}

// The side panel with nothing selected.
function SelectIssuePrompt({ t }: { t: Translator }) {
  return (
    <div
      className="h-full flex flex-col items-center justify-center text-center"
      style={{
        padding: 32,
        background: "var(--ds-bg-1)",
        border: "1px dashed var(--ds-border)",
        borderRadius: 8,
      }}
    >
      <MessageSquare
        style={{
          width: 28,
          height: 28,
          color: "var(--ds-fg-disabled)",
          marginBottom: 12,
        }}
      />
      <p
        className="ds-mono"
        style={{ fontSize: 12, color: "var(--ds-fg-subtle)" }}
      >
        {t("adminQueue.issues.selectPrompt")}
      </p>
    </div>
  );
}

function EmptyIssues({ title }: { title: string }) {
  return <EmptyState icon={MessageSquare} title={title} />;
}
