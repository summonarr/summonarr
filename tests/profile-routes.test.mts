// Route-level unit tests for the self-service profile API — the surface a
// signed-in user has over their OWN account:
//   PATCH  /api/profile/password            — change the local password
//   GET    /api/profile/notifications       — read notification preferences
//   PATCH  /api/profile/notifications       — update notification preferences
//   POST   /api/profile/notification-email  — begin verifying a notify email
//   DELETE /api/profile                     — self-delete (disable the account)
//   PATCH  /api/profile/auto-request        — the Plex-watchlist toggle + consent
//   GET/POST/DELETE /api/profile/calendar   — the iCal feed token (mint / revoke)
//   GET/POST /api/profile/notification-email/confirm — the PUBLIC bind page
//   PATCH  /api/profile/locale              — the stored UI language
//
// NOTE on scope: /api/profile itself exports ONLY DELETE — there is no GET/PATCH
// profile handler. The DELETE self-delete carries its OWN password step-up (an
// earlier iOS build shipped without matching it). A couple of the routes' defensive branches
// are deliberately NOT tested because a live authenticated session can never
// reach them — session-refresh.ts requires a NON-deactivated user row to
// authenticate at all (`if (!dbUser) return null` / `if (dbUser.deactivatedAt)
// return null`), so DELETE's "already deactivated => ok" idempotent branch and
// notifications' "user row missing => 404" branch both fail auth (401) first.
//
// ── The headline security pins ──────────────────────────────────────────────
//   1. STEP-UP (password + delete): a destructive/credential-changing op REQUIRES
//      the caller to re-supply their current password. The route verifies
//      `verifyPassword(currentPassword ?? "", hash)`, so a WRONG, ABSENT, or
//      NON-STRING current password is rejected with NO write — the exact
//      unmatched-step-up failure a prior iOS build shipped. Pinned hard, both
//      ways (rejection + the correct-password success path).
//   2. SESSION INVALIDATION (password change): on success the route stamps
//      `passwordChangedAt = sessionsRevokedAt = now` AND deletes every AuthSession
//      row AND marks the user force-revalidate. Those two cutoffs are exactly
//      what session-refresh.ts (revokedSec / passwordSec) treats as revoking any
//      still-valid JWT minted before the change — so a password change logs out
//      every other device. We pin the writes + the force-revalidate mark; the
//      cutoff SEMANTICS are owned by tests/session-refresh*.test.mts.
//   3. SSO carve-out: an account with no local passwordHash (Plex/Jellyfin/OIDC)
//      cannot SET a shadow local password (403) — but CAN self-delete without a
//      password (the session itself is the proof).
//   4. Guardrail 30: every JSON body goes through readJsonCapped/readJsonCappedOr
//      — an oversized body is 413'd, never parsed.
//
// Division of labour — this file pins the ROUTES' wiring/gating of shared
// primitives; the primitives' internals are OWNED elsewhere and not re-proven:
//   - tests/password-hash.test.mts       → hashPassword/verifyPassword crypto
//   - tests/session-revocation.test.mts  → the force-revalidate ledger itself
//   - tests/session-refresh*.test.mts    → the passwordChangedAt/sessionsRevokedAt
//                                           cutoff + deactivatedAt auth rejection
//   - tests/notification-email-verify.test.mts → the verify token/identifier crypto
//   - tests/notification-email.test.mts  → resolveUserNotificationEmail precedence
//   - tests/body-size.test.mts           → the readJsonCapped 413/400 boundaries
//   - tests/api-auth.test.mts            → the withAuth 401/403 wrapper semantics
//
// Harness: withAuth-wrapped handlers invoked as real route functions over a
// NextRequest carrying a REAL signed session JWT, against in-memory
// authSession/user prisma stubs (tests/api-auth.test.mts idiom). maintenanceGuard's
// authActive() reads cookies() from a synthetic work/request async-storage scope
// (tests/requests-route.test.mts idiom) — that scope has NO session cookie, so the
// guard falls through to the (unconfigured ⇒ off) maintenance Settings and passes.
// $transaction is a recording stub (array form for the password tx, callback form
// for the delete/deactivate tx). dns.lookup is stubbed and globalThis.fetch is a
// recording thrower — the ONLY test that expects a fetch is the notification-email
// happy path, where the scripted Resend 200 IS the send. The current-password
// fixture is scrypt-hashed ONCE at module scope and reused (scrypt is slow).
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { AsyncLocalStorage } from "node:async_hooks";
import dns from "node:dns/promises";

// Next's async-local-storage shim captures globalThis.AsyncLocalStorage at module
// load — assign it BEFORE anything pulls in next/*.
(globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage = AsyncLocalStorage;

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32); // prisma.ts pulls in token-crypto
process.env.NEXTAUTH_SECRET = "profile-routes-test-secret-0123456789abcdef"; // session JWT
process.env.AUTH_URL = "http://localhost:3000"; // insecure ctx → unprefixed cookie name; also the notif-email base URL fallback
process.env.TRUST_PROXY = "true"; // silence rate-limit's module-load warning
(process.env as Record<string, string | undefined>).NODE_ENV = "test";

// ── DNS stub — safe-fetch (Resend send path) resolves api.resend.com before
// fetching; no real lookup may leave the process.
const fakeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;
if ((dns as { lookup: unknown }).lookup !== fakeLookup) {
  throw new Error("could not stub dns.lookup — aborting before a real DNS query can leave the process");
}

// ── console capture ─────────────────────────────────────────────────────────
const warns: string[] = [];
const errors: string[] = [];
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

// ── recording fetch: every wire attempt is logged; default throws ───────────
const fetchCalls: URL[] = [];
// The request bodies, in the same order as fetchCalls.
const fetchBodies: string[] = [];
let fetchImpl: (url: URL) => Response | Promise<Response> = () => {
  throw new Error("unexpected fetch — this test's flow must be satisfied from stubs");
};
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  fetchCalls.push(url);
  fetchBodies.push(typeof init?.body === "string" ? init.body : "");
  return fetchImpl(url);
}) as typeof fetch;

type RunStore = { run<T>(store: unknown, fn: () => T): T };
const cjsRequire = createRequire(import.meta.url);
const { workAsyncStorage } = cjsRequire("next/dist/server/app-render/work-async-storage.external.js") as { workAsyncStorage: RunStore };
const { workUnitAsyncStorage } = cjsRequire("next/dist/server/app-render/work-unit-async-storage.external.js") as { workUnitAsyncStorage: RunStore };
const { RequestCookies } = cjsRequire("next/dist/server/web/spec-extension/cookies.js") as { RequestCookies: new (h: Headers) => unknown };
const { RequestCookiesAdapter } = cjsRequire("next/dist/server/web/spec-extension/adapters/request-cookies.js") as { RequestCookiesAdapter: { seal(c: unknown): unknown } };
const { HeadersAdapter } = cjsRequire("next/dist/server/web/spec-extension/adapters/headers.js") as { HeadersAdapter: { seal(h: Headers): unknown } };

// Dynamic imports so the env/global stubs above genuinely precede the module-graph
// load (static imports would hoist above them).
const { NextRequest } = await import("next/server");
const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel, shadowPrismaClientMethod } = await import("./_helpers.mts");
const { signSessionJwt } = await import("../src/lib/session-jwt.ts");
const { NEVER_EXPIRES_AT_SEC } = await import("../src/lib/session-lifetime.ts");
const { getSessionCookieName } = await import("../src/lib/session-cookie.ts");
const { hashPassword, verifyPassword } = await import("../src/lib/password-hash.ts");
const { normalizeEmail } = await import("../src/lib/email-normalize.ts");
const { shouldForceDbCheck } = await import("../src/lib/session-revocation.ts");
const { USER_ROLE_LOCK_SQL } = await import("../src/lib/account-lifecycle.ts");
const { invalidateFeatureFlagCache } = await import("../src/lib/features.ts");
const {
  buildVerifyIdentifier,
  hashVerifyToken,
  verifyIdentifierPrefixFor,
  VERIFY_TTL_MS,
} = await import("../src/lib/notification-email-verify.ts");

// ── recording op log (writes only — reads are noise) ────────────────────────
// `inTx`: the op ran while a callback-form $transaction was open.
type Op = { op: string; args?: unknown; inTx?: boolean };
const ops: Op[] = [];
let txCalls = 0;
let openTxCallbacks = 0;
const rec = (op: string, args?: unknown) => { ops.push({ op, args, inTx: openTxCallbacks > 0 }); };
function opsOf(name: string): Op[] {
  return ops.filter((o) => o.op === name);
}

// ── in-memory user table (session-refresh's select shape + every field the
// four routes read; the findUnique stub HONORS `select` so a route that omits
// passwordHash never sees it — this is what lets the GET no-leakage pin hold).
type DbUser = {
  role: string;
  permissions: bigint;
  mediaServer: string | null;
  sessionsRevokedAt: Date | null;
  passwordChangedAt: Date | null;
  deactivatedAt: Date | null;
  email: string | null;
  name: string | null;
  passwordHash: string | null;
  notificationEmail: string | null;
  jellyfinUserId: string | null;
  notifyOnApproved: boolean;
  notifyOnAvailable: boolean;
  notifyOnDeclined: boolean;
  emailOnApproved: boolean;
  emailOnAvailable: boolean;
  emailOnDeclined: boolean;
  pushOnApproved: boolean;
  pushOnAvailable: boolean;
  pushOnDeclined: boolean;
  notifyOnIssue: boolean;
};
const usersById = new Map<string, DbUser>();
const sessionRows = new Set<string>();
// Users whose row holds a calendar feed token hash.
const calendarHashes = new Set<string>();

function project(row: DbUser, select?: Record<string, unknown>): Record<string, unknown> {
  if (!select) return { ...row };
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(select)) {
    if (select[k]) out[k] = (row as Record<string, unknown>)[k];
  }
  return out;
}

const userModel = {
  findUnique: async (args: { where: { id: string }; select?: Record<string, unknown> }) => {
    const u = usersById.get(args.where.id);
    return u ? project(u, args.select) : null;
  },
  update: async (args: { where: { id: string }; data: Record<string, unknown> }) => {
    rec("user.update", args);
    return {};
  },
  // Honours `where.id` existence: a scoped updateMany on a row that is gone
  // matches ZERO rows, and the routes must read that count (pinned below). A
  // `calendarTokenHash: { not: null }` scope matches only a row holding a feed
  // token, and a write of that column is kept so a later revoke can see it.
  updateMany: async (args: { where?: { id?: unknown; passwordHash?: string; calendarTokenHash?: { not?: null } }; data?: Record<string, unknown> }) => {
    rec("user.updateMany", args);
    const id = args.where?.id;
    if (typeof id === "string" && !usersById.has(id)) return { count: 0 };
    if (typeof id === "string" && args.where?.passwordHash !== undefined && usersById.get(id)!.passwordHash !== args.where.passwordHash) return { count: 0 };
    if (typeof id === "string" && args.where?.calendarTokenHash && !calendarHashes.has(id)) return { count: 0 };
    if (typeof id === "string" && args.data && "calendarTokenHash" in args.data) {
      if (args.data.calendarTokenHash == null) calendarHashes.delete(id);
      else calendarHashes.add(id);
    }
    return { count: 1 };
  },
};
shadowPrismaModel(prisma, "user", userModel);

// When a session's row was created (its sign-in) — the SSO step-up's recency
// check reads it. Absent ⇒ just now.
const sessionCreatedAt = new Map<string, Date>();
const sessionOwners = new Map<string, string>();
const authSessionModel = {
  findUnique: async (args: { where: { sessionId: string } }) =>
    sessionRows.has(args.where.sessionId)
      ? { id: `row-${args.where.sessionId}`, sessionId: args.where.sessionId, userId: sessionOwners.get(args.where.sessionId), createdAt: sessionCreatedAt.get(args.where.sessionId) ?? new Date() }
      : null,
  update: async () => ({}), // lastSeenAt fire-and-forget touch — no-op, unrecorded
  deleteMany: async (args: unknown) => {
    rec("authSession.deleteMany", args);
    return { count: 1 };
  },
};
shadowPrismaModel(prisma, "authSession", authSessionModel);

// The password route asks whether the account has a second factor (guardrail
// 6i). None of these accounts has one; the two-factor branch is pinned in
// tests/auth-passwords.test.mts.
shadowPrismaModel(prisma, "userTotp", { findUnique: async () => null });
shadowPrismaModel(prisma, "webAuthnCredential", { findMany: async () => [] });
shadowPrismaModel(prisma, "mfaRecoveryCode", { count: async () => 0 });

// Settings drive maintenanceGuard (maintenance keys), isNotificationEmailEnabled
// (EMAIL_KEYS), and the feature-flag read. Map-based like requests-route.test.mts.
const settings = new Map<string, string>();
shadowPrismaModel(prisma, "setting", {
  findUnique: async (args: { where: { key: string } }) => {
    const v = settings.get(args.where.key);
    return v === undefined ? null : { key: args.where.key, value: v };
  },
  findMany: async (args: { where: { key: { in: string[] } } }) =>
    args.where.key.in
      .filter((k) => settings.has(k))
      .map((k) => ({ key: k, value: settings.get(k) })),
});

// logAudit is void-fired (guardrail 26) — a no-op create keeps its floated
// promise from touching a real DB.
shadowPrismaModel(prisma, "auditLog", { create: async (a: unknown) => { rec("auditLog.create", a); return {}; } });

// notification-email verification-token writes + the confirm route's reads
// (an in-memory table the confirm tests seed directly).
type VerifyRow = { token: string; identifier: string; expires: Date };
let verifyTokens: VerifyRow[] = [];
// Simulates a confirm that lost the delete race (password change / second click).
let consumeMiss = false;
const verificationTokenModel = {
  findUnique: async (args: { where: { token: string } }) =>
    verifyTokens.find((r) => r.token === args.where.token) ?? null,
  delete: async (args: { where: { token: string } }) => {
    rec("verificationToken.delete", args);
    verifyTokens = verifyTokens.filter((r) => r.token !== args.where.token);
    return {};
  },
  deleteMany: async (args: { where?: { token?: string; identifier?: { startsWith?: string } } }) => {
    rec("verificationToken.deleteMany", args);
    if (consumeMiss) {
      consumeMiss = false;
      return { count: 0 };
    }
    const token = args.where?.token;
    const prefix = args.where?.identifier?.startsWith;
    const before = verifyTokens.length;
    verifyTokens = verifyTokens.filter((r) => {
      if (typeof token === "string" && r.token === token) return false;
      if (typeof prefix === "string" && r.identifier.startsWith(prefix)) return false;
      return true;
    });
    return { count: before - verifyTokens.length };
  },
  create: async (args: { data: Record<string, unknown> }) => {
    rec("verificationToken.create", args);
    return args.data;
  },
};
shadowPrismaModel(prisma, "verificationToken", verificationTokenModel);

// Models the OLD anonymize-on-delete code used to write. Self-delete now only
// deactivates (guardrail 33), so these are recorded no-ops that let the delete
// tests prove none of them is touched — above all the MediaServerUser link.
// Flip to make the plex Account delete fail (the auto-request opt-out's
// all-or-nothing pin).
let accountDeleteThrows = false;
const accountModel = {
  deleteMany: async (a: unknown) => {
    rec("account.deleteMany", a);
    if (accountDeleteThrows) throw new Error("account delete failed");
    return { count: 0 };
  },
};
const pushSubscriptionModel = { deleteMany: async (a: unknown) => { rec("pushSubscription.deleteMany", a); return { count: 0 }; } };
const discordLinkTokenModel = { deleteMany: async (a: unknown) => { rec("discordLinkToken.deleteMany", a); return { count: 0 }; } };
const discordMergeCodeModel = { deleteMany: async (a: unknown) => { rec("discordMergeCode.deleteMany", a); return { count: 0 }; } };
const mediaServerUserModel = { updateMany: async (a: unknown) => { rec("mediaServerUser.updateMany", a); return { count: 0 }; } };
shadowPrismaModel(prisma, "account", accountModel);
shadowPrismaModel(prisma, "pushSubscription", pushSubscriptionModel);
shadowPrismaModel(prisma, "discordLinkToken", discordLinkTokenModel);
shadowPrismaModel(prisma, "discordMergeCode", discordMergeCodeModel);
shadowPrismaModel(prisma, "mediaServerUser", mediaServerUserModel);

// $transaction: ARRAY form (the password update+deleteMany) → Promise.all; CALLBACK
// form (the self-delete deactivate) → run against a tx client carrying every model
// above + no-op raw executors (the ADMIN last-admin path is never exercised here
// — every delete test uses a USER-role target).
const txObj = {
  user: userModel,
  authSession: authSessionModel,
  // The notification-email route's pending-link replace (delete + create) runs
  // in a transaction behind a row lock on the user (`txRowLocks`).
  verificationToken: verificationTokenModel,
  account: accountModel,
  pushSubscription: pushSubscriptionModel,
  discordLinkToken: discordLinkTokenModel,
  discordMergeCode: discordMergeCodeModel,
  mediaServerUser: mediaServerUserModel,
  userTotp: { findUnique: async () => null },
  webAuthnCredential: { findMany: async () => [] },
  mfaRecoveryCode: { count: async () => 0 },
  // The advisory locks the deactivate tx takes, in order; `onTxLock` lands a
  // concurrent write while this request "waits" for one.
  $executeRawUnsafe: async (sql: string) => {
    txLocks.push(sql);
    onTxLock?.(sql);
    return 0;
  },
  // A row lock on the user, or the last-admin CAS (deactivateUserInTx): rows affected.
  $executeRaw: async (strings: TemplateStringsArray | { sql: string }, ...values: unknown[]) => {
    const sql = Array.isArray(strings) ? strings.join("?") : "";
    if (/^SELECT 1 FROM "User"/.test(sql)) txRowLocks.push({ sql, values });
    return txCasRows;
  },
};
// Runs at the top of a CALLBACK-form tx, before its first read — lets a test land
// a concurrent write "inside" the verifyPassword window.
let beforeTxCallback: (() => void) | null = null;
const txLocks: string[] = [];
const txRowLocks: Array<{ sql: string; values: unknown[] }> = [];
let onTxLock: ((sql: string) => void) | null = null;
let txCasRows = 1;
// The password change's foothold wipe takes the per-user push-registration
// lock (4620) in its batch.
shadowPrismaClientMethod(prisma, "$executeRaw", async () => 0);
shadowPrismaClientMethod(prisma, "$transaction", async (arg: unknown) => {
  txCalls++;
  if (!Array.isArray(arg) && beforeTxCallback) beforeTxCallback();
  if (Array.isArray(arg)) return Promise.all(arg);
  openTxCallbacks++;
  try {
    return await (arg as (tx: typeof txObj) => Promise<unknown>)(txObj);
  } finally {
    openTxCallbacks--;
  }
});

// ── the shared current-password fixture: scrypt ONCE, reused everywhere ──────
const CURRENT_PW = "current-password-abc123";
const CURRENT_PW_HASH = await hashPassword(CURRENT_PW);
const NEW_PW = "brand-new-password-xyz789"; // ≥12, ≠ current so the re-hash differs

// ── session mint (api-auth.test.mts idiom): real signed JWT + backing rows ───
let seq = 0;
async function mintSession(opts: {
  role?: string;
  provider?: string;
  passwordHash?: string | null;
  notificationEmail?: string | null;
  jellyfinUserId?: string | null;
  // A native (iOS) session: the never-reached deadline (guardrail 6c).
  native?: boolean;
} = {}): Promise<{ userId: string; sessionId: string; token: string }> {
  seq++;
  const userId = `user-${seq}`;
  const sessionId = `sess-${seq}`;
  usersById.set(userId, {
    role: opts.role ?? "USER",
    permissions: 0n, // unseeded ⇒ USER preset; claim mirrors ⇒ no rotation
    mediaServer: null,
    sessionsRevokedAt: null,
    passwordChangedAt: null,
    deactivatedAt: null,
    email: `user-${seq}@example.com`,
    name: `User ${seq}`,
    passwordHash: opts.passwordHash === undefined ? CURRENT_PW_HASH : opts.passwordHash,
    notificationEmail: opts.notificationEmail ?? null,
    jellyfinUserId: opts.jellyfinUserId ?? null,
    notifyOnApproved: true,
    notifyOnAvailable: false,
    notifyOnDeclined: true,
    emailOnApproved: false,
    emailOnAvailable: true,
    emailOnDeclined: false,
    pushOnApproved: true,
    pushOnAvailable: false,
    pushOnDeclined: true,
    notifyOnIssue: true,
  });
  sessionRows.add(sessionId);
  sessionOwners.set(sessionId, userId);
  const iat = Math.floor(Date.now() / 1000);
  const token = await signSessionJwt(
    {
      id: userId,
      role: opts.role ?? "USER",
      permissions: "0",
      provider: opts.provider ?? "credentials",
      sessionId,
      expiresAt: opts.native ? NEVER_EXPIRES_AT_SEC : iat + 86_400,
    },
    { expiresInSeconds: 7_200, iat },
  );
  return { userId, sessionId, token };
}

const COOKIE = getSessionCookieName();

// ── synthetic request scope (maintenanceGuard → authActive → cookies()) ──────
// The scope's cookies are EMPTY, so authActive() finds no session and the guard
// falls through to the (off) maintenance settings. All calls run inside it for
// uniformity even though only password/delete need it.
function inScope<T>(fn: () => Promise<T>): Promise<T> {
  const workStore = { route: "/profile-routes.test", forceStatic: false, dynamicShouldError: false };
  const reqHeaders = new Headers();
  const requestStore = {
    type: "request",
    phase: "render",
    headers: HeadersAdapter.seal(reqHeaders),
    cookies: RequestCookiesAdapter.seal(new RequestCookies(reqHeaders)),
    usedDynamic: false,
  };
  return workAsyncStorage.run(workStore, () => workUnitAsyncStorage.run(requestStore, fn));
}

function makeReq(
  path: string,
  init: { method: string; token?: string | null; body?: string },
): InstanceType<typeof NextRequest> {
  return new NextRequest(`http://localhost:3000${path}`, {
    method: init.method,
    headers: {
      ...(init.token ? { cookie: `${COOKIE}=${init.token}` } : {}),
      "content-type": "application/json",
    },
    ...(init.body !== undefined ? { body: init.body } : {}),
  });
}

// bodyOr: JSON.stringify a value, pass a raw string through, or omit entirely.
function bodyOr(value: unknown, raw?: string): string | undefined {
  if (raw !== undefined) return raw;
  if (value === undefined) return undefined;
  return JSON.stringify(value);
}

// Routes under test (imported AFTER every stub is in place).
const { peekRateLimit } = await import("../src/lib/rate-limit.ts");
const { PATCH: passwordPATCH } = await import("../src/app/api/profile/password/route.ts");
const { GET: notificationsGET, PATCH: notificationsPATCH } = await import("../src/app/api/profile/notifications/route.ts");
const { PATCH: localePATCH } = await import("../src/app/api/profile/locale/route.ts");
const { POST: notifEmailPOST } = await import("../src/app/api/profile/notification-email/route.ts");
const { DELETE: profileDELETE } = await import("../src/app/api/profile/route.ts");
const { PATCH: autoRequestPATCH } = await import("../src/app/api/profile/auto-request/route.ts");
const { GET: calendarGET, POST: calendarPOST, DELETE: calendarDELETE } = await import("../src/app/api/profile/calendar/route.ts");
const confirm = await import("../src/app/api/profile/notification-email/confirm/route.ts");

async function changePassword(token: string | null, body: unknown, raw?: string): Promise<Response> {
  const req = makeReq("/api/profile/password", { method: "PATCH", token, body: bodyOr(body, raw) });
  return inScope(() => passwordPATCH(req, undefined));
}
async function getNotifications(token: string | null): Promise<Response> {
  const req = makeReq("/api/profile/notifications", { method: "GET", token });
  return inScope(() => notificationsGET(req, undefined));
}
async function patchNotifications(token: string | null, body: unknown, raw?: string): Promise<Response> {
  const req = makeReq("/api/profile/notifications", { method: "PATCH", token, body: bodyOr(body, raw) });
  return inScope(() => notificationsPATCH(req, undefined));
}
async function postNotifEmail(token: string | null, body: unknown, raw?: string): Promise<Response> {
  const req = makeReq("/api/profile/notification-email", { method: "POST", token, body: bodyOr(body, raw) });
  return inScope(() => notifEmailPOST(req, undefined));
}
async function deleteProfile(token: string | null, body?: unknown, raw?: string): Promise<Response> {
  const req = makeReq("/api/profile", { method: "DELETE", token, body: bodyOr(body, raw) });
  return inScope(() => profileDELETE(req, undefined));
}

function passwordUpdateData(): Record<string, unknown> {
  return ((passwordWrites()[0] ?? opsOf("user.update")[0]).args as { data: Record<string, unknown> }).data;
}
// The password change's write: conditional on the hash it verified.
function passwordWrites(): Op[] {
  return opsOf("user.updateMany").filter((o) => "passwordHash" in (o.args as { data: Record<string, unknown> }).data);
}

beforeEach(() => {
  ops.length = 0;
  txCalls = 0;
  txLocks.length = 0;
  txRowLocks.length = 0;
  onTxLock = null;
  txCasRows = 1;
  fetchCalls.length = 0;
  fetchBodies.length = 0;
  warns.length = 0;
  errors.length = 0;
  settings.clear();
  usersById.clear();
  sessionRows.clear();
  sessionCreatedAt.clear();
  sessionOwners.clear();
  calendarHashes.clear();
  accountDeleteThrows = false;
  verifyTokens = [];
  invalidateFeatureFlagCache();
  fetchImpl = () => { throw new Error("unexpected fetch — this test's flow must be satisfied from stubs"); };
});

// ═══ PATCH /api/profile/password ════════════════════════════════════════════

test("password step-up is MANDATORY: a wrong, absent, or non-string current password is rejected with NO write", async () => {
  // The headline pin. All three shapes must fail closed — the iOS regression was
  // an unmatched step-up where an ABSENT current password slipped through.
  const wrong = await mintSession();
  const wrongRes = await changePassword(wrong.token, { currentPassword: "not-the-password", newPassword: NEW_PW });
  assert.equal(wrongRes.status, 400);
  assert.deepEqual(await wrongRes.json(), { error: "Invalid password" });

  const absent = await mintSession();
  // No currentPassword key at all (or an empty one) → refused before the verify.
  const absentRes = await changePassword(absent.token, { newPassword: NEW_PW });
  assert.equal(absentRes.status, 400);
  assert.deepEqual(await absentRes.json(), { error: "Your current password is required" });

  const wrongType = await mintSession();
  const typeRes = await changePassword(wrongType.token, { currentPassword: 12345, newPassword: NEW_PW });
  assert.equal(typeRes.status, 400);
  assert.deepEqual(await typeRes.json(), { error: "Invalid request" });

  // Not one of the three touched the DB write path.
  assert.equal(passwordWrites().length, 0, "a failed step-up must never write the new hash");
  assert.equal(opsOf("authSession.deleteMany").length, 0, "a failed step-up must never revoke sessions");
  assert.equal(txCalls, 0, "a failed step-up must never open the write transaction");
});

test("a missing or empty current password judges nothing: no guess spent, no failed-login audit row", async () => {
  const { userId, token } = await mintSession();
  for (const body of [{ newPassword: NEW_PW }, { currentPassword: "", newPassword: NEW_PW }]) {
    const res = await changePassword(token, body);
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: "Your current password is required" });
  }
  await new Promise((r) => setImmediate(r));
  assert.equal(peekRateLimit(`step-up-pw:${userId}`, 1, 15 * 60 * 1000), true, "the shared step-up guess budget is untouched");
  assert.equal(opsOf("auditLog.create").length, 0, "nothing was guessed, so nothing is audited");
  assert.equal(passwordWrites().length, 0);

  // A WRONG password is still a guess: charged and audited.
  const wrong = await changePassword(token, { currentPassword: "not-the-password", newPassword: NEW_PW });
  assert.equal(wrong.status, 400);
  await new Promise((r) => setImmediate(r));
  assert.equal(peekRateLimit(`step-up-pw:${userId}`, 1, 15 * 60 * 1000), false);
  assert.equal(opsOf("auditLog.create").length, 1);
});

test("password change with the CORRECT current password re-hashes, stamps the invalidation cutoffs, revokes every session, and force-revalidates the user", async () => {
  // The session-invalidation contract: passwordChangedAt = sessionsRevokedAt = now
  // (the session-refresh cutoffs), the AuthSession rows deleted, and the in-memory
  // force-revalidate mark set — together these log out every OTHER device.
  const { userId, token } = await mintSession();
  const before = Date.now();
  const res = await changePassword(token, { currentPassword: CURRENT_PW, newPassword: NEW_PW });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, requiresRelogin: true });

  const data = passwordUpdateData();
  assert.ok(typeof data.passwordHash === "string" && data.passwordHash !== CURRENT_PW_HASH, "a fresh hash must be written");
  assert.equal(await verifyPassword(NEW_PW, data.passwordHash as string), true, "the stored hash must verify the NEW password");
  assert.equal(await verifyPassword(CURRENT_PW, data.passwordHash as string), false, "the old password must no longer verify");

  const changedAt = data.passwordChangedAt as Date;
  const revokedAt = data.sessionsRevokedAt as Date;
  assert.ok(changedAt instanceof Date && revokedAt instanceof Date, "both invalidation cutoffs must be stamped");
  assert.ok(changedAt.getTime() >= before && changedAt.getTime() <= Date.now(), "passwordChangedAt must be ~now");
  assert.equal(changedAt.getTime(), revokedAt.getTime(), "both cutoffs are stamped from the same instant");
  assert.equal(data.calendarTokenHash, null, "a password change revokes the calendar feed URL");
  assert.equal(data.calendarTokenCreatedAt, null);

  // Every device session removed, and the caller marked force-revalidate so the
  // dbCheckedAt fast-path window closes immediately on the issuing replica.
  const del = opsOf("authSession.deleteMany")[0].args as { where: { userId: string } };
  assert.equal(del.where.userId, userId, "all of the user's AuthSession rows are deleted");
  assert.equal(shouldForceDbCheck(userId, "any-session"), true, "invalidateUserSession must mark the user force-revalidate");

  // Guardrail 6g: what a session holder could have planted goes with the
  // sessions — push registrations and pending Discord link/merge codes.
  for (const op of ["pushSubscription.deleteMany", "discordLinkToken.deleteMany", "discordMergeCode.deleteMany"]) {
    const calls = opsOf(op);
    assert.equal(calls.length, 1, `${op} runs with the password change`);
    assert.deepEqual(calls[0].args, { where: { userId } });
  }
});

test("a password changed while this request was in flight is never overwritten: refused, nothing written or revoked", async () => {
  const { userId, token } = await mintSession();
  beforeTxCallback = () => { usersById.get(userId)!.passwordHash = "the-owners-new-hash"; };
  try {
    const res = await changePassword(token, { currentPassword: CURRENT_PW, newPassword: NEW_PW });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: "Invalid password" });
  } finally {
    beforeTxCallback = null;
  }
  assert.equal(opsOf("user.update").length, 0, "no unconditional write");
  assert.equal(opsOf("authSession.deleteMany").length, 0);
  assert.equal(opsOf("pushSubscription.deleteMany").length, 0);
});

test("new-password validation rejects a missing, too-short, or too-long password before any DB read", async () => {
  const { token } = await mintSession();

  const missing = await changePassword(token, { currentPassword: CURRENT_PW });
  assert.equal(missing.status, 400);
  assert.deepEqual(await missing.json(), { error: "New password is required" });

  const shortPw = await mintSession();
  const short = await changePassword(shortPw.token, { currentPassword: CURRENT_PW, newPassword: "short" });
  assert.equal(short.status, 400);
  assert.deepEqual(await short.json(), { error: "New password must be at least 12 characters" });

  const longPw = await mintSession();
  const long = await changePassword(longPw.token, { currentPassword: CURRENT_PW, newPassword: "x".repeat(1025) });
  assert.equal(long.status, 400);
  assert.deepEqual(await long.json(), { error: "New password must be at most 1024 characters" });

  // These guards precede the passwordHash read, so the step-up never even runs.
  assert.equal(passwordWrites().length, 0);
  assert.equal(txCalls, 0);
});

test("an SSO account (no local passwordHash) cannot set a shadow local password — 403, no write", async () => {
  // Allowing this would create a local credential that bypasses the IdP entirely.
  const { token } = await mintSession({ provider: "jellyfin", passwordHash: null });
  const res = await changePassword(token, { currentPassword: "anything", newPassword: NEW_PW });
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), {
    error: "Local passwords are not available for SSO accounts. Sign in with your provider.",
  });
  assert.equal(passwordWrites().length, 0);
  assert.equal(txCalls, 0);
});

test("password route caps the request body (guardrail 30): an oversized body is 413'd, never parsed", async () => {
  const { token } = await mintSession();
  const huge = JSON.stringify({ currentPassword: CURRENT_PW, newPassword: "x".repeat(20_000) });
  const res = await changePassword(token, undefined, huge);
  assert.equal(res.status, 413);
  assert.deepEqual(await res.json(), { error: "Request body too large (max 16KB)" });
  assert.equal(passwordWrites().length, 0);
});

test("password route rate-limits repeated attempts per user (6th within the window → 429)", async () => {
  const { token } = await mintSession();
  // The first five calls consume the 5/15min bucket (each fails fast at body
  // validation); the sixth is refused before any work.
  for (let i = 0; i < 5; i++) {
    const r = await changePassword(token, {});
    assert.equal(r.status, 400, "each in-budget attempt reaches ordinary validation");
  }
  const sixth = await changePassword(token, { currentPassword: CURRENT_PW, newPassword: NEW_PW });
  assert.equal(sixth.status, 429);
  // tooManyRequests(): the 15-minute wait is machine-readable, not only prose.
  assert.equal(sixth.headers.get("retry-after"), "900");
  assert.deepEqual(await sixth.json(), {
    error: "Too many attempts — please wait 15 minutes before trying again.",
  });
  assert.equal(passwordWrites().length, 0, "the throttled attempt never reaches the write");
});

// ═══ GET / PATCH /api/profile/notifications ═════════════════════════════════

test("GET notifications returns exactly the preference columns + emailEnabled — no passwordHash or login email leaks", async () => {
  const { token } = await mintSession(); // mint seeds a distinct value per pref
  const res = await getNotifications(token);
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.deepEqual(body, {
    notifyOnApproved: true, notifyOnAvailable: false, notifyOnDeclined: true,
    emailOnApproved: false, emailOnAvailable: true, emailOnDeclined: false,
    pushOnApproved: true, pushOnAvailable: false, pushOnDeclined: true,
    notifyOnIssue: true, notificationEmail: null,
    emailEnabled: false, // unconfigured transport ⇒ the channel can never send
  });
  assert.ok(!("passwordHash" in body), "the select must never surface the password hash");
  assert.ok(!("email" in body), "the login email is not part of the notification-prefs projection");
});

test("GET notifications' emailEnabled mirrors the send gate: true once a transport is configured", async () => {
  // The field exists so a native client can hide its email-preference section
  // when the channel can never send; it must track isNotificationEmailEnabled()
  // exactly (the =false case is pinned in the leakage test above).
  settings.set("enableUserEmails", "true");
  settings.set("emailBackend", "resend");
  settings.set("resendApiKey", "re_test_key");
  const { token } = await mintSession();
  const res = await getNotifications(token);
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.emailEnabled, true, "a configured transport must flip emailEnabled on");
  assert.equal(body.notifyOnApproved, true, "the preference columns still come through");
  assert.ok(!("passwordHash" in body));
});

test("PATCH notifications writes ONLY the boolean preference columns present; non-boolean and unknown keys are ignored", async () => {
  const { token } = await mintSession();
  const res = await patchNotifications(token, {
    notifyOnApproved: false,
    emailOnAvailable: true,
    pushOnDeclined: false,
    notifyOnIssue: true,
    notifyOnDeclined: "yes",       // non-boolean → ignored
    emailOnApproved: 1,            // non-boolean → ignored
    somethingElse: true,          // unknown column → ignored
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  const data = (opsOf("user.update")[0].args as { data: Record<string, unknown> }).data;
  assert.deepEqual(data, {
    notifyOnApproved: false,
    emailOnAvailable: true,
    pushOnDeclined: false,
    notifyOnIssue: true,
  });
});

test("PATCH notifications with no valid boolean fields writes nothing and 400s", async () => {
  const { token } = await mintSession();
  const res = await patchNotifications(token, { notifyOnApproved: "true", bogus: 1 });
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: "No valid fields provided" });
  assert.equal(opsOf("user.update").length, 0);
});

test("PATCH notifications refuses a notificationEmail from a non-Jellyfin sign-in (provider-owned) with 403, no write", async () => {
  const { token } = await mintSession({ provider: "credentials" });
  const res = await patchNotifications(token, { notificationEmail: "attacker@evil.example" });
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: "notificationEmail is read-only for this sign-in method" });
  assert.equal(opsOf("user.update").length, 0);
});

// Clearing the stored address silences every notification and security email
// to it, so it takes the same step-up as binding one (guardrail 6g).
test("PATCH notifications clearing a STORED address needs the step-up from a web session: a stale SSO sign-in is refused, nothing written", async () => {
  const { sessionId, token } = await mintSession({ provider: "jellyfin", passwordHash: null, notificationEmail: "me@example.com" });
  sessionCreatedAt.set(sessionId, new Date(Date.now() - 6 * 60_000));
  for (const value of [null, ""]) {
    const res = await patchNotifications(token, { notificationEmail: value, notifyOnApproved: false });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error, "session-too-old");
  }
  assert.equal(opsOf("user.update").length, 0);
  assert.equal(opsOf("auditLog.create").length, 0);
});

test("PATCH notifications clearing a stored address passes on a fresh sign-in", async () => {
  const { token } = await mintSession({ provider: "jellyfin", passwordHash: null, notificationEmail: "me@example.com" });
  const res = await patchNotifications(token, { notificationEmail: null });
  assert.equal(res.status, 200);
  const update = opsOf("user.update")[0].args as { data: { notificationEmail: string | null } };
  assert.equal(update.data.notificationEmail, null);
});

test("PATCH notifications clearing a stored address mails the REMOVED address, after the write", async () => {
  settings.set("enableUserEmails", "true");
  settings.set("emailBackend", "resend");
  settings.set("resendApiKey", "re_test_key");
  settings.set("resendFrom", "Summonarr <noreply@example.com>");
  fetchImpl = () => new Response(JSON.stringify({ id: "email_1" }), { status: 200 });
  const { token } = await mintSession({ provider: "jellyfin", passwordHash: null, notificationEmail: "me@example.com" });
  const res = await patchNotifications(token, { notificationEmail: null });
  assert.equal(res.status, 200);
  for (let i = 0; i < 50 && fetchCalls.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
  const sent = fetchCalls.findIndex((u) => u.hostname === "api.resend.com");
  assert.ok(sent >= 0, "the notice is sent");
  assert.match(fetchBodies[sent], /me@example\.com/, "to the address that was removed");
});

test("PATCH notifications clearing from a NATIVE session needs no step-up (the shipped app has no prompt)", async () => {
  const { sessionId, token } = await mintSession({ provider: "jellyfin", passwordHash: null, notificationEmail: "me@example.com", native: true });
  sessionCreatedAt.set(sessionId, new Date(Date.now() - 30 * 24 * 3600 * 1000));
  const req = new NextRequest("http://localhost:3000/api/profile/notifications", {
    method: "PATCH",
    headers: { authorization: `Bearer ${token}`, "x-summonarr-client": "ios", "content-type": "application/json" },
    body: JSON.stringify({ notificationEmail: null }),
  });
  const res = await inScope(() => notificationsPATCH(req, undefined));
  assert.equal(res.status, 200);
  assert.equal(opsOf("user.update").length, 1);
});

test("PATCH notifications sending null for an account with NO stored address is a no-op that needs no step-up", async () => {
  // The iOS client PATCHes the whole prefs object back, null address included.
  const { sessionId, token } = await mintSession({ provider: "jellyfin", passwordHash: null });
  sessionCreatedAt.set(sessionId, new Date(Date.now() - 6 * 60_000));
  const res = await patchNotifications(token, { notificationEmail: null, notifyOnApproved: false });
  assert.equal(res.status, 200);
  assert.equal(opsOf("user.update").length, 1);
});

// ═══ POST /api/profile/notification-email ═══════════════════════════════════

test("notification-email verification is Jellyfin-only: a non-Jellyfin caller gets 403, no token stored, no send", async () => {
  const { token } = await mintSession({ provider: "credentials" });
  const res = await postNotifEmail(token, { email: "notify@example.com" });
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: "notificationEmail is read-only for this sign-in method" });
  assert.equal(opsOf("verificationToken.create").length, 0);
  assert.equal(fetchCalls.length, 0);
});

test("notification-email validates the address and requires a configured transport before storing anything", async () => {
  const bad = await mintSession({ provider: "jellyfin", passwordHash: null });
  const invalid = await postNotifEmail(bad.token, { email: "not-an-email" });
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { error: "Invalid email address" });

  // Valid address, but no email transport configured (feature default-on but the
  // send master switch/backend are absent) → the enabled gate 400s before storing.
  const unconfigured = await mintSession({ provider: "jellyfin", passwordHash: null });
  const res = await postNotifEmail(unconfigured.token, { email: "notify@example.com" });
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: "Email notifications aren't configured on this server." });

  assert.equal(opsOf("verificationToken.create").length, 0, "nothing is persisted until validation + config pass");
  assert.equal(fetchCalls.length, 0);
});

test("notification-email happy path stores a PENDING (unverified) hashed token and reaches the verification send", async () => {
  // Configure a Resend transport so isNotificationEmailEnabled() is true and the
  // send goes out. The address is bound only after the mailed link is confirmed —
  // here we pin the pending-token write + that the send was actually attempted.
  settings.set("enableUserEmails", "true");
  settings.set("emailBackend", "resend");
  settings.set("resendApiKey", "re_test_key");
  settings.set("resendFrom", "Summonarr <noreply@example.com>");
  fetchImpl = () => new Response(JSON.stringify({ id: "email_123" }), { status: 200 });

  const { userId, token } = await mintSession({ provider: "jellyfin", passwordHash: null });
  const before = Date.now();
  const res = await postNotifEmail(token, { email: "Notify@Example.com" });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, email: normalizeEmail("Notify@Example.com") });

  // Prior pending verifications for this user are cleared first (one active link).
  const del = opsOf("verificationToken.deleteMany")[0].args as { where: { identifier: { startsWith: string } } };
  assert.equal(del.where.identifier.startsWith, verifyIdentifierPrefixFor(userId));

  // The stored row binds THIS user + the normalized candidate, holds only a HASH
  // (never the raw token), and expires on the verify TTL — i.e. pending/unverified.
  const created = (opsOf("verificationToken.create")[0].args as { data: { identifier: string; token: string; expires: Date } }).data;
  assert.equal(created.identifier, buildVerifyIdentifier(userId, normalizeEmail("Notify@Example.com")));
  assert.match(created.token, /^[0-9a-f]{64}$/, "the persisted token is a sha256 hash, not the raw link token");
  const ttl = created.expires.getTime() - before;
  assert.ok(ttl > VERIFY_TTL_MS - 5_000 && ttl <= VERIFY_TTL_MS + 1_000, `expiry must ride the verify TTL (got ${ttl}ms)`);

  // The send was reached — exactly one call, to the Resend API host.
  assert.equal(fetchCalls.length, 1, "the verification email must be sent");
  assert.equal(fetchCalls[0].hostname, "api.resend.com");
  assert.deepEqual(errors, []);
});

test("notification-email replaces the pending link in ONE transaction behind a lock on the user's row, so two racing requests leave one live link", async () => {
  settings.set("enableUserEmails", "true");
  settings.set("emailBackend", "resend");
  settings.set("resendApiKey", "re_test_key");
  settings.set("resendFrom", "Summonarr <noreply@example.com>");
  fetchImpl = () => new Response(JSON.stringify({ id: "email_123" }), { status: 200 });
  const { userId, token } = await mintSession({ provider: "jellyfin", passwordHash: null });
  assert.equal((await postNotifEmail(token, { email: "notify@example.com" })).status, 200);
  const del = opsOf("verificationToken.deleteMany");
  const created = opsOf("verificationToken.create");
  assert.equal(del.length, 1);
  assert.equal(created.length, 1);
  assert.ok(del[0].inTx && created[0].inTx, "the clear and the store commit together");
  assert.equal(txRowLocks.length, 1, "the transaction locks the user's row first");
  assert.match(txRowLocks[0].sql, /FROM "User" WHERE "id" = \? FOR NO KEY UPDATE/);
  assert.deepEqual(txRowLocks[0].values, [userId]);
});

// A sign-out or password change can commit between a request's auth check and its
// write: what the request would plant must not land after that wipe (6g).
const signedOutMeanwhile: Array<[string, (userId: string, sessionId: string) => void]> = [
  ["its session row is gone", (_userId, sessionId) => { sessionRows.delete(sessionId); }],
  ["the account's cutoff moved past it", (userId) => { usersById.get(userId)!.sessionsRevokedAt = new Date(Date.now() + 1_000); }],
];
for (const [how, signOut] of signedOutMeanwhile) {
  test(`a session signed out while the request runs plants no pending email and no calendar feed — ${how}`, async () => {
    settings.set("enableUserEmails", "true");
    settings.set("emailBackend", "resend");
    settings.set("resendApiKey", "re_test_key");
    settings.set("resendFrom", "Summonarr <noreply@example.com>");
    fetchImpl = () => new Response(JSON.stringify({ id: "email_123" }), { status: 200 });
    for (const call of [
      (token: string) => postNotifEmail(token, { email: "hijacker@example.com" }),
      (token: string) => calendar("POST", token),
    ]) {
      const { userId, sessionId, token } = await mintSession({ provider: "jellyfin", passwordHash: null });
      beforeTxCallback = () => signOut(userId, sessionId);
      try {
        const res = await call(token);
        assert.equal(res.status, 401);
      } finally {
        beforeTxCallback = null;
      }
    }
    assert.equal(opsOf("verificationToken.create").length, 0);
    assert.equal(opsOf("verificationToken.deleteMany").length, 0);
    assert.equal(calendarHashes.size, 0);
    assert.equal(fetchCalls.length, 0, "no mail is sent");
  });
}

test("notification-email: the pending token is persisted even when the send fails (502) — store precedes send", async () => {
  settings.set("enableUserEmails", "true");
  settings.set("emailBackend", "resend");
  settings.set("resendApiKey", "re_test_key");
  fetchImpl = () => { throw new Error("resend unreachable"); };

  const { userId, token } = await mintSession({ provider: "jellyfin", passwordHash: null });
  const res = await postNotifEmail(token, { email: "notify@example.com" });
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { error: "Couldn't send the verification email — contact the server owner." });

  // The deleteMany + create ran BEFORE the failing send.
  assert.equal(opsOf("verificationToken.create").length, 1);
  const created = (opsOf("verificationToken.create")[0].args as { data: { identifier: string } }).data;
  assert.equal(created.identifier, buildVerifyIdentifier(userId, "notify@example.com"));
  assert.ok(errors.some((e) => e.includes("[notif-email] verification send failed")), "the send failure is logged");
});

test("notification-email rate-limits verification sends (4th within the window → 429)", async () => {
  settings.set("enableUserEmails", "true");
  settings.set("emailBackend", "resend");
  settings.set("resendApiKey", "re_test_key");
  fetchImpl = () => new Response(JSON.stringify({ id: "ok" }), { status: 200 });

  const { token } = await mintSession({ provider: "jellyfin", passwordHash: null });
  for (let i = 0; i < 3; i++) {
    const r = await postNotifEmail(token, { email: "notify@example.com" });
    assert.equal(r.status, 200, "the first three sends are within budget");
  }
  const fourth = await postNotifEmail(token, { email: "notify@example.com" });
  assert.equal(fourth.status, 429);
  assert.deepEqual(await fourth.json(), { error: "Too many verification emails — try again later." });
  assert.equal(fourth.headers.get("retry-after"), "900");
});

test("notification-email: a rejected address or an unconfigured server spends none of the three sends", async () => {
  const { token } = await mintSession({ provider: "jellyfin", passwordHash: null });

  // No transport yet: every refusal is a 400 and costs nothing.
  for (let i = 0; i < 3; i++) {
    const r = await postNotifEmail(token, { email: "notify@example.com" });
    assert.equal(r.status, 400, `unconfigured ${i + 1}`);
  }

  settings.set("enableUserEmails", "true");
  settings.set("emailBackend", "resend");
  settings.set("resendApiKey", "re_test_key");
  fetchImpl = () => new Response(JSON.stringify({ id: "ok" }), { status: 200 });

  // Typos: 400s that cost nothing either.
  for (const email of ["not-an-email", "a@b", "two words@example.com"]) {
    const r = await postNotifEmail(token, { email });
    assert.equal(r.status, 400, email);
  }
  // The whole budget is still there.
  for (let i = 0; i < 3; i++) {
    const r = await postNotifEmail(token, { email: "notify@example.com" });
    assert.equal(r.status, 200, `send ${i + 1} is within budget`);
  }
  assert.equal((await postNotifEmail(token, { email: "notify@example.com" })).status, 429);
});

// ═══ DELETE /api/profile (self-delete) ══════════════════════════════════════

test("self-delete step-up is MANDATORY for a local account: a wrong or absent password is rejected with NO deactivation", async () => {
  // The delete counterpart of the password step-up — it locks the user out of
  // their own account, so it demands the current password too (the iOS
  // regression touched this path).
  const wrong = await mintSession();
  const wrongRes = await deleteProfile(wrong.token, { password: "not-the-password" });
  assert.equal(wrongRes.status, 400);
  assert.deepEqual(await wrongRes.json(), { error: "Invalid password" });

  const absent = await mintSession();
  const absentRes = await deleteProfile(absent.token); // no body at all
  assert.equal(absentRes.status, 400);
  assert.deepEqual(await absentRes.json(), { error: "Password is required to delete your account" });

  assert.equal(txCalls, 0, "a failed step-up must never open the deactivation tx");
  assert.equal(opsOf("user.update").length, 0, "the account must not be disabled");
  assert.equal(opsOf("authSession.deleteMany").length, 0, "no sessions may be revoked on a failed step-up");
});

test("self-delete with the CORRECT password DISABLES the row (no scrub) and force-revalidates the user", async () => {
  const { userId, token } = await mintSession();
  const before = Date.now();
  const res = await deleteProfile(token, { password: CURRENT_PW });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });

  assert.equal(txCalls, 1, "the deactivation runs inside one transaction");
  // EXACTLY the two lifecycle stamps — self-delete blocks sign-in, it does not
  // erase. deepEqual is the pin: re-adding a scrub field here would make the
  // user-facing "close account" action silently destroy data an admin can no
  // longer restore (the irreversible scrub is /api/admin/users/[id]/purge).
  const data = passwordUpdateData();
  assert.deepEqual(Object.keys(data).sort(), ["deactivatedAt", "sessionsRevokedAt"]);
  assert.ok((data.deactivatedAt as Date) instanceof Date, "the row is marked deactivated");
  assert.ok((data.sessionsRevokedAt as Date).getTime() >= before, "every existing JWT is cut off");
  // Device sessions are dropped, but the identity survives intact…
  assert.equal(opsOf("authSession.deleteMany").length, 1);
  assert.equal(opsOf("account.deleteMany").length, 0, "OAuth rows survive — an admin can re-enable the account");
  // …and above all the play-history link is untouched, so watches the user racks
  // up after closing the account are still attributed to them.
  assert.equal(opsOf("mediaServerUser.updateMany").length, 0, "the MediaServerUser link must NOT be severed");
  assert.equal(shouldForceDbCheck(userId, "any-session"), true, "invalidateUserSession must mark the user force-revalidate");
});

test("self-delete SKIPS the password step-up for an SSO account (session is the proof) and disables directly", async () => {
  const { token } = await mintSession({ provider: "jellyfin", passwordHash: null });
  const res = await deleteProfile(token); // no password supplied — and none required
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(txCalls, 1, "an SSO delete still runs the deactivation");
  assert.deepEqual(Object.keys(passwordUpdateData()).sort(), ["deactivatedAt", "sessionsRevokedAt"]);
});

test("self-delete on an SSO account from a WEB session needs a RECENT sign-in: a stale session is refused 401 session-too-old and disables nothing", async () => {
  const { sessionId, token } = await mintSession({ provider: "jellyfin", passwordHash: null });
  sessionCreatedAt.set(sessionId, new Date(Date.now() - 10 * 60 * 1000)); // signed in 10 minutes ago
  const res = await deleteProfile(token);
  assert.equal(res.status, 401);
  const body = (await res.json()) as { error: string; message: string };
  assert.equal(body.error, "session-too-old");
  assert.match(body.message, /sign in again/);
  assert.equal(txCalls, 0, "a stale session must never open the deactivation tx");
  assert.equal(opsOf("user.update").length, 0);
  assert.equal(opsOf("authSession.deleteMany").length, 0);
});

test("self-delete on an SSO account from a NATIVE session needs no recent sign-in (the shipped app has no prompt)", async () => {
  const { sessionId, token } = await mintSession({ provider: "plex", passwordHash: null, native: true });
  sessionCreatedAt.set(sessionId, new Date(Date.now() - 30 * 24 * 3600 * 1000));
  // The app's transport: a never-expiring token is a bearer token (guardrail 6h).
  const req = new NextRequest("http://localhost:3000/api/profile", {
    method: "DELETE",
    headers: { authorization: `Bearer ${token}`, "x-summonarr-client": "ios" },
  });
  const res = await inScope(() => profileDELETE(req, undefined));
  assert.equal(res.status, 200);
  assert.equal(txCalls, 1);
});

test("self-delete attempts on an SSO account spend the same per-account budget as a password account's", async () => {
  const { sessionId, token } = await mintSession({ provider: "jellyfin", passwordHash: null });
  sessionCreatedAt.set(sessionId, new Date(Date.now() - 10 * 60 * 1000));
  for (let i = 0; i < 5; i++) assert.equal((await deleteProfile(token)).status, 401, `attempt ${i + 1}`);
  assert.equal((await deleteProfile(token)).status, 429);
});

test("self-delete racing an admin removal writes NO self-delete audit row when the in-tx re-read finds the row already disabled", async () => {
  const { userId, token } = await mintSession({ provider: "jellyfin", passwordHash: null });
  // The admin's deactivate commits after the handler's first read but before its tx.
  beforeTxCallback = () => { usersById.get(userId)!.deactivatedAt = new Date(); };
  try {
    const res = await deleteProfile(token);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
  } finally {
    beforeTxCallback = null;
  }
  await new Promise((r) => setImmediate(r)); // let a void-fired logAudit land, if any
  assert.equal(opsOf("user.update").length, 0, "the already-disabled row must not be re-deactivated");
  assert.equal(
    opsOf("auditLog.create").filter((o) => JSON.stringify(o.args).includes("self-delete")).length,
    0,
    "a self-delete that changed nothing must not be audited as one",
  );
});

test("self-delete takes lock 42 BEFORE its role re-read, so a promotion committing meanwhile still meets the last-admin check", async () => {
  const { userId, token } = await mintSession({ provider: "jellyfin", passwordHash: null });
  // The promotion holds lock 42 while it commits; this request reads only after.
  onTxLock = (sql) => { if (sql === USER_ROLE_LOCK_SQL) usersById.get(userId)!.role = "ADMIN"; };
  txCasRows = 0; // no other active admin
  const res = await deleteProfile(token);
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: "You are the last admin. Promote another user to admin before deleting your account." });
  assert.equal(txLocks[0], USER_ROLE_LOCK_SQL, "the lock is the transaction's first statement");
  assert.equal(opsOf("user.update").length, 0, "the last admin is not disabled");
  assert.equal(opsOf("authSession.deleteMany").length, 0);
});

test("a self-delete that DID disable the row still writes its USER_DEACTIVATE audit", async () => {
  const { token } = await mintSession({ provider: "jellyfin", passwordHash: null });
  assert.equal((await deleteProfile(token)).status, 200);
  await new Promise((r) => setImmediate(r));
  assert.equal(
    opsOf("auditLog.create").filter((o) => JSON.stringify(o.args).includes("self-delete")).length,
    1,
  );
});

// ═══ shared: every profile route requires an authenticated session ══════════

test("all four profile routes reject an unauthenticated request with 401 (withAuth), handler body never runs", async () => {
  const password = await changePassword(null, { currentPassword: CURRENT_PW, newPassword: NEW_PW });
  assert.equal(password.status, 401);
  assert.deepEqual(await password.json(), { error: "Unauthorized" });

  const notifGet = await getNotifications(null);
  assert.equal(notifGet.status, 401);

  const notifPatch = await patchNotifications(null, { notifyOnApproved: true });
  assert.equal(notifPatch.status, 401);

  const notifEmail = await postNotifEmail(null, { email: "notify@example.com" });
  assert.equal(notifEmail.status, 401);

  const del = await deleteProfile(null, { password: CURRENT_PW });
  assert.equal(del.status, 401);

  // Nothing authenticated ⇒ nothing written or sent by any of them.
  assert.equal(ops.length, 0);
  assert.equal(txCalls, 0);
  assert.equal(fetchCalls.length, 0);
});


// ── PATCH /api/profile/locale ───────────────────────────────────────────────
// The stored language is what emails / push / Discord DMs are written in, so
// it must only ever hold a supported locale, and only for the caller.

async function patchLocale(token: string | null, body: unknown): Promise<Response> {
  const req = makeReq("/api/profile/locale", { method: "PATCH", token, body: bodyOr(body) });
  return inScope(() => localePATCH(req, undefined));
}

test("locale PATCH stores a supported locale on the caller's own row", async () => {
  const { userId, token } = await mintSession();
  const res = await patchLocale(token, { locale: "es" });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { locale: "es" });
  const [up] = opsOf("user.update").map((o) => o.args as { where: { id: string }; data: Record<string, unknown> });
  assert.deepEqual(up, { where: { id: userId }, data: { locale: "es" } });
});

test("locale PATCH refuses an unsupported or malformed locale and writes nothing", async () => {
  const { token } = await mintSession();
  for (const body of [{ locale: "ru" }, { locale: "ES" }, { locale: 1 }, {}]) {
    const res = await patchLocale(token, body);
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  assert.equal(opsOf("user.update").length, 0);
});

test("locale PATCH needs a session", async () => {
  const res = await patchLocale(null, { locale: "es" });
  assert.equal(res.status, 401);
  assert.equal(opsOf("user.update").length, 0);
});

// ── PATCH /api/profile/auto-request ─────────────────────────────────────────
// The ONLY writer of User.plexWatchlistOptInAt — the consent the server-token
// Plex watchlist path requires (guardrail 34b). Turning the toggle ON stamps it;
// turning it OFF clears it (null, not left alone) AND drops the stored plex.tv
// token, which exists only to read the watchlist. Without these pins the stamp
// could be dropped (nobody can ever consent without auto-enroll) or the clear
// turned into `undefined` (opting out keeps consent) with every suite green.

async function patchAutoRequest(token: string | null, body: unknown, raw?: string): Promise<Response> {
  const req = makeReq("/api/profile/auto-request", { method: "PATCH", token, body: bodyOr(body, raw) });
  return inScope(() => autoRequestPATCH(req, undefined));
}

test("auto-request PATCH true stamps plexWatchlistOptInAt (consent) on the caller's own row and keeps the token", async () => {
  const { userId, token } = await mintSession();
  const before = Date.now();
  const res = await patchAutoRequest(token, { plexWatchlist: true });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { plexWatchlist: true });
  const updates = opsOf("user.update").map((o) => o.args as { where: { id: string }; data: Record<string, unknown> });
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0].where, { id: userId });
  assert.deepEqual(Object.keys(updates[0].data).sort(), ["plexWatchlistAutoRequest", "plexWatchlistOptInAt"]);
  assert.equal(updates[0].data.plexWatchlistAutoRequest, true);
  const stamp = updates[0].data.plexWatchlistOptInAt;
  assert.ok(stamp instanceof Date, "consent is a timestamp, not a flag");
  assert.ok(stamp.getTime() >= before && stamp.getTime() <= Date.now());
  assert.equal(opsOf("account.deleteMany").length, 0, "opting in never touches the stored token");
});

test("auto-request PATCH false clears the consent stamp to NULL and deletes the caller's plex Account row", async () => {
  const { userId, token } = await mintSession();
  const res = await patchAutoRequest(token, { plexWatchlist: false });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { plexWatchlist: false });
  const [up] = opsOf("user.update").map((o) => o.args as { where: { id: string }; data: Record<string, unknown> });
  assert.deepEqual(up, {
    where: { id: userId },
    // `null`, never `undefined`: an omitted field would leave a stale stamp that
    // auto-enroll (or re-enabling the toggle from the iOS app) honours.
    data: { plexWatchlistAutoRequest: false, plexWatchlistOptInAt: null },
  });
  assert.ok("plexWatchlistOptInAt" in up.data && up.data.plexWatchlistOptInAt === null);
  const deletes = opsOf("account.deleteMany").map((o) => o.args);
  assert.deepEqual(deletes, [{ where: { userId, provider: "plex" } }], "the plex.tv token does not outlive its purpose");
  assert.equal(txCalls, 1);
  assert.ok(
    opsOf("user.update")[0].inTx && opsOf("account.deleteMany")[0].inTx,
    "the opt-out and the token delete commit together in one transaction",
  );
});

test("auto-request opt-out whose token delete fails answers no success and audits nothing (the opt-out rolls back with it)", async () => {
  const { token } = await mintSession();
  accountDeleteThrows = true;
  await assert.rejects(patchAutoRequest(token, { plexWatchlist: false }), /account delete failed/);
  assert.equal(txCalls, 1);
  assert.ok(opsOf("user.update")[0].inTx, "the opt-out write was inside the transaction the failure rolls back");
  await settleAudits();
  assert.equal(opsOf("auditLog.create").length, 0, "no trail for a credential delete that did not happen");
});

test("auto-request PATCH refuses a non-boolean (400) or an unauthenticated caller (401) and writes nothing", async () => {
  const { token } = await mintSession();
  for (const body of [{ plexWatchlist: "true" }, { plexWatchlist: 1 }, {}]) {
    const res = await patchAutoRequest(token, body);
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  const anon = await patchAutoRequest(null, { plexWatchlist: true });
  assert.equal(anon.status, 401);
  assert.equal(opsOf("user.update").length, 0);
  assert.equal(opsOf("account.deleteMany").length, 0);
});

// ── maintenance mode across the preference writes ───────────────────────────
// push/subscribe, the profile delete and the password change were 503'd during
// maintenance while these sibling writes were not — so with maintenance on (or
// the Settings table unreadable, which fails CLOSED) a user could still mint a
// calendar bearer credential, fire verification mail and rewrite prefs. Every
// mutating profile handler now runs maintenanceGuard FIRST; the one deliberate
// exception is calendar DELETE — a revoke only removes a credential and must
// stay reachable, exactly like push unsubscribe.

const settleAudits = () => new Promise((r) => setImmediate(r));

async function calendar(method: "GET" | "POST" | "DELETE", token: string | null): Promise<Response> {
  const req = makeReq("/api/profile/calendar", { method, token });
  const handler = method === "GET" ? calendarGET : method === "POST" ? calendarPOST : calendarDELETE;
  return inScope(() => handler(req, undefined));
}

test("maintenance mode 503s every mutating profile write for a non-admin BEFORE any read or write — calendar revoke stays open", async () => {
  settings.set("maintenanceEnabled", "true");
  settings.set("maintenanceMessage", "Back soon");
  const { token } = await mintSession({ provider: "jellyfin" });
  const attempts: Array<[string, () => Promise<Response>]> = [
    ["locale PATCH", () => patchLocale(token, { locale: "es" })],
    ["notifications PATCH", () => patchNotifications(token, { notifyOnApproved: false })],
    ["auto-request PATCH", () => patchAutoRequest(token, { plexWatchlist: false })],
    ["notification-email POST", () => postNotifEmail(token, { email: "new@example.com" })],
    ["calendar POST", () => calendar("POST", token)],
  ];
  for (const [label, run] of attempts) {
    const res = await run();
    assert.equal(res.status, 503, label);
    assert.deepEqual(await res.json(), { error: "Service unavailable", message: "Back soon" }, label);
  }
  assert.equal(opsOf("user.update").length, 0, "no preference write slipped through");
  assert.equal(opsOf("user.updateMany").length, 0, "no calendar token was minted");
  assert.equal(opsOf("account.deleteMany").length, 0, "the stored plex.tv token was not deleted");
  assert.equal(opsOf("verificationToken.create").length, 0, "no verification token was stored");
  assert.equal(fetchCalls.length, 0, "no verification mail went out");

  // The revoke is NOT behind the guard: removing a credential is always safe.
  const revoke = await calendar("DELETE", token);
  assert.equal(revoke.status, 200);
  assert.equal(opsOf("user.updateMany").length, 1);
});

// ── GET / POST / DELETE /api/profile/calendar ───────────────────────────────

test("calendar DELETE revokes the feed while the feature is OFF (a leaked URL must be revocable), GET/POST keep the 404 gate", async () => {
  settings.set("feature.integration.calendar", "false");
  const { userId, token } = await mintSession();
  assert.equal((await calendar("GET", token)).status, 404, "GET stays gated");
  assert.equal((await calendar("POST", token)).status, 404, "POST stays gated");
  assert.equal(opsOf("user.updateMany").length, 0, "nothing minted while off");

  const res = await calendar("DELETE", token);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.deepEqual(opsOf("user.updateMany").map((o) => o.args), [
    { where: { id: userId, calendarTokenHash: { not: null } }, data: { calendarTokenHash: null, calendarTokenCreatedAt: null } },
  ]);
});

test("calendar DELETE with no feed is an idempotent 200 that audits nothing; after a mint it audits exactly one revoke", async () => {
  const { token } = await mintSession();
  for (let i = 0; i < 3; i++) {
    const res = await calendar("DELETE", token);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
  }
  await settleAudits();
  assert.equal(opsOf("auditLog.create").length, 0, "a revoke that removed nothing leaves no SETTINGS_CHANGE row");

  assert.equal((await calendar("POST", token)).status, 201);
  assert.equal((await calendar("DELETE", token)).status, 200);
  assert.equal((await calendar("DELETE", token)).status, 200);
  await settleAudits();
  const kinds = opsOf("auditLog.create").map((o) => JSON.parse((o.args as { data: { details: string } }).data.details).kind);
  assert.deepEqual(kinds, ["calendar-token-minted", "calendar-token-revoked"]);
});

test("calendar POST mints a feed (201, no-store) and both mint and revoke leave a SETTINGS_CHANGE audit row; the 429 carries Retry-After", async () => {
  const { userId, token } = await mintSession();
  const minted = await calendar("POST", token);
  assert.equal(minted.status, 201);
  assert.equal(minted.headers.get("cache-control"), "no-store");
  const body = (await minted.json()) as { token: string; url: string };
  assert.match(body.token, /^[A-Za-z0-9_-]{20,}$/, "an opaque base64url credential");
  assert.ok(body.url.includes(body.token));
  const [mint] = opsOf("user.updateMany").map((o) => o.args as { where: Record<string, unknown> });
  assert.deepEqual(mint.where, { id: userId, deactivatedAt: null, purgedAt: null }, "a disabled/purged row cannot mint");

  assert.equal((await calendar("DELETE", token)).status, 200);
  await settleAudits();
  const kinds = opsOf("auditLog.create").map((o) => {
    const d = (o.args as { data: { action: string; target: string; userId: string; details: string } }).data;
    assert.equal(d.action, "SETTINGS_CHANGE");
    assert.equal(d.target, `user:${userId}`);
    assert.equal(d.userId, userId);
    return JSON.parse(d.details).kind;
  });
  assert.deepEqual(kinds, ["calendar-token-minted", "calendar-token-revoked"]);
  assert.ok(!JSON.stringify(opsOf("auditLog.create")).includes(body.token), "the credential is never written to the audit log");

  // 10/hour: the eleventh mint is refused with a machine-readable wait.
  for (let i = 0; i < 9; i++) assert.equal((await calendar("POST", token)).status, 201);
  const eleventh = await calendar("POST", token);
  assert.equal(eleventh.status, 429);
  assert.equal(eleventh.headers.get("retry-after"), "3600");
});

test("auto-request opt-out (which deletes the stored plex.tv credential) leaves a SETTINGS_CHANGE audit row; opt-in does not", async () => {
  const { userId, token } = await mintSession();
  assert.equal((await patchAutoRequest(token, { plexWatchlist: true })).status, 200);
  await settleAudits();
  assert.equal(opsOf("auditLog.create").length, 0, "opting in deletes nothing, so nothing to audit");
  assert.equal((await patchAutoRequest(token, { plexWatchlist: false })).status, 200);
  await settleAudits();
  const rows = opsOf("auditLog.create").map((o) => (o.args as { data: { userId: string; details: string } }).data);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].userId, userId);
  assert.deepEqual(JSON.parse(rows[0].details), { kind: "plex-watchlist-opt-out" });
});

// ── the PUBLIC confirm page (token = credential; no session) ────────────────

const confirmGet = (q: string) => confirm.GET(new Request(`http://localhost:3000/api/profile/notification-email/confirm${q}`));
const confirmPost = (q: string) =>
  confirm.POST(new Request(`http://localhost:3000/api/profile/notification-email/confirm${q}`, { method: "POST" }));

test("confirm GET repeats the email's 'if this wasn't you' warning beside the bind line — the click target must give a bystander a reason to stop", async () => {
  const raw = "abcdef0123456789".repeat(4); // a real token is 64 hex characters
  verifyTokens = [{ token: hashVerifyToken(raw), identifier: buildVerifyIdentifier("someone", "victim@example.com"), expires: new Date(Date.now() + 60_000) }];
  const html = await (await confirmGet(`?token=${raw}`)).text();
  assert.ok(html.includes("victim@example.com"), "the pending address is shown");
  assert.ok(html.includes("close this page — nothing will change."), "the not-you line is on the page");
  assert.equal(opsOf("user.updateMany").length, 0, "GET never binds");
});

test("confirm POST renders the ERROR page, not success, when the scoped bind matched zero rows (account disabled/purged/deleted inside the TTL)", async () => {
  const raw = "abcdef0123456789".repeat(4);
  verifyTokens = [{ token: hashVerifyToken(raw), identifier: buildVerifyIdentifier("ghost-user", "new@example.com"), expires: new Date(Date.now() + 60_000) }];
  const res = await confirmPost(`?token=${raw}`);
  assert.equal(res.status, 400);
  const html = await res.text();
  assert.match(html, /Something went wrong/);
  assert.doesNotMatch(html, /Email verified/);
  assert.equal(opsOf("user.updateMany").length, 1, "the (refused) bind was attempted exactly once");
  assert.equal(opsOf("verificationToken.deleteMany").length, 1, "the token is still consumed first");
  await settleAudits();
  assert.equal(opsOf("auditLog.create").length, 0, "nothing was bound, so nothing is audited as bound");
});

test("confirm POST on a live account binds, says so, and audits notification-email-verified for THAT account (no session, so by id)", async () => {
  const { userId } = await mintSession({ provider: "jellyfin" });
  const raw = "0123456789abcdef".repeat(4);
  verifyTokens = [{ token: hashVerifyToken(raw), identifier: buildVerifyIdentifier(userId, "new@example.com"), expires: new Date(Date.now() + 60_000) }];
  const res = await confirmPost(`?token=${raw}`);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Email verified/);
  assert.deepEqual(opsOf("user.updateMany").map((o) => o.args), [
    { where: { id: userId, deactivatedAt: null, purgedAt: null }, data: { notificationEmail: "new@example.com" } },
  ]);
  await settleAudits();
  const rows = opsOf("auditLog.create").map((o) => (o.args as { data: { userId: string; action: string; target: string; details: string } }).data);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].userId, userId);
  assert.equal(rows[0].action, "SETTINGS_CHANGE");
  assert.equal(rows[0].target, `user:${userId}`);
  assert.deepEqual(JSON.parse(rows[0].details), { kind: "notification-email-verified" });
  assert.ok(!JSON.stringify(rows).includes("new@example.com"), "the address is not recorded in the audit row");
});

test("confirm POST does not bind when the token was already consumed (lost the delete race)", async () => {
  const { userId } = await mintSession({ provider: "jellyfin" });
  const raw = "fedcba9876543210".repeat(4);
  verifyTokens = [{ token: hashVerifyToken(raw), identifier: buildVerifyIdentifier(userId, "hijack@example.com"), expires: new Date(Date.now() + 60_000) }];
  consumeMiss = true;
  const res = await confirmPost(`?token=${raw}`);
  assert.equal(res.status, 400);
  assert.match(await res.text(), /expired or already used/i);
  assert.equal(opsOf("user.updateMany").length, 0, "a delete that matched nothing must not write the address");
});
