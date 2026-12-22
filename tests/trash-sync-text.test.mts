// What a TRaSH apply says went wrong (src/lib/trash-sync-text.ts): the errors
// Summonarr writes are stored and audited in English and shown in the viewer's
// language; a message Radarr or Sonarr gave is shown as it came.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createTranslator, type Messages } from "../src/lib/i18n/translate.ts";
import {
  cfMissingFromProfileWarning,
  cfNotInCatalogWarning,
  CUSTOM_FORMATS_UNREADABLE,
  moreWarnings,
  noGroupMembersError,
  notConfiguredError,
  QUALITY_PROFILES_UNREADABLE,
  REMOVED_UPSTREAM_ERROR,
  requiredMembersFailedError,
  STORED_PAYLOAD_INVALID,
  trashErrorText,
} from "../src/lib/trash-sync-text.ts";

const catalog = (l: string) => JSON.parse(readFileSync(new URL(`../src/lib/i18n/messages/${l}/trash.json`, import.meta.url), "utf8")) as Messages;
const fr = createTranslator("fr", catalog("fr"), {});

test("every error and warning an apply writes is translated, its values kept", () => {
  // [text, what the translation must still carry]
  const cases: Array<[string, string[]]> = [
    [STORED_PAYLOAD_INVALID, []],
    [REMOVED_UPSTREAM_ERROR, []],
    [CUSTOM_FORMATS_UNREADABLE, []],
    [QUALITY_PROFILES_UNREADABLE, []],
    [notConfiguredError("RADARR"), ["RADARR"]],
    [notConfiguredError("SONARR (anime)"), ["SONARR (anime)"]],
    [noGroupMembersError(12), ["12"]],
    [requiredMembersFailedError("HDR, DV (x)", 0), ["HDR, DV (x)"]],
    [requiredMembersFailedError("HDR, DV, 4K", 5), ["HDR, DV, 4K", "5"]],
    [cfMissingFromProfileWarning("HDR: 400 — bad\nfield"), ["HDR: 400 — bad\nfield"]],
    [cfNotInCatalogWarning("abc123"), ["abc123"]],
    [moreWarnings(3), ["3"]],
  ];
  for (const [text, kept] of cases) {
    const shown = trashErrorText(fr, text);
    assert.notEqual(shown, text, text);
    assert.doesNotMatch(shown, /^trash\.|\{\w+\}/, `a real French line, every placeholder filled: ${shown}`);
    for (const value of kept) assert.ok(shown.includes(value), `${shown} keeps ${value}`);
  }
  assert.ok(!trashErrorText(fr, requiredMembersFailedError("HDR", 0)).includes("+"));
});

test("a message from Radarr or Sonarr is shown as it came", () => {
  for (const text of ["400 — Name: Must be unique", "Unexpected response from /api/v3/customformat: not a list", "My indexer is not configured"]) {
    assert.equal(trashErrorText(fr, text), text);
  }
});
