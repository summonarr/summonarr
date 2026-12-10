// getUserRecommendations (src/lib/recommendations.ts) reads up to a few hundred
// stored rows per home load. Each row's `reasonSeeds` JSON holds the full
// per-pick seed list, which only /for-you and /api/recommendations render, so
// the read names its columns and loads that one only when it was asked for.
//
// Pinned by source: the behaviour around `includeSeeds` (what reaches the wire)
// is covered in tests/recommendations.test.mts, whose in-memory prisma ignores
// `select` and so cannot see which columns the query loads.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const SOURCE = readFileSync(new URL("../src/lib/recommendations.ts", import.meta.url), "utf8");

function shelfRead(): string {
  const start = SOURCE.indexOf("export async function getUserRecommendations(");
  assert.ok(start > 0, "getUserRecommendations not found");
  const at = SOURCE.indexOf("prisma.userRecommendation.findMany({", start);
  const end = SOURCE.indexOf("if (cached.length === 0)", at);
  assert.ok(at > start && end > at, "the shelf read not found");
  return SOURCE.slice(at, end);
}

test("the shelf read selects its columns and loads the seed list only with includeSeeds", () => {
  const call = shelfRead();
  assert.match(call, /\bselect:\s*\{/, "an explicit select — never every column");
  const mentions = call.split("\n").filter((line) => /\breasonSeeds\b/.test(line) && !line.trim().startsWith("//"));
  assert.equal(mentions.length, 1);
  assert.match(mentions[0], /includeSeeds\s*\?\s*\{\s*reasonSeeds:\s*true\s*\}\s*:\s*\{\}/);
  // Columns nothing on the read path uses stay out.
  for (const column of ["score", "computedAt"]) {
    assert.doesNotMatch(call, new RegExp(`\\b${column}:\\s*true`), `${column} is not read`);
  }
  // What the row mapper and the drift filter do read.
  for (const column of [
    "tmdbId", "mediaType", "title", "overview", "posterPath", "backdropPath", "releaseDate", "voteAverage",
    "reasonTmdbId", "reasonTitle", "reasonMediaType", "reasonSource", "seedCount",
  ]) {
    assert.match(call, new RegExp(`\\b${column}:\\s*true`), `${column} is selected`);
  }
});
