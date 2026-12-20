import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// POST /api/admin/library-warm answers 200 with `tmdbUnconfigured: true` when
// there is no TMDB token: nothing was warmed. Every caller of the route must
// read that as a failure, not as a green "0 fetched" run.
for (const file of ["src/components/admin/warm-cache-button.tsx", "src/components/settings/forms/cache-management-panel.tsx", "src/components/admin/master-db-fill.ts"]) {
  test(`${file} reads a tmdbUnconfigured warm answer as a failure`, () => {
    const src = readFileSync(file, "utf8");
    assert.match(src, /tmdbUnconfigured\??\s*(?:\?\.|\)|\.)?[\s\S]{0,40}===\s*true/);
    assert.match(src, /adminManage\.library\.fill\.tmdbUnconfigured/);
  });
}
