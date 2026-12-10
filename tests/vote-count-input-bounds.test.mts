// The minimum-vote-count filter is a URL param, and the filter bars group its
// digits for display with a lookahead that rescans the digit run from every
// position (quadratic in its length). The value is therefore bounded where it
// is parsed (the same 9-digit rule the TMDB query applies) AND where it is
// labelled, so a hand-made URL with thousands of digits costs nothing in the
// server render.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const { voteCountLabel } = await import("../src/components/media/filter-bar-options.ts");
const { parseBrowseFilters } = await import("../src/lib/browse-filters.ts");

const t = ((key: string, vars?: Record<string, string | number>) =>
  key === "media.filter.thousandsSeparator" ? "," : `${vars?.n ?? key}`) as never;

test("the label groups a real count and never runs the grouping over a long or non-numeric value", () => {
  assert.equal(voteCountLabel(t, "1000"), "1,000");
  assert.equal(voteCountLabel(t, "123456789"), "123,456,789");
  const huge = "9".repeat(60_000);
  const started = process.hrtime.bigint();
  const label = voteCountLabel(t, huge);
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.equal(label, "9".repeat(20), "shown cut, ungrouped");
  // Grouping 60,000 digits takes seconds; the bounded path is a slice.
  assert.ok(ms < 500, `took ${ms} ms`);
  assert.equal(voteCountLabel(t, "12ab"), "12ab");
});

test("the browse parse drops a vote count the TMDB query would ignore", () => {
  const parse = (v: string) => parseBrowseFilters((k) => (k === "minVoteCount" ? v : null)).minVoteCount;
  assert.equal(parse("500"), "500");
  assert.equal(parse("999999999"), "999999999");
  assert.equal(parse("1234567890"), undefined, "ten digits");
  assert.equal(parse("9".repeat(15_000)), undefined);
  assert.equal(parse("12ab"), undefined);
});

test("the /top parse caps its vote count the same way", () => {
  const src = readFileSync(new URL("../src/lib/top-rated.ts", import.meta.url), "utf8");
  assert.match(src, /const COUNT = \/\^\\d\{1,9\}\$\/;/);
  assert.match(src, /minVotes: valid\("minVotes", COUNT\),/);
});
