// The Plex and Jellyfin library pickers' saved selection
// (src/lib/client/library-selection.ts). A picker seeded its ticked boxes from
// the stored list and never checked them against the libraries the server lists
// now, so ids from a deleted library or an earlier server stayed selected: they
// had no checkbox, hid the "none selected = every library" hint, and were saved
// again. The sync reads any non-empty list as a strict filter, so a list of only
// such ids synced nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  librarySelectionDirty,
  librarySelectionToSave,
  parseLibrarySelection,
  reconcileLibrarySelection,
  sameLibrarySelection,
  staleLibraryIds,
} from "../src/lib/client/library-selection.ts";
import { plexHoldReason } from "../src/lib/plex-sync-guard.ts";

const form = (name: string) =>
  readFileSync(new URL(`../src/components/settings/forms/${name}`, import.meta.url), "utf8");

test("the stored list parses to trimmed, non-empty ids", () => {
  assert.deepEqual(parseLibrarySelection(" 1, 2 ,,3 "), ["1", "2", "3"]);
  assert.deepEqual(parseLibrarySelection(""), []);
});

test("ids the server no longer lists are dropped; listed ones keep their order", () => {
  assert.deepEqual(reconcileLibrarySelection(["9", "2", "1"], ["1", "2", "3"]), ["2", "1"]);
  assert.deepEqual(reconcileLibrarySelection(new Set(["a", "b"]), ["b", "a"]), ["a", "b"]);
});

test("an all-stale selection becomes empty, which saves as \"\" (every library)", () => {
  const kept = reconcileLibrarySelection(["old-1", "old-2"], ["new-1"]);
  assert.deepEqual(kept, []);
  assert.equal(kept.join(","), "");
});

test("a stale key saved beside a listed one is kept, so the sync guard's hold survives a save", () => {
  // Movies (1) and TV (2) were selected; TV was recreated in Plex as key 7.
  const toSave = librarySelectionToSave(["1", "2"], ["1", "7"]);
  assert.deepEqual(toSave, ["1", "2"]);
  assert.deepEqual(staleLibraryIds(["1", "2"], ["1", "7"]), ["2"]);
  // The guard still holds the TV rows on the next sync with what was saved...
  const sync = (selected: string[]) => plexHoldReason({
    selectedKeys: selected.length ? new Set(selected) : undefined,
    sections: [{ key: "1", type: "movie" }, { key: "7", type: "show" }],
    movieCount: 10, tvCount: 0, heldMovieRows: 10, heldTvRows: 5,
  });
  assert.equal(sync(toSave)?.kind, "missing-section");
  // ...which it would not with the stale key dropped (the wipe it exists to stop).
  assert.equal(sync(reconcileLibrarySelection(["1", "2"], ["1", "7"])), null);
  // A listed library is still deselected on purpose.
  assert.deepEqual(librarySelectionToSave(["2"], ["1", "7"]), []);
  assert.deepEqual(librarySelectionToSave(["1", "2", "7"].filter((id) => id !== "7"), ["1", "7"]), ["1", "2"]);
});

test("only an all-stale selection is dropped, to every library", () => {
  assert.deepEqual(librarySelectionToSave(["old-1", "old-2"], ["new-1"]), []);
  assert.deepEqual(librarySelectionToSave([], ["new-1"]), []);
  assert.deepEqual(librarySelectionToSave(["1", "1", "9"], ["1"]), ["1", "9"]);
});

test("an all-stale stored selection can be saved, clearing it to every library", () => {
  // Library 2 was deleted: the sync filters strictly on "2" and matches nothing.
  assert.equal(librarySelectionDirty(["2"], "2", ["1", "3"]), true);
  assert.deepEqual(librarySelectionToSave(["2"], ["1", "3"]), []);
  // Several stale ids, every one gone.
  assert.equal(librarySelectionDirty(["2", "4"], "2,4", ["1", "3"]), true);
});

test("stale ids beside a listed one never enable Save on their own", () => {
  assert.equal(librarySelectionDirty(["1", "2"], "1,2", ["1", "3"]), false);
  assert.equal(librarySelectionDirty(["2", "1"], "1,2", ["1", "3"]), false);
  assert.equal(librarySelectionDirty([], "", ["1", "3"]), false);
  assert.equal(librarySelectionDirty(["1"], "1", ["1", "3"]), false);
  // A ticked box is a change.
  assert.equal(librarySelectionDirty(["1", "2", "3"], "1,2", ["1", "3"]), true);
  assert.equal(librarySelectionDirty(["3"], "", ["1", "3"]), true);
});

test("a selection compares as a set", () => {
  assert.ok(sameLibrarySelection(["1", "2"], ["2", "1"]));
  assert.ok(!sameLibrarySelection(["1", "2"], ["1"]));
  assert.ok(!sameLibrarySelection(["1"], ["2"]));
  assert.ok(sameLibrarySelection([], []));
});

test("the default picker saves through librarySelectionToSave, and stale ids alone never enable Save", () => {
  const src = form("media-server-library.tsx");
  assert.match(src, /const toSave = librarySelectionToSave\(selected, listed\);/);
  assert.match(src, /const value = toSave\.join\(","\);/);
  assert.match(src, /await save\(\{ \[service === "plex" \? "plexLibraries" : "jellyfinLibraries"\]: value \}\)/);
  assert.match(src, /const dirty = librarySelectionDirty\(selected, initialSelected, listed\);/);
  assert.doesNotMatch(src, /effective\.join\(","\)/);
  assert.match(src, /\{effective\.length === 0 && /, `the "none selected" hint`);
  assert.doesNotMatch(src, /Array\.from\(selected\)/);
  assert.doesNotMatch(src, /selected\.size === 0/);
});

test("a named server's picker keeps a mixed selection on load and when a box is toggled", () => {
  const src = readFileSync(new URL("../src/components/settings/media-instances-manager.tsx", import.meta.url), "utf8");
  assert.match(src, /const next = librarySelectionToSave\(current, listed\.map\(\(i\) => i\.id\)\);/);
  assert.match(src, /onChange\(librarySelectionToSave\(next, listed \?\? \[\]\)\.join\(","\)\);/);
  assert.doesNotMatch(src, /reconcileLibrarySelection\(current,/);
  assert.doesNotMatch(src, /onChange\(Array\.from\(next\)\.join/);
});

test("a remounted picker starts from the last saved selection, not the page-load prop", () => {
  for (const [file, prop] of [["plex-connect-form.tsx", "initialPlexLibraries"], ["jellyfin-sync-form.tsx", "initialJellyfinLibraries"]] as const) {
    const src = form(file);
    assert.match(src, new RegExp(`const \\[savedLibraries, setSavedLibraries\\] = useState\\(${prop}\\);`), file);
    assert.match(src, /initialSelected=\{savedLibraries\}/, file);
    assert.match(src, /onSaved=\{setSavedLibraries\}/, file);
  }
});

test("the Jellyfin picker follows the SAVED config, like the Sync button (guardrail 36)", () => {
  const src = form("jellyfin-sync-form.tsx");
  assert.match(src, /\{configured && \(\s*<LibraryPicker\s+service="jellyfin"/);
  assert.doesNotMatch(src, /\{url && apiKey && \(\s*<LibraryPicker/);
});
