// The library match check's "fixed on this page" bookkeeping
// (src/lib/client/match-check-fixes.ts, used by library-match-check.tsx).
//
// Why: an item-mode fix drops its flag from the stored report and lowers
// counts.flagged in the same transaction (dropMatchFlagInTx), and Fix all ends
// with router.refresh(), which brings that report while the component keeps its
// state. The summary subtracted every fix AGAIN ("0 flagged" over 10 listed
// rows), and the rows kept on screen for a partial-fix warning (plexConflated)
// vanished as soon as their flag left the report.
//
// Pinned: a fix counts against the report only while the report still lists
// it; a fix with a warning keeps its row after the report dropped it; a report
// from a new check voids the old fixes; and structurally the component renders
// through matchCheckView, never `counts.flagged - fixed.size`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const { activeMatchKind, matchCheckView, matchFlagKey, noMatchFixes, recordMatchFix } = await import("../src/lib/client/match-check-fixes.ts");

type Flag = { server: string; serverInstance: string; itemKey: string; kind: string };
const flag = (i: number, kind = "wrongMatch"): Flag => ({ server: i % 2 ? "plex" : "jellyfin", serverInstance: "", itemKey: `item-${i}`, kind });
const CHECKED = "2026-11-01T10:00:00.000Z";

// 30 flags: 20 fixable wrong matches, 10 the admin can't fix from here.
const all = [...Array.from({ length: 20 }, (_, i) => flag(i)), ...Array.from({ length: 10 }, (_, i) => flag(100 + i, "yearMismatch"))];
const before = { checkedAt: CHECKED, counts: { flagged: 30 }, flags: all };
const WARNED = all[3];
const WARNING = "Plex merged this item's metadata; the remap is partial.";

function fixAllTwenty() {
  let fixes = noMatchFixes<Flag>();
  for (const f of all.slice(0, 20)) fixes = recordMatchFix(fixes, CHECKED, f, f === WARNED ? WARNING : "");
  return fixes;
}

test("before the refresh: fixes come off the stored count, rows without a warning are hidden, the warned row stays in place", () => {
  const view = matchCheckView(before, fixAllTwenty());
  assert.equal(view.flagged, 10);
  assert.deepEqual(view.flags.map(matchFlagKey), [matchFlagKey(WARNED), ...all.slice(20).map(matchFlagKey)]);
  assert.equal(view.fixed.get(matchFlagKey(WARNED)), WARNING);
  assert.equal(view.fixed.get(matchFlagKey(all[0])), "");
  assert.equal(view.fixed.size, 20);
});

test("after router.refresh brings the report that dropped them: no second subtraction, and the warned row is still listed", () => {
  // dropMatchFlagInTx: the 20 flags are gone and counts.flagged went 30 → 10; checkedAt is unchanged.
  const after = { checkedAt: CHECKED, counts: { flagged: 10 }, flags: all.slice(20) };
  const view = matchCheckView(after, fixAllTwenty());
  assert.equal(view.flagged, 10, "was 0: counts.flagged (10) - fixed.size (20), clamped");
  assert.deepEqual(view.flags.map(matchFlagKey), [matchFlagKey(WARNED), ...all.slice(20).map(matchFlagKey)]);
  assert.equal(view.fixed.get(matchFlagKey(WARNED)), WARNING, "the row still shows its warning (and stays out of Fix all)");
});

test("a fix the report reflects only in part (some refreshed, some not) is counted exactly once each", () => {
  let fixes = noMatchFixes<Flag>();
  fixes = recordMatchFix(fixes, CHECKED, all[0]);
  fixes = recordMatchFix(fixes, CHECKED, all[1]);
  // The stored report already dropped all[0] (counts 29) but still lists all[1].
  const mid = { checkedAt: CHECKED, counts: { flagged: 29 }, flags: all.filter((f) => f !== all[0]) };
  const view = matchCheckView(mid, fixes);
  assert.equal(view.flagged, 28);
  assert.equal(view.flags.length, 28);
  assert.ok(!view.flags.includes(all[1]));
});

test("a report from a NEW check voids the old fixes: a re-flagged item is listed and counted again", () => {
  const fresh = { checkedAt: "2026-11-02T10:00:00.000Z", counts: { flagged: 2 }, flags: [all[0], WARNED] };
  const view = matchCheckView(fresh, fixAllTwenty());
  assert.equal(view.flagged, 2);
  assert.deepEqual(view.flags, [all[0], WARNED]);
  assert.equal(view.fixed.size, 0);
  // And a fix recorded against the new report starts a new set.
  const next = recordMatchFix(fixAllTwenty(), fresh.checkedAt, all[0]);
  assert.equal(next.checkedAt, fresh.checkedAt);
  assert.deepEqual([...next.entries.keys()], [matchFlagKey(all[0])]);
});

test("a fix finishing after a new check: recorded against the report on screen it hides its row and keeps that report's own fixes", () => {
  const fresh = { checkedAt: "2026-11-02T10:00:00.000Z", counts: { flagged: 3 }, flags: [all[0], all[1], all[2]] };
  const own = recordMatchFix(noMatchFixes<Flag>(), fresh.checkedAt, all[1]);
  // all[0]'s remap was started on the old report and lands now.
  const view = matchCheckView(fresh, recordMatchFix(own, fresh.checkedAt, all[0]));
  assert.deepEqual(view.flags, [all[2]]);
  // Under the report it was clicked on, it would void them all — why the
  // component reads the report on screen when the fix finishes.
  assert.equal(matchCheckView(fresh, recordMatchFix(own, CHECKED, all[0])).flags.length, 3);
});

test("no report: nothing to list", () => {
  assert.deepEqual(matchCheckView(null, fixAllTwenty()), { flags: [], flagged: 0, fixed: new Map() });
});

test("structural: the component lists, counts and records fixes through match-check-fixes", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(join(here, "../src/components/admin/library-match-check.tsx"), "utf8");
  assert.doesNotMatch(src, /counts\.flagged\s*-\s*fixed/, "no subtraction of every fix from the stored count");
  assert.match(src, /flagged: view\.flagged\.toLocaleString\(locale\)/);
  assert.match(src, /const view = useMemo\(\(\) => matchCheckView\(report, fixes\), \[report, fixes\]\);/);
  assert.match(src, /\(\) => view\.flags\.filter\(\(f\) => !mediaType \|\| f\.mediaType === mediaType\)/, "rows come from the view, kept warning rows included");
  // The report on screen when the fix FINISHES (no component harness here).
  assert.match(src, /useEffect\(\(\) => \{ onScreen\.current = checkedAt; \}, \[checkedAt\]\);/);
  assert.match(src, /const current = onScreen\.current;\s*setFixes\(\(prev\) => recordMatchFix\(prev, current, flag, warning\)\);\s*\}, \[\]\);/);
  assert.match(src, /onFixed\(flag, warning \?\? undefined\);/, "Fix one passes the flag itself");
  assert.match(src, /onFixed\(flag, warning \?\? undefined\);[^}]*setState\("idle"\);/, "a finished Fix never leaves its row reading as running");
  assert.match(src, /fixAll\.start\(fixable\.map\(fixAllEntryOf\), \(entry, warning\) => onFixed\(entry\.flag, warning\)\)/, "so does Fix all");
  const run = readFileSync(join(here, "../src/components/admin/fix-all-run.tsx"), "utf8");
  assert.match(run, /if \(result\.kind !== "error"\) onFixed\?\.\(entry, result\.text\);/, "the run hands each remap's warning back");
  // Check now does NOT clear the fixes before the refresh: the new report's
  // checkedAt voids them (the "NEW check" test above), and clearing first
  // brought every fixed row back with a live Fix button until it arrived.
  const check = src.slice(src.indexOf("async function check("), src.indexOf("const chip = "));
  assert.match(check, /router\.refresh\(\);/);
  assert.doesNotMatch(check, /setFixes\(/, "no reset of this session's fixes before the refresh");
  // A reverse proxy's own 502/503/504 during a long check is no answer, not a failure.
  assert.match(check, /if \(isNoAnswer\(answer\)\) \{\s*setNote\(t\(gaveUp\.reason === "unreachable" \? "adminManage\.library\.match\.noAnswer" : "adminManage\.library\.match\.stillRunning"\)\);/);
  assert.doesNotMatch(check, /answer\.status === 0/, "status 0 alone missed the proxy's timeout");
});

test("structural: Fix all can be stopped, stops on unmount, and stays mounted when the list empties", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(join(here, "../src/components/admin/library-match-check.tsx"), "utf8");
  // The run is the shared one (fix-all-run.tsx + fix-all-sequence.ts), the same as the library diff's.
  const run = readFileSync(join(here, "../src/components/admin/fix-all-run.tsx"), "utf8");
  const loop = readFileSync(join(here, "../src/lib/client/fix-all-sequence.ts"), "utf8");
  assert.match(loop, /for \(const entry of entries\) \{\s*if \(deps\.stopped\(\)\) break;/, "the loop checks the stop flag between items");
  assert.match(run, /fix: \(request, signal\) => runFixMatch\(request, \{ signal \}\),/, "each poll can be aborted");
  assert.match(run, /onTitleStart: \(ac\) => \{ abortRef\.current = ac; \},/);
  assert.match(run, /return \(\) => \{ alive\.current = false; stopRef\.current = true; abortRef\.current\?\.abort\(\); \};/, "unmount stops the run");
  assert.match(run, /if \(!alive\.current \|\| \(aborted && !stopRef\.current\)\) return;/, "nothing is written, and no refresh asked for, after the page went away; a Stop still closes the run");
  assert.match(run, /stop: \(\) => \{ stopRef\.current = true; abortRef\.current\?\.abort\(\); \},/, "Stop aborts the wait on the title in flight");
  assert.match(run, /\{state === "running" && \(\s*<button ref=\{stopButtonRef\} type="button" onClick=\{run\.stop\}/, "a Stop button while running");
  assert.match(loop, /if \(isAbortError\(err\)\) return \{ results, aborted: true, abortedEntry: entry \};/, "an abort is not a failure, and names the title left in flight");
  assert.match(run, /if \(aborted && abortedEntry\) setUnfinished\(abortedEntry\.title\);/, "a Stop says which title it left running on the server");
  assert.match(loop, /return err instanceof DOMException && err\.name === "AbortError";/);
  assert.doesNotMatch(src, /function FixAllButton|for \(const flag of flags\)/, "no private copy of the loop");
  // A run that fixed every flag empties the list; inside `flags.length > 0`
  // the button (and its summary) unmounted with it.
  const listBlock = src.slice(src.indexOf("{flags.length > 0 && ("), src.indexOf("{report && flags.length === 0 && ("));
  assert.ok(listBlock.length > 0);
  assert.doesNotMatch(listBlock, /<FixAllControl/);
  assert.match(src, /<FixAllControl run=\{fixAll\} count=\{fixable\.length\} label=\{fixAllLabel\} onConfirm=\{startFixAll\} outcomes="errors" maxWidth=\{460\} \/>/);
});

test("structural: while Fix all runs, a row's own Fix is locked for an item the run still has to do", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(join(here, "../src/components/admin/library-match-check.tsx"), "utf8");
  assert.match(src, /locked=\{fixAll\.pending\.has\(flagKey\(f\)\)\}/);
  assert.match(src, /return \{ key: flagKey\(flag\), /, "the run's key is the row's key");
  const one = src.slice(src.indexOf("function FixOneButton("), src.indexOf("function FlagRow("));
  assert.match(one, /disabled=\{state === "running" \|\| locked\}/);
  assert.match(one, /onClick=\{run\} disabled=\{locked\}/, "an open confirm can't start it either");
  const run = readFileSync(join(here, "../src/components/admin/fix-all-run.tsx"), "utf8");
  assert.match(run, /setPending\(new Set\(entries\.map\(\(e\) => e\.key\)\)\);/);
  assert.match(run, /next\.delete\(entry\.key\);/, "a row unlocks once the run answered it");
});

test("structural: each confirm moves focus to its Cancel and back to the button that opened it", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const read = (p: string) => readFileSync(join(here, p), "utf8");
  const src = read("../src/components/admin/library-match-check.tsx");
  for (const [name, body] of [
    ["FixOneButton", src.slice(src.indexOf("function FixOneButton("), src.indexOf("function FlagRow("))],
    // The library diff's and the match check's Fix all (the hook and its control).
    ["the shared Fix all", read("../src/components/admin/fix-all-run.tsx")],
    ["MasterDbFillButton", read("../src/components/admin/master-db-fill-button.tsx")],
  ] as const) {
    assert.match(body, /=== "confirm"\) cancelRef\.current\?\.focus\(\);/, `${name}: Cancel takes focus`);
    assert.match(body, /ref=\{cancelRef\}/, name);
    assert.match(body, /ref=\{triggerRef\}/, name);
    assert.match(body, /triggerRef\.current\?\.focus\(\);/, `${name}: focus returns to the opener`);
    assert.match(
      body,
      /onClick=\{\(\) => \{ refocus\.current = true; (set(State|Phase)\("idle"\)|run\.cancelConfirm\(\)); \}\}/,
      `${name}: Cancel asks for it back`,
    );
  }
  const run = read("../src/components/admin/fix-all-run.tsx");
  assert.match(run, /else if \(state === "running"\) stopButtonRef\.current\?\.focus\(\);/, "Stop takes focus while running");
  assert.match(run, /onClick=\{\(\) => \{ refocus\.current = true; onConfirm\(\); \}\}/, "a run's end hands focus back to the button too");
});

test("the kind filter in effect falls back to all once the picked kind has no flags, and the chips' look follows it", () => {
  const counts = { wrongMatch: 2, noTmdbId: 0, yearMismatch: 0 };
  assert.equal(activeMatchKind("wrongMatch", counts), "wrongMatch");
  assert.equal(activeMatchKind("yearMismatch", counts), "all");
  assert.equal(activeMatchKind<keyof typeof counts>("all", counts), "all");

  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../src/components/admin/library-match-check.tsx"), "utf8");
  const chip = src.slice(src.indexOf("const chip = "), src.indexOf("<section", src.indexOf("const chip = ")));
  assert.match(chip, /const pressed = activeKind === value;/);
  assert.match(chip, /aria-pressed=\{pressed\}/);
  assert.match(chip, /background: pressed \?/);
  assert.match(chip, /color: pressed \?/);
  assert.doesNotMatch(chip, /\bkind === value/, "the raw pick never decides a chip's state");
});

// The empty-list verdict: green "clean" only when every source was read AND
// every flag found was stored. Fixing every stored flag of a truncated report
// leaves `truncated` mismatches nobody has listed.
const { matchEmptyVerdict } = await import("../src/lib/client/match-check-fixes.ts");

test("empty verdict: clean only with every source read and nothing truncated", () => {
  assert.equal(matchEmptyVerdict(0, 0, 0), "clean");
  assert.equal(matchEmptyVerdict(0, 1, 0), "cleanPartial");
  assert.equal(matchEmptyVerdict(0, 0, 40), "cleanTruncated");
  assert.equal(matchEmptyVerdict(0, 1, 40), "cleanPartial");
  assert.equal(matchEmptyVerdict(3, 0, 40), "noneOfType");
});

test("the component picks its empty line through matchEmptyVerdict, with success colour only for clean", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(join(here, "../src/components/admin/library-match-check.tsx"), "utf8");
  assert.match(src, /matchEmptyVerdict\(view\.flags\.length, unread\.length, report\.truncated\)/);
  assert.match(src, /verdict === "clean" \? "var\(--ds-success\)"/);
});
