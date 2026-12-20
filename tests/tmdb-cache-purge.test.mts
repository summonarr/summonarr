// The sync orchestrator's tail purge of expired TmdbCache rows
// (src/lib/sync-orchestrator-tmdb-purge.ts). Pinned here: each serve-stale
// namespace outlives its expiry by its own grace, and nothing else does —
// in particular the personal iCal feed's date blobs, which the feed reads
// regardless of expiry, survive a short expiry, while the season language
// overlay that shares their prefix does not.
//
// No DB: the tmdbCache delegate is shadowed with an in-memory table whose
// deleteMany evaluates the subset of Prisma's `where` the purge uses.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel } = await import("./_helpers.mts");
const { purgeExpiredTmdbCache, STALE_CALENDAR_GRACE_MS } = await import("../src/lib/sync-orchestrator-tmdb-purge.ts");

type Row = { key: string; expiresAt: Date };
type StringFilter = { startsWith?: string; endsWith?: string; contains?: string };
type Where = {
  key?: StringFilter;
  expiresAt?: { lt: Date };
  OR?: Where[];
  NOT?: Where;
};

function matches(row: Row, w: Where): boolean {
  if (w.expiresAt && !(row.expiresAt < w.expiresAt.lt)) return false;
  if (w.key) {
    const k = w.key;
    if (k.startsWith !== undefined && !row.key.startsWith(k.startsWith)) return false;
    if (k.endsWith !== undefined && !row.key.endsWith(k.endsWith)) return false;
    if (k.contains !== undefined && !row.key.includes(k.contains)) return false;
  }
  if (w.OR && !w.OR.some((o) => matches(row, o))) return false;
  if (w.NOT && matches(row, w.NOT)) return false;
  return true;
}

let rows: Row[] = [];
shadowPrismaModel(prisma, "tmdbCache", {
  deleteMany: async ({ where }: { where: Where }) => {
    const before = rows.length;
    rows = rows.filter((r) => !matches(r, where));
    return { count: before - rows.length };
  },
});

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(Date.now() - ms);

beforeEach(() => {
  rows = [];
});

const CALENDAR_KEYS = ["movie:603:release-info:v2", "tv:1399:calendar:v1", "tv:1399:season:8", "tv:1399:season:12"];

test("the calendar feed's date blobs survive a recent expiry", async () => {
  rows = CALENDAR_KEYS.map((key) => ({ key, expiresAt: ago(2 * HOUR) }));
  await purgeExpiredTmdbCache();
  assert.deepEqual(rows.map((r) => r.key).sort(), [...CALENDAR_KEYS].sort());
});

test("the calendar feed's date blobs are reaped once past their grace", async () => {
  rows = CALENDAR_KEYS.map((key) => ({ key, expiresAt: ago(STALE_CALENDAR_GRACE_MS + DAY) }));
  await purgeExpiredTmdbCache();
  assert.deepEqual(rows, []);
});

test("neighbouring namespaces still expire at once — the season language overlay included", async () => {
  const keys = [
    "tv:1399:season:8:es-ES", // display-only overlay sharing the season prefix
    "tv:1399:season:8:pt-BR",
    "movie:603:release-info", // the retired v1 shape
    "tv:1399:calendar:v0",
    "tv:1399:credits",
    "movie:603:details:missing",
  ];
  rows = keys.map((key) => ({ key, expiresAt: ago(2 * HOUR) }));
  await purgeExpiredTmdbCache();
  assert.deepEqual(rows, []);
});

test("an unexpired row is never touched, whatever its namespace", async () => {
  const future = new Date(Date.now() + HOUR);
  rows = [...CALENDAR_KEYS, "tv:1399:credits", "tv:1399:season:8:es-ES"].map((key) => ({ key, expiresAt: future }));
  await purgeExpiredTmdbCache();
  assert.equal(rows.length, 6);
});

test("the other serve-stale namespaces keep their own graces", async () => {
  rows = [
    { key: "movie:603:details", expiresAt: ago(2 * HOUR) },
    { key: "omdb:tmdb:movie:603", expiresAt: ago(2 * HOUR) },
    { key: "tv:1399:details", expiresAt: ago(8 * DAY) }, // past the 7-day details grace
  ];
  await purgeExpiredTmdbCache();
  assert.deepEqual(rows.map((r) => r.key).sort(), ["movie:603:details", "omdb:tmdb:movie:603"]);
});
