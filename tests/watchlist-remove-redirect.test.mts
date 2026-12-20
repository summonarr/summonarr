// The watchlist page's remove (src/components/watchlist/watchlist-grid.tsx):
// an auth proxy in front of the app answers an expired session's DELETE with a
// redirect to its sign-in page, which fetch follows to a 200. Only an
// unredirected 2xx is a removal — like the vote writes (vote-write.ts) — so the
// tile comes back with the remove error instead of vanishing until reload.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("watchlist remove counts only an unredirected 2xx as removed", () => {
  const src = readFileSync(new URL("../src/components/watchlist/watchlist-grid.tsx", import.meta.url), "utf8");
  assert.match(src, /if \(res\.ok && !res\.redirected\) return \{ ok: true as const \};/);
  assert.doesNotMatch(src, /return res\.ok \? \{ ok: true as const \}/);
});
