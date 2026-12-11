// The settings System tab counts a table it reports several figures for in ONE
// pass: every figure is a FILTER over the same scan, never a scalar subquery
// per figure. Pinned over a stubbed $queryRaw.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.TOKEN_ENCRYPTION_KEY = "ef".repeat(32);
process.env.DATABASE_URL = "postgres://u:p@127.0.0.1:5432/db"; // never dialed

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaClientMethod } = await import("./_helpers.mts");
const { readDbCounts, dbCountQueries, dbCountTables } = await import("../src/lib/settings-db-counts.ts");

type Call = { sql: string; values: unknown[] };
let calls: Call[] = [];
let answer: Record<string, unknown>[] = [];

shadowPrismaClientMethod(prisma, "$queryRaw", async (first: TemplateStringsArray | Call, ...values: unknown[]) => {
  if (Array.isArray(first)) calls.push({ sql: (first as TemplateStringsArray).join("?"), values });
  else calls.push({ sql: (first as Call).sql, values: (first as Call).values });
  return answer;
});

beforeEach(() => {
  calls = [];
  answer = [];
});

const occurrences = (sql: string, needle: string) => sql.split(needle).length - 1;

test("each multi-figure table is read once", async () => {
  answer = [{}];
  await readDbCounts(new Date(0));
  assert.equal(calls.length, 1);
  const sql = calls[0].sql;
  for (const table of ["MediaRequest", "User", "Issue", "TmdbCache", "TmdbMediaCore"]) {
    assert.equal(occurrences(sql, `FROM "${table}"`), 1, `${table} is scanned more than once`);
  }
  assert.match(sql, /COUNT\(\*\) AS "totalRequests",COUNT\(\*\) FILTER \(WHERE "status" = 'PENDING'\) AS "pendingRequests"/);
  assert.match(sql, /COUNT\(\*\) FILTER \(WHERE "key" NOT LIKE 'omdb:%'\) AS "tmdbCacheEntries",COUNT\(\*\) FILTER \(WHERE "key" LIKE 'omdb:%'\) AS "omdbCacheEntries" FROM "TmdbCache"/);
  assert.match(sql, /\) t0 CROSS JOIN \(/);
});

test("every figure, folded or not, comes back under its own name", async () => {
  const folded = Object.values(dbCountTables()).flatMap((counts) => Object.keys(counts));
  const scalar = Object.keys(dbCountQueries(new Date(0)));
  const names = [...folded, ...scalar];
  assert.equal(new Set(names).size, names.length, "a figure is defined twice");
  answer = [Object.fromEntries(names.map((n, i) => [n, BigInt(i + 1)]))];
  const counts = await readDbCounts(new Date(0)) as Record<string, number>;
  assert.deepEqual(Object.keys(counts).sort(), [...names].sort());
  names.forEach((name, i) => assert.equal(counts[name], i + 1, name));
  for (const name of names) assert.ok(calls[0].sql.includes(`AS "${name}"`), `${name} is not a column`);
});
