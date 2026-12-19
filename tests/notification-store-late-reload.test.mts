// The notification store's read after an own inbox frame
// (src/components/notifications/notification-store.tsx). The comment and
// issue-reply routes emit the frame and then write the inbox row, so the read
// the frame triggers can miss the row; a read that shows nothing new is
// followed by one more, a few seconds on. "use client" .tsx modules the loader
// can't import, so the pure rule is cut out of the source and the wiring is
// pinned in it (the notification-list.test.mts idiom).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ts = require("typescript") as typeof import("typescript");
const store = readFileSync(new URL("../src/components/notifications/notification-store.tsx", import.meta.url), "utf8");

const m = /export function needsLateInboxReload\([\s\S]*?\n\}\n/.exec(store);
assert.ok(m, "needsLateInboxReload must exist in notification-store.tsx");
const js = ts.transpileModule(m[0], { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
const needsLateInboxReload = new Function(`${js.replace("export ", "")}\nreturn needsLateInboxReload;`)() as (
  knownBefore: ReadonlySet<string> | null,
  shown: readonly string[] | null,
) => boolean;

test("a read that brought a new row has seen the write: no second read", () => {
  assert.equal(needsLateInboxReload(new Set(["a", "b"]), ["c", "a", "b"]), false);
  assert.equal(needsLateInboxReload(new Set(), ["c"]), false);
});

test("a read that shows only rows already on screen ran before the write: read again", () => {
  assert.equal(needsLateInboxReload(new Set(["a", "b"]), ["a", "b"]), true);
  assert.equal(needsLateInboxReload(new Set(["a"]), []), true);
});

test("a read that wrote nothing (failed or superseded), or a store that had never loaded, reads again", () => {
  assert.equal(needsLateInboxReload(new Set(["a"]), null), true);
  assert.equal(needsLateInboxReload(null, ["a"]), true, "with nothing loaded before, every row would look new");
});

test("the live handler snapshots the ids on screen, reads, and schedules the late read only when the rule says so", () => {
  const at = store.indexOf("useLiveEvents((event) => {");
  assert.ok(at > 0);
  const handler = store.slice(at, store.indexOf("onReconnect:", at));
  assert.match(handler, /const knownBefore = shownIds\.current;/);
  assert.match(handler, /const shown = await read\(\);\s*if \(!alive\.current \|\| !needsLateInboxReload\(knownBefore, shown\)\) return;/);
  assert.match(handler, /lateReloadTimer\.current = setTimeout\(\(\) => \{\s*lateReloadTimer\.current = null;\s*void reload\(\);\s*\}, LATE_RELOAD_MS\);/);
  assert.match(store, /const LATE_RELOAD_MS = 3_000;/);
  // Guardrail 16: no clock read anywhere in the decision.
  assert.doesNotMatch(handler, /Date\.now\(\)|new Date\(/);
});

test("the read keeps the seq guard and records the ids it showed with the items", () => {
  const at = store.indexOf("const read = useCallback(async (): Promise<string[] | null> => {");
  assert.ok(at > 0);
  const body = store.slice(at, store.indexOf("}, []);", at));
  assert.match(body, /if \(id !== seq\.current\) return null;/);
  assert.match(body, /setItems\(res\.data\.items\);[\s\S]*shownIds\.current = new Set\(ids\);[\s\S]*return ids;/);
});

test("both timers are cleared on unmount, and a read in flight then schedules nothing", () => {
  assert.match(store, /alive\.current = false;\s*if \(reloadTimer\.current\) clearTimeout\(reloadTimer\.current\);\s*if \(lateReloadTimer\.current\) clearTimeout\(lateReloadTimer\.current\);/);
});
