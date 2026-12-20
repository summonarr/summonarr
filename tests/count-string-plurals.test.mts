// Count strings that name a number of things carry a singular and a plural
// form in every locale, and their callers pass a NUMERIC `count` so the
// translator can pick one ("Search 1 title?", never "Search 1 titles?").
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CATALOGS } from "../src/lib/i18n/catalogs.ts";
import { LOCALES } from "../src/lib/i18n/locales.ts";
import { createTranslator } from "../src/lib/i18n/translate.ts";

const KEYS = [
  "adminArr.missingBulk.confirmTitle",
  "adminArr.missingBulk.confirmTitleCutoff",
  "adminArr.missingBulk.confirmBody",
  "apiAdmin.arr.blocklistCountChanged",
  "adminManage.library.match.fixAll",
  "adminManage.library.match.confirmAll",
  "adminManage.library.diff.fixAll",
  "adminManage.library.match.truncated",
];

test("each count string has both forms in every locale and no plain twin", () => {
  for (const locale of LOCALES) {
    const c = CATALOGS[locale];
    for (const key of KEYS) {
      assert.equal(typeof c[`${key}_one`], "string", `${locale} ${key}_one`);
      assert.equal(typeof c[`${key}_other`], "string", `${locale} ${key}_other`);
      assert.equal(c[key], undefined, `${locale} ${key} has no plain form`);
    }
  }
});

test("English picks the singular for one and the plural otherwise", () => {
  const t = createTranslator("en", CATALOGS.en, CATALOGS.en);
  assert.equal(t("adminArr.missingBulk.confirmTitle", { count: 1 }), "Search 1 title?");
  assert.equal(t("adminArr.missingBulk.confirmTitle", { count: 3 }), "Search 3 titles?");
  assert.match(t("apiAdmin.arr.blocklistCountChanged", { count: 1 }), /has 1 entry now/);
  assert.match(t("adminManage.library.diff.fixAll", { count: 1 }), /^Fix 1 where/);
  assert.match(t("adminManage.library.match.truncated", { count: 1, n: "1" }), /^1 more flag wasn't kept/);
  assert.match(t("adminManage.library.match.truncated", { count: 1200, n: "1,200" }), /^1,200 more flags weren't kept/);
});

test("the callers pass a numeric count", () => {
  const src = (rel: string) => readFileSync(rel, "utf8");
  assert.match(
    src("src/components/admin/library-match-check.tsx"),
    /t\("adminManage\.library\.match\.truncated", \{ count: report\.truncated, n: report\.truncated\.toLocaleString\(locale\) \}\)/,
  );
  assert.match(src("src/app/api/admin/arr/blocklist/clear/route.ts"), /t\("apiAdmin\.arr\.blocklistCountChanged", \{ count \}\)/);
  assert.match(src("src/components/admin/library-diff-client.tsx"), /t\("adminManage\.library\.diff\.fixAll", \{ count: fixable\.length \}\)/);
  assert.match(src("src/components/admin/library-match-check.tsx"), /t\("adminManage\.library\.match\.fixAll", \{ count: fixable\.length \}\)/);
  const missing = src("src/components/admin/missing-report-parts.tsx");
  assert.match(missing, /confirmTitleCutoff", \{ count: confirming\.count \}/);
  assert.match(missing, /confirmBody", \{ count: confirming\.count,/);
});
