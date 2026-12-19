// The live announcement of a request comment or an issue reply keeps its outbox
// row's lock renewed while its channels are still sending (guardrail 14f), like
// every other outbox channel: a channel that outlasts the 30-minute lock would
// otherwise let the drain take the row and announce the whole thing twice. The
// renewal stops once every channel has returned, and the row is then settled.
//
// No DB or network: every model the announcers touch is shadowed in memory, and
// the in-app inbox write is held open to stand in for a slow channel.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";

process.env.NEXTAUTH_SECRET ??= "unit-test-session-secret-0123456789abcdef";
process.env.TOKEN_ENCRYPTION_KEY ??= "ab".repeat(32);
process.env.DATABASE_URL ??= "postgresql://unit:unit@127.0.0.1:9/never_connects";

(dns as { lookup: unknown }).lookup = async () => { throw new Error("no DNS in unit tests"); };
console.warn = () => {};
console.error = () => {};
globalThis.fetch = (async () => { throw new Error("no network in unit tests"); }) as typeof fetch;

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel } = await import("./_helpers.mts");
const { OUTBOX_LOCK_HEARTBEAT_MS } = await import("../src/lib/outbox.ts");
const { announceRequestComment } = await import("../src/lib/request-comment-notify.ts");
const { announceIssueReply } = await import("../src/lib/issue-reply-notify.ts");

type Op = { op: string; keys: string[] };
const ops: Op[] = [];
const keysOf = (args: unknown) => (args as { where: { dedupeKey: { in: string[] } } }).where.dedupeKey.in;

let releaseInbox: () => void = () => {};
let inboxWrites = 0;

shadowPrismaModel(prisma, "setting", { findMany: async () => [], findUnique: async () => null, findFirst: async () => null });
shadowPrismaModel(prisma, "notificationAgent", { findMany: async () => [] });
shadowPrismaModel(prisma, "pushSubscription", { findMany: async () => [], deleteMany: async () => ({ count: 0 }) });
shadowPrismaModel(prisma, "user", {
  findUnique: async () => ({
    deactivatedAt: null, email: "owner@example.com", notificationEmail: null, emailOnComment: false, notifyOnIssue: true, locale: null,
    discordId: null, notifyOnComment: true, pushOnComment: false,
  }),
  findMany: async () => [],
});
shadowPrismaModel(prisma, "notification", {
  create: async () => {
    inboxWrites++;
    await new Promise<void>((resolve) => { releaseInbox = resolve; });
    return { id: "n1" };
  },
});
shadowPrismaModel(prisma, "outbox", {
  updateMany: async (args: unknown) => { ops.push({ op: "renew", keys: keysOf(args) }); return { count: 1 }; },
  deleteMany: async (args: unknown) => { ops.push({ op: "settle", keys: keysOf(args) }); return { count: 1 }; },
});

beforeEach(() => {
  ops.length = 0;
  inboxWrites = 0;
});

async function flush(): Promise<void> {
  for (let i = 0; i < 50; i++) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}

async function untilInboxWrite(): Promise<void> {
  for (let i = 0; i < 100 && inboxWrites === 0; i++) await flush();
  assert.equal(inboxWrites, 1, "the inbox write (the slow channel) started");
}

test("a request comment's live announcement renews its row's lock while a channel is still sending, then settles it", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  await announceRequestComment({
    request: { id: "r1", title: "Dune", mediaType: "MOVIE", tmdbId: 1, posterPath: null, requestedBy: "requester", arrInstance: "" },
    authorId: "manager",
    authorName: "Manager",
    authorDisplayName: null,
    text: "hello",
    authorIsManager: true,
    commentId: "c1",
  });
  await untilInboxWrite();
  const key = "request.comment:c1:all";

  t.mock.timers.tick(OUTBOX_LOCK_HEARTBEAT_MS);
  await flush();
  t.mock.timers.tick(OUTBOX_LOCK_HEARTBEAT_MS);
  await flush();
  assert.deepEqual(ops, [{ op: "renew", keys: [key] }, { op: "renew", keys: [key] }], "renewed on every heartbeat while the channel sends; not settled yet");

  releaseInbox();
  await flush();
  assert.deepEqual(ops.at(-1), { op: "settle", keys: [key] }, "settled once every channel returned");
  const count = ops.length;
  t.mock.timers.tick(OUTBOX_LOCK_HEARTBEAT_MS * 3);
  await flush();
  assert.equal(ops.length, count, "the renewal stopped with the channels");
});

test("an issue reply's live announcement renews its row's lock while a channel is still sending, then settles it", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  await announceIssueReply({
    issue: { id: "i1", title: "Dune", mediaType: "MOVIE", tmdbId: 1, posterPath: null, issueType: "VIDEO", reportedBy: "reporter", claimedBy: null },
    authorId: "admin",
    authorDisplayName: null,
    authorName: "Admin",
    fromIssueAdmin: true,
    text: "fixed",
    messageId: "m1",
  });
  await untilInboxWrite();
  const key = "issue.reply:m1:all";

  t.mock.timers.tick(OUTBOX_LOCK_HEARTBEAT_MS);
  await flush();
  assert.deepEqual(ops, [{ op: "renew", keys: [key] }], "renewed while the channel sends; not settled yet");

  releaseInbox();
  await flush();
  assert.deepEqual(ops.at(-1), { op: "settle", keys: [key] });
  const count = ops.length;
  t.mock.timers.tick(OUTBOX_LOCK_HEARTBEAT_MS * 3);
  await flush();
  assert.equal(ops.length, count, "the renewal stopped with the channels");
});

