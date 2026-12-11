// The admin nav's badges are a React context value. The activity:sessions
// frame arrives with every play-history poll (~5 s) and usually carries the
// same stream count; storing a new-but-equal object each time re-rendered both
// nav trees for the life of the tab. keepIfSameBadges hands back the object
// already shown when nothing changed, so React bails out.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const { ACTIVITY_BADGE_HREF, keepIfSameBadges, withActivityCount, withArrBadges } = await import("../src/lib/nav-badges.ts");

test("an unchanged count keeps the object already shown", () => {
  const shown = { "/admin/queue": 3, [ACTIVITY_BADGE_HREF]: 2 };
  assert.equal(keepIfSameBadges(shown, withActivityCount(shown, 2)), shown, "same streams count");
  assert.equal(keepIfSameBadges(shown, withArrBadges(shown, { "/admin/queue": 3 })), shown, "same arr answer");
  assert.equal(keepIfSameBadges(undefined, withActivityCount(undefined, 0)), undefined);
});

test("any real change is passed through", () => {
  const shown = { "/admin/queue": 3, [ACTIVITY_BADGE_HREF]: 2 };
  assert.deepEqual(keepIfSameBadges(shown, withActivityCount(shown, 4)), { "/admin/queue": 3, [ACTIVITY_BADGE_HREF]: 4 });
  assert.deepEqual(keepIfSameBadges(shown, withActivityCount(shown, 0)), { "/admin/queue": 3 }, "a badge removed");
  assert.deepEqual(keepIfSameBadges(shown, withArrBadges(shown, { "/admin/missing": 3 })), { "/admin/missing": 3, [ACTIVITY_BADGE_HREF]: 2 }, "same size, another key");
  assert.equal(keepIfSameBadges(shown, undefined), undefined, "everything cleared");
  const first = { [ACTIVITY_BADGE_HREF]: 1 };
  assert.equal(keepIfSameBadges(undefined, first), first);
});

test("the provider stores every live or polled answer through it", () => {
  const src = readFileSync(new URL("../src/components/layout/admin-nav-groups.tsx", import.meta.url), "utf8");
  const writes = src.match(/setBadges\(\(shown\) => [^\n]*/g) ?? [];
  assert.equal(writes.length, 3);
  for (const w of writes) assert.match(w, /^setBadges\(\(shown\) => keepIfSameBadges\(shown, with(ActivityCount|ArrBadges)\(shown, \w+\)\)\)/, w);
});
