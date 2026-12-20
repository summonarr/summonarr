import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// The device list is capped by its query, so the "N known" subtitle on the
// personal stats page must count from the bundle's uncapped deviceTotal, the
// same way the admin per-user page does.
test("the personal stats page counts known devices from the uncapped total", () => {
  const page = readFileSync("src/app/(app)/my-stats/page.tsx", "utf8");
  const view = readFileSync("src/components/watch-history/my-stats-view.tsx", "utf8");
  assert.match(page, /deviceTotal:\s*stats\.deviceTotal/);
  assert.match(view, /knownCount",\s*\{\s*count:\s*s\.deviceTotal\s*\?\?\s*s\.deviceList\.length/);
});
