// Unit tests for mergeDiscordIntoWebAccount (src/lib/discord-merge.ts) — the
// account-linking transaction that absorbs a bot-created Discord shadow account
// (synthetic <discordId>@discord.local email) into a real web user. The
// contracts pinned here:
//
//   - plain link (no shadow account, or re-linking the same user): ONE
//     user.update stamping discordId, migrated 0, and no migration ops at all;
//   - refusal: a Discord id already owned by ANOTHER real web account (any
//     non-@discord.local email) throws before a single write — the rejection
//     rolls the real transaction back;
//   - the per-discordUserId advisory lock (double-click guard) is taken FIRST,
//     derived from the first 7 bytes of the id (hex → bigint, ≤56 bits so it
//     always fits Postgres's signed BIGINT);
//   - request dedup keys on tmdbId:mediaType:ARRINSTANCE — the same title on a
//     different instance (default vs 4K/named) is NOT a conflict. Keying
//     without arrInstance deleted the non-default variant (the historical bug
//     the source comment documents); this suite is the regression pin;
//   - conflicts are DELETED (web user's copy wins — unless only the shadow copy
//     was greenlit), each loser's comment thread moving to the survivor first;
//     the remainder migrates via one updateMany, and `migrated` counts exactly
//     the moved rows; when everything conflicts the updateMany is skipped;
//   - the web row's current link is read with a row lock (FOR UPDATE), so two
//     links of different Discord ids to one user serialize;
//   - issues / issue messages / issue grabs always migrate; deletion votes
//     dedup on tmdbId:mediaType with the web user's vote winning, and the vote
//     transfer updateMany is unconditional;
//   - finale: the shadow row is deleted BEFORE the web row takes the discordId
//     (two rows may not share a unique discordId even transiently).
//
// No DB: prisma.$transaction is shadowed (tests/_helpers.mts) with a stub that
// hands the callback a recording fake tx. The stub provides tx-callback
// semantics only — real BEGIN/ROLLBACK atomicity is Postgres's job; what CAN
// regress in JS is the op sequence and payloads, which is what's pinned.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32); // prisma.ts pulls in token-crypto

// revokeDiscordRolesOnUnlink reaches discord.com through safeFetchTrusted, which
// resolves the host first: pin DNS and script fetch so no network is touched.
const fakeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;
if ((dns as { lookup: unknown }).lookup !== fakeLookup) throw new Error("could not stub dns.lookup");
const errors: string[] = [];
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

// Dynamic imports so the env assignment above genuinely precedes the
// module-graph load (static imports would hoist above it).
const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaClientMethod, shadowPrismaModel } = await import("./_helpers.mts");

// ── recording fake tx ───────────────────────────────────────────────────────
const WEB = "web-user-1";
const SHADOW = "shadow-user-1";
const DISCORD_ID = "123456789012345678";

type Op = { op: string; args?: unknown };
const ops: Op[] = [];
// The transaction's own ops (plus the role-revoke fetches). The post-commit
// audit + owner email (guardrail 6g) run on the top-level client and are
// asserted separately, so they don't disturb the sequence pins.
const opNames = () => ops.filter((o) => !o.op.startsWith("top.") && o.op !== "auditLog.create").map((o) => o.op);

type ReqRow = { id: string; tmdbId: number; mediaType: string; arrInstance: string; status?: string; cleanedUpAt?: Date | null };
type VoteRow = { id: string; tmdbId: number; mediaType: string };

let existingUser: { id: string; email: string; deactivatedAt?: Date | null } | null = null;
// The web user's own row, read inside the tx for its CURRENT discordId (the
// id a re-link supersedes). Null discordId = not linked yet.
let webRow: { id: string; discordId: string | null } = { id: WEB, discordId: null };
let webRequests: ReqRow[] = [];
let shadowRequests: ReqRow[] = [];
let webVotes: Array<Omit<VoteRow, "id">> = [];
let shadowVotes: VoteRow[] = [];
// The stored deletionVoteThreshold (null = unset) and each title's tally AFTER
// the merge dropped its duplicate vote, keyed `tmdbId:mediaType`.
let voteThreshold: string | null = null;
const voteTallies = new Map<string, number>();

function record(model: string, method: string) {
  return async (args: unknown) => {
    ops.push({ op: `${model}.${method}`, args });
    return { count: 0 };
  };
}

// The SQL text of a Prisma.sql fragment, values as $n placeholders.
type SqlArg = { strings?: readonly string[]; values?: unknown[] };
const sqlText = (q: SqlArg) => (q.strings ?? []).join("?");

const fakeTx = {
  // Both call shapes: a tagged template, or one Prisma.sql value (guardrail 23a).
  $executeRaw: async (strings: readonly string[] | SqlArg, ...values: unknown[]) => {
    if (Array.isArray(strings)) ops.push({ op: "$executeRaw", args: { sql: strings.join("?"), values } });
    else ops.push({ op: "$executeRaw", args: { sql: sqlText(strings as SqlArg), values: (strings as SqlArg).values } });
    return 0;
  },
  // The web row's current link, read FOR UPDATE.
  $queryRaw: async (q: SqlArg) => {
    ops.push({ op: "$queryRaw", args: { sql: sqlText(q), values: q.values } });
    return (q.values ?? [])[0] === webRow.id ? [{ discordId: webRow.discordId }] : [];
  },
  user: {
    findUnique: async (args: { where: { id?: string; discordId?: string } }) => {
      ops.push({ op: "user.findUnique", args });
      return existingUser;
    },
    update: record("user", "update"),
    delete: record("user", "delete"),
  },
  mediaRequest: {
    findMany: async (args: { where: { requestedBy: string } }) => {
      ops.push({ op: "mediaRequest.findMany", args });
      return args.where.requestedBy === WEB ? webRequests : shadowRequests;
    },
    deleteMany: record("mediaRequest", "deleteMany"),
    updateMany: record("mediaRequest", "updateMany"),
  },
  issue: { updateMany: record("issue", "updateMany") },
  issueMessage: { updateMany: record("issueMessage", "updateMany") },
  requestComment: { updateMany: record("requestComment", "updateMany") },
  issueGrab: { updateMany: record("issueGrab", "updateMany") },
  notification: { updateMany: record("notification", "updateMany") },
  mediaServerUser: { updateMany: record("mediaServerUser", "updateMany") },
  deletionVote: {
    findMany: async (args: { where: { userId: string } }) => {
      ops.push({ op: "deletionVote.findMany", args });
      return args.where.userId === WEB ? webVotes : shadowVotes;
    },
    deleteMany: record("deletionVote", "deleteMany"),
    updateMany: record("deletionVote", "updateMany"),
    count: async (args: { where: { tmdbId: number; mediaType: string } }) => {
      ops.push({ op: "deletionVote.count", args });
      return voteTallies.get(`${args.where.tmdbId}:${args.where.mediaType}`) ?? 0;
    },
  },
  // The threshold read and the alert marker's delete, inside the transaction.
  setting: {
    findUnique: async (args: { where: { key: string } }) => {
      ops.push({ op: "setting.findUnique", args });
      return voteThreshold === null ? null : { key: args.where.key, value: voteThreshold };
    },
    deleteMany: record("setting", "deleteMany"),
  },
};

shadowPrismaClientMethod(prisma, "$transaction", async (fn: (tx: unknown) => Promise<unknown>) =>
  fn(fakeTx),
);

// ── the post-commit role revoke's dependencies ───────────────────────────────
// revokeDiscordRolesOnUnlink (discord-notify.ts) reads the feature flag and the
// bot/guild/role settings off the TOP-LEVEL prisma client, then DELETEs each
// managed role from the superseded member. The feature flag defaults ON, so an
// empty settings table is enough for the gate; the role calls are what's pinned.
const GUILD = "444444444444444444";
const LINKED_ROLE = "555555555555555555";
const settings = new Map<string, string>();
shadowPrismaModel(prisma, "setting", {
  findUnique: async (args: { where: { key: string } }) => {
    const v = settings.get(args.where.key);
    return v === undefined ? null : { key: args.where.key, value: v };
  },
  findMany: async (args: { where?: { key?: { in?: string[] } } } = {}) => {
    const keys = args.where?.key?.in;
    const all = [...settings.entries()].map(([key, value]) => ({ key, value }));
    return keys ? all.filter((r) => keys.includes(r.key)) : all;
  },
});
// The post-commit link audit + owner security email (guardrail 6g) read the
// owner off the TOP-LEVEL client. With no email settings the email is a no-op.
shadowPrismaModel(prisma, "user", {
  findUnique: async (args: { where: { id: string } }) => {
    ops.push({ op: "top.user.findUnique", args });
    return args.where.id === WEB ? { name: "Web", email: "web@example.com", notificationEmail: null, locale: null, discordId: DISCORD_ID, traktConnection: null } : null;
  },
});
shadowPrismaModel(prisma, "auditLog", {
  create: async (args: { data: { action: string; target: string; details: string } }) => {
    ops.push({ op: "auditLog.create", args: args.data });
    return args.data;
  },
});
// Role DELETEs land in the SAME op log as the tx writes, so their position
// relative to the commit can be asserted.
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  ops.push({ op: `fetch:${init?.method ?? "GET"}`, args: url.pathname });
  return new Response(null, { status: 204 });
}) as unknown as typeof fetch;
const roleDeletes = () => ops.filter((o) => o.op === "fetch:DELETE").map((o) => o.args as string);
// The revoke is fire-and-forget (`void`): drain the microtask/timer queue.
async function settle(turns = 40): Promise<void> {
  for (let i = 0; i < turns; i++) await new Promise((r) => setTimeout(r, 0));
}

const { mergeDiscordIntoWebAccount, DiscordCodeAlreadyUsedError, DiscordAlreadyLinkedError, DiscordIdentityDisabledError } = await import("../src/lib/discord-merge.ts");

// Every link spends a one-time code (MergeOptions.claimCode). Most tests here
// are about the merge itself, so their claim always wins and issues no op; the
// claim's own placement is pinned by the tests at the bottom.
const CLAIMED = { claimCode: async () => true };

function opArgs(op: string): unknown {
  const found = ops.find((o) => o.op === op);
  assert.ok(found, `expected op ${op} to have been issued`);
  return found.args;
}

// Script a mergeable shadow account (synthetic bot email).
function seedShadow(): void {
  existingUser = { id: SHADOW, email: `${DISCORD_ID}@discord.local` };
}

beforeEach(async () => {
  await settle(5); // a previous test's detached revoke must not log into this one
  ops.length = 0;
  errors.length = 0;
  existingUser = null;
  voteThreshold = null;
  voteTallies.clear();
  webRow = { id: WEB, discordId: null };
  settings.clear();
  settings.set("discordBotToken", "a-bot-token");
  settings.set("discordGuildId", GUILD);
  settings.set("discordLinkedRoleId", LINKED_ROLE);
  webRequests = [];
  shadowRequests = [];
  webVotes = [];
  shadowVotes = [];
});

test("no account owns the discordId → plain link: lock, lookup, the web row's current link (locked), ONE user.update, migrated 0", async () => {
  const result = await mergeDiscordIntoWebAccount(WEB, DISCORD_ID, CLAIMED);
  assert.deepEqual(result, { migrated: 0 });
  assert.deepEqual(opNames(), ["$executeRaw", "user.findUnique", "$queryRaw", "user.update"]);
  assert.deepEqual(opArgs("user.update"), {
    where: { id: WEB },
    data: { discordId: DISCORD_ID },
  });
  await settle();
  assert.deepEqual(roleDeletes(), [], "a first link supersedes no member — nothing to revoke");
});

test("re-linking a discordId the web user already owns is the plain link, not a merge or a refusal", async () => {
  // existing.id === webUserId short-circuits BEFORE the synthetic-email check,
  // so a real (non-@discord.local) email on one's own row never trips the
  // "already linked to another user" refusal.
  existingUser = { id: WEB, email: "chris@example.com" };
  webRow = { id: WEB, discordId: DISCORD_ID };
  const result = await mergeDiscordIntoWebAccount(WEB, DISCORD_ID, CLAIMED);
  assert.deepEqual(result, { migrated: 0 });
  assert.deepEqual(opNames(), ["$executeRaw", "user.findUnique", "$queryRaw", "user.update"]);
  await settle();
  assert.deepEqual(roleDeletes(), [], "the same member is re-linked — its roles stay");
});

// Re-linking an ALREADY-linked account overwrites discordId (generate-link and
// initiate-merge don't refuse a linked caller), and nothing else ever revisits
// the replaced id — sync-roles iterates current links only — so the superseded
// member kept every role Summonarr granted it, admin included. The merge now
// reads the web row's current link INSIDE the tx and revokes the old member's
// roles after the commit (guardrail 27), exactly as the unlink route does.
test("a re-link that REPLACES a different discordId revokes the superseded member's roles — after the commit", async () => {
  const OLD = "999999999999999999";
  webRow = { id: WEB, discordId: OLD };
  const result = await mergeDiscordIntoWebAccount(WEB, DISCORD_ID, CLAIMED);
  assert.deepEqual(result, { migrated: 0 }, "the wire result is unchanged — the revoke is a side effect");
  await settle();
  assert.deepEqual(roleDeletes(), [`/api/v10/guilds/${GUILD}/members/${OLD}/roles/${LINKED_ROLE}`]);
  const names = opNames();
  assert.ok(names.indexOf("user.update") < names.indexOf("fetch:DELETE"), "DB write first, Discord second (guardrail 27)");
  assert.deepEqual(errors, []);
});

test("the superseded member is revoked on the MERGE path too (shadow absorbed into a re-linked account)", async () => {
  const OLD = "999999999999999999";
  seedShadow();
  webRow = { id: WEB, discordId: OLD };
  await mergeDiscordIntoWebAccount(WEB, DISCORD_ID, CLAIMED);
  await settle();
  assert.deepEqual(roleDeletes(), [`/api/v10/guilds/${GUILD}/members/${OLD}/roles/${LINKED_ROLE}`]);
  // The current link is read inside the tx, after the refusal check and before any write.
  const names = opNames();
  assert.ok(names.indexOf("$queryRaw") < names.indexOf("mediaRequest.findMany"));
});

test("the refusal path never reaches the superseded-member revoke", async () => {
  existingUser = { id: "other-web-user", email: "someone-else@gmail.com" };
  webRow = { id: WEB, discordId: "999999999999999999" };
  await assert.rejects(() => mergeDiscordIntoWebAccount(WEB, DISCORD_ID, CLAIMED));
  await settle();
  assert.deepEqual(roleDeletes(), []);
});

test("a discordId owned by ANOTHER real web account refuses the merge before any write", async () => {
  existingUser = { id: "other-web-user", email: "someone-else@gmail.com" };
  await assert.rejects(
    () => mergeDiscordIntoWebAccount(WEB, DISCORD_ID, CLAIMED),
    (err: unknown) => err instanceof DiscordAlreadyLinkedError && /already linked to another user\./.test(err.message),
    "the expected refusal is its own error class, told apart from a DB failure",
  );
  // Lock + lookup only — the throw precedes every mutation, so the real
  // transaction rolls back having changed nothing.
  assert.deepEqual(opNames(), ["$executeRaw", "user.findUnique"]);
});

test("a DEACTIVATED shadow account is never folded in: refused before any write, the code claim rolled back with it", async () => {
  // Folding it in would delete the disabled row and bind its Discord id to an
  // active account — lifting an admin's deactivation with no trace (guardrail 33).
  existingUser = { id: SHADOW, email: `${DISCORD_ID}@discord.local`, deactivatedAt: new Date() };
  await assert.rejects(
    () => mergeDiscordIntoWebAccount(WEB, DISCORD_ID, {
      claimCode: async () => { ops.push({ op: "claimCode" }); return true; },
    }),
    (err: unknown) => err instanceof DiscordIdentityDisabledError,
  );
  // The claim ran inside the transaction, so the throw rolls it back: the code
  // is not consumed. Nothing after the lookup ran.
  assert.deepEqual(opNames(), ["$executeRaw", "claimCode", "user.findUnique"]);
  await settle();
  assert.equal(ops.filter((o) => o.op === "auditLog.create").length, 0, "no link is audited");
});

test("an ACTIVE shadow account still merges (deactivatedAt null)", async () => {
  existingUser = { id: SHADOW, email: `${DISCORD_ID}@discord.local`, deactivatedAt: null };
  await mergeDiscordIntoWebAccount(WEB, DISCORD_ID, CLAIMED);
  assert.ok(opNames().includes("user.delete"));
});

test("the double-click guard: a per-discordUserId transaction lock, hashed in the two-key space, taken FIRST", async () => {
  await mergeDiscordIntoWebAccount(WEB, DISCORD_ID, CLAIMED);
  assert.equal(opNames()[0], "$executeRaw");
  assert.deepEqual(opArgs("$executeRaw"), {
    sql: "SELECT pg_advisory_xact_lock(4631, hashtext(?))",
    values: [DISCORD_ID],
  });
});

test("merge: conflicting requests (same tmdbId+mediaType+arrInstance) die, the rest migrate, migrated counts the moved", async () => {
  seedShadow();
  webRequests = [{ id: "w-100", tmdbId: 100, mediaType: "MOVIE", arrInstance: "" }];
  shadowRequests = [
    { id: "r-dup", tmdbId: 100, mediaType: "MOVIE", arrInstance: "" }, // conflict — web copy wins
    { id: "r-new", tmdbId: 200, mediaType: "TV", arrInstance: "" },
  ];
  const result = await mergeDiscordIntoWebAccount(WEB, DISCORD_ID, CLAIMED);
  assert.deepEqual(result, { migrated: 1 });
  assert.deepEqual(opArgs("mediaRequest.deleteMany"), { where: { id: { in: ["r-dup"] } } });
  assert.deepEqual(opArgs("mediaRequest.updateMany"), {
    where: { requestedBy: SHADOW },
    data: { requestedBy: WEB },
  });
});

test("a conflicting shadow request's comment thread moves to the surviving web request BEFORE the delete", async () => {
  // RequestComment cascades with its request: deleting the duplicate used to
  // take an admin's notes to the Discord requester with it.
  seedShadow();
  webRequests = [
    { id: "w-100", tmdbId: 100, mediaType: "MOVIE", arrInstance: "" },
    { id: "w-300", tmdbId: 300, mediaType: "TV", arrInstance: "anime" },
  ];
  shadowRequests = [
    { id: "r-dup", tmdbId: 100, mediaType: "MOVIE", arrInstance: "" },
    { id: "r-dup-anime", tmdbId: 300, mediaType: "TV", arrInstance: "anime" },
    { id: "r-new", tmdbId: 200, mediaType: "TV", arrInstance: "" },
  ];
  await mergeDiscordIntoWebAccount(WEB, DISCORD_ID, CLAIMED);

  const carries = ops
    .filter((o) => o.op === "requestComment.updateMany")
    .map((o) => o.args as { where: Record<string, unknown>; data: Record<string, unknown> })
    .filter((a) => "requestId" in a.where);
  assert.deepEqual(carries, [
    { where: { requestId: "r-dup" }, data: { requestId: "w-100" } },
    { where: { requestId: "r-dup-anime" }, data: { requestId: "w-300" } },
  ], "each duplicate's thread lands on the web request for the SAME title and instance");

  const carryAt = ops.flatMap((o, i) =>
    o.op === "requestComment.updateMany" && "requestId" in (o.args as { where: object }).where ? [i] : [],
  );
  const deleteAt = ops.findIndex((o) => o.op === "mediaRequest.deleteMany");
  assert.ok(carryAt.every((i) => i < deleteAt), "the threads move before the cascade delete");
  assert.deepEqual(opArgs("mediaRequest.deleteMany"), { where: { id: { in: ["r-dup", "r-dup-anime"] } } });
});

test("a GREENLIT shadow request survives over the user's PENDING or DECLINED web copy — with the web copy's thread", async () => {
  // Deleting the shadow copy regardless of status threw away an admin's
  // approval for a request the same user had left pending (or had declined) on
  // the web.
  seedShadow();
  webRequests = [
    { id: "w-pend", tmdbId: 1, mediaType: "MOVIE", arrInstance: "", status: "PENDING" },
    { id: "w-decl", tmdbId: 2, mediaType: "TV", arrInstance: "", status: "DECLINED" },
    { id: "w-appr", tmdbId: 3, mediaType: "MOVIE", arrInstance: "", status: "APPROVED" },
  ];
  shadowRequests = [
    { id: "r-avail", tmdbId: 1, mediaType: "MOVIE", arrInstance: "", status: "AVAILABLE", cleanedUpAt: null },
    { id: "r-appr", tmdbId: 2, mediaType: "TV", arrInstance: "", status: "APPROVED", cleanedUpAt: null },
    { id: "r-avail2", tmdbId: 3, mediaType: "MOVIE", arrInstance: "", status: "AVAILABLE", cleanedUpAt: null }, // both greenlit: web wins
  ];
  const result = await mergeDiscordIntoWebAccount(WEB, DISCORD_ID, CLAIMED);

  const carries = ops
    .filter((o) => o.op === "requestComment.updateMany")
    .map((o) => o.args as { where: Record<string, unknown>; data: Record<string, unknown> })
    .filter((a) => "requestId" in a.where);
  assert.deepEqual(carries, [
    { where: { requestId: "w-pend" }, data: { requestId: "r-avail" } },
    { where: { requestId: "w-decl" }, data: { requestId: "r-appr" } },
    { where: { requestId: "r-avail2" }, data: { requestId: "w-appr" } },
  ], "every loser's thread lands on the request that survives");
  assert.deepEqual(opArgs("mediaRequest.deleteMany"), { where: { id: { in: ["w-pend", "w-decl", "r-avail2"] } } });
  // The surviving shadow rows then move to the web user — after the losing web
  // rows are gone, or the (tmdbId, mediaType, requestedBy, arrInstance) unique
  // would refuse the move.
  const names = opNames();
  assert.ok(names.indexOf("mediaRequest.deleteMany") < names.indexOf("mediaRequest.updateMany"));
  assert.deepEqual(result, { migrated: 2 }, "the two greenlit shadow requests moved");
});

test("a shadow AVAILABLE row stamped by Library cleanup is not a greenlight — the web request survives", async () => {
  // Guardrail 14b: a stamped row records a deliberate delete, not an approval.
  seedShadow();
  webRequests = [{ id: "w-pend", tmdbId: 1, mediaType: "MOVIE", arrInstance: "", status: "PENDING" }];
  shadowRequests = [{ id: "r-gone", tmdbId: 1, mediaType: "MOVIE", arrInstance: "", status: "AVAILABLE", cleanedUpAt: new Date() }];
  await mergeDiscordIntoWebAccount(WEB, DISCORD_ID, CLAIMED);
  assert.deepEqual(opArgs("mediaRequest.deleteMany"), { where: { id: { in: ["r-gone"] } } });
});

test("an APPROVED shadow request survives over a web copy Library cleanup removed", async () => {
  seedShadow();
  webRequests = [{ id: "w-gone", tmdbId: 1, mediaType: "MOVIE", arrInstance: "", status: "AVAILABLE", cleanedUpAt: new Date() }];
  shadowRequests = [{ id: "r-appr", tmdbId: 1, mediaType: "MOVIE", arrInstance: "", status: "APPROVED", cleanedUpAt: null }];
  const result = await mergeDiscordIntoWebAccount(WEB, DISCORD_ID, CLAIMED);
  assert.deepEqual(opArgs("mediaRequest.deleteMany"), { where: { id: { in: ["w-gone"] } } });
  assert.deepEqual(result, { migrated: 1 });
});

test("a media-server identity linked to the shadow moves to the web user BEFORE the delete unlinks it, its pin untouched", async () => {
  seedShadow();
  await mergeDiscordIntoWebAccount(WEB, DISCORD_ID, CLAIMED);
  assert.deepEqual(opArgs("mediaServerUser.updateMany"), { where: { userId: SHADOW }, data: { userId: WEB } });
  const names = opNames();
  assert.ok(names.indexOf("mediaServerUser.updateMany") < names.indexOf("user.delete"));
});

test("the web row's current link is read FOR UPDATE, after the claim and the refusal, before any write", async () => {
  // A user can hold a /link token and a merge code at once. Two links of
  // DIFFERENT Discord ids take different advisory locks, so only the web row's
  // own lock makes the second one see the first link as the one it replaces
  // (and revoke its roles).
  await mergeDiscordIntoWebAccount(WEB, DISCORD_ID, {
    claimCode: async () => { ops.push({ op: "claimCode" }); return true; },
  });
  const read = ops.find((o) => o.op === "$queryRaw")?.args as { sql: string; values: unknown[] };
  assert.match(read.sql, /SELECT "discordId" FROM "User" WHERE "id" = \? FOR UPDATE/);
  assert.deepEqual(read.values, [WEB]);
  assert.deepEqual(opNames(), ["$executeRaw", "claimCode", "user.findUnique", "$queryRaw", "user.update"]);
});

test("REGRESSION PIN: the same title on a DIFFERENT arr instance is not a conflict", async () => {
  // The dedup key is tmdbId:mediaType:arrInstance — the MediaRequest unique
  // includes arrInstance, so a default-instance and a 4K request for the same
  // title are distinct rows. Keying without arrInstance deleted the 4K variant.
  seedShadow();
  webRequests = [{ id: "w-100", tmdbId: 100, mediaType: "MOVIE", arrInstance: "" }];
  shadowRequests = [{ id: "r-4k", tmdbId: 100, mediaType: "MOVIE", arrInstance: "4k" }];
  const result = await mergeDiscordIntoWebAccount(WEB, DISCORD_ID, CLAIMED);
  assert.deepEqual(result, { migrated: 1 });
  assert.ok(!opNames().includes("mediaRequest.deleteMany"), "the 4K variant must survive the merge");
  assert.deepEqual(opArgs("mediaRequest.updateMany"), {
    where: { requestedBy: SHADOW },
    data: { requestedBy: WEB },
  });
});

test("all shadow requests conflict → deleted, updateMany SKIPPED, migrated 0 — the account is still absorbed", async () => {
  seedShadow();
  webRequests = [{ id: "w-100", tmdbId: 100, mediaType: "MOVIE", arrInstance: "" }];
  shadowRequests = [{ id: "r-dup", tmdbId: 100, mediaType: "MOVIE", arrInstance: "" }];
  const result = await mergeDiscordIntoWebAccount(WEB, DISCORD_ID, CLAIMED);
  assert.deepEqual(result, { migrated: 0 });
  assert.deepEqual(opArgs("mediaRequest.deleteMany"), { where: { id: { in: ["r-dup"] } } });
  assert.ok(!opNames().includes("mediaRequest.updateMany"), "nothing left to move");
  // The merge still completes: shadow deleted, web user linked.
  assert.deepEqual(opArgs("user.delete"), { where: { id: SHADOW } });
  assert.deepEqual(opArgs("user.update"), { where: { id: WEB }, data: { discordId: DISCORD_ID } });
});

test("issues, issue messages, and issue grabs ALWAYS migrate to the web user", async () => {
  seedShadow(); // no requests, no votes — the issue transfer is unconditional
  await mergeDiscordIntoWebAccount(WEB, DISCORD_ID, CLAIMED);
  assert.deepEqual(opArgs("issue.updateMany"), {
    where: { reportedBy: SHADOW },
    data: { reportedBy: WEB },
  });
  assert.deepEqual(opArgs("issueMessage.updateMany"), {
    where: { authorId: SHADOW },
    data: { authorId: WEB },
  });
  assert.deepEqual(opArgs("requestComment.updateMany"), {
    where: { authorId: SHADOW },
    data: { authorId: WEB },
  });
  assert.deepEqual(opArgs("issueGrab.updateMany"), {
    where: { triggeredById: SHADOW },
    data: { triggeredById: WEB },
  });
});

test("deletion votes dedup on tmdbId:mediaType — the web user's existing vote wins, the survivor transfers", async () => {
  seedShadow();
  webVotes = [{ tmdbId: 55, mediaType: "MOVIE" }];
  shadowVotes = [
    { id: "v-dup", tmdbId: 55, mediaType: "MOVIE" }, // both voted — count must not double
    { id: "v-keep", tmdbId: 66, mediaType: "TV" },
  ];
  await mergeDiscordIntoWebAccount(WEB, DISCORD_ID, CLAIMED);
  assert.deepEqual(opArgs("deletionVote.deleteMany"), { where: { id: { in: ["v-dup"] } } });
  assert.deepEqual(opArgs("deletionVote.updateMany"), {
    where: { userId: SHADOW },
    data: { userId: WEB },
  });
  // Conflict removal precedes the transfer — the shadow's duplicate must be
  // gone before its remaining votes take the web user's id.
  assert.ok(
    opNames().indexOf("deletionVote.deleteMany") < opNames().indexOf("deletionVote.updateMany"),
  );
});

test("a dropped duplicate vote that takes a title below the threshold clears its alert marker; a title still at the threshold keeps it", async () => {
  seedShadow();
  voteThreshold = "3";
  webVotes = [{ tmdbId: 55, mediaType: "MOVIE" }, { tmdbId: 56, mediaType: "TV" }];
  shadowVotes = [
    { id: "v-drop", tmdbId: 55, mediaType: "MOVIE" },
    { id: "v-stay", tmdbId: 56, mediaType: "TV" },
  ];
  voteTallies.set("55:MOVIE", 2); // was 3 with the duplicate
  voteTallies.set("56:TV", 3); // was 4
  await mergeDiscordIntoWebAccount(WEB, DISCORD_ID, CLAIMED);
  const markerDeletes = ops.filter((o) => o.op === "setting.deleteMany").map((o) => o.args);
  assert.deepEqual(markerDeletes, [{ where: { key: "deletionVoteNotified:55:MOVIE" } }]);
  // The tally is read after the duplicate is gone.
  assert.ok(opNames().indexOf("deletionVote.deleteMany") < opNames().indexOf("deletionVote.count"));
});

test("with the threshold off, or no duplicate vote, the merge reads no tally and touches no marker", async () => {
  seedShadow();
  webVotes = [{ tmdbId: 55, mediaType: "MOVIE" }];
  shadowVotes = [{ id: "v-drop", tmdbId: 55, mediaType: "MOVIE" }];
  await mergeDiscordIntoWebAccount(WEB, DISCORD_ID, CLAIMED); // threshold unset
  assert.ok(!opNames().includes("deletionVote.count"));
  assert.ok(!opNames().includes("setting.deleteMany"));

  ops.length = 0;
  voteThreshold = "3";
  shadowVotes = [{ id: "v-solo", tmdbId: 77, mediaType: "MOVIE" }];
  await mergeDiscordIntoWebAccount(WEB, DISCORD_ID, CLAIMED);
  assert.ok(!opNames().includes("setting.findUnique"));
  assert.ok(!opNames().includes("setting.deleteMany"));
});

test("no vote conflicts → no deleteMany, but the vote-transfer updateMany is still issued (unconditional)", async () => {
  seedShadow();
  shadowVotes = [{ id: "v-solo", tmdbId: 77, mediaType: "MOVIE" }];
  await mergeDiscordIntoWebAccount(WEB, DISCORD_ID, CLAIMED);
  assert.ok(!opNames().includes("deletionVote.deleteMany"));
  assert.deepEqual(opArgs("deletionVote.updateMany"), {
    where: { userId: SHADOW },
    data: { userId: WEB },
  });
});

test("merge finale: the shadow row is deleted BEFORE the web row takes the discordId, and the tx result flows out", async () => {
  seedShadow();
  shadowRequests = [
    { id: "r-1", tmdbId: 1, mediaType: "MOVIE", arrInstance: "" },
    { id: "r-2", tmdbId: 2, mediaType: "TV", arrInstance: "anime" },
  ];
  const result = await mergeDiscordIntoWebAccount(WEB, DISCORD_ID, CLAIMED);
  assert.deepEqual(result, { migrated: 2 });

  const names = opNames();
  const deleteIdx = names.indexOf("user.delete");
  const linkIdx = names.indexOf("user.update");
  assert.ok(deleteIdx !== -1 && linkIdx !== -1);
  // discordId is unique on User — the shadow holder must be gone before the
  // web row claims it, even transiently within the tx.
  assert.ok(deleteIdx < linkIdx, "shadow delete must precede the discordId claim");
  assert.deepEqual(opArgs("user.delete"), { where: { id: SHADOW } });
  assert.deepEqual(opArgs("user.update"), { where: { id: WEB }, data: { discordId: DISCORD_ID } });
});

// Guardrail 6g: a completed link lets that Discord account act as the user and
// survives a password change, so every NEW link is audited (and mailed to the
// owner, best-effort). Re-linking the id the user already has is not news.
test("a NEW link is audited after the commit; re-linking the same id is not", async () => {
  await mergeDiscordIntoWebAccount(WEB, DISCORD_ID, CLAIMED);
  await settle();
  const audits = ops.filter((o) => o.op === "auditLog.create").map((o) => o.args as { action: string; target: string; details: string });
  assert.equal(audits.length, 1);
  assert.equal(audits[0].action, "SETTINGS_CHANGE");
  assert.equal(audits[0].target, `discord-link:${WEB}`);
  assert.deepEqual(JSON.parse(audits[0].details), { type: "discord-link", discordId: DISCORD_ID, previousDiscordId: null, migrated: 0 });
  const names = ops.map((o) => o.op);
  assert.ok(names.indexOf("user.update") < names.indexOf("auditLog.create"), "audited after the link committed");
  assert.deepEqual(errors, []);

  ops.length = 0;
  webRow = { id: WEB, discordId: DISCORD_ID };
  existingUser = { id: WEB, email: "web@example.com" };
  await mergeDiscordIntoWebAccount(WEB, DISCORD_ID, CLAIMED);
  await settle();
  assert.equal(ops.filter((o) => o.op === "auditLog.create").length, 0, "the same link again is not a new link");
});

// ── the one-time code is claimed inside the transaction ─────────────────────

test("PIN: the code claim runs INSIDE the merge transaction, on its tx, right after the lock", async () => {
  // Inside is what makes the code single-use under concurrency (the loser's
  // conditional delete finds nothing) and what lets a failed merge keep it
  // (the rollback restores the row).
  let claimTx: unknown = null;
  await mergeDiscordIntoWebAccount(WEB, DISCORD_ID, {
    claimCode: async (tx) => {
      claimTx = tx;
      ops.push({ op: "claimCode" });
      return true;
    },
  });
  assert.equal(claimTx, fakeTx, "the claim must run on the transaction's own client");
  assert.deepEqual(opNames().slice(0, 2), ["$executeRaw", "claimCode"], "lock first, then the claim, then the merge");
});

test("PIN: a LOST claim throws DiscordCodeAlreadyUsedError and links, audits and revokes nothing", async () => {
  seedShadow();
  webRow = { id: WEB, discordId: "999999999999999999" }; // a re-link would revoke this one
  await assert.rejects(
    () => mergeDiscordIntoWebAccount(WEB, DISCORD_ID, { claimCode: async () => false }),
    (err: unknown) => err instanceof DiscordCodeAlreadyUsedError,
  );
  await settle();
  const writes = opNames().filter((op) => !op.endsWith(".findUnique") && !op.endsWith(".findMany") && op !== "$executeRaw");
  assert.deepEqual(writes, [], "no write may follow a lost claim");
  assert.equal(ops.filter((o) => o.op === "auditLog.create").length, 0, "nothing was linked, so nothing is audited");
  assert.deepEqual(roleDeletes(), [], "and no superseded member is revoked");
});

// ── what is owed to the shadow account moves with it ────────────────────────

test("the shadow's inbox rows and pending Outbox rows move to the web user BEFORE the shadow row is deleted", async () => {
  seedShadow();
  await mergeDiscordIntoWebAccount(WEB, DISCORD_ID, CLAIMED);
  const names = opNames();
  assert.deepEqual(opArgs("notification.updateMany"), { where: { userId: SHADOW }, data: { userId: WEB } });
  const outbox = ops.find((o) => o.op === "$executeRaw" && /UPDATE "Outbox"/.test((o.args as { sql: string }).sql));
  assert.ok(outbox, "the pending Outbox rows are re-pointed");
  const { sql, values } = outbox.args as { sql: string; values: unknown[] };
  // The row's own userId AND every payload value naming the shadow (the drain
  // reads the recipient from the payload).
  assert.match(sql, /SET "userId" = CASE WHEN "userId" = \? THEN \? ELSE "userId" END/);
  assert.match(sql, /payload = replace\(payload::text, \?, \?\)::jsonb/);
  assert.match(sql, /WHERE "userId" = \? OR strpos\(payload::text, \?\) > 0/);
  assert.deepEqual(values, [SHADOW, WEB, `"${SHADOW}"`, `"${WEB}"`, SHADOW, `"${SHADOW}"`]);
  const del = names.indexOf("user.delete");
  assert.ok(names.indexOf("notification.updateMany") < del, "the inbox moves before the cascade would take it");
  assert.ok(ops.indexOf(outbox) < ops.findIndex((o) => o.op === "user.delete"), "the outbox moves before the delete");
});

test("a plain link (no shadow) moves no inbox or Outbox rows", async () => {
  await mergeDiscordIntoWebAccount(WEB, DISCORD_ID, CLAIMED);
  assert.ok(!opNames().includes("notification.updateMany"));
  assert.equal(ops.filter((o) => o.op === "$executeRaw").length, 1, "only the lock");
});
