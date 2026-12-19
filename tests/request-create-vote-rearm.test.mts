// A request clears the requester's own deletion vote on that title — the
// single-request path (clearOwnDeletionVote, src/lib/request-create.ts) and
// the bulk path (clearRequestedDeletionVotes, src/lib/request-bulk.ts). A
// removed vote can take a title back under the deletion threshold, so both
// re-arm the one-shot threshold marker in the SAME transaction as the delete
// (rearmVoteAlertsBelowThreshold, the un-vote route's rule). A marker left
// behind would block the alert the next time the title crosses the threshold.
//
// No DB: prisma.$transaction and the deletionVote/setting/outbox models are
// shadowed in memory (tests/_helpers.mts); the transaction stub records the
// callback's promise so the detached cleanup can be awaited.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.TOKEN_ENCRYPTION_KEY ??= "ab".repeat(32); // prisma.ts pulls in token-crypto
process.env.DATABASE_URL ??= "postgresql://unit:unit@127.0.0.1:9/never_connects";

const errors: string[] = [];
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaClientMethod, shadowPrismaModel } = await import("./_helpers.mts");
const { clearOwnDeletionVote } = await import("../src/lib/request-create.ts");
const { clearRequestedDeletionVotes } = await import("../src/lib/request-bulk.ts");
const { alertIfVoteThresholdReached } = await import("../src/lib/deletion-vote-threshold.ts");
const { DELETION_VOTE_THRESHOLD_KEY, deletionVoteMarkerKey } = await import("../src/lib/deletion-vote-keys.ts");

type Vote = { userId: string; tmdbId: number; mediaType: "MOVIE" | "TV" };
type PairWhere = { tmdbId: number; mediaType: string };
type VoteWhere = {
  userId?: string | { in: string[] };
  tmdbId?: number;
  mediaType?: string;
  OR?: PairWhere[];
};

let votes: Vote[] = [];
const settings = new Map<string, string>();
let inTx = 0;
const txOps: string[] = [];
let lastTx: Promise<unknown> | null = null;

function voteMatches(v: Vote, w: VoteWhere): boolean {
  if (typeof w.userId === "string" && v.userId !== w.userId) return false;
  if (w.userId && typeof w.userId === "object" && !w.userId.in.includes(v.userId)) return false;
  if (w.tmdbId !== undefined && v.tmdbId !== w.tmdbId) return false;
  if (w.mediaType !== undefined && v.mediaType !== w.mediaType) return false;
  if (w.OR && !w.OR.some((p) => p.tmdbId === v.tmdbId && p.mediaType === v.mediaType)) return false;
  return true;
}

const deletionVote = {
  deleteMany: async ({ where }: { where: VoteWhere }) => {
    txOps.push(`${inTx ? "tx" : "pool"}:deletionVote.deleteMany`);
    const before = votes.length;
    votes = votes.filter((v) => !voteMatches(v, where));
    return { count: before - votes.length };
  },
  count: async ({ where }: { where: VoteWhere }) => votes.filter((v) => voteMatches(v, where)).length,
};
const setting = {
  findUnique: async ({ where }: { where: { key: string } }) => {
    const value = settings.get(where.key);
    return value === undefined ? null : { key: where.key, value };
  },
  deleteMany: async ({ where }: { where: { key: string | { in: string[] } } }) => {
    txOps.push(`${inTx ? "tx" : "pool"}:setting.deleteMany`);
    const keys = typeof where.key === "string" ? [where.key] : where.key.in;
    let count = 0;
    for (const k of keys) if (settings.delete(k)) count++;
    return { count };
  },
  createMany: async ({ data }: { data: Array<{ key: string; value: string }> }) => {
    let count = 0;
    for (const row of data) {
      if (settings.has(row.key)) continue;
      settings.set(row.key, row.value);
      count++;
    }
    return { count };
  },
  upsert: async ({ where, create, update }: { where: { key: string }; create: { value: string }; update: { value: string } }) => {
    txOps.push(`${inTx ? "tx" : "pool"}:setting.upsert`);
    settings.set(where.key, settings.has(where.key) ? update.value : create.value);
    return {};
  },
};
const queuedAlerts: string[] = [];
const outbox = {
  upsert: async ({ where }: { where: { dedupeKey: string } }) => {
    queuedAlerts.push(where.dedupeKey);
    return {};
  },
  deleteMany: async () => ({ count: 0 }),
};
// The title's advisory lock (deletion-vote-threshold.ts), recorded in order.
const lockKeys: unknown[] = [];
const $executeRaw = async (strings: readonly string[], ...values: unknown[]) => {
  txOps.push(`${inTx ? "tx" : "pool"}:$executeRaw`);
  assert.match(strings.join("?"), /pg_advisory_xact_lock\(4650, hashtext\(\?\)\)/);
  lockKeys.push(values[0]);
  return 1;
};
shadowPrismaModel(prisma, "deletionVote", deletionVote);
shadowPrismaModel(prisma, "setting", setting);
shadowPrismaModel(prisma, "outbox", outbox);
shadowPrismaClientMethod(prisma, "$transaction", (fn: (tx: unknown) => Promise<unknown>) => {
  const run = (async () => {
    inTx++;
    try {
      return await fn({ deletionVote, setting, outbox, $executeRaw });
    } finally {
      inTx--;
    }
  })();
  lastTx = run;
  return run;
});

async function settled(): Promise<void> {
  // The cleanup is detached; its transaction is what the test waits on.
  for (let i = 0; i < 5 && lastTx === null; i++) await new Promise((r) => setImmediate(r));
  assert.ok(lastTx, "the cleanup ran in a transaction");
  await lastTx!.catch(() => {});
  await new Promise((r) => setImmediate(r));
}

const MARKER = deletionVoteMarkerKey(550, "MOVIE");

beforeEach(() => {
  votes = [];
  settings.clear();
  settings.set(DELETION_VOTE_THRESHOLD_KEY, "2");
  txOps.length = 0;
  queuedAlerts.length = 0;
  errors.length = 0;
  lastTx = null;
  lockKeys.length = 0;
});

// The threshold alert already fired for the title (two votes, marker set).
function alertedTitle(): void {
  votes = [
    { userId: "u-req", tmdbId: 550, mediaType: "MOVIE" },
    { userId: "u-other", tmdbId: 550, mediaType: "MOVIE" },
  ];
  settings.set(MARKER, "at:2");
}

// A vote lands again and the title is back at the threshold: the alert's
// claim must be winnable. after() has no request scope here and throws, but
// only once the claim and its queued alert have committed.
async function recrossAlerts(): Promise<boolean> {
  votes.push({ userId: "u-third", tmdbId: 550, mediaType: "MOVIE" });
  await alertIfVoteThresholdReached({ tmdbId: 550, mediaType: "MOVIE", title: "Fight Club", posterPath: null }).catch(() => {});
  return queuedAlerts.length === 1;
}

test("single request: the requester's vote and the stale threshold marker go in ONE transaction, so the next crossing alerts again", async () => {
  alertedTitle();
  clearOwnDeletionVote("u-req", 550, "MOVIE");
  await settled();
  assert.deepEqual(votes.map((v) => v.userId), ["u-other"]);
  assert.equal(settings.has(MARKER), false, "the marker is re-armed below the threshold");
  // The title's lock comes after the delete and before the marker read and count.
  assert.deepEqual(txOps, ["tx:deletionVote.deleteMany", "tx:$executeRaw", "tx:setting.deleteMany"]);
  assert.deepEqual(lockKeys, ["550:MOVIE"]);
  assert.equal(await recrossAlerts(), true);
  assert.deepEqual(errors, []);
});

test("single request: a title still at the threshold keeps its marker, and no vote removed touches nothing else", async () => {
  alertedTitle();
  votes.push({ userId: "u-third", tmdbId: 550, mediaType: "MOVIE" });
  clearOwnDeletionVote("u-req", 550, "MOVIE");
  await settled();
  assert.equal(settings.has(MARKER), true, "two votes remain — still at the threshold");

  txOps.length = 0;
  lastTx = null;
  clearOwnDeletionVote("u-nobody", 550, "MOVIE");
  await settled();
  assert.deepEqual(txOps, ["tx:deletionVote.deleteMany"]);
});

test("single request: a failed cleanup is logged and never thrown", async () => {
  alertedTitle();
  const original = deletionVote.deleteMany;
  deletionVote.deleteMany = async () => { throw new Error("pool timeout"); };
  try {
    clearOwnDeletionVote("u-req", 550, "MOVIE");
    await settled();
  } finally {
    deletionVote.deleteMany = original;
  }
  assert.equal(errors.length, 1);
  assert.match(errors[0], /deletionVote cleanup failed/);
});

type BulkCtx = Parameters<typeof clearRequestedDeletionVotes>[0];
type Prepared = Parameters<typeof clearRequestedDeletionVotes>[1];
const prepared = (tmdbId: number): Prepared[number] => ({
  tmdbId, mediaType: "MOVIE", arrInstance: "", title: "t", posterPath: null, releaseYear: "", autoApprove: false,
});

test("bulk request: the votes and every stale threshold marker go in ONE transaction, so the next crossing alerts again", async () => {
  alertedTitle();
  // A second title still well over the threshold keeps its marker.
  const otherMarker = deletionVoteMarkerKey(13, "MOVIE");
  settings.set(otherMarker, "2");
  votes.push(
    { userId: "u-req", tmdbId: 13, mediaType: "MOVIE" },
    { userId: "u-a", tmdbId: 13, mediaType: "MOVIE" },
    { userId: "u-b", tmdbId: 13, mediaType: "MOVIE" },
  );
  const ctx = { session: { user: { id: "u-req" } }, isOnBehalf: false, targetUserId: "u-req" } as unknown as BulkCtx;
  clearRequestedDeletionVotes(ctx, [prepared(550), prepared(13)]);
  await settled();
  assert.deepEqual(votes.filter((v) => v.userId === "u-req"), []);
  assert.equal(settings.has(MARKER), false);
  assert.equal(settings.has(otherMarker), true);
  assert.ok(txOps.every((op) => op.startsWith("tx:")), txOps.join(", "));
  assert.deepEqual(lockKeys, ["13:MOVIE", "550:MOVIE"], "every title locked, in one sorted order");
  assert.equal(await recrossAlerts(), true);
  assert.deepEqual(errors, []);
});

test("bulk request on behalf: the filer's vote goes too, and the marker is re-armed", async () => {
  votes = [
    { userId: "u-target", tmdbId: 550, mediaType: "MOVIE" },
    { userId: "u-filer", tmdbId: 550, mediaType: "MOVIE" },
    { userId: "u-other", tmdbId: 550, mediaType: "MOVIE" },
  ];
  settings.set(MARKER, "2");
  const ctx = { session: { user: { id: "u-filer" } }, isOnBehalf: true, targetUserId: "u-target" } as unknown as BulkCtx;
  clearRequestedDeletionVotes(ctx, [prepared(550)]);
  await settled();
  assert.deepEqual(votes.map((v) => v.userId), ["u-other"]);
  assert.equal(settings.has(MARKER), false);
});

test("threshold switched off: a title that falls below the threshold its marker fired at still loses the marker", async () => {
  alertedTitle();
  settings.set(DELETION_VOTE_THRESHOLD_KEY, "0");
  clearOwnDeletionVote("u-req", 550, "MOVIE");
  await settled();
  assert.equal(settings.has(MARKER), false, "1 vote left, under the 2 the marker fired at");
  // Switched back on at the same value: the next crossing alerts again.
  settings.set(DELETION_VOTE_THRESHOLD_KEY, "2");
  assert.equal(await recrossAlerts(), true);
});

test("a marker written under another threshold blocks nothing: the claim replaces it with the current threshold", async () => {
  votes = [
    { userId: "u-a", tmdbId: 550, mediaType: "MOVIE" },
    { userId: "u-b", tmdbId: 550, mediaType: "MOVIE" },
  ];
  settings.set(MARKER, "at:5"); // fired at an older threshold of 5
  assert.equal(await recrossAlerts(), true);
  assert.equal(settings.get(MARKER), "at:2");
  // The marker now stands for 2: another vote alerts nothing.
  queuedAlerts.length = 0;
  assert.equal(await recrossAlerts(), false);
  assert.equal(settings.get(MARKER), "at:2");
});

test("a marker from before the threshold was recorded (plain \"1\") stands for the current threshold: the upgrade re-alerts nothing", async () => {
  votes = [
    { userId: "u-a", tmdbId: 550, mediaType: "MOVIE" },
    { userId: "u-b", tmdbId: 550, mediaType: "MOVIE" },
  ];
  settings.set(MARKER, "1");
  assert.equal(await recrossAlerts(), false, "an already-alerted title is not alerted again after the upgrade");
  assert.equal(settings.get(MARKER), "1");
});
