// Every DateTime column is `timestamp` WITHOUT a time zone holding UTC (Prisma
// writes and reads it so), and nothing pins the pool's session zone. A bare NOW()
// is converted to the SESSION's wall clock when it is stored in or compared with
// such a column, so on a Postgres whose TimeZone is not UTC it is hours off. Raw
// SQL therefore says NOW() AT TIME ZONE 'UTC'. The behaviour is proven against a
// real database in tests/db/non-utc-session.test.mts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = resolve(fileURLToPath(import.meta.url), "../..");
// `now() AT TIME ZONE <any zone>` is explicit about its zone (the statistics
// zone) and passes.
const BARE =
  /\b(?:(?:now|transaction_timestamp|statement_timestamp|clock_timestamp)\s*\(\s*\)|current_timestamp|localtimestamp|current_date|current_time|localtime)(?![\w(])(?!\s+AT\s+TIME\s+ZONE\b)/i;

function walkSrc(dir = "src", out: string[] = []): string[] {
  for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (rel.includes("/generated/")) continue;
    if (entry.isDirectory()) walkSrc(rel, out);
    else if (/\.tsx?$/.test(rel)) out.push(rel);
  }
  return out;
}

// String and template TEXT only: code (`Date.now()`, also inside `${…}`) and
// comments are not SQL.
function bareNows(rel: string, text: string): string[] {
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const hits: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      for (const line of node.text.split("\n")) {
        if (BARE.test(line)) hits.push(`${rel}: ${line.trim()}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

test("the scan flags a bare clock and passes one that names its zone", () => {
  const bad = ["sql`SET a = NOW()`", "sql`a < now() - ${x}`", 'q("a = CURRENT_TIMESTAMP")', "sql`${x} >= CURRENT_DATE`", "sql`a = clock_timestamp()`"];
  for (const code of bad) assert.equal(bareNows("x.ts", code).length, 1, code);
  const good = ["sql`a = NOW() AT TIME ZONE 'UTC'`", "sql`(now() AT TIME ZONE ${z}::text)::date`", "f(`${Date.now()}`)", "// NOW()\nf()"];
  for (const code of good) assert.deepEqual(bareNows("x.ts", code), [], code);
});

test("no raw SQL in src uses the session's clock", () => {
  assert.deepEqual(walkSrc().flatMap((rel) => bareNows(rel, readFileSync(join(ROOT, rel), "utf8"))), []);
});
