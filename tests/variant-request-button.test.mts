// The 4K / named-instance request button (variant-request-button.tsx) is a
// "use client" JSX module Node cannot import, so these are source pins.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../src/components/media/variant-request-button.tsx", import.meta.url), "utf8");

test("a second click while a request is in flight sends nothing", () => {
  // Without ifBusy: "skip" the second run aborts the first and posts again.
  assert.match(source, /action\.run\(\s*"request",[\s\S]*?submitMediaRequest\([\s\S]*?\{ ifBusy: "skip" \},?\s*\)/);
});
