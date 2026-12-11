// withCronRunRecording's optional write throttle (src/lib/cron-history.ts): a
// job that runs every few seconds records at most one ledger entry per
// interval while its outcome is unchanged; a change of outcome is always
// written, and a job that sets no interval records every run.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.TOKEN_ENCRYPTION_KEY ??= "ab".repeat(32);
process.env.DATABASE_URL ??= "postgresql://unit:unit@127.0.0.1:9/never_connects";

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel } = await import("./_helpers.mts");
const { withCronRunRecording, cronLedgerWriteDue, _resetCronLedgerThrottleForTests, cronSkippedResponse, parseCronRunHistory } =
  await import("../src/lib/cron-history.ts");

const stored = new Map<string, string>();
let reads = 0;
let writes = 0;
shadowPrismaModel(prisma, "setting", {
  findUnique: async (args: { where: { key: string } }) => {
    reads++;
    const value = stored.get(args.where.key);
    return value === undefined ? null : { value };
  },
  upsert: async (args: { where: { key: string }; create: { value: string } }) => {
    writes++;
    stored.set(args.where.key, args.create.value);
    return {};
  },
});

beforeEach(() => {
  stored.clear();
  reads = 0;
  writes = 0;
  _resetCronLedgerThrottleForTests();
});

const ok = async () => Response.json({ ok: true });
const failed = async () => Response.json({ error: "down" }, { status: 502 });
const history = (target: string) => parseCronRunHistory(stored.get(`cron:lastRun:${target}`));

test("a throttled target touches the ledger once for a burst of same-outcome runs", async () => {
  for (let i = 0; i < 25; i++) await withCronRunRecording("fast-poll", ok, { minWriteIntervalMs: 60_000 });
  assert.equal(writes, 1, "one ledger write, not one per tick");
  assert.equal(reads, 1, "and no history read for the ticks left out");
  assert.equal(history("fast-poll").length, 1);
});

test("a change of outcome is written at once, in both directions", async () => {
  const opts = { minWriteIntervalMs: 60_000 };
  await withCronRunRecording("fast-poll", ok, opts);
  await withCronRunRecording("fast-poll", failed, opts);
  await withCronRunRecording("fast-poll", failed, opts);
  await withCronRunRecording("fast-poll", ok, opts);
  assert.deepEqual(history("fast-poll").map((e) => e.ok), [true, false, true], "newest first: ok, the failure, the first ok");
  assert.equal(writes, 3);
});

test("a thrown run is a failed outcome and is recorded through the throttle", async () => {
  const opts = { minWriteIntervalMs: 60_000 };
  await withCronRunRecording("fast-poll", ok, opts);
  await assert.rejects(withCronRunRecording("fast-poll", async () => { throw new Error("boom"); }, opts), /boom/);
  assert.deepEqual(history("fast-poll").map((e) => e.ok), [false, true]);
});

test("a run past the interval is written again", () => {
  const now = 1_000_000;
  assert.equal(cronLedgerWriteDue("never-written", true, now, 60_000), true);
  // No interval: always due, whatever was written before.
  assert.equal(cronLedgerWriteDue("never-written", true, now, undefined), true);
  assert.equal(cronLedgerWriteDue("never-written", true, now, 0), true);
});

test("the interval is measured from the last write", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_700_000_000_000 });
  const opts = { minWriteIntervalMs: 60_000 };
  await withCronRunRecording("fast-poll", ok, opts);
  t.mock.timers.tick(59_000);
  await withCronRunRecording("fast-poll", ok, opts);
  assert.equal(writes, 1, "still inside the interval");
  t.mock.timers.tick(1_000);
  await withCronRunRecording("fast-poll", ok, opts);
  assert.equal(writes, 2, "due once the interval has passed");
});

test("a target with no interval records every run, and one target's throttle never holds another's", async () => {
  for (let i = 0; i < 3; i++) await withCronRunRecording("hourly-job", ok);
  assert.equal(history("hourly-job").length, 3);
  await withCronRunRecording("fast-a", ok, { minWriteIntervalMs: 60_000 });
  await withCronRunRecording("fast-b", ok, { minWriteIntervalMs: 60_000 });
  assert.equal(history("fast-a").length, 1);
  assert.equal(history("fast-b").length, 1);
});

test("a skipped answer is still never recorded and does not start the interval", async () => {
  const opts = { minWriteIntervalMs: 60_000 };
  await withCronRunRecording("fast-poll", async () => cronSkippedResponse(), opts);
  assert.equal(writes, 0);
  await withCronRunRecording("fast-poll", ok, opts);
  assert.equal(writes, 1);
});
