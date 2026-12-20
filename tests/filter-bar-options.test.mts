// The /movies and /tv filter bar's readings (src/components/media/filter-bar-options.ts).
//
//   - An active rating the list doesn't hold (a shared link's minRating=6.5,
//     ratingFilter=imdb:5) gets its own option, so the select shows the filter
//     the chip shows instead of falling back to "Any rating".
//   - A rating pick writes TMDB's own minimum or a ratingFilter, never both.
//   - Every active filter gets a removable chip, named or not.
//   - The provider order is pinned to the "en" collation (SSR = hydration).
import { test } from "node:test";
import assert from "node:assert/strict";

const o = await import("../src/components/media/filter-bar-options.ts");
const t = (key: string, vars?: Record<string, string | number>) => `${key}${vars ? JSON.stringify(vars) : ""}`;

test("the rating select always holds the active value", () => {
  const listed = o.ratingSelectOptions(t, "imdb:7");
  assert.equal(listed.length, o.RATING_OPTIONS.length, "a listed value adds nothing");
  for (const [active, label] of [["tmdb:6.5", "TMDB 6.5+"], ["imdb:5", "imdb:5"]] as const) {
    const opts = o.ratingSelectOptions(t, active);
    assert.equal(opts.length, o.RATING_OPTIONS.length + 1);
    assert.deepEqual(opts[1], { value: active, label }, active);
    assert.equal(opts[0].value, "", "Any rating stays first");
  }
  assert.equal(o.ratingSelectOptions(t, "").length, o.RATING_OPTIONS.length);
});

test("the rating value and a pick", () => {
  assert.equal(o.activeRatingValue({ minRating: "7.5" }), "tmdb:7.5");
  assert.equal(o.activeRatingValue({ ratingFilter: "rt:70", minRating: "7" }), "rt:70");
  assert.equal(o.activeRatingValue({}), "");
  assert.deepEqual(o.ratingDelta("tmdb:8"), { minRating: "8", ratingFilter: undefined });
  assert.deepEqual(o.ratingDelta("rt:70"), { ratingFilter: "rt:70", minRating: undefined });
  assert.deepEqual(o.ratingDelta(""), { minRating: undefined, ratingFilter: undefined });
});

test("every active filter has a chip, a name it can't resolve included", () => {
  const chips = o.filterChips(
    { hideAvailable: true, genreId: "999", watchProvider: "12345", keywordId: "1", sortBy: "weird.desc", certification: "R", minRating: "6.5" },
    { genres: [{ id: 28, name: "Action" }], providers: [], showCertification: false },
    t,
  );
  assert.deepEqual(chips.map((c) => [c.key, c.label]), [
    ["genre", "999"],
    ["keyword", "media.filter.keyword"],
    ["rating", "TMDB 6.5+"],
    ["provider", 'media.filter.serviceChip{"id":"12345"}'],
    ["sort", "weird.desc"],
    ["hide", "media.filter.hidingAvailable"],
  ]);
  assert.deepEqual(chips.find((c) => c.key === "rating")?.remove, { minRating: undefined, ratingFilter: undefined });
  assert.equal(o.filterChips({ hideAvailable: false, sortBy: "popularity.desc" }, { genres: [], providers: [], showCertification: true }, t).length, 0);
});

test("providers: the big services first, then by the en collation", () => {
  const names = o.sortProviders([
    { provider_id: 2, provider_name: "Zed" },
    { provider_id: 3, provider_name: "Chili" },
    { provider_id: 8, provider_name: "Netflix" },
    { provider_id: 4, provider_name: "Hulu Plus" },
  ] as never).map((p) => p.provider_name);
  assert.deepEqual(names, ["Netflix", "Chili", "Hulu Plus", "Zed"]);
});

test("vote labels group by the catalog's separator", () => {
  assert.equal(o.voteCountLabel(t, ""), "media.filter.anyVotes");
  assert.equal(o.voteCountLabel(((k: string, v?: Record<string, string | number>) => (k === "media.filter.thousandsSeparator" ? "," : `${v?.n}+`)) as never, "10000"), "10,000+");
});

test("a fixed option list gains the active value it lacks, in numeric order", () => {
  const votes = ["", "100", "500", "1000"];
  assert.deepEqual(o.optionsWithActive(votes, "500"), votes, "a listed value adds nothing");
  assert.deepEqual(o.optionsWithActive(votes, undefined), votes);
  assert.deepEqual(o.optionsWithActive(votes, ""), votes);
  assert.deepEqual(o.optionsWithActive(votes, "250"), ["", "100", "250", "500", "1000"]);
  assert.deepEqual(o.optionsWithActive(votes, "2000"), ["", "100", "500", "1000", "2000"]);
  assert.deepEqual(o.optionsWithActive(votes, "50"), ["", "50", "100", "500", "1000"], "the any entry stays first");
  assert.deepEqual(o.optionsWithActive(["", "7", "7.5"], "7.2"), ["", "7", "7.2", "7.5"]);
  assert.notEqual(o.optionsWithActive(votes, "500"), votes, "never the caller's own array");
});

test("a labelled list gains the active value it lacks, right after the any entry", () => {
  const list = [{ value: "", label: "All" }, { value: "28", label: "Action" }, { value: "35", label: "Comedy" }];
  assert.deepEqual(o.labelledOptionsWithActive(list, "35"), list, "a listed value adds nothing");
  assert.deepEqual(o.labelledOptionsWithActive(list, undefined), list);
  const added = o.labelledOptionsWithActive(list, "99999", (v) => `#${v}`);
  assert.deepEqual(added.map((x) => x.value), ["", "99999", "28", "35"]);
  assert.equal(added[1].label, "#99999");
  // A genre list that failed to load still shows the applied filter.
  assert.deepEqual(o.labelledOptionsWithActive([{ value: "", label: "All" }], "18").map((x) => x.value), ["", "18"]);
});

test("a year list always holds the active year, bounded or not", () => {
  const years = ["2027", "2026", "2025", "2024"];
  assert.deepEqual(o.yearOptionsWithActive(years, "2026"), years);
  assert.deepEqual(o.yearOptionsWithActive(years, "2035"), ["2035", ...years], "a future year from a link");
  assert.deepEqual(o.yearOptionsWithActive(years, "1800"), [...years, "1800"]);
  // /top: From is bounded by To. A From past the To keeps its own option.
  assert.deepEqual(o.yearOptionsWithActive(years, undefined, { max: "2025" }), ["2025", "2024"]);
  assert.deepEqual(o.yearOptionsWithActive(years, "2027", { max: "2025" }), ["2027", "2025", "2024"]);
  assert.deepEqual(o.yearOptionsWithActive(years, "2024", { min: "2026" }), ["2027", "2026", "2024"]);
});

test("every filter dropdown is built through an active-holding list", async () => {
  const { readFileSync } = await import("node:fs");
  const bar = readFileSync(new URL("../src/components/media/filter-bar.tsx", import.meta.url), "utf8");
  for (const active of ["f.genreId", "f.watchProvider", "f.certification"]) {
    assert.match(bar, new RegExp(`\\],\\s*${active.replace(".", "\\.")},`), `${active} is passed to labelledOptionsWithActive`);
  }
  assert.match(bar, /yearOptionsWithActive\(years, f\.fromYear\)/);
  assert.match(bar, /yearOptionsWithActive\(years, f\.toYear\)/);
  assert.match(bar, /sortedProviders\.length > 0 \|\| f\.watchProvider/, "an applied service shows its select even with no provider list");
  assert.doesNotMatch(bar, /\.\.\.years\.map/);
  const top = readFileSync(new URL("../src/components/media/top-filter-bar.tsx", import.meta.url), "utf8");
  assert.match(top, /yearOptionsWithActive\(years, f\.fromYear, \{ max: f\.toYear \}\)/);
  assert.match(top, /yearOptionsWithActive\(years, f\.toYear, \{ min: f\.fromYear \}\)/);
  assert.doesNotMatch(top, /years\.filter\(/);
});
