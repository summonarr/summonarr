// Route-level unit tests for three admin routes:
//   GET/POST   /api/admin/users            list + create a local-credentials user
//   GET/DELETE /api/admin/audit-log        the trail, and the manual PII scrub
//   GET        /api/admin/audit-log/export CSV/JSON export of the whole trail
//
// These are high-privilege surfaces, and each has its own sharp edge:
//
//   1. SELF-ESCALATION (users POST). Both verbs are gated on MANAGE_USERS rather
//      than withAdmin — deliberately, so the bit that gates the [id] PATCH/DELETE
//      also gates listing and creating, since a holder who could edit and delete
//      users it couldn't list would be incoherent. But MANAGE_USERS delegates
//      creation of NON-admin users only: without the extra check, a MANAGE_USERS
//      holder could mint a fresh ADMIN with a password they control and promote
//      themselves. That check is tested from both sides.
//   2. THE EXPORT IS ITSELF AN EXFIL VECTOR. It streams up to 100k rows of PII,
//      so the audit row is written BEFORE the stream opens and finalized in a
//      `finally`. Two failure modes are pinned: an invalid date must be rejected
//      UP FRONT (inside the stream's start() it would throw after headers were
//      sent, producing a half-written export AND skipping the audit row — an
//      exfil-evasion vector the in-code comment names), and an aborted stream
//      must still leave a row recording what happened.
//   3. CSV INJECTION. Exported cells beginning =, +, -, @, tab or CR are formula
//      triggers in Excel/Sheets; they must be prefixed. This is the one place
//      audit content authored by an attacker (a crafted username) reaches a
//      spreadsheet an operator opens.
//   4. THE SCRUB IS A REDACTION, NOT A DELETION. DELETE /audit-log updates rows
//      past a 90-day cutoff; it must never delete them, must stay cutoff-bounded,
//      and must clear `details` only on the auth events (a USER_DELETE record's
//      details are the deletion evidence and are deliberately preserved).
//   5. ILIKE wildcard stripping on both search boxes (Prisma `contains` emits an
//      ILIKE with no ESCAPE clause), and the action-beats-group filter precedence
//      shared by the list and the export.
//   6. The user list must not serialize passwordHash, which it selects only to
//      derive the local-vs-OAuth `source` label.
//
// Harness (same approach as tests/votes-route.test.mts): the real wrapped
// handlers, genuinely signed session JWTs, a fake Next request scope so
// cookies()/after() work, and in-memory prisma stubs. No DB, no network.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { AsyncLocalStorage } from "node:async_hooks";

(globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage = AsyncLocalStorage;

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
process.env.NEXTAUTH_SECRET = "admin-users-audit-secret-0123456789abcd";
process.env.AUTH_URL = "http://localhost:3000";
process.env.TRUST_PROXY = "true";
(process.env as Record<string, string | undefined>).NODE_ENV = "test";

globalThis.fetch = (() => { throw new Error("unexpected network call"); }) as unknown as typeof fetch;

const warns: string[] = [];
const errors: string[] = [];
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

const cjsRequire = createRequire(import.meta.url);
type RunStore = { run<T>(store: unknown, fn: () => T): T };
const { workAsyncStorage } = cjsRequire("next/dist/server/app-render/work-async-storage.external.js") as { workAsyncStorage: RunStore };
const { workUnitAsyncStorage } = cjsRequire("next/dist/server/app-render/work-unit-async-storage.external.js") as { workUnitAsyncStorage: RunStore };
const { RequestCookies } = cjsRequire("next/dist/server/web/spec-extension/cookies.js") as { RequestCookies: new (h: Headers) => unknown };
const { RequestCookiesAdapter } = cjsRequire("next/dist/server/web/spec-extension/adapters/request-cookies.js") as { RequestCookiesAdapter: { seal(c: unknown): unknown } };
const { HeadersAdapter } = cjsRequire("next/dist/server/web/spec-extension/adapters/headers.js") as { HeadersAdapter: { seal(h: Headers): unknown } };

const { NextRequest } = await import("next/server");
const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel } = await import("./_helpers.mts");
const { Prisma } = await import("@/generated/prisma");
const { signSessionJwt } = await import("../src/lib/session-jwt.ts");
const { getSessionCookieName } = await import("../src/lib/session-cookie.ts");
const { Permission, defaultPermissionsForRole } = await import("../src/lib/permissions.ts");
const { verifyPassword } = await import("../src/lib/password-hash.ts");

// ── op log ───────────────────────────────────────────────────────────────────
type Op = { op: string; args?: unknown };
let ops: Op[] = [];
const rec = (op: string, args?: unknown) => { ops.push({ op, args }); };
const opsOf = (name: string) => ops.filter((o) => o.op === name);

// ── auth fixture ─────────────────────────────────────────────────────────────
const sessionUsers = new Map<string, Record<string, unknown>>();
const sessionRows = new Set<string>();
shadowPrismaModel(prisma, "authSession", {
  findUnique: async (args: { where: { sessionId: string } }) =>
    sessionRows.has(args.where.sessionId) ? { id: `row-${args.where.sessionId}`, sessionId: args.where.sessionId } : null,
  update: async () => ({}),
});

let seq = 0;
async function mintSession(opts: { role?: string; permissions?: bigint } = {}): Promise<string> {
  seq++;
  const userId = `caller-${seq}`;
  const sessionId = `sess-${seq}`;
  const role = opts.role ?? "ADMIN";
  const permissions = (opts.permissions ?? Permission.ADMIN).toString();
  sessionUsers.set(userId, {
    id: userId, name: `Caller ${seq}`, role, permissions: BigInt(permissions),
    mediaServer: null, sessionsRevokedAt: null, passwordChangedAt: null, deactivatedAt: null,
    email: `caller-${seq}@example.com`, notificationEmail: null,
  });
  sessionRows.add(sessionId);
  const iat = Math.floor(Date.now() / 1000);
  return signSessionJwt(
    { id: userId, role, permissions, provider: "credentials", sessionId, expiresAt: iat + 86_400 },
    { expiresInSeconds: 7_200, iat },
  );
}
const COOKIE = getSessionCookieName();

// ── User store ───────────────────────────────────────────────────────────────
type AppUser = Record<string, unknown> & { id: string; email: string | null };
let appUsers: AppUser[] = [];
let nextUserCreateThrows: "P2002" | null = null;

shadowPrismaModel(prisma, "user", {
  // findUnique answers session lookups; findMany answers the admin user list.
  findUnique: async (args: { where: { id: string } }) => sessionUsers.get(args.where.id) ?? null,
  update: async () => ({}),
  findMany: async (args: { select?: unknown; take?: number; orderBy?: unknown }) => {
    rec("user.findMany", { take: args.take, select: args.select });
    return appUsers.map((u) => ({ ...u }));
  },
  create: async (args: { data: Record<string, unknown>; select?: unknown }) => {
    rec("user.create", args.data);
    if (nextUserCreateThrows === "P2002") {
      nextUserCreateThrows = null;
      throw new Prisma.PrismaClientKnownRequestError("unique violation", { code: "P2002", clientVersion: "0.0.0-test" });
    }
    // `email` arrives from args.data (spread last), which the compiler can't see
    // through — hence the two-step cast rather than a direct one.
    const row = {
      id: `new-${appUsers.length + 1}`,
      createdAt: new Date(), deactivatedAt: null, purgedAt: null, mediaServer: null,
      maxContentRating: null, movieQuotaLimit: null, movieQuotaDays: null,
      tvQuotaLimit: null, tvQuotaDays: null,
      notifyOnApproved: true, notifyOnAvailable: true, notifyOnDeclined: true,
      emailOnApproved: false, emailOnAvailable: false, emailOnDeclined: false,
      pushOnApproved: false, pushOnAvailable: false, pushOnDeclined: false,
      notifyOnIssue: false, _count: { requests: 0 },
      ...args.data,
    } as unknown as AppUser;
    appUsers.push(row);
    return row;
  },
});

// ── AuditLog store ───────────────────────────────────────────────────────────
type AuditRow = {
  // userId is NULLABLE in the schema, and modelling it as `string` here is part
  // of why the hideCron defect was invisible to this suite: the fixture type
  // could not express a machine-session row at all.
  id: string; createdAt: Date; userId: string | null; userName: string; action: string;
  target: string; details: string | null; ipAddress: string | null;
  userAgent: string | null; provider: string | null;
};
let auditRows: AuditRow[] = [];
let auditSeq = 0;
let findManyThrowsAfter: number | null = null;
let findManyCalls = 0;

function auditMatch(r: AuditRow, where: Record<string, unknown> | undefined): boolean {
  if (!where) return true;
  for (const [k, v] of Object.entries(where)) {
    if (k === "OR") { if (!(v as Record<string, unknown>[]).some((w) => auditMatch(r, w))) return false; continue; }
    if (k === "createdAt") {
      const c = v as { gte?: Date; lt?: Date };
      if (c.gte && r.createdAt < c.gte) return false;
      if (c.lt && r.createdAt >= c.lt) return false;
      continue;
    }
    if (k === "action") {
      const a = v as string | { in?: string[] };
      if (typeof a === "string") { if (r.action !== a) return false; continue; }
      if (a.in && !a.in.includes(r.action)) return false;
      continue;
    }
    if (k === "AND") {
      for (const clause of v as Record<string, unknown>[]) if (!auditMatch(r, clause)) return false;
      continue;
    }
    if (k === "userId") {
      const u = v as string | null | { not?: string };
      if (u === null) { if (r.userId != null) return false; continue; }
      if (typeof u === "string") { if (r.userId !== u) return false; continue; }
      // SQL semantics, deliberately: `userId <> 'system'` is NULL — not TRUE —
      // for a NULL row, so Postgres EXCLUDES it. Modelling this the JS way
      // (`r.userId === u.not`) let a NULL row survive here while it vanished in
      // production, which is exactly how the hideCron bug stayed invisible.
      if (u.not !== undefined) { if (r.userId == null || r.userId === u.not) return false; }
      continue;
    }
    if (k === "userName" || k === "target") {
      const f = v as { contains?: string } | string;
      const val = (r as unknown as Record<string, string>)[k] ?? "";
      if (typeof f === "string") { if (val !== f) return false; continue; }
      if (f.contains && !val.toLowerCase().includes(f.contains.toLowerCase())) return false;
      continue;
    }
    if (k === "ipAddress" || k === "userAgent" || k === "details") {
      const val = (r as unknown as Record<string, unknown>)[k];
      if (v === null || typeof v !== "object") { if (val !== v) return false; continue; }
      const f = v as { not?: unknown; contains?: string };
      if ("not" in f) { if (val === f.not) return false; continue; }
      if (f.contains !== undefined) { if (typeof val !== "string" || !val.includes(f.contains)) return false; continue; }
      return false;
    }
    if (k === "id") {
      if (r.id !== v) return false;
      continue;
    }
    throw new Error(`unhandled AuditLog where key: ${k}`);
  }
  return true;
}

let auditCountOverride: number | null = null;
let auditCountThrows = false;
// Fails the login-details pass of the PII scrub (the one that writes `details`).
let auditUpdateManyThrows = false;
shadowPrismaModel(prisma, "auditLog", {
  count: async (args: { where?: Record<string, unknown> } = {}) => {
    rec("auditLog.count", args.where);
    if (auditCountThrows) throw new Error("simulated count failure");
    return auditCountOverride ?? auditRows.filter((r) => auditMatch(r, args.where)).length;
  },
  findMany: async (args: { where?: Record<string, unknown>; take?: number; cursor?: { id: string }; skip?: number }) => {
    findManyCalls++;
    rec("auditLog.findMany", { where: args.where, take: args.take, cursor: args.cursor });
    if (findManyThrowsAfter !== null && findManyCalls > findManyThrowsAfter) {
      throw new Error("simulated export read failure");
    }
    let rows = auditRows
      .filter((r) => auditMatch(r, args.where))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : -1));
    if (args.cursor) {
      const i = rows.findIndex((r) => r.id === args.cursor!.id);
      rows = i === -1 ? [] : rows.slice(i + (args.skip ?? 0));
    }
    return args.take != null ? rows.slice(0, args.take) : rows;
  },
  updateMany: async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
    rec("auditLog.updateMany", args.where);
    if (auditUpdateManyThrows && "details" in args.data) throw new Error("simulated scrub failure");
    let n = 0;
    for (const r of auditRows) {
      if (!auditMatch(r, args.where)) continue;
      Object.assign(r, args.data);
      n++;
    }
    return { count: n };
  },
  create: async (args: { data: Record<string, unknown> }) => {
    rec("auditLog.create", args);
    const row = { id: `audit-${++auditSeq}`, createdAt: new Date(), ...args.data } as AuditRow;
    auditRows.push(row);
    return row;
  },
  update: async (args: { where: { id: string }; data: Record<string, unknown> }) => {
    rec("auditLog.update", args);
    const row = auditRows.find((r) => r.id === args.where.id);
    if (row) Object.assign(row, args.data);
    return row ?? {};
  },
  delete: async (args: unknown) => { rec("auditLog.delete", args); return {}; },
  deleteMany: async (args: unknown) => { rec("auditLog.deleteMany", args); return { count: 0 }; },
});

shadowPrismaModel(prisma, "setting", { findUnique: async () => null, findMany: async () => [] });

// Media-server identities by email — user-create refuses a delegate an address
// one of these carries (play-history attribution falls back to an email match).
let serverUserEmails: string[] = [];
shadowPrismaModel(prisma, "mediaServerUser", {
  findFirst: async (args: { where: { email: { equals: string; mode?: string } } }) => {
    rec("mediaServerUser.findFirst", args);
    const want = args.where.email.equals;
    const insensitive = args.where.email.mode === "insensitive";
    const hit = serverUserEmails.find((e) => (insensitive ? e.toLowerCase() === want.toLowerCase() : e === want));
    return hit ? { id: `msu-${hit}` } : null;
  },
});

const users = await import("../src/app/api/admin/users/route.ts");
const auditLog = await import("../src/app/api/admin/audit-log/route.ts");
const auditExport = await import("../src/app/api/admin/audit-log/export/route.ts");

// ── scope ────────────────────────────────────────────────────────────────────
const afterTasks: Array<() => Promise<unknown>> = [];
function inScope<T>(fn: () => Promise<T>): Promise<T> {
  const workStore = {
    route: "/admin-users-audit.test", forceStatic: false, dynamicShouldError: false,
    afterContext: {
      after: (task: unknown) => {
        afterTasks.push(typeof task === "function" ? (task as () => Promise<unknown>) : async () => task);
      },
    },
  };
  const reqHeaders = new Headers();
  const requestStore = {
    type: "request", phase: "render",
    headers: HeadersAdapter.seal(reqHeaders),
    cookies: RequestCookiesAdapter.seal(new RequestCookies(reqHeaders)),
    usedDynamic: false,
  };
  return workAsyncStorage.run(workStore, () => workUnitAsyncStorage.run(requestStore, fn));
}
async function drainAfter(): Promise<void> {
  const tasks = [...afterTasks];
  afterTasks.length = 0;
  for (const t of tasks) await t();
}

function mk(path: string, token: string | null, init: { method: string; body?: string; query?: string }) {
  return new NextRequest(`http://localhost:3000${path}${init.query ?? ""}`, {
    method: init.method,
    headers: { ...(token ? { cookie: `${COOKIE}=${token}` } : {}), "content-type": "application/json" },
    ...(init.body !== undefined ? { body: init.body } : {}),
  });
}
const listUsers = (t: string | null) => inScope(() => users.GET(mk("/api/admin/users", t, { method: "GET" }), undefined));
const createUser = (t: string | null, body: unknown, raw?: string) =>
  inScope(() => users.POST(mk("/api/admin/users", t, { method: "POST", body: raw ?? JSON.stringify(body) }), undefined));
const listAudit = (t: string | null, q = "") => inScope(() => auditLog.GET(mk("/api/admin/audit-log", t, { method: "GET", query: q }), undefined));
const scrubAudit = (t: string | null) => inScope(() => auditLog.DELETE(mk("/api/admin/audit-log", t, { method: "DELETE" }), undefined));
const exportAudit = (t: string | null, q = "") => inScope(() => auditExport.GET(mk("/api/admin/audit-log/export", t, { method: "GET", query: q }), undefined));

function audit(over: Partial<AuditRow> & { id: string }): AuditRow {
  return {
    createdAt: new Date("2026-07-01T00:00:00Z"), userId: "u1", userName: "alice",
    action: "AUTH_LOGIN", target: "user:u1", details: null,
    ipAddress: "10.0.0.1", userAgent: "curl", provider: "credentials", ...over,
  };
}

async function readAll(res: Response): Promise<string> {
  return res.text();
}

beforeEach(() => {
  ops = [];
  serverUserEmails = [];
  appUsers = [];
  auditRows = [];
  auditSeq = 0;
  afterTasks.length = 0;
  warns.length = 0;
  errors.length = 0;
  nextUserCreateThrows = null;
  findManyThrowsAfter = null;
  findManyCalls = 0;
  auditCountThrows = false;
  auditUpdateManyThrows = false;
});

// ── /api/admin/users — gating ────────────────────────────────────────────────

test("users: anonymous is 401 on both verbs", async () => {
  assert.equal((await listUsers(null)).status, 401);
  assert.equal((await createUser(null, { email: "a@b.com", password: "password12345" })).status, 401);
});

test("users: a plain USER is 403 and reaches no query", async () => {
  const t = await mintSession({ role: "USER", permissions: 0n });
  assert.equal((await listUsers(t)).status, 403);
  assert.equal((await createUser(t, { email: "a@b.com", password: "password12345" })).status, 403);
  assert.equal(opsOf("user.findMany").length, 0);
  assert.equal(opsOf("user.create").length, 0);
});

test("users: a MANAGE_USERS holder who is NOT an admin can list and create", async () => {
  // The bit is deliberately MANAGE_USERS, not withAdmin, so the same capability
  // that gates the [id] PATCH/DELETE also gates listing and creating.
  const t = await mintSession({ role: "USER", permissions: Permission.MANAGE_USERS | Permission.REQUEST | Permission.REQUEST_MOVIE | Permission.REQUEST_TV });
  assert.equal((await listUsers(t)).status, 200);
  assert.equal((await createUser(t, { email: "new@example.com", password: "password12345" })).status, 201);
});

// ── a delegate can't plant an account on a media-server identity's email ─────
//
// Watch-history attribution falls back to an EMAIL match for an identity with no
// provider-bound account (a Plex friend who never signed in here). A delegate
// creating `friend@…` with a password of their choosing got the friend's
// identity bound to it on the next 5s poll — then signed in and read the
// friend's watch history.

test("users: a MANAGE_USERS delegate can't create an account under a media-server user's email (any case)", async () => {
  serverUserEmails = ["Friend@Example.com"];
  const t = await mintSession({ role: "USER", permissions: Permission.MANAGE_USERS | Permission.REQUEST | Permission.REQUEST_MOVIE | Permission.REQUEST_TV });
  const res = await createUser(t, { email: "friend@example.com", password: "password12345" });
  assert.equal(res.status, 403);
  assert.equal(opsOf("user.create").length, 0);
  // An address no media server reports is still fine.
  assert.equal((await createUser(t, { email: "someone-new@example.com", password: "password12345" })).status, 201);
});

test("users: an ADMIN may still create an account under a media-server user's email", async () => {
  serverUserEmails = ["friend@example.com"];
  const t = await mintSession({ role: "ADMIN" });
  assert.equal((await createUser(t, { email: "friend@example.com", password: "password12345" })).status, 201);
});

// The refusal above only sees identities that exist today. For someone who
// joins the media server LATER, the account a delegate created is marked, and
// automatic linking never binds a marked account by email (guardrail 34d).
test("users: an account a delegate creates is marked createdByDelegate; an ADMIN's is not, and the marker never reaches the wire", async () => {
  const delegate = await mintSession({ role: "USER", permissions: Permission.MANAGE_USERS | Permission.REQUEST | Permission.REQUEST_MOVIE | Permission.REQUEST_TV });
  const made = await createUser(delegate, { email: "future-friend@example.com", password: "password12345" });
  assert.equal(made.status, 201);
  assert.equal((opsOf("user.create")[0].args as { createdByDelegate?: boolean }).createdByDelegate, true);
  // The list and the create answer share one select (USER_SELECT): the marker is not in it.
  await listUsers(delegate);
  assert.equal("createdByDelegate" in (opsOf("user.findMany")[0].args as { select: object }).select, false);

  ops.length = 0;
  const admin = await mintSession({ role: "ADMIN" });
  assert.equal((await createUser(admin, { email: "someone@example.com", password: "password12345" })).status, 201);
  assert.equal("createdByDelegate" in (opsOf("user.create")[0].args as object), false, "the default (false) stands for an ADMIN's account");
});

test("users: an account a delegate creates starts with the delegate's own content cap; an uncapped creator sets none", async () => {
  const bits = Permission.MANAGE_USERS | Permission.REQUEST | Permission.REQUEST_MOVIE | Permission.REQUEST_TV;
  const capped = await mintSession({ role: "USER", permissions: bits });
  sessionUsers.set(`caller-${seq}`, { ...sessionUsers.get(`caller-${seq}`)!, maxContentRating: "PG-13" });
  assert.equal((await createUser(capped, { email: "kid@example.com", password: "password12345" })).status, 201);
  assert.equal((opsOf("user.create")[0].args as { maxContentRating?: string }).maxContentRating, "PG-13");

  ops.length = 0;
  const uncapped = await mintSession({ role: "USER", permissions: bits });
  assert.equal((await createUser(uncapped, { email: "adult@example.com", password: "password12345" })).status, 201);
  const admin = await mintSession({ role: "ADMIN" });
  sessionUsers.set(`caller-${seq}`, { ...sessionUsers.get(`caller-${seq}`)!, maxContentRating: "PG" });
  assert.equal((await createUser(admin, { email: "any@example.com", password: "password12345" })).status, 201);
  for (const op of opsOf("user.create")) assert.equal("maxContentRating" in (op.args as object), false);
});

// ── reserved domains (guardrail 34e) ─────────────────────────────────────────
//
// A local account holding `jellyfin-<id>@jellyfin.local` squats that Jellyfin
// user's address (they can never be provisioned), and before 34e Jellyfin
// sign-in BOUND to whatever row held it — so a delegate could plant one and
// inherit the Jellyfin user's next sign-in. Refused for everyone, ADMIN included.

test("users: no caller — not even an ADMIN — can create an account in a reserved domain", async () => {
  const admin = await mintSession({ role: "ADMIN" });
  const delegate = await mintSession({ role: "USER", permissions: Permission.MANAGE_USERS | Permission.REQUEST | Permission.REQUEST_MOVIE | Permission.REQUEST_TV });
  for (const t of [admin, delegate]) {
    for (const email of ["jellyfin-victim@jellyfin.local", "discord_9@Discord.Local", "deleted-x@deleted.invalid"]) {
      const res = await createUser(t, { email, password: "password12345" });
      assert.equal(res.status, 400, email);
      assert.equal((await res.json()).error, "That email address is reserved and can't be used for an account.");
    }
  }
  assert.equal(opsOf("user.create").length, 0);
});

// ── the self-escalation guard ────────────────────────────────────────────────

test("users: a MANAGE_USERS holder CANNOT create an ADMIN account", async () => {
  // Without this check the holder could mint a fresh ADMIN with a password they
  // control and self-escalate.
  const t = await mintSession({ role: "USER", permissions: Permission.MANAGE_USERS });
  const res = await createUser(t, { email: "boss@example.com", password: "password12345", role: "ADMIN" });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error, "Only an admin can create an admin account");
  assert.equal(opsOf("user.create").length, 0);
});

test("users: a full ADMIN CAN create an ADMIN account", async () => {
  const t = await mintSession();
  const res = await createUser(t, { email: "boss@example.com", password: "password12345", role: "ADMIN" });
  assert.equal(res.status, 201);
});

test("users: a MANAGE_USERS holder can create USER accounts, and ISSUE_ADMIN only if it holds MANAGE_ISSUES", async () => {
  const t = await mintSession({ role: "USER", permissions: Permission.MANAGE_USERS | Permission.REQUEST | Permission.REQUEST_MOVIE | Permission.REQUEST_TV });
  assert.equal((await createUser(t, { email: "u1@example.com", password: "password12345", role: "USER" })).status, 201);
  // ISSUE_ADMIN seeds MANAGE_ISSUES, which this delegate does not hold: grant only what you hold.
  ops = [];
  const denied = await createUser(t, { email: "u2@example.com", password: "password12345", role: "ISSUE_ADMIN" });
  assert.equal(denied.status, 403);
  assert.equal(opsOf("user.create").length, 0);
  const t2 = await mintSession({ role: "USER", permissions: Permission.MANAGE_USERS | Permission.MANAGE_ISSUES | Permission.REQUEST | Permission.REQUEST_MOVIE | Permission.REQUEST_TV });
  assert.equal((await createUser(t2, { email: "u3@example.com", password: "password12345", role: "ISSUE_ADMIN" })).status, 201);
});

test("users: a delegate lacking the baseline REQUEST bits cannot seed them into a new account (grant only what you hold)", async () => {
  const t = await mintSession({ role: "USER", permissions: Permission.MANAGE_USERS });
  ops = [];
  const res = await createUser(t, { email: "nb@example.com", password: "password12345", role: "USER" });
  assert.equal(res.status, 403);
  assert.equal(opsOf("user.create").length, 0);
});

test("users: an unknown role is rejected before any privilege check", async () => {
  const t = await mintSession();
  for (const role of ["SUPERADMIN", "admin", "OWNER", ""]) {
    ops = [];
    const res = await createUser(t, { email: "x@example.com", password: "password12345", role });
    assert.equal(res.status, 400, `role ${role} should be rejected`);
    assert.equal(opsOf("user.create").length, 0);
  }
});

test("users: the created row seeds its permission bitmask from the role", async () => {
  const t = await mintSession();
  await createUser(t, { email: "ia@example.com", password: "password12345", role: "ISSUE_ADMIN" });
  const data = opsOf("user.create")[0].args as { permissions: bigint; role: string };
  assert.equal(data.role, "ISSUE_ADMIN");
  assert.equal(data.permissions, defaultPermissionsForRole("ISSUE_ADMIN"));
});

// ── users: validation ────────────────────────────────────────────────────────

for (const [label, email] of [
  ["a missing email", undefined],
  ["an empty email", ""],
  ["no @", "nobody"],
  ["two @", "a@b@c.com"],
  ["no domain dot", "a@localhost"],
  ["a trailing dot domain", "a@b."],
  ["embedded whitespace", "a b@c.com"],
  ["a 255-char address", `${"a".repeat(250)}@b.com`],
  ["a non-string", 42],
] as const) {
  test(`users: ${label} is 400 and creates nothing`, async () => {
    const t = await mintSession();
    const res = await createUser(t, { email, password: "password12345" });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, "Invalid email address");
    assert.equal(opsOf("user.create").length, 0);
  });
}

for (const [label, password, wantErr] of [
  ["a missing password", undefined, "Password is required"],
  ["an empty password", "", "Password is required"],
  ["an 11-char password", "12345678901", "Password must be at least 12 characters"],
] as const) {
  test(`users: ${label} is 400 and creates nothing`, async () => {
    const t = await mintSession();
    const res = await createUser(t, { email: "a@b.com", password });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, wantErr);
    assert.equal(opsOf("user.create").length, 0);
  });
}

test("users: an over-long password is rejected rather than hashed", async () => {
  // Bounding this matters: the hash cost scales with input length.
  const { MAX_PASSWORD_LENGTH } = await import("../src/lib/password-hash.ts");
  const t = await mintSession();
  const res = await createUser(t, { email: "a@b.com", password: "x".repeat(MAX_PASSWORD_LENGTH + 1) });
  assert.equal(res.status, 400);
  assert.equal(opsOf("user.create").length, 0);
});

test("users: an over-long name is rejected", async () => {
  const t = await mintSession();
  const res = await createUser(t, { email: "a@b.com", password: "password12345", name: "n".repeat(101) });
  assert.equal(res.status, 400);
  assert.equal(opsOf("user.create").length, 0);
});

test("users: the email is normalized (lower-cased) before storage", async () => {
  const t = await mintSession();
  await createUser(t, { email: "Mixed.Case@Example.COM", password: "password12345" });
  const data = opsOf("user.create")[0].args as { email: string };
  assert.equal(data.email, data.email.toLowerCase());
  assert.equal(data.email, data.email.trim());
});

test("users: a surrounding-whitespace email is REJECTED, not silently trimmed", async () => {
  // The validator refuses any whitespace in the address rather than trimming it,
  // so two addresses differing only by padding can never both be accepted.
  const t = await mintSession();
  const res = await createUser(t, { email: "  spaced@example.com  ", password: "password12345" });
  assert.equal(res.status, 400);
  assert.equal(opsOf("user.create").length, 0);
});

test("users: the password is HASHED, never stored in the clear", async () => {
  const t = await mintSession();
  await createUser(t, { email: "a@b.com", password: "correct horse battery" });
  const data = opsOf("user.create")[0].args as { passwordHash: string };
  assert.notEqual(data.passwordHash, "correct horse battery");
  assert.ok(data.passwordHash.length > 20);
  assert.equal(await verifyPassword("correct horse battery", data.passwordHash), true);
  assert.equal(await verifyPassword("wrong", data.passwordHash), false);
});

test("users: a duplicate email maps to 409, not a 500", async () => {
  const t = await mintSession();
  nextUserCreateThrows = "P2002";
  const res = await createUser(t, { email: "dupe@example.com", password: "password12345" });
  assert.equal(res.status, 409);
});

test("users: a malformed body is 400 and an oversized one is capped (guardrail 30)", async () => {
  const t = await mintSession();
  assert.equal((await createUser(t, undefined, "{bad")).status, 400);
  const huge = JSON.stringify({ email: "a@b.com", password: "password12345", name: "n".repeat(30_000) });
  const res = await createUser(t, undefined, huge);
  assert.ok(res.status === 400 || res.status === 413);
});

test("users: creation is rate-limited per caller", async () => {
  const t = await mintSession();
  for (let i = 0; i < 10; i++) {
    assert.equal((await createUser(t, { email: `u${i}@example.com`, password: "password12345" })).status, 201, `create ${i}`);
  }
  assert.equal((await createUser(t, { email: "over@example.com", password: "password12345" })).status, 429);
});

// ── users: the list projection ───────────────────────────────────────────────

test("users: passwordHash is NEVER serialized, on either verb", async () => {
  // It is selected only to derive the local-vs-OAuth `source` label.
  const t = await mintSession();
  appUsers = [{
    id: "u1", name: "Alice", email: "a@b.com", role: "USER", createdAt: new Date(),
    deactivatedAt: null, purgedAt: null, mediaServer: null, maxContentRating: null,
    passwordHash: "$argon2id$SUPERSECRETHASH", movieQuotaLimit: null, movieQuotaDays: null,
    tvQuotaLimit: null, tvQuotaDays: null, permissions: 0n,
    notifyOnApproved: true, notifyOnAvailable: true, notifyOnDeclined: true,
    emailOnApproved: false, emailOnAvailable: false, emailOnDeclined: false,
    pushOnApproved: false, pushOnAvailable: false, pushOnDeclined: false,
    notifyOnIssue: false, _count: { requests: 3 },
  }];
  const listText = await (await listUsers(t)).text();
  assert.ok(!listText.includes("SUPERSECRETHASH"));
  assert.ok(!listText.includes("passwordHash"));

  const created = await (await createUser(t, { email: "n@example.com", password: "password12345" })).text();
  assert.ok(!created.includes("passwordHash"));
});

test("users: the source label is derived from the hash and the synthetic Jellyfin domain", async () => {
  const t = await mintSession();
  const base = {
    role: "USER", createdAt: new Date(), deactivatedAt: null, purgedAt: null, mediaServer: null,
    maxContentRating: null, movieQuotaLimit: null, movieQuotaDays: null, tvQuotaLimit: null,
    tvQuotaDays: null, permissions: 0n, notifyOnApproved: true, notifyOnAvailable: true,
    notifyOnDeclined: true, emailOnApproved: false, emailOnAvailable: false, emailOnDeclined: false,
    pushOnApproved: false, pushOnAvailable: false, pushOnDeclined: false, notifyOnIssue: false,
    _count: { requests: 0 },
  };
  appUsers = [
    { id: "l", name: "Local", email: "l@b.com", passwordHash: "h", ...base },
    { id: "j", name: "Jelly", email: "jellyfin-9@jellyfin.local", passwordHash: null, ...base },
    { id: "p", name: "Plexy", email: "p@b.com", passwordHash: null, ...base },
  ];
  const body = await (await listUsers(t)).json();
  assert.deepEqual(body.map((u: { source: string }) => u.source), ["local", "jellyfin", "plex"]);
});

test("users: permissions serialize as a decimal string the PATCH can round-trip", async () => {
  const t = await mintSession();
  appUsers = [{
    id: "u1", name: "A", email: "a@b.com", role: "ADMIN", createdAt: new Date(),
    deactivatedAt: null, purgedAt: null, mediaServer: null, maxContentRating: null,
    passwordHash: null, movieQuotaLimit: null, movieQuotaDays: null, tvQuotaLimit: null,
    tvQuotaDays: null, permissions: Permission.ADMIN,
    notifyOnApproved: true, notifyOnAvailable: true, notifyOnDeclined: true,
    emailOnApproved: false, emailOnAvailable: false, emailOnDeclined: false,
    pushOnApproved: false, pushOnAvailable: false, pushOnDeclined: false,
    notifyOnIssue: false, _count: { requests: 0 },
  }];
  const body = await (await listUsers(t)).json();
  assert.equal(typeof body[0].permissions, "string");
  assert.equal(BigInt(body[0].permissions), Permission.ADMIN);
});

test("users: the list is bounded", async () => {
  const t = await mintSession();
  const res = await listUsers(t);
  // One row past the page tells a cut from an exact fit.
  assert.equal((opsOf("user.findMany")[0].args as { take: number }).take, 1001);
  assert.equal(res.headers.get("x-truncated"), "false");
  assert.equal(res.headers.get("x-truncated-cap"), "1000");
});

test("users: a successful create is audited", async () => {
  const t = await mintSession();
  await createUser(t, { email: "audited@example.com", password: "password12345" });
  await drainAfter();
  const created = opsOf("auditLog.create").find((o) => (o.args as { data: { action: string } }).data.action === "USER_CREATE");
  assert.ok(created, "USER_CREATE audit row missing");
  const raw = (created.args as { data: { details: string; target: string } }).data;
  const details = JSON.parse(raw.details);
  assert.equal(`user:${details.targetUserId}`, raw.target, "the new account is named by its id");
  assert.ok(!("targetEmail" in details), "never by its email");
  assert.ok(!raw.details.includes("audited@example.com"));
});

test("users: a create audit never records the password", async () => {
  const t = await mintSession();
  await createUser(t, { email: "audited@example.com", password: "hunter2-secret" });
  await drainAfter();
  // BigInt permissions live in the op log, so stringify needs a replacer.
  const dump = JSON.stringify(ops, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  assert.ok(!dump.includes("hunter2-secret"), "the plaintext password reached the audit payload");
});

// ── /api/admin/audit-log — list ──────────────────────────────────────────────

test("audit-log: anonymous is 401 and a plain USER is 403", async () => {
  assert.equal((await listAudit(null)).status, 401);
  const t = await mintSession({ role: "USER", permissions: 0n });
  assert.equal((await listAudit(t)).status, 403);
  assert.equal((await scrubAudit(t)).status, 403);
});

test("audit-log: a MANAGE_USERS holder without ADMIN is refused — this is withAdmin", async () => {
  const t = await mintSession({ role: "USER", permissions: Permission.MANAGE_USERS });
  assert.equal((await listAudit(t)).status, 403);
});

test("audit-log: pageSize is clamped to 50 and at least 1", async () => {
  const t = await mintSession();
  // NOTE the asymmetry, pinned deliberately: 0 and a non-numeric string fall
  // through `|| 50` to the DEFAULT page size, whereas a NEGATIVE parses truthy
  // and is clamped by Math.max(1, …) to 1. Both are safe (no negative take), but
  // they are not the same answer.
  for (const [q, want] of [["?pageSize=500", 51], ["?pageSize=0", 51], ["?pageSize=-3", 2], ["?pageSize=abc", 51], ["?pageSize=10", 11]] as const) {
    ops = [];
    await listAudit(t, q);
    assert.equal((opsOf("auditLog.findMany")[0].args as { take: number }).take, want, `for ${q}`);
  }
});

test("audit-log: an unknown action filter is ignored rather than returning nothing", async () => {
  const t = await mintSession();
  auditRows = [audit({ id: "a1" })];
  await listAudit(t, "?action=NOT_A_REAL_ACTION");
  const where = (opsOf("auditLog.findMany")[0].args as { where: Record<string, unknown> }).where;
  assert.ok(!("action" in where), "an invalid action must not reach the query");
});

test("audit-log: a valid action filter is applied", async () => {
  const t = await mintSession();
  await listAudit(t, "?action=AUTH_LOGIN");
  const where = (opsOf("auditLog.findMany")[0].args as { where: { action: string } }).where;
  assert.equal(where.action, "AUTH_LOGIN");
});

test("audit-log: action beats group when both are supplied", async () => {
  const t = await mintSession();
  await listAudit(t, "?action=AUTH_LOGIN&group=admin");
  const where = (opsOf("auditLog.findMany")[0].args as { where: { action: unknown } }).where;
  assert.equal(where.action, "AUTH_LOGIN");
});

test("audit-log: a group filter expands to that group's action list", async () => {
  const t = await mintSession();
  await listAudit(t, "?group=auth");
  const where = (opsOf("auditLog.findMany")[0].args as { where: { action: { in: string[] } } }).where;
  assert.ok(Array.isArray(where.action.in));
  assert.ok(where.action.in.includes("AUTH_LOGIN"));
});

test("audit-log: the user and target search terms are wildcard-stripped", async () => {
  const t = await mintSession();
  await listAudit(t, "?user=%25%5F%5C&target=%25%5F%5C");
  const where = (opsOf("auditLog.findMany")[0].args as { where: { userName: { contains: string }; target: { contains: string } } }).where;
  for (const ch of ["%", "_", "\\"]) {
    assert.ok(!where.userName.contains.includes(ch), `wildcard ${ch} reached userName`);
    assert.ok(!where.target.contains.includes(ch), `wildcard ${ch} reached target`);
  }
});

test("audit-log: an invalid date is a 400, as on the export twin — never a silently UNFILTERED page", async () => {
  // The table forwards the same filter state to both endpoints: dropping the
  // bad date here returned every row for "Load more" while "Export" of the
  // visibly identical view errored.
  const t = await mintSession();
  const from = await listAudit(t, "?dateFrom=not-a-date");
  assert.equal(from.status, 400);
  assert.equal(opsOf("auditLog.findMany").length, 0, "an unparseable date must not reach the query");
  const to = await listAudit(t, "?dateTo=not-a-date");
  assert.equal(to.status, 400);
  assert.equal(opsOf("auditLog.findMany").length, 0);
});

test("audit-log: dateTo is inclusive of the requested day, advanced in UTC on both the list and the export", async () => {
  const t = await mintSession();
  await listAudit(t, "?dateTo=2026-07-01");
  const where = (opsOf("auditLog.findMany")[0].args as { where: { createdAt: { lt: Date } } }).where;
  // A date-only string parses to UTC midnight; the bound is exactly the NEXT UTC
  // midnight (local-time setDate would land 23/25 h later across a DST change).
  assert.equal(where.createdAt.lt.toISOString(), "2026-07-02T00:00:00.000Z");
  ops = [];
  await readAll(await exportAudit(t, "?dateTo=2026-07-01"));
  const exportWhere = (opsOf("auditLog.findMany")[0].args as { where: { createdAt: { lt: Date } } }).where;
  assert.equal(exportWhere.createdAt.lt.toISOString(), "2026-07-02T00:00:00.000Z");
});

test("audit-log: the list and the export hand Prisma the SAME filter for one query", async () => {
  // Three copies of this filter (page, list, export) had drifted; one builder
  // now serves all three, so "Load more" and "Export" of a view match it.
  const t = await mintSession();
  const q = "?action=AUTH_LOGIN&group=admin&dateFrom=2026-06-01T07:00:00.000Z&dateTo=2026-06-30T07:00:00.000Z" +
    "&user=al%25ice&target=user%3A&hideCron=1";
  await listAudit(t, q);
  const listWhere = (opsOf("auditLog.findMany")[0].args as { where: unknown }).where;
  ops = [];
  await readAll(await exportAudit(t, q));
  const exportWhere = (opsOf("auditLog.findMany")[0].args as { where: unknown }).where;
  assert.deepEqual(exportWhere, listWhere);
  assert.deepEqual(listWhere, {
    action: "AUTH_LOGIN",
    createdAt: { gte: new Date("2026-06-01T07:00:00.000Z"), lt: new Date("2026-07-01T07:00:00.000Z") },
    userName: { contains: "alice", mode: "insensitive" },
    target: { contains: "user:", mode: "insensitive" },
    AND: [{ OR: [{ userId: null }, { userId: { not: "system" } }] }],
  });
});

test("audit-log: hideCron excludes the system actor but KEEPS null-actor rows", async () => {
  // Asserts on the rows returned, not on the where-shape. The previous version
  // pinned `{ not: "system" }` literally, so it locked the defect in: that
  // compiles to `userId <> 'system'`, which in SQL drops every NULL-userId row
  // as well — including the AUTH_LOGIN written when /api/auth/machine-session
  // mints an admin-impersonating JWT from CRON_SECRET. That row is the only
  // record such a mint happened, and it disappeared from the filtered view and
  // from the CSV export.
  auditRows = [
    audit({ id: "a1", userId: "system", userName: "system", action: "LIBRARY_SYNC" }),
    audit({ id: "a2", userId: null, userName: "machine", action: "AUTH_LOGIN" }),
    audit({ id: "a3", userId: "u-real", userName: "Ada", action: "AUTH_LOGIN" }),
  ];

  const t = await mintSession();
  const res = await listAudit(t, "?hideCron=1");
  const body = (await res.json()) as { logs: { id: string }[] };
  const ids = body.logs.map((r) => r.id);

  assert.ok(!ids.includes("a1"), "the system actor is hidden — that is what the filter is for");
  assert.ok(ids.includes("a2"), "a machine-session mint has a NULL userId and must SURVIVE the filter");
  assert.ok(ids.includes("a3"), "and a real user's row obviously survives");
});

test("audit-log: hasMore/nextCursor page correctly", async () => {
  const t = await mintSession();
  auditRows = Array.from({ length: 12 }, (_, i) =>
    audit({ id: `a${String(i).padStart(2, "0")}`, createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)) }));
  const body = await (await listAudit(t, "?pageSize=10")).json();
  assert.equal(body.logs.length, 10);
  assert.equal(body.hasMore, true);
  assert.equal(body.nextCursor, body.logs[9].id);
});

test("audit-log: the final page reports hasMore false", async () => {
  const t = await mintSession();
  auditRows = [audit({ id: "a1" })];
  const body = await (await listAudit(t, "?pageSize=10")).json();
  assert.equal(body.hasMore, false);
});

// ── /api/admin/audit-log — the PII scrub ─────────────────────────────────────

test("scrub: redacts rather than deletes, and is cutoff-bounded", async () => {
  const t = await mintSession();
  const old = new Date(Date.now() - 200 * 86_400_000);
  auditRows = [audit({ id: "old", createdAt: old }), audit({ id: "new", createdAt: new Date() })];
  const res = await scrubAudit(t);
  assert.equal(res.status, 200);
  assert.equal(opsOf("auditLog.delete").length, 0);
  assert.equal(opsOf("auditLog.deleteMany").length, 0);
  for (const op of opsOf("auditLog.updateMany")) {
    const where = op.args as { createdAt?: { lt?: Date } };
    assert.ok(where.createdAt?.lt instanceof Date, "the scrub must stay cutoff-bounded");
  }
});

test("scrub: clears ipAddress, userAgent and userName on aged rows only", async () => {
  const t = await mintSession();
  const old = new Date(Date.now() - 200 * 86_400_000);
  auditRows = [audit({ id: "old", createdAt: old }), audit({ id: "recent", createdAt: new Date() })];
  await scrubAudit(t);
  const oldRow = auditRows.find((r) => r.id === "old")!;
  const newRow = auditRows.find((r) => r.id === "recent")!;
  assert.equal(oldRow.ipAddress, null);
  assert.equal(oldRow.userAgent, null);
  assert.equal(oldRow.userName, "[redacted]");
  assert.equal(newRow.ipAddress, "10.0.0.1", "a recent row must be untouched");
});

test("scrub: clears details on auth events but PRESERVES a USER_DELETE record", async () => {
  // A deletion record's details ARE the audit evidence; clearing them would
  // destroy the very thing the trail exists to keep.
  const t = await mintSession();
  const old = new Date(Date.now() - 200 * 86_400_000);
  auditRows = [
    audit({ id: "login", createdAt: old, action: "AUTH_LOGIN", details: '{"ip":"1.2.3.4"}' }),
    audit({ id: "del", createdAt: old, action: "USER_DELETE", details: '{"target":"bob"}' }),
  ];
  await scrubAudit(t);
  assert.equal(auditRows.find((r) => r.id === "login")!.details, null);
  assert.equal(auditRows.find((r) => r.id === "del")!.details, '{"target":"bob"}');
});

test("scrub: aged admin-action rows lose the TARGET user's name/email from their details — the rest of the record stays", async () => {
  const t = await mintSession();
  const old = new Date(Date.now() - 200 * 86_400_000);
  auditRows = [
    audit({ id: "role", createdAt: old, action: "USER_ROLE_CHANGE", details: JSON.stringify({ targetUser: "Bob", targetEmail: "bob@example.com", before: { role: "USER" }, after: { role: "ADMIN" } }) }),
    audit({ id: "fresh", createdAt: new Date(), action: "USER_CREATE", details: JSON.stringify({ targetUser: "Eve", targetEmail: "eve@example.com" }) }),
    audit({ id: "odd", createdAt: old, action: "SETTINGS_CHANGE", details: 'not json but mentions "targetUser"' }),
  ];
  const body = await (await scrubAudit(t)).json();
  assert.equal(body.adminDetailsScrubbed, 1);
  assert.deepEqual(JSON.parse(auditRows.find((r) => r.id === "role")!.details!), { before: { role: "USER" }, after: { role: "ADMIN" } });
  assert.match(auditRows.find((r) => r.id === "fresh")!.details!, /eve@example\.com/, "inside the retention window: untouched");
  assert.equal(auditRows.find((r) => r.id === "odd")!.details, 'not json but mentions "targetUser"', "unparseable details are left alone, never guessed at");
});

test("scrub: reports the counts and the cutoff it used", async () => {
  const t = await mintSession();
  auditRows = [audit({ id: "old", createdAt: new Date(Date.now() - 200 * 86_400_000) })];
  const body = await (await scrubAudit(t)).json();
  assert.equal(body.scrubbed, 1);
  assert.equal(typeof body.cutoff, "string");
  const ageDays = (Date.now() - new Date(body.cutoff).getTime()) / 86_400_000;
  assert.ok(ageDays > 80 && ageDays < 100, `cutoff is ${ageDays.toFixed(0)}d, expected ~90d`);
});

test("scrub: one that fails part-way is still audited, naming the step that finished, and the error answers 500", async () => {
  const t = await mintSession();
  auditRows = [audit({ id: "old", createdAt: new Date(Date.now() - 200 * 86_400_000), action: "AUTH_LOGIN", details: '{"ip":"1.2.3.4"}' })];
  auditUpdateManyThrows = true;
  await assert.rejects(scrubAudit(t), /simulated scrub failure/);
  const row = (opsOf("auditLog.create").map((o) => (o.args as { data: { action: string; target: string; details: string } }).data))
    .find((d) => d.target === "audit-log:pii-scrub");
  assert.ok(row, "the half-done scrub is on the record");
  const details = JSON.parse(row.details) as Record<string, unknown>;
  assert.equal(details.failed, true);
  assert.equal(details.scrubbed, 1, "the column pass finished");
  assert.equal(details.detailsScrubbed, null, "the login-details pass did not");
});

test("scrub: more than five in ten minutes by one admin is 429 with Retry-After", async () => {
  const t = await mintSession();
  for (let i = 0; i < 5; i++) assert.equal((await scrubAudit(t)).status, 200);
  const over = await scrubAudit(t);
  assert.equal(over.status, 429);
  assert.equal(over.headers.get("Retry-After"), "600");
  assert.equal((await scrubAudit(await mintSession())).status, 200, "the budget is per admin");
});

// ── /api/admin/audit-log/export ──────────────────────────────────────────────

test("export: anonymous is 401 and a plain USER is 403", async () => {
  assert.equal((await exportAudit(null)).status, 401);
  const t = await mintSession({ role: "USER", permissions: 0n });
  assert.equal((await exportAudit(t)).status, 403);
});

test("export: writes its audit row BEFORE the stream opens", async () => {
  // Without a paper trail a malicious admin could exfiltrate the whole trail
  // with no record; writing it pre-stream means a client abort can't skip it.
  const t = await mintSession();
  auditRows = [audit({ id: "a1" })];
  const res = await exportAudit(t);
  const created = opsOf("auditLog.create");
  assert.equal(created.length, 1);
  assert.equal((created[0].args as { data: { action: string } }).data.action, "AUDIT_LOG_EXPORT");
  const started = JSON.parse((created[0].args as { data: { details: string } }).data.details);
  assert.equal(started.status, "started");
  await readAll(res);
});

test("export: its paper-trail row goes through the shared row builder — a control character in the user agent is stripped", async () => {
  const t = await mintSession();
  auditRows = [audit({ id: "a1" })];
  const req = new NextRequest("http://localhost:3000/api/admin/audit-log/export", {
    method: "GET",
    headers: { cookie: `${COOKIE}=${t}`, "user-agent": "curl/8\x1b[2J\x9bforged" },
  });
  const res = await inScope(() => auditExport.GET(req, undefined));
  const row = (opsOf("auditLog.create")[0].args as { data: Record<string, unknown> }).data;
  assert.equal(row.action, "AUDIT_LOG_EXPORT");
  assert.equal(row.userAgent, "curl/8[2Jforged");
  assert.equal(JSON.parse(row.details as string).status, "started");
  await readAll(res);
  assert.ok(opsOf("auditLog.update").some((o) => (o.args as { where: { id: string } }).where.id === auditRows.find((r) => r.action === "AUDIT_LOG_EXPORT")?.id), "the same row is finalized");
});

test("export: the download carries PII, so no browser or shared cache may keep it (Cache-Control: no-store)", async () => {
  const t = await mintSession();
  auditRows = [audit({ id: "a1" })];
  const res = await exportAudit(t);
  assert.equal(res.headers.get("cache-control"), "no-store");
  await readAll(res);
});

test("export: a download nobody reads is cut off, and its paper-trail row says aborted instead of staying \"started\"", async (ctx) => {
  ctx.mock.timers.enable({ apis: ["setTimeout"] });
  const t = await mintSession();
  auditRows = [audit({ id: "a1" })];
  const res = await exportAudit(t);
  assert.equal(res.status, 200);
  // Never read (a HEAD runs GET and reads nothing): the first-read cut-off fires.
  ctx.mock.timers.tick(60_000);
  for (let i = 0; i < 50 && opsOf("auditLog.update").length === 0; i++) await new Promise((r) => setImmediate(r));
  const upd = opsOf("auditLog.update");
  assert.equal(upd.length, 1, "the row was finalized");
  const details = JSON.parse((upd[0].args as { data: { details: string } }).data.details);
  assert.equal(details.status, "aborted");
  assert.match(details.error, /never read/);
  await res.body?.cancel().catch(() => {});
});

test("export: finalizes the audit row with the row count and completed status", async () => {
  const t = await mintSession();
  auditRows = [audit({ id: "a1" }), audit({ id: "a2" })];
  const res = await exportAudit(t);
  await readAll(res);
  const upd = opsOf("auditLog.update");
  assert.ok(upd.length >= 1, "the audit row was never finalized");
  const details = JSON.parse((upd[upd.length - 1].args as { data: { details: string } }).data.details);
  assert.equal(details.status, "completed");
  assert.equal(details.rowCount, 3); // the two fixtures + the export's own row
  assert.equal(details.truncated, false);
});

test("export: a page of rows is ONE stream chunk, not one per row, and the bytes are the same lines", async () => {
  // A chunk per row was up to 100,000 awaited writes for one download.
  const t = await mintSession();
  for (const q of ["", "?format=json"]) {
    auditRows = Array.from({ length: 25 }, (_, i) => audit({ id: `a${String(i).padStart(2, "0")}` }));
    const res = await exportAudit(t, q);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const chunks: string[] = [];
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(decoder.decode(value));
    }
    // Header, one page of rows, and (JSON) the closing bracket.
    assert.ok(chunks.length <= 3, `${chunks.length} chunks for 26 rows (${q || "csv"})`);
    const text = chunks.join("");
    if (q === "") {
      const lines = text.split("\n").filter(Boolean);
      assert.equal(lines[0], "id,createdAt,userId,userName,action,target,details,ipAddress,userAgent,provider");
      assert.equal(lines.length, 1 + 26, "every fixture row plus the export's own row");
      assert.equal(lines.filter((l) => /^a\d\d,/.test(l)).length, 25);
    } else {
      assert.equal((JSON.parse(text) as unknown[]).length, 26);
    }
  }
});

test("export: an INVALID DATE is rejected up front — never mid-stream", async () => {
  // Inside the stream's start() an Invalid Date throws after headers are sent,
  // producing a half-written export AND skipping the audit row — exfil evasion.
  const t = await mintSession();
  for (const q of ["?dateFrom=nonsense", "?dateTo=nonsense", "?dateFrom=2026-13-45"]) {
    ops = [];
    const res = await exportAudit(t, q);
    assert.equal(res.status, 400, `query ${q} should be rejected up front`);
    assert.equal(opsOf("auditLog.create").length, 0, "no audit row for a rejected export");
    assert.equal(opsOf("auditLog.findMany").length, 0, "no rows read for a rejected export");
  }
});

test("export: a mid-stream read failure still finalizes the audit row as aborted", async () => {
  const t = await mintSession();
  auditRows = [audit({ id: "a1" })];
  findManyThrowsAfter = 0; // the first page read inside the stream throws
  const res = await exportAudit(t);
  try { await readAll(res); } catch { /* the stream errors by design */ }
  const upd = opsOf("auditLog.update");
  assert.ok(upd.length >= 1, "an aborted export must still leave a record");
  const details = JSON.parse((upd[upd.length - 1].args as { data: { details: string } }).data.details);
  assert.equal(details.status, "aborted");
  assert.ok(details.error, "the failure reason should be recorded");
});

test("export: one cut short after its first page still records how many rows left", async () => {
  const t = await mintSession();
  auditRows = Array.from({ length: 1_500 }, (_, i) => audit({ id: `a${String(i).padStart(4, "0")}` }));
  findManyThrowsAfter = 1; // the second page read throws
  const res = await exportAudit(t);
  try { await readAll(res); } catch { /* the stream errors by design */ }
  const upd = opsOf("auditLog.update");
  const details = JSON.parse((upd[upd.length - 1].args as { data: { details: string } }).data.details);
  assert.equal(details.status, "aborted");
  assert.equal(details.rowCount, 1_000, "the page the reader already got is counted");
});

test("export: a failed count closes the paper-trail row as failed — it never stays 'started'", async () => {
  // The count runs after the row is written (the totals include it) and before
  // the stream that finalizes it; a DB error there used to 500 and leave the
  // row reading "started" for good.
  const t = await mintSession();
  auditRows = [audit({ id: "a1" })];
  auditCountThrows = true;
  const res = await exportAudit(t, "?format=csv");
  assert.equal(res.status, 500);
  assert.equal(typeof (await res.json()).error, "string");
  const created = opsOf("auditLog.create");
  assert.equal(created.length, 1, "the paper trail is still written before anything is read");
  const upd = opsOf("auditLog.update");
  assert.equal(upd.length, 1, "the row must be finalized");
  const args = upd[0].args as { where: { id: string }; data: { details: string } };
  const row = auditRows.find((r) => r.action === "AUDIT_LOG_EXPORT");
  assert.equal(args.where.id, row?.id);
  const details = JSON.parse(args.data.details);
  assert.equal(details.status, "failed");
  assert.equal(details.rowCount, 0);
  assert.match(details.error, /simulated count failure/);
  assert.equal(opsOf("auditLog.findMany").length, 0, "no row is exported");
});

test("export: CSV formula-injection characters are neutralized", async () => {
  // A crafted username is the one place attacker-authored audit content reaches
  // a spreadsheet an operator opens.
  const t = await mintSession();
  auditRows = [
    audit({ id: "a1", userName: "=cmd|'/c calc'!A1" }),
    audit({ id: "a2", userName: "+SUM(1)" }),
    audit({ id: "a3", userName: "-2+3" }),
    audit({ id: "a4", userName: "@import" }),
  ];
  const text = await readAll(await exportAudit(t, "?format=csv"));
  for (const bad of ["=cmd", "+SUM", "-2+3", "@import"]) {
    assert.ok(!text.includes(`,${bad}`), `unescaped formula reached the CSV: ${bad}`);
  }
  assert.ok(text.includes("'=cmd") || text.includes(`"'=cmd`), "the = cell should be quote-prefixed");
});

test("export: CSV quotes cells containing commas, quotes and newlines", async () => {
  const t = await mintSession();
  auditRows = [audit({ id: "a1", userName: 'we, "the" people', target: "line1\nline2" })];
  const text = await readAll(await exportAudit(t, "?format=csv"));
  assert.ok(text.includes('"we, ""the"" people"'), `quoting failed: ${text.slice(0, 300)}`);
});

test("export: CSV carries the documented header row", async () => {
  const t = await mintSession();
  const text = await readAll(await exportAudit(t, "?format=csv"));
  assert.ok(text.startsWith("id,createdAt,userId,userName,action,target,details,ipAddress,userAgent,provider\n"));
});

test("export: JSON format emits a parseable array", async () => {
  const t = await mintSession();
  auditRows = [audit({ id: "a1" }), audit({ id: "a2" })];
  const text = await readAll(await exportAudit(t, "?format=json"));
  const parsed = JSON.parse(text);
  assert.ok(Array.isArray(parsed));
  assert.ok(parsed.length >= 2);
});

test("export: a capped export SAYS so — X-Export-Truncated header plus a trailing CSV marker; an uncapped one carries neither", async () => {
  // The file used to end normally with the oldest rows missing; `truncated:true`
  // lived only in the paper-trail row's details, which nobody downloading sees.
  const t = await mintSession();
  auditRows = [audit({ id: "a1" }), audit({ id: "a2" })];
  const clean = await exportAudit(t, "");
  assert.equal(clean.headers.get("X-Export-Truncated"), null);
  const cleanText = await readAll(clean);
  assert.ok(!cleanText.includes("# truncated"), "no marker on a complete export");

  auditCountOverride = 100_001; // one more matching row than MAX_EXPORT_RECORDS
  try {
    const capped = await exportAudit(t, "");
    assert.equal(capped.headers.get("X-Export-Truncated"), "true");
    assert.equal(capped.headers.get("X-Export-Limit"), "100000");
    const text = await readAll(capped);
    const lines = text.trimEnd().split("\n");
    assert.match(lines[lines.length - 1], /^# truncated: export capped at 100000 of 100001 matching rows$/);
    // JSON stays a bare array (scripts parse it) — the header is its signal.
    const json = await exportAudit(t, "?format=json");
    assert.equal(json.headers.get("X-Export-Truncated"), "true");
    assert.ok(Array.isArray(JSON.parse(await readAll(json))));
  } finally {
    auditCountOverride = null;
  }
});

test("export: an unknown format falls back to CSV rather than erroring", async () => {
  const t = await mintSession();
  const res = await exportAudit(t, "?format=xml");
  assert.match(res.headers.get("content-type") ?? "", /text\/csv/);
  await readAll(res);
});

test("export: sets attachment disposition and nosniff", async () => {
  const t = await mintSession();
  const res = await exportAudit(t, "?format=csv");
  assert.match(res.headers.get("content-disposition") ?? "", /^attachment; filename="audit-log-\d{4}-\d{2}-\d{2}\.csv"$/);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  await readAll(res);
});

test("export: is rate-limited to 3 per hour per admin", async () => {
  const t = await mintSession();
  for (let i = 0; i < 3; i++) {
    const r = await exportAudit(t);
    assert.notEqual(r.status, 429, `export ${i + 1} should pass`);
    await readAll(r);
  }
  const limited = await exportAudit(t);
  assert.equal(limited.status, 429);
  assert.equal(opsOf("auditLog.create").length, 3, "a throttled export must not write a paper-trail row");
});

test("export: a rejected (400) request does NOT consume a rate-limit slot", async () => {
  // The limiter records a hit on every call under the limit. Checking it before
  // parameter validation let three malformed-date 400s — which export nothing —
  // burn the whole 3/hour budget, so the corrected fourth request got 429 and
  // the admin was locked out of exporting for an hour.
  const t = await mintSession();
  for (let i = 0; i < 5; i++) {
    const r = await exportAudit(t, "?dateTo=nonsense");
    assert.equal(r.status, 400, `malformed request ${i + 1} should be a 400, not ${r.status}`);
  }
  assert.equal(opsOf("auditLog.create").length, 0, "no paper-trail row for a rejected export");
  const ok = await exportAudit(t);
  assert.notEqual(ok.status, 429, "invalid requests must not count against the export budget");
  await readAll(ok);
  assert.equal(opsOf("auditLog.create").length, 1, "the corrected export should proceed exactly once");
});

test("export: the filters actually applied are recorded on the audit row", async () => {
  const t = await mintSession();
  const res = await exportAudit(t, "?format=json&action=AUTH_LOGIN&hideCron=1&user=alice");
  await readAll(res);
  const started = JSON.parse((opsOf("auditLog.create")[0].args as { data: { details: string } }).data.details);
  assert.equal(started.filters.format, "json");
  assert.equal(started.filters.action, "AUTH_LOGIN");
  assert.equal(started.filters.hideCron, true);
  assert.equal(started.filters.user, "alice");
});

test("export: applies the same wildcard stripping as the list", async () => {
  const t = await mintSession();
  // Real letters around the wildcards, so the filter survives stripping and the
  // assertions below always run (an all-wildcard term could be dropped entirely).
  const res = await exportAudit(t, "?user=al%25%5F%5Cice");
  await readAll(res);
  const read = opsOf("auditLog.findMany")[0];
  const where = (read.args as { where: { userName?: { contains: string } } }).where;
  assert.ok(where.userName, "the user filter should reach the export query");
  for (const ch of ["%", "_", "\\"]) {
    assert.ok(!where.userName.contains.includes(ch), `wildcard ${ch} reached the export query`);
  }
});
