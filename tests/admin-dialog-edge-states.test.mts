// Admin dialogs and lists, driven through the shared component harness: what a
// write in flight, a changed prop or a reload does to controls already on screen.
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { heldFetch, mountComponent, settle, unmountAll, type Node } from "./_component-harness.mts";
import { Permission, PRESETS } from "../src/lib/permissions.ts";

type Component = (props: Record<string, unknown>) => unknown;
let net: ReturnType<typeof heldFetch>;
beforeEach(() => { net = heldFetch(); });
afterEach(() => { unmountAll(); net.restore(); });

const bodyOf = (i: number) => JSON.parse(String(net.calls[i].init.body)) as Record<string, unknown>;

// ── the title manager's Remove ───────────────────────────────────────────────

test("Remove tells the manager while it is in flight, and again once it answered", async () => {
  const told: boolean[] = [];
  let removed = 0;
  const panel = mountComponent("components/admin/arr-title/remove-panel.tsx", "RemovePanel", {
    titleRef: { service: "radarr", instance: "", arrId: 7 },
    instanceLabel: "Radarr",
    onRemoved: () => { removed += 1; },
    onRemovingChange: (v: boolean) => { told.push(v); },
  });
  const click = (label: string) => { (panel.button(label).props.onClick as () => void)(); };
  click("adminArr.remove.button");
  await settle();
  net.calls[0].answer({
    dryRun: true,
    title: { arrId: 7, tmdbId: 1, tvdbId: null, title: "T", year: 2000, sizeOnDisk: 5, path: "/m/T" },
    requests: { approved: 0, available: 0 },
  });
  await settle();
  assert.deepEqual(told, [], "the dry run removes nothing");
  click("adminArr.remove.confirm");
  panel.text();
  assert.equal(bodyOf(1).execute, true);
  assert.deepEqual(told, [true]);
  net.calls[1].answer({ ok: true });
  await settle();
  panel.text();
  assert.equal(removed, 1);
  assert.deepEqual(told, [true, false]);
});

// ── the IP popover ───────────────────────────────────────────────────────────

test("an open IP popover closes when its address changes, instead of staying open and empty", () => {
  const Popover = { Root: "Popover.Root", Trigger: "Trigger", Portal: "Portal", Positioner: "Positioner", Popup: "Popup" };
  const ui = mountComponent("components/admin/ip-info.tsx", "IpInfo", { ip: "203.0.113.1" }, { "@base-ui/react/popover": { Popover } });
  const root = () => ui.get((el) => el.type === "Popover.Root").props;
  void (root().onOpenChange as (v: boolean) => unknown)(true);
  assert.equal(root().open, true);
  ui.setProps({ ip: "203.0.113.2" });
  assert.equal(root().open, false);
});

// ── the issue drawer ─────────────────────────────────────────────────────────

test("the issue drawer opens again when the issue just closed is picked before the close landed", () => {
  const drawer = Object.fromEntries(["Drawer", "DrawerPortal", "DrawerBackdrop", "DrawerPopup", "DrawerTitle", "DrawerClose"].map((n) => [n, n]));
  const pushed: string[] = [];
  const issue = () => ({
    id: "A", title: "T", posterUrl: null, mediaType: "MOVIE", status: "OPEN", issueType: "OTHER", scope: "FULL",
    seasonNumber: null, episodeNumber: null, note: null, resolution: null, createdAt: "2026-01-01T00:00:00Z", messageCount: 0,
  });
  const first = issue();
  const ui = mountComponent("components/issues/issue-detail-mobile-drawer.tsx", "IssueDetailMobileDrawer", { selectedIssue: first, closeHref: "/issues" }, {
    "next/navigation": { useRouter: () => ({ push: (href: string) => { pushed.push(href); } }) },
    "@/components/ui/drawer": drawer,
    "@/components/ui/design": { Chip: "Chip" },
    "@/components/issues/issue-thread": { IssueThread: "IssueThread" },
    "@/components/issues/desktop-issue-thread": { ISSUE_MOBILE_QUERY: "m" },
    "@/hooks/use-media-query": { useMediaQuery: () => true },
  });
  const root = () => ui.get((el) => el.type === "Drawer").props;
  assert.equal(root().open, true);
  const dismiss = () => (root().onOpenChange as (v: boolean) => void)(false);
  dismiss();
  assert.deepEqual(pushed, ["/issues"]);
  assert.equal(root().open, false, "closed at once, while the old page is still up");
  // The same issue again: the server rendered it anew, and null never landed.
  ui.setProps({ selectedIssue: issue() });
  assert.equal(root().open, true);
  // Closed for real, then Back restores the cached page with the same object.
  const shown = issue();
  ui.setProps({ selectedIssue: shown });
  dismiss();
  ui.setProps({ selectedIssue: null });
  ui.text();
  ui.setProps({ selectedIssue: shown });
  assert.equal(root().open, true);
});

// The design primitives and controls these pages only lay out.
const UI = {
  "@/components/ui/input": { Input: "Input" },
  "@/components/ui/styled-select": { StyledSelect: "StyledSelect" },
  "@/components/ui/switch": { Switch: "Switch" },
  "@/components/ui/design": { SectionHeader: "SectionHeader", StatCard: "StatCard", Chip: "Chip", EmptyState: "EmptyState", FilterBar: "FilterBar" },
  "@/components/admin/activity-ui": { Poster: "Poster" },
};

// ── the cleanup selection ────────────────────────────────────────────────────

test("a ticked cleanup row that lost its Radarr/Sonarr entry can still be unticked, an unticked one can't be ticked", () => {
  const row = (tmdbId: number) => ({
    tmdbId, mediaType: "MOVIE", title: `T${tmdbId}`, year: 2000, posterPath: null, addedAt: null, lastPlayedAt: null, playCount: 0,
    votes: 0, sizeOnDisk: 1, matched: [], excludedBy: [], candidate: true, arr: [], servers: [], requestedBy: [],
  });
  const ui = mountComponent("components/admin/library-cleanup-parts.tsx", "CleanupTable", {
    shown: [row(1), row(2)], selected: new Set(["MOVIE:1"]), selectableKeys: [], selectionFull: false, sort: "size", dir: "desc",
    onSort() {}, onToggle() {}, onToggleAll() {}, isBusy: () => false, onProtect() {}, day: String, formatBytes: String,
  }, UI);
  const box = (n: number) => ui.get((el) => el.type === "input" && String(el.props["aria-label"]).includes(`T${n}`)).props;
  assert.equal(box(1).checked, true);
  assert.equal(box(1).disabled, false);
  assert.equal(box(2).disabled, true);
});

test("a ticked never-watched title that stops being deletable can be unticked, and one that left the list cleared", async () => {
  const row = (eligible: boolean) => ({
    kind: "title", tmdbId: 1, mediaType: "MOVIE", title: "T1", posterPath: null, year: "2020", servers: ["plex"], addedAt: null, shelfStart: null,
    state: "neverWatched", reason: null, reasonServers: [], windowStart: null, days: 300, fullyObserved: true, softPlays: 0, softServers: [],
    arr: [], sizeOnDisk: 5, protected: false, cleanup: { matched: [], excludedBy: [], candidate: eligible }, eligible,
  });
  const page = (rows: unknown[]) => ({
    totals: { never: { titles: 1, bytes: 5, unsized: 0 }, seasons: { count: 0, bytes: 0 }, eligible: { titles: 1, bytes: 5 }, possible: 0, unknown: 0, libraryTitles: 9 },
    coverage: [], trackingOn: true, historyStart: null, unplacedPlays: 0, softPlays: 0, arrErrors: [], sizesAsOf: null, cleanupEnabled: true,
    neverWatchedDays: 365, requireUpstreamCheck: false, computedAt: "2024-01-01T00:00:00.000Z", query: {}, rows, total: rows.length,
  });
  const realWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = { location: { pathname: "/" }, history: { replaceState() {} } };
  try {
    const params = new URLSearchParams();
    const ui = mountComponent("components/admin/never-watched-report.tsx", "NeverWatchedReport", { initialLevel: "title", initialState: "never" }, {
      ...UI,
      "next/navigation": { useSearchParams: () => params },
      "@/components/admin/activity-history/pagination": { HistoryPagination: "HistoryPagination" },
    });
    const box = () => ui.get((el) => el.type === "input" && String(el.props["aria-label"]).includes("T1")).props;
    const sort = () => { (ui.button("adminManage.cleanup.col.title").props.onClick as () => void)(); ui.text(); };
    const answer = async (rows: unknown[]) => { net.calls.at(-1)!.answer(page(rows)); await settle(); };
    await answer([row(true)]);
    (box().onChange as () => void)();
    assert.deepEqual([box().checked, box().disabled], [true, false]);
    sort();
    await answer([row(false)]);
    assert.deepEqual([box().checked, box().disabled], [true, false], "still ticked, and it can be unticked");
    (box().onChange as () => void)();
    assert.deepEqual([box().checked, box().disabled], [false, true], "not deletable: it can't be ticked again");

    sort();
    await answer([row(true)]);
    (box().onChange as () => void)();
    sort();
    await answer([]);
    const deleteOff = () => ui.button("adminManage.cleanup.deleteSelected").props.disabled;
    assert.equal(deleteOff(), false, "still selected, with no row left to untick");
    (ui.button("adminArr.missingBulk.clear").props.onClick as () => void)();
    assert.equal(deleteOff(), true);
  } finally {
    (globalThis as { window?: unknown }).window = realWindow;
  }
});

// ── the permissions editor ───────────────────────────────────────────────────

const user = (over: Record<string, unknown> = {}) => ({
  id: `u${Math.random()}`, role: "USER", permissions: "0", instanceGrants: {}, mediaServerGrants: {}, maxContentRating: null,
  movieQuotaLimit: 5, movieQuotaDays: null, tvQuotaLimit: null, tvQuotaDays: null, ...over,
});
type Edits = {
  perms: bigint; error: string | null; quota: Record<string, string>;
  toggle: (bit: bigint) => void; setQuotaText: (f: string, v: string) => void; saveQuota: (f: string, v: string) => Promise<boolean>; flush: () => Promise<boolean>;
};
function mountEdits(u: ReturnType<typeof user>) {
  let edits!: Edits;
  const ui = mountComponent("components/admin/user-modals/use-permission-edits.ts", (m) => {
    const use = m.usePermissionEdits as (u: unknown) => Edits;
    const First = () => { edits = use(u); return null; };
    // Closed and opened again: fresh state over the module's remembered saves.
    const Reopened = () => { edits = use(u); return null; };
    return ((props) => ({ type: props.reopened ? Reopened : First, props: {} })) as Component;
  }, {});
  return { now: () => { ui.text(); return edits; }, reopen: () => { ui.setProps({ reopened: true }); } };
}

test("a never-seeded account shows its role's preset, and the first switch keeps it", async () => {
  const { now } = mountEdits(user());
  assert.equal(now().perms, PRESETS.USER);
  now().toggle(Permission.AUTO_APPROVE_MOVIE);
  await settle();
  const first = PRESETS.USER | Permission.AUTO_APPROVE_MOVIE;
  assert.deepEqual(bodyOf(0), { permissions: first.toString(), expectedPermissions: "0" }, "built on the raw stored mask");
  net.calls[0].answer({ ok: true });
  await settle();
  now().toggle(Permission.AUTO_APPROVE_TV);
  await settle();
  assert.equal(bodyOf(1).expectedPermissions, first.toString());
  net.calls[1].answer({ error: "no" }, 400);
  await settle();
  assert.equal(now().perms, first, "a refusal goes back to the last accepted mask");
  now().toggle(Permission.AUTO_APPROVE_TV);
  await settle();
  assert.equal(bodyOf(2).expectedPermissions, first.toString(), "the refused mask is never the basis");
});

test("a reopened editor names the raw mask the server holds, not the shown one", async () => {
  const u = user();
  const { now, reopen } = mountEdits(u);
  // Something else is saved; the never-seeded mask stays 0.
  const saving = now().saveQuota("movieQuotaLimit", "6");
  await settle();
  net.calls[0].answer({ ok: true });
  assert.equal(await saving, true);
  assert.equal(await now().flush(), true);
  reopen();
  assert.equal(now().quota.movieQuotaLimit, "6", "seeded from what was just saved, not the old row");
  now().toggle(Permission.AUTO_REQUEST);
  await settle();
  assert.equal(bodyOf(1).expectedPermissions, "0");
});

test("junk in a quota field is refused and never clears the limit", async () => {
  const { now } = mountEdits(user());
  for (const junk of ["5-", "1e", "--"]) {
    now().setQuotaText("movieQuotaLimit", junk);
    assert.equal(await now().saveQuota("movieQuotaLimit", junk), false);
    assert.equal(now().quota.movieQuotaLimit, "5");
    assert.equal(now().error, "adminManage.perm.quota.invalid");
  }
  assert.equal(net.calls.length, 0);
});

test("the quota inputs hand over the text as typed: a number input reports junk as empty", () => {
  const ui = mountComponent("components/admin/user-modals/permissions-modal.tsx", "PermissionsModal", { u: { ...user(), name: "N", email: "e" }, onClose() {} }, {
    "@/components/ui/input": { Input: "Input" },
    "@/components/ui/styled-select": { StyledSelect: "StyledSelect" },
    "@/hooks/use-modal-a11y": { useModalA11y() {} },
    "./shared": { AdminToggleRow: "AdminToggleRow", roleLabelKey: { USER: "r" } },
  });
  const inputs = ui.all((el: Node) => el.type === "Input");
  assert.equal(inputs.length, 4);
  for (const el of inputs) assert.deepEqual([el.props.type, el.props.inputMode], ["text", "numeric"]);
});
