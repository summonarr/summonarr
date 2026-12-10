// The poller's reuse of what a continuing session's row already stores
// (src/lib/session-poll-shared.ts): the show's TMDB id and the poster are
// resolved once per item, not again on every 5s tick — and anything short of
// "the same item of the same show, already resolved" still goes to the lookup.
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.TOKEN_ENCRYPTION_KEY ??= "ab".repeat(32);
process.env.DATABASE_URL ??= "postgresql://unit:unit@127.0.0.1:9/never_connects";

const { storedShowTmdbId, hasStoredPoster } = await import("../src/lib/session-poll-shared.ts");

const row = (over: Record<string, unknown> = {}) => ({
  sourceItemId: "ep-1", sourceShowId: "show-1", tmdbId: 1399, mediaType: "TV", posterPath: "/p.jpg", ...over,
});

test("the stored show id is reused for the same episode of the same show", () => {
  assert.equal(storedShowTmdbId(row(), "ep-1", "show-1"), 1399);
});

test("no row, another item, another show or a missing id on either side resolves again", () => {
  assert.equal(storedShowTmdbId(undefined, "ep-1", "show-1"), null);
  assert.equal(storedShowTmdbId(row(), "ep-2", "show-1"), null, "the next episode under the same key");
  assert.equal(storedShowTmdbId(row(), "ep-1", "show-2"), null);
  assert.equal(storedShowTmdbId(row({ sourceShowId: null }), "ep-1", "show-1"), null);
  assert.equal(storedShowTmdbId(row(), "", "show-1"), null);
  assert.equal(storedShowTmdbId(row(), "ep-1", undefined), null);
});

test("an unresolved or non-TV row keeps being resolved, so an unknown title still heals", () => {
  assert.equal(storedShowTmdbId(row({ tmdbId: null }), "ep-1", "show-1"), null);
  assert.equal(storedShowTmdbId(row({ tmdbId: 0 }), "ep-1", "show-1"), null);
  assert.equal(storedShowTmdbId(row({ mediaType: "MOVIE" }), "ep-1", "show-1"), null);
  assert.equal(storedShowTmdbId(row({ mediaType: null }), "ep-1", "show-1"), null);
});

test("a poster is known only for the same item resolved to the same title", () => {
  assert.equal(hasStoredPoster(row(), "ep-1", 1399, "TV"), true);
  assert.equal(hasStoredPoster(row({ posterPath: null }), "ep-1", 1399, "TV"), false, "a row without one is looked up");
  assert.equal(hasStoredPoster(row(), "ep-2", 1399, "TV"), false, "a new item's row is created with its own poster");
  assert.equal(hasStoredPoster(row(), "ep-1", 1400, "TV"), false);
  assert.equal(hasStoredPoster(row(), "ep-1", 1399, "MOVIE"), false);
  assert.equal(hasStoredPoster(row(), "ep-1", null, "TV"), false);
  assert.equal(hasStoredPoster(undefined, "ep-1", 1399, "TV"), false);
});
