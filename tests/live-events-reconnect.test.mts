// The live stream has no event ids and no replay: an event emitted while the
// connection is down (the server recycles it on a schedule) never arrives. The
// hook (src/hooks/use-live-events.ts) therefore tells its consumers when the
// stream is BACK after a drop, and the pages that show server data re-read
// once. "use client" modules the loader can't run, so the wiring is pinned in
// the source.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const hook = read("src/hooks/use-live-events.ts");

test("a reconnect is a server 'connected' frame that follows a drop, never the first connect", () => {
  // Starts clear, set by a connection error, spent by the next connected frame.
  assert.match(hook, /let dropped = false;/);
  assert.match(hook, /dropped = true;\s*dispatch\(\{ type: "disconnected" \}\);/);
  assert.match(hook, /if \(event\.type === "connected" && dropped\) \{\s*dropped = false;\s*for \(const sub of reconnectSubscribers\)/);
  // The "connected" synthesized for a late joiner goes to that subscriber's
  // event callback alone: it is not a reconnect.
  const lateAt = hook.indexOf("if (singleton && singleton.readyState === EventSource.OPEN) {");
  assert.ok(lateAt > 0);
  const late = hook.slice(lateAt, hook.indexOf("return () => {", lateAt));
  assert.match(late, /sub\(\{ type: "connected" \}\);/);
  assert.doesNotMatch(late, /reconnect/i);
  // A stream closed with its last subscriber starts over: no drop carried along.
  const teardown = hook.slice(hook.indexOf("function teardownEventSource()"), hook.indexOf("export interface LiveEventsOptions"));
  assert.match(teardown, /dropped = false;/);
});

test("the reconnect callback is an optional second argument, subscribed and removed with the event callback", () => {
  assert.match(hook, /export function useLiveEvents\(onEvent: \(event: LiveEvent\) => void, options\?: LiveEventsOptions\)/);
  assert.match(hook, /onReconnect\?: \(\) => void;/);
  assert.match(hook, /reconnectSubscribers\.add\(reconnectSub\);/);
  assert.match(hook, /reconnectSubscribers\.delete\(reconnectSub\);/);
});

test("LiveRefresh and the admin request list re-read once the stream is back", () => {
  assert.match(read("src/components/live-refresh.tsx"), /onReconnect: \(\) => requestPageRefresh\(\(\) => router\.refresh\(\)\),/);
  assert.match(read("src/components/admin/admin-request-list.tsx"), /onReconnect: scheduleRefresh,/);
});

test("the issue thread re-reads its messages once the stream is back, through the coalesced live reload", () => {
  const src = read("src/components/issues/issue-thread.tsx");
  assert.match(src, /\{ onReconnect: liveReload \},\n\s*\);/);
});

test("the request thread re-reads an open thread on reconnect, and a closed one follows the page's re-read count upward", () => {
  const src = read("src/components/requests/request-thread.tsx");
  assert.match(src, /onReconnect: \(\) => \{\s*if \(open\) void load\(undefined, \{ silent: true \}\);\s*\},/);
  // The page re-reads on reconnect (LiveRefresh / the admin list); its new
  // count reaches a closed thread only if the thread follows the prop.
  assert.match(src, /if \(seenInitialCount !== initialCount\) \{\s*setSeenInitialCount\(initialCount\);\s*setCount\(\(c\) => Math\.max\(c, initialCount\)\);\s*\}/);
  assert.match(read("src/components/live-refresh.tsx"), /onReconnect:/, "the /requests page's re-read on reconnect");
});

test("the activity page refreshes once the stream is back, through the same debounce as a history event", () => {
  const src = read("src/components/admin/activity-live-refresher.tsx");
  assert.match(src, /onReconnect: scheduleRefresh,/);
  assert.match(src, /if \(event\.type !== "activity:history-updated"\) return;\s*scheduleRefresh\(\);/);
});

test("Now playing drops pushed reachability on reconnect and goes back to the server's read", () => {
  const src = read("src/components/admin/activity-now-playing.tsx");
  assert.match(src, /onReconnect: \(\) => setReachability\(plexReachability\),/);
});

test("the notification store re-reads the inbox once the stream is back", () => {
  const src = read("src/components/notifications/notification-store.tsx");
  assert.match(src, /onReconnect: \(\) => void reload\(\),/);
});
