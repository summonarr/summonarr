// The retention scrub's details pass finds its rows by substring, which no
// index serves, and it never takes a row out of the aged set. The cron keeps a
// read point so a daily run reads the rows near the cutoff, not the whole aged
// trail again:
//   - the pass is bounded from below only when a read point is passed,
//   - the stamp is refused (a full pass) when it was made under another key
//     list, is missing or is unreadable,
//   - the point never moves back, and a failed run stores nothing,
//   - the oversize-details marker no longer quotes a scrubbed key name, so the
//     pass stops re-reading rows it can never rewrite.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32); // prisma.ts pulls in token-crypto
process.env.NEXTAUTH_SECRET = "audit-scrub-read-point-test-secret-0123456789";

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel } = await import("./_helpers.mts");
const scrub = await import("../src/lib/audit-pii-scrub.ts");
const { AUDIT_TARGET_PII_KEYS } = await import("../src/lib/audit-scrub.ts");
const { auditDetailsJson, MAX_AUDIT_DETAILS_LENGTH } = await import("../src/lib/audit.ts");

const reads: Array<Record<string, unknown>> = [];
let failRead = false;
shadowPrismaModel(prisma, "auditLog", {
  updateMany: async () => ({ count: 0 }),
  findMany: async (args: { where: Record<string, unknown> }) => {
    if (failRead) throw new Error("simulated read failure");
    reads.push(args.where);
    return [];
  },
});

const stored = new Map<string, string>();
let settingDown = false;
shadowPrismaModel(prisma, "setting", {
  findUnique: async (args: { where: { key: string } }) => {
    if (settingDown) throw new Error("db down");
    const value = stored.get(args.where.key);
    return value === undefined ? null : { key: args.where.key, value };
  },
  upsert: async (args: { where: { key: string }; create: { value: string } }) => {
    if (settingDown) throw new Error("db down");
    stored.set(args.where.key, args.create.value);
    return {};
  },
});

const KEY = "auditPiiDetailsScrubbedThrough";
const CUTOFF = new Date("2026-06-01T00:00:00Z");
const DAY = 86_400_000;

beforeEach(() => {
  reads.length = 0;
  stored.clear();
  failRead = false;
  settingDown = false;
});

test("the details pass covers the whole aged trail unless a read point is passed", async () => {
  await scrub.scrubAuditPii(CUTOFF);
  assert.deepEqual(reads[0].createdAt, { lt: CUTOFF });
  reads.length = 0;
  await scrub.scrubAuditPii(CUTOFF, { detailsSince: null });
  assert.deepEqual(reads[0].createdAt, { lt: CUTOFF });
  reads.length = 0;
  const since = new Date(CUTOFF.getTime() - 8 * DAY);
  await scrub.scrubAuditPii(CUTOFF, { detailsSince: since });
  assert.deepEqual(reads[0].createdAt, { lt: CUTOFF, gte: since });
});

test("a stamp is read back as its cutoff less the margin", () => {
  const start = scrub.detailsScrubStart(scrub.detailsScrubStamp(CUTOFF));
  assert.equal(start?.getTime(), CUTOFF.getTime() - scrub.DETAILS_SCRUB_MARGIN_MS);
  assert.ok(scrub.DETAILS_SCRUB_MARGIN_MS >= 2 * DAY, "a daily run must get more than one attempt at a row");
});

test("a stamp made under another key list, or one that does not parse, is a full pass", () => {
  assert.equal(scrub.detailsScrubStart(null), null);
  assert.equal(scrub.detailsScrubStart(""), null);
  assert.equal(scrub.detailsScrubStart(CUTOFF.toISOString()), null, "no key list");
  assert.equal(scrub.detailsScrubStart(`${CUTOFF.toISOString()}|${AUDIT_TARGET_PII_KEYS.slice(1).join(",")}`), null, "a key was added since");
  assert.equal(scrub.detailsScrubStart(`not-a-date|${AUDIT_TARGET_PII_KEYS.join(",")}`), null);
});

test("the read point round-trips through the Setting row, and an unreadable row is a full pass", async () => {
  assert.deepEqual(await scrub.readDetailsScrubPoint(), { since: null, through: null });
  await scrub.stampDetailsScrubPoint(CUTOFF, null);
  const point = await scrub.readDetailsScrubPoint();
  assert.equal(point.through?.getTime(), CUTOFF.getTime());
  assert.equal(point.since?.getTime(), CUTOFF.getTime() - scrub.DETAILS_SCRUB_MARGIN_MS);
  settingDown = true;
  assert.deepEqual(await scrub.readDetailsScrubPoint(), { since: null, through: null });
  // A failed store is swallowed: the next run simply reads everything.
  const warn = console.warn;
  console.warn = () => {};
  try {
    await scrub.stampDetailsScrubPoint(new Date(CUTOFF.getTime() + DAY), CUTOFF);
  } finally {
    console.warn = warn;
  }
});

test("the read point never moves back: a longer retention window lowers the cutoff, not the point", async () => {
  await scrub.stampDetailsScrubPoint(CUTOFF, null);
  await scrub.stampDetailsScrubPoint(new Date(CUTOFF.getTime() - 100 * DAY), CUTOFF);
  assert.equal(stored.get(KEY), scrub.detailsScrubStamp(CUTOFF));
  await scrub.stampDetailsScrubPoint(new Date(CUTOFF.getTime() + DAY), CUTOFF);
  assert.equal(stored.get(KEY), scrub.detailsScrubStamp(new Date(CUTOFF.getTime() + DAY)));
});

test("the cron stamps only a run that finished", async () => {
  const src = (await import("node:fs")).readFileSync(new URL("../src/app/api/cron/scrub-audit-pii/route.ts", import.meta.url), "utf8");
  const run = src.indexOf("await scrubAuditPii(cutoff, { detailsSince: point.since })");
  const stamp = src.indexOf("await stampDetailsScrubPoint(cutoff, point.through)");
  assert.ok(run > 0 && stamp > run, "the stamp follows the awaited scrub, so a throw skips it");
  // The manual scrub is the catch-all: it never bounds its pass.
  const manual = (await import("node:fs")).readFileSync(new URL("../src/app/api/admin/audit-log/route.ts", import.meta.url), "utf8");
  assert.match(manual, /await scrubAuditPii\(cutoff\)/);
  failRead = true;
  await assert.rejects(scrub.scrubAuditPii(CUTOFF));
});

test("the oversize-details marker quotes no scrubbed key name", () => {
  const marker = auditDetailsJson({ targetUser: "Bob", requestedBy: "Ann", note: "x".repeat(MAX_AUDIT_DETAILS_LENGTH) });
  assert.ok(marker);
  const parsed = JSON.parse(marker) as { truncated: boolean; keys: string[] };
  assert.equal(parsed.truncated, true);
  assert.deepEqual(parsed.keys, ["note"]);
  for (const key of AUDIT_TARGET_PII_KEYS) assert.ok(!marker.includes(`"${key}"`), key);
});
