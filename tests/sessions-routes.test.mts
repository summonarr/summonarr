// Route-level unit tests for the device/session-management API:
//   GET    /api/sessions             — list the caller's own AuthSession devices
//   DELETE /api/sessions             — revoke ONE session (with step-up auth)
//   POST   /api/sessions/revoke-all  — "sign out everywhere" (two modes)
//
// What THIS file pins (route wiring; the primitives live elsewhere):
//   - guardrail 6a: both routes are withAuth — a missing/garbage session is 401
//     before the handler body. (Wrapper mechanics are owned by tests/
//     api-auth.test.mts.)
//   - GET is scoped to the CALLER: the where filter is the current user's id, the
//     select is the fixed non-secret device field set (AuthSession stores no JWT/
//     token column, so nothing sensitive can leak), and the caller's own row is
//     flagged isCurrent.
//   - DELETE ownership: a session that belongs to a DIFFERENT user is 404 — a
//     user can never revoke another user's device. Self-revoke skips step-up;
//     a non-self revoke requires step-up (credential users re-enter the password,
//     SSO users must hold a session younger than 5 minutes).
//   - revoke-all modes: includeCurrent=false deletes every OTHER row and bumps
//     sessionsRevokedAt to a cutoff just before the caller's session; true bumps
//     it to now and deletes ALL rows. The response is { ok, count, includeCurrent }.
//   - GUARDRAIL 27: the in-memory revocation ledger is marked AFTER the DB write,
//     never before. Pinned by probing shouldForceDbCheck INSIDE the transaction's
//     delete (still false there) vs. after the route returns (true) — and, on a
//     failed DB write, the mark is never reached (the route 500s and the ledger
//     stays clean). The ledger's OWN semantics (FIFO bound, namespaces) are owned
//     by tests/session-revocation.test.mts; revokeSessionById/revokeAllUserSessions
//     internals (the sessionsRevokedAt cutoff math) live in src/lib/auth.ts.
//
// No DB or network: the AuthSession/User delegates and $transaction are shadowed
// in-memory, and the session JWTs are REAL jose tokens. The step-up password is a
// REAL scrypt hash (verifyPassword runs for real). These routes read the session
// from req.headers (bearer/cookie) — NOT next/headers cookies() — and use no
// after()/maintenanceGuard, so no async-storage scope is needed.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32); // prisma.ts pulls in token-crypto
process.env.NEXTAUTH_SECRET = "sessions-routes-test-secret-0123456789abcdef"; // session JWT HMAC
process.env.AUTH_URL = "http://localhost:3000"; // insecure context → unprefixed cookie name
process.env.TRUST_PROXY = "true"; // silence rate-limit's module-load warning; trust XFF
(process.env as Record<string, string | undefined>).NODE_ENV = "test";

// No network, ever.
globalThis.fetch = (() => {
  throw new Error("unexpected network call from sessions-routes tests");
}) as unknown as typeof fetch;

const warns: string[] = [];
const errors: string[] = [];
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

// Dynamic imports so the env/global stubs above precede the module-graph load.
const { NextRequest } = await import("next/server");
const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel, shadowPrismaClientMethod } = await import("./_helpers.mts");
const { signSessionJwt } = await import("../src/lib/session-jwt.ts");
const { getSessionCookieName } = await import("../src/lib/session-cookie.ts");
const { hashPassword } = await import("../src/lib/password-hash.ts");
const { shouldForceDbCheck } = await import("../src/lib/session-revocation.ts");
const { NEVER_EXPIRES_AT_SEC } = await import("../src/lib/session-lifetime.ts");

// ── recording op log ─────────────────────────────────────────────────────────
type Op = { op: string; args?: unknown };
const ops: Op[] = [];
const rec = (op: string, args?: unknown) => { ops.push({ op, args }); };
function opsOf(name: string): Op[] {
  return ops.filter((o) => o.op === name);
}

// ── in-memory DB state ────────────────────────────────────────────────────────
type DbUser = {
  role: string;
  permissions: bigint;
  mediaServer: string | null;
  sessionsRevokedAt: Date | null;
  passwordChangedAt: Date | null;
  deactivatedAt: Date | null;
  email: string | null;
  notificationEmail: string | null;
  passwordHash: string | null;
};
type SessionRow = {
  id: string; // the row's stable primary key — a privilege rotation renames sessionId, never id
  sessionId: string;
  userId: string;
  deviceType: string;
  deviceLabel: string | null;
  ipAddress: string | null;
  createdAt: Date;
  lastSeenAt: Date;
  expiresAt: Date;
};
const usersById = new Map<string, DbUser>();
const authSessionRows = new Map<string, SessionRow>();

// Guardrail-27 probes: the ledger state captured INSIDE the tx delete (must be
// false — the mark hasn't happened yet). undefined = the delete never ran.
let singleRevokeLedgerAtDelete: boolean | undefined;
let revokeAllLedgerAtDelete: boolean | undefined;
let deleteThrows = false; // flip tx.authSession.delete to reject (revoke-failure path)
// Runs inside the tx just before a delete: a privilege rotation landing between
// the route's read and the revoke's delete.
let beforeTxDelete: (() => void) | null = null;
// Runs inside the tx just before the revoke-others read: a rotation of the
// caller's own row landing after the kept row was resolved.
let beforeTxFindMany: (() => void) | null = null;

type IdFilter = string | { not?: string; in?: string[] };
type SessionWhere = { id?: IdFilter; sessionId?: IdFilter; userId?: string; expiresAt?: { gt?: Date } };
function idMatches(value: string, f: IdFilter | undefined): boolean {
  if (f === undefined) return true;
  if (typeof f === "string") return value === f;
  if (f.not !== undefined && value === f.not) return false;
  if (f.in !== undefined && !f.in.includes(value)) return false;
  return true;
}
function rowMatches(r: SessionRow, w: SessionWhere): boolean {
  return idMatches(r.id, w.id) && idMatches(r.sessionId, w.sessionId)
    && (w.userId === undefined || r.userId === w.userId)
    && (w.expiresAt?.gt === undefined || r.expiresAt.getTime() > w.expiresAt.gt.getTime());
}
function findRow(w: SessionWhere): SessionRow | null {
  return [...authSessionRows.values()].find((r) => rowMatches(r, w)) ?? null;
}
// A rotation: the row keeps its id and is re-keyed under a new sessionId.
function renameSession(oldSid: string, newSid: string): void {
  const row = authSessionRows.get(oldSid);
  if (!row) throw new Error(`no row ${oldSid}`);
  authSessionRows.delete(oldSid);
  authSessionRows.set(newSid, { ...row, sessionId: newSid });
}

shadowPrismaModel(prisma, "authSession", {
  findUnique: async (args: { where: SessionWhere }) => findRow(args.where),
  findMany: async (args: { where: SessionWhere }) => {
    rec("authSession.findMany", args);
    return [...authSessionRows.values()]
      .filter((r) => rowMatches(r, args.where))
      .sort((a, b) => b.lastSeenAt.getTime() - a.lastSeenAt.getTime());
  },
  // lastSeenAt fire-and-forget touch on the auth path — no-op.
  update: async () => ({}),
});

shadowPrismaModel(prisma, "user", {
  findUnique: async (args: { where: { id: string } }) => {
    const u = usersById.get(args.where.id);
    return u ? { ...u } : null;
  },
  update: async () => ({}),
});

// logAudit (swallowing) writes here — a no-op success keeps the happy path clean.
shadowPrismaModel(prisma, "auditLog", {
  create: async (args: unknown) => { rec("auditLog.create", args); return {}; },
});

// The interactive $transaction used by revokeSessionById (single) and the
// revoke-all route. The tx object mutates the same maps and captures the ledger
// state at delete-time so guardrail 27 (mark-after-write) is observable.
const txObj = {
  authSession: {
    findUnique: async (args: { where: SessionWhere }) => findRow(args.where),
    delete: async (args: { where: SessionWhere }) => {
      if (beforeTxDelete) { beforeTxDelete(); beforeTxDelete = null; }
      const row = findRow(args.where);
      if (row) singleRevokeLedgerAtDelete = shouldForceDbCheck(row.userId, row.sessionId);
      if (deleteThrows) throw new Error("stubbed authSession.delete failure");
      if (row) authSessionRows.delete(row.sessionId);
      rec("tx.authSession.delete", args);
      return row ? { id: row.id, userId: row.userId, sessionId: row.sessionId } : {};
    },
    // revokeOtherUserSessionsInTx's shape: the kept row resolved by sessionId,
    // the rows read by id, then deleted by those ids.
    findMany: async (args: { where: SessionWhere }) => {
      rec("tx.authSession.findMany", args);
      if (beforeTxFindMany) { beforeTxFindMany(); beforeTxFindMany = null; }
      return [...authSessionRows.values()]
        .filter((r) => rowMatches(r, args.where))
        .map((r) => ({ id: r.id, sessionId: r.sessionId }));
    },
    deleteMany: async (args: { where: SessionWhere }) => {
      rec("tx.authSession.deleteMany", args);
      revokeAllLedgerAtDelete = shouldForceDbCheck(args.where.userId ?? "", "probe-session");
      let count = 0;
      for (const row of [...authSessionRows.values()]) {
        if (!rowMatches(row, args.where)) continue;
        authSessionRows.delete(row.sessionId);
        count++;
      }
      return { count };
    },
  },
  user: {
    findUnique: async (args: { where: { id: string } }) => {
      const u = usersById.get(args.where.id);
      return u ? { ...u } : null;
    },
    update: async (args: { where: { id: string }; data: { sessionsRevokedAt?: Date } }) => {
      rec("tx.user.update", args);
      const u = usersById.get(args.where.id);
      if (u && args.data.sessionsRevokedAt) u.sessionsRevokedAt = args.data.sessionsRevokedAt;
      return {};
    },
  },
  // The foothold wipe's per-user push-registration lock (4620), taken before
  // its push delete.
  $executeRaw: async () => { rec("tx.pushRegistrationLock", null); return 0; },
  // What a signed-out device could have planted (guardrail 6g) goes in the same tx.
  pushSubscription: { deleteMany: async (args: unknown) => { rec("tx.pushSubscription.deleteMany", args); return { count: 0 }; } },
  discordLinkToken: { deleteMany: async (args: unknown) => { rec("tx.discordLinkToken.deleteMany", args); return { count: 0 }; } },
  discordMergeCode: { deleteMany: async (args: unknown) => { rec("tx.discordMergeCode.deleteMany", args); return { count: 0 }; } },
  verificationToken: { deleteMany: async (args: unknown) => { rec("tx.verificationToken.deleteMany", args); return { count: 0 }; } },
};

// Notification email is off (no settings) — the security notice is a silent no-op.
shadowPrismaModel(prisma, "setting", { findUnique: async () => null, findMany: async () => [] });
shadowPrismaClientMethod(prisma, "$transaction", async (fn: unknown) => {
  if (Array.isArray(fn)) return Promise.all(fn);
  return (fn as (tx: typeof txObj) => Promise<unknown>)(txObj);
});

// ── fixtures ──────────────────────────────────────────────────────────────────
let seq = 0;
const CORRECT_PASSWORD = "correct-horse-battery-staple";
const PASSWORD_HASH = await hashPassword(CORRECT_PASSWORD); // one real scrypt at load

async function mintSession(opts: {
  passwordHash?: string | null;
  createdAt?: Date;
  deviceLabel?: string;
} = {}): Promise<{ userId: string; sessionId: string; token: string }> {
  seq++;
  const userId = `user-${seq}`;
  const sessionId = `sess-${seq}`;
  usersById.set(userId, {
    role: "USER",
    permissions: 0n,
    mediaServer: null,
    sessionsRevokedAt: null,
    passwordChangedAt: null,
    deactivatedAt: null,
    email: `user-${seq}@example.com`,
    notificationEmail: null,
    passwordHash: opts.passwordHash ?? null,
  });
  authSessionRows.set(sessionId, {
    id: `row-${sessionId}`,
    sessionId,
    userId,
    deviceType: "desktop",
    deviceLabel: opts.deviceLabel ?? "Chrome on macOS",
    ipAddress: "203.0.113.10",
    createdAt: opts.createdAt ?? new Date(),
    lastSeenAt: new Date(),
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  const iat = Math.floor(Date.now() / 1000);
  const token = await signSessionJwt(
    { id: userId, role: "USER", permissions: "0", provider: "credentials", sessionId, expiresAt: iat + 86_400 },
    { expiresInSeconds: 7_200, iat },
  );
  return { userId, sessionId, token };
}

// A second (non-caller) device for a user — no JWT, just an AuthSession row.
function addDevice(userId: string, sessionId: string, over: Partial<SessionRow> = {}): void {
  authSessionRows.set(sessionId, {
    id: `row-${sessionId}`,
    sessionId,
    userId,
    deviceType: "mobile",
    deviceLabel: "iPhone",
    ipAddress: "203.0.113.20",
    createdAt: new Date(Date.now() - 60_000),
    lastSeenAt: new Date(Date.now() - 30_000),
    expiresAt: new Date(Date.now() + 86_400_000),
    ...over,
  });
}

const COOKIE = getSessionCookieName();
type Req = InstanceType<typeof NextRequest>;

function sessionsReq(path: string, token: string | null, init: { method: string; body?: string } = { method: "GET" }): Req {
  return new NextRequest(`http://localhost:3000/api/sessions${path}`, {
    method: init.method,
    headers: {
      ...(token ? { cookie: `${COOKIE}=${token}` } : {}),
      "content-type": "application/json",
      "x-forwarded-for": "203.0.113.99",
    },
    ...(init.body !== undefined ? { body: init.body } : {}),
  });
}

// Route handlers (imported AFTER every stub is in place).
const { GET: listSessions, DELETE: deleteSession } = await import("../src/app/api/sessions/route.ts");
const { POST: revokeAll } = await import("../src/app/api/sessions/revoke-all/route.ts");

async function getSessions(token: string | null): Promise<Response> {
  return listSessions(sessionsReq("", token), undefined);
}
async function del(token: string | null, body: unknown): Promise<Response> {
  return deleteSession(sessionsReq("", token, { method: "DELETE", body: JSON.stringify(body) }), undefined);
}
async function postRevokeAll(token: string | null, body?: unknown): Promise<Response> {
  return revokeAll(
    sessionsReq("/revoke-all", token, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) }),
    undefined,
  );
}

beforeEach(() => {
  ops.length = 0;
  warns.length = 0;
  errors.length = 0;
  singleRevokeLedgerAtDelete = undefined;
  revokeAllLedgerAtDelete = undefined;
  deleteThrows = false;
  beforeTxDelete = null;
  beforeTxFindMany = null;
  // Fresh user/session ids per test (seq keeps climbing), so no cross-test ledger
  // bleed — a userId marked in an earlier test is never reused here.
});

// ═══════════════════════════ GET /api/sessions ═══════════════════════════════

test("GET without a session → 401 Unauthorized", async () => {
  const res = await getSessions(null);
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: "Unauthorized" });
  assert.equal(opsOf("authSession.findMany").length, 0);
});

test("GET lists ONLY the caller's devices, with a non-secret select and the caller's row flagged isCurrent", async () => {
  const caller = await mintSession({ deviceLabel: "Chrome on macOS" });
  addDevice(caller.userId, "sess-other-device", { deviceLabel: "iPad", lastSeenAt: new Date(Date.now() - 120_000) });
  // A completely different user's device that must NOT appear.
  addDevice("intruder", "sess-intruder");

  const res = await getSessions(caller.token);
  assert.equal(res.status, 200);
  const rows = (await res.json()) as Array<{ sessionId: string; isCurrent: boolean }>;

  // Scope: exactly the caller's two devices, none of the intruder's.
  const args = opsOf("authSession.findMany")[0].args as { where: { userId: string }; select: Record<string, boolean> };
  assert.equal(args.where.userId, caller.userId, "the list is scoped to the current user");
  assert.deepEqual(
    args.select,
    { id: true, sessionId: true, deviceType: true, deviceLabel: true, ipAddress: true, createdAt: true, lastSeenAt: true, expiresAt: true },
    "the select is the fixed non-secret device field set",
  );
  assert.equal("token" in args.select, false, "no token/JWT material is ever selected");

  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.sessionId !== "sess-intruder"), "another user's session must never be listed");
  const current = rows.find((r) => r.sessionId === caller.sessionId);
  const other = rows.find((r) => r.sessionId === "sess-other-device");
  assert.equal(current?.isCurrent, true, "the caller's own session is flagged current");
  assert.equal(other?.isCurrent, false, "a sibling device is not current");
});

test("GET leaves out a row past its deadline (dead until the purge sweeps it) and keeps a never-expiring native session", async () => {
  const caller = await mintSession();
  addDevice(caller.userId, "sess-expired", { expiresAt: new Date(Date.now() - 60_000) });
  addDevice(caller.userId, "sess-native", { expiresAt: new Date(NEVER_EXPIRES_AT_SEC * 1000) });

  const res = await getSessions(caller.token);
  assert.equal(res.status, 200);
  const rows = (await res.json()) as Array<{ sessionId: string; indefinite: boolean }>;
  const ids = rows.map((r) => r.sessionId).sort();
  assert.deepEqual(ids, [caller.sessionId, "sess-native"].sort(), "the expired row is not listed as a live device");
  assert.equal(rows.find((r) => r.sessionId === "sess-native")?.indefinite, true);
  assert.ok(authSessionRows.has("sess-expired"), "the read deletes nothing (only the purge sweep may — guardrail 6c)");
});

// ═══════════════════════ DELETE /api/sessions (single) ═══════════════════════

test("DELETE without a session → 401; a missing sessionId → 400", async () => {
  const unauth = await del(null, { sessionId: "whatever" });
  assert.equal(unauth.status, 401);

  const caller = await mintSession();
  const noId = await del(caller.token, {});
  assert.equal(noId.status, 400);
  assert.deepEqual(await noId.json(), { error: "sessionId required" });
});

test("DELETE another user's session → 404 (a user can never revoke a device they don't own)", async () => {
  const caller = await mintSession();
  addDevice("victim", "sess-victim"); // belongs to someone else

  const res = await del(caller.token, { sessionId: "sess-victim" });
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: "Not found" });
  assert.equal(opsOf("tx.authSession.delete").length, 0, "no revoke for a non-owned session");
  assert.ok(authSessionRows.has("sess-victim"), "the victim's session is untouched");
});

test("DELETE of the caller's OWN session skips step-up, revokes via the tx, and marks the ledger AFTER the delete (guardrail 27)", async () => {
  const caller = await mintSession();
  assert.equal(shouldForceDbCheck(caller.userId, caller.sessionId), false, "unmarked before the revoke");

  const res = await del(caller.token, { sessionId: caller.sessionId });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });

  assert.equal(opsOf("tx.authSession.delete").length, 1, "the session row is deleted in the tx");
  assert.equal(authSessionRows.has(caller.sessionId), false);
  // Guardrail 27: the in-memory mark must not exist at delete-time, only after.
  assert.equal(singleRevokeLedgerAtDelete, false, "the ledger is NOT marked before the DB write commits");
  assert.equal(shouldForceDbCheck(caller.userId, caller.sessionId), true, "the session is force-revoked after the write");
  assert.equal(opsOf("auditLog.create").length, 1, "a successful revoke is audited");
});

test("DELETE non-self by a credential user requires the password: missing → 401 password-required, wrong → 401 invalid-password, correct → 200", async () => {
  const caller = await mintSession({ passwordHash: PASSWORD_HASH });
  addDevice(caller.userId, "sess-laptop");

  const noPw = await del(caller.token, { sessionId: "sess-laptop" });
  assert.equal(noPw.status, 401);
  assert.deepEqual(await noPw.json(), { error: "password-required", message: "Confirm your password to revoke this device." });
  assert.ok(authSessionRows.has("sess-laptop"), "no revoke without the step-up password");

  const wrongPw = await del(caller.token, { sessionId: "sess-laptop", confirmPassword: "not-it" });
  assert.equal(wrongPw.status, 401);
  assert.deepEqual(await wrongPw.json(), { error: "invalid-password", message: "Invalid password" });
  assert.ok(authSessionRows.has("sess-laptop"));

  const ok = await del(caller.token, { sessionId: "sess-laptop", confirmPassword: CORRECT_PASSWORD });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true });
  assert.equal(authSessionRows.has("sess-laptop"), false, "the correct password lets the revoke through");
});

test("DELETE non-self by an SSO user (no password) turns on session recency: a recent caller session → 200, an old one → 401 session-too-old", async () => {
  const recent = await mintSession({ passwordHash: null, createdAt: new Date() });
  addDevice(recent.userId, "sess-sso-a");
  const okRes = await del(recent.token, { sessionId: "sess-sso-a" });
  assert.equal(okRes.status, 200, "a full IdP sign-in within 5 minutes authorizes the revoke");
  assert.equal(authSessionRows.has("sess-sso-a"), false);

  const stale = await mintSession({ passwordHash: null, createdAt: new Date(Date.now() - 10 * 60_000) });
  addDevice(stale.userId, "sess-sso-b");
  const oldRes = await del(stale.token, { sessionId: "sess-sso-b" });
  assert.equal(oldRes.status, 401);
  assert.deepEqual(await oldRes.json(), { error: "session-too-old", message: "Recent sign-in required to revoke other devices." });
  assert.ok(authSessionRows.has("sess-sso-b"), "a stale SSO session cannot revoke other devices");
});

test("DELETE racing a privilege rotation still revokes the device: the row is deleted by its primary key and its NEW sessionId is force-revoked", async () => {
  const caller = await mintSession();
  // The rotation renames the row's sessionId after the route looked it up and
  // before the revoke's delete runs. A delete keyed on the old sessionId would
  // match nothing and report success while the device stays signed in.
  beforeTxDelete = () => renameSession(caller.sessionId, "sess-rotated-self");

  const res = await del(caller.token, { sessionId: caller.sessionId });
  assert.equal(res.status, 200);
  assert.equal(authSessionRows.has("sess-rotated-self"), false, "the renamed row is gone");
  assert.equal(shouldForceDbCheck("someone-else", "sess-rotated-self"), true, "the id the device now carries is force-revoked");
});

test("DELETE one session also deletes the push rows registered under THAT session only, after the row and under the registration lock", async () => {
  const caller = await mintSession();
  const rowId = authSessionRows.get(caller.sessionId)!.id;
  assert.equal((await del(caller.token, { sessionId: caller.sessionId })).status, 200);
  assert.deepEqual(opsOf("tx.pushSubscription.deleteMany").map((o) => o.args), [
    { where: { userId: caller.userId, sessionRowId: { in: [rowId] } } },
  ]);
  const order = ops.map((o) => o.op).filter((op) => op.startsWith("tx."));
  assert.deepEqual(order.slice(-4), ["tx.pushRegistrationLock", "tx.authSession.delete", "tx.pushRegistrationLock", "tx.pushSubscription.deleteMany"],
    "the User row lock, the session, lock 4620, the push rows");
});

test("DELETE surfaces a revoke DB failure as 500 and NEVER marks the ledger (guardrail 27: no phantom mark on a failed write)", async () => {
  const caller = await mintSession();
  deleteThrows = true; // the tx delete inside revokeSessionById rejects

  const res = await del(caller.token, { sessionId: caller.sessionId });
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: "Failed to revoke session" });
  assert.equal(shouldForceDbCheck(caller.userId, caller.sessionId), false, "a failed write leaves the ledger clean");
  assert.equal(opsOf("auditLog.create").length, 0, "no audit row for a revoke that never committed");
  assert.ok(errors.some((e) => e.includes("[sessions] revoke failed")));
});

test("DELETE is per-user rate-limited (10/min): the 11th attempt → 429 before the body is read", async () => {
  const caller = await mintSession();
  for (let i = 0; i < 10; i++) {
    const r = await del(caller.token, { sessionId: "ghost" }); // 404s, but consumes the bucket
    assert.equal(r.status, 404, `call ${i} should reach the ownership check`);
  }
  const limited = await del(caller.token, { sessionId: "ghost" });
  assert.equal(limited.status, 429);
  assert.deepEqual(await limited.json(), { error: "rate_limit", message: "Too many revoke attempts. Try again in a minute." });
});

// ═══════════════════ POST /api/sessions/revoke-all ═══════════════════════════

test("revoke-all without a session → 401", async () => {
  const res = await postRevokeAll(null, { confirmPassword: "x" });
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: "Unauthorized" });
});

test("revoke-all by a credential user demands the password: missing → 401, wrong → 401", async () => {
  const caller = await mintSession({ passwordHash: PASSWORD_HASH });
  const noPw = await postRevokeAll(caller.token, {});
  assert.equal(noPw.status, 401);
  assert.deepEqual(await noPw.json(), { error: "password-required", message: "Confirm your password to sign out other devices." });

  const wrongPw = await postRevokeAll(caller.token, { confirmPassword: "nope" });
  assert.equal(wrongPw.status, 401);
  assert.deepEqual(await wrongPw.json(), { error: "invalid-password", message: "Invalid password" });
  assert.equal(opsOf("tx.authSession.deleteMany").length, 0, "no deletion until step-up passes");
});

test("revoke-all (includeCurrent=false) deletes every OTHER device, keeps the caller, and marks the user ledger AFTER the delete (guardrail 27)", async () => {
  const caller = await mintSession({ passwordHash: PASSWORD_HASH });
  addDevice(caller.userId, "sess-phone");
  addDevice(caller.userId, "sess-tv");
  assert.equal(shouldForceDbCheck(caller.userId, "anything"), false, "unmarked before revoke-all");

  const res = await postRevokeAll(caller.token, { confirmPassword: CORRECT_PASSWORD });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, count: 2, includeCurrent: false });

  // The two sibling devices are gone; the caller's own session survives.
  assert.equal(authSessionRows.has("sess-phone"), false);
  assert.equal(authSessionRows.has("sess-tv"), false);
  assert.ok(authSessionRows.has(caller.sessionId), "the caller stays signed in when includeCurrent=false");
  // The deleteMany names the rows read, by primary key — never the caller's.
  const dm = opsOf("tx.authSession.deleteMany")[0].args as { where: { userId: string; id: { in: string[] } } };
  assert.deepEqual([...dm.where.id.in].sort(), ["row-sess-phone", "row-sess-tv"]);
  // Each revoked session is force-revoked by id too, so a cached check of it
  // can't ride the fast path on this replica.
  assert.equal(shouldForceDbCheck("someone-else", "sess-phone"), true, "a revoked session id is marked");
  assert.equal(shouldForceDbCheck("someone-else", caller.sessionId), false, "the kept session is not");
  // Guardrail 27: user ledger mark comes after the delete.
  assert.equal(revokeAllLedgerAtDelete, false, "the user is NOT force-revalidated before the DB delete");
  assert.equal(shouldForceDbCheck(caller.userId, "anything"), true, "the user is force-revalidated after the delete");
  // One sessionsRevokedAt write happened (its exact value — just before the
  // caller's createdAt — is computed in src/lib/auth.ts and not checked here).
  const userWrites = opsOf("tx.user.update").map((o) => (o.args as { data: Record<string, unknown> }).data);
  assert.equal(userWrites.filter((d) => d.sessionsRevokedAt instanceof Date).length, 1, "the cross-replica cutoff is bumped");
  assertFootholdsCleared(caller.userId);
});

test("revoke-all (includeCurrent=false) keeps the caller's row by its primary key: a rotation renaming it mid-transaction does not sign the caller out", async () => {
  const caller = await mintSession({ passwordHash: PASSWORD_HASH });
  addDevice(caller.userId, "sess-other-r");
  beforeTxFindMany = () => renameSession(caller.sessionId, "sess-caller-rotated");

  const res = await postRevokeAll(caller.token, { confirmPassword: CORRECT_PASSWORD });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, count: 1, includeCurrent: false });
  assert.ok(authSessionRows.has("sess-caller-rotated"), "the caller's renamed row survives");
  assert.equal(authSessionRows.has("sess-other-r"), false, "the other device is signed out");
});

// Guardrail 6g: the compromise response takes what a signed-out device could
// have planted with it — push registrations, pending Discord link and merge
// codes, and the calendar feed URL — in the same transaction as the sign-out.
function assertFootholdsCleared(userId: string): void {
  for (const op of ["tx.pushSubscription.deleteMany", "tx.discordLinkToken.deleteMany", "tx.discordMergeCode.deleteMany"]) {
    // The revoke also deletes the push rows linked to the sessions it ends; this
    // is the user-wide wipe.
    const calls = opsOf(op).filter((o) => !("sessionRowId" in (o.args as { where: object }).where));
    assert.equal(calls.length, 1, `${op} runs once`);
    assert.deepEqual(calls[0].args, { where: { userId } }, `${op} is scoped to the caller`);
  }
  // A pending notification-email link: its confirm page is public, so it could
  // otherwise be confirmed after the sign-out.
  const pendingEmail = opsOf("tx.verificationToken.deleteMany");
  assert.equal(pendingEmail.length, 1, "tx.verificationToken.deleteMany runs once");
  assert.deepEqual(pendingEmail[0].args, { where: { identifier: { startsWith: `notif-email:${userId}:` } } });
  const userWrites = opsOf("tx.user.update").map((o) => (o.args as { data: Record<string, unknown> }).data);
  assert.ok(
    userWrites.some((d) => d.calendarTokenHash === null && d.calendarTokenCreatedAt === null),
    "the calendar feed URL is revoked too",
  );
}

test("revoke-all (includeCurrent=true) bumps sessionsRevokedAt to now and deletes ALL rows including the caller's", async () => {
  const caller = await mintSession({ passwordHash: PASSWORD_HASH });
  addDevice(caller.userId, "sess-phone2");

  const res = await postRevokeAll(caller.token, { confirmPassword: CORRECT_PASSWORD, includeCurrent: true });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, count: 2, includeCurrent: true });
  assert.equal(authSessionRows.has(caller.sessionId), false, "includeCurrent=true signs the caller out too");
  assert.equal(authSessionRows.has("sess-phone2"), false);
  // sessionsRevokedAt was bumped to a fresh 'now' (the compromise mode).
  const upd = opsOf("tx.user.update")[0].args as { data: { sessionsRevokedAt: Date } };
  assert.ok(Date.now() - upd.data.sessionsRevokedAt.getTime() < 5_000, "the full-revoke cutoff is ~now");
  assert.equal(shouldForceDbCheck(caller.userId, "anything"), true);
  assertFootholdsCleared(caller.userId);
});

test("revoke-all SSO path: a recent caller session with an empty body succeeds; an old one → 401 session-too-old", async () => {
  // Tolerant body (readJsonCappedOr): an SSO caller may send no body at all.
  const recent = await mintSession({ passwordHash: null, createdAt: new Date() });
  addDevice(recent.userId, "sess-sso-c");
  const okRes = await postRevokeAll(recent.token); // no body
  assert.equal(okRes.status, 200);
  assert.deepEqual(await okRes.json(), { ok: true, count: 1, includeCurrent: false });

  ops.length = 0; // isolate the stale call's op log from the successful one above
  const stale = await mintSession({ passwordHash: null, createdAt: new Date(Date.now() - 10 * 60_000) });
  const oldRes = await postRevokeAll(stale.token, {});
  assert.equal(oldRes.status, 401);
  assert.deepEqual(await oldRes.json(), { error: "session-too-old", message: "Recent sign-in required to sign out other devices." });
  assert.equal(opsOf("tx.authSession.deleteMany").length, 0, "a stale SSO session revokes nothing");
});

test("revoke-all is per-user rate-limited (5/hour): the 6th attempt → 429", async () => {
  const caller = await mintSession({ passwordHash: PASSWORD_HASH });
  for (let i = 0; i < 5; i++) {
    const r = await postRevokeAll(caller.token, {}); // 401 password-required, but consumes the bucket
    assert.equal(r.status, 401, `call ${i} should pass the rate gate`);
  }
  const limited = await postRevokeAll(caller.token, {});
  assert.equal(limited.status, 429);
  assert.deepEqual(await limited.json(), { error: "rate_limit", message: "Too many revoke-all attempts. Try again later." });
});

test("sign out other devices never LOWERS the cutoff: it stamps one second before the caller's session, only when that is later than the stored one", async () => {
  const { othersRevokedCutoff } = await import("../src/lib/sign-out-everywhere.ts");
  const created = new Date("2026-11-01T10:00:00Z");
  assert.deepEqual(othersRevokedCutoff(created, null), new Date("2026-11-01T09:59:59Z"));
  assert.deepEqual(othersRevokedCutoff(created, new Date("2026-10-01T00:00:00Z")), new Date("2026-11-01T09:59:59Z"));
  assert.equal(othersRevokedCutoff(created, new Date("2026-11-02T00:00:00Z")), null, "a later full-revoke cutoff stands");
  assert.equal(othersRevokedCutoff(null, null), null, "no caller row ⇒ no stamp");
});
