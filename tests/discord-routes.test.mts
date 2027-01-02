// Route-level unit tests for seven Discord routes:
//   POST /api/discord/generate-link      mint the /link token
//   POST /api/discord/initiate-merge     DM a verification code
//   POST /api/discord/confirm-merge      redeem it and merge the shadow account
//   POST /api/discord/unlink
//   GET  /api/discord/status
//   POST /api/discord/sync-roles         (admin)
//   POST /api/discord/register-commands  (admin)
//
// tests/discord-merge.test.mts covers the merge lib; these are the identity-
// binding routes around it, which is where a mistake actually costs something.
// Each headline below is a failure mode the route's own comments name:
//
//   1. generate-link FAILS CLOSED ON A MALFORMED SNOWFLAKE. `discordId` is the
//      binding the /link consumer enforces, so a dropped binding silently
//      downgrades the token to BEARER — any Discord account that sees the token
//      can redeem it and pull the victim's request/issue/vote history across.
//      Falling through to null on a JSON number or a stray-whitespace paste did
//      exactly that, behind a 200 telling the caller the token was account-bound.
//      Omitting the field entirely is still valid (the web UI POSTs no body).
//   2. initiate-merge IS NOT AN ENUMERATION ORACLE. It deliberately does NOT
//      return a pendingCount for the target snowflake — that would let any
//      authenticated caller probe arbitrary Discord ids for shadow-account
//      activity before proving control of them. And it is double rate-limited:
//      a per-(user,target) bucket so an attacker iterating victim ids can't
//      share their own bucket, PLUS a global per-user cap, because the per-target
//      bucket alone lets one account DM hundreds of distinct snowflakes.
//   3. confirm-merge NEVER 500s ON AN ODD SUBMISSION. A 12-character multibyte
//      submission once passed a `.length` check against the 12-char stored code
//      while producing a 24-byte Buffer, and timingSafeEqual threw RangeError —
//      "Incorrect code" became a 500 that still burned a rate-limit slot. The row
//      now holds an HMAC of the code (discord-merge-code.ts), so any input is a
//      plain mismatch. The code is consumed INSIDE the merge transaction
//      (claimCode): a transient merge failure must not burn it, and a concurrent
//      double-submit must merge once — the loser's conditional deleteMany finds
//      nothing — while both callers still see the link succeed.
//   4. unlink READS THE ID BEFORE CLEARING IT and revokes roles only after the
//      write commits (guardrail 27). Reading after would leave the user holding
//      every role Summonarr granted, admin included, with no way to lose it.
//
// Harness: real wrapped handlers, genuine signed session JWTs, a synthetic Next
// request scope, in-memory prisma stubs, scripted discord.com. No DB, no network.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { AsyncLocalStorage } from "node:async_hooks";
import dns from "node:dns/promises";
import { createHash } from "node:crypto";

(globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage = AsyncLocalStorage;

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
process.env.NEXTAUTH_SECRET = "discord-routes-secret-0123456789abcdef";
process.env.AUTH_URL = "http://localhost:3000";
process.env.TRUST_PROXY = "true";
(process.env as Record<string, string | undefined>).NODE_ENV = "test";

const fakeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;
if ((dns as { lookup: unknown }).lookup !== fakeLookup) throw new Error("could not stub dns.lookup");

const warns: string[] = [];
const errors: string[] = [];
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

// ── scripted discord.com ─────────────────────────────────────────────────────
const fetchCalls: Array<{ url: URL; method: string; body: string | null }> = [];
let dmChannelOk = true;
// What a successful DM-channel open answers: a real channel id is a snowflake.
let dmChannelBody: unknown = { id: "445566778899001122" };
let dmSendOk = true;
let onDmSend: (() => void) | null = null;
let registerOk = true;
let roleCallsOk = true;

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  const body = typeof init?.body === "string" ? init.body : null;
  fetchCalls.push({ url, method: init?.method ?? "GET", body });
  const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "content-type": "application/json" } });
  if (url.pathname.endsWith("/users/@me/channels")) {
    return dmChannelOk ? json(dmChannelBody) : json({ message: "Cannot send messages to this user" }, 403);
  }
  if (/\/channels\/[^/]+\/messages$/.test(url.pathname)) {
    onDmSend?.();
    return dmSendOk ? json({ id: "msg-1" }) : json({ message: "DM CLOSED" }, 403);
  }
  if (url.pathname.includes("/commands")) {
    return registerOk ? json([{ id: "cmd-1" }]) : json({ message: "REGISTER SECRET DETAIL" }, 401);
  }
  // Guild member role add/remove.
  return roleCallsOk ? new Response(null, { status: 204 }) : json({ message: "ROLE FAIL" }, 500);
}) as unknown as typeof fetch;

const cjsRequire = createRequire(import.meta.url);
type RunStore = { run<T>(store: unknown, fn: () => T): T };
const { workAsyncStorage } = cjsRequire("next/dist/server/app-render/work-async-storage.external.js") as { workAsyncStorage: RunStore };
const { workUnitAsyncStorage } = cjsRequire("next/dist/server/app-render/work-unit-async-storage.external.js") as { workUnitAsyncStorage: RunStore };
const { RequestCookies } = cjsRequire("next/dist/server/web/spec-extension/cookies.js") as { RequestCookies: new (h: Headers) => unknown };
const { RequestCookiesAdapter } = cjsRequire("next/dist/server/web/spec-extension/adapters/request-cookies.js") as { RequestCookiesAdapter: { seal(c: unknown): unknown } };
const { HeadersAdapter } = cjsRequire("next/dist/server/web/spec-extension/adapters/headers.js") as { HeadersAdapter: { seal(h: Headers): unknown } };

const { NextRequest } = await import("next/server");
const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel, shadowPrismaClientMethod } = await import("./_helpers.mts");
const { signSessionJwt } = await import("../src/lib/session-jwt.ts");
const { NEVER_EXPIRES_AT_SEC } = await import("../src/lib/session-lifetime.ts");
const { hashPassword } = await import("../src/lib/password-hash.ts");
const { base32Decode, generateTotpSecret, hotp, totpStep } = await import("../src/lib/mfa/totp.ts");
const { checkRateLimit, peekRateLimit } = await import("../src/lib/rate-limit.ts");
const { getSessionCookieName } = await import("../src/lib/session-cookie.ts");
const { Permission } = await import("../src/lib/permissions.ts");
const { invalidateFeatureFlagCache } = await import("../src/lib/features.ts");
const { discordMergeCodeMac } = await import("../src/lib/discord-merge-code.ts");

// ── op log ───────────────────────────────────────────────────────────────────
type Op = { op: string; args?: unknown };
let ops: Op[] = [];
const rec = (op: string, args?: unknown) => { ops.push({ op, args }); };
const opsOf = (name: string) => ops.filter((o) => o.op === name);

// ── stores ───────────────────────────────────────────────────────────────────
type AppUser = Record<string, unknown> & { id: string; email: string; discordId: string | null; role: string };
let appUsers: AppUser[] = [];
const sessionRows = new Set<string>();
// AuthSession.createdAt per session — the SSO step-up (guardrail 6g) reads it.
const sessionCreatedAt = new Map<string, Date>();
const sessionOwners = new Map<string, string>();
// Lands a concurrent write as a transaction opens.
let beforeTx: (() => void) | null = null;
let userUpdateThrows = false;

shadowPrismaModel(prisma, "authSession", {
  findUnique: async (args: { where: { sessionId: string } }) =>
    sessionRows.has(args.where.sessionId)
      ? {
          id: `row-${args.where.sessionId}`,
          sessionId: args.where.sessionId,
          userId: sessionOwners.get(args.where.sessionId),
          createdAt: sessionCreatedAt.get(args.where.sessionId) ?? new Date(),
        }
      : null,
  update: async () => ({}),
});

shadowPrismaModel(prisma, "user", {
  // Reads return DETACHED copies, matching real Prisma. Handing back the live
  // object let a later user.update Object.assign mutate the row a caller was
  // still holding — which silently defeated unlink read-before-write.
  findUnique: async (args: { where: { id?: string; discordId?: string }; select?: unknown }) => {
    rec("user.findUnique", args.where);
    const hit = args.where.id
      ? appUsers.find((u) => u.id === args.where.id)
      : args.where.discordId
        ? appUsers.find((u) => u.discordId === args.where.discordId)
        : undefined;
    return hit ? { ...hit } : null;
  },
  findMany: async (args: { where?: Record<string, unknown> } = {}) => {
    rec("user.findMany", args.where);
    // Models the three filters sync-roles actually uses. Without the email and
    // deactivatedAt halves the stub returned every linked row for both of that
    // route's queries, so its scoping tests passed no matter what the route asked
    // for — the filter has to be honoured here for those pins to mean anything.
    const w = args.where as
      | {
          discordId?: { not?: null };
          deactivatedAt?: null | { not?: null };
          NOT?: { email?: { endsWith?: string } };
        }
      | undefined;
    let rows = appUsers;
    if (w?.discordId?.not === null) rows = rows.filter((u) => u.discordId !== null);
    if (w && "deactivatedAt" in w) {
      rows = w.deactivatedAt === null
        ? rows.filter((u) => u.deactivatedAt === null)
        : rows.filter((u) => u.deactivatedAt !== null);
    }
    const suffix = w?.NOT?.email?.endsWith;
    if (suffix) rows = rows.filter((u) => !u.email.endsWith(suffix));
    return rows.map((u) => ({ ...u }));
  },
  update: async (args: { where: { id: string }; data: Record<string, unknown> }) => {
    rec("user.update", args);
    if (userUpdateThrows) throw new Error("simulated write failure");
    const u = appUsers.find((x) => x.id === args.where.id);
    if (u) Object.assign(u, args.data);
    return u ?? {};
  },
  // Honours the id/discordId filter the unlink's compare-and-swap clears through.
  updateMany: async (args: { where?: { id?: string; discordId?: string | null }; data?: Record<string, unknown> }) => {
    rec("user.updateMany", args);
    if (userUpdateThrows) throw new Error("simulated write failure");
    const w = args.where ?? {};
    let count = 0;
    for (const u of appUsers) {
      if (w.id !== undefined && u.id !== w.id) continue;
      if (w.discordId !== undefined && u.discordId !== w.discordId) continue;
      if (args.data) Object.assign(u, args.data);
      count++;
    }
    return { count };
  },
  create: async (args: unknown) => { rec("user.create", args); return { id: "new" }; },
  delete: async (args: unknown) => { rec("user.delete", args); return {}; },
  count: async () => appUsers.length,
});

// Two-factor rows (guardrail 6d: the factor ROWS decide "has 2FA"). Only an
// authenticator app is modelled; passkeys and recovery codes read as none.
type TotpRow = { userId: string; secret: string; enabledAt: Date | null; lastUsedStep: number | null };
let totps: TotpRow[] = [];
// When set, the factor read fails: it must surface, never read as "no 2FA".
let factorReadThrows = false;
// Runs right after a TOTP step is spent: stands in for a concurrent request
// landing while this one is between its factor check and its mint.
let onTotpSpent: (() => void) | null = null;
shadowPrismaModel(prisma, "userTotp", {
  findUnique: async (args: { where: { userId: string } }) => {
    if (factorReadThrows) throw new Error("simulated factor read failure");
    const row = totps.find((t) => t.userId === args.where.userId);
    return row ? { ...row } : null;
  },
  // The replay CAS: the step must still be newer than the stored one.
  updateMany: async (args: { where: { userId: string; OR: unknown }; data: { lastUsedStep: number } }) => {
    const row = totps.find((t) => t.userId === args.where.userId && t.enabledAt !== null);
    if (!row || (row.lastUsedStep !== null && row.lastUsedStep >= args.data.lastUsedStep)) return { count: 0 };
    row.lastUsedStep = args.data.lastUsedStep;
    onTotpSpent?.();
    return { count: 1 };
  },
});
shadowPrismaModel(prisma, "webAuthnCredential", { findMany: async () => [], findFirst: async () => null });
shadowPrismaModel(prisma, "mfaRecoveryCode", { count: async () => 0, findMany: async () => [] });
function seedTotp(userId: string): Buffer {
  const secret = generateTotpSecret();
  totps.push({ userId, secret, enabledAt: new Date(), lastUsedStep: null });
  return base32Decode(secret)!;
}
const currentCode = (key: Buffer) => hotp(key, totpStep(Date.now()));

type LinkToken = { userId: string; token: string; expiresAt: Date; discordId: string | null };
let linkTokens: LinkToken[] = [];
shadowPrismaModel(prisma, "discordLinkToken", {
  findUnique: async (args: { where: { userId?: string; token?: string } }) => {
    rec("discordLinkToken.findUnique", args.where);
    return linkTokens.find((t) => (args.where.userId ? t.userId === args.where.userId : t.token === args.where.token)) ?? null;
  },
  upsert: async (args: { where: { userId: string }; create: LinkToken; update: Partial<LinkToken> }) => {
    rec("discordLinkToken.upsert", { where: args.where, update: args.update });
    const existing = linkTokens.find((t) => t.userId === args.where.userId);
    if (existing) Object.assign(existing, args.update);
    else linkTokens.push({ ...args.create });
    return linkTokens.find((t) => t.userId === args.where.userId)!;
  },
  deleteMany: async (args: { where: { userId?: string } }) => {
    rec("discordLinkToken.deleteMany", args.where);
    const before = linkTokens.length;
    linkTokens = linkTokens.filter((t) => t.userId !== args.where.userId);
    return { count: before - linkTokens.length };
  },
});

// `code` is the stored column: the HMAC of the DM'd code (discord-merge-code.ts).
type MergeCode = { userId: string; discordId: string; code: string; expiresAt: Date };
let mergeCodes: MergeCode[] = [];
let mergeThrows = false;
// True while a $transaction callback runs: the consuming delete must happen in
// the merge transaction (so a rollback restores the code).
let inTx = false;
// Parks confirm-merge's read until `mergeReadGate.want` requests have arrived,
// so two submits are both past the read before either claims the code.
let mergeReadGate: { want: number; arrived: number; open: Promise<void>; release: () => void } | null = null;
function gateMergeReads(want: number): void {
  let release = () => {};
  const open = new Promise<void>((r) => { release = r; });
  mergeReadGate = { want, arrived: 0, open, release };
}
shadowPrismaModel(prisma, "discordMergeCode", {
  findUnique: async (args: { where: { userId: string } }) => {
    rec("discordMergeCode.findUnique", args.where);
    const hit = mergeCodes.find((c) => c.userId === args.where.userId);
    const copy = hit ? { ...hit } : null;
    if (mergeReadGate) {
      const g = mergeReadGate;
      if (++g.arrived >= g.want) g.release();
      await g.open;
    }
    return copy;
  },
  upsert: async (args: { where: { userId: string }; create: MergeCode; update: Partial<MergeCode> }) => {
    rec("discordMergeCode.upsert", { where: args.where, update: args.update });
    const existing = mergeCodes.find((c) => c.userId === args.where.userId);
    if (existing) Object.assign(existing, args.update);
    else mergeCodes.push({ ...args.create });
    return mergeCodes.find((c) => c.userId === args.where.userId)!;
  },
  delete: async (args: unknown) => { rec("discordMergeCode.delete", args); return {}; },
  deleteMany: async (args: { where: Partial<MergeCode> }) => {
    rec("discordMergeCode.deleteMany", { ...args.where, inTx });
    const before = mergeCodes.length;
    const matches = (c: MergeCode) =>
      (Object.keys(args.where) as Array<keyof MergeCode>).every((k) => c[k] === args.where[k]);
    mergeCodes = mergeCodes.filter((c) => !matches(c));
    return { count: before - mergeCodes.length };
  },
});

const settings = new Map<string, string>();
shadowPrismaModel(prisma, "setting", {
  findUnique: async (args: { where: { key: string } }) => {
    rec("setting.findUnique", args.where.key);
    const v = settings.get(args.where.key);
    return v === undefined ? null : { key: args.where.key, value: v };
  },
  findMany: async (args: { where?: { key?: { in?: string[] } } } = {}) => {
    rec("setting.findMany", args.where?.key?.in);
    const keys = args.where?.key?.in;
    const all = [...settings.entries()].map(([key, value]) => ({ key, value }));
    return keys ? all.filter((r) => keys.includes(r.key)) : all;
  },
  upsert: async () => ({}), create: async () => ({}), update: async () => ({}), deleteMany: async () => ({ count: 0 }),
});

shadowPrismaModel(prisma, "auditLog", { create: async (args: unknown) => { rec("auditLog.create", args); return { id: "a1" }; } });
// OIDC bindings: the role sync reads them to tell an OIDC account (no server
// role) from a legacy Plex one.
let oidcUserIds = new Set<string>();
shadowPrismaModel(prisma, "account", {
  findFirst: async (args: { where: { userId: string; provider: string } }) =>
    args.where.provider === "oidc" && oidcUserIds.has(args.where.userId) ? { id: `acct-${args.where.userId}` } : null,
  findMany: async (args: { where: { provider: string; userId: { in: string[] } } }) =>
    args.where.provider === "oidc" ? args.where.userId.in.filter((id) => oidcUserIds.has(id)).map((userId) => ({ userId })) : [],
});
for (const m of ["mediaRequest", "issue", "deletionVote", "notification", "issueMessage", "hiddenItem", "watchlistItem"]) {
  shadowPrismaModel(prisma, m, {
    findMany: async () => [], findUnique: async () => null, findFirst: async () => null, count: async () => 0,
    updateMany: async (args: unknown) => { rec(`${m}.updateMany`, args); return { count: 0 }; },
    deleteMany: async () => ({ count: 0 }), create: async () => ({}), update: async () => ({}),
  });
}
shadowPrismaClientMethod(prisma, "$transaction", async (arg: unknown) => {
  rec("$transaction");
  beforeTx?.();
  if (mergeThrows) throw new Error("simulated merge failure");
  if (Array.isArray(arg)) return Promise.all(arg);
  inTx = true;
  try {
    return await (arg as (tx: unknown) => Promise<unknown>)(prisma);
  } finally {
    inTx = false;
  }
});
shadowPrismaClientMethod(prisma, "$queryRaw", async () => []);
shadowPrismaClientMethod(prisma, "$queryRawUnsafe", async () => []);
// mergeDiscordIntoWebAccount opens its transaction with a pg_advisory_xact_lock
// via tx.$executeRawUnsafe; leaving it unstubbed throws inside the merge and the
// route's catch turns every success case into a 409.
shadowPrismaClientMethod(prisma, "$executeRaw", async () => 1);
shadowPrismaClientMethod(prisma, "$executeRawUnsafe", async () => 1);

const generateLink = await import("../src/app/api/discord/generate-link/route.ts");
const initiateMerge = await import("../src/app/api/discord/initiate-merge/route.ts");
const confirmMerge = await import("../src/app/api/discord/confirm-merge/route.ts");
const unlink = await import("../src/app/api/discord/unlink/route.ts");
const status = await import("../src/app/api/discord/status/route.ts");
const syncRoles = await import("../src/app/api/discord/sync-roles/route.ts");
const registerCommands = await import("../src/app/api/discord/register-commands/route.ts");

// ── scope ────────────────────────────────────────────────────────────────────
const afterTasks: Array<() => Promise<unknown>> = [];
function inScope<T>(fn: () => Promise<T>): Promise<T> {
  const workStore = {
    route: "/discord-routes.test", forceStatic: false, dynamicShouldError: false,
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

let seq = 0;
// Default: an SSO-shaped account (no passwordHash) signed in just now, so the
// step-up (guardrail 6g) passes on recency and the older tests are unchanged.
async function mintSession(opts: {
  role?: string;
  permissions?: bigint;
  discordId?: string | null;
  passwordHash?: string | null;
  sessionAgeMs?: number;
  native?: boolean;
} = {}): Promise<{ userId: string; token: string }> {
  seq++;
  const userId = `member-${seq}`;
  const sessionId = `sess-${seq}`;
  const role = opts.role ?? "USER";
  const permissions = (opts.permissions ?? 0n).toString();
  appUsers.push({
    id: userId, name: `Member ${seq}`, email: `member-${seq}@example.com`, role,
    permissions: BigInt(permissions), mediaServer: null, sessionsRevokedAt: null,
    passwordChangedAt: null, deactivatedAt: null, notificationEmail: null,
    discordId: opts.discordId ?? null, passwordHash: opts.passwordHash ?? null,
  });
  sessionRows.add(sessionId);
  sessionOwners.set(sessionId, userId);
  sessionCreatedAt.set(sessionId, new Date(Date.now() - (opts.sessionAgeMs ?? 0)));
  const iat = Math.floor(Date.now() / 1000);
  const token = await signSessionJwt(
    {
      id: userId, role, permissions, provider: "credentials", sessionId,
      // A native (iOS) session carries the never-reached deadline (guardrail 6c).
      expiresAt: opts.native ? NEVER_EXPIRES_AT_SEC : iat + 86_400,
    },
    { expiresInSeconds: 7_200, iat },
  );
  return { userId, token };
}
const COOKIE = getSessionCookieName();

function mk(path: string, token: string | null, init: { method: string; body?: string } = { method: "POST" }) {
  return new NextRequest(`http://localhost:3000${path}`, {
    method: init.method,
    headers: { ...(token ? { cookie: `${COOKIE}=${token}` } : {}), "content-type": "application/json" },
    ...(init.body !== undefined ? { body: init.body } : {}),
  });
}
const doGenerate = (t: string | null, body?: unknown, raw?: string) =>
  inScope(() => generateLink.POST(mk("/api/discord/generate-link", t, { method: "POST", body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) }), undefined));
const doInitiate = (t: string | null, body: unknown, raw?: string) =>
  inScope(() => initiateMerge.POST(mk("/api/discord/initiate-merge", t, { method: "POST", body: raw ?? JSON.stringify(body) }), undefined));
const doConfirm = (t: string | null, body: unknown, raw?: string) =>
  inScope(() => confirmMerge.POST(mk("/api/discord/confirm-merge", t, { method: "POST", body: raw ?? JSON.stringify(body) }), undefined));
const doUnlink = (t: string | null) => inScope(() => unlink.POST(mk("/api/discord/unlink", t), undefined));
const doStatus = (t: string | null) => inScope(() => status.GET(mk("/api/discord/status", t, { method: "GET" }), undefined));
const doSyncRoles = (t: string | null) => inScope(() => syncRoles.POST(mk("/api/discord/sync-roles", t), undefined));
const doRegister = (t: string | null) => inScope(() => registerCommands.POST(mk("/api/discord/register-commands", t), undefined));

const VALID_SNOWFLAKE = "123456789012345678";

// The unlink revoke is fire-and-forget and several awaits deep (feature-flag
// read, then a Setting read, then the Discord calls), so a single setImmediate
// is not enough to observe it. Poll a bounded number of macrotask turns.
async function waitForDiscordCall(timeoutTurns = 50): Promise<void> {
  for (let i = 0; i < timeoutTurns; i++) {
    if (fetchCalls.some((c) => c.url.hostname === "discord.com")) return;
    await new Promise((r) => setTimeout(r, 0));
  }
}

// The unlink revoke is deliberately fire-and-forget, so a previous test's
// in-flight Discord call can land DURING the next one — after its beforeEach has
// already cleared the log — and read as a spurious call. Drain a few macrotask
// turns before resetting so no test inherits another's unawaited work.
beforeEach(async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  ops = [];
  appUsers = [];
  totps = [];
  factorReadThrows = false;
  onTotpSpent = null;
  linkTokens = [];
  mergeCodes = [];
  settings.clear();
  settings.set("discordBotToken", "a-bot-token");
  settings.set("discordClientId", "999888777666555444");
  // revokeDiscordRolesOnUnlink / assignDiscordRolesOnLink do nothing unless a
  // guild AND at least one managed role id are configured, and both must be REAL
  // snowflakes (17-20 digit Discord ids) because each is checked with
  // isValidSnowflake. Without these the role calls silently never happen and the
  // ordering assertions below would pass without testing anything.
  // (feature.integration.discord defaults ON, so it needs no row.)
  settings.set("discordGuildId", "555444333222111000");
  settings.set("discordLinkedRoleId", "111222333444555666");
  invalidateFeatureFlagCache();
  fetchCalls.length = 0;
  afterTasks.length = 0;
  warns.length = 0;
  errors.length = 0;
  dmChannelOk = true;
  dmChannelBody = { id: "445566778899001122" };
  dmSendOk = true;
  registerOk = true;
  roleCallsOk = true;
  mergeThrows = false;
  inTx = false;
  mergeReadGate = null;
  userUpdateThrows = false;
  oidcUserIds = new Set();
});

// ── gating ───────────────────────────────────────────────────────────────────

test("every discord route refuses an anonymous caller with 401", async () => {
  assert.equal((await doGenerate(null)).status, 401);
  assert.equal((await doInitiate(null, { discordId: VALID_SNOWFLAKE })).status, 401);
  assert.equal((await doConfirm(null, { code: "ABC" })).status, 401);
  assert.equal((await doUnlink(null)).status, 401);
  assert.equal((await doStatus(null)).status, 401);
  assert.equal((await doSyncRoles(null)).status, 401);
  assert.equal((await doRegister(null)).status, 401);
  assert.deepEqual(fetchCalls, []);
});

test("the two admin routes refuse a plain USER with 403", async () => {
  const { token } = await mintSession();
  assert.equal((await doSyncRoles(token)).status, 403);
  assert.equal((await doRegister(token)).status, 403);
  assert.deepEqual(fetchCalls, []);
});

test("the user-facing routes admit a plain USER", async () => {
  const { token } = await mintSession();
  assert.equal((await doStatus(token)).status, 200);
  assert.equal((await doGenerate(token)).status, 200);
  assert.equal((await doUnlink(token)).status, 200);
});

// ── maintenance ──────────────────────────────────────────────────────────────

test("maintenance refuses every linking route with 503 before any code is minted, stored, DMed or claimed; unlink stays open", async () => {
  settings.set("maintenanceEnabled", "true");
  const { userId, token } = await mintSession();
  seedCode(userId);
  assert.equal((await doGenerate(token)).status, 503);
  assert.equal((await doInitiate(token, { discordId: VALID_SNOWFLAKE })).status, 503);
  assert.equal((await doConfirm(token, { code: "ABCDEF123456" })).status, 503);
  assert.equal(opsOf("discordLinkToken.upsert").length, 0);
  assert.equal(opsOf("discordMergeCode.upsert").length, 0);
  assert.equal(opsOf("discordMergeCode.deleteMany").length, 0);
  assert.equal(mergeCodes.length, 1, "the pending code is neither claimed nor swept");
  assert.equal(fetchCalls.length, 0);
  // Removing a link is always allowed.
  assert.equal((await doUnlink(token)).status, 200);
});

test("maintenance lets an ADMIN link", async () => {
  settings.set("maintenanceEnabled", "true");
  const { token } = await mintSession({ role: "ADMIN", permissions: Permission.ADMIN });
  assert.equal((await doGenerate(token)).status, 200);
});

// ── step-up before linking (guardrail 6g) ───────────────────────────────────
//
// A redeemed link lets that Discord account act as this user and survives a
// password change. So a hijacked session must not be able to mint a code (or
// send a merge code) for the hijacker's own Discord account without proving
// it's the owner: the password, or for an SSO account a fresh sign-in.

test("step-up: generate-link asks a PASSWORD account for its password, refuses a wrong one, mints on the right one", async () => {
  const { token } = await mintSession({ passwordHash: await hashPassword("correct-horse-battery") });
  const ask = await doGenerate(token);
  assert.equal(ask.status, 401);
  assert.equal((await ask.json()).error, "password-required");
  const wrong = await doGenerate(token, { confirmPassword: "nope-nope-nope" });
  assert.equal(wrong.status, 401);
  assert.equal((await wrong.json()).error, "invalid-password");
  assert.equal(opsOf("discordLinkToken.upsert").length, 0, "nothing minted without the step-up");
  const failed = opsOf("auditLog.create").map((o) => (o.args as { data: { action: string; details: string } }).data)
    .filter((d) => d.action === "AUTH_LOGIN_FAILED");
  assert.equal(failed.length, 1, "a wrong step-up password is audited");
  assert.match(failed[0].details, /step_up_password/);
  const ok = await doGenerate(token, { confirmPassword: "correct-horse-battery" });
  assert.equal(ok.status, 200);
  assert.equal(opsOf("discordLinkToken.upsert").length, 1);
});

test("step-up: generate-link refuses an SSO account whose sign-in is older than 5 minutes", async () => {
  const { token } = await mintSession({ sessionAgeMs: 6 * 60_000 });
  const res = await doGenerate(token);
  assert.equal(res.status, 401);
  assert.equal((await res.json()).error, "session-too-old");
  assert.equal(opsOf("discordLinkToken.upsert").length, 0);
});

test("step-up: a minted link code is audited", async () => {
  const { token } = await mintSession();
  assert.equal((await doGenerate(token)).status, 200);
  const rows = opsOf("auditLog.create").map((o) => (o.args as { data: { target: string; details: string } }).data);
  assert.ok(rows.some((d) => d.target.startsWith("discord-link:") && d.details.includes("discord-link-code")));
});

// A session minted by relaying the password plus ONE code holds exactly the
// password. On an account with two-factor, the link routes therefore also need
// a FRESH second factor — after the password, before anything is minted or sent.
const STEP_UP_PASSWORD = "correct-horse-battery";

test("second factor: generate-link on a 2FA account refuses the password alone, mints on password + a fresh code", async () => {
  const { userId, token } = await mintSession({ passwordHash: await hashPassword(STEP_UP_PASSWORD) });
  const key = seedTotp(userId);
  const alone = await doGenerate(token, { confirmPassword: STEP_UP_PASSWORD });
  assert.equal(alone.status, 400);
  const body = await alone.json();
  assert.equal(body.secondFactorRequired, true);
  assert.deepEqual(body.methods, ["totp"]);
  assert.equal(typeof body.error, "string");
  assert.equal(opsOf("discordLinkToken.upsert").length, 0, "nothing minted on the password alone");
  const ok = await doGenerate(token, { confirmPassword: STEP_UP_PASSWORD, secondFactor: { method: "totp", code: currentCode(key) } });
  assert.equal(ok.status, 200);
  assert.equal(opsOf("discordLinkToken.upsert").length, 1);
});

test("second factor: a wrong password is refused BEFORE the code is looked at, so the code is not burned", async () => {
  const { userId, token } = await mintSession({ passwordHash: await hashPassword(STEP_UP_PASSWORD) });
  const key = seedTotp(userId);
  const res = await doGenerate(token, { confirmPassword: "nope-nope-nope", secondFactor: { method: "totp", code: currentCode(key) } });
  assert.equal(res.status, 401);
  assert.equal((await res.json()).error, "invalid-password");
  assert.equal(totps[0].lastUsedStep, null, "the code's step was never claimed");
});

test("second factor: a failed factor lookup surfaces — it never reads as an account without 2FA", async () => {
  const { userId, token } = await mintSession({ passwordHash: await hashPassword(STEP_UP_PASSWORD) });
  seedTotp(userId);
  factorReadThrows = true;
  await assert.rejects(() => doGenerate(token, { confirmPassword: STEP_UP_PASSWORD }));
  assert.equal(opsOf("discordLinkToken.upsert").length, 0);
});

test("second factor: an account WITHOUT 2FA is unchanged — the password suffices and a stray secondFactor is ignored", async () => {
  for (const extra of [{}, { secondFactor: { method: "totp", code: "123456" } }]) {
    const { token } = await mintSession({ passwordHash: await hashPassword(STEP_UP_PASSWORD) });
    const res = await doGenerate(token, { confirmPassword: STEP_UP_PASSWORD, ...extra });
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(await res.json()).sort(), ["expiresAt", "token"]);
  }
});

test("second factor: initiate-merge on a 2FA account stores and DMs nothing on the password alone; a NATIVE session stays exempt", async () => {
  const web = await mintSession({ passwordHash: await hashPassword(STEP_UP_PASSWORD) });
  const key = seedTotp(web.userId);
  const alone = await doInitiate(web.token, { discordId: VALID_SNOWFLAKE, confirmPassword: STEP_UP_PASSWORD });
  assert.equal(alone.status, 400);
  assert.equal((await alone.json()).secondFactorRequired, true);
  assert.equal(opsOf("discordMergeCode.upsert").length, 0);
  assert.equal(fetchCalls.length, 0, "no DM is sent");
  const ok = await doInitiate(web.token, {
    discordId: VALID_SNOWFLAKE, confirmPassword: STEP_UP_PASSWORD, secondFactor: { method: "totp", code: currentCode(key) },
  });
  assert.equal(ok.status, 200);
  assert.equal(opsOf("discordMergeCode.upsert").length, 1);
  // The shipped app sends neither field and has no prompt for them (guardrail 25).
  const app = await mintSession({ passwordHash: await hashPassword(STEP_UP_PASSWORD), native: true });
  seedTotp(app.userId);
  const native = await inScope(() => initiateMerge.POST(new NextRequest("http://localhost:3000/api/discord/initiate-merge", {
    method: "POST",
    headers: { authorization: `Bearer ${app.token}`, "content-type": "application/json" },
    body: JSON.stringify({ discordId: VALID_SNOWFLAKE }),
  }), undefined));
  assert.equal(native.status, 200);
  assert.deepEqual(await native.json(), { ok: true });
});

test("step-up: initiate-merge needs it from a WEB session — even one replayed as a bearer token — but not from a NATIVE one", async () => {
  const web = await mintSession({ sessionAgeMs: 6 * 60_000 });
  const viaCookie = await doInitiate(web.token, { discordId: VALID_SNOWFLAKE });
  assert.equal(viaCookie.status, 401);
  assert.equal((await viaCookie.json()).error, "session-too-old");
  // The SAME browser token presented as `Authorization: Bearer` (a stolen cookie
  // swapped to the native transport) is still a web session.
  const viaBearer = await inScope(() => initiateMerge.POST(new NextRequest("http://localhost:3000/api/discord/initiate-merge", {
    method: "POST",
    headers: { authorization: `Bearer ${web.token}`, "content-type": "application/json" },
    body: JSON.stringify({ discordId: VALID_SNOWFLAKE }),
  }), undefined));
  assert.equal(viaBearer.status, 401);
  assert.equal(opsOf("discordMergeCode.upsert").length, 0);
  // A native (iOS) session — the never-expiring deadline only an app sign-in is
  // minted — skips it: the shipped app has no prompt here (guardrail 25).
  const app = await mintSession({ sessionAgeMs: 6 * 60_000, native: true });
  await inScope(() => initiateMerge.POST(new NextRequest("http://localhost:3000/api/discord/initiate-merge", {
    method: "POST",
    headers: { authorization: `Bearer ${app.token}`, "content-type": "application/json" },
    body: JSON.stringify({ discordId: VALID_SNOWFLAKE }),
  }), undefined));
  assert.equal(opsOf("discordMergeCode.upsert").length, 1, "the native session reaches the merge code");
});

test("initiate-merge: the password prompt's first round trip spends no code; three codes per target still fit", async () => {
  // The web client's first request never carries the password. Counted, each
  // code cost two of the three hits and the second code was refused.
  const web = await mintSession({ passwordHash: await hashPassword(STEP_UP_PASSWORD) });
  for (let i = 0; i < 3; i++) {
    const prompt = await doInitiate(web.token, { discordId: VALID_SNOWFLAKE });
    assert.equal(prompt.status, 401, `prompt ${i + 1}`);
    const sent = await doInitiate(web.token, { discordId: VALID_SNOWFLAKE, confirmPassword: STEP_UP_PASSWORD });
    assert.equal(sent.status, 200, `code ${i + 1}`);
  }
  assert.equal(opsOf("discordMergeCode.upsert").length, 3);
  // The fourth is refused before the password is even asked for.
  const fourth = await doInitiate(web.token, { discordId: VALID_SNOWFLAKE });
  assert.equal(fourth.status, 429);
});

// A request that will be refused by the rate limit must not spend its second
// factor first: the slot is held from before the step-up, so a concurrent
// request taking the remaining slots mid-verify cannot turn a spent code into
// a 429 with nothing minted.
test("second factor: generate-link holds its rate-limit slot across the step-up — a spent code is never answered 429", async () => {
  const { userId, token } = await mintSession({ passwordHash: await hashPassword(STEP_UP_PASSWORD) });
  const key = seedTotp(userId);
  for (let i = 0; i < 4; i++) assert.equal(checkRateLimit(`discord-link:${userId}`, 5, 10 * 60_000), true);
  onTotpSpent = () => { while (checkRateLimit(`discord-link:${userId}`, 5, 10 * 60_000)); };
  const res = await doGenerate(token, { confirmPassword: STEP_UP_PASSWORD, secondFactor: { method: "totp", code: currentCode(key) } });
  assert.equal(res.status, 200, "the code was spent, so this request keeps the slot it took and mints");
  assert.equal(opsOf("discordLinkToken.upsert").length, 1);
});

test("second factor: a refused step-up gives generate-link's slot back", async () => {
  const { userId, token } = await mintSession({ passwordHash: await hashPassword(STEP_UP_PASSWORD) });
  seedTotp(userId);
  for (let i = 0; i < 4; i++) assert.equal(checkRateLimit(`discord-link:${userId}`, 5, 10 * 60_000), true);
  for (let i = 0; i < 3; i++) {
    assert.equal((await doGenerate(token, { confirmPassword: STEP_UP_PASSWORD })).status, 400, "asks for the factor");
    assert.equal((await doGenerate(token, { confirmPassword: "nope-nope-nope" })).status, 401);
  }
  assert.equal(peekRateLimit(`discord-link:${userId}`, 5, 10 * 60_000), true, "the fifth slot is still free");
});

test("second factor: initiate-merge holds both rate-limit slots across the step-up — a spent code is never answered 429", async () => {
  const web = await mintSession({ passwordHash: await hashPassword(STEP_UP_PASSWORD) });
  const key = seedTotp(web.userId);
  const targetKey = `discord-merge-init:${web.userId}:${VALID_SNOWFLAKE}`;
  for (let i = 0; i < 2; i++) assert.equal(checkRateLimit(targetKey, 3, 15 * 60_000), true);
  onTotpSpent = () => { while (checkRateLimit(targetKey, 3, 15 * 60_000)); };
  const res = await doInitiate(web.token, {
    discordId: VALID_SNOWFLAKE, confirmPassword: STEP_UP_PASSWORD, secondFactor: { method: "totp", code: currentCode(key) },
  });
  assert.equal(res.status, 200);
  assert.equal(opsOf("discordMergeCode.upsert").length, 1);
  // A refused step-up gives both slots back.
  const other = await mintSession({ passwordHash: await hashPassword(STEP_UP_PASSWORD) });
  seedTotp(other.userId);
  const otherTarget = `discord-merge-init:${other.userId}:${VALID_SNOWFLAKE}`;
  for (let i = 0; i < 2; i++) assert.equal(checkRateLimit(otherTarget, 3, 15 * 60_000), true);
  for (let i = 0; i < 3; i++) {
    assert.equal((await doInitiate(other.token, { discordId: VALID_SNOWFLAKE, confirmPassword: STEP_UP_PASSWORD })).status, 400);
  }
  assert.equal(peekRateLimit(otherTarget, 3, 15 * 60_000), true, "the target slot came back");
  assert.equal(peekRateLimit(`discord-merge-init-global:${other.userId}`, 1, 60 * 60_000), true, "the global slot came back");
});

// ── 1: generate-link fails CLOSED on a malformed snowflake ───────────────────

test("generate-link with NO body mints an unbound token — the web UI flow", async () => {
  const { token } = await mintSession();
  const res = await doGenerate(token);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.match(body.token, /^[0-9A-F]{32}$/, "128 bits of entropy, uppercase hex");
  const stored = (opsOf("discordLinkToken.upsert")[0].args as { update: { discordId: string | null } }).update;
  assert.equal(stored.discordId, null, "omitting the field keeps the null binding");
});

test("PIN: generate-link stores only the SHA-256 of the code it hands back, never the code", async () => {
  // The row is a live credential for 10 minutes and lands in every backup; /link
  // hashes what it is handed, so a value read from either is not redeemable.
  const { token } = await mintSession();
  const res = await doGenerate(token);
  assert.equal(res.status, 200);
  const code = (await res.json()).token as string;
  const sha = createHash("sha256").update(code, "utf8").digest("hex");
  const stored = (opsOf("discordLinkToken.upsert")[0].args as { update: { token: string } }).update;
  assert.equal(stored.token, sha, "the update path stores the hash");
  assert.equal(linkTokens.length, 1);
  assert.equal(linkTokens[0].token, sha, "the create path stores the hash");
  assert.ok(!JSON.stringify(ops).includes(code), "the plaintext code reaches no DB write");
});

test("generate-link with a VALID snowflake binds the token to it", async () => {
  const { token } = await mintSession();
  const res = await doGenerate(token, { discordId: VALID_SNOWFLAKE });
  assert.equal(res.status, 200);
  const stored = (opsOf("discordLinkToken.upsert")[0].args as { update: { discordId: string | null } }).update;
  assert.equal(stored.discordId, VALID_SNOWFLAKE);
});

// The load-bearing rule is NOT "reject anything unusual" — it is "never fall
// through to a NULL binding". A malformed value must 400 (minting nothing)
// rather than quietly producing a bearer token that any Discord account can
// redeem. Values that normalize cleanly are bound, which is the fix working.
for (const [label, discordId] of [
  ["a stray-whitespace paste with trailing junk", " 123456789012345678 x"],
  ["too few digits", "1234567890123456"],
  ["too many digits", "123456789012345678901"],
  ["non-numeric", "not-a-snowflake"],
  ["an object", { nope: true }],
  ["a boolean", true],
  ["a float", 1.5],
] as const) {
  test(`generate-link with ${label} is 400 and mints NOTHING`, async () => {
    const { token } = await mintSession();
    const res = await doGenerate(token, { discordId });
    assert.equal(res.status, 400, `${label} should be rejected`);
    assert.equal((await res.json()).error, "Invalid discordId");
    assert.equal(opsOf("discordLinkToken.upsert").length, 0, "no token may be minted for a bad binding");
  });
}

test("NO malformed input can ever mint an UNBOUND token", async () => {
  // The actual failure mode: falling through to discordId:null on bad input
  // returns a 200 telling the caller the token is account-bound while it is
  // really a bearer credential. Every rejected shape must mint nothing at all.
  // A fresh caller per case: generate-link allows only 5 mints per 10 minutes,
  // so reusing one session would 429 partway through and mask a real acceptance.
  for (const discordId of [" 1234 x", "nope", {}, true, 1.5, "12345678901234567890123"]) {
    ops = [];
    const { token } = await mintSession();
    const res = await doGenerate(token, { discordId });
    assert.equal(res.status, 400, `${JSON.stringify(discordId)} should be rejected`);
    assert.equal(opsOf("discordLinkToken.upsert").length, 0, `${JSON.stringify(discordId)} minted a token`);
  }
  assert.equal(linkTokens.length, 0, "no token row should exist at all");
});

for (const [label, discordId] of [
  ["a whitespace-padded paste", "  123456789012345678  "],
  ["a trailing newline", "123456789012345678\n"],
] as const) {
  test(`generate-link NORMALIZES ${label} and binds it rather than dropping the binding`, async () => {
    // These are inputs the old code fell through to null on. The fix
    // String()-and-trims first, so they now bind correctly — which is the point:
    // a usable paste must not silently become a bearer token.
    const { token } = await mintSession();
    const res = await doGenerate(token, { discordId });
    assert.equal(res.status, 200, `${label} should normalize cleanly`);
    const stored = (opsOf("discordLinkToken.upsert")[0].args as { update: { discordId: string | null } }).update;
    assert.equal(stored.discordId, VALID_SNOWFLAKE, `${label} must BIND, not fall through to null`);
  });
}

test("a JSON-NUMBER snowflake still binds (never null), but cannot round-trip exactly", async () => {
  // Documented rather than asserted-as-correct: every Discord snowflake exceeds
  // Number.MAX_SAFE_INTEGER, so JSON.parse has ALREADY lost precision before the
  // route sees the value — 123456789012345678 arrives as 123456789012345680.
  // It still passes the 17–20 digit check and binds, so the security property
  // holds (no bearer downgrade); the practical effect is a link token bound to a
  // neighbouring id, which simply fails to redeem. Clients send strings, so this
  // is a latent sharp edge, not a live defect — pinned so a future "accept
  // numbers properly" change has to confront it.
  const { token } = await mintSession();
  const res = await doGenerate(token, { discordId: 123456789012345678 });
  assert.equal(res.status, 200);
  const stored = (opsOf("discordLinkToken.upsert")[0].args as { update: { discordId: string | null } }).update;
  assert.notEqual(stored.discordId, null, "the binding must never be dropped");
  assert.match(String(stored.discordId), /^\d{17,20}$/);
  assert.notEqual(stored.discordId, VALID_SNOWFLAKE, "precision was lost in JSON.parse, before the route ran");
});

test("generate-link tokens expire within ten minutes", async () => {
  const { token } = await mintSession();
  const res = await doGenerate(token);
  const { expiresAt } = await res.json();
  const ms = new Date(expiresAt).getTime() - Date.now();
  assert.ok(ms > 8 * 60_000 && ms <= 10 * 60_000, `TTL was ${Math.round(ms / 1000)}s`);
});

test("generate-link is rate-limited per caller", async () => {
  const { token } = await mintSession();
  for (let i = 0; i < 5; i++) assert.equal((await doGenerate(token)).status, 200, `mint ${i + 1}`);
  assert.equal((await doGenerate(token)).status, 429);
});

test("generate-link spends its limit only on a mint: the step-up prompts of five codes cost nothing", async () => {
  // The web client's first request never carries the password; a refused
  // step-up must not use up the five codes per ten minutes.
  const { token } = await mintSession({ passwordHash: await hashPassword("correct-horse-battery") });
  for (let i = 0; i < 5; i++) {
    assert.equal((await doGenerate(token)).status, 401, `prompt ${i + 1}`);
    assert.equal((await doGenerate(token, { confirmPassword: "correct-horse-battery" })).status, 200, `mint ${i + 1}`);
  }
  assert.equal((await doGenerate(token)).status, 429, "the sixth is refused before the step-up");
});

test("re-minting replaces the previous token rather than accumulating", async () => {
  const { token, userId } = await mintSession();
  const first = await (await doGenerate(token)).json();
  const second = await (await doGenerate(token)).json();
  assert.notEqual(first.token, second.token);
  assert.equal(linkTokens.filter((t) => t.userId === userId).length, 1);
});

// ── 2: initiate-merge — validation, throttling, no enumeration oracle ────────

for (const bad of [undefined, "", "123", "abcdefghijklmnopqr", "12345678901234567890123"]) {
  test(`initiate-merge rejects the snowflake ${JSON.stringify(bad)} with 400`, async () => {
    const { token } = await mintSession();
    const res = await doInitiate(token, { discordId: bad });
    assert.equal(res.status, 400);
    assert.deepEqual(fetchCalls, [], "a bad id must not reach discord.com");
    assert.equal(opsOf("discordMergeCode.upsert").length, 0);
  });
}

test("initiate-merge does NOT return a pendingCount — that would be an enumeration oracle", async () => {
  // Returning it pre-confirmation lets any authenticated caller probe arbitrary
  // snowflakes for shadow-account activity they have not proven control of.
  const { token } = await mintSession();
  const body = await (await doInitiate(token, { discordId: VALID_SNOWFLAKE })).json();
  assert.deepEqual(body, { ok: true });
  assert.ok(!("pendingCount" in body));
  assert.ok(!("migrated" in body));
});

// A snowflake already linked to ANOTHER real account is NOT refused here. The
// old pre-DM 409 was itself the oracle the pendingCount removal closed: a free
// id answered 200/502, a taken one 409, so any signed-in caller could map which
// guild members hold a real Summonarr account. The collision now surfaces only
// from confirm-merge (mergeDiscordIntoWebAccount refuses it), i.e. after the
// caller has proven control of the Discord account by reading the code.
test("initiate-merge answers a snowflake linked to a REAL other account exactly like a free one — no oracle", async () => {
  const { token } = await mintSession();
  const free = await doInitiate(token, { discordId: VALID_SNOWFLAKE });
  const freeBody = await free.json();
  const freeDms = fetchCalls.filter((c) => /\/channels\/[^/]+\/messages$/.test(c.url.pathname)).length;

  fetchCalls.length = 0;
  ops = [];
  const { token: token2 } = await mintSession();
  appUsers.push({
    id: "other", email: "other@example.com", role: "USER", discordId: VALID_SNOWFLAKE,
    permissions: 0n, deactivatedAt: null,
  });
  const taken = await doInitiate(token2, { discordId: VALID_SNOWFLAKE });
  assert.equal(taken.status, free.status);
  assert.deepEqual(await taken.json(), freeBody);
  assert.equal(
    fetchCalls.filter((c) => /\/channels\/[^/]+\/messages$/.test(c.url.pathname)).length,
    freeDms,
    "the DM is sent either way — the status code must not discriminate",
  );
});

test("initiate-merge does not read the target snowflake's owner at all", async () => {
  const { token } = await mintSession();
  appUsers.push({ id: "other", email: "other@example.com", role: "USER", discordId: VALID_SNOWFLAKE, permissions: 0n, deactivatedAt: null });
  await doInitiate(token, { discordId: VALID_SNOWFLAKE });
  const ownerLookups = opsOf("user.findUnique").filter((o) => (o.args as { discordId?: string }).discordId === VALID_SNOWFLAKE);
  assert.deepEqual(ownerLookups, [], "a pre-DM owner lookup is the first half of the enumeration oracle");
});

test("a @discord.local SHADOW account does not block the merge — that is the whole point", async () => {
  const { token } = await mintSession();
  appUsers.push({
    id: "shadow", email: "123456789012345678@discord.local", role: "USER",
    discordId: VALID_SNOWFLAKE, permissions: 0n, deactivatedAt: null,
  });
  const res = await doInitiate(token, { discordId: VALID_SNOWFLAKE });
  assert.equal(res.status, 200);
});

test("re-initiating for one's OWN linked id is allowed", async () => {
  const { token, userId } = await mintSession({ discordId: VALID_SNOWFLAKE });
  void userId;
  assert.equal((await doInitiate(token, { discordId: VALID_SNOWFLAKE })).status, 200);
});

test("initiate-merge is 503 when the bot is not configured, and DMs nothing", async () => {
  settings.delete("discordBotToken");
  const { token } = await mintSession();
  const res = await doInitiate(token, { discordId: VALID_SNOWFLAKE });
  assert.equal(res.status, 503);
  assert.deepEqual(fetchCalls, []);
});

test("initiate-merge DMs the code and stores it with a ten-minute TTL", async () => {
  const { token } = await mintSession();
  await doInitiate(token, { discordId: VALID_SNOWFLAKE });
  const dm = fetchCalls.find((c) => /\/channels\/[^/]+\/messages$/.test(c.url.pathname));
  assert.ok(dm, "no DM was sent");
  assert.match(String(dm.body), /\b[0-9A-F]{12}\b/, "the DM carries a 12-hex-char code (~48 bits)");
  const stored = mergeCodes[0];
  assert.ok(stored, "no code was stored");
  const ttl = stored.expiresAt.getTime() - Date.now();
  assert.ok(ttl > 8 * 60_000 && ttl <= 10 * 60_000);
});

test("PIN: initiate-merge stores only the HMAC of the code it DMs, never the code", async () => {
  // 48 bits is few enough that a plain hash read from the DB or a backup could
  // be brute-forced inside the window; the HMAC key is a NEXTAUTH_SECRET subkey
  // neither holds.
  const { token, userId } = await mintSession();
  await doInitiate(token, { discordId: VALID_SNOWFLAKE });
  const dm = fetchCalls.find((c) => /\/channels\/[^/]+\/messages$/.test(c.url.pathname));
  const code = String(dm?.body).match(/\b([0-9A-F]{12})\b/)?.[1];
  assert.ok(code, "the DM must carry the code");
  const stored = (opsOf("discordMergeCode.upsert")[0].args as { update: { code: string } }).update.code;
  assert.equal(stored, discordMergeCodeMac(userId, VALID_SNOWFLAKE, code), "the update path stores the MAC");
  assert.equal(mergeCodes[0].code, stored, "the create path stores the MAC");
  assert.ok(!JSON.stringify(ops).includes(code), "the plaintext code reaches no DB write");
});

test("generate-link: a session signed out while the request runs stores no code", async () => {
  const { userId, token } = await mintSession();
  beforeTx = () => { appUsers.find((u) => u.id === userId)!.sessionsRevokedAt = new Date(Date.now() + 1_000); };
  try {
    assert.equal((await doGenerate(token)).status, 401);
  } finally {
    beforeTx = null;
  }
  assert.equal(opsOf("discordLinkToken.upsert").length, 0);
});

test("a failed DM leaves a NEWER code, stored while it was failing, redeemable", async () => {
  const { token, userId } = await mintSession();
  const newer = { userId, discordId: VALID_SNOWFLAKE, code: "newer-code-mac", expiresAt: new Date(Date.now() + 600_000) };
  dmSendOk = false;
  onDmSend = () => { mergeCodes = [newer]; };
  try {
    assert.equal((await doInitiate(token, { discordId: VALID_SNOWFLAKE })).status, 502);
  } finally {
    onDmSend = null;
  }
  assert.deepEqual(mergeCodes, [newer]);
});

test("a failed DM DELETES the pending code — a code nobody received must not be redeemable", async () => {
  dmSendOk = false;
  const { token } = await mintSession();
  const res = await doInitiate(token, { discordId: VALID_SNOWFLAKE });
  assert.equal(res.status, 502);
  assert.equal(mergeCodes.length, 0, "the unsent code must not survive");
});

test("a failed DM-channel open is also a 502 with no stored code", async () => {
  dmChannelOk = false;
  const { token } = await mintSession();
  assert.equal((await doInitiate(token, { discordId: VALID_SNOWFLAKE })).status, 502);
  assert.equal(mergeCodes.length, 0);
});

test("a DM-channel answer with no snowflake id sends nothing to /channels/…/messages and stores no code", async () => {
  // The id goes straight into the next request's path: a missing or junk id
  // used to post to /channels/undefined/messages.
  for (const body of [{}, { id: 42 }, { id: "../../guilds/1" }, null]) {
    dmChannelBody = body;
    fetchCalls.length = 0;
    const { token } = await mintSession();
    const res = await doInitiate(token, { discordId: VALID_SNOWFLAKE });
    assert.equal(res.status, 502, JSON.stringify(body));
    assert.ok(!fetchCalls.some((c) => /\/channels\/[^/]+\/messages$/.test(c.url.pathname)), `no message post for ${JSON.stringify(body)}`);
    assert.equal(mergeCodes.length, 0);
  }
});

test("a DM failure never leaks the Discord response body", async () => {
  dmSendOk = false;
  const { token } = await mintSession();
  const text = await (await doInitiate(token, { discordId: VALID_SNOWFLAKE })).text();
  assert.ok(!text.includes("DM CLOSED"));
});

test("initiate-merge never echoes the bot token", async () => {
  const { token } = await mintSession();
  const text = await (await doInitiate(token, { discordId: VALID_SNOWFLAKE })).text();
  assert.ok(!text.includes("a-bot-token"));
});

test("the PER-TARGET bucket stops an attacker hammering ONE victim id", async () => {
  const { token } = await mintSession();
  for (let i = 0; i < 3; i++) {
    assert.equal((await doInitiate(token, { discordId: VALID_SNOWFLAKE })).status, 200, `attempt ${i + 1}`);
  }
  assert.equal((await doInitiate(token, { discordId: VALID_SNOWFLAKE })).status, 429);
});

test("the GLOBAL bucket stops one account DMing MANY distinct snowflakes", async () => {
  // Without it, the per-target bucket alone gives every new victim id a fresh
  // budget — one account could DM hundreds of people.
  const { token } = await mintSession();
  let sent = 0;
  for (let i = 0; i < 20; i++) {
    const id = String(100000000000000000n + BigInt(i));
    const res = await doInitiate(token, { discordId: id });
    if (res.status === 200) sent++;
    else { assert.equal(res.status, 429); break; }
  }
  assert.ok(sent <= 10, `global cap should stop at ~10 DMs, sent ${sent}`);
});

test("the per-target bucket is scoped per (user, target) — a second user is unaffected", async () => {
  const a = await mintSession();
  for (let i = 0; i < 4; i++) await doInitiate(a.token, { discordId: VALID_SNOWFLAKE });
  assert.equal((await doInitiate(a.token, { discordId: VALID_SNOWFLAKE })).status, 429);
  const b = await mintSession();
  assert.equal((await doInitiate(b.token, { discordId: VALID_SNOWFLAKE })).status, 200);
});

// ── 3: confirm-merge — byte compare, code lifecycle ──────────────────────────

// Stores what initiate-merge stores: the HMAC of `code`, never the code.
function seedCode(userId: string, code = "ABCDEF123456", ttlMs = 10 * 60_000): void {
  mergeCodes.push({
    userId, discordId: VALID_SNOWFLAKE, code: discordMergeCodeMac(userId, VALID_SNOWFLAKE, code),
    expiresAt: new Date(Date.now() + ttlMs),
  });
}

test("confirm-merge with no pending code is a 400", async () => {
  const { token } = await mintSession();
  const res = await doConfirm(token, { code: "ABCDEF123456" });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /request a code/i);
});

test("an EXPIRED code is a 400 and is deleted", async () => {
  const { token, userId } = await mintSession();
  seedCode(userId, "ABCDEF123456", -1000);
  const res = await doConfirm(token, { code: "ABCDEF123456" });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /expired/i);
  assert.equal(mergeCodes.length, 0);
});

test("the expired-code cleanup uses deleteMany so a concurrent double-submit can't 500", async () => {
  const { token, userId } = await mintSession();
  seedCode(userId, "ABCDEF123456", -1000);
  await doConfirm(token, { code: "ABCDEF123456" });
  assert.ok(opsOf("discordMergeCode.deleteMany").length > 0);
  assert.equal(opsOf("discordMergeCode.delete").length, 0, "a bare delete would throw P2025 on the loser");
});

test("a WRONG code is 400 and leaves the pending code intact for a retry", async () => {
  const { token, userId } = await mintSession();
  seedCode(userId);
  const res = await doConfirm(token, { code: "000000000000" });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, "Incorrect code.");
  assert.equal(mergeCodes.length, 1, "a typo must not burn the code");
});

for (const [label, supplied] of [
  ["a 12-CHARACTER multibyte string", "ÄÄÄÄÄÄÄÄÄÄÄÄ"],
  ["emoji padding to 12 units", "🙂🙂🙂🙂🙂🙂"],
  ["a mixed multibyte code", "ABCDEF12345Ä"],
] as const) {
  test(`confirm-merge with ${label} is a clean 400, NOT a 500`, async () => {
    // The bug: a .length comparison passes for 12 UTF-16 units while the Buffer
    // is 24 bytes, and timingSafeEqual then throws RangeError out of an un-try'd
    // expression — a 500 that still burns a rate-limit slot.
    const { token, userId } = await mintSession();
    seedCode(userId);
    const res = await doConfirm(token, { code: supplied });
    assert.equal(res.status, 400, `${label} produced ${res.status}`);
    assert.equal((await res.json()).error, "Incorrect code.");
  });
}

test("a shorter and a longer code are both clean 400s", async () => {
  const { token, userId } = await mintSession();
  seedCode(userId);
  for (const code of ["A", "ABCDEF1234567890"]) {
    const res = await doConfirm(token, { code });
    assert.equal(res.status, 400);
  }
});

test("the code comparison is case-insensitive on input (uppercased before compare)", async () => {
  const { token, userId } = await mintSession();
  seedCode(userId, "ABCDEF123456");
  const res = await doConfirm(token, { code: "  abcdef123456  " });
  assert.equal(res.status, 200, "a lower-case paste with whitespace should still verify");
});

test("a CORRECT code merges, consumes the code and reports the migration count", async () => {
  const { token, userId } = await mintSession();
  seedCode(userId);
  const res = await doConfirm(token, { code: "ABCDEF123456" });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.discordId, VALID_SNOWFLAKE);
  assert.equal(mergeCodes.length, 0, "the code is consumed on success");
});

test("a FAILED merge does NOT burn the code — the user must be able to retry — and answers 500, not a 409 conflict", async () => {
  mergeThrows = true;
  const { token, userId } = await mintSession();
  seedCode(userId);
  const res = await doConfirm(token, { code: "ABCDEF123456" });
  // A server failure (DB outage, tx timeout) is not a conflict the user can
  // resolve: only DiscordAlreadyLinkedError answers 409.
  assert.equal(res.status, 500);
  assert.equal((await res.json()).error, "Could not link accounts.");
  assert.equal(mergeCodes.length, 1, "a transient merge failure must leave the code redeemable");
  assert.ok(
    errors.some((e) => e.startsWith("[discord/confirm-merge]") && e.includes("simulated merge failure")),
    "a failed account merge leaves a trace",
  );
});

test("a Discord id already linked to ANOTHER real account is a 409 saying so — the expected refusal is not logged as a failure", async () => {
  const { token, userId } = await mintSession();
  appUsers.push({ id: "someone-else", email: "else@example.com", role: "USER", discordId: VALID_SNOWFLAKE, permissions: 0n, deactivatedAt: null });
  seedCode(userId);
  const res = await doConfirm(token, { code: "ABCDEF123456" });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error, "This Discord account is already linked to another user.");
  assert.ok(!errors.some((e) => e.startsWith("[discord/confirm-merge]")));
});

test("a Discord id whose @discord.local shadow an admin DEACTIVATED is refused 403 — the merge would lift the deactivation", async () => {
  const { token, userId } = await mintSession();
  appUsers.push({
    id: "shadow", email: `${VALID_SNOWFLAKE}@discord.local`, role: "USER",
    discordId: VALID_SNOWFLAKE, permissions: 0n, deactivatedAt: new Date(),
  });
  seedCode(userId);
  const res = await doConfirm(token, { code: "ABCDEF123456" });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error, "Could not link account: This account has been deactivated.");
  assert.ok(!errors.some((e) => e.startsWith("[discord/confirm-merge]")), "the expected refusal is not logged as a failure");
  assert.equal(appUsers.find((u) => u.id === userId)?.discordId ?? null, null, "nothing was linked");
});

test("confirm-merge grants roles from the account's own row: a local-password account gets no Plex role", async () => {
  settings.set("discordPlexRoleId", "777777777777777777");
  const { token, userId } = await mintSession({ passwordHash: "scrypt:2:stub" });
  seedCode(userId);
  assert.equal((await doConfirm(token, { code: "ABCDEF123456" })).status, 200);
  const puts = fetchCalls.filter((c) => c.method === "PUT").map((c) => c.url.pathname.split("/roles/")[1]);
  const deletes = fetchCalls.filter((c) => c.method === "DELETE").map((c) => c.url.pathname.split("/roles/")[1]);
  assert.deepEqual(puts, ["111222333444555666"], "the linked role only");
  assert.deepEqual(deletes, ["777777777777777777"], "the Plex role is a managed role it doesn't qualify for");
});

test("the success path consumes the code with deleteMany, not delete", async () => {
  // A concurrent duplicate submit races both callers past the merge; the loser's
  // bare delete would throw P2025 and turn a SUCCEEDED link into a 409.
  const { token, userId } = await mintSession();
  seedCode(userId);
  await doConfirm(token, { code: "ABCDEF123456" });
  assert.ok(opsOf("discordMergeCode.deleteMany").length > 0);
  assert.equal(opsOf("discordMergeCode.delete").length, 0);
});

test("PIN: a row stored before codes were hashed reads as EXPIRED and is deleted — its plaintext never redeems", async () => {
  // The documented upgrade behaviour: one resend. Comparing the plaintext would
  // keep a path where a stored value is the credential.
  const { token, userId } = await mintSession();
  mergeCodes.push({ userId, discordId: VALID_SNOWFLAKE, code: "ABCDEF123456", expiresAt: new Date(Date.now() + 60_000) });
  const res = await doConfirm(token, { code: "ABCDEF123456" });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /expired/i);
  assert.equal(mergeCodes.length, 0, "the legacy row is cleared so a new code can be sent");
  assert.equal(opsOf("$transaction").length, 0, "nothing is merged");
});

test("PIN: the stored MAC itself is not a redeemable code, and the MAC binds the user and the Discord id", async () => {
  const { token, userId } = await mintSession();
  seedCode(userId);
  const asTyped = await doConfirm(token, { code: mergeCodes[0].code });
  assert.equal(asTyped.status, 400);
  assert.equal((await asTyped.json()).error, "Incorrect code.");
  // The same code, but the row now names a different Discord account.
  mergeCodes[0].discordId = "876543210987654321";
  const moved = await doConfirm(token, { code: "ABCDEF123456" });
  assert.equal(moved.status, 400);
  assert.equal((await moved.json()).error, "Incorrect code.");
  assert.equal(opsOf("$transaction").length, 0);
});

test("PIN: the code is consumed INSIDE the merge transaction, by the exact row that was verified", async () => {
  const { token, userId } = await mintSession();
  seedCode(userId);
  const stored = mergeCodes[0].code;
  assert.equal((await doConfirm(token, { code: "ABCDEF123456" })).status, 200);
  const deletes = opsOf("discordMergeCode.deleteMany").map((o) => o.args);
  assert.deepEqual(deletes, [{ userId, discordId: VALID_SNOWFLAKE, code: stored, inTx: true }]);
});

test("PIN: a concurrent double-submit merges ONCE, and both callers are told the link succeeded", async () => {
  const { token, userId } = await mintSession();
  seedCode(userId);
  gateMergeReads(2); // both requests are past the read before either claims
  const [a, b] = await Promise.all([
    doConfirm(token, { code: "ABCDEF123456" }),
    doConfirm(token, { code: "ABCDEF123456" }),
  ]);
  assert.deepEqual([a.status, b.status], [200, 200]);
  const links = opsOf("user.update").filter((o) => (o.args as { data?: { discordId?: string } }).data?.discordId === VALID_SNOWFLAKE);
  assert.equal(links.length, 1, "the loser's claim finds nothing, so it never links");
  assert.equal(mergeCodes.length, 0);
});

test("a code RE-SENT between the check and the claim is not consumed by the old one", async () => {
  // The claim names the verified row; a fresh initiate-merge replaced it, so the
  // claim takes nothing and the newer code stays redeemable.
  const { token, userId } = await mintSession();
  seedCode(userId);
  gateMergeReads(2); // only one request comes, so the read stays parked until released
  const pending = doConfirm(token, { code: "ABCDEF123456" });
  for (let i = 0; i < 50 && mergeReadGate?.arrived !== 1; i++) await new Promise((r) => setTimeout(r, 0));
  assert.equal(mergeReadGate?.arrived, 1, "the confirm must have read the old code");
  // Replace the code the way initiate-merge's upsert does, then let it continue.
  mergeCodes[0].code = discordMergeCodeMac(userId, VALID_SNOWFLAKE, "111111111111");
  mergeReadGate?.release();
  const res = await pending;
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /request a code/i);
  assert.equal(mergeCodes.length, 1, "the newer code survives");
});

test("confirm-merge is rate-limited, and hitting the limit WIPES the pending code", async () => {
  const { token, userId } = await mintSession();
  for (let i = 0; i < 5; i++) {
    seedCode(userId);
    await doConfirm(token, { code: "000000000000" });
    mergeCodes = mergeCodes.filter((c) => c.userId !== userId);
  }
  seedCode(userId);
  const res = await doConfirm(token, { code: "000000000000" });
  assert.equal(res.status, 429);
  assert.equal(mergeCodes.length, 0, "the pending code is wiped when the limiter trips");
});

test("confirm-merge caps its body (guardrail 30)", async () => {
  // Seed a live code first, and demand exactly 413. Without a seeded code an
  // UNCAPPED route parses the 32 KB body and answers 400 "request a code", so
  // `400 || 413` passed whether or not the cap existed; 413 is the only status
  // the cap itself can produce, from either the Content-Length or the post-read
  // byte check.
  const { token, userId } = await mintSession();
  seedCode(userId);
  const huge = JSON.stringify({ code: "z".repeat(32 * 1024) });
  const res = await doConfirm(token, undefined, huge);
  assert.equal(res.status, 413);
});

// ── 4: unlink reads before clearing, revokes after committing ────────────────

test("unlink clears discordId and reports ok", async () => {
  const { token, userId } = await mintSession({ discordId: VALID_SNOWFLAKE });
  const res = await doUnlink(token);
  assert.equal(res.status, 200);
  assert.equal(appUsers.find((u) => u.id === userId)!.discordId, null);
});

test("unlink drops the caller's pending link token and merge code", async () => {
  const { token, userId } = await mintSession({ discordId: VALID_SNOWFLAKE });
  linkTokens.push({ userId, token: "pending-hash", expiresAt: new Date(Date.now() + 60_000), discordId: null });
  mergeCodes.push({ userId, discordId: VALID_SNOWFLAKE, code: "pending-mac", expiresAt: new Date(Date.now() + 60_000) });
  const res = await doUnlink(token);
  assert.equal(res.status, 200);
  assert.equal(linkTokens.some((t) => t.userId === userId), false, "the pending /link code must not survive an unlink");
  assert.equal(mergeCodes.some((c) => c.userId === userId), false, "the pending merge code must not survive an unlink");
});

test("unlink READS the id before clearing it — proven by the revoke actually firing", async () => {
  // Asserted through the CONSEQUENCE rather than op ordering: session resolution
  // also issues a user.findUnique, so an index comparison matches that one and
  // passes even when the route reads after its own write. What a read-after-write
  // actually produces is prev.discordId === null and therefore NO revoke — which
  // is the failure that matters, because the user keeps every role Summonarr
  // granted them, admin included, with no way to lose it.
  const { token } = await mintSession({ discordId: VALID_SNOWFLAKE });
  await doUnlink(token);
  await waitForDiscordCall();
  const revoke = fetchCalls.filter((c) => c.url.hostname === "discord.com");
  assert.ok(revoke.length > 0, "unlinking a linked account must trigger a role revoke");
  assert.ok(
    revoke.some((c) => c.url.pathname.includes(VALID_SNOWFLAKE)),
    `the revoke must target the previously-linked id: ${revoke.map((c) => c.url.pathname).join(", ")}`,
  );
});

test("unlink revokes roles only AFTER the clearing write commits (guardrail 27)", async () => {
  const { token, userId } = await mintSession({ discordId: VALID_SNOWFLAKE });
  await doUnlink(token);
  // The DB write is durable before the fire-and-forget revoke is awaited.
  assert.equal(appUsers.find((u) => u.id === userId)?.discordId, null);
  await waitForDiscordCall();
  assert.ok(fetchCalls.some((c) => c.url.hostname === "discord.com"));
});

test("a THROWING clearing write revokes NOTHING — the guardrail-27 ordering pin", async () => {
  // The ordering is only observable through the FAILURE path. On the happy path
  // the update is awaited before the response either way, and the revoke's own
  // feature-flag + Setting reads put its fetch several turns later — so hoisting
  // the revoke above the write still leaves discordId null at assert time and
  // still logs user.update first. Every op-order or eventual-arrival assertion
  // therefore passes on the reordered route. Make the write fail and the two
  // orders diverge for real: revoke-first has already told Discord to strip the
  // member's roles for an unlink that never committed.
  const { token } = await mintSession({ discordId: VALID_SNOWFLAKE });
  userUpdateThrows = true;
  await assert.rejects(doUnlink(token), /simulated write failure/);
  await waitForDiscordCall();
  assert.deepEqual(
    fetchCalls.filter((c) => c.url.hostname === "discord.com").map((c) => c.url.pathname),
    [],
    "no role may be revoked when the clearing write never committed",
  );
});

test("unlinking an account with NO discord link is a harmless no-op", async () => {
  const { token } = await mintSession({ discordId: null });
  const res = await doUnlink(token);
  assert.equal(res.status, 200);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(fetchCalls, [], "nothing to revoke, so no Discord call");
});

test("a failing role revoke never fails the unlink — the account is already unlinked", async () => {
  roleCallsOk = false;
  const { token, userId } = await mintSession({ discordId: VALID_SNOWFLAKE });
  const res = await doUnlink(token);
  assert.equal(res.status, 200);
  await new Promise((r) => setImmediate(r));
  assert.equal(appUsers.find((u) => u.id === userId)!.discordId, null);
});

test("unlink only ever touches the CALLER's row", async () => {
  const me = await mintSession({ discordId: VALID_SNOWFLAKE });
  const them = await mintSession({ discordId: "987654321098765432" });
  await doUnlink(me.token);
  assert.equal(appUsers.find((u) => u.id === them.userId)!.discordId, "987654321098765432");
  const where = (opsOf("user.updateMany")[0].args as { where: { id: string } }).where;
  assert.equal(where.id, me.userId);
});

test("unlink is audited", async () => {
  const { token } = await mintSession({ discordId: VALID_SNOWFLAKE });
  await doUnlink(token);
  for (const t of afterTasks.splice(0)) await t();
  assert.equal(opsOf("auditLog.create").length, 1);
});

test("unlinking an account with NO link audits nothing — nothing was unlinked", async () => {
  const { token } = await mintSession({ discordId: null });
  assert.equal((await doUnlink(token)).status, 200);
  for (const t of afterTasks.splice(0)) await t();
  assert.equal(opsOf("auditLog.create").length, 0);
  assert.equal(opsOf("user.updateMany").length, 0, "no write when there is no link to clear");
});

test("unlink clears the id it READ: a link that changed in between is cleared on the new id and only THAT id's roles are revoked", async () => {
  const NEW_SNOWFLAKE = "987654321098765432";
  const { token, userId } = await mintSession({ discordId: VALID_SNOWFLAKE });
  // A confirm-merge links another Discord account right after the unlink's
  // first read: the compare-and-swap on the old id must miss, never clear the
  // new link while revoking the old id's roles.
  let reads = 0;
  const realFindUnique = (prisma as unknown as { user: { findUnique: (a: { where: { id?: string } }) => Promise<unknown> } }).user.findUnique;
  (prisma as unknown as { user: { findUnique: unknown } }).user.findUnique = async (a: { where: { id?: string }; select?: { discordId?: boolean } }) => {
    const row = await realFindUnique(a);
    if (a.where.id === userId && a.select?.discordId && Object.keys(a.select).length === 1 && ++reads === 1) {
      appUsers.find((u) => u.id === userId)!.discordId = NEW_SNOWFLAKE;
    }
    return row;
  };
  try {
    assert.equal((await doUnlink(token)).status, 200);
  } finally {
    (prisma as unknown as { user: { findUnique: unknown } }).user.findUnique = realFindUnique;
  }
  assert.equal(appUsers.find((u) => u.id === userId)!.discordId, null, "the account ends up unlinked");
  const cas = opsOf("user.updateMany").map((o) => (o.args as { where: { discordId: string } }).where.discordId);
  assert.deepEqual(cas, [VALID_SNOWFLAKE, NEW_SNOWFLAKE], "the stale clear missed and the retry cleared the id it re-read");
  await waitForDiscordCall();
  const revoked = fetchCalls.filter((c) => c.url.hostname === "discord.com").map((c) => c.url.pathname);
  assert.ok(revoked.length > 0 && revoked.every((p) => p.includes(NEW_SNOWFLAKE)), `only the unlinked id's roles are revoked: ${revoked.join(", ")}`);
});

// ── status ───────────────────────────────────────────────────────────────────

test("status reports the caller's own link state", async () => {
  const linked = await mintSession({ discordId: VALID_SNOWFLAKE });
  assert.deepEqual(await (await doStatus(linked.token)).json(), { discordId: VALID_SNOWFLAKE, linked: true });
  const unlinked = await mintSession({ discordId: null });
  assert.deepEqual(await (await doStatus(unlinked.token)).json(), { discordId: null, linked: false });
});

test("status is scoped to the caller — it cannot report another user's link", async () => {
  const me = await mintSession({ discordId: null });
  await mintSession({ discordId: VALID_SNOWFLAKE });
  const body = await (await doStatus(me.token)).json();
  assert.equal(body.discordId, null);
  const where = (opsOf("user.findUnique")[0].args as { id: string });
  assert.equal(where.id, me.userId);
});

// ── admin routes ─────────────────────────────────────────────────────────────

// ── the integration switch covers linking (features.ts) ──────────────────────

test("with feature.integration.discord OFF, generate-link, initiate-merge and confirm-merge refuse before any work; unlink still works", async () => {
  settings.set("feature.integration.discord", "false");
  invalidateFeatureFlagCache();
  const { token, userId } = await mintSession({ discordId: VALID_SNOWFLAKE });
  seedCode(userId);

  for (const res of [
    await doGenerate(token),
    await doInitiate(token, { discordId: VALID_SNOWFLAKE }),
    await doConfirm(token, { code: "ABCDEF123456" }),
  ]) {
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error, "The Discord integration is disabled.");
  }
  assert.deepEqual(fetchCalls, [], "nobody is DM'd");
  assert.equal(opsOf("discordLinkToken.upsert").length, 0, "no link code is minted");
  assert.equal(opsOf("discordMergeCode.upsert").length, 0, "no merge code is stored");
  assert.equal(opsOf("$transaction").length, 0, "nothing is merged");
  assert.equal(mergeCodes.length, 1, "the pending code is not even rate-limit-wiped");

  // A user can always remove a link.
  assert.equal((await doUnlink(token)).status, 200);
  assert.equal(appUsers.find((u) => u.id === userId)!.discordId, null);
});

test("sync-roles is a no-op when nobody is linked", async () => {
  const { token } = await mintSession({ role: "ADMIN", permissions: Permission.ADMIN });
  const res = await doSyncRoles(token);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { synced: 0 });
  assert.deepEqual(fetchCalls, []);
});

test("sync-roles only selects users that actually have a discordId", async () => {
  const { token } = await mintSession({ role: "ADMIN", permissions: Permission.ADMIN });
  appUsers.push(
    { id: "l1", email: "l1@example.com", role: "USER", discordId: VALID_SNOWFLAKE, permissions: 0n, deactivatedAt: null },
    { id: "u1", email: "u1@example.com", role: "USER", discordId: null, permissions: 0n, deactivatedAt: null },
  );
  const body = await (await doSyncRoles(token)).json();
  assert.equal(body.synced, 1);
  const where = opsOf("user.findMany")[0].args as { discordId?: { not?: null } };
  assert.deepEqual(where.discordId, { not: null });
});

test("PIN: sync-roles skips SHADOW accounts — a real snowflake is not a real link", async () => {
  // The bot creates a User row for anyone who runs a slash command, with their
  // real discordId and a synthetic discord_<id>@discord.local email. Nobody has
  // linked those to a real account, so granting them the linked/server roles
  // hands out guild perks to people who never linked. discordId alone cannot
  // tell them apart — the email suffix is the only discriminator.
  const { token } = await mintSession({ role: "ADMIN", permissions: Permission.ADMIN });
  appUsers.push(
    { id: "real", email: "real@example.com", role: "USER", discordId: VALID_SNOWFLAKE, permissions: 0n, deactivatedAt: null },
    { id: "shadow", email: `discord_${VALID_SNOWFLAKE}@discord.local`, role: "USER", discordId: "222222222222222222", permissions: 0n, deactivatedAt: null },
  );

  const body = await (await doSyncRoles(token)).json();

  assert.equal(body.synced, 1, "only the genuinely linked account is synced");
  const granted = fetchCalls.filter((c) => c.method === "PUT").map((c) => c.url.pathname);
  assert.ok(
    granted.every((p) => p.includes(VALID_SNOWFLAKE)),
    `no role may be granted to the shadow account: ${granted.join(", ")}`,
  );
});

test("PIN: sync-roles STRIPS Summonarr-managed roles from a deactivated account", async () => {
  // Deactivation leaves role, permissions and discordId intact (guardrail 33
  // disables, it does not scrub), and assignDiscordRolesOnLink's diff only runs
  // while an account is linked — so a banned admin kept the Discord admin role
  // forever. revokeDiscordRolesOnUnlink is otherwise only reachable from an
  // explicit /unlink a banned user never performs. Skipping is not enough.
  const { token } = await mintSession({ role: "ADMIN", permissions: Permission.ADMIN });
  appUsers.push(
    { id: "banned", email: "banned@example.com", role: "ADMIN", discordId: VALID_SNOWFLAKE, permissions: 0n, deactivatedAt: new Date() },
  );

  const body = await (await doSyncRoles(token)).json();

  assert.equal(body.synced, 0, "a deactivated account is never granted roles");
  assert.equal(body.revoked, 1, "…it is actively stripped instead");
  assert.deepEqual(fetchCalls.filter((c) => c.method === "PUT"), [], "no grants for a banned user");
  assert.ok(fetchCalls.some((c) => c.method === "DELETE"), "managed roles are revoked");
});

test("a failing Discord role call does not fail the whole sync — and is counted as failed, not synced", async () => {
  roleCallsOk = false;
  const { token } = await mintSession({ role: "ADMIN", permissions: Permission.ADMIN });
  appUsers.push({ id: "l1", email: "l1@example.com", role: "USER", discordId: VALID_SNOWFLAKE, permissions: 0n, deactivatedAt: null });
  const res = await doSyncRoles(token);
  assert.equal(res.status, 200, "settleLimit isolates per-user failures");
  const body = await res.json();
  assert.equal(body.synced, 0, "a member Discord refused was not synced");
  assert.equal(body.failed, 1);
});

test("sync-roles with the integration OFF syncs nobody and calls nothing", async () => {
  settings.set("feature.integration.discord", "false");
  invalidateFeatureFlagCache();
  const { token } = await mintSession({ role: "ADMIN", permissions: Permission.ADMIN });
  appUsers.push({ id: "l1", email: "l1@example.com", role: "USER", discordId: VALID_SNOWFLAKE, permissions: 0n, deactivatedAt: null });
  const body = await (await doSyncRoles(token)).json();
  assert.equal(body.synced, 0);
  assert.equal(body.skipped, 1);
  assert.deepEqual(fetchCalls, []);
});

test("sync-roles gives an OIDC account no server role, and a Plex one the Plex role", async () => {
  settings.set("discordPlexRoleId", "777777777777777777");
  const { token } = await mintSession({ role: "ADMIN", permissions: Permission.ADMIN });
  appUsers.push(
    { id: "oidc-1", email: "o@example.com", role: "USER", discordId: "200000000000000001", permissions: 0n, deactivatedAt: null, plexUserId: null, jellyfinUserId: null, passwordHash: null },
    { id: "plex-1", email: "p@example.com", role: "USER", discordId: "200000000000000002", permissions: 0n, deactivatedAt: null, plexUserId: "12345", jellyfinUserId: null, passwordHash: null },
  );
  oidcUserIds.add("oidc-1");
  await doSyncRoles(token);
  const grants = (member: string) =>
    fetchCalls.filter((c) => c.method === "PUT" && c.url.pathname.includes(`/members/${member}/`)).map((c) => c.url.pathname.split("/roles/")[1]);
  assert.deepEqual(grants("200000000000000001"), ["111222333444555666"]);
  assert.deepEqual(grants("200000000000000002").sort(), ["111222333444555666", "777777777777777777"]);
});

test("sync-roles is audited with the count", async () => {
  const { token } = await mintSession({ role: "ADMIN", permissions: Permission.ADMIN });
  appUsers.push({ id: "l1", email: "l1@example.com", role: "USER", discordId: VALID_SNOWFLAKE, permissions: 0n, deactivatedAt: null });
  await doSyncRoles(token);
  for (const t of afterTasks.splice(0)) await t();
  const data = (opsOf("auditLog.create")[0].args as { data: { target: string; details: string; provider: string | null } }).data;
  assert.equal(data.target, "discord:sync-roles");
  assert.equal(JSON.parse(data.details).syncedCount, 1);
  assert.equal(JSON.parse(data.details).failedCount, 0);
  assert.equal(data.provider, "credentials", "the audit row carries the request context (auditContext)");
});

test("register-commands is 400 without a bot token or client id, and calls nothing", async () => {
  const { token } = await mintSession({ role: "ADMIN", permissions: Permission.ADMIN });
  for (const missing of ["discordBotToken", "discordClientId"]) {
    settings.set("discordBotToken", "a-bot-token");
    settings.set("discordClientId", "999888777666555444");
    settings.delete(missing);
    fetchCalls.length = 0;
    const res = await doRegister(token);
    assert.equal(res.status, 400, `missing ${missing} should 400`);
    assert.deepEqual(fetchCalls, []);
  }
});

test("register-commands registers GLOBALLY when no guild is set", async () => {
  settings.delete("discordGuildId"); // the shared fixture configures one
  const { token } = await mintSession({ role: "ADMIN", permissions: Permission.ADMIN });
  const res = await doRegister(token);
  assert.equal(res.status, 200);
  const call = fetchCalls.find((c) => c.url.pathname.includes("/commands"))!;
  assert.ok(!call.url.pathname.includes("/guilds/"), "no guild id ⇒ global registration");
  assert.equal(call.method, "PUT");
});

test("register-commands scopes to the GUILD when one is configured", async () => {
  settings.set("discordGuildId", "555444333000111222");
  const { token } = await mintSession({ role: "ADMIN", permissions: Permission.ADMIN });
  const body = await (await doRegister(token)).json();
  const call = fetchCalls.find((c) => c.url.pathname.includes("/commands"))!;
  assert.match(call.url.pathname, /\/guilds\/555444333000111222\/commands$/);
  assert.match(body.message, /guild 555444333000111222/);
});

test("register-commands maps an upstream failure to 502 without leaking the body", async () => {
  registerOk = false;
  const { token } = await mintSession({ role: "ADMIN", permissions: Permission.ADMIN });
  const res = await doRegister(token);
  assert.equal(res.status, 502);
  const text = await res.text();
  assert.ok(!text.includes("REGISTER SECRET DETAIL"));
  assert.ok(errors.some((e) => e.includes("[discord]")));
});

test("register-commands never echoes the bot token", async () => {
  const { token } = await mintSession({ role: "ADMIN", permissions: Permission.ADMIN });
  const text = await (await doRegister(token)).text();
  assert.ok(!text.includes("a-bot-token"));
});

test("every discord.com call goes to discord.com and nowhere else", async () => {
  const { token } = await mintSession({ role: "ADMIN", permissions: Permission.ADMIN });
  await doRegister(token);
  const user = await mintSession();
  await doInitiate(user.token, { discordId: VALID_SNOWFLAKE });
  assert.ok(fetchCalls.length > 0);
  for (const c of fetchCalls) assert.equal(c.url.hostname, "discord.com");
});

