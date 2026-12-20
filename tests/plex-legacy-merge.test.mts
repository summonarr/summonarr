// mergeResolvedLegacyItems (src/lib/plex-legacy-resolve.ts): two legacy-agent
// items that resolve to one tmdb id must produce the SAME stored row whatever
// order the resolver handed them over in (the legacy map is filled by section
// walks that run concurrently, so arrival order varies between runs).
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
(globalThis as unknown as { prisma: unknown }).prisma = {};

const { mergeResolvedLegacyItems } = await import("../src/lib/plex-legacy-resolve.ts");
type Resolved = Parameters<typeof mergeResolvedLegacyItems>[0][number];

const data = (ratingKey: string, addedAt: Date | null = null) => ({
  filePath: `/tv/${ratingKey}`, ratingKey, title: "Show", year: null, overview: null,
  contentRating: null, addedAt,
});
const a: Resolved = { tmdbId: 7, ratingKey: "9", data: data("9") };
const b: Resolved = { tmdbId: 7, ratingKey: "10", data: data("10") };

test("the stored legacy copy does not depend on resolver arrival order", () => {
  const one = new Map();
  const two = new Map();
  mergeResolvedLegacyItems([a, b], one);
  mergeResolvedLegacyItems([b, a], two);
  assert.deepEqual(one.get(7), two.get(7));
  // prefersPlexCopy: both undated, so the greater ratingKey (numerically, "10"
  // over "9") owns the row and "9" rides along.
  assert.equal(one.get(7).ratingKey, "10");
  assert.deepEqual(one.get(7).duplicateRatingKeys, ["9"]);
});

test("the stored legacy copy is the newest one, as for a modern-agent title", () => {
  const old: Resolved = { tmdbId: 7, ratingKey: "9", data: data("9", new Date("2019-01-01T00:00:00Z")) };
  const fresh: Resolved = { tmdbId: 7, ratingKey: "50210", data: data("50210", new Date("2026-12-10T00:00:00Z")) };
  const undated: Resolved = { tmdbId: 7, ratingKey: "99999", data: data("99999") };
  for (const order of [[old, fresh, undated], [undated, fresh, old], [fresh, old, undated]]) {
    const items = new Map();
    mergeResolvedLegacyItems(order, items);
    const row = items.get(7);
    assert.equal(row.ratingKey, "50210");
    assert.equal(row.filePath, "/tv/50210");
    assert.deepEqual(row.addedAt, new Date("2026-12-10T00:00:00Z"));
    assert.deepEqual([...row.duplicateRatingKeys].sort(), ["9", "99999"]);
  }
});

test("a modern-agent row still wins over every legacy copy", () => {
  const modern = { ...data("5", new Date("2010-01-01T00:00:00Z")), filePath: "/tv/modern" };
  const items = new Map<number, Record<string, unknown>>([[7, modern]]);
  mergeResolvedLegacyItems([{ tmdbId: 7, ratingKey: "50210", data: data("50210", new Date("2026-12-10T00:00:00Z")) }], items as Map<number, never>);
  assert.equal(items.get(7)?.ratingKey, "5");
  assert.deepEqual(items.get(7)?.duplicateRatingKeys, ["50210"]);
});
