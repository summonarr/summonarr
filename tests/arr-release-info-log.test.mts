// The "TMDB release dates failed" warning keeps a ledger of its own
// (src/lib/arr-release-info-log.ts). It used to share log-dedup's map, which is
// sized for a key space bounded by admin config and clears wholesale past 256
// keys: a TMDB outage across a few hundred pending movies wiped it per title,
// so every failing title logged again on every pass and every unrelated
// steady-state warning was re-emitted.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const lines: string[] = [];
console.warn = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); };

const { warnOnChange, resetLogDedup } = await import("../src/lib/log-dedup.ts");
const { MAX_RELEASE_INFO_WARNINGS, forgetReleaseInfoWarning, resetReleaseInfoWarnings, warnReleaseInfoOnChange } =
  await import("../src/lib/arr-release-info-log.ts");

beforeEach(() => {
  lines.length = 0;
  resetLogDedup();
  resetReleaseInfoWarnings();
});

test("one line per title per condition: an unchanged failure is silent, a changed one logs, a success re-arms it", () => {
  warnReleaseInfoOnChange(603, "429", "a");
  warnReleaseInfoOnChange(603, "429", "a");
  warnReleaseInfoOnChange(604, "429", "b");
  assert.deepEqual(lines, ["a", "b"]);
  warnReleaseInfoOnChange(603, "500", "c");
  assert.deepEqual(lines, ["a", "b", "c"]);
  forgetReleaseInfoWarning(603);
  warnReleaseInfoOnChange(603, "500", "d");
  assert.deepEqual(lines, ["a", "b", "c", "d"]);
});

test("an outage across hundreds of titles logs each title once per pass set and leaves the shared warnings suppressed", () => {
  warnOnChange("jellyfin-dupes:Movie:default", "90", "steady");
  lines.length = 0;
  const titles = 1000;
  assert.ok(titles > 256 && titles < MAX_RELEASE_INFO_WARNINGS);
  for (let pass = 0; pass < 3; pass++) {
    for (let id = 1; id <= titles; id++) warnReleaseInfoOnChange(id, "503", `release dates for ${id}`);
  }
  assert.equal(lines.length, titles, "the second and third passes log nothing");
  warnOnChange("jellyfin-dupes:Movie:default", "90", "steady");
  assert.equal(lines.length, titles, "an unrelated unchanged warning stays suppressed");
});

test("past the cap only the oldest title is forgotten", () => {
  for (let id = 1; id <= MAX_RELEASE_INFO_WARNINGS + 1; id++) warnReleaseInfoOnChange(id, "503", `m${id}`);
  lines.length = 0;
  warnReleaseInfoOnChange(MAX_RELEASE_INFO_WARNINGS + 1, "503", "newest");
  warnReleaseInfoOnChange(2, "503", "second");
  assert.deepEqual(lines, [], "everything but the oldest is still remembered");
  warnReleaseInfoOnChange(1, "503", "oldest");
  assert.deepEqual(lines, ["oldest"]);
});

test("the movie release-date read warns through this ledger, never a per-title key in the shared map", () => {
  const src = readFileSync(new URL("../src/lib/arr.ts", import.meta.url), "utf8");
  assert.ok(!src.includes("arr:release-info"), "no per-title log-dedup key");
  const fn = src.slice(src.indexOf("export async function getMovieReleaseInfo"), src.indexOf("export async function getSeriesFirstAired"));
  assert.equal((fn.match(/warnReleaseInfoOnChange\(tmdbId,/g) ?? []).length, 3);
  assert.ok(fn.includes("forgetReleaseInfoWarning(tmdbId)"));
  assert.ok(!/\bwarnOnChange\(/.test(fn));
});
