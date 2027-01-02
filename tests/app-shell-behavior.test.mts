// The header search, the push bell, the notification list, the comment threads
// and the watchlist, driven: what a late answer, a burst, or a change made
// elsewhere does to what the user sees.
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { heldFetch, mountComponent, settle, unmountAll, type Node, type Stub } from "./_component-harness.mts";

let net: ReturnType<typeof heldFetch>;
const globals: Array<() => void> = [];
beforeEach(() => { net = heldFetch(); });
afterEach(() => {
  unmountAll();
  net.restore();
  mock.timers.reset();
  for (const undo of globals.splice(0).reverse()) undo();
});

type Mounted = ReturnType<typeof mountComponent>;
const labelled = (label: string) => (el: Node) => el.type === "button" && el.props["aria-label"] === label;
const click = (el: Node) => { void (el.props.onClick as () => unknown)(); };
const mountedNow: Stub = { useHasMounted: () => true };

/** A browser global for this test; put back once its components are unmounted. */
function setGlobal(name: string, value: unknown): void {
  const had = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  globals.push(() => { if (had) Object.defineProperty(globalThis, name, had); else delete (globalThis as Record<string, unknown>)[name]; });
}

// ── header search ────────────────────────────────────────────────────────────

test("search: the list closes when keyboard focus moves out of it, and only then", () => {
  setGlobal("window", new EventTarget());
  setGlobal("document", new EventTarget());
  setGlobal("navigator", { platform: "MacIntel", userAgent: "" });
  const bar = mountComponent("components/layout/search-bar.tsx", "SearchBar", { showPlex: false, showJellyfin: false });
  const input = () => bar.get((el) => el.props.role === "combobox").props;
  const root = bar.get((el) => typeof el.props.onBlur === "function").props;
  const inside = {}, outside = {};
  (root.ref as { current: unknown }).current = { contains: (n: unknown) => n === inside };
  const blur = (relatedTarget: unknown) => (root.onBlur as (e: unknown) => void)({ relatedTarget });
  (input().onChange as (e: unknown) => void)({ target: { value: "heat" } });
  assert.equal(input()["aria-expanded"], true);
  blur(inside);
  assert.equal(input()["aria-expanded"], true, "a filter chip is still the search");
  blur(null);
  assert.equal(input()["aria-expanded"], true, "the window losing focus is not leaving it");
  blur(outside);
  assert.equal(input()["aria-expanded"], false);
});

// ── push bell ────────────────────────────────────────────────────────────────

const browserSubscription = { endpoint: "https://push.example/1", toJSON: () => ({ endpoint: "https://push.example/1", keys: {} }), unsubscribe: async () => true };

/** A browser with push; `ready` settles only once a worker is registered. */
function pushBrowser(permission: string, subscription: unknown) {
  let registered!: () => void;
  let held = subscription;
  const reg = { pushManager: {
    getSubscription: async () => held,
    subscribe: async () => (held = browserSubscription),
  } };
  const ready = new Promise((resolve) => { registered = () => resolve(reg); });
  const status = new EventTarget();
  const Notification = { permission };
  setGlobal("window", Object.assign(new EventTarget(), { PushManager: {}, Notification }));
  setGlobal("Notification", Notification);
  setGlobal("navigator", {
    serviceWorker: { ready, register: async () => { registered(); return reg; }, getRegistration: async () => reg },
    permissions: { query: async () => status },
  });
  return { Notification, status };
}
const bell = () => mountComponent("components/layout/push-notifications.tsx", "PushNotifications", {}, {
  "@/hooks/use-has-mounted": mountedNow,
  "@/components/ui/toast": { useToast: () => ({ toast() {} }) },
  "@/components/ui/input": { Input: "Input" },
});

test("push bell: unblocking in the browser's settings lets Enable work without a reload", async () => {
  const browser = pushBrowser("denied", null);
  const push = bell();
  await settle();
  assert.equal(push.get(labelled("shared.push.blockedAria")).props.disabled, true);
  browser.Notification.permission = "granted";
  browser.status.dispatchEvent(new Event("change"));
  click(push.get(labelled("shared.push.enableDesktop")));
  const key = net.calls.find((c) => c.url.includes("vapid-key"));
  assert.ok(key);
  key.answer({ publicKey: "k" });
  (push.get((el) => el.type === "form").props.onSubmit as (e: unknown) => void)({ preventDefault() {} });
  await settle();
  const post = net.calls.find((c) => c.url.includes("/api/push/subscribe"));
  assert.ok(post, "the browser subscribed and registered with the server");
  post.answer({ ok: true });
  await settle();
  push.get(labelled("shared.push.disable"));
});

test("push bell: an earlier test's result timer doesn't free the button while a new test is sending", async () => {
  pushBrowser("granted", browserSubscription);
  const push = bell();
  await settle();
  const send = () => push.get(labelled("shared.push.sendTest"));
  mock.timers.enable({ apis: ["setTimeout"] });
  const tests = () => net.calls.filter((c) => c.url.includes("/api/push/test"));
  click(send());
  tests()[0].answer({ results: [{ ok: true }] });
  await settle();
  assert.match(String(send().props.className), /text-green-400/);
  click(send());
  assert.equal(send().props.disabled, true);
  mock.timers.tick(3_000);
  assert.equal(send().props.disabled, true, "still sending");
  tests()[1].answer({ results: [{ ok: true }] });
  await settle();
  assert.equal(send().props.disabled, false);
  mock.timers.tick(3_000);
  assert.doesNotMatch(String(send().props.className), /text-green-400/, "its own result still clears");
});

// ── notifications page ───────────────────────────────────────────────────────

const note = (i: number, readAt: string | null = null) => ({
  id: `n${i}`, type: "OTHER", title: `N${i}`, body: "", tmdbId: null, mediaType: null, posterPath: null, readAt,
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
});
/** Newest first, from `hi` down to `lo`. */
const notes = (hi: number, lo: number, readAt: string | null = null) => Array.from({ length: hi - lo + 1 }, (_, k) => note(hi - k, readAt));

function inbox(initial: ReturnType<typeof notes>, total: number) {
  const store = { items: initial.slice(0, 30), total, hasOlder: total > 30, readAllGen: 0, reload: async () => {}, markAllReadConfirmed: async () => true };
  const list = mountComponent("components/notifications/notification-list.tsx", "NotificationList", { initialItems: initial, initialTotal: total }, {
    "@/components/notifications/notification-store": (actual) => ({ ...actual(), useNotifications: () => store }),
    "@/components/ui/design": { EmptyState: "EmptyState" },
  });
  const links = () => list.all((el) => typeof el.props.href === "string");
  const shown = () => links().map((el) => /N\d+/.exec(JSON.stringify(el.props.children))?.[0]);
  return { list, store, shown };
}
const loadMore = (list: Mounted) => click(list.button("personal.common.loadMore"));

test("notifications: a burst longer than the store's page leaves no hole in the list", async () => {
  const { list, store, shown } = inbox(notes(40, 11), 40);
  Object.assign(store, { items: notes(75, 46), total: 75, hasOlder: true });
  shown();
  assert.deepEqual(shown(), notes(75, 46).map((n) => n.title));
  assert.match(list.button("personal.common.loadMore").props.children as string, /\(45\)/);
  loadMore(list);
  const page = net.calls.at(-1)!;
  assert.match(decodeURIComponent(page.url), /\|n46$/, "paged from the end of the new rows");
  page.answer({ items: notes(45, 16), total: 75, nextCursor: "c" });
  await settle();
  assert.deepEqual(shown(), notes(75, 16).map((n) => n.title));
});

test("notifications: a store page that reaches the list is added on top of it", () => {
  const { store, shown } = inbox(notes(40, 6), 40);
  Object.assign(store, { items: notes(45, 16), total: 45, hasOlder: true });
  shown();
  assert.deepEqual(shown(), notes(45, 6).map((n) => n.title));
});

test("notifications: a Load more page read before a mark-all-read lands as read", async () => {
  for (const [markAll, label] of [[true, "marked meanwhile"], [false, "nothing marked"]] as const) {
    const { list } = inbox(notes(40, 11), 40);
    loadMore(list);
    const page = net.calls.at(-1)!;
    if (markAll) click(list.button("personal.notifications.markAllRead"));
    await settle();
    page.answer({ items: notes(10, 1), total: 40, nextCursor: null });
    await settle();
    assert.equal(list.all(labelled("personal.notifications.markRead")).length, markAll ? 0 : 40, label);
  }
});

// ── comment threads ──────────────────────────────────────────────────────────

const comment = (id: string, minute: number) => ({
  id, createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(), body: id, fromAdmin: false, authorId: "u1", author: { name: "A", role: "USER" },
});

for (const [file, name, props, event] of [
  ["components/issues/issue-thread.tsx", "IssueThread", { issueId: "i1" }, { type: "issuemessage:created", issueId: "i1", messageId: "mine" }],
  ["components/requests/request-thread.tsx", "RequestThread", { requestId: "r1", viewerIsManager: false, defaultOpen: true }, { type: "request:comment", requestId: "r1", commentId: "mine" }],
] as const) {
  test(`${name}: the viewer's own send is scrolled to even when the live reload showed it first`, async () => {
    let live: (e: unknown) => void = () => {};
    setGlobal("navigator", { platform: "MacIntel", userAgent: "" });
    const thread = mountComponent(file, name, props, {
      "@/hooks/use-live-events": { useLiveEvents: (on: typeof live) => { live = on; } },
      "@/components/auth/summonarr-session-provider": { useSummonarrSession: () => ({ session: null }) },
      "@/hooks/use-has-mounted": mountedNow,
    });
    // Scrolled up, reading.
    let scrolls = 0;
    const box = { scrollHeight: 1000, clientHeight: 300, scrollTop: 0, scrollTo: () => { scrolls++; } };
    (thread.get((el) => String(el.props.className).includes("overflow-y-auto")).props.ref as { current: unknown }).current = box;
    net.calls[0].answer([comment("old", 1)]);
    await settle();
    (thread.get((el) => el.type === "textarea").props.onChange as (e: unknown) => void)({ target: { value: "mine" } });
    void (thread.get((el) => el.type === "form").props.onSubmit as (e: unknown) => unknown)({ preventDefault() {} });
    const post = net.calls.at(-1)!;
    assert.equal(post.init.method, "POST");
    live(event);
    net.calls.at(-1)!.answer([comment("old", 1), comment("mine", 2)]);
    await settle();
    assert.ok(thread.text().includes("mine"));
    scrolls = 0;
    post.answer(comment("mine", 2), 201);
    await settle();
    assert.equal(thread.text().split("mine").length, 2, "shown once");
    assert.equal(scrolls, 1);
  });
}

// ── watchlist ────────────────────────────────────────────────────────────────

test("watchlist: a title removed here and added back elsewhere shows again", async () => {
  // The answer's body is never read, so its request timer would hold the process open.
  mock.timers.enable({ apis: ["setTimeout"] });
  const item = (tmdbId: number) => ({ tmdbId, mediaType: "MOVIE", title: `T${tmdbId}`, posterPath: null });
  const grid = mountComponent("components/watchlist/watchlist-grid.tsx", "WatchlistGrid", { initialItems: [item(1), item(2)] }, {
    "@/components/ui/design": { EmptyState: "EmptyState" },
  });
  click(grid.all((el) => el.type === "button")[0]);
  assert.ok(!grid.text().includes("T1"));
  grid.setProps({ initialItems: [item(1), item(2)] });
  assert.ok(!grid.text().includes("T1"), "a list read before the delete keeps it off");
  net.calls[0].answer({ ok: true });
  await settle();
  grid.setProps({ initialItems: [item(2)] });
  grid.setProps({ initialItems: [item(1), item(2)] });
  assert.ok(grid.text().includes("T1"));
});

// ── watch sync ───────────────────────────────────────────────────────────────

const account = (id: string) => ({ id, username: id, server: "s", active: true });
const overview = {
  pairs: [{ id: "p1", enabled: true, direction: "both", syncProgress: false, plex: account("plex"), jellyfin: account("jf"), historyReadTo: null, jellyfinReadTo: null, lastRunAt: null, lastResult: null }],
  plexUsers: [], jellyfinUsers: [], suggestions: [],
  run: { running: true, startedAt: null, pairId: null },
};
async function watchSync(running: boolean) {
  const panel = mountComponent("components/admin/watch-sync-panel.tsx", "WatchSyncPanel", {}, {
    "@/components/ui/design": { Chip: "Chip", EmptyState: "EmptyState", SectionHeader: ({ right }: { right?: unknown }) => ({ type: "div", props: { children: right } }) },
    "@/components/ui/styled-select": { StyledSelect: "select" },
    "@/components/ui/switch": { Switch: "Switch" },
  });
  const read = () => net.calls.at(-1)!.answer({ ...overview, run: { ...overview.run, running } });
  read();
  await settle();
  return { panel, read };
}
const alerts = (p: Mounted) => p.all((el) => el.props.role === "alert").map((el) => el.props.children);

test("watch sync: a refused change keeps its reason through the next background read", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const { panel, read } = await watchSync(true);
  click(panel.button("adminManage.watchSync.rescan"));
  click(panel.get((el) => el.props.autoFocus === true));
  net.calls.at(-1)!.answer({ error: "already running" }, 409);
  await settle();
  assert.deepEqual(alerts(panel), ["already running"]);
  const before = net.calls.length;
  mock.timers.tick(10_000);
  assert.equal(net.calls.length, before + 1, "the page re-read itself");
  read();
  await settle();
  assert.deepEqual(alerts(panel), ["already running"]);
});

test("watch sync: a run that was cut short says so after the page has re-read, and a failed read adds its own line", async () => {
  const { panel, read } = await watchSync(false);
  const cutShort = async () => {
    click(panel.button("adminManage.watchSync.runNow"));
    net.calls.at(-1)!.answer({ aborted: true, pairs: [] });
    await settle();
  };
  await cutShort();
  read();
  await settle();
  assert.deepEqual(alerts(panel), ["adminManage.watchSync.runStopped"]);
  await cutShort();
  net.calls.at(-1)!.answer({ error: "read failed" }, 500);
  await settle();
  assert.equal(alerts(panel).length, 2);
});
