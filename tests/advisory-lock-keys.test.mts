import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { XACT_LOCK_1001_KEYS, CONTENT_REPORT_XACT_LOCK_NS, lockContentReportsInTx } from "../src/lib/advisory-lock.ts";

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (/\.(ts|tsx)$/.test(name)) out.push(full);
  }
  return out;
}

test("every (1001, n) transaction lock in src is registered, and the registered keys are distinct", () => {
  const registered = Object.values(XACT_LOCK_1001_KEYS) as number[];
  assert.equal(new Set(registered).size, registered.length, "no two names share a key");
  const used = new Set<number>();
  for (const file of sourceFiles(new URL("../src", import.meta.url).pathname)) {
    for (const m of readFileSync(file, "utf8").matchAll(/pg_advisory_xact_lock\(\s*1001\s*,\s*(\d+)\s*\)/g)) {
      used.add(Number(m[1]));
    }
  }
  assert.deepEqual([...used].sort(), [...registered].sort(), "the literals in src are exactly the registered keys");
});

test("the content-report lock is taken only through lockContentReportsInTx, with its namespace as a SQL literal and the reporter bound", async () => {
  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const tx = { $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => { calls.push({ sql: strings.join("?"), values }); return 0; } };
  await lockContentReportsInTx(tx as never, "user-1");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sql, `SELECT pg_advisory_xact_lock(${CONTENT_REPORT_XACT_LOCK_NS}, hashtext(?))`);
  assert.deepEqual(calls[0].values, ["user-1"]);

  const src = new URL("../src", import.meta.url).pathname;
  const typed: string[] = [];
  for (const file of sourceFiles(src)) {
    if (file.endsWith("/lib/advisory-lock.ts")) continue;
    if (new RegExp(`pg_advisory_xact_lock\\(\\s*${CONTENT_REPORT_XACT_LOCK_NS}\\b`).test(readFileSync(file, "utf8"))) typed.push(file);
  }
  assert.deepEqual(typed, [], "no other file re-types the (4640, n) pair");
  assert.match(readFileSync(join(src, "app/api/report/route.ts"), "utf8"), /lockContentReportsInTx\(tx, /, "the report route takes the named lock");
});
