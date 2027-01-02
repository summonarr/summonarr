// Raw SQL on a Postgres whose session time zone is not UTC (a self-run server
// initialised in the host's zone). The columns are `timestamp` holding UTC, so a
// bare NOW() would be hours off. Tokyo (+9): a mistake makes a stored time land
// 9 h in the future and a fresh lock look long lapsed.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";

// The session zone rides the connection string, so it is set before the client loads.
const url = new URL(process.env.DATABASE_URL ?? "");
url.searchParams.set("options", "-c TimeZone=Asia/Tokyo");
process.env.DATABASE_URL = url.toString();

const { prisma, resetDb, makeUser, makeRequest, makeRequests, daysAgo, closeDb } = await import("./_harness.mts");
const { claimAvailableNotifications } = await import("@/lib/notify-available.ts");
const { OUTBOX_COMMENT_KIND, OUTBOX_LOCK_MINUTES, OUTBOX_TTL_HOURS, queueAnnouncement, queueDecisionNotices } = await import("@/lib/outbox.ts");
const { drainOutbox } = await import("@/lib/outbox-drain.ts");
const { claimCooldownSlot, releaseCooldownSlot } = await import("@/lib/warm-cooldown.ts");
const { markLegacyPurgedAccounts, purgedEmailFor } = await import("@/lib/account-lifecycle.ts");
const { getPendingQueue, getStuckRequests, getUserStats } = await import("@/lib/admin-stats-data.ts");
const { PENDING_AGE_WARN_DAYS, STUCK_DOWNLOAD_DAYS } = await import("@/lib/admin-stats.ts");

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function assertNear(actual: Date | null, expectedMs: number, what: string): void {
  assert.ok(actual, what);
  assert.ok(Math.abs(actual.getTime() - expectedMs) < 2 * MINUTE, `${what}: ${actual.toISOString()}, expected about ${new Date(expectedMs).toISOString()}`);
}

async function reset(): Promise<void> {
  await resetDb();
  await prisma.$executeRawUnsafe(`TRUNCATE "Outbox", "Notification"`);
}
before(async () => {
  const [row] = await prisma.$queryRawUnsafe<{ zone: string }[]>(`SELECT current_setting('TimeZone') AS zone`);
  assert.equal(row.zone, "Asia/Tokyo", "the suite is pointless on a UTC session");
  await reset();
});
beforeEach(reset);
after(closeDb);

test("a now-available claim stores the real instant, on the request and its outbox rows", async () => {
  const user = await makeUser();
  const reqs = await makeRequests(user.id, 1, "APPROVED");
  await claimAvailableNotifications(reqs, { markAvailable: true });

  const now = Date.now();
  const stored = await prisma.mediaRequest.findUniqueOrThrow({ where: { id: reqs[0].id } });
  assertNear(stored.availableAt, now, "availableAt");
  for (const r of await prisma.outbox.findMany()) {
    assertNear(r.createdAt, now, "createdAt");
    assertNear(r.lockedUntil, now + OUTBOX_LOCK_MINUTES * MINUTE, "lockedUntil");
    assertNear(r.expiresAt, now + OUTBOX_TTL_HOURS * HOUR, "expiresAt");
  }
});

test("a decision's notices are queued with the same clock", async () => {
  const user = await makeUser();
  const [req] = await makeRequests(user.id, 1, "APPROVED");
  await prisma.$transaction((tx) => queueDecisionNotices(tx, "request.approved", [req.id], "an-admin"));

  const now = Date.now();
  const rows = await prisma.outbox.findMany();
  assert.ok(rows.length > 0);
  for (const r of rows) {
    assertNear(r.createdAt, now, "createdAt");
    assertNear(r.lockedUntil, now + OUTBOX_LOCK_MINUTES * MINUTE, "lockedUntil");
    assertNear(r.expiresAt, now + OUTBOX_TTL_HOURS * HOUR, "expiresAt");
  }
});

test("the drain leaves a freshly locked announcement alone, and re-locks a lapsed one by the same clock", async () => {
  const author = await makeUser();
  await prisma.$transaction((tx) => queueAnnouncement(tx, OUTBOX_COMMENT_KIND, "c-fresh", author.id, { commentId: "c-fresh" }));
  assert.deepEqual(await drainOutbox(), { delivered: 0, dropped: 0 });
  const [fresh] = await prisma.outbox.findMany();
  assert.equal(fresh.attempts, 0, "the live sender still owns it");

  await prisma.outbox.updateMany({ data: { lockedUntil: new Date(Date.now() - MINUTE) } });
  const drained = await drainOutbox();
  assert.equal(drained.delivered + drained.dropped, 1, "a lapsed row is taken");
});

test("a cooldown claim and its release stamp updatedAt with the real instant", async () => {
  assert.equal(await claimCooldownSlot("cooldown:test", HOUR, Date.now()), true);
  const at = async () => (await prisma.setting.findUniqueOrThrow({ where: { key: "cooldown:test" } })).updatedAt;
  assertNear(await at(), Date.now(), "insert");
  const later = Date.now() + 2 * HOUR;
  assert.equal(await claimCooldownSlot("cooldown:test", HOUR, later), true);
  assertNear(await at(), Date.now(), "update");
  await releaseCooldownSlot("cooldown:test", later);
  assertNear(await at(), Date.now(), "release");
});

test("the legacy purge heal stamps the real instant", async () => {
  const u = await makeUser();
  await prisma.user.update({ where: { id: u.id }, data: { email: purgedEmailFor(u.id) } });
  await markLegacyPurgedAccounts();
  const healed = await prisma.user.findUniqueOrThrow({ where: { id: u.id } });
  assertNear(healed.purgedAt, Date.now(), "purgedAt");
  assertNear(healed.deactivatedAt, Date.now(), "deactivatedAt");
});

test("the admin statistics' age limits count from the real now", async () => {
  const user = await makeUser();
  const beforeLimit = (days: number) => new Date(daysAgo(days).getTime() + 5 * HOUR); // 5 h short of the limit
  await makeRequest(user.id, { status: "PENDING", createdAt: beforeLimit(PENDING_AGE_WARN_DAYS) });
  await makeRequest(user.id, { status: "APPROVED", tmdbId: 77, approvedAt: beforeLimit(STUCK_DOWNLOAD_DAYS) });
  await prisma.radarrWantedItem.createMany({ data: [{ tmdbId: 77 }, { tmdbId: 78 }] });
  // One of each past its limit, so a query that counts nothing can't pass.
  await makeRequest(user.id, { status: "PENDING", createdAt: daysAgo(PENDING_AGE_WARN_DAYS + 1) });
  await makeRequest(user.id, { status: "APPROVED", tmdbId: 78, approvedAt: daysAgo(STUCK_DOWNLOAD_DAYS + 1) });
  await prisma.authSession.create({
    data: { sessionId: "s1", deviceType: "desktop", userId: user.id, lastSeenAt: beforeLimit(30), expiresAt: new Date(Date.now() + HOUR) },
  });

  assert.equal((await getPendingQueue()).olderThanWarn, 1);
  assert.equal((await getStuckRequests()).counts["slow-download"], 1);
  assert.equal((await getUserStats(null)).seenLast30Days, 1);
});
