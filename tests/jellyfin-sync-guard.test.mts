// jellyfinHoldReason (src/lib/jellyfin-sync-guard.ts): when the sync orchestrator
// holds a Jellyfin instance back instead of replacing its rows with a short answer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { jellyfinHoldNeedsCounts, jellyfinHoldReason } from "../src/lib/jellyfin-sync-guard.ts";

const MOVIES = { id: "m1", collectionType: "movies" };
const SHOWS = { id: "s1", collectionType: "tvshows" };
const base = { selectedIds: undefined, folders: [MOVIES, SHOWS], movieCount: 10, tvCount: 5, heldMovieRows: 10, heldTvRows: 5 };

test("a full answer is never held and needs no DB read", () => {
  assert.equal(jellyfinHoldReason(base), null);
  assert.equal(jellyfinHoldNeedsCounts(base), false);
});

test("nothing stored means nothing to protect", () => {
  assert.equal(jellyfinHoldReason({ ...base, movieCount: 0, tvCount: 0, heldMovieRows: 0, heldTvRows: 0 }), null);
});

test("both types empty with rows stored is held", () => {
  assert.deepEqual(jellyfinHoldReason({ ...base, movieCount: 0, tvCount: 0 }), { kind: "empty" });
});

test("a covered type answering empty with its rows stored is held (mid-scan)", () => {
  assert.deepEqual(jellyfinHoldReason({ ...base, tvCount: 0 }), { kind: "empty-type", mediaType: "TV" });
  assert.deepEqual(jellyfinHoldReason({ ...base, movieCount: 0 }), { kind: "empty-type", mediaType: "MOVIE" });
});

test("a selected library id the server no longer lists is held when its type came back empty", () => {
  const input = { ...base, selectedIds: new Set(["m1", "s1"]), folders: [MOVIES, { id: "s2", collectionType: "tvshows" }], tvCount: 0 };
  assert.deepEqual(jellyfinHoldReason(input), { kind: "missing-library", ids: ["s1"], mediaType: "TV" });
});

test("a stale id alone never holds, because the pickers keep saved ids they no longer list", () => {
  const input = { ...base, selectedIds: new Set(["m1", "s1", "s2"]), folders: [MOVIES, { id: "s2", collectionType: "tvshows" }] };
  assert.equal(jellyfinHoldNeedsCounts(input), false);
  assert.equal(jellyfinHoldReason(input), null);
});

test("deselecting a library on purpose is not held", () => {
  assert.equal(jellyfinHoldReason({ ...base, selectedIds: new Set(["m1"]), tvCount: 0 }), null);
});

test("a type with no library on the server at all is not held", () => {
  assert.equal(jellyfinHoldReason({ ...base, folders: [MOVIES], tvCount: 0 }), null);
});

test("a type with no stored rows answering empty is not held", () => {
  assert.equal(jellyfinHoldReason({ ...base, tvCount: 0, heldTvRows: 0 }), null);
});

test("a mixed or untyped library counts as holding both types: movies vanishing from it is held", () => {
  const mixed = { id: "x1", collectionType: "mixed" };
  const untyped = { id: "x2", collectionType: "" };
  assert.deepEqual(jellyfinHoldReason({ ...base, folders: [mixed, SHOWS], movieCount: 0 }), { kind: "empty-type", mediaType: "MOVIE" });
  assert.deepEqual(jellyfinHoldReason({ ...base, folders: [untyped, SHOWS], movieCount: 0 }), { kind: "empty-type", mediaType: "MOVIE" });
  // A typed TV library still never vouches for movies.
  assert.equal(jellyfinHoldReason({ ...base, folders: [SHOWS], movieCount: 0 }), null);
});

test("a selected mixed library answering no movies is held even when a typed Movies library is deselected (mid-scan)", () => {
  const mixedA = { id: "mixedA", collectionType: "mixed" };
  const kids = { id: "kids", collectionType: "movies" };
  // Only mixedA is selected; the server also lists "kids" (movies, deselected).
  // The stored movie rows came from mixedA, which is mid-scan: wiping them
  // would demote every AVAILABLE movie request.
  assert.deepEqual(
    jellyfinHoldReason({ ...base, selectedIds: new Set(["mixedA"]), folders: [mixedA, kids], movieCount: 0, tvCount: 50, heldMovieRows: 400 }),
    { kind: "empty-type", mediaType: "MOVIE" },
  );
  // Untyped, and the same for shows.
  const untyped = { id: "x2", collectionType: "" };
  assert.deepEqual(
    jellyfinHoldReason({ ...base, selectedIds: new Set(["x2"]), folders: [MOVIES, untyped], movieCount: 0 }),
    { kind: "empty-type", mediaType: "MOVIE" },
  );
  assert.deepEqual(
    jellyfinHoldReason({ ...base, selectedIds: new Set(["m1", "x2"]), folders: [MOVIES, untyped, SHOWS], tvCount: 0 }),
    { kind: "empty-type", mediaType: "TV" },
  );
});

test("a deliberately deselected Movies library beside a selected mixed library is held, not wiped — Resync clears it", () => {
  const mixed = { id: "x1", collectionType: "mixed" };
  // Stored rows carry no library of origin, so this is indistinguishable from
  // the mid-scan case above; holding (degraded, cleared by Resync) is the safe side.
  assert.deepEqual(
    jellyfinHoldReason({ ...base, selectedIds: new Set(["x1", "s1"]), folders: [MOVIES, mixed, SHOWS], movieCount: 0 }),
    { kind: "empty-type", mediaType: "MOVIE" },
  );
  // With no mixed library selected the deselection is still never held.
  assert.equal(jellyfinHoldReason({ ...base, selectedIds: new Set(["s1"]), folders: [MOVIES, mixed, SHOWS], movieCount: 0 }), null);
  // Nothing stored of the type: nothing to hold.
  assert.equal(jellyfinHoldReason({ ...base, selectedIds: new Set(["x1", "s1"]), folders: [MOVIES, mixed, SHOWS], movieCount: 0, heldMovieRows: 0 }), null);
});

test("the real protections stand beside a selected mixed library", () => {
  const mixed = { id: "x1", collectionType: "mixed" };
  // A selected Movies library still on the server answering empty: mid-scan.
  assert.deepEqual(
    jellyfinHoldReason({ ...base, selectedIds: new Set(["m1", "x1"]), folders: [MOVIES, mixed, SHOWS], movieCount: 0 }),
    { kind: "empty-type", mediaType: "MOVIE" },
  );
  // The mixed library is selected and no Movies library exists anywhere: it may hold the movies.
  assert.deepEqual(
    jellyfinHoldReason({ ...base, selectedIds: new Set(["x1", "s1"]), folders: [mixed, SHOWS], movieCount: 0 }),
    { kind: "empty-type", mediaType: "MOVIE" },
  );
  // Everything empty is held whole.
  assert.deepEqual(jellyfinHoldReason({ ...base, selectedIds: new Set(["x1"]), folders: [MOVIES, mixed], movieCount: 0, tvCount: 0 }), { kind: "empty" });
});
