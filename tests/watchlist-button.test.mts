// The detail page's watchlist toggle (watchlist-button.tsx) is a "use client"
// JSX module Node cannot import, so these are source pins. An add can file a
// watchlist auto-request, which waits on Radarr/Sonarr before the route answers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../src/components/media/watchlist-button.tsx", import.meta.url), "utf8");

test("the add waits as long as an arr write", () => {
  assert.match(source, /timedFetch\(\s*withBasePath\("\/api\/watchlist"\),\s*\{[\s\S]*?method: "POST"[\s\S]*?\},\s*ARR_WRITE_TIMEOUT_MS,\s*\)/);
});

test("an add that ran out of time is no answer yet: no rollback, and the message says it may have gone through", () => {
  assert.match(source, /if \(next && isWriteTimeout\(err, signal\)\) return \{ kind: "no-answer" \};/);
  const branch = source.slice(source.indexOf('if (out.kind === "no-answer") {'));
  assert.ok(branch.length < source.length, "the no-answer branch exists");
  const body = branch.slice(0, branch.indexOf("return;"));
  assert.match(body, /setMsg\(t\("request\.watchlistNoAnswer"\)\)/);
  assert.doesNotMatch(body, /setOverride/, "the button keeps showing the add");
});

test("the no-answer text exists in every locale", () => {
  for (const loc of ["en", "es", "fr", "de", "pt", "it", "zh"]) {
    const catalog = JSON.parse(readFileSync(new URL(`../src/lib/i18n/messages/${loc}/request.json`, import.meta.url), "utf8")) as Record<string, string>;
    for (const key of ["request.noAnswer", "request.watchlistNoAnswer"]) assert.ok(Object.hasOwn(catalog, key), `${loc}: ${key}`);
  }
});
