// Unit tests for src/lib/account-lifecycle.ts — the two halves of account
// removal, shared by the self-delete (/api/profile) and admin-delete
// (/api/admin/users/[id]) paths.
//
// The whole contract is WHICH data goes and which survives, so these tests pin
// the exact write set of each half:
//
//   deactivateUserInTx (REVERSIBLE — "block sign-in", not "erase")
//   - writes EXACTLY two things: every AuthSession row is deleted, and the User
//     row gets deactivatedAt + sessionsRevokedAt. A deepEqual on the update
//     payload fails the moment anyone re-adds a scrub field here;
//   - MediaServerUser is NEVER touched. The fake tx traps both updateMany and
//     deleteMany on it: severing that link orphans the user's Plex/Jellyfin
//     identity and silently stops every subsequent watch from being attributed
//     (getMyWatchHistory and the admin per-user views both resolve play history
//     through MediaServerUser.userId) — the exact regression this split fixes;
//   - identity data (email, provider keys, OAuth rows, push subs) survives, so
//     an admin can re-enable the account;
//   - the last-admin guard: only the exact role "ADMIN" arms it (advisory lock
//     42 + a CAS whose subquery counts other active admins); a 0-row CAS throws
//     LastAdminError BEFORE any write, so the caller's $transaction rolls back
//     with nothing issued (guardrail 23: propagate, don't swallow).
//
//   purgeUserDataInTx (IRREVERSIBLE — the admin-only PII scrub)
//   - refuses to run at all unless the row is already deactivated
//     (NotDeactivatedError), and is idempotent once purgedAt is set;
//   - scrubbed on the User row (deepEqual pins the full payload): name, email
//     (→ unique, unroutable deleted-<id>@deleted.invalid), image, passwordHash,
//     discordId, notificationEmail, plexClientId/plexUserId/jellyfinUserId;
//   - deleted outright: Account rows (OAuth tokens), AuthSessions, push subs,
//     Discord link tokens + merge codes, watchlist / hidden / notifications /
//     recommendations (the derived taste profile — same class of private per-user
//     data, and NOT among the "requests/votes/issues" the User model keeps),
//     Trakt data and the watchlist auto-request ledger;
//   - UNLINKED, never deleted: MediaServerUser rows get userId → null
//     (guardrail 28 — hard-deleting would restrict on play history);
//   - NEVER a hard-delete of the User row itself (requests/votes/issues stay
//     attached to the de-identified row) — user.delete on the fake tx throws.
//
// The tx client is a parameter, so no prisma stubbing is needed — a recording
// fake tx (with throwing traps for the forbidden ops) is passed in. No DB or
// network is touched. reactivateUser() talks to the real prisma singleton, so it
// is covered by the route tests (tests/admin-routes.test.mts) instead.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32); // the module's prisma import pulls in token-crypto

// Dynamic import so the env assignment above genuinely precedes the
// module-graph load (account-lifecycle imports ./prisma for its TxClient type).
const {
  deactivateUserInTx,
  purgeUserDataInTx,
  LastAdminError,
  NotDeactivatedError,
  TargetGoneError,
  isPurgedRow,
  purgedEmailFor,
  lockTargetInTx,
  assertTargetNotAdminInTx,
  isAdminTarget,
  targetOutranksCaller,
  targetRefusal,
  TargetBecameAdminError,
  TargetOutranksCallerError,
  USER_ROLE_LOCK_SQL,
} = await import("../src/lib/account-lifecycle.ts");
const { Permission } = await import("../src/lib/permissions.ts");
type AnyTx = Parameters<typeof deactivateUserInTx>[0];

// ── recording fake tx ───────────────────────────────────────────────────────
type Op = { op: string; args?: unknown };
const ops: Op[] = [];
const opNames = () => ops.map((o) => o.op);
let casRows = 1; // rows affected by the last-admin CAS ($executeRaw)
let userUpdateManyRows = 1; // rows affected by purge's final guarded update (races: set to 0)
let lastCas: { sql: string; values: unknown[] } | null = null;
// What user.findUnique returns to purgeUserDataInTx's precondition check.
let userState: { deactivatedAt: Date | null; purgedAt: Date | null; email?: string; plexUserId?: string | null } | null = null;
type AuditStoreRow = { id: string; target: string; userId: string | null; userName: string; details: string | null };
let auditStore: AuditStoreRow[] = [];
let ownedRequestIds: string[] = [];

function record(model: string, method: string) {
  return async (args: unknown) => {
    ops.push({ op: `${model}.${method}`, args });
    return { count: 1 };
  };
}

function trap(message: string) {
  return async () => {
    throw new Error(message);
  };
}

const baseTx = {
  $executeRawUnsafe: async (sql: string, ...params: unknown[]) => {
    ops.push({ op: "$executeRawUnsafe", args: { sql, params } });
    return 0;
  },
  // $executeRaw is invoked as a TAGGED TEMPLATE (strings array + bind values)
  // or with ONE Prisma.Sql (guardrail 23a). The per-user 2FA lock is the
  // latter and is recorded as its own op, never as a CAS.
  $executeRaw: async (strings: TemplateStringsArray | { text: string; values: unknown[] }, ...values: unknown[]) => {
    if (!Array.isArray(strings)) {
      const q = strings as { text: string; values: unknown[] };
      if (q.text.includes("pg_advisory_xact_lock")) {
        ops.push({ op: "mfaLock", args: { values: q.values } });
        return 0;
      }
      lastCas = { sql: q.text, values: q.values };
      ops.push({ op: "$executeRaw", args: lastCas });
      return casRows;
    }
    lastCas = { sql: (strings as TemplateStringsArray).join(" $bind "), values };
    ops.push({ op: "$executeRaw", args: lastCas });
    return casRows;
  },
  account: { deleteMany: record("account", "deleteMany") },
  authSession: { deleteMany: record("authSession", "deleteMany") },
  pushSubscription: { deleteMany: record("pushSubscription", "deleteMany") },
  pushSubscriptionRemoval: { deleteMany: record("pushSubscriptionRemoval", "deleteMany") },
  discordLinkToken: { deleteMany: record("discordLinkToken", "deleteMany") },
  discordMergeCode: { deleteMany: record("discordMergeCode", "deleteMany") },
  watchlistItem: { deleteMany: record("watchlistItem", "deleteMany") },
  hiddenItem: { deleteMany: record("hiddenItem", "deleteMany") },
  notification: { deleteMany: record("notification", "deleteMany") },
  outbox: { deleteMany: record("outbox", "deleteMany") },
  issue: { updateMany: record("issue", "updateMany") },
  userRecommendation: { deleteMany: record("userRecommendation", "deleteMany") },
  traktWatchedItem: { deleteMany: record("traktWatchedItem", "deleteMany") },
  traktRating: { deleteMany: record("traktRating", "deleteMany") },
  traktConnection: { deleteMany: record("traktConnection", "deleteMany") },
  autoRequestLedger: { deleteMany: record("autoRequestLedger", "deleteMany") },
  verificationToken: { deleteMany: record("verificationToken", "deleteMany") },
  plexTokenCache: { deleteMany: record("plexTokenCache", "deleteMany") },
  userTotp: { deleteMany: record("userTotp", "deleteMany") },
  webAuthnCredential: { deleteMany: record("webAuthnCredential", "deleteMany") },
  mfaRecoveryCode: { deleteMany: record("mfaRecoveryCode", "deleteMany") },
  // The purge reads the account's own request ids for the exact scrub of their
  // moderation rows (scrubOwnedRequestPii). The requests themselves are kept.
  mediaRequest: {
    findMany: async (args: unknown) => {
      ops.push({ op: "mediaRequest.findMany", args });
      return ownedRequestIds.map((id) => ({ id }));
    },
    delete: trap("account removal must never delete the user's requests — history stays attached"),
    deleteMany: trap("account removal must never delete the user's requests — history stays attached"),
    updateMany: trap("account removal must never reassign the user's requests"),
  },
  // Audit rows the purge's scrub finds (audit-scrub.ts): an in-memory list the
  // updateMany CAS rewrites, so a test can read the result back.
  auditLog: {
    findMany: async (args: { where: { target?: { in?: string[] } } }) => {
      ops.push({ op: "auditLog.findMany", args });
      return auditStore.filter((r) => r.target !== null && args.where.target?.in?.includes(r.target) && r.details?.match(/"target(User|Email)"/));
    },
    updateMany: async (args: { where: { id?: string; details?: string; userId?: string }; data: Record<string, unknown> }) => {
      ops.push({ op: "auditLog.updateMany", args });
      let count = 0;
      for (const r of auditStore) {
        if (args.where.id !== undefined && (r.id !== args.where.id || r.details !== args.where.details)) continue;
        if (args.where.userId !== undefined && r.userId !== args.where.userId) continue;
        Object.assign(r, args.data);
        count++;
      }
      return { count };
    },
  },
  user: {
    findUnique: async (args: unknown) => {
      ops.push({ op: "user.findUnique", args });
      return userState;
    },
    update: record("user", "update"),
    updateMany: async (args: unknown) => {
      ops.push({ op: "user.updateMany", args });
      return { count: userUpdateManyRows };
    },
    delete: trap("account removal must never hard-delete the User row — history stays attached"),
    deleteMany: trap("account removal must never hard-delete the User row — history stays attached"),
  },
};

// Deactivation must not touch the play-history identity link AT ALL — both
// mutation shapes are trapped, so any regression fails loudly rather than
// silently orphaning the user's watch history.
const deactivateTx = {
  ...baseTx,
  mediaServerUser: {
    updateMany: trap(
      "deactivation must NOT unlink MediaServerUser — it orphans the user's play history",
    ),
    deleteMany: trap("guardrail 28 violated: MediaServerUser must never be hard-deleted"),
  },
  // Deactivation is REVERSIBLE (guardrail 33): a re-enabled account must come
  // back with its two-factor intact, so the disable path never touches it.
  userTotp: { deleteMany: trap("deactivation must NOT remove two-factor — it is reversible") },
  webAuthnCredential: { deleteMany: trap("deactivation must NOT remove passkeys — it is reversible") },
  mfaRecoveryCode: { deleteMany: trap("deactivation must NOT remove recovery codes — it is reversible") },
  // Nor the audit trail: a disabled account is not an erased one.
  auditLog: {
    findMany: trap("deactivation must NOT scrub the audit trail — it is reversible"),
    updateMany: trap("deactivation must NOT scrub the audit trail — it is reversible"),
  },
} as unknown as AnyTx;

const purgeTx = {
  ...baseTx,
  mediaServerUser: {
    updateMany: record("mediaServerUser", "updateMany"),
    deleteMany: trap("guardrail 28 violated: MediaServerUser must never be hard-deleted"),
  },
} as unknown as AnyTx;

const NOW = new Date("2026-07-27T12:00:00.000Z");
const DISABLED_AT = new Date("2026-07-20T09:00:00.000Z");
const ID = "user-abc123";

const DEACTIVATE_OPS = ["authSession.deleteMany", "user.update"];
const PURGE_OPS = [
  "user.findUnique",
  "account.deleteMany",
  "authSession.deleteMany",
  // Two-factor credentials (guardrail 6d) — deleteAllMfaInTx's write set, under
  // the per-user 2FA lock every enrollment takes, so none can commit past it.
  "mfaLock",
  "userTotp.deleteMany",
  "webAuthnCredential.deleteMany",
  "mfaRecoveryCode.deleteMany",
  // The Plex sign-in token cache rows naming this person (email, plex.tv id).
  "plexTokenCache.deleteMany",
  "pushSubscription.deleteMany",
  "pushSubscriptionRemoval.deleteMany",
  "discordLinkToken.deleteMany",
  "discordMergeCode.deleteMany",
  "mediaServerUser.updateMany",
  "watchlistItem.deleteMany",
  "hiddenItem.deleteMany",
  "notification.deleteMany",
  "outbox.deleteMany",
  // The reporter's playback-context snapshot on their issues (issue-playback-context.ts).
  "issue.updateMany",
  "userRecommendation.deleteMany",
  // Trakt (guardrail 34c): the imported history, ratings (40c) and the connection row.
  "traktWatchedItem.deleteMany",
  "traktRating.deleteMany",
  "traktConnection.deleteMany",
  // The watchlist auto-request ledger (guardrail 34b): every title from this
  // person's Summonarr/Plex/Trakt watchlists, with its source.
  "autoRequestLedger.deleteMany",
  "verificationToken.deleteMany",
  // The audit trail's copies of who this was (audit-scrub.ts): rows ABOUT the
  // account lose the target name/email, rows BY it lose the actor name.
  "auditLog.findMany",
  // Legacy session:<sid> revoke rows naming the account (scrubLegacySessionRevokePii).
  "auditLog.findMany",
  // The requests it still owns, for the exact scrub of their moderation rows
  // (scrubOwnedRequestPii) — none here, so no audit read follows it.
  "mediaRequest.findMany",
  // Its requests' moderation rows naming it as the requester (scrubRequesterPii).
  "auditLog.findMany",
  "auditLog.updateMany",
  "user.updateMany",
];

function opArgs(op: string): unknown {
  const found = ops.find((o) => o.op === op);
  assert.ok(found, `expected op ${op} to have been issued`);
  return found.args;
}

beforeEach(() => {
  ops.length = 0;
  casRows = 1;
  userUpdateManyRows = 1;
  lastCas = null;
  userState = { deactivatedAt: DISABLED_AT, purgedAt: null, email: "member@example.com", plexUserId: null };
  auditStore = [];
  ownedRequestIds = [];
});

// ── deactivate ──────────────────────────────────────────────────────────────

test("deactivate, non-admin: no advisory lock, no CAS — exactly the session kill + row flag", async () => {
  await deactivateUserInTx(deactivateTx, ID, "USER", NOW);
  assert.deepEqual(opNames(), DEACTIVATE_OPS); // nothing else is touched
  assert.deepEqual(opArgs("authSession.deleteMany"), { where: { userId: ID } });
});

test("deactivate writes EXACTLY the two lifecycle timestamps — no personal field is scrubbed", async () => {
  await deactivateUserInTx(deactivateTx, ID, "USER", NOW);
  // deepEqual pins both directions: the row is disabled, and NOTHING else is
  // written — email, provider keys, passwordHash, Discord and notification
  // settings all survive so an admin can re-enable the account intact.
  assert.deepEqual(opArgs("user.update"), {
    where: { id: ID },
    data: { deactivatedAt: NOW, sessionsRevokedAt: NOW },
  });
});

test("deactivate leaves the MediaServerUser link alone (play history keeps being attributed)", async () => {
  // deactivateTx traps BOTH mediaServerUser mutations, so this test passing is
  // the proof: the user's Plex/Jellyfin identity stays bound to their row and
  // watches recorded after they were disabled still resolve to them.
  await deactivateUserInTx(deactivateTx, ID, "USER", NOW);
  assert.ok(!opNames().some((o) => o.startsWith("mediaServerUser.")));
});

test("deactivate: OAuth/push/Discord rows survive — only sessions are dropped", async () => {
  await deactivateUserInTx(deactivateTx, ID, "USER", NOW);
  for (const op of ["account.deleteMany", "pushSubscription.deleteMany", "discordLinkToken.deleteMany"]) {
    assert.ok(!opNames().includes(op), `${op} must not run on the reversible path`);
  }
});

test("deactivate: only the exact role string ADMIN arms the last-admin guard (ISSUE_ADMIN does not)", async () => {
  await deactivateUserInTx(deactivateTx, ID, "ISSUE_ADMIN", NOW);
  assert.ok(!opNames().includes("$executeRawUnsafe"), "no advisory lock for ISSUE_ADMIN");
  assert.ok(!opNames().includes("$executeRaw"), "no CAS for ISSUE_ADMIN");
  assert.deepEqual(opNames(), DEACTIVATE_OPS);
});

test("deactivate, ADMIN target: advisory lock 42 first, then the CAS, then the write set", async () => {
  casRows = 1; // another active admin exists — the CAS deactivated the row
  await deactivateUserInTx(deactivateTx, ID, "ADMIN", NOW);
  assert.deepEqual(opNames(), ["$executeRawUnsafe", "$executeRaw", ...DEACTIVATE_OPS]);
  assert.deepEqual(opArgs("$executeRawUnsafe"), {
    sql: "SELECT pg_advisory_xact_lock(42)",
    params: [],
  });
});

test("the CAS deactivates in place, is guarded on still-active + other-admins-remain, and binds [now, id]", async () => {
  await deactivateUserInTx(deactivateTx, ID, "ADMIN", NOW);
  assert.ok(lastCas, "CAS statement must have been issued");
  const sql = lastCas!.sql.replace(/\s+/g, " ");
  assert.match(sql, /UPDATE "User" SET "deactivatedAt" = \$bind/);
  assert.match(sql, /WHERE id = \$bind AND "deactivatedAt" IS NULL/); // idempotence guard
  // The atomic other-admins count — the reason this is a CAS and not a read-then-write.
  assert.match(
    sql,
    /\(SELECT COUNT\(\*\) FROM "User" WHERE role = 'ADMIN' AND "deactivatedAt" IS NULL\) > 1/,
  );
  // Values travel as bind params, never interpolated; `now` is the SAME instance.
  assert.equal(lastCas!.values.length, 2);
  assert.equal(lastCas!.values[0], NOW);
  assert.equal(lastCas!.values[1], ID);
});

test("last active admin: 0-row CAS throws LastAdminError with NOT ONE write issued", async () => {
  casRows = 0;
  await assert.rejects(
    () => deactivateUserInTx(deactivateTx, ID, "ADMIN", NOW),
    (err: unknown) => err instanceof LastAdminError && err instanceof Error,
  );
  // Only the lock + the failed CAS ran — the throw precedes every write, so the
  // caller's transaction rolls back having changed nothing.
  assert.deepEqual(opNames(), ["$executeRawUnsafe", "$executeRaw"]);
});

test("deactivatedAt and sessionsRevokedAt are the SAME `now` instant the caller passed (JWT-iat cutoff)", async () => {
  await deactivateUserInTx(deactivateTx, ID, "USER", NOW);
  const { data } = opArgs("user.update") as { data: Record<string, unknown> };
  // Reference equality: the caller's single timestamp is used verbatim for
  // both, so no JWT issued before this instant can outlive the removal.
  assert.equal(data.deactivatedAt, NOW);
  assert.equal(data.sessionsRevokedAt, NOW);
});

// ── purge ───────────────────────────────────────────────────────────────────

test("purge REFUSES an account that is still active — nothing is written", async () => {
  userState = { deactivatedAt: null, purgedAt: null };
  await assert.rejects(
    () => purgeUserDataInTx(purgeTx, ID, NOW),
    (err: unknown) => err instanceof NotDeactivatedError,
  );
  // The precondition read is the ONLY op — an admin can never destroy a live
  // user's data in one step.
  assert.deepEqual(opNames(), ["user.findUnique"]);
});

test("purge on a missing row throws TargetGoneError (a 404, not 'disable first') rather than scrubbing something else", async () => {
  userState = null;
  await assert.rejects(
    () => purgeUserDataInTx(purgeTx, ID, NOW),
    (err: unknown) => err instanceof TargetGoneError,
  );
  assert.deepEqual(opNames(), ["user.findUnique"]);
});

test("purge is idempotent — an already-purged row is a no-op, not a second scrub", async () => {
  userState = { deactivatedAt: DISABLED_AT, purgedAt: new Date("2026-07-21T00:00:00.000Z") };
  await purgeUserDataInTx(purgeTx, ID, NOW);
  assert.deepEqual(opNames(), ["user.findUnique"]);
});

test("purge of a disabled account issues the full scrub set, in order", async () => {
  await purgeUserDataInTx(purgeTx, ID, NOW);
  assert.deepEqual(opNames(), PURGE_OPS);
  // The Plex token cache has no user id column; its own tests pin its filter.
  for (const op of PURGE_OPS.slice(1, 12).filter((name) => name !== "plexTokenCache.deleteMany" && name !== "mfaLock")) {
    assert.deepEqual(opArgs(op), { where: { userId: ID } }, op);
  }
  // Scoped to THIS account: the ledger rows of everyone else stay.
  assert.deepEqual(opArgs("autoRequestLedger.deleteMany"), { where: { userId: ID } });
});

test("purge scrubs the audit trail's copies of who this was — target name/email on rows ABOUT the account, the actor name on rows BY it", async () => {
  auditStore = [
    { id: "a1", target: `user:${ID}`, userId: "admin-1", userName: "Admin", details: JSON.stringify({ targetUser: "Alice", targetEmail: "alice@example.com", before: { role: "USER" }, after: { role: "ADMIN" } }) },
    { id: "a2", target: "user:someone-else", userId: "admin-1", userName: "Admin", details: JSON.stringify({ targetUser: "Bob", targetEmail: "bob@example.com" }) },
    { id: "a3", target: "auth:login", userId: ID, userName: "alice@example.com", details: JSON.stringify({ provider: "credentials" }) },
  ];
  await purgeUserDataInTx(purgeTx, ID, NOW);
  const about = auditStore.find((r) => r.id === "a1")!;
  assert.deepEqual(JSON.parse(about.details!), { before: { role: "USER" }, after: { role: "ADMIN" } }, "what happened stays, who it was goes");
  assert.equal(about.userName, "Admin", "the acting admin is not the purged person");
  const other = auditStore.find((r) => r.id === "a2")!;
  assert.match(other.details!, /bob@example\.com/, "another account's rows are untouched");
  const by = auditStore.find((r) => r.id === "a3")!;
  assert.equal(by.userName, "[redacted]", "the purged person's own rows lose their name/email");
  assert.equal(by.userId, ID, "still keyed by the id");
  const scrubFind = opArgs("auditLog.findMany") as { where: { target: { in: string[] } } };
  assert.deepEqual(scrubFind.where.target.in, [`user:${ID}`, `discord-link:${ID}`], "the details scrub is scoped to THIS account");
});

test("purge reads THIS account's request ids and scrubs their moderation rows by exact request target", async () => {
  ownedRequestIds = ["req-1", "req-2"];
  await purgeUserDataInTx(purgeTx, ID, NOW);
  assert.deepEqual(opArgs("mediaRequest.findMany"), { where: { requestedBy: ID }, select: { id: true } });
  const exact = ops.filter((o) => o.op === "auditLog.findMany")
    .map((o) => (o.args as { where: { action?: unknown; target?: unknown } }).where)
    .filter((w) => (w.target as { in?: string[] } | undefined)?.in?.every((target) => target.startsWith("request:")));
  assert.equal(exact.length, 1, "one exact-target read for one chunk of ids");
  assert.deepEqual(exact[0].target, { in: ["request:req-1", "request:req-2"] });
  // REQUEST_COMMENT rows (guardrail 14e) name the requester by id like the moderation rows, so the purge scrubs them too.
  assert.deepEqual(exact[0].action, { in: ["REQUEST_APPROVE", "REQUEST_DECLINE", "REQUEST_DELETE", "REQUEST_COMMENT"] });
  // Inside the purge transaction, before the row's own scrub.
  assert.ok(opNames().indexOf("mediaRequest.findMany") < opNames().indexOf("user.updateMany"));
});

test("the purge payload is EXACTLY the personal-data field set — nothing more, nothing less", async () => {
  await purgeUserDataInTx(purgeTx, ID, NOW);
  // deepEqual pins both directions: every personal field is nulled/replaced, and
  // no OTHER field (role, quotas, createdAt, …) is touched — requests/votes/
  // issues stay attached to the de-identified row. deactivatedAt is absent from
  // `data` on purpose: the row is ALREADY disabled and must stay that way — it's
  // re-asserted in `where` instead, as the atomic race guard (see the dedicated
  // race test below).
  assert.deepEqual(opArgs("user.updateMany"), {
    where: { id: ID, deactivatedAt: { not: null } },
    data: {
      name: "Deleted user",
      email: `deleted-${ID}@deleted.invalid`,
      image: null,
      passwordHash: null,
      discordId: null,
      notificationEmail: null,
      plexClientId: null,
      plexUserId: null,
      jellyfinUserId: null,
      jellyfinInstance: null,
      purgedAt: NOW,
      sessionsRevokedAt: NOW,
    },
  });
});

test("purge never clears deactivatedAt — a purged row can't come back as a live account", async () => {
  await purgeUserDataInTx(purgeTx, ID, NOW);
  const { data } = opArgs("user.updateMany") as { data: Record<string, unknown> };
  assert.ok(!("deactivatedAt" in data), "deactivatedAt must be left untouched by the purge");
});

test("purge re-checks deactivation atomically in the same statement that scrubs the row — a concurrent reactivate aborts the whole purge instead of leaving a zombie", async () => {
  // Simulates a reactivate winning the race AFTER purge's precondition read (at
  // the top of the function) but BEFORE its final write, several awaited
  // deletes later: the guarded updateMany matches 0 rows because deactivatedAt
  // is no longer set. Without this guard the write would go through anyway,
  // producing a row with purgedAt set but deactivatedAt NULL — a zombie that
  // miscounts as a second active admin in every last-admin CAS in this codebase.
  userUpdateManyRows = 0;
  await assert.rejects(
    () => purgeUserDataInTx(purgeTx, ID, NOW),
    (err: unknown) => err instanceof NotDeactivatedError,
  );
  // The full scrub sequence still ran up to and including the guarded write —
  // it's the throw AFTER that write, not a skipped write, that aborts the purge
  // and rolls the caller's $transaction back with nothing durable.
  assert.deepEqual(opNames(), PURGE_OPS);
});

test("the tombstone email is unique per user id and sits on the unroutable .invalid TLD", async () => {
  await purgeUserDataInTx(purgeTx, "user-one", NOW);
  const first = (opArgs("user.updateMany") as { data: { email: string } }).data.email;
  ops.length = 0;
  await purgeUserDataInTx(purgeTx, "user-two", NOW);
  const second = (opArgs("user.updateMany") as { data: { email: string } }).data.email;

  assert.notEqual(first, second); // id keeps the unique-email constraint satisfiable
  for (const email of [first, second]) {
    assert.match(email, /^deleted-user-(one|two)@deleted\.invalid$/);
  }
});

test("purge drops the user's pending notification-email verification tokens (their identifier carries the address)", async () => {
  // Left behind, a confirm link clicked inside its TTL would write the personal
  // address back onto the scrubbed row.
  await purgeUserDataInTx(purgeTx, ID, NOW);
  assert.deepEqual(opArgs("verificationToken.deleteMany"), {
    where: { identifier: { startsWith: `notif-email:${ID}:` } },
  });
});

test("purge drops the Plex token cache rows that name the account, by the id and email read before the scrub", async () => {
  // The cache keeps the verified email and plex.tv account id in plaintext and
  // has no user id column; the scrub nulls plexUserId, so it must be read first.
  userState = { deactivatedAt: DISABLED_AT, purgedAt: null, email: "ada@example.com", plexUserId: "plex-77" };
  await purgeUserDataInTx(purgeTx, ID, NOW);
  assert.deepEqual(opArgs("plexTokenCache.deleteMany"), {
    where: { OR: [{ plexUserId: "plex-77" }, { email: "ada@example.com" }] },
  });
  assert.ok(
    opNames().indexOf("plexTokenCache.deleteMany") < opNames().indexOf("user.updateMany"),
    "inside the purge, before the row is anonymized",
  );
});

test("purge of an account with no Plex id matches the token cache by email alone, never a null id", async () => {
  // `plexUserId: null` in the filter would delete every legacy row in the table.
  userState = { deactivatedAt: DISABLED_AT, purgedAt: null, email: "ada@example.com", plexUserId: null };
  await purgeUserDataInTx(purgeTx, ID, NOW);
  assert.deepEqual(opArgs("plexTokenCache.deleteMany"), { where: { OR: [{ email: "ada@example.com" }] } });
});

// ── purged-row detection (the pre-`purgedAt` migration gap) ─────────────────

test("isPurgedRow recognises a row scrubbed BEFORE purgedAt existed, by its tombstone email", async () => {
  // The gap that shipped a zombie: `purgedAt` is new, so every account removed
  // by the older anonymize-on-delete code has the scrubbed shape and a NULL
  // marker. A bare `purgedAt != null` test reads those as merely "disabled" and
  // lets them be re-enabled — producing an ACTIVE row nobody can sign into (no
  // password, no provider subject, no OAuth rows, an unroutable email) that
  // still counts toward the active-admin total.
  const legacy = { id: "abc123", email: "deleted-abc123@deleted.invalid", purgedAt: null };
  assert.equal(isPurgedRow(legacy), true);

  // The explicit marker still wins on its own, whatever the address.
  assert.equal(isPurgedRow({ id: "x", email: "real@example.com", purgedAt: new Date() }), true);

  // A live account is never mistaken for one — including the near-miss where
  // the tombstone belongs to a DIFFERENT id (the address embeds the row's own).
  assert.equal(isPurgedRow({ id: "x", email: "real@example.com", purgedAt: null }), false);
  assert.equal(isPurgedRow({ id: "x", email: "deleted-someone-else@deleted.invalid", purgedAt: null }), false);
});

test("the purge writes exactly the address isPurgedRow looks for (no drift between them)", async () => {
  await purgeUserDataInTx(purgeTx, ID, NOW);
  const { data } = opArgs("user.updateMany") as { data: { email: string } };
  assert.equal(data.email, purgedEmailFor(ID));
  // The round trip is the invariant: whatever purge writes must be detectable.
  assert.equal(isPurgedRow({ id: ID, email: data.email, purgedAt: null }), true);
});

test("purge severs the MediaServerUser identity by UNLINKING (userId → null), never by deletion", async () => {
  // purgeTx's mediaServerUser.deleteMany throws, so this test going green also
  // proves no hard-delete was attempted (guardrail 28) — watch history rows
  // survive, just unattributed. This is the ONE step deactivation skips.
  await purgeUserDataInTx(purgeTx, ID, NOW);
  assert.deepEqual(opArgs("mediaServerUser.updateMany"), {
    where: { userId: ID },
    data: { userId: null },
  });
});

// ── the admin-target gate shared by the admin account routes ────────────────

test("lockTargetInTx: lock 42 FIRST, then the re-read; a non-ADMIN caller is refused for a role-USER row carrying the ADMIN bit", async () => {
  const lockedState = { role: "USER", permissions: Permission.ADMIN, deactivatedAt: null };
  const tx = {
    ...baseTx,
    user: {
      ...baseTx.user,
      findUnique: async (args: unknown) => {
        ops.push({ op: "user.findUnique", args });
        return lockedState;
      },
    },
  } as unknown as Parameters<typeof lockTargetInTx>[0];
  await assert.rejects(() => lockTargetInTx(tx, ID, Permission.MANAGE_USERS), (err: unknown) => err instanceof TargetBecameAdminError);
  assert.deepEqual(opNames(), ["$executeRawUnsafe", "user.findUnique"]);
  assert.deepEqual(opArgs("$executeRawUnsafe"), { sql: USER_ROLE_LOCK_SQL, params: [] });
  assert.equal(USER_ROLE_LOCK_SQL, "SELECT pg_advisory_xact_lock(42)");
  // The wrapper the session/purge/reactivate routes call applies the same rule.
  ops.length = 0;
  await assert.rejects(() => assertTargetNotAdminInTx(tx, ID, Permission.MANAGE_USERS), (err: unknown) => err instanceof TargetBecameAdminError);
  // A full admin may act on it, and gets the fresh row back.
  ops.length = 0;
  assert.deepEqual(await lockTargetInTx(tx, ID, Permission.ADMIN), lockedState);
});

test("isAdminTarget: role ADMIN OR the ADMIN bit; ISSUE_ADMIN, management bits and a missing row are not admin targets", () => {
  assert.equal(isAdminTarget({ role: "ADMIN", permissions: 0n }), true);
  assert.equal(isAdminTarget({ role: "USER", permissions: Permission.ADMIN }), true);
  assert.equal(isAdminTarget({ role: "ISSUE_ADMIN", permissions: Permission.MANAGE_ISSUES }), false);
  assert.equal(isAdminTarget({ role: "USER", permissions: Permission.MANAGE_USERS }), false);
  assert.equal(isAdminTarget({ role: "USER", permissions: null }), false);
  assert.equal(isAdminTarget(null), false);
});

// A delegate manages accounts at or below its own level: a peer holding a
// management permission the caller lacks is off limits, by the same gate.
test("targetOutranksCaller: a management bit the caller lacks outranks it; the same or fewer bits, baseline bits and an ADMIN caller do not", () => {
  const usersOnly = Permission.MANAGE_USERS | Permission.REQUEST;
  // Effective mask: an unseeded ISSUE_ADMIN row (permissions 0) still holds MANAGE_ISSUES.
  assert.equal(targetOutranksCaller({ role: "ISSUE_ADMIN", permissions: 0n }, usersOnly), true);
  assert.equal(targetOutranksCaller({ role: "USER", permissions: Permission.MANAGE_USERS | Permission.MANAGE_REQUESTS }, usersOnly), true);
  assert.equal(targetOutranksCaller({ role: "USER", permissions: Permission.MANAGE_ISSUES }, usersOnly), true);
  // The same or fewer management bits stay manageable — the delegated job.
  assert.equal(targetOutranksCaller({ role: "USER", permissions: Permission.MANAGE_USERS }, usersOnly), false);
  assert.equal(targetOutranksCaller({ role: "USER", permissions: 0n }, usersOnly), false);
  assert.equal(targetOutranksCaller({ role: "USER", permissions: null }, usersOnly), false);
  assert.equal(targetOutranksCaller({ role: "ISSUE_ADMIN", permissions: 0n }, usersOnly | Permission.MANAGE_ISSUES), false);
  // Non-management bits the caller lacks are the subset rule's business, not this one's.
  assert.equal(targetOutranksCaller({ role: "USER", permissions: Permission.AUTO_APPROVE | Permission.QUOTA_UNLIMITED }, usersOnly), false);
  // An ADMIN caller is never outranked; a missing row is the 404's business.
  assert.equal(targetOutranksCaller({ role: "ISSUE_ADMIN", permissions: Permission.MANAGE_ISSUES | Permission.MANAGE_REQUESTS }, Permission.ADMIN), false);
  assert.equal(targetOutranksCaller(null, usersOnly), false);
});

test("targetRefusal: admin target first, then the peer rule; null for an ADMIN caller and a manageable target", () => {
  const usersOnly = Permission.MANAGE_USERS;
  assert.equal(targetRefusal({ role: "ADMIN", permissions: 0n }, usersOnly), "admin");
  assert.equal(targetRefusal({ role: "USER", permissions: Permission.ADMIN }, usersOnly), "admin");
  assert.equal(targetRefusal({ role: "ISSUE_ADMIN", permissions: 0n }, usersOnly), "outranks");
  assert.equal(targetRefusal({ role: "USER", permissions: Permission.MANAGE_USERS }, usersOnly), null);
  assert.equal(targetRefusal({ role: "ADMIN", permissions: Permission.ADMIN }, Permission.ADMIN), null);
  assert.equal(targetRefusal(null, usersOnly), null);
});

test("lockTargetInTx: a delegate is refused, under lock 42, for a target holding management permissions it lacks; a same-level peer comes back", async () => {
  let lockedState = { role: "ISSUE_ADMIN", permissions: 0n, deactivatedAt: null as Date | null };
  const tx = {
    ...baseTx,
    user: { ...baseTx.user, findUnique: async (args: unknown) => { ops.push({ op: "user.findUnique", args }); return lockedState; } },
  } as unknown as Parameters<typeof lockTargetInTx>[0];
  await assert.rejects(() => lockTargetInTx(tx, ID, Permission.MANAGE_USERS), (err: unknown) => err instanceof TargetOutranksCallerError);
  assert.deepEqual(opNames(), ["$executeRawUnsafe", "user.findUnique"]);
  await assert.rejects(() => assertTargetNotAdminInTx(tx, ID, Permission.MANAGE_USERS), (err: unknown) => err instanceof TargetOutranksCallerError);
  // The same target is manageable by a delegate that holds its bits, and by an ADMIN.
  assert.deepEqual(await lockTargetInTx(tx, ID, Permission.MANAGE_USERS | Permission.MANAGE_ISSUES), lockedState);
  assert.deepEqual(await lockTargetInTx(tx, ID, Permission.ADMIN), lockedState);
  lockedState = { role: "USER", permissions: Permission.MANAGE_USERS, deactivatedAt: null };
  assert.deepEqual(await lockTargetInTx(tx, ID, Permission.MANAGE_USERS), lockedState);
});

test("lock 42 is spelled once: no source file outside account-lifecycle.ts carries the literal", async () => {
  const { readdir, readFile } = await import("node:fs/promises");
  const path = await import("node:path");
  const root = path.resolve(import.meta.dirname, "../src");
  const offenders: string[] = [];
  async function walk(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "generated") await walk(full);
      } else if (/\.(ts|tsx)$/.test(entry.name) && !full.endsWith(path.join("lib", "account-lifecycle.ts"))) {
        if ((await readFile(full, "utf8")).includes("pg_advisory_xact_lock(42)")) offenders.push(path.relative(root, full));
      }
    }
  }
  await walk(root);
  assert.deepEqual(offenders, [], "take lock 42 through lockUserRolesInTx / lockTargetInTx");
});
