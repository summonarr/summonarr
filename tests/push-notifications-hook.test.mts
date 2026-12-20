// The push bell's hook (src/components/layout/use-push-notifications.ts): a page
// that loads with notifications BLOCKED must still attach the permission
// `change` listener (and the cross-copy PUSH_CHANGED_EVENT listener), or
// unblocking in the browser's site settings is never followed without a
// reload — the listener's own "denied → unsubscribed" branch could never run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("the denied-at-load branch does not return before the listeners attach", () => {
  const src = readFileSync(new URL("../src/components/layout/use-push-notifications.ts", import.meta.url), "utf8");
  const denied = src.indexOf('Notification.permission === "denied") {');
  const listener = src.indexOf("window.addEventListener(PUSH_CHANGED_EVENT, onChanged)");
  const permission = src.indexOf('status.addEventListener("change", onPermissionChange)');
  assert.ok(denied !== -1 && listener > denied && permission > listener, "the denied check precedes both listeners");
  const between = src.slice(denied, listener).replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(between, /\breturn\b/, "no early return between the denied check and the listeners");
  // The unsupported-browser bail-out is the only early return in the mount effect.
  const unsupported = src.indexOf('setState("unsupported");');
  assert.ok(unsupported !== -1 && unsupported < denied);
});
