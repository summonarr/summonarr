// Unit tests for isSafeToReconcileJellyfinUsers (src/lib/download-policy.ts) —
// the sole guard between a degraded Jellyfin /Users response and a mass
// soft-deactivation of every MediaServerUser absent from it. getJellyfinAllUsers
// only throws on a non-2xx, so a 200 carrying a truncated list (reduced API-key
// elevation, transient server quirk) reaches the reconcile looking legitimate;
// this predicate is what refuses it. A regression here re-creates the incident
// that motivated guardrail 28. Pure function — boundary-tested exhaustively.
import { test } from "node:test";
import assert from "node:assert/strict";
import { isSafeToReconcileJellyfinUsers, PRUNE_MAX_SHRINK } from "../src/lib/download-policy.ts";

// Arguments: (fetched users, active rows before the run, active rows whose user
// is missing from the fetch — exactly what the reconcile would turn inactive).
test("an empty fetch is never safe — even with no prior active users", () => {
  assert.equal(isSafeToReconcileJellyfinUsers(0, 0, 0), false);
  assert.equal(isSafeToReconcileJellyfinUsers(0, 10, 10), false);
});

test("first sync (no prior active rows) is safe for any non-empty fetch", () => {
  assert.equal(isSafeToReconcileJellyfinUsers(1, 0, 0), true);
  assert.equal(isSafeToReconcileJellyfinUsers(500, 0, 0), true);
});

test("steady state and growth are safe", () => {
  assert.equal(isSafeToReconcileJellyfinUsers(10, 10, 0), true);
  assert.equal(isSafeToReconcileJellyfinUsers(12, 10, 0), true);
});

test("shrink tolerance boundary: exactly PRUNE_MAX_SHRINK departures pass, one more refuses", () => {
  const prior = 10;
  assert.equal(isSafeToReconcileJellyfinUsers(prior - PRUNE_MAX_SHRINK, prior, PRUNE_MAX_SHRINK), true);
  assert.equal(isSafeToReconcileJellyfinUsers(prior - PRUNE_MAX_SHRINK - 1, prior, PRUNE_MAX_SHRINK + 1), false);
});

test("a truncated response (large shrink) refuses to reconcile", () => {
  assert.equal(isSafeToReconcileJellyfinUsers(3, 50, 47), false);
  assert.equal(isSafeToReconcileJellyfinUsers(1, 4, 3), false);
});

test("small servers: shrink-to-one passes only within tolerance", () => {
  // 3 active → 1 fetched is exactly PRUNE_MAX_SHRINK (2) departures: allowed.
  assert.equal(isSafeToReconcileJellyfinUsers(1, 3, 2), true);
  // 4 active → 1 fetched exceeds it: refused.
  assert.equal(isSafeToReconcileJellyfinUsers(1, 4, 3), false);
});

test("the guard counts the departures, not the fetch size: a truncated list padded with new or disabled users still refuses", () => {
  // 10 active rows; the fetch holds 2 of them plus 8 users with no active row
  // (new users, or users disabled on the server). Its size matches the active
  // count, but the reconcile would deactivate 8 rows.
  assert.equal(isSafeToReconcileJellyfinUsers(10, 10, 8), false);
});

// ═══ syncDownloadPolicies: guardrail 28 — the per-instance prune scope ══════
//
// Multi-server support widened MediaServerUser's identity to
// (source, serverInstance, sourceUserId). syncJellyfinPolicies's soft-delete
// prune (isSafeToReconcileJellyfinUsers, tested above, is only the safety
// GATE around it) must scope its updateMany by the instance it's CURRENTLY
// syncing — without that scoping, a user who exists only on a second,
// independently-configured Jellyfin server looks "absent" the moment the
// FIRST server's sync runs with the first server's /Users list, and gets
// soft-deactivated even though they never left anywhere. This is a real
// guardrail-28 violation, not a hypothetical: it destroys that user's
// attribution to play history the live poller can never rebuild (guardrail
// 19 — no Jellyfin backfill cron exists).
//
// Unlike the pure-predicate tests above, these run the real
// syncDownloadPolicies/syncJellyfinPolicies end to end. Outbound HTTP goes to a
// fake globalThis.fetch (as in jellyfin.test.mts — the servers use private IP
// addresses, so the SSRF check never needs a DNS lookup), and the database is an
// in-memory stub installed with shadowPrismaModel (as in jellyfin-config.test.mts).
// Two servers are configured together: the default ("") and a named "remote",
// like someone who also syncs a friend's second server.
import { prisma } from "../src/lib/prisma.ts";
import { shadowPrismaModel, shadowPrismaClientMethod } from "./_helpers.mts";

const DEFAULT_URL = "http://10.77.0.1:8096";
const REMOTE_URL = "http://10.77.0.2:8096";

interface MsuRow {
  id: string;
  source: string;
  serverInstance: string;
  sourceUserId: string;
  username: string;
  email: string | null;
  isServerAdmin: boolean;
  downloadsEnabled: boolean | null;
  active: boolean;
  manualUserLink: boolean;
  offboardPending?: boolean;
  userId?: string | null;
}

const settings = new Map<string, string>();
const msuStore = new Map<string, MsuRow>();
let beforeUpsert: ((sourceUserId: string) => void) | null = null;
let upsertCount = 0;

// ── offboarding state (jellyfin-offboarding.ts) ─────────────────────────────
// The Summonarr accounts a departed identity can sign in as, their AuthSession
// rows, and the audit rows the revoke writes. revokeAllUserSessions runs for
// real against these through the $transaction stub below.
interface UserRow {
  id: string;
  role: string;
  permissions: bigint;
  name: string | null;
  email: string;
  jellyfinUserId: string | null;
  sessionsRevokedAt: Date | null;
}
const userStore = new Map<string, UserRow>();
const sessionStore = new Map<string, { sessionId: string; userId: string }>();
const auditRows: Array<{ action: string; target: string; userId: string | null; details: string | null }> = [];
let txThrows = 0; // fail the next N revoke transactions
let reconcileThrows = 0; // fail the next N reconcile updateManys (a busy pool)
let clearThrows = 0; // fail the next N offboardPending clears
const settingThrowKeys = new Set<string>(); // setting.findUnique keys that throw

function seedUser(row: Partial<UserRow> & { id: string }, sessions = 2): void {
  userStore.set(row.id, {
    role: "USER", permissions: 0n, name: row.id, email: `${row.id}@example.com`,
    jellyfinUserId: null, sessionsRevokedAt: null, ...row,
  });
  for (let i = 0; i < sessions; i++) {
    const sessionId = `${row.id}-s${i}`;
    sessionStore.set(sessionId, { sessionId, userId: row.id });
  }
}
const sessionsOf = (userId: string) => [...sessionStore.values()].filter((s) => s.userId === userId).length;
const offboardAudits = () =>
  auditRows.filter((r) => r.action === "SESSION_REVOKE" && (r.details ?? "").includes("jellyfin_offboarded"));

function seedMsu(row: MsuRow): void {
  msuStore.set(row.id, row);
}

function compoundKeyOf(r: { source: string; serverInstance: string; sourceUserId: string }): string {
  return `${r.source}:${r.serverInstance}:${r.sourceUserId}`;
}

shadowPrismaModel(prisma, "setting", {
  findUnique: async (args: { where: { key: string } }) => {
    if (settingThrowKeys.has(args.where.key)) throw new Error(`setting read failed (unit test): ${args.where.key}`);
    const value = settings.get(args.where.key);
    return value !== undefined ? { key: args.where.key, value } : null;
  },
  findMany: async (args?: { where?: { key?: { in?: string[] } } }) => {
    const keys = args?.where?.key?.in ?? [];
    return keys.flatMap((k) => (settings.has(k) ? [{ key: k, value: settings.get(k)! }] : []));
  },
});

function findUser(where: { id?: string; jellyfinUserId?: string }): UserRow | undefined {
  return [...userStore.values()].find((u) =>
    where.id !== undefined ? u.id === where.id : u.jellyfinUserId === where.jellyfinUserId,
  );
}
const userDelegate = {
  // No account-linking under test here — every identity resolves unlinked.
  findMany: async () => [],
  findUnique: async (args: { where: { id?: string; jellyfinUserId?: string } }) => {
    const u = findUser(args.where);
    return u ? { ...u } : null;
  },
  update: async (args: { where: { id: string }; data: Partial<UserRow> }) => {
    const u = findUser(args.where);
    if (!u) throw new Error("user.update: no row");
    Object.assign(u, args.data);
    return { ...u };
  },
};
shadowPrismaModel(prisma, "user", userDelegate);

const authSessionDelegate = {
  findMany: async (args: { where: { userId: string } }) =>
    [...sessionStore.values()].filter((s) => s.userId === args.where.userId).map((s) => ({ sessionId: s.sessionId })),
  deleteMany: async (args: { where: { userId: string } }) => {
    let count = 0;
    for (const [k, v] of sessionStore) if (v.userId === args.where.userId) { sessionStore.delete(k); count++; }
    return { count };
  },
};
shadowPrismaModel(prisma, "authSession", authSessionDelegate);

shadowPrismaModel(prisma, "auditLog", {
  create: async (args: { data: { action: string; target: string; userId: string | null; details: string | null } }) => {
    auditRows.push(args.data);
    return args.data;
  },
});

// Interactive transactions: revokeAllUserSessions, and the sync's per-user
// write (which reads the registry row under lock first). Writes land in the
// stores directly. A forced revoke failure fires on the session read, before
// any revoke write; the sync's own transactions never touch authSession.
let onRegistryRead: (() => void) | null = null;
let msuDelegate: unknown = null;
// A registry row held by a concurrent writer for this long (ms): a transaction
// whose interactive timeout (Prisma's default 5 s when none is passed) does not
// outlast the hold fails the way Prisma's would, with P2028.
let registryHeldMs = 0;
const txOptionsSeen: Array<{ maxWait?: number; timeout?: number } | undefined> = [];
shadowPrismaClientMethod(prisma, "$transaction", async (fn: (tx: unknown) => Promise<unknown>, opts?: { maxWait?: number; timeout?: number }) => {
  txOptionsSeen.push(opts);
  if (registryHeldMs > 0 && (opts?.timeout ?? 5_000) <= registryHeldMs) {
    throw Object.assign(new Error("Transaction already closed (unit test: registry lock held)"), { code: "P2028" });
  }
  return fn({
    $executeRawUnsafe: async () => 0,
    $executeRaw: async () => 0, // revokeAllUserSessions' User row and push-registration locks
    pushSubscription: { deleteMany: async () => ({ count: 0 }) },
    // registeredSlugsForUpdateInTx: SELECT "value" FROM "Setting" WHERE key = 'jellyfinInstances' FOR UPDATE.
    $queryRaw: async () => {
      const hook = onRegistryRead;
      onRegistryRead = null;
      hook?.();
      const value = settings.get("jellyfinInstances");
      return value !== undefined ? [{ value }] : [];
    },
    user: userDelegate,
    get authSession() {
      if (txThrows > 0) {
        txThrows--;
        throw new Error("transaction exploded (unit test)");
      }
      return authSessionDelegate;
    },
    get mediaServerUser() {
      return msuDelegate;
    },
  });
});

type MsuWhere = {
  source?: string;
  serverInstance?: string | { in: string[] };
  active?: boolean;
  OR?: Array<{ sourceUserId?: string; userId?: string }>;
};
function msuMatches(r: MsuRow, where: MsuWhere): boolean {
  return (where.source === undefined || r.source === where.source)
    && (where.serverInstance === undefined
      || (typeof where.serverInstance === "string"
        ? r.serverInstance === where.serverInstance
        : where.serverInstance.in.includes(r.serverInstance)))
    && (where.active === undefined || r.active === where.active)
    && (where.OR === undefined || where.OR.some((c) =>
      (c.sourceUserId !== undefined && r.sourceUserId === c.sourceUserId)
      || (c.userId !== undefined && r.userId === c.userId)));
}

msuDelegate = {
  findFirst: async (args: { where: MsuWhere }) => {
    const row = [...msuStore.values()].find((r) => msuMatches(r, args.where));
    return row ? { id: row.id } : null;
  },
  findMany: async (args?: { where?: { source?: string; serverInstance?: string; offboardPending?: boolean }; select?: unknown }) => {
    const where = args?.where ?? {};
    return [...msuStore.values()].filter(
      (r) => (where.source === undefined || r.source === where.source)
        && (where.serverInstance === undefined || r.serverInstance === where.serverInstance)
        && (where.offboardPending === undefined || (r.offboardPending ?? false) === where.offboardPending),
    );
  },
  upsert: async (args: {
    where: { source_serverInstance_sourceUserId: { source: string; serverInstance: string; sourceUserId: string } };
    create: Omit<MsuRow, "id" | "active" | "manualUserLink"> & Partial<Pick<MsuRow, "active" | "manualUserLink">>;
    update: Partial<MsuRow>;
  }) => {
    upsertCount++;
    const key = args.where.source_serverInstance_sourceUserId;
    // A write committed by someone else just before this statement (an admin's pin).
    const hook = beforeUpsert;
    beforeUpsert = null;
    hook?.(key.sourceUserId);
    const existing = [...msuStore.values()].find((r) => compoundKeyOf(r) === compoundKeyOf(key));
    if (existing) {
      Object.assign(existing, args.update);
      return existing;
    }
    const created: MsuRow = {
      id: `msu-${msuStore.size + 1}`,
      active: true,
      manualUserLink: false,
      ...args.create,
    };
    msuStore.set(created.id, created);
    return created;
  },
  updateMany: async (args: {
    where: { source: string; serverInstance?: string; sourceUserId: { notIn: string[] } | string; active?: boolean; offboardPending?: boolean; manualUserLink?: boolean };
    data: { active?: boolean; offboardPending?: boolean; userId?: string };
  }) => {
    // The automatic account binding: one row by its key, only while unpinned.
    if (args.where.manualUserLink !== undefined) {
      let bound = 0;
      for (const r of msuStore.values()) {
        if (r.source === args.where.source && r.serverInstance === args.where.serverInstance
          && r.sourceUserId === args.where.sourceUserId && r.manualUserLink === args.where.manualUserLink) {
          Object.assign(r, args.data);
          bound++;
        }
      }
      return { count: bound };
    }
    // The offboarding pass clearing a decided identity (by exact id, every server).
    if (typeof args.where.sourceUserId === "string") {
      if (clearThrows > 0) {
        clearThrows--;
        throw new Error("pending clear failed (unit test)");
      }
      let cleared = 0;
      for (const r of msuStore.values()) {
        if (r.source === args.where.source && r.sourceUserId === args.where.sourceUserId
          && (r.offboardPending ?? false) === args.where.offboardPending) {
          Object.assign(r, args.data);
          cleared++;
        }
      }
      return { count: cleared };
    }
    const notIn = args.where.sourceUserId.notIn;
    // serverInstance is OPTIONAL here on purpose: an absent key must behave
    // like real Prisma (no filter on that field, matching every instance) so a
    // test that deliberately reverts the guardrail-28 scoping exercises the
    // ACTUAL historical bug shape instead of accidentally matching nothing.
    if (reconcileThrows > 0) {
      reconcileThrows--;
      throw new Error("Unable to start a transaction in the given time (unit test)");
    }
    let count = 0;
    for (const r of msuStore.values()) {
      if (
        r.source === args.where.source
        && (args.where.serverInstance === undefined || r.serverInstance === args.where.serverInstance)
        && r.active === args.where.active
        && !notIn.includes(r.sourceUserId)
      ) {
        Object.assign(r, args.data);
        count++;
      }
    }
    return { count };
  },
};
shadowPrismaModel(prisma, "mediaServerUser", msuDelegate);

let respond: (url: string) => Response | Promise<Response> = (url) => {
  throw new Error(`unexpected fetch ${url} — script a responder for this test`);
};
globalThis.fetch = (async (input: RequestInfo | URL) => respond(String(input))) as typeof fetch;

const okJson = (data: unknown) =>
  new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });

// Dynamic import so the prisma-shadow/fetch stubs above precede the module
// graph (the established pattern — see jellyfin.test.mts).
const { syncDownloadPolicies, RECONCILE_CONFIRM_RUNS, RECONCILE_CONFIRM_MIN_MS } = await import("../src/lib/download-policy.ts");

test("guardrail 28: a user existing ONLY on a second Jellyfin instance survives the FIRST instance's prune untouched, while a genuine same-instance departure is still pruned", async () => {
  settings.clear();
  msuStore.clear();

  // Two independently-configured Jellyfin servers: the default and a named
  // "remote" (jellyfinRemoteUrl/jellyfinRemoteApiKey — see media-instances.ts).
  settings.set("jellyfinUrl", DEFAULT_URL);
  settings.set("jellyfinApiKey", "key-default");
  settings.set("jellyfinRemoteUrl", REMOTE_URL);
  settings.set("jellyfinRemoteApiKey", "key-remote");
  settings.set("jellyfinInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));

  // Pre-existing rows: two on the default instance (one staying, one about to
  // genuinely depart), one on "remote" that the default instance's sync must
  // never be able to see or touch.
  seedMsu({ id: "row-a1", source: "jellyfin", serverInstance: "", sourceUserId: "a1", username: "alice-old", email: null, isServerAdmin: false, downloadsEnabled: null, active: true, manualUserLink: false });
  seedMsu({ id: "row-a2", source: "jellyfin", serverInstance: "", sourceUserId: "a2-departed", username: "alice2-old", email: null, isServerAdmin: false, downloadsEnabled: null, active: true, manualUserLink: false });
  seedMsu({ id: "row-b1", source: "jellyfin", serverInstance: "remote", sourceUserId: "b1", username: "bob-old", email: null, isServerAdmin: false, downloadsEnabled: null, active: true, manualUserLink: false });

  respond = (url) => {
    if (url === `${DEFAULT_URL}/Users`) {
      // a2-departed is genuinely gone from THIS server; b1 was never here — it
      // lives on the other server entirely.
      return okJson([{ Id: "a1", Name: "alice", Policy: { IsAdministrator: false, EnableContentDownloading: true } }]);
    }
    if (url === `${REMOTE_URL}/Users`) {
      return okJson([{ Id: "b1", Name: "bob", Policy: { IsAdministrator: false, EnableContentDownloading: true } }]);
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  const results = await syncDownloadPolicies();
  assert.equal(results.every((r) => r.errors === 0), true, `expected zero errors, got ${JSON.stringify(results)}`);

  assert.equal(msuStore.get("row-a1")!.active, true, "still-present same-instance user stays active");
  assert.equal(msuStore.get("row-a2")!.active, false, "a genuine same-instance departure is still pruned");
  assert.equal(
    msuStore.get("row-b1")!.active,
    true,
    "guardrail 28: a user that exists ONLY on the OTHER instance must survive this instance's prune — it was never absent from ITS OWN server",
  );
});

test("reconcile wedge escape: an over-tolerance shrink refuses, then the SAME fetched set on the Nth identical run is accepted and pruned", async () => {
  settings.clear();
  msuStore.clear();
  settings.set("jellyfinUrl", DEFAULT_URL);
  settings.set("jellyfinApiKey", "key-default");

  // 5 active users, then a real mass departure leaves 1 — beyond
  // PRUNE_MAX_SHRINK, so the guard refuses. That refusal used to be PERMANENT:
  // it skips the only writer of active=false, so priorActiveCount never shrank
  // and the warn fired every run forever with no remediation path. The
  // confirmation counter accepts the shrink once the IDENTICAL fetched set has
  // been observed RECONCILE_CONFIRM_RUNS consecutive runs over at least
  // RECONCILE_CONFIRM_MIN_MS.
  for (let i = 1; i <= 5; i++) {
    seedMsu({ id: `w-${i}`, source: "jellyfin", serverInstance: "", sourceUserId: `w${i}`, username: `w${i}`, email: null, isServerAdmin: false, downloadsEnabled: null, active: true, manualUserLink: false });
  }
  respond = (url) => {
    if (url === `${DEFAULT_URL}/Users`) {
      return okJson([{ Id: "w1", Name: "w1", Policy: { IsAdministrator: false, EnableContentDownloading: true } }]);
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  const realNow = Date.now;
  let clock = realNow.call(Date);
  Date.now = () => clock;
  try {
    // Runs minutes apart (cron plus an admin's manual sync) never confirm on
    // their own: the count is reached, the time is not.
    for (let run = 1; run <= RECONCILE_CONFIRM_RUNS + 1; run++) {
      await syncDownloadPolicies();
      assert.equal(
        [...msuStore.values()].filter((r) => r.active).length,
        5,
        `run ${run}: an unconfirmed shrink must not prune (runs alone are not a confirmation)`,
      );
      clock += 5 * 60 * 1000;
    }
    // Hours later the IDENTICAL set is still what the server reports — accepted.
    clock += RECONCILE_CONFIRM_MIN_MS;
    await syncDownloadPolicies();
  } finally {
    Date.now = realNow;
  }
  const active = [...msuStore.values()].filter((r) => r.active).map((r) => r.sourceUserId);
  assert.deepEqual(active, ["w1"], "the persistent identical set is finally accepted and the departures pruned");
});

test("a confirmation needs the runs too: one refused run followed by a long wait does not prune", async () => {
  settings.clear();
  msuStore.clear();
  settings.set("jellyfinUrl", DEFAULT_URL);
  settings.set("jellyfinApiKey", "key-default");
  for (let i = 1; i <= 5; i++) {
    seedMsu({ id: `t-${i}`, source: "jellyfin", serverInstance: "", sourceUserId: `t${i}`, username: `t${i}`, email: null, isServerAdmin: false, downloadsEnabled: null, active: true, manualUserLink: false });
  }
  respond = (url) => {
    if (url === `${DEFAULT_URL}/Users`) return okJson([{ Id: "t1", Name: "t1", Policy: { IsAdministrator: false, EnableContentDownloading: true } }]);
    throw new Error(`unexpected fetch ${url}`);
  };
  const realNow = Date.now;
  let clock = realNow.call(Date);
  Date.now = () => clock;
  try {
    await syncDownloadPolicies();
    clock += RECONCILE_CONFIRM_MIN_MS * 2;
    await syncDownloadPolicies();
  } finally {
    Date.now = realNow;
  }
  assert.equal([...msuStore.values()].filter((r) => r.active).length, 5, "two runs are fewer than the confirmation needs");
});

test("a truncated fetch padded with disabled and brand-new users does not mass-deactivate the absent active users", async () => {
  settings.clear();
  msuStore.clear();
  settings.set("jellyfinUrl", DEFAULT_URL);
  settings.set("jellyfinApiKey", "key-default");
  // 6 active members, 4 rows already inactive (disabled on the server).
  for (let i = 1; i <= 6; i++) {
    seedMsu({ id: `p-${i}`, source: "jellyfin", serverInstance: "", sourceUserId: `p${i}`, username: `p${i}`, email: null, isServerAdmin: false, downloadsEnabled: true, active: true, manualUserLink: false });
  }
  for (let i = 1; i <= 4; i++) {
    seedMsu({ id: `d-${i}`, source: "jellyfin", serverInstance: "", sourceUserId: `d${i}`, username: `d${i}`, email: null, isServerAdmin: false, downloadsEnabled: true, active: false, manualUserLink: false, offboardPending: false });
  }
  // A truncated answer: 2 of the 6 members, the 4 disabled users and 2 new
  // ones — 8 users against 6 active rows, yet 4 members are missing.
  respond = (url) => {
    if (url === `${DEFAULT_URL}/Users`) {
      return okJson([
        { Id: "p1", Name: "p1", Policy: { IsAdministrator: false, EnableContentDownloading: true } },
        { Id: "p2", Name: "p2", Policy: { IsAdministrator: false, EnableContentDownloading: true } },
        ...[1, 2, 3, 4].map((i) => ({ Id: `d${i}`, Name: `d${i}`, Policy: { IsAdministrator: false, EnableContentDownloading: true, IsDisabled: true } })),
        { Id: "n1", Name: "n1", Policy: { IsAdministrator: false, EnableContentDownloading: true } },
        { Id: "n2", Name: "n2", Policy: { IsAdministrator: false, EnableContentDownloading: true } },
      ]);
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  await syncDownloadPolicies();
  for (let i = 1; i <= 6; i++) {
    assert.equal(msuStore.get(`p-${i}`)!.active, true, `member p${i} must not be deactivated on a truncated fetch`);
  }
});

test("guardrails 28/35: a named server removed while its user sync runs gets no active row back, and its pass stops", async () => {
  settings.clear();
  msuStore.clear();
  settings.set("jellyfinRemoteUrl", REMOTE_URL);
  settings.set("jellyfinRemoteApiKey", "key-remote");
  settings.set("jellyfinInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  seedMsu({ id: "rm-1", source: "jellyfin", serverInstance: "remote", sourceUserId: "r1", username: "r1-old", email: null, isServerAdmin: false, downloadsEnabled: true, active: true, manualUserLink: false });
  seedMsu({ id: "rm-2", source: "jellyfin", serverInstance: "remote", sourceUserId: "r2", username: "r2-old", email: null, isServerAdmin: false, downloadsEnabled: true, active: true, manualUserLink: false });
  respond = (url) => {
    if (url === `${REMOTE_URL}/Users`) {
      return okJson([
        { Id: "r1", Name: "r1", Policy: { IsAdministrator: false, EnableContentDownloading: true } },
        { Id: "r2", Name: "r2", Policy: { IsAdministrator: false, EnableContentDownloading: true } },
        { Id: "r3", Name: "r3", Policy: { IsAdministrator: false, EnableContentDownloading: true } },
      ]);
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  // The removal commits just before the first write takes the registry lock:
  // the registry drops the slug and every row of the server is soft-deleted.
  onRegistryRead = () => {
    settings.set("jellyfinInstances", JSON.stringify([]));
    for (const r of msuStore.values()) if (r.serverInstance === "remote") r.active = false;
  };
  const writesBefore = upsertCount;
  await syncDownloadPolicies();
  onRegistryRead = null;
  assert.equal(upsertCount, writesBefore, "nothing is written once the server is gone");
  assert.equal([...msuStore.values()].filter((r) => r.serverInstance === "remote" && r.active).length, 0, "no active row on the removed server");
  assert.equal([...msuStore.values()].some((r) => r.sourceUserId === "r3"), false, "no row created for the removed server");
});

test("a changed user's write outlasts a media-instances save holding the registry row (its full 30 s transaction)", async () => {
  const { BATCH_TX_TIMEOUT } = await import("../src/lib/batch-write.ts");
  settings.clear();
  msuStore.clear();
  settings.set("jellyfinRemoteUrl", REMOTE_URL);
  settings.set("jellyfinRemoteApiKey", "key-remote");
  settings.set("jellyfinInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  seedMsu({ id: "hold-1", source: "jellyfin", serverInstance: "remote", sourceUserId: "h1", username: "h1-old", email: null, isServerAdmin: false, downloadsEnabled: true, active: true, manualUserLink: false });
  respond = (url) => {
    if (url === `${REMOTE_URL}/Users`) {
      return okJson([{ Id: "h1", Name: "h1-renamed", Policy: { IsAdministrator: false, EnableContentDownloading: true } }]);
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  txOptionsSeen.length = 0;
  registryHeldMs = BATCH_TX_TIMEOUT;
  let results;
  try {
    results = await syncDownloadPolicies();
  } finally {
    registryHeldMs = 0;
  }
  assert.equal(results.every((r) => r.errors === 0), true, `expected zero errors, got ${JSON.stringify(results)}`);
  assert.equal(msuStore.get("hold-1")!.username, "h1-renamed", "the changed row is written");
  const opts = txOptionsSeen[0];
  assert.ok(opts && (opts.maxWait ?? 2_000) > 2_000, "waits longer than Prisma's 2 s default for a connection");
});

// ═══ Jellyfin offboarding (jellyfin-offboarding.ts) ════════════════════════
//
// A member removed or disabled on the Jellyfin server can no longer sign in,
// but the Summonarr session they hold stays valid — the iOS app's forever
// (guardrail 6c). The hourly user sync is where the departure is learned, so it
// signs out the account whose sign-in identity it was: only once the identity is
// gone from EVERY configured server (guardrail 35), never an admin, and never by
// deleting anything (guardrail 28).

const user = (id: string, extra: Record<string, unknown> = {}) =>
  ({ Id: id, Name: id, Policy: { IsAdministrator: false, EnableContentDownloading: true, ...extra } });

function resetOffboarding(): void {
  settings.clear();
  msuStore.clear();
  userStore.clear();
  sessionStore.clear();
  auditRows.length = 0;
  txThrows = 0;
  reconcileThrows = 0;
  clearThrows = 0;
  settingThrowKeys.clear();
  settings.set("jellyfinUrl", DEFAULT_URL);
  settings.set("jellyfinApiKey", "key-default");
}

function seedRow(id: string, sourceUserId: string, over: Partial<MsuRow> = {}): void {
  seedMsu({
    id, source: "jellyfin", serverInstance: "", sourceUserId, username: sourceUserId, email: null,
    isServerAdmin: false, downloadsEnabled: null, active: true, manualUserLink: false, ...over,
  });
}

const flush = () => new Promise((r) => setImmediate(r));

test("offboarding: a member REMOVED from the Jellyfin server is signed out everywhere and audited; the row is only soft-deleted", async () => {
  resetOffboarding();
  seedRow("row-gone", "j-gone", { userId: "u-gone" });
  seedRow("row-stay", "j-stay", { userId: "u-stay" });
  seedUser({ id: "u-gone", jellyfinUserId: "j-gone" });
  seedUser({ id: "u-stay", jellyfinUserId: "j-stay" });
  respond = (url) => {
    if (url === `${DEFAULT_URL}/Users`) return okJson([user("j-stay")]);
    throw new Error(`unexpected fetch ${url}`);
  };

  const results = await syncDownloadPolicies();
  assert.ok(results.every((r) => r.errors === 0), JSON.stringify(results));
  assert.equal(msuStore.get("row-gone")!.active, false);
  assert.ok(msuStore.has("row-gone"), "guardrail 28: the identity row is kept");
  assert.equal(sessionsOf("u-gone"), 0, "every session of the departed member is revoked");
  assert.ok(userStore.get("u-gone")!.sessionsRevokedAt instanceof Date, "revokeAllUserSessions stamps the cutoff");
  assert.equal(sessionsOf("u-stay"), 2, "a member still on the server keeps their sessions");
  await flush();
  const audits = offboardAudits();
  assert.equal(audits.length, 1);
  assert.equal(audits[0].target, "user:u-gone");
  assert.equal(audits[0].userId, "system");

  // The next run sees the row already inactive: no second revoke, no second audit.
  seedUser({ id: "u-gone", jellyfinUserId: "j-gone" }, 1); // e.g. signed in with a local password since
  await syncDownloadPolicies();
  await flush();
  assert.equal(sessionsOf("u-gone"), 1, "offboarding fires once, on the transition");
  assert.equal(offboardAudits().length, 1);
});

test("offboarding: a member DISABLED on the server is marked inactive and signed out; re-enabling re-activates the row", async () => {
  resetOffboarding();
  seedRow("row-dis", "j-dis", { userId: "u-dis" });
  seedUser({ id: "u-dis", jellyfinUserId: "j-dis" });
  let disabled = true;
  respond = (url) => {
    if (url === `${DEFAULT_URL}/Users`) return okJson([user("j-dis", { IsDisabled: disabled })]);
    throw new Error(`unexpected fetch ${url}`);
  };

  await syncDownloadPolicies();
  assert.equal(msuStore.get("row-dis")!.active, false, "a disabled account is as gone as a removed one");
  assert.equal(sessionsOf("u-dis"), 0);
  await flush();
  assert.equal(offboardAudits().length, 1);

  disabled = false;
  await syncDownloadPolicies();
  assert.equal(msuStore.get("row-dis")!.active, true, "re-enabled on the server ⇒ active again");
});

test("offboarding (guardrail 35): an identity still on ANOTHER configured server is not signed out", async () => {
  resetOffboarding();
  settings.set("jellyfinRemoteUrl", REMOTE_URL);
  settings.set("jellyfinRemoteApiKey", "key-remote");
  settings.set("jellyfinInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  // u-linked signs in as j-a1, removed from the default server, but is still on
  // "remote" under that server's own id, linked to the same account.
  seedRow("row-a1", "j-a1", { userId: "u-linked" });
  seedRow("row-b1", "j-b1", { serverInstance: "remote", userId: "u-linked" });
  seedUser({ id: "u-linked", jellyfinUserId: "j-a1" });
  // u-same's id is also present (and active) on "remote".
  seedRow("row-a2", "j-shared", { userId: "u-same" });
  seedRow("row-b2", "j-shared", { serverInstance: "remote" });
  seedUser({ id: "u-same", jellyfinUserId: "j-shared" });
  seedRow("row-a3", "j-keep");
  respond = (url) => {
    if (url === `${DEFAULT_URL}/Users`) return okJson([user("j-keep")]);
    if (url === `${REMOTE_URL}/Users`) return okJson([user("j-b1"), user("j-shared")]);
    throw new Error(`unexpected fetch ${url}`);
  };

  await syncDownloadPolicies();
  assert.equal(msuStore.get("row-a1")!.active, false);
  assert.equal(msuStore.get("row-a2")!.active, false);
  assert.equal(sessionsOf("u-linked"), 2, "a linked identity on another server keeps the member signed in");
  assert.equal(sessionsOf("u-same"), 2, "the same id active on another server keeps the member signed in");
  await flush();
  assert.equal(offboardAudits().length, 0);
});

test("offboarding: an ADMIN (role or ADMIN bit) is never signed out", async () => {
  resetOffboarding();
  const { Permission } = await import("../src/lib/permissions.ts");
  seedRow("row-r", "j-role-admin", { userId: "u-role" });
  seedRow("row-b", "j-bit-admin", { userId: "u-bit" });
  seedRow("row-k", "j-keep");
  seedUser({ id: "u-role", role: "ADMIN", jellyfinUserId: "j-role-admin" });
  seedUser({ id: "u-bit", permissions: Permission.ADMIN, jellyfinUserId: "j-bit-admin" });
  respond = (url) => {
    if (url === `${DEFAULT_URL}/Users`) return okJson([user("j-keep")]);
    throw new Error(`unexpected fetch ${url}`);
  };

  await syncDownloadPolicies();
  assert.equal(msuStore.get("row-r")!.active, false);
  assert.equal(sessionsOf("u-role"), 2);
  assert.equal(sessionsOf("u-bit"), 2);
  await flush();
  assert.equal(offboardAudits().length, 0);
});

test("offboarding: a COLD server with no opinion holds every identity back until it answers", async () => {
  resetOffboarding();
  settings.set("jellyfinRemoteUrl", REMOTE_URL);
  settings.set("jellyfinRemoteApiKey", "key-remote");
  settings.set("jellyfinInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  seedRow("row-gone", "j-gone", { userId: "u-gone" });
  seedRow("row-keep", "j-keep");
  seedUser({ id: "u-gone", jellyfinUserId: "j-gone" });
  let remoteUp = false; // "remote" has never stored a user: cold
  respond = (url) => {
    if (url === `${DEFAULT_URL}/Users`) return okJson([user("j-keep")]);
    if (url === `${REMOTE_URL}/Users`) {
      return remoteUp ? okJson([user("j-other")]) : new Response("down", { status: 503 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  await syncDownloadPolicies();
  assert.equal(msuStore.get("row-gone")!.active, false, "the departure itself is still recorded");
  assert.equal(sessionsOf("u-gone"), 2, "the member might be on the server that didn't answer");

  // Next hour the cold server answers — the held-back identity is decided then,
  // although its own row was already inactive (no new transition).
  remoteUp = true;
  await syncDownloadPolicies();
  assert.equal(sessionsOf("u-gone"), 0);
  await flush();
  assert.equal(offboardAudits().length, 1);
});

test("offboarding: a cold server answering an EMPTY user list has no opinion either", async () => {
  // guardrail 35: "cold with a failing/empty fetch" — a 200 with no users (an API
  // key without admin elevation, a server mid-restart) says nothing about who
  // is on it.
  resetOffboarding();
  settings.set("jellyfinRemoteUrl", REMOTE_URL);
  settings.set("jellyfinRemoteApiKey", "key-remote");
  settings.set("jellyfinInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  seedRow("row-gone", "j-gone", { userId: "u-gone" });
  seedRow("row-keep", "j-keep");
  seedUser({ id: "u-gone", jellyfinUserId: "j-gone" });
  respond = (url) => {
    if (url === `${DEFAULT_URL}/Users`) return okJson([user("j-keep")]);
    if (url === `${REMOTE_URL}/Users`) return okJson([]);
    throw new Error(`unexpected fetch ${url}`);
  };

  await syncDownloadPolicies();
  assert.equal(sessionsOf("u-gone"), 2);
});

test("offboarding: a STALE server (rows stored, fetch failed) does not hold it back — its last-known rows count", async () => {
  resetOffboarding();
  settings.set("jellyfinRemoteUrl", REMOTE_URL);
  settings.set("jellyfinRemoteApiKey", "key-remote");
  settings.set("jellyfinInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  seedRow("row-gone", "j-gone", { userId: "u-gone" });
  seedRow("row-keep", "j-keep");
  seedRow("row-remote", "j-other", { serverInstance: "remote" });
  seedUser({ id: "u-gone", jellyfinUserId: "j-gone" });
  respond = (url) => {
    if (url === `${DEFAULT_URL}/Users`) return okJson([user("j-keep")]);
    if (url === `${REMOTE_URL}/Users`) return new Response("down", { status: 503 });
    throw new Error(`unexpected fetch ${url}`);
  };

  await syncDownloadPolicies();
  assert.equal(sessionsOf("u-gone"), 0);
});

test("offboarding: a named server removed and re-added under the same slug, whose user fetch then fails, holds its identities pending until it answers", async () => {
  resetOffboarding();
  settings.set("jellyfinRemoteUrl", REMOTE_URL);
  settings.set("jellyfinRemoteApiKey", "key-remote");
  settings.set("jellyfinInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  seedRow("row-keep", "j-keep");
  // What the removal left (markRemovedJellyfinUsersInTx): every row on the slug
  // inactive and pending, though the server never said anyone left. j-left is
  // also gone from the default server; u-mixed's id lives only on remote.
  seedRow("row-r1", "j-back", { serverInstance: "remote", userId: "u-back", active: false, offboardPending: true });
  seedRow("row-r2", "j-left", { serverInstance: "remote", userId: "u-left", active: false, offboardPending: true });
  seedUser({ id: "u-back", jellyfinUserId: "j-back" });
  seedUser({ id: "u-left", jellyfinUserId: "j-left" });
  // An identity pending on the ANSWERING server, with no row on remote, is
  // still decided: one silent server doesn't stall everyone.
  seedRow("row-gone", "j-gone", { userId: "u-gone" });
  seedUser({ id: "u-gone", jellyfinUserId: "j-gone" });
  let remoteUp = false;
  respond = (url) => {
    if (url === `${DEFAULT_URL}/Users`) return okJson([user("j-keep")]);
    if (url === `${REMOTE_URL}/Users`) {
      return remoteUp ? okJson([user("j-back")]) : new Response("down", { status: 503 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  await syncDownloadPolicies();
  assert.equal(sessionsOf("u-back"), 2, "a re-added server that didn't answer never signs its members out");
  assert.equal(sessionsOf("u-left"), 2);
  assert.equal(msuStore.get("row-r1")!.offboardPending, true, "held, not decided");
  assert.equal(msuStore.get("row-r2")!.offboardPending, true);
  assert.equal(sessionsOf("u-gone"), 0, "an identity with no row on the silent server is still decided");

  // The re-added server answers: j-back is on it again, j-left is not.
  remoteUp = true;
  await syncDownloadPolicies();
  assert.equal(msuStore.get("row-r1")!.active, true);
  assert.equal(sessionsOf("u-back"), 2, "still a member once the server answered");
  assert.equal(sessionsOf("u-left"), 0, "gone from every server that answered");
  assert.equal(msuStore.get("row-r2")!.offboardPending, false);
});

test("offboarding: a failed revoke is reported and retried on the next run", async () => {
  resetOffboarding();
  seedRow("row-gone", "j-gone", { userId: "u-gone" });
  seedRow("row-keep", "j-keep");
  seedUser({ id: "u-gone", jellyfinUserId: "j-gone" });
  respond = (url) => {
    if (url === `${DEFAULT_URL}/Users`) return okJson([user("j-keep")]);
    throw new Error(`unexpected fetch ${url}`);
  };

  txThrows = 1;
  const first = await syncDownloadPolicies();
  assert.equal(sessionsOf("u-gone"), 2);
  assert.ok(first.some((r) => r.source === "jellyfin-offboarding" && r.errors === 1), "the cron run is not-ok");

  const second = await syncDownloadPolicies();
  assert.ok(second.every((r) => r.errors === 0), JSON.stringify(second));
  assert.equal(sessionsOf("u-gone"), 0, "the identity stayed pending and is signed out on the retry");
});

// Offboarding learns of a departure only on the active→inactive TRANSITION, which
// the sync sees once. The row must be marked pending by the inactive write itself: a run that throws AFTER that write (and before the
// offboarding pass) used to drop it, and every later run read the row as already
// inactive — the member's sessions (the iOS app's never expire) lived on.
test("offboarding: a DISABLED member's departure survives a run that throws after the inactive write (the reconcile updateMany fails)", async () => {
  resetOffboarding();
  seedRow("row-dis", "j-dis", { userId: "u-dis" });
  seedRow("row-keep", "j-keep");
  seedUser({ id: "u-dis", jellyfinUserId: "j-dis" });
  respond = (url) => {
    if (url === `${DEFAULT_URL}/Users`) return okJson([user("j-dis", { IsDisabled: true }), user("j-keep")]);
    throw new Error(`unexpected fetch ${url}`);
  };

  reconcileThrows = 1;
  const first = await syncDownloadPolicies();
  assert.equal(msuStore.get("row-dis")!.active, false, "precondition: the disabled write committed before the throw");
  assert.ok(first.some((r) => r.errors > 0), "the failed run is reported");

  const second = await syncDownloadPolicies();
  assert.ok(second.every((r) => r.errors === 0), JSON.stringify(second));
  assert.equal(sessionsOf("u-dis"), 0, "the disabled member is signed out despite the failed run");
  await flush();
  assert.equal(offboardAudits().length, 1, "exactly once");
});

test("offboarding: an earlier server's departure survives a run that throws reading a LATER server's config", async () => {
  resetOffboarding();
  settings.set("jellyfinRemoteUrl", REMOTE_URL);
  settings.set("jellyfinRemoteApiKey", "key-remote");
  settings.set("jellyfinInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  seedRow("row-gone", "j-gone", { userId: "u-gone" });
  seedRow("row-keep", "j-keep");
  seedRow("row-remote", "j-other", { serverInstance: "remote" });
  seedUser({ id: "u-gone", jellyfinUserId: "j-gone" });
  respond = (url) => {
    if (url === `${DEFAULT_URL}/Users`) return okJson([user("j-keep")]);
    if (url === `${REMOTE_URL}/Users`) return okJson([user("j-other")]);
    throw new Error(`unexpected fetch ${url}`);
  };

  // getJellyfinConfig("remote") runs after the default server's prune committed.
  settingThrowKeys.add("jellyfinRemoteUrl");
  await assert.rejects(syncDownloadPolicies(), /setting read failed/);
  assert.equal(msuStore.get("row-gone")!.active, false, "precondition: the default server's prune committed");
  assert.equal(sessionsOf("u-gone"), 2, "no offboarding pass ran in the failed run");

  settingThrowKeys.clear();
  await syncDownloadPolicies();
  assert.equal(sessionsOf("u-gone"), 0, "the departure was kept and is decided on the next run");
  await flush();
  assert.equal(offboardAudits().length, 1);
});

// The pending set is a column, not process memory. A restart is modelled as what
// it leaves behind: the row already inactive and marked pending, with no
// active→inactive transition left for the sync to see.
test("offboarding: a departure still pending after a RESTART is signed out by the next run (no transition to observe)", async () => {
  resetOffboarding();
  seedRow("row-gone", "j-gone", { userId: "u-gone", active: false, offboardPending: true });
  seedRow("row-keep", "j-keep");
  seedUser({ id: "u-gone", jellyfinUserId: "j-gone" });
  respond = (url) => {
    if (url === `${DEFAULT_URL}/Users`) return okJson([user("j-keep")]);
    throw new Error(`unexpected fetch ${url}`);
  };

  const results = await syncDownloadPolicies();
  assert.ok(results.every((r) => r.errors === 0), JSON.stringify(results));
  assert.equal(sessionsOf("u-gone"), 0);
  assert.equal(msuStore.get("row-gone")!.offboardPending, false, "decided, so no longer pending");
  await flush();
  assert.equal(offboardAudits().length, 1);
});

test("offboarding: a row that was inactive before the pending column existed signs nobody out", async () => {
  resetOffboarding();
  seedRow("row-old", "j-old", { userId: "u-old", active: false });
  seedRow("row-keep", "j-keep");
  seedUser({ id: "u-old", jellyfinUserId: "j-old" });
  respond = (url) => {
    if (url === `${DEFAULT_URL}/Users`) return okJson([user("j-keep")]);
    throw new Error(`unexpected fetch ${url}`);
  };

  await syncDownloadPolicies();
  await flush();
  assert.equal(sessionsOf("u-old"), 2);
  assert.equal(offboardAudits().length, 0);
});

test("offboarding: the inactive write and the pending mark are ONE write, for a removed and for a disabled member", async () => {
  resetOffboarding();
  // A cold second server holds every decision back, so the marks stay visible.
  settings.set("jellyfinRemoteUrl", REMOTE_URL);
  settings.set("jellyfinRemoteApiKey", "key-remote");
  settings.set("jellyfinInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  seedRow("row-gone", "j-gone");
  seedRow("row-dis", "j-dis");
  seedRow("row-keep", "j-keep");
  respond = (url) => {
    if (url === `${DEFAULT_URL}/Users`) return okJson([user("j-dis", { IsDisabled: true }), user("j-keep")]);
    if (url === `${REMOTE_URL}/Users`) return new Response("down", { status: 500 });
    throw new Error(`unexpected fetch ${url}`);
  };

  await syncDownloadPolicies();
  assert.equal(msuStore.get("row-gone")!.active, false);
  assert.equal(msuStore.get("row-gone")!.offboardPending, true, "removed: pending rides the reconcile write");
  assert.equal(msuStore.get("row-dis")!.active, false);
  assert.equal(msuStore.get("row-dis")!.offboardPending, true, "disabled: pending rides the upsert");
  assert.ok(!msuStore.get("row-keep")!.offboardPending);
});

test("offboarding: a member first seen ALREADY disabled is signed out (the create carries the pending mark)", async () => {
  resetOffboarding();
  seedRow("row-keep", "j-keep");
  seedUser({ id: "u-new", jellyfinUserId: "j-new" });
  respond = (url) => {
    if (url === `${DEFAULT_URL}/Users`) return okJson([user("j-new", { IsDisabled: true }), user("j-keep")]);
    throw new Error(`unexpected fetch ${url}`);
  };

  await syncDownloadPolicies();
  await flush();
  assert.equal(sessionsOf("u-new"), 0);
  assert.equal(offboardAudits().length, 1);
});

test("offboarding: a member re-enabled while their departure was held back is no longer pending", async () => {
  resetOffboarding();
  seedRow("row-back", "j-back", { userId: "u-back", active: false, offboardPending: true });
  seedUser({ id: "u-back", jellyfinUserId: "j-back" });
  respond = (url) => {
    if (url === `${DEFAULT_URL}/Users`) return okJson([user("j-back")]);
    throw new Error(`unexpected fetch ${url}`);
  };

  await syncDownloadPolicies();
  await flush();
  assert.equal(msuStore.get("row-back")!.active, true);
  assert.equal(msuStore.get("row-back")!.offboardPending, false);
  assert.equal(sessionsOf("u-back"), 2);
  assert.equal(offboardAudits().length, 0);
});

test("offboarding: a failed pending clear is reported and the identity is decided again next run", async () => {
  resetOffboarding();
  seedRow("row-gone", "j-gone", { userId: "u-gone" });
  seedRow("row-keep", "j-keep");
  seedUser({ id: "u-gone", jellyfinUserId: "j-gone" });
  respond = (url) => {
    if (url === `${DEFAULT_URL}/Users`) return okJson([user("j-keep")]);
    throw new Error(`unexpected fetch ${url}`);
  };

  clearThrows = 1;
  const first = await syncDownloadPolicies();
  assert.equal(sessionsOf("u-gone"), 0, "the revoke itself committed");
  assert.ok(first.some((r) => r.source === "jellyfin-offboarding" && r.errors === 1));
  assert.equal(msuStore.get("row-gone")!.offboardPending, true);

  const second = await syncDownloadPolicies();
  assert.ok(second.every((r) => r.errors === 0), JSON.stringify(second));
  assert.equal(msuStore.get("row-gone")!.offboardPending, false);
});

test("an unchanged server user is not re-written; a changed one is", async () => {
  settings.clear();
  msuStore.clear();
  settings.set("jellyfinUrl", DEFAULT_URL);
  settings.set("jellyfinApiKey", "key-default");
  seedMsu({ id: "row-same", source: "jellyfin", serverInstance: "", sourceUserId: "s1", username: "sam", email: null, isServerAdmin: false, downloadsEnabled: true, active: true, manualUserLink: false });
  seedMsu({ id: "row-renamed", source: "jellyfin", serverInstance: "", sourceUserId: "s2", username: "old-name", email: null, isServerAdmin: false, downloadsEnabled: true, active: true, manualUserLink: false });
  respond = (url) => {
    if (url === `${DEFAULT_URL}/Users`) {
      return okJson([
        { Id: "s1", Name: "sam", Policy: { IsAdministrator: false, EnableContentDownloading: true } },
        { Id: "s2", Name: "new-name", Policy: { IsAdministrator: false, EnableContentDownloading: true } },
      ]);
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const delegate = (prisma as unknown as { mediaServerUser: { upsert: (args: { where: { source_serverInstance_sourceUserId: { sourceUserId: string } } }) => Promise<unknown> } }).mediaServerUser;
  const original = delegate.upsert;
  const written: string[] = [];
  delegate.upsert = async (args) => {
    written.push(args.where.source_serverInstance_sourceUserId.sourceUserId);
    return original(args);
  };
  try {
    const results = await syncDownloadPolicies();
    assert.equal(results[0].upserted, 2, "both are still counted as synced");
  } finally {
    delegate.upsert = original;
  }
  assert.deepEqual(written, ["s2"]);
  assert.equal(msuStore.get("row-renamed")!.username, "new-name");
});

// The hourly sync's email match follows the poller's rule (emailLinkAllowed,
// guardrail 34d): an account a MANAGE_USERS delegate created is never bound to
// an identity by email, because the delegate chose that email and its password.
test("the Jellyfin user sync never links a delegate-created account by email; an ordinary account still links, and a subject match is unaffected", async () => {
  settings.clear();
  msuStore.clear();
  settings.set("jellyfinUrl", DEFAULT_URL);
  settings.set("jellyfinApiKey", "key-default");
  respond = (url) => {
    if (url === `${DEFAULT_URL}/Users`) {
      return okJson([
        { Id: "e1", Name: "puppet-target", Email: "Future-Friend@Example.com", Policy: { IsAdministrator: false, EnableContentDownloading: true } },
        { Id: "e2", Name: "ordinary", Email: "ordinary@example.com", Policy: { IsAdministrator: false, EnableContentDownloading: true } },
        { Id: "e3", Name: "by-subject", Policy: { IsAdministrator: false, EnableContentDownloading: true } },
      ]);
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const delegate = (prisma as unknown as { user: { findMany: (args: { select?: Record<string, boolean> }) => Promise<unknown[]> } }).user;
  const original = delegate.findMany;
  let selected: Record<string, boolean> | undefined;
  delegate.findMany = async (args) => {
    selected = args.select;
    return [
      { id: "u-puppet", email: "future-friend@example.com", mediaServer: null, jellyfinUserId: null, createdByDelegate: true },
      { id: "u-ordinary", email: "ordinary@example.com", mediaServer: null, jellyfinUserId: null, createdByDelegate: false },
      { id: "u-subject", email: "delegate-made@example.com", mediaServer: null, jellyfinUserId: "e3", createdByDelegate: true },
    ];
  };
  try {
    await syncDownloadPolicies();
  } finally {
    delegate.findMany = original;
  }
  assert.equal(selected?.createdByDelegate, true, "the link candidates are read with the marker");
  const bySource = (id: string) => [...msuStore.values()].find((r) => r.sourceUserId === id)!;
  assert.equal(bySource("e1").userId ?? null, null, "delegate-created account: no email link");
  assert.equal(bySource("e2").userId, "u-ordinary");
  assert.equal(bySource("e3").userId, "u-subject", "the provider subject still links");
});

// An admin's manual link (guardrail 34) can commit while the hourly run is
// going: the run read `manualUserLink` at its start, so the binding must be
// written by a statement that re-checks the pin at write time.
test("an admin's pin landing mid-run is kept: the hourly sync never overwrites it with the automatic binding", async () => {
  settings.clear();
  msuStore.clear();
  settings.set("jellyfinUrl", DEFAULT_URL);
  settings.set("jellyfinApiKey", "key-default");
  seedMsu({ id: "row-p1", source: "jellyfin", serverInstance: "", sourceUserId: "p1", username: "old-name", email: null, isServerAdmin: false, downloadsEnabled: true, active: true, manualUserLink: false, userId: null });
  seedMsu({ id: "row-p2", source: "jellyfin", serverInstance: "", sourceUserId: "p2", username: "old-name", email: null, isServerAdmin: false, downloadsEnabled: true, active: true, manualUserLink: false, userId: null });
  respond = (url) => {
    if (url === `${DEFAULT_URL}/Users`) {
      return okJson([
        { Id: "p1", Name: "pinned", Policy: { IsAdministrator: false, EnableContentDownloading: true } },
        { Id: "p2", Name: "unpinned", Policy: { IsAdministrator: false, EnableContentDownloading: true } },
      ]);
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const delegate = (prisma as unknown as { user: { findMany: () => Promise<unknown[]> } }).user;
  const original = delegate.findMany;
  delegate.findMany = async () => [
    { id: "u-auto-1", email: "a1@example.com", mediaServer: null, jellyfinUserId: "p1", createdByDelegate: false },
    { id: "u-auto-2", email: "a2@example.com", mediaServer: null, jellyfinUserId: "p2", createdByDelegate: false },
  ];
  beforeUpsert = (id) => {
    if (id !== "p1") return;
    const row = msuStore.get("row-p1")!;
    row.manualUserLink = true;
    row.userId = "u-admin-choice";
  };
  try {
    await syncDownloadPolicies();
  } finally {
    delegate.findMany = original;
    beforeUpsert = null;
  }
  assert.equal(msuStore.get("row-p1")!.userId, "u-admin-choice", "the admin's pin was overwritten");
  assert.equal(msuStore.get("row-p1")!.username, "pinned", "the rest of the row is still synced");
  assert.equal(msuStore.get("row-p2")!.userId, "u-auto-2", "an unpinned row is still bound");
});

// guardrail 41: the cron route hands the lock's signal in; a lost lock stops
// the pass between users, and nothing that needs the lock (the reconcile, the
// offboarding pass) runs after it.
test("a lost lock stops the pass between users: no further writes, no reconcile, no offboarding", async () => {
  settings.clear();
  msuStore.clear();
  settings.set("jellyfinUrl", DEFAULT_URL);
  settings.set("jellyfinApiKey", "key-default");
  seedMsu({ id: "row-gone", source: "jellyfin", serverInstance: "", sourceUserId: "gone", username: "gone", email: null, isServerAdmin: false, downloadsEnabled: true, active: true, manualUserLink: false });
  respond = (url) => {
    if (url === `${DEFAULT_URL}/Users`) {
      return okJson([
        { Id: "s1", Name: "one", Policy: { IsAdministrator: false, EnableContentDownloading: true } },
        { Id: "s2", Name: "two", Policy: { IsAdministrator: false, EnableContentDownloading: true } },
        { Id: "s3", Name: "three", Policy: { IsAdministrator: false, EnableContentDownloading: true } },
      ]);
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const lock = new AbortController();
  upsertCount = 0;
  beforeUpsert = () => lock.abort(); // the lock is lost during the first user's write
  try {
    const results = await syncDownloadPolicies(lock.signal);
    assert.ok(Array.isArray(results), "the pass returns, never throws");
  } finally {
    beforeUpsert = null;
  }
  assert.equal(upsertCount, 1, "no user after the abort is written");
  assert.equal(msuStore.get("row-gone")!.active, true, "the reconcile never ran without the lock");
});

test("the download-policies cron route passes the lock's signal to the sync", async () => {
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("../src/app/api/cron/sync-download-policies/route.ts", import.meta.url), "utf8");
  assert.match(src, /async run\(\{[^}]*\bsignal\b[^}]*\}\)/);
  assert.match(src, /syncDownloadPolicies\(signal\)/);
});
