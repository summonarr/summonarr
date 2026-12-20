// The TRaSH admin cards clear a finished action's message on a timer. Those
// timers must never touch a RUNNING action: a reset from the previous click
// that set "running" back to "idle" re-enabled Apply / Sync Now / Refresh while
// the request was still in flight, and an unconditional reset also wiped an
// error the admin had not read yet. So every reset goes through useDelayed (one
// timer per message, cancelled when its action starts again) and only moves
// the state it was scheduled for ("ok", or a timed "error") back to "idle".
//
// A source pin, not a render test: the suite has no DOM (docs/testing.md).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

const DIR = new URL("../src/components/admin/trash-guides/", import.meta.url);
const files = readdirSync(DIR).filter((f) => /\.tsx?$/.test(f));

test("no TRaSH card schedules a bare setTimeout (it can't be cancelled when the action restarts)", () => {
  for (const f of files) {
    const src = readFileSync(new URL(f, DIR), "utf8");
    assert.ok(!/\bsetTimeout\(/.test(src), `${f}: use useDelayed, not setTimeout`);
  }
});

test("every delayed action-state reset only moves its own state back to idle", () => {
  const seenIn = new Set<string>();
  for (const f of files) {
    const src = readFileSync(new URL(f, DIR), "utf8");
    for (const m of src.matchAll(/later\w*\(\(\) => (set\w*State)\(([^;]*?)\), \d+\)/g)) {
      seenIn.add(f);
      assert.match(
        m[2],
        /^\(s\) => \(s === "(ok|error)" \? "idle" : s\)$/,
        `${f}: ${m[1]} reset must be (s) => (s === "ok" ? "idle" : s) — never clear "running"`,
      );
    }
  }
  // Non-vacuity: the one run state machine every long action goes through
  // (Refresh Catalog, Apply on both cards, Sync Now) was found.
  assert.ok(seenIn.has("use-trash-run.ts"), `expected the run hook's delayed reset, found it in: ${[...seenIn].join(", ")}`);
});

test("the cards' long actions all run through the one state machine", () => {
  const read = (f: string) => readFileSync(new URL(f, DIR), "utf8");
  for (const f of ["use-catalog-refresh.ts", "spec-section.tsx", "starter-pack-card.tsx", "sync-settings-card.tsx"]) {
    assert.match(read(f), /useTrashRun\(\)/, `${f} runs through useTrashRun`);
    assert.doesNotMatch(read(f), /useDelayed\(/, `${f} keeps no timer of its own`);
  }
  // The Settings switches and the token save through the house settings save (guardrail 10).
  for (const f of ["sync-settings-card.tsx", "github-token-card.tsx"]) {
    assert.match(read(f), /useSettingsSave\(/, `${f} saves through useSettingsSave`);
    assert.doesNotMatch(read(f), /\/api\/settings/, `${f} sends no hand-rolled settings PATCH`);
  }
});

test("the spec status read applies only the newest read's answer, so an older reload never overwrites a newer one", () => {
  const src = readFileSync(new URL("spec-section.tsx", DIR), "utf8");
  const hook = src.slice(src.indexOf("export function useSpecStatus("), src.indexOf("return { specs, loaded, loadError, reload };"));
  const load = hook.slice(hook.indexOf("const load = useCallback("));
  // Every read takes a number before it fetches…
  assert.match(load, /^const load = useCallback\(async \(signal\?: AbortSignal\) => \{\s*const mine = \+\+latestRead\.current;\s*const res = await fetchJson\(/);
  // …and a superseded one writes nothing.
  const guard = load.indexOf("if (mine !== latestRead.current) return;");
  assert.ok(guard !== -1, "a superseded read is dropped");
  for (const write of ["setSpecs(", "setLoadError(", "setLoaded("]) {
    assert.ok(guard < load.indexOf(write), `${write} only after the newest-read check`);
  }
  // Reloads go through the same load (no second unguarded reader).
  assert.match(hook, /const reload = useCallback\(\(\) => load\(\), \[load\]\);/);
});
