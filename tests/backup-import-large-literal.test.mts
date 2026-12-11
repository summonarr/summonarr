// A restore must accept a quoted value of any size. The literal check used a
// regex whose quoted-string branch cost one engine stack frame per character,
// so one value of a few MB threw a RangeError and the whole backup was refused.
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32); // prisma.ts pulls in token-crypto
process.env.NEXTAUTH_SECRET = "backup-import-literal-test-secret-0123456789";

const { validateValuesTokens } = await import("../src/lib/backup-import.ts");

test("a 12 MB quoted value is accepted, with or without doubled quotes inside", () => {
  const big = "x".repeat(12_000_000);
  assert.equal(validateValuesTokens(`('id', '${big}', NULL) ON CONFLICT DO NOTHING`), true);
  const quoted = "it''s ".repeat(2_000_000);
  assert.equal(validateValuesTokens(`('${quoted}')`), true);
});

test("a large value does not loosen the check: an unterminated string and a trailing expression are still refused", () => {
  const big = "x".repeat(12_000_000);
  assert.equal(validateValuesTokens(`('${big})`), false, "no closing quote");
  assert.equal(validateValuesTokens(`('${big}' || (SELECT 1))`), false);
  assert.equal(validateValuesTokens(`('${big}'), ((SELECT 1))`), false, "a second tuple");
});

test("the literal rules are unchanged for ordinary values", () => {
  assert.equal(validateValuesTokens(`('a', NULL, TRUE, FALSE, -1.5e+3, 42, 'it''s')`), true);
  assert.equal(validateValuesTokens(`('a')  ON CONFLICT ("id") DO NOTHING`), true);
  assert.equal(validateValuesTokens(`()`), true);
  for (const bad of [
    `(now())`,
    `(DEFAULT)`,
    `((SELECT 1))`,
    `('a'::text)`,
    `(1 2)`,
    `('a''')x`,
    `(E'a')`,
    `('a') ON CONFLICT ("id") DO UPDATE SET "v" = 1`,
    `('a'`,
    `'a')`,
    `(1.)`,
    `(null)`,
  ]) {
    assert.equal(validateValuesTokens(bad), false, bad);
  }
});
