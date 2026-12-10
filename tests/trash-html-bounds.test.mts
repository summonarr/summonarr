// stripTrashHtml (src/lib/trash-html.ts) runs on the server for every stored
// quality profile and in the admin's browser, over a description the upstream
// catalog controls. Its work must stay bounded whatever that text is: the
// input is cut to a fixed length first, and the generic tag strip is a linear
// scan that removes exactly what `/<[^>]+>/g` removed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { stripTrashHtml, MAX_TRASH_DESCRIPTION_CHARS } from "../src/lib/trash-html.ts";

// The strip this module used before the scan, kept here as the reference.
function regexStrip(text: string): string {
  let prev: string;
  do {
    prev = text;
    text = text.replace(/<[^>]+>/g, "");
  } while (text !== prev);
  return text;
}

test("the tag scan removes exactly what the tag regex removed", () => {
  const cases = [
    "plain",
    "<b>x</b>",
    "<>",
    "a <> b <i>c</i>",
    "<<b>b>",
    "<scr<script>ipt>alert(1)</scr</script>ipt>",
    "tail <unterminated",
    "x > y < z",
    "<><x>y>",
    "<<<<>>>>",
    "a<b",
    "><",
    "<a<b>x</a>",
  ];
  for (const input of cases) {
    // No <br>, anchors or entities in these, and no whitespace to collapse
    // beyond what the reference gets too.
    const expected = regexStrip(input).replace(/[ \t]+/g, " ").trim();
    assert.equal(stripTrashHtml(input), expected, input);
  }
});

test("a description past the cap is cut before it is read", () => {
  const long = "word ".repeat(MAX_TRASH_DESCRIPTION_CHARS);
  assert.ok(stripTrashHtml(long).length <= MAX_TRASH_DESCRIPTION_CHARS);
  // Text under the cap is untouched by it.
  const under = "x".repeat(MAX_TRASH_DESCRIPTION_CHARS);
  assert.equal(stripTrashHtml(under), under);
});

test("a cut that lands inside a tag drops the half tag", () => {
  const filler = "y".repeat(MAX_TRASH_DESCRIPTION_CHARS - 5);
  const out = stripTrashHtml(`${filler}<a href="https://example.com/long">link</a>`);
  assert.equal(out, filler);
});

test("megabytes of unclosed tag openers finish promptly", () => {
  // Unbounded, the two tag regexes took minutes on this input. The bound is
  // loose on purpose: it separates "milliseconds" from "never returns".
  const hostile = "<a".repeat(1_000_000);
  const started = performance.now();
  const out = stripTrashHtml(hostile);
  const elapsed = performance.now() - started;
  assert.ok(out.length <= MAX_TRASH_DESCRIPTION_CHARS);
  assert.ok(elapsed < 5_000, `took ${Math.round(elapsed)} ms`);
});
