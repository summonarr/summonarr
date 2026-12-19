// The page-boundary check of the Jellyfin offset walks (acceptPage,
// src/lib/jellyfin-paging.ts). Each page is fetched with one item past its
// end; the next page must start with that item. One item ADDED before the
// boundary shifts the listing up, so the next page starts with the previous
// page's last kept item instead — a harmless re-read that is dropped, accepted
// only when the listing's count grew by it. A DELETE before the boundary, or an
// existing item MOVING into the part already read, skips an item and is drift.
import { test } from "node:test";
import assert from "node:assert/strict";
import { acceptPage, firstPage } from "../src/lib/jellyfin-paging.ts";

const ids = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ Id: `i${from + i}` }));
const idsOf = (items: unknown[]) => items.map((x) => (x as { Id: string }).Id);

test("a page that starts with the expected boundary item is accepted as it came", () => {
  const p0 = firstPage(ids(0, 4), 3);
  assert.deepEqual(idsOf(p0.kept), ["i0", "i1", "i2"]);
  const p1 = acceptPage(p0.next, ids(3, 4), 3);
  assert.ok(p1.ok);
  assert.deepEqual(idsOf(p1.kept), ["i3", "i4", "i5"]);
});

test("one item added before the boundary: the re-read item is dropped and the page keeps the rest", () => {
  const p0 = firstPage(ids(0, 4), 3, 10);
  // Listing now i0 NEW i1 i2 i3 … (11 items): StartIndex 3 serves i2 i3 i4 i5.
  const p1 = acceptPage(p0.next, ids(2, 4), 3, 11);
  assert.ok(p1.ok, "an insert is not drift");
  assert.deepEqual(idsOf(p1.kept), ["i3", "i4", "i5"], "no duplicate, nothing lost");
  // While the shift holds, the next page starts with p1's last item again.
  const p2 = acceptPage(p1.next, ids(5, 4), 3, 11);
  assert.ok(p2.ok);
  assert.deepEqual(idsOf(p2.kept), ["i6", "i7", "i8"]);
  // The last page: short after the drop ends the walk.
  const p3 = acceptPage(p2.next, ids(8, 2), 3, 11);
  assert.ok(p3.ok);
  assert.deepEqual(idsOf(p3.kept), ["i9"]);
});

test("one item deleted before the boundary is still drift", () => {
  const p0 = firstPage(ids(0, 4), 3);
  // Listing now i0 i2 i3 i4 …: StartIndex 3 serves i4 — i3 was skipped.
  assert.equal(acceptPage(p0.next, ids(4, 4), 3).ok, false);
});

test("the re-read item must be followed by the expected one, else it is drift", () => {
  const p0 = firstPage(ids(0, 4), 3);
  assert.equal(acceptPage(p0.next, [{ Id: "i2" }, { Id: "i4" }, { Id: "i5" }], 3).ok, false, "insert plus a delete skips i3");
  assert.equal(acceptPage(p0.next, [{ Id: "i2" }], 3).ok, false, "the expected item is gone");
  assert.equal(acceptPage(p0.next, [], 3).ok, false, "an empty page where an item was expected");
});

test("after an absorbed shift, a page that does not start with the last kept item is drift", () => {
  const p0 = firstPage(ids(0, 4), 3, 10);
  const p1 = acceptPage(p0.next, ids(2, 4), 3, 11);
  assert.ok(p1.ok);
  // A delete undid the shift: the page starts with i6, so nothing on it can
  // show whether an item was skipped — a delete is drift.
  assert.equal(acceptPage(p1.next, ids(6, 4), 3).ok, false);
});

const named = (...names: string[]) => names.map((Id) => ({ Id }));

test("an existing item moving into the part already read is drift, not an insert", () => {
  // Listing a b c d e f g, page size 3: page 0 keeps a b c, boundary d.
  const p0 = firstPage(named("a", "b", "c", "d"), 3, 7);
  assert.deepEqual(idsOf(p0.kept), ["a", "b", "c"]);
  // f moves between b and c: a b f c d e g. StartIndex 3 serves c d e g — the
  // same shape as an insert, but the count did not grow and f would never be read.
  assert.equal(acceptPage(p0.next, named("c", "d", "e", "g"), 3, 7).ok, false);
  // The same page with the count grown by one is a real insert, and accepted.
  const p1 = acceptPage(p0.next, named("c", "d", "e", "g"), 3, 8);
  assert.ok(p1.ok);
  assert.deepEqual(idsOf(p1.kept), ["d", "e", "g"]);
});

test("a walk with no count can't prove an insert, so a shift there is drift", () => {
  const p0 = firstPage(ids(0, 4), 3);
  assert.equal(acceptPage(p0.next, ids(2, 4), 3).ok, false);
  assert.equal(acceptPage(p0.next, ids(2, 4), 3, 11).ok, false, "a count on a later page alone has nothing to compare with");
});
