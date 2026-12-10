// The admin Statistics loaders share the five-connection pool with every other
// request: the page and the route run them three at a time, and each loader
// issues its own statements one after another. Counted over stubbed delegates.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

process.env.TOKEN_ENCRYPTION_KEY = "ef".repeat(32);
process.env.DATABASE_URL = "postgres://u:p@127.0.0.1:5432/db"; // never dialed

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel, shadowPrismaClientMethod } = await import("./_helpers.mts");
const data = await import("../src/lib/admin-stats-data.ts");
const { runCapped, STATS_STATEMENT_CONCURRENCY } = await import("../src/lib/play-history-aggregate.ts");

let inFlight = 0;
let peak = 0;
let statements = 0;

// Each statement stays open across a few turns of the event loop, so
// statements started together are seen together.
async function statement<T>(value: T): Promise<T> {
  statements++;
  inFlight++;
  peak = Math.max(peak, inFlight);
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
  inFlight--;
  return value;
}

const model = () => ({
  groupBy: () => statement([]),
  count: () => statement(0),
  findFirst: () => statement(null),
  findMany: () => statement([]),
  findUnique: () => statement(null),
});
for (const name of [
  "mediaRequest", "user", "issue", "plexLibraryItem", "jellyfinLibraryItem", "tVEpisodeCache",
  "deletionVote", "setting", "authSession", "arrInstance", "mediaServerInstance",
]) {
  shadowPrismaModel(prisma, name, model());
}
shadowPrismaClientMethod(prisma, "$queryRaw", () => statement([]));

beforeEach(() => {
  inFlight = 0;
  peak = 0;
  statements = 0;
});

test("a loader with several statements issues them one at a time", async () => {
  for (const load of [
    () => data.getRequestOverview(null),
    () => data.getUserStats(null),
    () => data.getLibraryStats(),
    () => data.getIssueStats(null),
    () => data.getTopDeletionVotes(),
  ]) {
    inFlight = 0;
    peak = 0;
    statements = 0;
    await load();
    assert.ok(statements >= 2, "the loader ran its statements");
    assert.equal(peak, 1, `${peak} statements of one loader were in flight together`);
  }
});

test("the whole page's loaders never hold more than the cap", async () => {
  const since = new Date(0);
  await runCapped({
    overview: () => data.getRequestOverview(since),
    fulfillment: () => data.getFulfillmentStats(since),
    months: () => data.getRequestsByMonth(),
    pending: () => data.getPendingQueue(),
    mostWanted: () => data.getMostWantedPending(),
    stuck: () => data.getStuckRequests(),
    instances: () => data.getRequestsByInstance(since),
    users: () => data.getUserStats(since),
    topRequesters: () => data.getTopRequesters(since),
    library: () => data.getLibraryStats(),
    growth: () => data.getLibraryGrowth(),
    issues: () => data.getIssueStats(since),
    votes: () => data.getTopDeletionVotes(),
    autoSources: () => data.getAutoRequestSources(since),
  });
  assert.ok(statements > 14);
  assert.ok(peak <= STATS_STATEMENT_CONCURRENCY, `${peak} statements were in flight together`);
});

// The page and the route are not importable here (a server component, a
// session-wrapped handler), so their fan-out is pinned by shape.
test("the page and the route start their loaders through runCapped", () => {
  const page = readFileSync(new URL("../src/app/(app)/admin/stats/page.tsx", import.meta.url), "utf8");
  const body = page.slice(page.indexOf("export default async function StatsPage"));
  assert.match(body, /await runCapped\(\{\s*overview: \(\) => getRequestOverview\(since\)/);
  assert.doesNotMatch(body, /Promise\.all\(\[\s*getRequestOverview/, "loaders started in one bare Promise.all");

  const route = readFileSync(new URL("../src/app/api/admin/stats/route.ts", import.meta.url), "utf8");
  assert.match(route, /runCapped\(\{/);
  const capped = route.slice(route.indexOf("runCapped({"), route.indexOf("getArrDiskSpace(),"));
  for (const read of ["prisma.mediaRequest.groupBy", "getLibraryStats()", "prisma.tVEpisodeCache.groupBy", "getStuckRequests()"]) {
    assert.ok(capped.includes(`() => ${read}`) || capped.includes(`() =>\n        ${read}`), `${read} is not a capped task`);
  }
});

test("Recently Added asks Postgres for the played titles, grouped", () => {
  const src = readFileSync(new URL("../src/app/(app)/admin/activity/recent/page.tsx", import.meta.url), "utf8");
  assert.match(src, /prisma\.playHistory\.groupBy\(\{\s*by: \["tmdbId", "mediaType"\]/);
  assert.doesNotMatch(src, /playHistory\.findMany/);
});
