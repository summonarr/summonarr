// A watch-history page load must leave pool connections for everyone else: at
// most two statements in flight per request, and overlapping first pages share
// one set of scope-wide figures. Counted over stubbed delegates.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.TOKEN_ENCRYPTION_KEY = "ef".repeat(32);
process.env.DATABASE_URL = "postgres://u:p@127.0.0.1:5432/db"; // never dialed

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaClientMethod, shadowPrismaModel } = await import("./_helpers.mts");
const { getMyWatchHistory } = await import("../src/lib/my-watch-history.ts");

let inFlight = 0;
let peak = 0;
let ops: string[] = [];

// Every statement stays open across a few turns of the event loop, so
// statements started together are seen together.
async function statement<T>(name: string, value: T): Promise<T> {
  ops.push(name);
  inFlight++;
  peak = Math.max(peak, inFlight);
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  inFlight--;
  return value;
}

shadowPrismaModel(prisma, "user", {
  findUnique: async () => ({ plexUserId: null, jellyfinUserId: null }),
});
shadowPrismaModel(prisma, "mediaServerUser", {
  findMany: async () => [{ id: "msu-1" }],
});
shadowPrismaModel(prisma, "playHistory", {
  count: () => statement("count", 7),
  aggregate: () => statement("aggregate", { _sum: { playDuration: 900 } }),
});
shadowPrismaClientMethod(prisma, "$queryRaw", (q: { sql: string }) =>
  q.sql.includes("COUNT(DISTINCT") ? statement("total", [{ total: 3 }]) : statement("page", []),
);

beforeEach(() => {
  inFlight = 0;
  peak = 0;
  ops = [];
});

test("a first page holds at most two statements at once", async () => {
  const page = await getMyWatchHistory("user-a");
  assert.equal(page.total, 3);
  assert.deepEqual(page.stats, { plays: 7, playSeconds: 900 });
  assert.deepEqual([...ops].sort(), ["aggregate", "count", "page", "total"]);
  assert.ok(peak <= 2, `${peak} statements were in flight together`);
});

test("overlapping first pages share one computation of the scope figures", async () => {
  const [a, b, c] = await Promise.all([
    getMyWatchHistory("user-b"),
    getMyWatchHistory("user-b"),
    getMyWatchHistory("user-b"),
  ]);
  assert.deepEqual(a.stats, b.stats);
  assert.equal(c.total, 3);
  for (const name of ["total", "count", "aggregate"]) {
    assert.equal(ops.filter((o) => o === name).length, 1, `${name} ran once per caller`);
  }
});

test("a later first page recomputes: nothing is served from the cache", async () => {
  await getMyWatchHistory("user-c");
  await getMyWatchHistory("user-c");
  assert.equal(ops.filter((o) => o === "total").length, 2);
  assert.equal(ops.filter((o) => o === "count").length, 2);
});
