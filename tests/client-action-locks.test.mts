// Client wiring the unit loader can't render, pinned structurally (like
// tests/admin-request-queue-ui.test.mts):
//
//   - The issue card's post-action lock ("Updating…") ENDS even when the
//     refreshed row shows the same status: once the card's own refresh
//     transition settles, and in any case after a bounded timer that an
//     effect cleans up (guardrail 16: no clock read in render).
//   - The main Request button's POST is a non-idempotent submit, so its run
//     skips while one is in flight (CLAUDE.md, useAsyncAction).
//   - Text on a fixed dark scrim uses the --ds-on-scrim token, never a raw hex
//     (guardrail 42).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const between = (src: string, from: string, to: string) => {
  const a = src.indexOf(from);
  assert.ok(a >= 0, `missing ${from}`);
  const b = src.indexOf(to, a + from.length);
  assert.ok(b > a, `missing ${to} after ${from}`);
  return src.slice(a, b);
};

test("issue card: the post-action lock clears when the refresh lands, not only on a status change", () => {
  const src = read("src/components/admin/issue-actions.tsx");
  assert.match(src, /const \[refreshing, startRefresh\] = useTransition\(\);/);
  // Render-time clear once our refresh was issued and has settled.
  assert.match(
    src,
    /if \(actedFrom !== null && refreshIssued && !refreshing\) \{\s*setActedFrom\(null\);\s*setRefreshIssued\(false\);/,
  );
  // The refresh runs inside the transition, and marks itself issued.
  const helper = between(src, "function refreshAfterAction()", "\n  }\n");
  assert.match(helper, /setRefreshIssued\(false\);/);
  assert.match(helper, /requestPageRefresh\(\(\) => \{\s*setRefreshIssued\(true\);\s*startRefresh\(\(\) => router\.refresh\(\)\);/);
  // Both actions go through it; no bare refresh left behind.
  const card = between(src, "export function IssueActions(", "\n}\n");
  assert.equal(card.match(/refreshAfterAction\(\);/g)?.length, 2);
  assert.doesNotMatch(card, /requestPageRefresh\(\(\) => router\.refresh\(\)\);/);
});

test("issue card: the lock has a bounded fallback timer, set and cleared in an effect", () => {
  const src = read("src/components/admin/issue-actions.tsx");
  assert.match(src, /const ACTED_LOCK_MAX_MS = \d[\d_]*;/);
  assert.match(
    src,
    /useEffect\(\(\) => \{\s*if \(actedFrom === null\) return;\s*const timer = setTimeout\(\(\) => setActedFrom\(null\), ACTED_LOCK_MAX_MS\);\s*return \(\) => clearTimeout\(timer\);\s*\}, \[actedFrom\]\);/,
  );
});

test("request button: the main request POST skips while one is in flight", () => {
  const src = read("src/components/media/request-button.tsx");
  const fn = between(src, "async function submitRequest()", "function startOnBehalf()");
  assert.match(fn, /if \(action\.busy\("request"\)\) return;/);
  assert.match(fn, /action\.run\(\s*"request",[\s\S]*\{ ifBusy: "skip" \},\s*\);/);
  assert.match(fn, /if \(outcome === undefined\) return;/);
});

test("poster overlays use the on-scrim token, never a raw hex", () => {
  const css = read("src/app/globals.css");
  assert.match(css, /--ds-on-scrim: oklch\(1 0 0\);/);
  for (const p of ["src/components/media/media-card.tsx", "src/components/media/tv-seasons.tsx"]) {
    const src = read(p);
    assert.doesNotMatch(src, /["']#(?:fff|ffffff)["']/i, `${p} has a raw white hex`);
    assert.match(src, /var\(--ds-on-scrim\)/, `${p} should use --ds-on-scrim`);
  }
});
