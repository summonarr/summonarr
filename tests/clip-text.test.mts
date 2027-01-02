// clipText (src/lib/clip-text.ts), and that clips feeding jsonb, a push or Discord use it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { clipText, wellFormedJson } from "../src/lib/clip-text.ts";

test("clipText cuts at max units and never inside a surrogate pair", () => {
  assert.equal(clipText("abcdef", 3), "abc");
  assert.equal(clipText("abc", 3), "abc");
  assert.equal(clipText("ab\u{1F600}c", 3), "ab", "the cut falls inside the emoji");
  assert.equal(clipText("ab\u{1F600}c", 4), "ab\u{1F600}", "a whole emoji that fits is kept");
  assert.equal(clipText("ab\u{1F600}", 4), "ab\u{1F600}");
  assert.equal(clipText("\u{1F600}", 1), "");
  assert.equal(clipText("abc", 0), "");
});

test("wellFormedJson repairs strings at any depth and leaves other values alone", () => {
  assert.deepEqual(
    wellFormedJson({ a: "x\ud83d", b: { c: ["\ude00y", "\u{1F600}"] }, n: 1, z: null, t: true }),
    { a: "x\ufffd", b: { c: ["\ufffdy", "\u{1F600}"] }, n: 1, z: null, t: true },
  );
});

test("the notification writers clip user text only through clipText", () => {
  for (const f of ["issue-reply-notify", "request-comment-notify", "issue-transitions", "notification-data", "issue-playback-context"]) {
    const src = readFileSync(new URL(`../src/lib/${f}.ts`, import.meta.url), "utf8");
    assert.match(src, /clipText\(/, f);
    assert.doesNotMatch(src, /\b(?:text|res|title|body)\.slice\(0,/, `${f}: a raw slice can split an emoji`);
  }
});
