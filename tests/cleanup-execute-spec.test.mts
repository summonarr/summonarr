// The cleanup execute result's `reason` / `bookkeepingError` descriptions in the
// OpenAPI document (guardrail 25) name every case executeCleanupTitle sends
// them in: a changed title, a re-check that could not be read, and a stamp
// write that failed — the last two carrying both fields.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const { spec } = await import("../src/lib/openapi/spec.ts");

type Schema = { description?: string; properties?: Record<string, Schema> };

function findResultProps(node: unknown): Record<string, Schema> | null {
  if (node === null || typeof node !== "object") return null;
  const props = (node as Schema).properties;
  if (props && "reason" in props && "bookkeepingError" in props && "changedSinceConfirmation" in props) return props;
  for (const value of Object.values(node)) {
    const found = findResultProps(value);
    if (found) return found;
  }
  return null;
}

test("the execute result's reason and bookkeepingError descriptions cover every producer", () => {
  const props = findResultProps(spec);
  assert.ok(props, "cleanup execute result schema not found");
  const reason = props.reason.description ?? "";
  const bookkeeping = props.bookkeepingError.description ?? "";

  // Every `reason:` the executor writes is one of the three described cases.
  const src = readFileSync(new URL("../src/lib/library-cleanup-execute.ts", import.meta.url), "utf8");
  const producers = [...src.matchAll(/^\s+(?:changedSinceConfirmation: true, )?reason: ctx\.(\w+)/gm)].map((m) => m[1]).sort();
  assert.deepEqual(producers, ["changedReason", "recheckFailedReason", "stampFailedReason"]);

  assert.match(reason, /changedSinceConfirmation/);
  assert.match(reason, /re-check could not be read/);
  assert.match(reason, /stamp could not be written/);
  assert.doesNotMatch(reason, /\balone\b/);
  assert.match(bookkeeping, /re-check could not be read/);
  assert.match(bookkeeping, /stamp could not be written/);
});
