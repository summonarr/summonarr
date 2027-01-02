"use client";

// Admin → Never watched (guardrail 14d). Every library title — and every season
// of a show that HAS been watched — nobody has watched in this server's recorded
// history, biggest first. The report is computed on the server, filtered, sorted
// and paged there; this component only asks for a page, and checks it against
// its shape (never-watched-wire.ts) before rendering. Every date is a
// server-supplied ISO string formatted for the viewer, every "days" a server
// count — nothing here reads the clock while rendering (guardrail 16).
//
// Deleting is NOT this page's own: a selection goes through Library cleanup's
// dry run → confirm (the shared cleanup-delete flow), which re-judges every title
// live. Without Library cleanup switched on this page is a report and nothing more.

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { withBasePath } from "@/lib/base-path";
import { useLocale, useT } from "@/components/i18n/i18n-provider";
import { posterUrl } from "@/lib/tmdb-types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { StyledSelect } from "@/components/ui/styled-select";
import { Chip, EmptyState, FilterBar, SectionHeader, StatCard } from "@/components/ui/design";
import { Poster } from "@/components/admin/activity-ui";
import { HistoryPagination } from "@/components/admin/activity-history/pagination";
import { ReportTable } from "@/components/admin/report-table";
import { ArrowDown, ArrowUp, ArrowUpDown, EyeOff, Loader2, RefreshCw, Shield, ShieldOff, Trash2 } from "@/components/icons";
import {
  CleanupPlanPanel,
  CleanupResultPanel,
  arrSlugLabel,
  cleanupKeyOf,
  dayFormatter,
  formatBytesIn,
  useCleanupDelete,
} from "@/components/admin/cleanup-delete";
import { apiErrorText } from "@/lib/client/api-error";
import { fetchJson, LONG_RUN_TIMEOUT_MS, jsonInit } from "@/lib/client/fetch-json";
import { runReplaceFileJob } from "@/lib/client/replace-file-job";
import { jobRunCutShort } from "@/lib/client/library-sync";
import { arrFailureText, upstreamFailureText } from "@/lib/cleanup-error-text";
import { check } from "@/lib/validate";
import {
  isNeverWatchedState,
  lastValidPage,
  upstreamCheckCounts,
  upstreamChipKey,
  type NwLevel,
  type NwSortKey,
  type NwStateFilter,
} from "@/lib/never-watched";
import type { NwSeasonRow, NwTitleRow } from "@/lib/never-watched-report";
import { CLEANUP_MAX_ITEMS } from "@/lib/library-cleanup";
import { NwCheckResultWire, NwPageWire, type NwPage } from "@/components/admin/never-watched-wire";

type Page = NwPage;
type Selected = { tmdbId: number; mediaType: "MOVIE" | "TV"; title: string; sizeOnDisk: number | null };
type Day = (iso: string | null) => string;
type FormatBytes = (n: number | null) => string;
type Sort = { key: NwSortKey; dir: "asc" | "desc"; on: (key: NwSortKey) => void };

// The selection never grows past what one delete takes — the route's own cap,
// shared with Library cleanup's page so the three can't drift.
const MAX_SELECTION = CLEANUP_MAX_ITEMS;

// Literal key maps — the i18n dead-string check can't see a built key.
const STATE_KEYS = {
  neverWatched: "adminManage.neverWatched.state.neverWatched",
  noPlaysSince: "adminManage.neverWatched.state.noPlaysSince",
  possiblyWatched: "adminManage.neverWatched.state.possiblyWatched",
  unobservable: "adminManage.neverWatched.state.unobservable",
  watched: "adminManage.neverWatched.state.watched",
} as const;
const REASON_KEYS = {
  trackingOff: "adminManage.neverWatched.reason.trackingOff",
  sourceUntracked: "adminManage.neverWatched.reason.sourceUntracked",
  noHistory: "adminManage.neverWatched.reason.noHistory",
  addedUnknown: "adminManage.neverWatched.reason.addedUnknown",
} as const;
const HEALTH_KEYS = {
  ok: "adminManage.neverWatched.upstream.ok",
  okUnmeasured: "adminManage.neverWatched.upstream.okUnmeasured",
  unreliable: "adminManage.neverWatched.upstream.unreliable",
  failed: "adminManage.neverWatched.upstream.failed",
  incomplete: "adminManage.neverWatched.upstream.incomplete",
  stale: "adminManage.neverWatched.upstream.stale",
  never: "adminManage.neverWatched.upstream.never",
} as const;

// The upstream walk reads every server's whole watch history — longer than a
// reverse proxy holds a request (the guardrail-37a shape), so "Check now" runs
// it as a background job and polls. Counted, never timed (guardrail 16): ~30
// minutes of polls covers the refresh's 25-minute run budget.
const CHECK_POLL_MS = 3_000;
const CHECK_MAX_POLLS = 600;
const FILTER_KEYS: Record<NwStateFilter, string> = {
  never: "adminManage.neverWatched.filter.never",
  possible: "adminManage.neverWatched.filter.possible",
  unknown: "adminManage.neverWatched.filter.unknown",
  all: "adminManage.neverWatched.filter.all",
};

const panel: React.CSSProperties = {
  padding: 16,
  borderRadius: 10,
  border: "1px solid var(--ds-border)",
  background: "var(--ds-bg-1)",
};
const th: React.CSSProperties = { padding: "8px 10px", whiteSpace: "nowrap" };
const td: React.CSSProperties = { padding: "6px 10px" };
// Dates, counts and sizes never break mid-value.
const tdMono: React.CSSProperties = { ...td, fontSize: 12, whiteSpace: "nowrap" };

function bannerClass(tone: "warn" | "info") {
  return tone === "warn" ? "rounded-md bg-amber-500/15 text-amber-400" : "rounded-md bg-sky-500/15 text-sky-400";
}

function selectedOf(r: NwTitleRow): Selected {
  return { tmdbId: r.tmdbId, mediaType: r.mediaType, title: r.title, sizeOnDisk: r.sizeOnDisk };
}

export function NeverWatchedReport({ initialLevel, initialState }: { initialLevel: NwLevel; initialState: NwStateFilter }) {
  const t = useT();
  const locale = useLocale();
  const day = useMemo(() => dayFormatter(locale), [locale]);
  const formatBytes = useCallback((n: number | null) => formatBytesIn(n, locale), [locale]);
  const num = useMemo(() => new Intl.NumberFormat(locale), [locale]);

  const [level, setLevel] = useState<NwLevel>(initialLevel);
  const [stateFilter, setStateFilter] = useState<NwStateFilter>(initialState);
  const [type, setType] = useState<"all" | "movie" | "tv">("all");
  const [query, setQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [eligibleOnly, setEligibleOnly] = useState(false);
  const [sortBy, setSortBy] = useState<NwSortKey>("size");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(50);
  const [data, setData] = useState<Page | null>(null);
  const [loading, setLoading] = useState(true);
  // A load's failure and an action's (Protect, Check now) are kept apart: a
  // reload clears only its own, so it never wipes an action's failure before
  // the admin has read it — and an action never hides a failed load.
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [selected, setSelected] = useState<Map<string, Selected>>(new Map());
  // One entry per Protect/Unprotect in flight. A single key let a second row's
  // click re-enable the first row's button mid-request, and the first one's
  // finish re-enable the second's — a re-click then sent a duplicate POST or
  // flipped the title back.
  const [busyKeys, setBusyKeys] = useState<Set<string>>(() => new Set());
  const [checking, setChecking] = useState(false);
  const [checkNote, setCheckNote] = useState("");
  const loadSeq = useRef(0);
  // The report read in flight: a newer one (or unmount) cancels it.
  const loadAbort = useRef<AbortController | null>(null);
  const freshNext = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      loadAbort.current?.abort();
    };
  }, []);

  // Debounce the search box: a keystroke is not a whole-report request.
  useEffect(() => {
    const id = setTimeout(() => {
      setAppliedQuery(query.trim());
      setPage(1);
    }, 300);
    return () => clearTimeout(id);
  }, [query]);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    loadAbort.current?.abort();
    const ac = new AbortController();
    loadAbort.current = ac;
    setLoading(true);
    setLoadError("");
    const params = new URLSearchParams({
      level, state: stateFilter, sortBy: effectiveSort(level, sortBy), sortDir, page: String(page), limit: String(limit),
    });
    if (appliedQuery) params.set("q", appliedQuery);
    // The type filter and "deletable now only" are Titles-only controls; the
    // Seasons tab hides them, so it must not send them either (the server
    // ignores them there too — parseNwQuery).
    if (level === "title") {
      params.set("type", type);
      if (eligibleOnly) params.set("eligible", "1");
    }
    if (freshNext.current) {
      params.set("fresh", "1");
      freshNext.current = false;
    }
    // The first build of the report reads the whole library: no client-side timeout.
    const res = await fetchJson(withBasePath(`/api/admin/never-watched?${params}`), {
      schema: NwPageWire,
      signal: ac.signal,
      timeoutMs: LONG_RUN_TIMEOUT_MS,
      fallbackError: t("adminManage.neverWatched.error.load"),
    });
    if (seq !== loadSeq.current || (!res.ok && res.kind === "aborted")) return;
    setLoading(false);
    if (!res.ok) {
      setLoadError(res.kind === "network" ? t("adminManage.neverWatched.error.loadNetwork") : res.error);
      return;
    }
    const next = res.data;
    // A delete or protect shrank the list under the page on screen: step
    // back to the last page that holds rows (the page change reloads it)
    // rather than showing "Nothing matches" over a "51–50 of 50" pager.
    const last = lastValidPage(next.total, limit);
    if (next.rows.length === 0 && next.total > 0 && page > last) {
      setPage(last);
      return;
    }
    setData(next);
  }, [level, stateFilter, type, sortBy, sortDir, page, limit, appliedQuery, eligibleOnly, t]);

  useEffect(() => {
    void load();
  }, [load]);

  // Tab + state are shareable; the rest is per-visit. `searchParams` is a
  // dependency because the nav's bare link strips the query under a page that
  // stays mounted: its view still applies, so it goes back into the URL.
  const searchParams = useSearchParams();
  useEffect(() => {
    const qs = new URLSearchParams();
    if (level !== "title") qs.set("level", level);
    if (stateFilter !== "never") qs.set("state", stateFilter);
    const s = qs.toString();
    window.history.replaceState(null, "", s ? `?${s}` : window.location.pathname);
  }, [level, stateFilter, searchParams]);

  // A reload after a slow action (the upstream check, a protect, a delete) runs
  // the loader of the view on screen WHEN IT FINISHES, never the one captured
  // at click time: that would fetch the old tab/page/filters with a newer
  // loadSeq and paint them over the load the admin's later change made (the
  // arr-download-history `loadRef` pattern).
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  }, [load]);

  const reload = useCallback(async (fresh = false) => {
    freshNext.current = fresh;
    await loadRef.current();
  }, []);

  const del = useCleanupDelete({
    items: () => [...selected.values()].map((s) => ({ tmdbId: s.tmdbId, mediaType: s.mediaType })),
    onDeleted: async () => {
      setSelected(new Map());
      await reload(true);
    },
  });

  function sortOn(key: NwSortKey) {
    if (effectiveSort(level, sortBy) === key) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    else {
      setSortBy(key);
      setSortDir(key === "title" ? "asc" : "desc");
    }
    setPage(1);
  }

  function toggle(r: NwTitleRow) {
    del.clearPlan();
    const k = cleanupKeyOf(r);
    setSelected((prev) => {
      const next = new Map(prev);
      if (next.has(k)) next.delete(k);
      else if (next.size < MAX_SELECTION) next.set(k, selectedOf(r));
      return next;
    });
  }

  function clearSelection() {
    del.clearPlan();
    setSelected(new Map());
  }

  // Rows are rendered by their own kind, never cast by the `level` state: a tab
  // switch updates `level` at once while `data` still holds the other tab's
  // rows until the new page lands (or for good, if that fetch fails).
  const titleRows = (data?.rows ?? []).filter((r): r is NwTitleRow => r.kind === "title");
  const seasonRows = (data?.rows ?? []).filter((r): r is NwSeasonRow => r.kind === "season");
  const levelRows: ReadonlyArray<NwTitleRow | NwSeasonRow> = level === "title" ? titleRows : seasonRows;
  // Rows on hand belong to the other tab: say nothing about this one yet.
  const otherLevelRows = levelRows.length === 0 && (data?.rows.length ?? 0) > 0;
  const selectableOnPage = titleRows.filter((r) => r.eligible);
  // Every selectable row on the page is ticked: the header box shows it, and a click clears them.
  const allOnPage = selectableOnPage.length > 0 && selectableOnPage.every((r) => selected.has(cleanupKeyOf(r)));

  function toggleAllOnPage() {
    del.clearPlan();
    setSelected((prev) => {
      const next = new Map(prev);
      for (const r of selectableOnPage) {
        const k = cleanupKeyOf(r);
        if (allOnPage) next.delete(k);
        else if (next.size < MAX_SELECTION) next.set(k, selectedOf(r));
      }
      return next;
    });
  }

  async function setProtected(r: NwTitleRow, on: boolean) {
    const k = cleanupKeyOf(r);
    setBusyKeys((prev) => new Set(prev).add(k));
    setActionError("");
    try {
      const fallbackError = on ? t("adminManage.cleanup.error.protect") : t("adminManage.cleanup.error.unprotect");
      const res = on
        ? await fetchJson(withBasePath("/api/admin/cleanup/protect"), {
            init: jsonInit("POST", { tmdbId: r.tmdbId, mediaType: r.mediaType, title: r.title.slice(0, 500) }),
            fallbackError,
          })
        : await fetchJson(withBasePath(`/api/admin/cleanup/protect?tmdbId=${r.tmdbId}&mediaType=${r.mediaType}`), {
            init: { method: "DELETE" },
            fallbackError,
          });
      if (!res.ok) {
        setActionError(res.kind === "network" || res.kind === "timeout" ? t("adminManage.cleanup.error.network") : res.error);
        return;
      }
      del.clearPlan();
      setSelected((prev) => {
        const next = new Map(prev);
        next.delete(k);
        return next;
      });
      await reload();
    } finally {
      // Only this row's entry: another row's request may still be running.
      setBusyKeys((prev) => {
        const next = new Set(prev);
        next.delete(k);
        return next;
      });
    }
  }

  async function checkUpstream() {
    setChecking(true);
    setCheckNote("");
    setActionError("");
    try {
      const answer = await runReplaceFileJob(fetch, withBasePath("/api/admin/never-watched/refresh"), {}, {
        intervalMs: CHECK_POLL_MS,
        maxPolls: CHECK_MAX_POLLS,
        isAlive: () => mounted.current,
      });
      if (!answer) return;
      if (answer.status === 0) {
        // No answer came (out of polls, or the polls kept failing): the walk
        // may still be running on the server — never call that a failure.
        setCheckNote(t("adminManage.neverWatched.checkStillRunning"));
        return;
      }
      if (answer.status < 200 || answer.status >= 300) {
        setActionError(apiErrorText(answer.data, t("adminManage.neverWatched.error.check")));
        return;
      }
      // A walk that lost its lock answers 200 with whatever it had read.
      if (jobRunCutShort(answer.data)) {
        setActionError(t("adminManage.neverWatched.checkStopped"));
        return;
      }
      const result = check(NwCheckResultWire, answer.data);
      if (!result.ok) {
        setActionError(t("adminManage.neverWatched.error.check"));
        return;
      }
      const { unread, unhealthy } = upstreamCheckCounts(result.value.servers ?? []);
      const base = unread > 0 ? t("adminManage.neverWatched.checkedSomeFailed", { count: unread }) : t("adminManage.neverWatched.checked");
      setCheckNote(unhealthy > 0 ? `${base} ${t("adminManage.neverWatched.checkedSomeUnhealthy", { count: unhealthy })}` : base);
      await reload(true);
    } catch {
      setActionError(t("adminManage.neverWatched.error.checkNetwork"));
    } finally {
      setChecking(false);
    }
  }

  if (loading && !data) {
    return (
      <div className="flex items-center gap-2" style={{ color: "var(--ds-fg-subtle)", fontSize: 13 }}>
        <Loader2 className="animate-spin" style={{ width: 14, height: 14 }} /> {t("adminManage.neverWatched.loading")}
      </div>
    );
  }
  if (!data) {
    // A failed FIRST load hides every control that would reload (filters,
    // pager, the arr Retry), so this one is the way back without a page reload.
    return (
      <div className="flex flex-col items-start gap-2">
        <p role="alert" style={{ color: "var(--ds-danger)", fontSize: 13, margin: 0 }}>{loadError || t("adminManage.neverWatched.error.load")}</p>
        <Button size="xs" variant="outline" onClick={() => void reload()} disabled={loading}>
          {loading ? <Loader2 className="animate-spin" /> : <RefreshCw />}
          {t("adminManage.common.retry")}
        </Button>
      </div>
    );
  }

  const totalPages = Math.max(1, Math.ceil(data.total / limit));
  const selectedList = [...selected.values()];
  const selectedBytes = selectedList.reduce((n, s) => n + (s.sizeOnDisk ?? 0), 0);
  // Only a server that holds titles can hold one back (upstreamUnchecked is per
  // holder): a de-registered or emptied server stays listed below but is never
  // named here, where nothing the admin does could clear it.
  const unchecked = data.coverage.filter((c) => c.holds && c.upstream.health !== "ok");
  const sort: Sort = { key: effectiveSort(level, sortBy), dir: sortDir, on: sortOn };
  // Each distinct failure once, the latest action's first.
  const alerts = [...new Set([actionError, loadError, del.error].filter(Boolean))];
  const empty = emptyStateKeys(data);
  const resetPage = <T,>(set: (v: T) => void) => (v: T) => {
    set(v);
    setPage(1);
  };

  return (
    <div className="flex flex-col gap-6">
      <NwStatCards data={data} num={num} formatBytes={formatBytes} />
      <CoverageSection data={data} day={day} checking={checking} checkNote={checkNote} onCheck={() => void checkUpstream()} />
      <NwBanners data={data} unchecked={unchecked} loading={loading} onRetry={() => void reload(true)} />

      {/* ── tabs + filters ─────────────────────────────────────────────── */}
      <div className="flex flex-col gap-2">
        <FilterBar<NwLevel>
          className="mb-0"
          segments={[
            { value: "title", label: t("adminManage.neverWatched.tab.titles") },
            { value: "season", label: t("adminManage.neverWatched.tab.seasons") },
          ]}
          active={level}
          onChange={resetPage(setLevel)}
        />
        <NwFilterRow
          level={level}
          cleanupEnabled={data.cleanupEnabled}
          stateFilter={stateFilter}
          onStateFilter={resetPage(setStateFilter)}
          type={type}
          onType={resetPage(setType)}
          eligibleOnly={eligibleOnly}
          onEligibleOnly={resetPage(setEligibleOnly)}
          query={query}
          onQuery={setQuery}
          loading={loading}
        >
          {data.cleanupEnabled && level === "title" && (
            <Button size="sm" variant="destructive" onClick={() => void del.dryRun()} disabled={selected.size === 0 || del.planning || del.executing}>
              {del.planning ? <Loader2 className="animate-spin" /> : <Trash2 />}
              {selected.size > 0
                ? t("adminManage.cleanup.deleteSelectedSize", { count: selected.size, size: formatBytes(selectedBytes) })
                : t("adminManage.cleanup.deleteSelected", { count: 0 })}
            </Button>
          )}
          {/* A ticked title a reload took off the list has no box left to untick. */}
          {data.cleanupEnabled && level === "title" && selected.size > 0 && (
            <Button size="sm" variant="ghost" onClick={clearSelection} disabled={del.planning || del.executing}>
              {t("adminArr.missingBulk.clear")}
            </Button>
          )}
        </NwFilterRow>
      </div>

      {alerts.map((message) => (
        <p key={message} role="alert" style={{ fontSize: 13, color: "var(--ds-danger)", margin: 0 }}>{message}</p>
      ))}
      {data.cleanupEnabled && selected.size >= MAX_SELECTION && (
        <p style={{ fontSize: 12, color: "var(--ds-fg-subtle)", margin: 0 }}>{t("adminManage.cleanup.selectionFull", { max: MAX_SELECTION })}</p>
      )}

      <CleanupPlanPanel del={del} formatBytes={formatBytes} />
      <CleanupResultPanel result={del.result} />

      {/* ── table ──────────────────────────────────────────────────────── */}
      {levelRows.length === 0 && (loading || otherLevelRows) ? (
        loading ? (
          <div className="flex items-center gap-2" style={{ color: "var(--ds-fg-subtle)", fontSize: 13 }}>
            <Loader2 className="animate-spin" style={{ width: 14, height: 14 }} /> {t("adminManage.neverWatched.loading")}
          </div>
        ) : null
      ) : levelRows.length === 0 ? (
        <EmptyState icon={EyeOff} title={t(empty.title)} description={t(empty.description)} />
      ) : level === "title" ? (
        <TitleTable
          titleRows={titleRows}
          cleanupEnabled={data.cleanupEnabled}
          sort={sort}
          allOnPage={allOnPage}
          canSelectAll={selectableOnPage.length > 0}
          onToggleAll={toggleAllOnPage}
          isSelected={(r) => selected.has(cleanupKeyOf(r))}
          selectionFull={selected.size >= MAX_SELECTION}
          onToggle={toggle}
          isBusy={(r) => busyKeys.has(cleanupKeyOf(r))}
          onProtect={(r, on) => void setProtected(r, on)}
          day={day}
          formatBytes={formatBytes}
        />
      ) : (
        <SeasonTable seasonRows={seasonRows} sort={sort} day={day} formatBytes={formatBytes} />
      )}

      {data.total > 0 && !otherLevelRows && (
        <HistoryPagination
          page={page}
          setPage={(p) => setPage(Math.min(Math.max(1, p), totalPages))}
          limit={limit}
          setLimit={resetPage(setLimit)}
          total={data.total}
          totalPages={totalPages}
        />
      )}

      <p style={{ fontSize: 12, color: "var(--ds-fg-subtle)", margin: 0 }}>
        {t("adminManage.neverWatched.footnote")}
        {data.sizesAsOf ? ` ${t("adminManage.neverWatched.sizesAsOf", { date: day(data.sizesAsOf) })}` : ""}
      </p>
    </div>
  );
}

// The sort the server applies: a season has no Added column, so "added" sorts
// it on its window start — the Since column (parseNwQuery maps it the same way).
function effectiveSort(level: NwLevel, sortBy: NwSortKey): NwSortKey {
  return level === "season" && sortBy === "added" ? "since" : sortBy;
}

// Why nothing is listed: recording is off, nothing has been recorded yet, or
// nothing matches.
function emptyStateKeys(data: Page): { title: string; description: string } {
  if (!data.trackingOn) {
    return { title: "adminManage.neverWatched.empty.trackingOffTitle", description: "adminManage.neverWatched.empty.trackingOffDescription" };
  }
  if (data.historyStart === null) {
    return { title: "adminManage.neverWatched.empty.noHistoryTitle", description: "adminManage.neverWatched.empty.noHistoryDescription" };
  }
  return { title: "adminManage.neverWatched.empty.title", description: "adminManage.neverWatched.empty.description" };
}

function NwStatCards({ data, num, formatBytes }: { data: Page; num: Intl.NumberFormat; formatBytes: FormatBytes }) {
  const t = useT();
  return (
    <div className="grid gap-3" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))" }}>
      <StatCard
        label={t("adminManage.neverWatched.stat.titles")}
        value={num.format(data.totals.never.titles)}
        hint={t("adminManage.neverWatched.stat.titlesHint", { size: formatBytes(data.totals.never.bytes), count: data.totals.never.unsized })}
      />
      <StatCard
        label={t("adminManage.neverWatched.stat.seasons")}
        value={num.format(data.totals.seasons.count)}
        hint={t("adminManage.neverWatched.stat.seasonsHint", { size: formatBytes(data.totals.seasons.bytes) })}
      />
      <StatCard
        label={t("adminManage.neverWatched.stat.eligible")}
        value={data.cleanupEnabled ? num.format(data.totals.eligible.titles) : "—"}
        hint={data.cleanupEnabled
          ? t("adminManage.neverWatched.stat.eligibleHint", { size: formatBytes(data.totals.eligible.bytes) })
          : t("adminManage.neverWatched.stat.eligibleOff")}
      />
      <StatCard
        label={t("adminManage.neverWatched.stat.unknown")}
        value={num.format(data.totals.unknown + data.totals.possible)}
        hint={t("adminManage.neverWatched.stat.unknownHint", { unknown: data.totals.unknown, possible: data.totals.possible })}
      />
    </div>
  );
}

// ── how far the claim can be trusted, per server ────────────────────────────
function CoverageSection({ data, day, checking, checkNote, onCheck }: {
  data: Page;
  day: Day;
  checking: boolean;
  checkNote: string;
  onCheck: () => void;
}) {
  const t = useT();
  return (
    <section className="flex flex-col gap-2" style={panel} aria-labelledby="nw-coverage">
      <div id="nw-coverage" className="-mb-3">
        <SectionHeader
          title={t("adminManage.neverWatched.coverage.title")}
          right={
            <Button size="sm" variant="outline" onClick={onCheck} disabled={checking}>
              {checking ? <Loader2 className="animate-spin" /> : <RefreshCw />}
              {t("adminManage.neverWatched.coverage.checkNow")}
            </Button>
          }
        />
      </div>
      <p style={{ fontSize: 12, color: "var(--ds-fg-subtle)", margin: 0 }}>{t("adminManage.neverWatched.coverage.help")}</p>
      {data.coverage.length === 0 ? (
        <p style={{ fontSize: 13, color: "var(--ds-fg-muted)", margin: 0 }}>{t("adminManage.neverWatched.coverage.none")}</p>
      ) : (
        <ul className="flex flex-col gap-1" style={{ margin: 0, padding: 0, listStyle: "none", fontSize: 13 }}>
          {data.coverage.map((c) => {
            const u = c.upstream;
            const chip = upstreamChipKey(u);
            const pct = u.samples > 0 ? Math.round((u.agreed / u.samples) * 100) : null;
            return (
              <li key={c.server} className="flex flex-wrap items-center gap-x-3 gap-y-1" style={{ color: "var(--ds-fg)" }}>
                <span className="ds-mono" style={{ minWidth: 120, fontWeight: 600 }}>{c.server}</span>
                <span style={{ color: "var(--ds-fg-muted)" }}>
                  {!c.tracked
                    ? t("adminManage.neverWatched.coverage.untracked")
                    : c.since
                      ? t("adminManage.neverWatched.coverage.since", { date: day(c.since) })
                      : t("adminManage.neverWatched.coverage.noHistory")}
                </span>
                <Chip tone={u.health === "ok" ? "approved" : u.health === "never" ? "neutral" : "declined"}>
                  {t(HEALTH_KEYS[chip], {
                    date: day(u.fetchedAt),
                    pct: pct ?? 0,
                    agreed: u.agreed,
                    samples: u.samples,
                  })}
                </Chip>
                {u.health === "failed" && u.error ? (
                  <span style={{ fontSize: 12, color: "var(--ds-fg-subtle)" }}>{upstreamFailureText(t, u)}</span>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {checkNote && <p role="status" style={{ fontSize: 12, color: "var(--ds-fg-muted)", margin: 0 }}>{checkNote}</p>}
    </section>
  );
}

// What limits the report right now: recording off, unplaced plays, unchecked
// servers, Radarr/Sonarr that couldn't be listed, cleanup off.
function NwBanners({ data, unchecked, loading, onRetry }: {
  data: Page;
  unchecked: ReadonlyArray<{ server: string }>;
  loading: boolean;
  onRetry: () => void;
}) {
  const t = useT();
  return (
    <>
      {!data.trackingOn && (
        <p role="status" className={bannerClass("warn")} style={{ padding: "8px 12px", fontSize: 13, margin: 0 }}>
          {t("adminManage.neverWatched.banner.trackingOff")}
        </p>
      )}
      {data.unplacedPlays > 0 && (
        <p role="status" className={bannerClass("info")} style={{ padding: "8px 12px", fontSize: 13, margin: 0 }}>
          {t("adminManage.neverWatched.banner.unplaced", { count: data.unplacedPlays })}
        </p>
      )}
      {data.cleanupEnabled && data.requireUpstreamCheck && unchecked.length > 0 && (
        <p role="status" className={bannerClass("warn")} style={{ padding: "8px 12px", fontSize: 13, margin: 0 }}>
          {t("adminManage.neverWatched.banner.unchecked", { list: unchecked.map((c) => c.server).join(", ") })}
        </p>
      )}
      {data.arrErrors.length > 0 && (
        <div role="status" className={`${bannerClass("warn")} flex flex-wrap items-center gap-2`} style={{ padding: "8px 12px", fontSize: 13 }}>
          <span className="flex-1">
            {t("adminManage.cleanup.arrErrorsList", { list: data.arrErrors.map((e) => arrFailureText(t, arrSlugLabel(e.service, e.instance), e)).join("; ") })}
          </span>
          {/* Re-lists Radarr/Sonarr now instead of waiting out the shared cache. */}
          <Button size="xs" variant="outline" onClick={onRetry} disabled={loading}>
            {loading ? <Loader2 className="animate-spin" /> : <RefreshCw />}
            {t("adminManage.common.retry")}
          </Button>
        </div>
      )}
      {!data.cleanupEnabled && (
        <p role="status" className={bannerClass("info")} style={{ padding: "8px 12px", fontSize: 13, margin: 0 }}>
          {t("adminManage.neverWatched.banner.cleanupOff")}
        </p>
      )}
    </>
  );
}

// The state filter, the Titles-only type and "deletable now" filters, the
// search box, and the page's action (the delete button) at the end.
function NwFilterRow({
  level, cleanupEnabled, stateFilter, onStateFilter, type, onType, eligibleOnly, onEligibleOnly, query, onQuery, loading, children,
}: {
  level: NwLevel;
  cleanupEnabled: boolean;
  stateFilter: NwStateFilter;
  onStateFilter: (v: NwStateFilter) => void;
  type: "all" | "movie" | "tv";
  onType: (v: "all" | "movie" | "tv") => void;
  eligibleOnly: boolean;
  onEligibleOnly: (v: boolean) => void;
  query: string;
  onQuery: (v: string) => void;
  loading: boolean;
  children: ReactNode;
}) {
  const t = useT();
  return (
    <div className="flex flex-wrap items-center gap-2" style={{ fontSize: 13 }}>
      <StyledSelect
        compact
        className="w-auto"
        value={stateFilter}
        onChange={(e) => onStateFilter(e.target.value as NwStateFilter)}
        aria-label={t("adminManage.neverWatched.filter.state")}
      >
        {(Object.keys(FILTER_KEYS) as NwStateFilter[]).map((f) => (
          <option key={f} value={f}>{t(FILTER_KEYS[f])}</option>
        ))}
      </StyledSelect>
      {level === "title" && (
        <StyledSelect
          compact
          className="w-auto"
          value={type}
          onChange={(e) => onType(e.target.value as typeof type)}
          aria-label={t("adminManage.cleanup.filter.mediaType")}
        >
          <option value="all">{t("adminManage.cleanup.filter.moviesAndTv")}</option>
          <option value="movie">{t("nav.movies")}</option>
          <option value="tv">{t("adminManage.cleanup.tv")}</option>
        </StyledSelect>
      )}
      {level === "title" && cleanupEnabled && (
        <label className="inline-flex items-center gap-1.5" style={{ color: "var(--ds-fg)" }}>
          <input type="checkbox" checked={eligibleOnly} onChange={(e) => onEligibleOnly(e.target.checked)} />
          {t("adminManage.neverWatched.filter.eligibleOnly")}
        </label>
      )}
      <Input
        value={query}
        onChange={(e) => onQuery(e.target.value.slice(0, 100))}
        placeholder={t("adminManage.cleanup.filter.titlePlaceholder")}
        aria-label={t("adminManage.cleanup.filter.title")}
        className="w-[200px]"
      />
      {loading && <Loader2 className="animate-spin" style={{ width: 14, height: 14, color: "var(--ds-fg-subtle)" }} />}
      <div className="flex-1" />
      {children}
    </div>
  );
}

function SortHead({ k, label, align, sort }: { k: NwSortKey; label: string; align?: "right"; sort: Sort }) {
  const active = sort.key === k;
  const Icon = !active ? ArrowUpDown : sort.dir === "asc" ? ArrowUp : ArrowDown;
  return (
    <th style={{ ...th, textAlign: align ?? "left" }} aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}>
      <button
        type="button"
        onClick={() => sort.on(k)}
        className="inline-flex items-center gap-1 hover:text-zinc-100"
        style={{ font: "inherit", color: active ? "var(--ds-fg)" : "inherit" }}
      >
        {label}
        <Icon style={{ width: 11, height: 11, opacity: active ? 1 : 0.5 }} />
      </button>
    </th>
  );
}

function TitleTable({
  titleRows, cleanupEnabled, sort, allOnPage, canSelectAll, onToggleAll, isSelected, selectionFull, onToggle, isBusy, onProtect, day, formatBytes,
}: {
  titleRows: readonly NwTitleRow[];
  cleanupEnabled: boolean;
  sort: Sort;
  allOnPage: boolean;
  canSelectAll: boolean;
  onToggleAll: () => void;
  isSelected: (r: NwTitleRow) => boolean;
  /** The selection is at its cap: an unticked row can't be added. */
  selectionFull: boolean;
  onToggle: (r: NwTitleRow) => void;
  isBusy: (r: NwTitleRow) => boolean;
  onProtect: (r: NwTitleRow, on: boolean) => void;
  day: Day;
  formatBytes: FormatBytes;
}) {
  const t = useT();
  return (
    <ReportTable
      head={
        <>
          {cleanupEnabled && (
            <th style={{ ...th, width: 32 }}>
              <input
                type="checkbox"
                aria-label={t("adminManage.cleanup.selectAll")}
                checked={allOnPage}
                onChange={onToggleAll}
                disabled={!canSelectAll}
              />
            </th>
          )}
          <SortHead k="title" label={t("adminManage.cleanup.col.title")} sort={sort} />
          <th style={th}>{t("adminManage.cleanup.col.on")}</th>
          <SortHead k="added" label={t("adminManage.cleanup.col.added")} sort={sort} />
          <SortHead k="since" label={t("adminManage.neverWatched.col.since")} sort={sort} />
          <SortHead k="days" label={t("adminManage.neverWatched.col.days")} align="right" sort={sort} />
          <SortHead k="size" label={t("adminManage.cleanup.col.size")} align="right" sort={sort} />
          <th style={th}>{t("adminManage.neverWatched.col.status")}</th>
          {cleanupEnabled && <th style={th} />}
        </>
      }
    >
      {titleRows.map((r) => (
        <TitleRow
          key={cleanupKeyOf(r)}
          r={r}
          cleanupEnabled={cleanupEnabled}
          checked={isSelected(r)}
          capped={selectionFull && !isSelected(r)}
          onToggle={() => onToggle(r)}
          busy={isBusy(r)}
          onProtect={(on) => onProtect(r, on)}
          day={day}
          formatBytes={formatBytes}
        />
      ))}
    </ReportTable>
  );
}

function SeasonTable({ seasonRows, sort, day, formatBytes }: { seasonRows: readonly NwSeasonRow[]; sort: Sort; day: Day; formatBytes: FormatBytes }) {
  const t = useT();
  return (
    <ReportTable
      head={
        <>
          <SortHead k="title" label={t("adminManage.neverWatched.col.season")} sort={sort} />
          <th style={th}>{t("adminManage.cleanup.col.on")}</th>
          <th style={{ ...th, textAlign: "right" }}>{t("adminManage.neverWatched.col.episodes")}</th>
          <SortHead k="since" label={t("adminManage.neverWatched.col.since")} sort={sort} />
          <SortHead k="days" label={t("adminManage.neverWatched.col.days")} align="right" sort={sort} />
          <SortHead k="size" label={t("adminManage.cleanup.col.size")} align="right" sort={sort} />
          <th style={th}>{t("adminManage.neverWatched.col.status")}</th>
        </>
      }
    >
      {seasonRows.map((r) => (
        <SeasonRow key={`${r.tmdbId}:${r.seasonNumber}`} r={r} day={day} formatBytes={formatBytes} />
      ))}
    </ReportTable>
  );
}

function StateChips({ r }: { r: NwTitleRow | NwSeasonRow }) {
  const t = useT();
  const never = isNeverWatchedState(r.state);
  // Both "never" states read "Never watched"; the since column says whether the
  // title predates recording, and the tooltip spells the state out.
  return (
    <Chip
      tone={never ? "accent" : r.state === "possiblyWatched" ? "pending" : "neutral"}
      className="whitespace-nowrap"
      title={t(STATE_KEYS[r.state])}
    >
      {t(never ? STATE_KEYS.neverWatched : STATE_KEYS[r.state])}
    </Chip>
  );
}

function SinceCell({ r, day }: { r: NwTitleRow | NwSeasonRow; day: Day }) {
  const t = useT();
  if (r.state === "unobservable") {
    return (
      <span style={{ fontSize: 12, color: "var(--ds-fg-muted)" }}>
        {r.reason ? t(REASON_KEYS[r.reason], { list: r.reasonServers.join(", ") }) : "—"}
      </span>
    );
  }
  return (
    <div>
      <div className="ds-mono" style={{ fontSize: 12, whiteSpace: "nowrap" }}>{day(r.windowStart)}</div>
      {!r.fullyObserved && r.kind === "title" && r.shelfStart ? (
        <div style={{ fontSize: 11, color: "var(--ds-fg-subtle)" }}>{t("adminManage.neverWatched.onShelfSince", { date: day(r.shelfStart) })}</div>
      ) : null}
      {r.kind === "title" && r.state === "possiblyWatched" ? (
        <div style={{ fontSize: 11, color: "var(--ds-fg-subtle)" }}>
          {t("adminManage.neverWatched.softPlays", { count: r.softPlays, list: r.softServers.join(", ") })}
        </div>
      ) : null}
    </div>
  );
}

// A row's first cell: the poster, the title linking to its page, and what goes under it.
function PosterTitleCell({ posterPath, title, href, children }: { posterPath: string | null; title: string; href: string; children: ReactNode }) {
  return (
    <td style={td}>
      <div className="flex items-center gap-2">
        <Poster src={posterUrl(posterPath)} letter={(title[0] ?? "?").toUpperCase()} w={26} h={39} radius={3} />
        <div>
          <Link href={href} className="hover:underline" style={{ fontWeight: 500, color: "var(--ds-fg)" }}>
            {title}
          </Link>
          {children}
        </div>
      </div>
    </td>
  );
}

function TitleRow({
  r, cleanupEnabled, checked, capped, onToggle, busy, onProtect, day, formatBytes,
}: {
  r: NwTitleRow;
  cleanupEnabled: boolean;
  checked: boolean;
  /** Unticked while the selection is full: nothing more can be added. */
  capped: boolean;
  onToggle: () => void;
  busy: boolean;
  onProtect: (on: boolean) => void;
  day: Day;
  formatBytes: FormatBytes;
}) {
  const t = useT();
  const href = r.mediaType === "MOVIE" ? `/movie/${r.tmdbId}` : `/tv/${r.tmdbId}`;
  const never = isNeverWatchedState(r.state);
  const noRule = cleanupEnabled && never && r.cleanup.matched.length === 0;
  return (
    <tr className="hover:bg-zinc-800/20 transition-colors" style={{ borderTop: "1px solid var(--ds-border)" }}>
      {cleanupEnabled && (
        <td style={td}>
          <input
            type="checkbox"
            aria-label={t("adminManage.cleanup.select", { title: r.title })}
            checked={checked}
            // A ticked title can stop being deletable on a reload: it must still untick.
            disabled={(!r.eligible && !checked) || capped}
            title={r.eligible ? (capped ? t("adminManage.cleanup.selectionFull", { max: MAX_SELECTION }) : undefined) : t("adminManage.neverWatched.notEligible")}
            onChange={onToggle}
          />
        </td>
      )}
      <PosterTitleCell posterPath={r.posterPath} title={r.title} href={href}>
        {r.year ? <span style={{ color: "var(--ds-fg-subtle)" }}> ({r.year})</span> : null}
        <div style={{ fontSize: 11, color: "var(--ds-fg-subtle)" }}>
          {r.mediaType === "MOVIE" ? t("adminManage.cleanup.movie") : t("adminManage.cleanup.tv")}
        </div>
      </PosterTitleCell>
      <td style={{ ...td, fontSize: 11, color: "var(--ds-fg-muted)" }}>
        <div>{r.servers.join(", ")}</div>
        <div style={{ color: "var(--ds-fg-subtle)" }}>
          {r.arr.length > 0 ? r.arr.map((a) => arrSlugLabel(a.service, a.instance)).join(", ") : t("adminManage.cleanup.notInArr")}
        </div>
      </td>
      <td className="ds-mono" style={tdMono}>{day(r.shelfStart ?? r.addedAt)}</td>
      <td style={td}><SinceCell r={r} day={day} /></td>
      <td className="ds-mono" style={{ ...tdMono, textAlign: "right" }}>{r.days ?? "—"}</td>
      <td className="ds-mono" style={{ ...tdMono, textAlign: "right" }}>{formatBytes(r.sizeOnDisk)}</td>
      <td style={td}>
        <div className="flex flex-wrap gap-1">
          <StateChips r={r} />
          {r.eligible && <Chip tone="approved">{t("adminManage.neverWatched.eligible")}</Chip>}
          {noRule && <Chip>{t("adminManage.neverWatched.noRule")}</Chip>}
          {cleanupEnabled && r.cleanup.excludedBy.map((x) => (
            <span key={x} className="rounded bg-sky-500/15 text-sky-400" style={{ padding: "1px 6px", fontSize: 11 }}>
              {t(`adminManage.cleanup.exclusionLabel.${x}`)}
            </span>
          ))}
        </div>
      </td>
      {cleanupEnabled && (
        <td style={{ ...td, textAlign: "right" }}>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => onProtect(!r.protected)}
            disabled={busy}
            aria-label={r.protected ? t("adminManage.cleanup.unprotectTitle", { title: r.title }) : t("adminManage.cleanup.protectTitle", { title: r.title })}
          >
            {busy ? <Loader2 className="animate-spin" /> : r.protected ? <ShieldOff /> : <Shield />}
            {r.protected ? t("adminManage.cleanup.unprotect") : t("adminManage.cleanup.protect")}
          </Button>
        </td>
      )}
    </tr>
  );
}

function SeasonRow({ r, day, formatBytes }: { r: NwSeasonRow; day: Day; formatBytes: FormatBytes }) {
  const t = useT();
  return (
    <tr className="hover:bg-zinc-800/20 transition-colors" style={{ borderTop: "1px solid var(--ds-border)" }}>
      <PosterTitleCell posterPath={r.posterPath} title={r.title} href={`/tv/${r.tmdbId}`}>
        <div style={{ fontSize: 11, color: "var(--ds-fg-subtle)" }}>{t("adminManage.neverWatched.seasonN", { n: r.seasonNumber })}</div>
      </PosterTitleCell>
      <td style={{ ...td, fontSize: 11, color: "var(--ds-fg-muted)" }}>{r.servers.join(", ")}</td>
      <td className="ds-mono" style={{ ...tdMono, textAlign: "right" }}>{r.episodes}</td>
      <td style={td}><SinceCell r={r} day={day} /></td>
      <td className="ds-mono" style={{ ...tdMono, textAlign: "right" }}>{r.days ?? "—"}</td>
      <td className="ds-mono" style={{ ...tdMono, textAlign: "right" }} title={r.sizeMismatch ? t("adminManage.neverWatched.sizeMismatchHint") : undefined}>
        {r.sizeMismatch ? t("adminManage.neverWatched.sizeMismatch") : formatBytes(r.sizeOnDisk)}
      </td>
      <td style={td}>
        <div className="flex flex-wrap gap-1">
          <StateChips r={r} />
          {r.airing && <Chip tone="pending">{t("adminManage.neverWatched.airing")}</Chip>}
        </div>
      </td>
    </tr>
  );
}
