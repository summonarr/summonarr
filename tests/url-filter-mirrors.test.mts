// Filters that live in the URL, driven through the components that write them:
// the list pages' pills and search box while a navigation is still loading, and
// the two tables that mirror their own filters with history.replaceState.
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { heldFetch, mountComponent, unmountAll, type Node } from "./_component-harness.mts";
import { PendingListQuery } from "../src/lib/list-filter-url.ts";
import { CLEANUP_VIEW_DEFAULTS } from "../src/lib/library-cleanup-view.ts";

type Component = (props: Record<string, unknown>) => unknown;

// The committed URL, as useSearchParams and window.location report it, and what
// the components did to it.
let search = "";
let navigations: string[] = [];
let replaced: Array<{ state: unknown; url: string }> = [];
let onPop: Array<() => void> = [];

const PATH = "/list";
const router = {
  push: (href: string) => { navigations.push(`push ${href}`); },
  replace: (href: string) => { navigations.push(`replace ${href}`); },
  refresh: () => {},
};
const navigation = {
  "next/navigation": {
    useRouter: () => router,
    usePathname: () => PATH,
    // Next hands out the same object until the URL changes.
    useSearchParams: () => paramsFor(search),
  },
};
const params = new Map<string, URLSearchParams>();
function paramsFor(query: string): URLSearchParams {
  if (!params.has(query)) params.set(query, new URLSearchParams(query));
  return params.get(query)!;
}

const realWindow = (globalThis as { window?: unknown }).window;
beforeEach(() => {
  search = "";
  navigations = [];
  replaced = [];
  onPop = [];
  mock.timers.enable({ apis: ["setTimeout"] });
  (globalThis as { window?: unknown }).window = {
    get location() { return new URL(`https://app.test${PATH}${search ? `?${search}` : ""}`); },
    history: {
      state: { __NA: true },
      // Next's own patch: a state carrying its marker never reaches the router.
      replaceState: (state: { __NA?: boolean } | null, _unused: string, to: URL | string) => {
        const url = new URL(to, `https://app.test${PATH}`);
        replaced.push({ state, url: url.search });
        if (!state?.__NA) search = url.search.slice(1);
      },
    },
    addEventListener: (type: string, fn: () => void) => { if (type === "popstate") onPop.push(fn); },
    removeEventListener: (_type: string, fn: () => void) => { onPop = onPop.filter((f) => f !== fn); },
  };
});
afterEach(() => {
  unmountAll();
  mock.timers.reset();
  (globalThis as { window?: unknown }).window = realWindow;
});

function mountListFilters() {
  const pill = (value: string) => ({ value, label: value || "Any" });
  return mountComponent(
    "components/user-list-filters.tsx",
    (m) => () => ({
      type: "div",
      props: {
        children: [
          { type: m.FilterPills, props: { param: "status", active: "", options: [pill(""), pill("APPROVED")], preserve: ["sort", "q"] } },
          { type: m.FilterPills, props: { param: "sort", active: "", options: [pill("oldest")], preserve: ["status", "q"] } },
          { type: m.SearchBox, props: { param: "q", initial: "", placeholder: "Search", preserve: ["status", "sort"] } },
        ],
      },
    }),
    {},
    navigation,
  );
}
type Mounted = ReturnType<typeof mountListFilters>;
const click = (ui: Mounted, label: string) => (ui.button(label).props.onClick as () => void)();
const type = (ui: Mounted, value: string) => {
  (ui.get((n: Node) => n.type === "input").props.onChange as (e: unknown) => void)({ target: { value } });
  mock.timers.tick(350);
};

test("a second pill clicked while the first is still loading keeps the first", () => {
  const ui = mountListFilters();
  click(ui, "APPROVED");
  click(ui, "oldest");
  assert.deepEqual(navigations, ["push /list?status=APPROVED", "push /list?status=APPROVED&sort=oldest"]);
});

test("a pill clicked while the search is loading keeps the search, and a search sent while a pill is loading keeps the pill", () => {
  const ui = mountListFilters();
  type(ui, "star");
  click(ui, "APPROVED");
  type(ui, "star w");
  assert.deepEqual(navigations, [
    "replace /list?q=star",
    "push /list?q=star&status=APPROVED",
    "replace /list?status=APPROVED&q=star+w",
  ]);
});

test("clicking back to the shown pill while another is loading undoes it instead of being ignored", () => {
  const ui = mountListFilters();
  click(ui, "Any");
  assert.deepEqual(navigations, [], "nothing to undo yet");
  click(ui, "APPROVED");
  click(ui, "Any");
  assert.deepEqual(navigations, ["push /list?status=APPROVED", "push /list?"]);
});

test("once the URL lands somewhere else, or on Back, an abandoned filter is not re-applied", () => {
  const ui = mountListFilters();
  click(ui, "APPROVED");
  search = "page=2"; // a pager link, not one of these filters
  ui.text();
  click(ui, "oldest");
  assert.equal(navigations.at(-1), "push /list?sort=oldest");

  for (const pop of onPop) pop();
  click(ui, "APPROVED");
  assert.equal(navigations.at(-1), "push /list?status=APPROVED");
});

test("leaving the page forgets a filter that never landed", () => {
  const pending = new PendingListQuery();
  const [pill, box] = [{}, {}];
  pending.start("/list?status=APPROVED", pill);
  assert.equal(pending.base("/list", ""), "status=APPROVED");
  assert.equal(pending.base("/other", "a=1"), "a=1", "another list has its own query");
  pending.settle(box);
  assert.equal(pending.base("/list", ""), "status=APPROVED", "only the control that navigated last ends it");
  pending.settle(pill);
  assert.equal(pending.base("/list", ""), "");
});

test("an earlier navigation landing first leaves the newest one in flight", () => {
  const pending = new PendingListQuery();
  pending.start("/list?status=APPROVED", {});
  pending.start("/list?status=APPROVED&sort=oldest", {});
  pending.committed("/list", "status=APPROVED");
  assert.equal(pending.base("/list", "status=APPROVED"), "status=APPROVED&sort=oldest");
  pending.committed("/list", "sort=oldest&status=APPROVED");
  assert.equal(pending.base("/list", "x=1"), "x=1", "landed, whatever the key order");
});

// ── the tables that mirror their filters ────────────────────────────────────

test("the watch history tells Next about its filters, so a refresh can't bring the old query back", () => {
  const ui = mountComponent(
    "components/watch-history/watch-history-list.tsx",
    "WatchHistoryList",
    {
      initial: { items: [], total: 0, nextCursor: null, linked: true, stats: { plays: 0, playSeconds: 0 } },
      initialType: "TV",
      serverProvider: true,
      issuesEnabled: false,
    },
    {
      ...navigation,
      "@/components/ui/design": { EmptyState: "EmptyState", FilterBar: (p: { right: unknown }) => p.right },
      "@/components/media/report-issue-button": { ReportIssueButton: "ReportIssueButton" },
    },
  );
  assert.deepEqual(replaced, [{ state: null, url: "?type=TV" }]);
  assert.equal(search, "type=TV", "the router's own query followed");
  ui.text();
  assert.equal(replaced.length, 1, "in step: nothing written again");
  search = ""; // the nav's own bare link, under a list that stays mounted
  ui.text();
  assert.equal(search, "type=TV", "the filters it still applies go back into the URL");

  const box = ui.get((n) => n.type === "input");
  assert.equal((box.props.style as { fontSize?: unknown }).fontSize, undefined, "an inline size would beat the classes");
  assert.match(String(box.props.className), /(^| )text-base( |$)/, "16px on a phone, or iOS zooms the page on focus");
});

test("the admin history table puts its filters back when a link strips them from under it", () => {
  search = "days=7&search=foo&userId=abc";
  const ui = mountComponent(
    "components/admin/activity-history/use-history-table.ts",
    (m) => function Table() {
      const { query } = (m.useHistoryQuery as (seed: object) => { query: { filters: { search: string; userId: string } } })({});
      return { type: "output", props: { children: `${query.filters.search}/${query.filters.userId}` } };
    } as Component,
    {},
    navigation,
  );
  assert.equal(ui.text(), "foo/abc");
  assert.deepEqual(replaced, [], "already in step");

  search = "days=7"; // the History tab's own link
  assert.equal(ui.text(), "foo/abc", "the table stayed mounted with its filters");
  ui.text();
  assert.equal(search, "days=7&search=foo&userId=abc");
  assert.equal(replaced.length, 1, "written once, then in step again");
});

// ── views that outlive their query ──────────────────────────────────────────

// The nav's own bare link strips the query under a page that stays mounted.
const DESIGN = Object.fromEntries(["Chip", "EmptyState", "FilterBar", "PageHeader", "SectionHeader", "StatCard"].map((n) => [n, n]));
const PARTS = {
  ...navigation,
  "@/components/ui/design": DESIGN,
  "@/components/ui/input": { Input: "Input" },
  "@/components/ui/styled-select": { StyledSelect: "StyledSelect" },
  "@/components/ui/switch": { Switch: "Switch" },
  "@/components/admin/activity-ui": { Poster: "Poster" },
  "@/components/admin/activity-history/pagination": { HistoryPagination: "HistoryPagination" },
  "@/components/admin/arr-title/title-manager": { ManageTitleButton: "ManageTitleButton" },
  "@/components/ui/dialog": Object.fromEntries(["Dialog", "DialogBackdrop", "DialogClose", "DialogPopup", "DialogPortal", "DialogTitle"].map((n) => [n, n])),
  "@/hooks/use-has-mounted": { useHasMounted: () => true },
};
const VIEWS: Array<{ file: string; name: string; props: Record<string, unknown>; query: string }> = [
  { file: "missing-report", name: "MissingReport", props: { initialService: "radarr", initialMode: "cutoff", configured: { sonarr: true, radarr: true } }, query: "service=radarr&mode=cutoff" },
  { file: "never-watched-report", name: "NeverWatchedReport", props: { initialLevel: "season", initialState: "never" }, query: "level=season" },
  { file: "library-cleanup", name: "LibraryCleanup", props: { initialView: { ...CLEANUP_VIEW_DEFAULTS, sort: "title", dir: "asc" } }, query: "sort=title&dir=asc" },
  { file: "arr-calendar", name: "ArrCalendar", props: { instances: [{ service: "radarr", slug: "", name: "Radarr" }], today: "2026-01-01T00:00:00.000Z", initialView: { week: null, filter: "all", type: "all", instance: "all", unmonitored: true } }, query: "unmonitored=1" },
  { file: "arr-download-history", name: "ArrDownloadHistory", props: { instances: [{ service: "radarr", slug: "", name: "Radarr" }], initialTab: "blocklist" }, query: "tab=blocklist&service=radarr" },
];
for (const view of VIEWS) {
  test(`${view.file}: the view still on screen goes back into a stripped URL, written once`, () => {
    const net = heldFetch();
    try {
      search = view.query;
      const ui = mountComponent(`components/admin/${view.file}.tsx`, view.name, view.props, PARTS);
      const step = () => { ui.text(); mock.timers.tick(1_000); ui.text(); mock.timers.tick(1_000); };
      step();
      const own = search;
      assert.notEqual(own, "");
      const before = replaced.length;
      step();
      assert.equal(replaced.length, before, "in step: nothing written again");
      search = "";
      step();
      assert.equal(search, own);
    } finally {
      net.restore();
    }
  });
}

test("Missing: a bare URL stays bare, and a tab click is written", () => {
  const net = heldFetch();
  try {
    const props = { initialService: "sonarr", initialMode: "missing", configured: { sonarr: true, radarr: true } };
    const ui = mountComponent("components/admin/missing-report.tsx", "MissingReport", props, PARTS);
    ui.text();
    assert.equal(search, "");
    const bar = ui.get((n) => n.type === "FilterBar" && (n.props.segments as Array<{ value: string }>).some((s) => s.value === "radarr"));
    (bar.props.onChange as (v: string) => void)("radarr");
    ui.text();
    assert.equal(search, "service=radarr");
  } finally {
    net.restore();
  }
});

test("Arr System: the tab is the URL's, so a bare link and an alert's deep link both move it", () => {
  const tabs = Object.fromEntries(["tasks", "providers", "storage"].map((n) => [`./arr-system-${n}`, { [`${n[0].toUpperCase()}${n.slice(1)}Tab`]: n }]));
  search = "tab=providers";
  const ui = mountComponent("components/admin/arr-system.tsx", "ArrSystem", { configured: true }, {
    ...PARTS, ...tabs, "@/components/admin/arr-health-panel": { ArrHealthPanel: "Health" },
  });
  const shown = () => ["tasks", "providers", "storage"].filter((n) => ui.all((el) => el.type === n).length > 0);
  assert.deepEqual(shown(), ["providers"]);
  (ui.get((n) => n.type === "FilterBar").props.onChange as (v: string) => void)("storage");
  assert.equal(search, "tab=storage");
  assert.deepEqual(shown(), ["storage"]);
  search = "";
  assert.deepEqual(shown(), ["tasks"]);
  search = "tab=storage";
  assert.deepEqual(shown(), ["storage"]);
});
