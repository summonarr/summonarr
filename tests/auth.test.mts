// Unit tests for the auth ORCHESTRATION layer (src/lib/auth.ts and the
// auth-*.ts modules it re-exports: one per sign-in step, plus the session mint)
// — the modules that wire the owned-elsewhere primitives into sign-in flows,
// session mints, and revocation. Everything is imported through auth.ts, the
// one entry point importers use. The contracts pinned here:
//
//   auth() — the JWT-only session read (guardrail 29's personalization side):
//   a valid cookie maps to the exact SummonarrSession shape (role-preset
//   permission fallback, ADMIN superbit OR-in), absent/expired/tampered all
//   read null, and the WHOLE read runs with the DB stub LOCKED (every prisma
//   access throws) — proving auth() never touches the DB, the distinction
//   authActive() exists to close.
//
//   authorizeWithCredentials — every refusal is as load-bearing as the accept:
//   guard clauses (missing fields, oversized password) refuse with ZERO DB
//   reads; disableLocalLogin refuses VALID credentials; unknown account and
//   wrong password refuse identically (audit reason invalid_credentials) and
//   only a genuine failed verify keeps an account-bucket hit (each attempt
//   reserves a hit up front and a success refunds it); a tripped account bucket
//   refuses BEFORE the user lookup and is keyed on the NORMALIZED email (a
//   case-variant spray can't dodge it); a tripped per-IP bucket refuses even
//   correct credentials; the accept returns the full DeviceMeta payload and
//   finds the user under the NFKC/lowercase/trim-normalized email.
//
//   authorizeWithPlex — fail-closed matrix on a scripted plex.tv wire:
//   zero configured instances refuses outright (no fetch — the unscoped
//   friend-list hole), a friend on a configured server's allowlist is
//   provisioned (numeric plex id coerced to a string sub, token cache bound,
//   notification email synced), and a stranger with a VALID plex token but no
//   share on any configured machineIdentifier is refused with no row minted.
//   The membership gate loops configured instances first-match-wins (default
//   first): a friend only on a NAMED instance is admitted via that instance's
//   own token/url/machine-id, one down server doesn't block a healthy one,
//   each instance's AdminEmail admits per instance, and a blank-config
//   instance is skipped rather than fatal.
//
//   findOrCreate{Plex,Jellyfin,Oidc}User — provider-subject binding is the
//   only identity anchor: an existing sub match returns that row's identity
//   (role preserved) regardless of the reported email; an email collision with
//   an unbound row returns PROVIDER_REBIND_REQUIRED and mutates nothing (the
//   account-takeover guard); the pre-setup bootstrap gate returns
//   PROVIDER_SETUP_REQUIRED from all three creators until setup completes, an
//   admin exists, or SUMMONARR_ALLOW_OAUTH_FIRST_ADMIN=true (which mints a
//   plain USER — never an ADMIN); creates seed role USER + the USER preset
//   bitmask with sanitized names and normalized emails; the OIDC create issues
//   a TOP-LEVEL account.create inside the $transaction (the shape guardrail 7a
//   depends on) with the raw tokens passed through for the extension.
//
//   authorizeWithJellyfin(+QuickConnect) — the fail-closed membership gate:
//   valid Jellyfin credentials alone do NOT sign in (unknown and
//   inactive-MediaServerUser accounts refuse with reason not_authorized); an
//   active synced member and a returning bound user pass (the latter with a
//   name refresh); jellyfinRestrictSignIn="false" opens the gate; an
//   unconfigured URL and a 401 wire both refuse; the QuickConnect per-secret
//   bucket (hashed into the limiter key) refuses before any fetch.
//
//   signInAndMintSession — the mint: SignInResult/JWT claim shape (permissions
//   claim read from the DB row, uaFingerprint/deviceLabel carried), the
//   AuthSession row upsert (deviceType/label/ip), the AUTH_LOGIN audit row
//   carrying an emailHash and never the raw email, mediaServer provider-pinned
//   for plex vs DB-resolved for credentials, the TTL decision table
//   (desktop/mobile/rememberMe/native) where a native (X-Summonarr-Client)
//   sign-in gets the never-expiring sentinel deadline on the header ALONE —
//   rememberMe/device class don't matter (guardrail 6c) — while a spoofed
//   mobile UA + rememberMe without the header stays at maxDuration (guardrail
//   6b) — and first-admin promotion firing for credentials only (OIDC
//   pre-setup stays USER; the env flag opts in).
//
//   revokeSessionById / revokeAllUserSessions — DB write FIRST, in-memory mark
//   AFTER commit (guardrail 27: a failed transaction propagates and leaves NO
//   mark); a single revoke leaves the per-user sessionsRevokedAt cutoff alone,
//   while revoke-all stamps a fresh cutoff and marks every session plus the user.
//
// Owned elsewhere (not re-tested here): scrypt verify matrix
// (password-hash.test), JWT sign/verify + alg pinning (session-jwt.test),
// cookie naming (session-cookie.test), DB-checked refresh/rotation
// (session-refresh-rotation.test, session-server.test), the force-revalidate
// ledger internals (session-revocation.test), the token-in-body gate
// (sign-in-response.test), limiter + getClientIp anti-spoof (rate-limit.test),
// audit writer field mapping (audit.test), fingerprint classification
// (ua-fingerprint.test), permission bit math (permissions.test), email NFKC
// rules (email-normalize.test), sanitize matrix (sanitize.test), the
// Plex/Jellyfin wire clients (plex.test, jellyfin.test), the membership-cache
// slow path (plex-membership.test), and authActive()'s full request path
// (maintenance.test drives it end-to-end through maintenanceGuard).
// initializeTokenOnSignIn is exercised through signInAndMintSession (its only
// production caller path here); invalidateUserSession is a one-line delegate
// to the ledger owned by session-revocation.test.
//
// No DB or network: globalThis.prisma is pre-seeded with a recording,
// lockable in-memory fake BEFORE the module graph loads (poster-cache.test
// pattern), globalThis.fetch is scripted per URL, and dns/promises.lookup is
// stubbed for the plex.tv SSRF resolve (admin-configured base URLs are IP
// literals, which skip DNS entirely). Flows that reach next/headers
// cookies()/headers() run inside a synthetic Next request scope built from
// Next's real workAsyncStorage singletons (the maintenance.test technique).
// Rate-limit buckets are per-UA-hash under TRUST_PROXY-unset, so every test
// uses a unique UA tag for isolation.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, createHmac, hkdfSync } from "node:crypto";
import dns from "node:dns/promises";
import type { AuthorizedSignIn } from "../src/lib/auth.ts";

// Next's async-local-storage shim captures globalThis.AsyncLocalStorage at
// module load — assign it BEFORE anything pulls in next/headers.
(globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage = AsyncLocalStorage;

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32); // prisma.ts pulls in token-crypto
process.env.NEXTAUTH_SECRET = "auth-orchestration-test-secret-0123456789abcdef";
process.env.AUTH_URL = "http://localhost:3000"; // insecure context → unprefixed cookie name
delete process.env.TRUST_PROXY; // untrusted → per-UA-hash "unknown:" buckets
delete process.env.TRUSTED_PROXY_HOPS;
delete process.env.SUMMONARR_ALLOW_OAUTH_FIRST_ADMIN;
// Keep next/headers off its dev-warnings wrappers (they expect richer store
// shapes). Cast: next/types marks NODE_ENV readonly at the type level.
(process.env as Record<string, string | undefined>).NODE_ENV = "test";

// ── console capture (rate-limit warns at import; auth paths warn/error) ─────
const warns: string[] = [];
const errors: string[] = [];
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

// ── DNS stub (see tests/plex.test.mts for the rationale) ───────────────────
const fakeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;
if ((dns as { lookup: unknown }).lookup !== fakeLookup) {
  throw new Error("could not stub dns.lookup — aborting before a real DNS query can leave the process");
}

// ── in-memory DB state ──────────────────────────────────────────────────────
type UserRow = {
  id: string;
  email: string;
  name: string | null;
  role: string;
  permissions: bigint;
  passwordHash: string | null;
  plexUserId: string | null;
  jellyfinUserId: string | null;
  jellyfinInstance: string | null;
  image: string | null;
  notificationEmail: string | null;
  mediaServer: string | null;
  plexClientId: string | null;
  sessionsRevokedAt: Date | null;
  deactivatedAt: Date | null;
};
type AccountRow = {
  id: string;
  userId: string;
  type: string;
  provider: string;
  providerAccountId: string;
  issuer: string | null;
  access_token: string | null;
  refresh_token: string | null;
  id_token: string | null;
  expires_at: number | null;
};
type AuthSessionRow = {
  sessionId: string;
  userId: string;
  deviceType: string | null;
  deviceLabel: string | null;
  ipAddress: string | null;
  expiresAt: Date;
  createdAt: Date;
  lastSeenAt: Date;
};
type PlexCacheRow = {
  tokenHash: string;
  email: string;
  plexUserId: string | null;
  verifiedAt: Date;
  lastUsedAt: Date;
  expiresAt: Date;
};
type MsuRow = { id: string; source: string; serverInstance: string; sourceUserId: string; active: boolean; createdAt?: Date };
type AuditRow = {
  userId: string | null;
  userName: string;
  action: string;
  target: string;
  details: string | null;
  ipAddress: string | null;
  userAgent: string | null;
  provider: string | null;
  sessionId: string | null;
};

const users: UserRow[] = [];
const settings = new Map<string, string>();
const accounts: AccountRow[] = [];
const authSessions = new Map<string, AuthSessionRow>();
const plexCacheRows = new Map<string, PlexCacheRow>();
const mediaServerUsers: MsuRow[] = [];
const auditRows: AuditRow[] = [];
let userSeq = 0;
let accountSeq = 0;

// Every fake model method funnels through dbOp: it records the call for
// zero-DB-read assertions and THROWS while dbLocked — the mechanism that
// proves auth() is JWT-only.
const dbCalls: string[] = [];
let dbLocked = false;
let failTransactions = false;
function dbOp(name: string): void {
  if (dbLocked) throw new Error(`DB access (${name}) while locked — this path must be DB-free`);
  dbCalls.push(name);
}

// Every account lookup by (provider, subject), as the sign-in paths issued it.
const accountLookups: unknown[] = [];

function applySelect(
  row: Record<string, unknown>,
  select?: Record<string, boolean>,
): Record<string, unknown> {
  if (!select) return { ...row };
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(select)) if (select[key]) out[key] = row[key];
  return out;
}

type UserWhere = { id?: string; email?: string; plexUserId?: string; jellyfinUserId?: string; role?: string };
function findUserRow(where: UserWhere): UserRow | undefined {
  return users.find((u) =>
    where.id !== undefined ? u.id === where.id
    : where.email !== undefined ? u.email === where.email
    : where.plexUserId !== undefined ? u.plexUserId === where.plexUserId
    : where.jellyfinUserId !== undefined ? u.jellyfinUserId === where.jellyfinUserId
    : false,
  );
}

const models = {
  setting: {
    findUnique: async (args: { where: { key: string } }) => {
      dbOp("setting.findUnique");
      const value = settings.get(args.where.key);
      return value === undefined ? null : { key: args.where.key, value };
    },
    findMany: async (args: { where?: { key?: { in?: string[] } } }) => {
      dbOp("setting.findMany");
      const keys = args.where?.key?.in ?? [...settings.keys()];
      return keys.filter((k) => settings.has(k)).map((k) => ({ key: k, value: settings.get(k)! }));
    },
    upsert: async (args: { where: { key: string }; create: { key: string; value: string } }) => {
      dbOp("setting.upsert");
      if (!settings.has(args.where.key)) settings.set(args.where.key, args.create.value);
      return { key: args.where.key, value: settings.get(args.where.key)! };
    },
  },
  user: {
    findUnique: async (args: { where: UserWhere; select?: Record<string, boolean> }) => {
      dbOp("user.findUnique");
      const row = findUserRow(args.where);
      return row ? applySelect(row as unknown as Record<string, unknown>, args.select) : null;
    },
    findFirst: async (args: { where?: { role?: string }; select?: Record<string, boolean> }) => {
      dbOp("user.findFirst");
      const row = users.find((u) => (args.where?.role === undefined ? true : u.role === args.where.role));
      return row ? applySelect(row as unknown as Record<string, unknown>, args.select) : null;
    },
    create: async (args: { data: Record<string, unknown>; select?: Record<string, boolean> }) => {
      dbOp("user.create");
      const d = args.data;
      const row: UserRow = {
        id: (d.id as string | undefined) ?? `u-auto-${++userSeq}`,
        email: d.email as string,
        name: (d.name as string | null | undefined) ?? null,
        role: (d.role as string | undefined) ?? "USER",
        permissions: (d.permissions as bigint | undefined) ?? 0n,
        passwordHash: null,
        plexUserId: (d.plexUserId as string | undefined) ?? null,
        jellyfinUserId: (d.jellyfinUserId as string | undefined) ?? null,
        jellyfinInstance: (d.jellyfinInstance as string | undefined) ?? null,
        image: (d.image as string | null | undefined) ?? null,
        notificationEmail: (d.notificationEmail as string | null | undefined) ?? null,
        mediaServer: null,
        plexClientId: (d.plexClientId as string | null | undefined) ?? null,
        sessionsRevokedAt: null,
        deactivatedAt: null, // a freshly provisioned account is never disabled
      };
      users.push(row);
      return applySelect(row as unknown as Record<string, unknown>, args.select);
    },
    update: async (args: { where: UserWhere; data: Record<string, unknown>; select?: Record<string, boolean> }) => {
      dbOp("user.update");
      const row = findUserRow(args.where);
      if (!row) throw new Error("user.update: row not found");
      Object.assign(row, args.data);
      return applySelect(row as unknown as Record<string, unknown>, args.select);
    },
    updateMany: async (args: { where: UserWhere & Record<string, unknown>; data: Record<string, unknown> }) => {
      dbOp("user.updateMany");
      const row = findUserRow(args.where);
      // Conditional writes (`{ id, jellyfinInstance: null }`) must only match
      // when every extra column still holds the expected value — the CAS the
      // instance adoption relies on.
      const matches =
        row !== undefined &&
        Object.entries(args.where).every(([k, v]) =>
          k === "id" || k === "email" || k === "plexUserId" || k === "jellyfinUserId" || k === "role"
            ? true
            : (row as unknown as Record<string, unknown>)[k] === v,
        );
      if (matches) Object.assign(row, args.data);
      return { count: matches ? 1 : 0 };
    },
  },
  account: {
    findUnique: async (args: {
      where: { id?: string; provider_providerAccountId?: { provider: string; providerAccountId: string } };
      include?: { user?: boolean };
      select?: Record<string, boolean>;
    }) => {
      dbOp("account.findUnique");
      const w = args.where.provider_providerAccountId;
      const row = w
        ? accounts.find((a) => a.provider === w.provider && a.providerAccountId === w.providerAccountId)
        : accounts.find((a) => a.id === args.where.id);
      if (w) accountLookups.push(args);
      if (!row) return null;
      // The returning-user lookup selects the account's own columns plus a
      // nested selection of its user.
      const nested = (args.select as { user?: { select?: Record<string, boolean> } } | undefined)?.user;
      if (nested && typeof nested === "object") {
        const flat = Object.fromEntries(Object.entries(args.select as Record<string, unknown>).filter(([k]) => k !== "user")) as Record<string, boolean>;
        const u = users.find((x) => x.id === row.userId);
        return {
          ...applySelect(row as unknown as Record<string, unknown>, flat),
          user: u ? applySelect(u as unknown as Record<string, unknown>, nested.select) : null,
        };
      }
      if (args.select) return applySelect(row as unknown as Record<string, unknown>, args.select);
      const out: Record<string, unknown> = { ...row };
      if (args.include?.user) {
        const u = users.find((x) => x.id === row.userId);
        out.user = u ? { ...u } : null;
      }
      return out;
    },
    update: async (args: { where: { id: string }; data: Record<string, unknown> }) => {
      dbOp("account.update");
      const row = accounts.find((a) => a.id === args.where.id);
      if (!row) throw new Error("account.update: row not found");
      Object.assign(row, args.data);
      return { ...row };
    },
    updateMany: async (args: { where: { id: string } & Record<string, unknown>; data: Record<string, unknown> }) => {
      dbOp("account.updateMany");
      // The real extension refuses token columns on updateMany (guardrail 7a);
      // mirror it so a regression that folds the token refresh into the
      // issuer adoption fails here too.
      for (const k of ["access_token", "refresh_token", "id_token"]) {
        if (k in args.data) throw new Error(`account.updateMany with ${k} is forbidden`);
      }
      const row = accounts.find((a) => a.id === args.where.id);
      const matches =
        row !== undefined &&
        Object.entries(args.where).every(([k, v]) => k === "id" || (row as unknown as Record<string, unknown>)[k] === v);
      if (matches) Object.assign(row, args.data);
      return { count: matches ? 1 : 0 };
    },
    create: async (args: { data: Record<string, unknown> }) => {
      dbOp("account.create");
      const row: AccountRow = {
        id: `acc-auto-${++accountSeq}`,
        issuer: null,
        access_token: null,
        refresh_token: null,
        id_token: null,
        expires_at: null,
        ...(args.data as Partial<AccountRow> & { userId: string; type: string; provider: string; providerAccountId: string }),
      };
      accounts.push(row);
      return { ...row };
    },
  },
  authSession: {
    upsert: async (args: {
      where: { sessionId: string };
      update: Record<string, unknown>;
      create: Record<string, unknown>;
    }) => {
      dbOp("authSession.upsert");
      const existing = authSessions.get(args.where.sessionId);
      if (existing) {
        Object.assign(existing, args.update);
        return { ...existing };
      }
      const row: AuthSessionRow = {
        deviceType: null,
        deviceLabel: null,
        ipAddress: null,
        createdAt: new Date(),
        lastSeenAt: new Date(),
        ...(args.create as Partial<AuthSessionRow> & { sessionId: string; userId: string; expiresAt: Date }),
      };
      authSessions.set(row.sessionId, row);
      return { ...row };
    },
    findUnique: async (args: { where: { sessionId: string }; select?: Record<string, boolean> }) => {
      dbOp("authSession.findUnique");
      const row = authSessions.get(args.where.sessionId);
      return row ? applySelect(row as unknown as Record<string, unknown>, args.select) : null;
    },
    findMany: async (args: { where: { userId: string }; select?: Record<string, boolean> }) => {
      dbOp("authSession.findMany");
      return [...authSessions.values()]
        .filter((r) => r.userId === args.where.userId)
        .map((r) => applySelect(r as unknown as Record<string, unknown>, args.select));
    },
    delete: async (args: { where: { sessionId: string } }) => {
      dbOp("authSession.delete");
      const row = authSessions.get(args.where.sessionId);
      // Prisma rejects a delete of a missing row with code P2025 — the shape
      // revokeSessionById's idempotency check keys on (name + code, guardrail 23b).
      if (!row) throw Object.assign(new Error("authSession.delete: row not found"), { name: "PrismaClientKnownRequestError", code: "P2025" });
      authSessions.delete(args.where.sessionId);
      return { ...row };
    },
    deleteMany: async (args: { where: { userId: string } }) => {
      dbOp("authSession.deleteMany");
      let count = 0;
      for (const [key, row] of authSessions) {
        if (row.userId === args.where.userId) {
          authSessions.delete(key);
          count++;
        }
      }
      return { count };
    },
  },
  plexTokenCache: {
    findUnique: async (args: { where: { tokenHash: string } }) => {
      dbOp("plexTokenCache.findUnique");
      const row = plexCacheRows.get(args.where.tokenHash);
      return row ? { ...row } : null;
    },
    upsert: async (args: {
      where: { tokenHash: string };
      create: Record<string, unknown>;
      update: Record<string, unknown>;
    }) => {
      dbOp("plexTokenCache.upsert");
      const existing = plexCacheRows.get(args.where.tokenHash);
      if (existing) {
        Object.assign(existing, args.update);
        return { ...existing };
      }
      const row: PlexCacheRow = {
        plexUserId: null,
        verifiedAt: new Date(),
        lastUsedAt: new Date(),
        ...(args.create as Partial<PlexCacheRow> & { tokenHash: string; email: string; expiresAt: Date }),
      };
      plexCacheRows.set(row.tokenHash, row);
      return { ...row };
    },
    update: async (args: { where: { tokenHash: string }; data: Record<string, unknown> }) => {
      dbOp("plexTokenCache.update");
      const row = plexCacheRows.get(args.where.tokenHash);
      if (!row) throw new Error("plexTokenCache.update: row not found");
      Object.assign(row, args.data);
      return { ...row };
    },
    delete: async (args: { where: { tokenHash: string } }) => {
      dbOp("plexTokenCache.delete");
      plexCacheRows.delete(args.where.tokenHash);
      return {};
    },
  },
  mediaServerUser: {
    findFirst: async (args: {
      where?: { source?: string; serverInstance?: string; sourceUserId?: string; active?: boolean };
      orderBy?: Array<Record<string, "asc" | "desc">>;
      select?: Record<string, boolean>;
    }) => {
      dbOp("mediaServerUser.findFirst");
      const w = args.where ?? {};
      const matching = mediaServerUsers.filter(
        (m) =>
          (w.source === undefined || m.source === w.source) &&
          (w.serverInstance === undefined || m.serverInstance === w.serverInstance) &&
          (w.sourceUserId === undefined || m.sourceUserId === w.sourceUserId) &&
          (w.active === undefined || m.active === w.active),
      );
      // Only the ordering the first-seen lookup asks for: createdAt, then slug.
      if (args.orderBy?.some((o) => "createdAt" in o)) {
        matching.sort(
          (a, b) =>
            (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0) ||
            a.serverInstance.localeCompare(b.serverInstance),
        );
      }
      const row = matching[0];
      return row ? applySelect(row as unknown as Record<string, unknown>, args.select) : null;
    },
  },
  auditLog: {
    create: async (args: { data: AuditRow }) => {
      dbOp("auditLog.create");
      auditRows.push(args.data);
      return { id: auditRows.length, ...args.data };
    },
  },
  userTotp: {
    findUnique: async () => {
      dbOp("userTotp.findUnique");
      return totpEnabled ? { enabledAt: new Date() } : null;
    },
  },
  webAuthnCredential: {
    findMany: async () => {
      dbOp("webAuthnCredential.findMany");
      return [];
    },
  },
  mfaRecoveryCode: {
    count: async () => {
      dbOp("mfaRecoveryCode.count");
      return 0;
    },
  },
};
let totpEnabled = false;

// pushSubscription.deleteMany filters, in call order (the revokes' linked rows).
const pushDeletes: unknown[] = [];
const txFacade = {
  ...models,
  pushSubscription: {
    deleteMany: async (args: { where: unknown }) => {
      dbOp("pushSubscription.deleteMany");
      pushDeletes.push(args.where);
      return { count: 0 };
    },
  },
  $executeRaw: async (..._args: unknown[]) => {
    dbOp("$executeRaw");
    return 0; // MFA advisory lock — a no-op in a single-process harness
  },
  $executeRawUnsafe: async (..._args: unknown[]) => {
    dbOp("$executeRawUnsafe");
    return 0; // advisory lock — a no-op in a single-process harness
  },
  // The credentials mint's locked re-read of the stored password hash
  // (`SELECT "passwordHash" FROM "User" WHERE "id" = $1 FOR UPDATE`).
  $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
    dbOp("$queryRaw");
    const sql = strings.join("?");
    if (!/SELECT "passwordHash" FROM "User" WHERE "id" = \? FOR UPDATE/.test(sql.replace(/\s+/g, " ").trim())) {
      throw new Error(`unexpected $queryRaw: ${sql}`);
    }
    const row = users.find((u) => u.id === values[0]);
    return row ? [{ passwordHash: row.passwordHash }] : [];
  },
};

const fakePrisma = {
  ...models,
  $transaction: async (fn: unknown) => {
    dbOp("$transaction");
    if (failTransactions) throw new Error("unit-test transaction failure");
    if (typeof fn === "function") {
      return (fn as (tx: typeof txFacade) => Promise<unknown>)(txFacade);
    }
    return Promise.all(fn as Promise<unknown>[]);
  },
};
(globalThis as unknown as { prisma: unknown }).prisma = fakePrisma;

// ── scripted fetch ──────────────────────────────────────────────────────────
type FetchCall = { url: URL; init?: RequestInit };
const fetchCalls: FetchCall[] = [];
let respond: (url: URL, init?: RequestInit) => Response | Promise<Response> = () => {
  throw new Error("unexpected fetch — script a responder for this test");
};
// plex.tv's /api/v2/user asked with an instance's ADMIN token (every fixture
// admin token starts "admin-") names the server OWNER — the membership gate
// asks it to admit the owner by account id. Keyed per token, so a test can
// give one server's owner a specific account; the default owner is nobody a
// test signs in as.
const plexOwnerByAdminToken = new Map<string, Record<string, unknown>>();
const DEFAULT_PLEX_OWNER = { id: 990001, email: "server-owner@example.com", username: "Owner" };
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  fetchCalls.push({ url, init });
  const plexToken = new Headers(init?.headers).get("x-plex-token") ?? "";
  if (url.hostname === "plex.tv" && url.pathname === "/api/v2/user" && plexToken.startsWith("admin-")) {
    return jsonResponse(plexOwnerByAdminToken.get(plexToken) ?? DEFAULT_PLEX_OWNER);
  }
  return respond(url, init);
}) as typeof fetch;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// ── synthetic Next request scope (the maintenance.test technique) ───────────
type RunStore = { run<T>(store: unknown, fn: () => T): T };
const cjsRequire = createRequire(import.meta.url);
const { workAsyncStorage } = cjsRequire("next/dist/server/app-render/work-async-storage.external.js") as { workAsyncStorage: RunStore };
const { workUnitAsyncStorage } = cjsRequire("next/dist/server/app-render/work-unit-async-storage.external.js") as { workUnitAsyncStorage: RunStore };
const { RequestCookies } = cjsRequire("next/dist/server/web/spec-extension/cookies.js") as { RequestCookies: new (h: Headers) => unknown };
const { RequestCookiesAdapter } = cjsRequire("next/dist/server/web/spec-extension/adapters/request-cookies.js") as { RequestCookiesAdapter: { seal(c: unknown): unknown } };
const { HeadersAdapter } = cjsRequire("next/dist/server/web/spec-extension/adapters/headers.js") as { HeadersAdapter: { seal(h: Headers): unknown } };

function withRequestContext<T>(
  opts: { cookies?: Record<string, string>; headers?: Record<string, string> },
  fn: () => Promise<T>,
): Promise<T> {
  const reqHeaders = new Headers(opts.headers ?? {});
  const cookiePairs = Object.entries(opts.cookies ?? {});
  if (cookiePairs.length > 0) {
    reqHeaders.set("cookie", cookiePairs.map(([k, v]) => `${k}=${v}`).join("; "));
  }
  const workStore = { route: "/auth.test", forceStatic: false, dynamicShouldError: false };
  const requestStore = {
    type: "request",
    phase: "render",
    headers: HeadersAdapter.seal(reqHeaders),
    cookies: RequestCookiesAdapter.seal(new RequestCookies(reqHeaders)),
    usedDynamic: false,
  };
  return workAsyncStorage.run(workStore, () => workUnitAsyncStorage.run(requestStore, fn));
}

// ── module under test + owned primitives (dynamic: stubs must precede) ──────
const {
  hashAuditEmail,
  isTokenExpired,
  buildDeviceMeta,
  auth,
  getSessionDurations,
  invalidateSessionDurationsCache,
  authorizeWithCredentials,
  authorizeWithPlex,
  authorizeWithJellyfin,
  authorizeWithJellyfinQuickConnect,
  findOrCreatePlexUser,
  findOrCreateJellyfinUser,
  findOrCreateOidcUser,
  signInAndMintSession,
  AccountDeactivatedError,
  PasswordChangedDuringSignInError,
  MfaEnabledDuringSignInError,
  revokeSessionById,
  revokeAllUserSessions,
  PROVIDER_REBIND_REQUIRED,
  PROVIDER_SETUP_REQUIRED,
  ProviderRefusal,
  normalizeEmail,
} = await import("../src/lib/auth.ts");
const { signSessionJwt, verifySessionJwt } = await import("../src/lib/session-jwt.ts");
const { NEVER_EXPIRES_AT_SEC, isIndefiniteDeadline } = await import("../src/lib/session-lifetime.ts");
const { getSessionCookieName } = await import("../src/lib/session-cookie.ts");
const { shouldForceDbCheck } = await import("../src/lib/session-revocation.ts");
const { checkRateLimit, peekRateLimit, recordFailure } = await import("../src/lib/rate-limit.ts");
const { PRESETS, Permission } = await import("../src/lib/permissions.ts");
const { hashPassword, scryptWorkDone } = await import("../src/lib/password-hash.ts");
const { invalidateFeatureFlagCache } = await import("../src/lib/features.ts");

// ── fixtures / helpers ──────────────────────────────────────────────────────
const COOKIE = getSessionCookieName(); // "summonarr-session" under the http AUTH_URL
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ACCOUNT_WINDOW_MS = 15 * 60 * 1000; // authorizeWithCredentials' account bucket window

const UA_CHROME =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const UA_IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
// Unique-per-test UA tags: TRUST_PROXY is unset, so every rate-limit bucket is
// keyed on a UA hash — a fresh tag gives each test its own buckets. The suffix
// does not change the fingerprint classification.
function chromeUa(tag: string): string {
  return `${UA_CHROME} uniq/${tag}`;
}
function iphoneUa(tag: string): string {
  return `${UA_IPHONE} uniq/${tag}`;
}
function untrustedBucketFor(ua: string): string {
  return "unknown:" + createHash("sha256").update(ua).digest("hex").slice(0, 12);
}
function makeReq(ua: string): Request {
  return new Request("http://localhost:3000/api/auth/sign-in", {
    method: "POST",
    headers: { "user-agent": ua },
  });
}

function seedUser(overrides: Partial<UserRow> & { id: string; email: string }): UserRow {
  const row: UserRow = {
    name: null,
    role: "USER",
    permissions: PRESETS.USER,
    passwordHash: null,
    plexUserId: null,
    jellyfinUserId: null,
    jellyfinInstance: null,
    image: null,
    notificationEmail: null,
    mediaServer: null,
    plexClientId: null,
    sessionsRevokedAt: null,
    deactivatedAt: null,
    ...overrides,
  };
  users.push(row);
  return row;
}
function userById(id: string): UserRow {
  const row = users.find((u) => u.id === id);
  if (!row) throw new Error(`no seeded user ${id}`);
  return row;
}

// `void logAudit(...)` is fire-and-forget — flush the microtask/macrotask
// queue before asserting on audit rows.
function flushAsync(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
function lastAudit(): AuditRow {
  const row = auditRows.at(-1);
  if (!row) throw new Error("no audit rows recorded");
  return row;
}
function auditDetails(row: AuditRow = lastAudit()): Record<string, unknown> {
  return JSON.parse(row.details ?? "{}") as Record<string, unknown>;
}

type FocUser = { id: string; email: string; name: string | null; role: string };
function asUser(result: FocUser | symbol | InstanceType<typeof ProviderRefusal>): FocUser {
  if (typeof result === "symbol") throw new Error(`expected a user, got sentinel ${String(result)}`);
  if (result instanceof ProviderRefusal) throw new Error(`expected a user, got refusal ${result.reason}`);
  return result;
}
function refusalReason(result: unknown): string | null {
  return result instanceof ProviderRefusal ? result.reason : null;
}

function assertApprox(actual: number, expected: number, label: string, slackSeconds = 5): void {
  assert.ok(
    Math.abs(actual - expected) <= slackSeconds,
    `${label}: expected ~${expected}, got ${actual}`,
  );
}

const PASSWORD = "correct horse battery staple";
const PASSWORD_HASH = await hashPassword(PASSWORD);

beforeEach(() => {
  users.length = 0;
  accounts.length = 0;
  authSessions.clear();
  plexCacheRows.clear();
  mediaServerUsers.length = 0;
  auditRows.length = 0;
  settings.clear();
  // Default: setup already completed, so the pre-setup bootstrap gate stays
  // out of the way except in the tests that exercise it.
  settings.set("setup_completed_at", "2026-01-01T00:00:00.000Z");
  dbCalls.length = 0;
  dbLocked = false;
  failTransactions = false;
  totpEnabled = false;
  fetchCalls.length = 0;
  respond = () => {
    throw new Error("unexpected fetch — script a responder for this test");
  };
  warns.length = 0;
  errors.length = 0;
  invalidateSessionDurationsCache();
  delete process.env.SUMMONARR_ALLOW_OAUTH_FIRST_ADMIN;
});

// ── pure helpers ────────────────────────────────────────────────────────────

test("hashAuditEmail is a 16-hex-char HMAC under an HKDF subkey of NEXTAUTH_SECRET — deterministic, input-sensitive, never an unkeyed hash", () => {
  const h = hashAuditEmail("alice@example.com");
  assert.match(h, /^[0-9a-f]{16}$/);
  // An unkeyed hash of an email is reversed by hashing candidate addresses.
  assert.notEqual(h, createHash("sha256").update("alice@example.com").digest("hex").slice(0, 16), "not a bare sha256");
  // Keyed by a SUBKEY, never the raw session secret.
  assert.notEqual(h, createHmac("sha256", process.env.NEXTAUTH_SECRET!).update("alice@example.com").digest("hex").slice(0, 16), "not the raw secret");
  // The "audit-email" purpose subkey from signing-keys.ts (guardrail 6h).
  const subkey = Buffer.from(hkdfSync("sha256", process.env.NEXTAUTH_SECRET!, "summonarr-signing-key", "summonarr:audit-email:v1", 32));
  assert.equal(h, createHmac("sha256", subkey).update("alice@example.com").digest("hex").slice(0, 16));
  assert.equal(hashAuditEmail("alice@example.com"), h); // stable for correlation
  assert.notEqual(hashAuditEmail("bob@example.com"), h);
  // A different instance secret gives a different value (no cross-instance correlation).
  const saved = process.env.NEXTAUTH_SECRET;
  try {
    process.env.NEXTAUTH_SECRET = `${saved}-other-instance`;
    assert.notEqual(hashAuditEmail("alice@example.com"), h);
  } finally {
    process.env.NEXTAUTH_SECRET = saved;
  }
  assert.equal(hashAuditEmail("alice@example.com"), h);
});

test("isTokenExpired: null session reads expired; a missing deadline reads NOT expired (current behavior)", () => {
  type S = NonNullable<Parameters<typeof isTokenExpired>[0]>;
  const base = { user: { id: "u" }, sessionId: "s" };
  const now = Math.floor(Date.now() / 1000);
  assert.equal(isTokenExpired(null), true); // hardens `if (!isTokenExpired(s)) allow()` callers
  assert.equal(isTokenExpired({ ...base, tokenExpiresAt: now + 60 } as unknown as S), false);
  assert.equal(isTokenExpired({ ...base, tokenExpiresAt: now - 60 } as unknown as S), true);
  // No tokenExpiresAt claim ⇒ treated as non-expiring here — real expiry is
  // enforced by the JWT exp at verify time (signSessionJwt always sets both).
  assert.equal(isTokenExpired(base as unknown as S), false);
});

test("buildDeviceMeta derives the per-device payload: UUID sessionId, fingerprint, label, mobile flag, capped UA, spoof-proof IP bucket", () => {
  const desktop = buildDeviceMeta(new Headers({ "user-agent": UA_CHROME }));
  assert.match(desktop._sessionId, UUID_RE);
  assert.equal(desktop._uaFingerprint, "chrome:windows:desktop");
  assert.equal(desktop._isMobile, false);
  assert.equal(desktop._deviceLabel, "Chrome on Windows");
  // TRUST_PROXY unset ⇒ the audit IP is the UA-hash bucket, never a forgeable
  // X-Forwarded-For value (rate-limit.test owns the full matrix).
  assert.equal(desktop._auditIp, untrustedBucketFor(UA_CHROME));
  assert.equal(desktop._auditUa, UA_CHROME);

  const mobile = buildDeviceMeta(new Headers({ "user-agent": UA_IPHONE }));
  assert.equal(mobile._isMobile, true);
  assert.equal(mobile._uaFingerprint, "safari:ios:mobile");
  assert.equal(mobile._deviceLabel, "Safari on iPhone");
  assert.notEqual(mobile._sessionId, desktop._sessionId); // fresh id per call

  const long = buildDeviceMeta(new Headers({ "user-agent": "x".repeat(600) }));
  assert.equal(long._auditUa.length, 512); // VarChar guard
});

// ── auth() — the JWT-only read (guardrail 29) ───────────────────────────────

test("auth(): a valid cookie maps to the exact SummonarrSession shape WITHOUT any DB access", async () => {
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  const token = await signSessionJwt(
    {
      id: "u-auth",
      role: "USER",
      permissions: "0",
      email: "alice@example.com",
      name: "Alice",
      provider: "credentials",
      sessionId: "sess-auth",
      expiresAt,
    },
    { expiresInSeconds: 3600 },
  );
  const adminToken = await signSessionJwt(
    { id: "u-admin", role: "ADMIN", permissions: "0", provider: "credentials", sessionId: "sess-admin", expiresAt },
    { expiresInSeconds: 3600 },
  );

  // Lock the DB: any prisma access now throws. auth() must still resolve —
  // this is the JWT-only/no-DB distinction authActive() exists to close.
  dbLocked = true;
  try {
    const session = await withRequestContext({ cookies: { [COOKIE]: token } }, () => auth());
    assert.deepEqual(session, {
      user: {
        id: "u-auth",
        role: "USER",
        // permissions claim "0" ⇒ effectivePermissions falls back to the role preset
        permissions: PRESETS.USER,
        email: "alice@example.com",
        name: "Alice",
        provider: "credentials",
        mediaServer: null,
      },
      sessionId: "sess-auth",
      tokenExpiresAt: expiresAt,
    });

    // ADMIN role always resolves the superbit (claims omit email/name → null).
    const admin = await withRequestContext({ cookies: { [COOKIE]: adminToken } }, () => auth());
    assert.ok(admin);
    assert.equal(admin.user.permissions, Permission.ADMIN);
    assert.equal(admin.user.email, null);
  } finally {
    dbLocked = false;
  }
  assert.equal(dbCalls.length, 0);
});

test("auth(): absent, expired, and tampered cookies all read null — still with the DB locked", async () => {
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  const good = await signSessionJwt(
    { id: "u-x", role: "USER", permissions: "0", provider: "credentials", sessionId: "s-x", expiresAt },
    { expiresInSeconds: 3600 },
  );
  const expired = await signSessionJwt(
    { id: "u-x", role: "USER", permissions: "0", provider: "credentials", sessionId: "s-x", expiresAt },
    { expiresInSeconds: -10 },
  );
  const [h, p, sig] = good.split(".");
  const tampered = `${h}.${p}.${sig.slice(0, -2)}${sig.endsWith("AA") ? "BB" : "AA"}`;

  dbLocked = true;
  try {
    assert.equal(await withRequestContext({}, () => auth()), null);
    assert.equal(await withRequestContext({ cookies: { [COOKIE]: expired } }, () => auth()), null);
    assert.equal(await withRequestContext({ cookies: { [COOKIE]: tampered } }, () => auth()), null);
    // A near-miss cookie name is not the session cookie.
    assert.equal(await withRequestContext({ cookies: { [`x${COOKIE}`]: good } }, () => auth()), null);
  } finally {
    dbLocked = false;
  }
  assert.equal(dbCalls.length, 0);
});

// ── getSessionDurations ─────────────────────────────────────────────────────

test("getSessionDurations: defaults, 5-min cache, explicit invalidation, the 90-day admin cap, and garbage fallback", async () => {
  // Empty settings ⇒ the DEFAULT_* constants.
  const defaults = await getSessionDurations();
  assert.deepEqual(defaults, { desktopDuration: 3600, mobileDuration: 604_800, maxDuration: 2_592_000 });
  const queriesAfterFirst = dbCalls.filter((c) => c === "setting.findMany").length;

  // Changed settings are NOT visible until the cache is invalidated.
  settings.set("sessionDefaultDuration", "1800");
  settings.set("sessionMobileDuration", "not-a-number"); // garbage → default
  settings.set("sessionMaxDuration", "999999999"); // over the ceiling → capped
  assert.deepEqual(await getSessionDurations(), defaults);
  assert.equal(dbCalls.filter((c) => c === "setting.findMany").length, queriesAfterFirst, "cached read must not re-query");

  invalidateSessionDurationsCache();
  assert.deepEqual(await getSessionDurations(), {
    desktopDuration: 1800,
    mobileDuration: 604_800, // unparseable value falls back to the default
    maxDuration: 90 * 24 * 60 * 60, // admin-configured durations are hard-capped at 90d
  });
});

// ── authorizeWithCredentials ────────────────────────────────────────────────

test("credentials: pre-verify refusals — missing fields and oversized password (zero DB), disabled local login (valid creds)", async () => {
  const req = makeReq(chromeUa("guards"));
  assert.equal(await authorizeWithCredentials({}, req), null);
  assert.equal(await authorizeWithCredentials({ email: "a@b.co" }, req), null);
  assert.equal(await authorizeWithCredentials({ password: "x" }, req), null);
  assert.equal(await authorizeWithCredentials({ email: "a@b.co", password: "p".repeat(1025) }, req), null);
  assert.equal(dbCalls.length, 0, "guard-clause refusals must precede every DB read");

  // disableLocalLogin refuses even a CORRECT password, before the user lookup.
  seedUser({ id: "u-d", email: "d@example.com", passwordHash: PASSWORD_HASH });
  settings.set("disableLocalLogin", "true");
  assert.equal(await authorizeWithCredentials({ email: "d@example.com", password: PASSWORD }, req), null);
  assert.ok(!dbCalls.includes("user.findUnique"), "refusal must happen before the user lookup");
});

test("credentials: unknown account and wrong password refuse identically; ONLY a failed verify records an account-bucket hit", async () => {
  const ua = chromeUa("badcreds");

  // Unknown account — the dummy-verify branch still records a failure.
  const ghostKey = `login-email:${hashAuditEmail("ghost@example.com")}`;
  assert.equal(peekRateLimit(ghostKey, 1, ACCOUNT_WINDOW_MS), true);
  assert.equal(
    await authorizeWithCredentials({ email: "ghost@example.com", password: "whatever" }, makeReq(ua)),
    null,
  );
  await flushAsync();
  assert.equal(lastAudit().action, "AUTH_LOGIN_FAILED");
  assert.equal(auditDetails().reason, "invalid_credentials");
  assert.equal(auditDetails().emailHash, hashAuditEmail("ghost@example.com"));
  assert.equal(peekRateLimit(ghostKey, 1, ACCOUNT_WINDOW_MS), false, "unknown-account attempt must count as a failure");

  // Wrong password on a real account.
  seedUser({ id: "u-w", email: "wrong@example.com", passwordHash: PASSWORD_HASH });
  const wrongKey = `login-email:${hashAuditEmail("wrong@example.com")}`;
  assert.equal(peekRateLimit(wrongKey, 1, ACCOUNT_WINDOW_MS), true);
  assert.equal(
    await authorizeWithCredentials({ email: "wrong@example.com", password: "not-it" }, makeReq(ua)),
    null,
  );
  await flushAsync();
  assert.equal(auditDetails().reason, "invalid_credentials");
  assert.equal(peekRateLimit(wrongKey, 1, ACCOUNT_WINDOW_MS), false, "a failed verify must record exactly one hit");
});

test("credentials: correct password authenticates under the NORMALIZED email and returns the full device payload; success records no bucket hit", async () => {
  const ua = chromeUa("happy");
  seedUser({ id: "u-h", email: "alice@example.com", name: "Alice", role: "ISSUE_ADMIN", passwordHash: PASSWORD_HASH });

  // Mixed case + padding: lookup must go through normalizeEmail.
  const result = await authorizeWithCredentials(
    { email: "  ALICE@Example.COM  ", password: PASSWORD, rememberMe: "true" },
    makeReq(ua),
  );
  assert.ok(result, "valid credentials must authorize");
  assert.equal(result.id, "u-h");
  assert.equal(result.email, "alice@example.com");
  assert.equal(result.name, "Alice");
  assert.equal(result.role, "ISSUE_ADMIN");
  assert.equal(result.rememberMe, "true");
  assert.match(result._sessionId as string, UUID_RE);
  assert.equal(result._uaFingerprint, "chrome:windows:desktop");
  assert.equal(result._isMobile, false);
  assert.equal(result._deviceLabel, "Chrome on Windows");
  assert.equal(result._auditIp, untrustedBucketFor(ua));
  assert.equal(result._auditUa, ua);

  // The reserve/refund rule: a successful sign-in gives its reserved hit back,
  // so the account bucket is left empty.
  assert.equal(peekRateLimit(`login-email:${hashAuditEmail("alice@example.com")}`, 1, ACCOUNT_WINDOW_MS), true);
});

test("credentials: a tripped ACCOUNT bucket refuses before the user lookup, keyed on the normalized email", async () => {
  const email = "sprayed@example.com";
  seedUser({ id: "u-s", email, passwordHash: PASSWORD_HASH });
  // Simulate a distributed password spray: 50 failed verifies recorded against
  // the lowercase form.
  const key = `login-email:${hashAuditEmail(email)}`;
  for (let i = 0; i < 50; i++) recordFailure(key, ACCOUNT_WINDOW_MS);

  // The attacker retries with a case variant — normalization maps it onto the
  // same bucket, and the rate-limit gate refuses BEFORE the password check.
  const result = await authorizeWithCredentials(
    { email: "  SPRAYED@EXAMPLE.COM  ", password: PASSWORD },
    makeReq(chromeUa("spray")),
  );
  assert.equal(result, null, "even the CORRECT password must be refused while locked out");
  assert.ok(!dbCalls.includes("user.findUnique"), "lockout must precede the user lookup");
  await flushAsync();
  assert.equal(auditDetails().reason, "rate_limited");
});

test("credentials: a tripped PER-IP bucket refuses valid credentials before the user lookup", async () => {
  const ua = chromeUa("ipflood");
  seedUser({ id: "u-i", email: "ip@example.com", passwordHash: PASSWORD_HASH });
  // Exhaust this client's IP bucket (limit 20 per 5 min under the UA-hash key).
  const ipKey = `login-ip:${untrustedBucketFor(ua)}`;
  for (let i = 0; i < 20; i++) checkRateLimit(ipKey, 20, 5 * 60 * 1000);

  assert.equal(
    await authorizeWithCredentials({ email: "ip@example.com", password: PASSWORD }, makeReq(ua)),
    null,
  );
  assert.ok(!dbCalls.includes("user.findUnique"));
  await flushAsync();
  assert.equal(auditDetails().reason, "rate_limited");
});

test("credentials: the per-IP bucket refuses before ANY DB read — the disableLocalLogin Setting included", async () => {
  const ua = chromeUa("ipflood-nodb");
  const ipKey = `login-ip:${untrustedBucketFor(ua)}`;
  for (let i = 0; i < 20; i++) checkRateLimit(ipKey, 20, 5 * 60 * 1000);
  dbCalls.length = 0;
  assert.equal(await authorizeWithCredentials({ email: "flood@example.com", password: "guess" }, makeReq(ua)), null);
  // The refusal's own audit row is the only DB touch; nothing is READ.
  assert.deepEqual(dbCalls.filter((c) => c !== "auditLog.create"), [], "a refused attempt must cost no DB read");
  // The account bucket was never reserved for it.
  assert.equal(peekRateLimit(`login-email:${hashAuditEmail("flood@example.com")}`, 1, ACCOUNT_WINDOW_MS), true);
  await flushAsync();
  assert.equal(auditDetails().reason, "rate_limited");
});

test("credentials: disableLocalLogin still refuses before the user lookup, after the IP gate charged the attempt", async () => {
  const ua = chromeUa("disabled-ip");
  seedUser({ id: "u-dl", email: "dl@example.com", passwordHash: PASSWORD_HASH });
  settings.set("disableLocalLogin", "true");
  const ipKey = `login-ip:${untrustedBucketFor(ua)}`;
  assert.equal(await authorizeWithCredentials({ email: "dl@example.com", password: PASSWORD }, makeReq(ua)), null);
  assert.ok(!dbCalls.includes("user.findUnique"));
  // One attempt was charged: 19 more fit, the 20th does not.
  for (let i = 0; i < 19; i++) assert.equal(checkRateLimit(ipKey, 20, 5 * 60 * 1000), true);
  assert.equal(checkRateLimit(ipKey, 20, 5 * 60 * 1000), false);
  // No account-bucket hit for an attempt that was never judged.
  assert.equal(peekRateLimit(`login-email:${hashAuditEmail("dl@example.com")}`, 1, ACCOUNT_WINDOW_MS), true);
});

// ── authorizeWithPlex ───────────────────────────────────────────────────────

test("plex sign-in: unconfigured server fails closed; a friend on THIS server provisions; a stranger with a valid token is refused", async () => {
  const ua = chromeUa("plex-wire");
  settings.set("plexAdminToken", "admin-plex-token");

  // Phase 1 — token but no plexServerUrl ⇒ ZERO configured instances: refuse
  // BEFORE any plex.tv call (an unscoped friend list would widen sign-in to
  // anyone the admin ever shared with).
  assert.equal(
    await authorizeWithPlex({ plexToken: "plex-tok-unconfigured" }, makeReq(ua)),
    null,
  );
  assert.equal(fetchCalls.length, 0, "the fail-closed refusal must not touch the network");
  await flushAsync();
  assert.equal(auditDetails().reason, "plex_server_not_configured");
  assert.ok(warns.some((w) => w.includes("no Plex server is configured")));

  // Phase 2 — configured server, friend shared on OUR machineIdentifier.
  settings.set("plexServerUrl", "http://203.0.113.10:32400");
  let plexAccount: Record<string, unknown> = {
    id: 777, // numeric on the wire — must be coerced to the string sub "777"
    email: "friend@example.com",
    username: "Friend",
    thumb: "https://plex.tv/thumb.png",
  };
  const FRIENDS_XML =
    '<?xml version="1.0"?><MediaContainer size="2">' +
    '<User id="1" email="friend@example.com"><Server id="1" machineIdentifier="machine-1"/></User>' +
    '<User id="2" email="stranger@example.com"><Server id="2" machineIdentifier="other-machine"/></User>' +
    "</MediaContainer>";
  respond = (url) => {
    if (url.hostname === "plex.tv" && url.pathname === "/api/v2/user") return jsonResponse(plexAccount);
    if (url.hostname === "203.0.113.10" && url.pathname === "/identity") {
      return jsonResponse({ MediaContainer: { machineIdentifier: "machine-1" } });
    }
    if (url.hostname === "plex.tv" && url.pathname === "/api/users") {
      return new Response(FRIENDS_XML, { status: 200, headers: { "content-type": "application/xml" } });
    }
    throw new Error(`unexpected fetch to ${url}`);
  };

  const userUpdatesBefore = dbCalls.filter((c) => c === "user.update").length;
  const friend = await authorizeWithPlex(
    { plexToken: "plex-tok-friend", rememberMe: "true", plexClientId: "abcdef12-3456-7890-abcd-ef1234567890" },
    makeReq(ua),
  );
  assert.ok(friend, "a friend shared on this server must sign in");
  assert.equal(dbCalls.filter((c) => c === "user.update").length, userUpdatesBefore, "a first sign-in is ONE create — no trailing update on the same row");
  assert.equal(friend.email, "friend@example.com");
  assert.equal(friend.name, "Friend");
  assert.equal(friend.role, "USER");
  assert.equal(friend.rememberMe, "true");
  assert.match(friend._sessionId as string, UUID_RE);
  const friendRow = users.find((u) => u.email === "friend@example.com");
  assert.ok(friendRow, "sign-in must have minted the user row");
  assert.equal(friendRow.plexUserId, "777", "the numeric plex id must be bound as a string sub");
  assert.equal(friendRow.notificationEmail, "friend@example.com");
  assert.equal(friendRow.plexClientId, "abcdef12-3456-7890-abcd-ef1234567890", "the browser client id is persisted by the create");

  // A RETURNING user costs exactly one UPDATE (email lock-step + client id in
  // one write), never a second update on the same row.
  const returningBefore = dbCalls.filter((c) => c === "user.update").length;
  const again = await authorizeWithPlex(
    { plexToken: "plex-tok-friend", plexClientId: "fedcba98-7654-3210-dcba-fe0987654321" },
    makeReq(ua),
  );
  assert.ok(again, "the returning friend signs in");
  assert.equal(dbCalls.filter((c) => c === "user.update").length - returningBefore, 1, "a returning sign-in is exactly ONE user.update");
  assert.equal(userById(again.id as string).plexClientId, "fedcba98-7654-3210-dcba-fe0987654321", "the newer client id replaces the stored one");
  const cacheRow = [...plexCacheRows.values()][0];
  assert.ok(cacheRow, "the verified token must be cached");
  assert.equal(cacheRow.plexUserId, "777");
  assert.equal(cacheRow.email, "friend@example.com");

  // Phase 3 — a VALID plex account with no share on this machine is refused.
  plexAccount = { id: 888, email: "stranger@example.com", username: "Stranger", thumb: "" };
  const stranger = await authorizeWithPlex({ plexToken: "plex-tok-stranger" }, makeReq(ua));
  assert.equal(stranger, null, "a valid plex token without membership must NOT sign in");
  await flushAsync();
  assert.equal(auditDetails().reason, "invalid_credentials");
  assert.ok(!users.some((u) => u.email === "stranger@example.com"), "no row may be minted for a refused stranger");
});

// ── authorizeWithPlex — multi-instance membership loop ──────────────────────
// Two configured servers: the default at 203.0.113.10 (machine-1, admin token
// "admin-token-default") and the named "remote" at 203.0.113.20 (machine-2,
// "admin-token-remote"). plex.tv's /api/users is ONE global endpoint, so the
// responder discriminates on the X-Plex-Token request header — each instance's
// admin token provably fetches its OWN friend list.

function xmlResponse(body: string): Response {
  return new Response(body, { status: 200, headers: { "content-type": "application/xml" } });
}

function friendsXml(entries: { email: string; machineId: string }[]): string {
  return (
    '<?xml version="1.0"?>' +
    `<MediaContainer size="${entries.length}">` +
    entries
      .map((e, i) => `<User id="${i + 1}" email="${e.email}"><Server id="${i + 1}" machineIdentifier="${e.machineId}"/></User>`)
      .join("") +
    "</MediaContainer>"
  );
}

function seedTwoPlexInstances(): void {
  settings.set("plexServerUrl", "http://203.0.113.10:32400");
  settings.set("plexAdminToken", "admin-token-default");
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  settings.set("plexRemoteServerUrl", "http://203.0.113.20:32400");
  settings.set("plexRemoteAdminToken", "admin-token-remote");
}

// Scripted two-server wire: /api/v2/user serves `account`, each server's
// /identity serves its machine id, and /api/users answers per admin token via
// `byToken` (a missing token entry throws, surfacing an unexpected consult).
function respondTwoPlexServers(
  account: Record<string, unknown>,
  byToken: Record<string, () => Response>,
): void {
  respond = (url, init) => {
    if (url.hostname === "plex.tv" && url.pathname === "/api/v2/user") return jsonResponse(account);
    if (url.hostname === "203.0.113.10" && url.pathname === "/identity") {
      return jsonResponse({ MediaContainer: { machineIdentifier: "machine-1" } });
    }
    if (url.hostname === "203.0.113.20" && url.pathname === "/identity") {
      return jsonResponse({ MediaContainer: { machineIdentifier: "machine-2" } });
    }
    if (url.hostname === "plex.tv" && url.pathname === "/api/users") {
      const token = new Headers(init?.headers).get("x-plex-token") ?? "";
      const make = byToken[token];
      if (!make) throw new Error(`unexpected admin token on /api/users: ${token}`);
      return make();
    }
    throw new Error(`unexpected fetch to ${url}`);
  };
}

test("plex multi-instance: a user shared ONLY on the second named instance is admitted via that instance's own token/url/machine-id", async () => {
  const ua = chromeUa("plex-multi-admit");
  seedTwoPlexInstances();
  respondTwoPlexServers(
    { id: 4242, email: "second@example.com", username: "Second", thumb: "" },
    {
      // The default admin's cross-server friend list does not contain this
      // user at all; the remote admin's list shares them on machine-2.
      "admin-token-default": () => xmlResponse(friendsXml([{ email: "someoneelse@example.com", machineId: "machine-1" }])),
      "admin-token-remote": () => xmlResponse(friendsXml([{ email: "second@example.com", machineId: "machine-2" }])),
    },
  );

  const result = await authorizeWithPlex({ plexToken: "plex-tok-second" }, makeReq(ua));
  assert.ok(result, "a friend on the named instance must sign in");
  assert.equal(result.email, "second@example.com");
  const row = users.find((u) => u.email === "second@example.com");
  assert.ok(row, "sign-in must have minted the user row");
  assert.equal(row.plexUserId, "4242");
  // First-match-wins ordering: the default instance was consulted (its own
  // machine id resolved, its own token queried) and declined BEFORE the named
  // instance admitted.
  const identityHosts = fetchCalls.filter((c) => c.url.pathname === "/identity").map((c) => c.url.hostname);
  assert.deepEqual(identityHosts, ["203.0.113.10", "203.0.113.20"]);
});

test("plex multi-instance: a down default instance is isolated — the healthy named instance still admits", async () => {
  const ua = chromeUa("plex-multi-isolate");
  seedTwoPlexInstances();
  respondTwoPlexServers(
    { id: 4343, email: "resilient@example.com", username: "Resilient", thumb: "" },
    {
      // plex.tv 500s the DEFAULT admin's friend query → getPlexFriendEmails
      // throws for that instance only.
      "admin-token-default": () => new Response("upstream exploded", { status: 500 }),
      "admin-token-remote": () => xmlResponse(friendsXml([{ email: "resilient@example.com", machineId: "machine-2" }])),
    },
  );

  const result = await authorizeWithPlex({ plexToken: "plex-tok-resilient" }, makeReq(ua));
  assert.ok(result, "one down server must not block sign-in via a healthy one");
  assert.equal(result.email, "resilient@example.com");
  assert.ok(
    warns.some((w) => w.includes("[plex auth] membership check failed for plex: ")),
    "the failed instance must be warned about by name",
  );
  assert.ok(!warns.some((w) => w.includes("plex:remote")), "the healthy instance must not warn");
});

test("plex multi-instance: the named instance's AdminEmail admits its admin even with empty friend lists everywhere", async () => {
  const ua = chromeUa("plex-multi-adminemail");
  seedTwoPlexInstances();
  // Stray padding + case in the Setting value: normalizeEmail parity with the
  // plex.tv-verified address must make the two agree.
  settings.set("plexRemoteAdminEmail", "  Remote-Admin@EXAMPLE.com  ");
  const emptyXml = friendsXml([]);
  respondTwoPlexServers(
    { id: 4444, email: "remote-admin@example.com", username: "RemoteAdmin", thumb: "" },
    {
      "admin-token-default": () => xmlResponse(emptyXml),
      "admin-token-remote": () => xmlResponse(emptyXml),
    },
  );

  const result = await authorizeWithPlex({ plexToken: "plex-tok-remote-admin" }, makeReq(ua));
  assert.ok(result, "an admin-only named server must still admit its admin");
  assert.equal(result.email, "remote-admin@example.com");
  // Both servers were actually consulted — the default declined (empty list,
  // no plexAdminEmail seeded), the named one admitted via ITS AdminEmail.
  assert.equal(fetchCalls.filter((c) => c.url.pathname === "/api/users").length, 2);
});

test("plex multi-instance: a stranger on NO instance is refused invalid_credentials with no row minted", async () => {
  const ua = chromeUa("plex-multi-stranger");
  seedTwoPlexInstances();
  settings.set("plexAdminEmail", "owner@example.com");
  settings.set("plexRemoteAdminEmail", "remote-owner@example.com");
  respondTwoPlexServers(
    { id: 4545, email: "outsider@example.com", username: "Outsider", thumb: "" },
    {
      "admin-token-default": () => xmlResponse(friendsXml([{ email: "friend@example.com", machineId: "machine-1" }])),
      "admin-token-remote": () => xmlResponse(friendsXml([{ email: "second@example.com", machineId: "machine-2" }])),
    },
  );

  const stranger = await authorizeWithPlex({ plexToken: "plex-tok-outsider" }, makeReq(ua));
  assert.equal(stranger, null, "membership on SOME configured instance is required");
  await flushAsync();
  assert.equal(auditDetails().reason, "invalid_credentials");
  assert.ok(!users.some((u) => u.email === "outsider@example.com"), "no row may be minted for a refused stranger");
  // Every instance was consulted before giving up.
  assert.equal(fetchCalls.filter((c) => c.url.pathname === "/api/users").length, 2);
});

test("plex multi-instance: when every server's member list fails to load the refusal is audited membership_check_failed, not invalid_credentials", async () => {
  const ua = chromeUa("plex-multi-all-down");
  seedTwoPlexInstances();
  respondTwoPlexServers(
    { id: 4747, email: "member@example.com", username: "Member", thumb: "" },
    {
      "admin-token-default": () => new Response("upstream exploded", { status: 500 }),
      "admin-token-remote": () => new Response("upstream exploded", { status: 503 }),
    },
  );

  const result = await authorizeWithPlex({ plexToken: "plex-tok-all-down" }, makeReq(ua));
  assert.equal(result, null, "fails closed: no member list, no sign-in");
  await flushAsync();
  assert.equal(auditDetails().reason, "membership_check_failed");
  assert.ok(!users.some((u) => u.email === "member@example.com"));
});

test("plex sign-in: a server that can't be identified (/identity down) is a failed membership check, audited membership_check_failed — never invalid_credentials", async () => {
  const ua = chromeUa("plex-identity-down");
  seedTwoPlexInstances();
  respond = (url) => {
    if (url.hostname === "plex.tv" && url.pathname === "/api/v2/user") {
      return jsonResponse({ id: 4848, email: "member@example.com", username: "Member", thumb: "" });
    }
    if (url.pathname === "/identity") return new Response("bad gateway", { status: 502 });
    throw new Error(`unexpected fetch to ${url}`);
  };

  const result = await authorizeWithPlex({ plexToken: "plex-tok-identity-down" }, makeReq(ua));
  assert.equal(result, null, "fails closed: an unidentified server admits nobody");
  await flushAsync();
  assert.equal(auditDetails().reason, "membership_check_failed");
  assert.equal(fetchCalls.filter((c) => c.url.pathname === "/api/users").length, 0, "plex.tv is never asked for an unscoped list");
  assert.ok(!users.some((u) => u.email === "member@example.com"));
});

test("plex sign-in: with /identity down the server OWNER (the stored admin email) still signs in; a member is still refused membership_check_failed", async () => {
  const ua = chromeUa("plex-identity-down-owner");
  seedTwoPlexInstances();
  settings.set("plexAdminEmail", "  Owner@Example.com ");
  let account: Record<string, unknown> = { id: 4949, email: "owner@example.com", username: "Owner", thumb: "" };
  respond = (url) => {
    if (url.hostname === "plex.tv" && url.pathname === "/api/v2/user") return jsonResponse(account);
    if (url.pathname === "/identity") return new Response("bad gateway", { status: 502 });
    throw new Error(`unexpected fetch to ${url}`);
  };

  const owner = await authorizeWithPlex({ plexToken: "plex-tok-owner-identity-down" }, makeReq(ua));
  assert.ok(owner, "the owner's stored admin email admits them even when the friend list can't be read");
  assert.equal(owner.email, "owner@example.com");
  assert.equal(fetchCalls.filter((c) => c.url.pathname === "/api/users").length, 0, "plex.tv is never asked for an unscoped list");

  account = { id: 5050, email: "member@example.com", username: "Member", thumb: "" };
  const member = await authorizeWithPlex({ plexToken: "plex-tok-member-identity-down" }, makeReq(ua));
  assert.equal(member, null, "everyone else still fails closed");
  await flushAsync();
  assert.equal(auditDetails().reason, "membership_check_failed");
  assert.ok(!users.some((u) => u.email === "member@example.com"));
});

test("plex sign-in: an owner whose plex.tv email changed (stale stored admin email) is admitted by their account id; anyone else is not", async () => {
  const ua = chromeUa("plex-owner-moved");
  seedTwoPlexInstances();
  // Fresh admin tokens: the owner-id lookup is cached per token.
  settings.set("plexAdminToken", "admin-owner-moved-default");
  settings.set("plexRemoteAdminToken", "admin-owner-moved-remote");
  settings.set("plexAdminEmail", "old-owner@example.com");
  plexOwnerByAdminToken.set("admin-owner-moved-default", { id: 6060, email: "new-owner@example.com", username: "Owner" });
  let account: Record<string, unknown> = { id: 6060, email: "new-owner@example.com", username: "Owner", thumb: "" };
  const listXml = xmlResponse(friendsXml([{ email: "friend@example.com", machineId: "machine-1" }]));
  respond = (url) => {
    if (url.hostname === "plex.tv" && url.pathname === "/api/v2/user") return jsonResponse(account);
    if (url.hostname === "203.0.113.10" && url.pathname === "/identity") {
      return jsonResponse({ MediaContainer: { machineIdentifier: "machine-1" } });
    }
    if (url.hostname === "203.0.113.20" && url.pathname === "/identity") {
      return jsonResponse({ MediaContainer: { machineIdentifier: "machine-2" } });
    }
    if (url.hostname === "plex.tv" && url.pathname === "/api/users") return listXml.clone();
    throw new Error(`unexpected fetch to ${url}`);
  };

  const owner = await authorizeWithPlex({ plexToken: "plex-tok-owner-moved" }, makeReq(ua));
  assert.ok(owner, "the owner is admitted by the account id behind the admin token");
  assert.equal(owner.email, "new-owner@example.com");

  account = { id: 6161, email: "stranger-moved@example.com", username: "Stranger", thumb: "" };
  const stranger = await authorizeWithPlex({ plexToken: "plex-tok-stranger-moved" }, makeReq(ua));
  assert.equal(stranger, null, "another account is not the owner");
  await flushAsync();
  assert.equal(auditDetails().reason, "invalid_credentials");
});

test("plex sign-in: with the friend list unreadable, the moved owner is still admitted by account id; a member still fails closed", async () => {
  const ua = chromeUa("plex-owner-moved-down");
  seedTwoPlexInstances();
  settings.set("plexAdminToken", "admin-owner-down-default");
  settings.set("plexRemoteAdminToken", "admin-owner-down-remote");
  settings.set("plexAdminEmail", "old-owner@example.com");
  plexOwnerByAdminToken.set("admin-owner-down-remote", { id: 7070, email: "moved@example.com", username: "Owner" });
  let account: Record<string, unknown> = { id: 7070, email: "moved@example.com", username: "Owner", thumb: "" };
  respond = (url) => {
    if (url.hostname === "plex.tv" && url.pathname === "/api/v2/user") return jsonResponse(account);
    if (url.pathname === "/identity") return new Response("bad gateway", { status: 502 });
    throw new Error(`unexpected fetch to ${url}`);
  };

  const owner = await authorizeWithPlex({ plexToken: "plex-tok-owner-down" }, makeReq(ua));
  assert.ok(owner, "the remote server's owner signs in by account id while its list can't be read");

  account = { id: 7171, email: "member-down@example.com", username: "Member", thumb: "" };
  const member = await authorizeWithPlex({ plexToken: "plex-tok-member-down" }, makeReq(ua));
  assert.equal(member, null);
  await flushAsync();
  assert.equal(auditDetails().reason, "membership_check_failed");
});

test("plex multi-instance: a blank-config default (token without URL) is skipped, not fatal — the named instance still admits", async () => {
  const ua = chromeUa("plex-multi-skip");
  // The pre-generalization "tab shows but every attempt refuses" deployment
  // shape, PLUS a fully configured named instance: the default must be
  // filtered out (getSyncableMediaInstances semantics), never dialed, and
  // never treated as fatal.
  settings.set("plexAdminToken", "admin-token-default"); // no plexServerUrl
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  settings.set("plexRemoteServerUrl", "http://203.0.113.20:32400");
  settings.set("plexRemoteAdminToken", "admin-token-remote");
  respondTwoPlexServers(
    { id: 4646, email: "second@example.com", username: "Second", thumb: "" },
    {
      "admin-token-remote": () => xmlResponse(friendsXml([{ email: "second@example.com", machineId: "machine-2" }])),
    },
  );

  const result = await authorizeWithPlex({ plexToken: "plex-tok-skip" }, makeReq(ua));
  assert.ok(result, "a skipped unconfigured instance must not block the configured one");
  assert.equal(result.email, "second@example.com");
  // Only the named instance's admin token ever hit /api/users, and the
  // blank-config default was never dialed at all.
  assert.equal(fetchCalls.filter((c) => c.url.pathname === "/api/users").length, 1);
  assert.ok(!fetchCalls.some((c) => c.url.hostname === "203.0.113.10"), "the blank-config default must never be dialed");
});

test("plex: an email served from the 30-day token cache (emailIsFresh:false) never overwrites notificationEmail", async () => {
  seedUser({ id: "u-stale", email: "stale@example.com", name: "S", role: "USER", plexUserId: "px-stale" });
  userById("u-stale").notificationEmail = "current@example.com";
  await findOrCreatePlexUser({ plexUserId: "px-stale", email: "Old@Cached.example", emailIsFresh: false });
  assert.equal(userById("u-stale").notificationEmail, "current@example.com");
  await findOrCreatePlexUser({ plexUserId: "px-stale", email: "Live@example.com" });
  assert.equal(userById("u-stale").notificationEmail, "live@example.com", "a live plex.tv answer still refreshes it");
});

test("provider-subject binding: an existing plex sub returns that identity (role preserved); an email match alone is REFUSED", async () => {
  // (a) Sub match wins — even when the provider now reports a different email.
  seedUser({
    id: "u-bound",
    email: "bound@example.com",
    name: "Bound",
    role: "ISSUE_ADMIN",
    plexUserId: "px-1",
  });
  const updatesBefore = dbCalls.filter((c) => c === "user.update").length;
  const bySub = asUser(
    await findOrCreatePlexUser({ plexUserId: "px-1", email: "Rotated@New.email", name: "NewName", plexClientId: "browser-client-1" }),
  );
  assert.deepEqual(bySub, { id: "u-bound", email: "bound@example.com", name: "NewName", role: "ISSUE_ADMIN" });
  assert.equal(userById("u-bound").notificationEmail, "rotated@new.email", "notification email follows the verified address");
  assert.equal(userById("u-bound").plexClientId, "browser-client-1", "the browser client id rides the SAME update as the email");
  assert.equal(dbCalls.filter((c) => c === "user.update").length - updatesBefore, 1, "exactly ONE write for a returning user");
  assert.equal(users.length, 1);
  // A sign-in without a usable client id must not clear the stored one.
  await findOrCreatePlexUser({ plexUserId: "px-1", email: "rotated@new.email" });
  assert.equal(userById("u-bound").plexClientId, "browser-client-1", "an absent client id leaves the stored one alone");

  // (b) Email collision with an UNBOUND row (here: an admin) — the
  // account-takeover surface. Must refuse, mutate nothing, and log the rebind.
  seedUser({ id: "u-victim", email: "victim@example.com", name: "Victim", role: "ADMIN" });
  const collision = await findOrCreatePlexUser({ plexUserId: "px-evil", email: "Victim@Example.com" });
  assert.equal(collision, PROVIDER_REBIND_REQUIRED);
  assert.equal(userById("u-victim").plexUserId, null, "the admin row must not be hijacked");
  assert.equal(userById("u-victim").role, "ADMIN");
  assert.equal(users.length, 2, "no new row may be minted on a collision");
  assert.ok(warns.some((w) => w.includes("Manual rebind required")));
});

test("pre-setup bootstrap gate: all three providers refuse to mint the first user; env flag / existing admin open it (as plain USER)", async () => {
  settings.delete("setup_completed_at"); // pre-setup state, no admin exists
  assert.equal(
    await findOrCreatePlexUser({ plexUserId: "px-gate", email: "gate@example.com" }),
    PROVIDER_SETUP_REQUIRED,
  );
  assert.equal(await findOrCreateJellyfinUser("jf-gate", "Gate"), PROVIDER_SETUP_REQUIRED);
  assert.equal(
    await findOrCreateOidcUser({
      issuer: "https://idp.example.com",
      sub: "oidc-gate",
      email: "oidc-gate@example.com",
      emailVerified: true,
      name: null,
      preferredUsername: null,
      picture: null,
      accessToken: null,
      refreshToken: null,
      idToken: "idt",
      expiresAt: null,
    }),
    PROVIDER_SETUP_REQUIRED,
  );
  assert.equal(users.length, 0, "the gate must not mint any row");

  // SUMMONARR_ALLOW_OAUTH_FIRST_ADMIN=true opts OAuth-only deployments in —
  // but the create itself still mints a plain USER (ADMIN only ever comes from
  // runFirstAdminPromotion during the mint).
  process.env.SUMMONARR_ALLOW_OAUTH_FIRST_ADMIN = "true";
  const bootstrap = asUser(await findOrCreatePlexUser({ plexUserId: "px-boot", email: "boot@example.com" }));
  assert.equal(bootstrap.role, "USER");

  // Once ANY admin exists, ordinary onboarding proceeds without the flag even
  // though setup_completed_at is still absent.
  delete process.env.SUMMONARR_ALLOW_OAUTH_FIRST_ADMIN;
  users.length = 0;
  seedUser({ id: "u-adm", email: "admin@example.com", role: "ADMIN" });
  const onboarded = asUser(await findOrCreatePlexUser({ plexUserId: "px-later", email: "later@example.com" }));
  assert.equal(onboarded.role, "USER");
});

test("findOrCreatePlexUser create: role USER, USER-preset bitmask, sanitized name, normalized emails, sub bound", async () => {
  const created = asUser(
    await findOrCreatePlexUser({
      plexUserId: "px-new",
      email: "  New.User@Example.COM ",
      name: " <Eve> ",
      image: "https://plex.tv/avatar.png",
      plexClientId: "browser-client-new",
    }),
  );
  const row = userById(created.id);
  assert.equal(row.plexClientId, "browser-client-new", "the client id lands on the CREATE, not a follow-up update");
  assert.equal(row.email, "new.user@example.com");
  assert.equal(row.notificationEmail, "new.user@example.com");
  assert.equal(row.name, "Eve", "provider display names must be sanitized before storage");
  assert.equal(row.role, "USER");
  assert.equal(row.permissions, PRESETS.USER);
  assert.equal(row.plexUserId, "px-new");
  assert.equal(row.image, "https://plex.tv/avatar.png");
});

// ── authorizeWithJellyfin ───────────────────────────────────────────────────

test("jellyfin: unconfigured URL refuses without fetching; a 401 wire refuses with an invalid_credentials audit", async () => {
  // (a) No jellyfinUrl Setting.
  assert.equal(
    await authorizeWithJellyfin({ username: "user", password: "pw" }, makeReq(chromeUa("jf-nourl"))),
    null,
  );
  assert.equal(fetchCalls.length, 0);
  assert.ok(errors.some((e) => e.includes("Jellyfin URL is not configured")));

  // (b) Configured URL, server rejects the credentials.
  settings.set("jellyfinUrl", "http://10.77.0.1:8096");
  respond = () => new Response("Unauthorized", { status: 401 });
  assert.equal(
    await authorizeWithJellyfin({ username: "user", password: "bad-pw" }, makeReq(chromeUa("jf-401"))),
    null,
  );
  await flushAsync();
  assert.equal(lastAudit().provider, "jellyfin");
  assert.equal(auditDetails().reason, "invalid_credentials");
  assert.equal(users.length, 0);
});

test("jellyfin: an EMPTY password is asked of Jellyfin, which decides; a wrong one still spends the username's budget; an empty username asks nothing", async () => {
  settings.set("jellyfinUrl", "http://10.77.0.9:8096");
  mediaServerUsers.push({ id: "msu-nopw", source: "jellyfin", serverInstance: "", sourceUserId: "jf-nopw", active: true });
  const sent: unknown[] = [];
  respond = (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { Username: string; Pw: string };
    sent.push(body);
    return body.Username === "nopw" && body.Pw === ""
      ? jsonResponse({ User: { Id: "jf-nopw", Name: "No Password" } })
      : new Response("Unauthorized", { status: 401 });
  };
  const ok = await authorizeWithJellyfin({ username: "nopw", password: "" }, makeReq(chromeUa("jf-nopw")));
  assert.ok(ok, "a passwordless Jellyfin account signs in");
  assert.deepEqual(sent, [{ Username: "nopw", Pw: "" }], "the empty password is passed on as it is");

  // An account that has a password: Jellyfin refuses, and blank guesses are bounded like any other.
  sent.length = 0;
  for (let i = 0; i < 60; i++) {
    assert.equal(await authorizeWithJellyfin({ username: "haspw", password: "" }, makeReq(chromeUa(`jf-blank-${i}`))), null);
  }
  assert.ok(sent.length > 0 && sent.length < 60, `blank guesses stop reaching Jellyfin (${sent.length} of 60 did)`);

  sent.length = 0;
  assert.equal(await authorizeWithJellyfin({ username: "", password: "" }, makeReq(chromeUa("jf-nouser"))), null);
  assert.deepEqual(sent, [], "no username, no request");
});

test("jellyfin membership gate: VALID credentials refuse when the account is unknown or its MediaServerUser is inactive", async () => {
  settings.set("jellyfinUrl", "http://10.77.0.2:8096");
  respond = (url) => {
    if (url.pathname === "/Users/AuthenticateByName") {
      return jsonResponse({ User: { Id: "jf-unknown", Name: "Unknown Account" } });
    }
    throw new Error(`unexpected fetch to ${url}`);
  };

  // Unknown account: no MediaServerUser row, no bound User.
  assert.equal(
    await authorizeWithJellyfin({ username: "unknown", password: "pw" }, makeReq(chromeUa("jf-gate"))),
    null,
  );
  await flushAsync();
  assert.equal(auditDetails().reason, "not_authorized");
  assert.ok(warns.some((w) => w.includes("not an authorized member")));
  assert.equal(users.length, 0, "a refused account must not be provisioned");

  // A soft-deleted (inactive) member is NOT a member — the gate filters active:true.
  mediaServerUsers.push({ id: "msu-1", source: "jellyfin", serverInstance: "", sourceUserId: "jf-unknown", active: false });
  assert.equal(
    await authorizeWithJellyfin({ username: "unknown", password: "pw" }, makeReq(chromeUa("jf-gate"))),
    null,
  );
  await flushAsync();
  assert.equal(auditDetails().reason, "not_authorized");
});

test("jellyfin: an ACTIVE synced member is provisioned with the synthetic @jellyfin.local email and device payload", async () => {
  settings.set("jellyfinUrl", "http://10.77.0.3:8096");
  mediaServerUsers.push({ id: "msu-2", source: "jellyfin", serverInstance: "", sourceUserId: "jf-1", active: true });
  respond = (url) => {
    if (url.pathname === "/Users/AuthenticateByName") {
      return jsonResponse({ User: { Id: "jf-1", Name: "Jelly User" } });
    }
    throw new Error(`unexpected fetch to ${url}`);
  };

  const result = await authorizeWithJellyfin(
    { username: "jelly", password: "pw", rememberMe: "true" },
    makeReq(chromeUa("jf-member")),
  );
  assert.ok(result, "an active synced member must sign in");
  assert.equal(result.email, "jellyfin-jf-1@jellyfin.local");
  assert.equal(result.name, "Jelly User");
  assert.equal(result.role, "USER");
  assert.equal(result.rememberMe, "true");
  assert.match(result._sessionId as string, UUID_RE);
  const row = users.find((u) => u.jellyfinUserId === "jf-1");
  assert.ok(row, "the member must be provisioned");
  assert.equal(row.email, "jellyfin-jf-1@jellyfin.local");
  assert.equal(row.permissions, PRESETS.USER);
  assert.equal(row.jellyfinInstance, "", "a new identity is bound to the server it signed in through (34e)");
});

test("jellyfin gate bypasses: a returning BOUND user passes without a member row (name refreshed); restrict=\"false\" opens the gate", async () => {
  settings.set("jellyfinUrl", "http://10.77.0.4:8096");

  // (a) Returning user: bound jellyfinUserId, no MediaServerUser row — an
  // upgrade must not lock out anyone who has already signed in.
  seedUser({
    id: "u-jf",
    email: "jellyfin-jf-2@jellyfin.local",
    name: "Old Name",
    jellyfinUserId: "jf-2",
    jellyfinInstance: "",
  });
  respond = (url) => {
    if (url.pathname === "/Users/AuthenticateByName") {
      return jsonResponse({ User: { Id: "jf-2", Name: "New Name" } });
    }
    throw new Error(`unexpected fetch to ${url}`);
  };
  const returning = await authorizeWithJellyfin(
    { username: "jelly2", password: "pw" },
    makeReq(chromeUa("jf-return")),
  );
  assert.ok(returning);
  assert.equal(returning.id, "u-jf");
  assert.equal(returning.name, "New Name");
  assert.equal(userById("u-jf").name, "New Name", "a changed display name is refreshed on sign-in");

  // (b) jellyfinRestrictSignIn="false" disables the gate: a brand-new account
  // is provisioned with no member row and no binding.
  settings.set("jellyfinRestrictSignIn", "false");
  respond = (url) => {
    if (url.pathname === "/Users/AuthenticateByName") {
      return jsonResponse({ User: { Id: "jf-3", Name: "Open Door" } });
    }
    throw new Error(`unexpected fetch to ${url}`);
  };
  const open = await authorizeWithJellyfin(
    { username: "jelly3", password: "pw" },
    makeReq(chromeUa("jf-open")),
  );
  assert.ok(open, "with the gate explicitly disabled, any valid server credential signs in");
  assert.ok(users.some((u) => u.jellyfinUserId === "jf-3"));
});

test("jellyfin (34e): the synthetic address is NOT a lookup key — a row holding it without the binding is refused, never bound", async () => {
  settings.set("jellyfinUrl", "http://10.77.0.5:8096");
  // A row carrying jellyfin-jf-4@jellyfin.local but no jellyfinUserId — e.g. a
  // local account a delegate created before the reserved domains were refused.
  // Sign-in used to bind to it and hand its creator the Jellyfin user's next
  // sign-in. (Genuine pre-binding Jellyfin rows were bound once by the boot
  // backfill, tests/jellyfin-identity.test.mts.)
  seedUser({ id: "u-squat", email: "jellyfin-jf-4@jellyfin.local", name: "Squatter", passwordHash: PASSWORD_HASH });
  mediaServerUsers.push({ id: "msu-4", source: "jellyfin", serverInstance: "", sourceUserId: "jf-4", active: true });
  respond = (url) => {
    if (url.pathname === "/Users/AuthenticateByName") {
      return jsonResponse({ User: { Id: "jf-4", Name: "Real Owner" } });
    }
    throw new Error(`unexpected fetch to ${url}`);
  };

  const result = await authorizeWithJellyfin(
    { username: "jf4", password: "pw" },
    makeReq(chromeUa("jf-squat")),
  );
  assert.equal(result, null, "a row holding the placeholder address is not this identity");
  await flushAsync();
  assert.equal(auditDetails().reason, "email_collision_needs_rebind");
  assert.equal(userById("u-squat").jellyfinUserId, null, "sign-in must never bind an account by its address");
  assert.equal(userById("u-squat").name, "Squatter");
  assert.equal(users.length, 1, "and must not mint a second row (the address is unique)");
});

// ── multi-instance (Phase 1.5) ──────────────────────────────────────────────

test("jellyfin multi-instance: MediaServerUser membership is scoped to the instance signed into", async () => {
  settings.set("jellyfinUrl", "http://10.77.10.1:8096");
  settings.set("jellyfinRemoteUrl", "http://10.77.10.2:8096");
  respond = (url) => {
    if (url.pathname === "/Users/AuthenticateByName") {
      return jsonResponse({ User: { Id: "jf-multi", Name: "Multi" } });
    }
    throw new Error(`unexpected fetch to ${url}`);
  };
  // Active member of "remote" ONLY — the default instance's gate must not see it.
  mediaServerUsers.push({ id: "msu-remote", source: "jellyfin", serverInstance: "remote", sourceUserId: "jf-multi", active: true });

  assert.equal(
    await authorizeWithJellyfin({ username: "multi", password: "pw" }, makeReq(chromeUa("jf-multi-default"))),
    null,
    "a member of the remote instance must not be admitted via the default instance",
  );
  await flushAsync();
  assert.equal(auditDetails().reason, "not_authorized");
  assert.equal(users.length, 0);

  // The SAME server credential, presented against "remote", is admitted.
  const remoteResult = await authorizeWithJellyfin(
    { username: "multi", password: "pw" },
    makeReq(chromeUa("jf-multi-remote")),
    "remote",
  );
  assert.ok(remoteResult, "the remote instance's own member must be admitted via that instance");
  assert.equal(users.length, 1);
});

test("jellyfin multi-instance: restrict-sign-in is independently configurable per instance", async () => {
  settings.set("jellyfinUrl", "http://10.77.10.3:8096");
  settings.set("jellyfinRemoteUrl", "http://10.77.10.4:8096");
  settings.set("jellyfinRemoteRestrictSignIn", "false"); // remote is open; default stays fail-closed
  respond = (url) => {
    if (url.pathname === "/Users/AuthenticateByName") {
      return jsonResponse({ User: { Id: "jf-open-remote", Name: "Open Remote" } });
    }
    throw new Error(`unexpected fetch to ${url}`);
  };

  // Unknown account, no MediaServerUser anywhere — refused via the (still
  // restricted) default instance...
  assert.equal(
    await authorizeWithJellyfin({ username: "openremote", password: "pw" }, makeReq(chromeUa("jf-open-default"))),
    null,
  );
  await flushAsync();
  assert.equal(auditDetails().reason, "not_authorized");

  // ...but admitted via "remote", whose restrict flag is independently off.
  const admitted = await authorizeWithJellyfin(
    { username: "openremote", password: "pw" },
    makeReq(chromeUa("jf-open-remote2")),
    "remote",
  );
  assert.ok(admitted, "an instance with restrict-sign-in disabled admits any valid credential on THAT instance");
});

function jellyfinSignInAs(id: string, name = "JF User"): void {
  respond = (url) => {
    if (url.pathname === "/Users/AuthenticateByName") return jsonResponse({ User: { Id: id, Name: name } });
    if (url.pathname === "/Users/AuthenticateWithQuickConnect") return jsonResponse({ User: { Id: id, Name: name } });
    throw new Error(`unexpected fetch to ${url}`);
  };
}

test("jellyfin multi-instance (34e): an identity is bound to its server — another configured server can't vouch for it", async () => {
  settings.set("jellyfinUrl", "http://10.77.10.5:8096");
  settings.set("jellyfinRemoteUrl", "http://10.77.10.6:8096");
  // An ADMIN bound through the default server. Whoever runs "remote" controls
  // its database and has minted a user carrying the same id, which remote's
  // sync dutifully lists as an active member there.
  seedUser({ id: "u-jf-bound", email: "jellyfin-jf-global@jellyfin.local", name: "Owner", role: "ADMIN", jellyfinUserId: "jf-global", jellyfinInstance: "" });
  mediaServerUsers.push({ id: "msu-twin", source: "jellyfin", serverInstance: "remote", sourceUserId: "jf-global", active: true });
  jellyfinSignInAs("jf-global", "Twin");

  const viaRemote = await authorizeWithJellyfin({ username: "twin", password: "pw" }, makeReq(chromeUa("jf-twin-remote")), "remote");
  assert.equal(viaRemote, null, "a second server must not sign anyone into an identity bound to the first");
  await flushAsync();
  assert.equal(auditDetails().reason, "instance_mismatch");
  assert.equal(lastAudit().provider, "jellyfin");
  assert.equal(userById("u-jf-bound").jellyfinInstance, "", "a refused sign-in never moves the binding");
  assert.equal(userById("u-jf-bound").name, "Owner", "nor touches the row");

  // Through its own server it still signs in.
  const viaDefault = await authorizeWithJellyfin({ username: "owner", password: "pw" }, makeReq(chromeUa("jf-twin-default")));
  assert.ok(viaDefault);
  assert.equal(viaDefault.id, "u-jf-bound");
});

test("jellyfin multi-instance (34e): the returning-user gate bypass counts only a binding to THIS server", async () => {
  settings.set("jellyfinUrl", "http://10.77.10.9:8096");
  settings.set("jellyfinRemoteUrl", "http://10.77.10.10:8096");
  // Bound through the default server, no MediaServerUser row anywhere; remote
  // keeps its (default) restrict-sign-in policy. A binding to ANOTHER server
  // must not open remote's membership gate — refused at the gate itself.
  seedUser({ id: "u-jf-gate", email: "jellyfin-jf-gate@jellyfin.local", jellyfinUserId: "jf-gate2", jellyfinInstance: "" });
  jellyfinSignInAs("jf-gate2");
  assert.equal(
    await authorizeWithJellyfin({ username: "g", password: "pw" }, makeReq(chromeUa("jf-gate-remote")), "remote"),
    null,
  );
  await flushAsync();
  assert.equal(auditDetails().reason, "not_authorized");
});

test("jellyfin (34e): a pre-34e row (no instance) adopts the server of its next sign-in when no server reported the id first", async () => {
  settings.set("jellyfinUrl", "http://10.77.11.1:8096");
  settings.set("jellyfinRemoteUrl", "http://10.77.11.2:8096");
  seedUser({ id: "u-jf-legacy", email: "jellyfin-jf-legacy@jellyfin.local", jellyfinUserId: "jf-legacy" });
  jellyfinSignInAs("jf-legacy");

  const first = await authorizeWithJellyfin({ username: "l", password: "pw" }, makeReq(chromeUa("jf-legacy-remote")), "remote");
  assert.ok(first, "with no evidence the first sign-in decides");
  assert.equal(userById("u-jf-legacy").jellyfinInstance, "remote");

  // From then on the binding holds — even through a server whose gate is open
  // (so it is the binding, not the membership gate, that refuses).
  settings.set("jellyfinRestrictSignIn", "false");
  assert.equal(await authorizeWithJellyfin({ username: "l", password: "pw" }, makeReq(chromeUa("jf-legacy-default"))), null);
  await flushAsync();
  assert.equal(auditDetails().reason, "instance_mismatch");
});

test("jellyfin (34e): a pre-34e row belongs to the server its id was FIRST seen on — a later twin elsewhere can't claim it", async () => {
  settings.set("jellyfinUrl", "http://10.77.11.3:8096");
  settings.set("jellyfinRemoteUrl", "http://10.77.11.4:8096");
  seedUser({ id: "u-jf-seen", email: "jellyfin-jf-seen@jellyfin.local", jellyfinUserId: "jf-seen" });
  // The genuine server reported the id long before the twin appeared on remote.
  mediaServerUsers.push({ id: "msu-later", source: "jellyfin", serverInstance: "remote", sourceUserId: "jf-seen", active: true, createdAt: new Date("2026-10-01T00:00:00Z") });
  mediaServerUsers.push({ id: "msu-first", source: "jellyfin", serverInstance: "", sourceUserId: "jf-seen", active: false, createdAt: new Date("2026-01-01T00:00:00Z") });
  jellyfinSignInAs("jf-seen");

  assert.equal(await authorizeWithJellyfin({ username: "s", password: "pw" }, makeReq(chromeUa("jf-seen-remote")), "remote"), null);
  await flushAsync();
  assert.equal(auditDetails().reason, "instance_mismatch");
  assert.equal(userById("u-jf-seen").jellyfinInstance, null, "the twin's attempt adopts nothing");

  const genuine = await authorizeWithJellyfin({ username: "s", password: "pw" }, makeReq(chromeUa("jf-seen-default")));
  assert.ok(genuine, "the first-seen server's sign-in is admitted (a soft-deleted row still counts as evidence)");
  assert.equal(userById("u-jf-seen").jellyfinInstance, "");
});

test("jellyfin (34e): the adoption is CONDITIONAL — a racing first sign-in through another server wins, this one is refused", async () => {
  settings.set("jellyfinUrl", "http://10.77.11.5:8096");
  seedUser({ id: "u-jf-race", email: "jellyfin-jf-race@jellyfin.local", jellyfinUserId: "jf-race" });
  jellyfinSignInAs("jf-race");
  // Another sign-in adopts "remote" between this one's read and its write.
  const realUpdateMany = models.user.updateMany;
  models.user.updateMany = async (args) => {
    if ("jellyfinInstance" in args.where) userById("u-jf-race").jellyfinInstance = "remote";
    return realUpdateMany(args);
  };
  try {
    assert.equal(await authorizeWithJellyfin({ username: "r", password: "pw" }, makeReq(chromeUa("jf-race"))), null);
  } finally {
    models.user.updateMany = realUpdateMany;
  }
  await flushAsync();
  assert.equal(auditDetails().reason, "instance_mismatch");
  assert.equal(userById("u-jf-race").jellyfinInstance, "remote", "the winner's binding is never overwritten");
});

test("jellyfin QuickConnect (34e): a server the identity isn't bound to is refused with the same audit reason", async () => {
  settings.set("jellyfinUrl", "http://10.77.11.6:8096");
  settings.set("jellyfinRemoteUrl", "http://10.77.11.7:8096");
  settings.set("jellyfinRemoteRestrictSignIn", "false");
  seedUser({ id: "u-jf-qc", email: "jellyfin-jf-qc@jellyfin.local", jellyfinUserId: "jf-qc", jellyfinInstance: "" });
  jellyfinSignInAs("jf-qc");
  const workBefore = scryptWorkDone();
  assert.equal(await authorizeWithJellyfinQuickConnect({ secret: "qc-bound-elsewhere" }, makeReq(chromeUa("qc-mismatch")), "remote"), null);
  await flushAsync();
  assert.ok(scryptWorkDone() > workBefore, "an identity refusal is padded like the password path's");
  assert.equal(lastAudit().provider, "jellyfin-quickconnect");
  assert.equal(auditDetails().reason, "instance_mismatch");
});

test("findOrCreateJellyfinUser: a new user anchors on the SYNTHETIC email with zero upstream probes", async () => {
  // The old "real email" probe here was dead code — Jellyfin's UserDto carries
  // no Email field in any version, so it always came back empty and every
  // Jellyfin account anchored on the synthetic address anyway. The probe (and
  // its per-instance config read) is gone; creation must be probe-free.
  settings.set("jellyfinRemoteUrl", "http://10.77.10.8:8096");
  settings.set("jellyfinRemoteApiKey", "remote-api-key");
  respond = (url) => {
    throw new Error(`unexpected fetch to ${url} — user creation must not probe the Jellyfin server`);
  };

  const created = asUser(await findOrCreateJellyfinUser("jf-email-remote", "Remote Email", "remote"));
  assert.equal(created.email, "jellyfin-jf-email-remote@jellyfin.local", "new accounts anchor on the synthetic address");
  assert.equal(userById(created.id).jellyfinInstance, "remote", "and are bound to the server they signed in through");
  assert.equal(fetchCalls.length, 0, "no upstream call during user creation");
});

test("jellyfin QuickConnect: instance selects which server's URL is used, and its own membership gate applies", async () => {
  // The default instance is intentionally left unconfigured — proves the URL
  // (and therefore the membership check) really comes from the instance
  // argument, not a hardcoded default fallback.
  settings.set("jellyfinRemoteUrl", "http://10.77.10.7:8096");
  mediaServerUsers.push({ id: "msu-qc-remote", source: "jellyfin", serverInstance: "remote", sourceUserId: "jf-qc-remote", active: true });
  respond = (url) => {
    if (url.pathname === "/Users/AuthenticateWithQuickConnect") {
      return jsonResponse({ User: { Id: "jf-qc-remote", Name: "QC Remote" } });
    }
    throw new Error(`unexpected fetch to ${url}`);
  };

  const result = await authorizeWithJellyfinQuickConnect(
    { secret: "qc-secret-remote" },
    makeReq(chromeUa("qc-remote")),
    "remote",
  );
  assert.ok(result, "QuickConnect against a configured named instance must succeed");
  assert.equal(fetchCalls[0]?.url.origin, "http://10.77.10.7:8096");
});

test("jellyfin QuickConnect shares the password path's tail: unconfigured URL, a refused secret, and the membership gate each refuse under the quickconnect provider", async () => {
  // (a) No URL for the instance: refused without a fetch.
  assert.equal(await authorizeWithJellyfinQuickConnect({ secret: "qc-nourl" }, makeReq(chromeUa("qc-nourl"))), null);
  assert.equal(fetchCalls.length, 0);
  assert.ok(errors.some((e) => e.includes("[jellyfin quickconnect auth] Jellyfin URL is not configured")));

  // (b) The server refuses the secret: padded and audited exactly like the
  // password path's refusal, so neither timing nor the audit reason tells the
  // two sign-ins apart.
  settings.set("jellyfinUrl", "http://10.77.12.1:8096");
  respond = () => new Response("Unauthorized", { status: 401 });
  const workBefore = scryptWorkDone();
  assert.equal(await authorizeWithJellyfinQuickConnect({ secret: "qc-refused" }, makeReq(chromeUa("qc-refused"))), null);
  await flushAsync();
  assert.ok(scryptWorkDone() > workBefore, "the refused secret is padded with a dummy password check");
  assert.equal(lastAudit().provider, "jellyfin-quickconnect");
  assert.equal(auditDetails().reason, "invalid_credentials");

  // (c) A valid secret for an account that is no member of this instance.
  jellyfinSignInAs("jf-qc-stranger");
  assert.equal(await authorizeWithJellyfinQuickConnect({ secret: "qc-stranger" }, makeReq(chromeUa("qc-stranger"))), null);
  await flushAsync();
  assert.equal(lastAudit().provider, "jellyfin-quickconnect");
  assert.equal(auditDetails().reason, "not_authorized");
  assert.ok(warns.some((w) => w.includes("[jellyfin quickconnect auth] sign-in refused")));
  assert.equal(users.length, 0, "nothing is provisioned on any refusal");

  // (d) A member signs in with the device payload and the remember-me choice.
  mediaServerUsers.push({ id: "msu-qc-member", source: "jellyfin", serverInstance: "", sourceUserId: "jf-qc-stranger", active: true });
  const ok = await authorizeWithJellyfinQuickConnect({ secret: "qc-member", rememberMe: "true" }, makeReq(chromeUa("qc-member")));
  assert.ok(ok);
  assert.equal(ok.email, "jellyfin-jf-qc-stranger@jellyfin.local");
  assert.equal(ok.rememberMe, "true");
  assert.match(ok._sessionId, UUID_RE);
});

test("jellyfin QuickConnect: the per-secret bucket (hashed key) refuses brute redemption before any fetch", async () => {
  // Trip the per-secret bucket exactly as rotating-IP redemption would.
  const secret = "qc-secret-locked";
  const secretKey = `jellyfin-qc-secret:${createHash("sha256").update(secret).digest("hex").slice(0, 16)}`;
  for (let i = 0; i < 10; i++) checkRateLimit(secretKey, 10, 5 * 60 * 1000);

  assert.equal(
    await authorizeWithJellyfinQuickConnect({ secret }, makeReq(chromeUa("qc"))),
    null,
  );
  assert.equal(fetchCalls.length, 0, "a rate-limited secret must never reach the server");
  await flushAsync();
  assert.equal(lastAudit().provider, "jellyfin-quickconnect");
  assert.equal(auditDetails().reason, "rate_limited");
});

// ── findOrCreateOidcUser ────────────────────────────────────────────────────

const ISS = "https://idp.example.com";

function oidcClaims(overrides: Partial<{
  issuer: string;
  sub: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
  preferredUsername: string | null;
  picture: string | null;
  accessToken: string | null;
  refreshToken: string | null;
  idToken: string;
  expiresAt: number | null;
}> = {}) {
  return {
    issuer: ISS,
    sub: "sub-1",
    email: "Oidc.User@Example.com",
    emailVerified: true,
    name: "OIDC User",
    preferredUsername: "oidcuser",
    picture: "https://idp.example.com/pic.png",
    accessToken: "at-raw",
    refreshToken: "rt-raw",
    idToken: "idt-raw",
    expiresAt: 1_234_567_890,
    ...overrides,
  };
}

function seedOidcAccount(overrides: Partial<AccountRow> & { userId: string; providerAccountId: string }): AccountRow {
  const row: AccountRow = {
    id: `acc-${overrides.providerAccountId}`,
    type: "oidc",
    provider: "oidc",
    issuer: ISS,
    access_token: "old-at",
    refresh_token: "old-rt",
    id_token: "old-idt",
    expires_at: 1,
    ...overrides,
  };
  accounts.push(row);
  return row;
}

test("oidc: an unverified or missing email is REFUSED (returned, not thrown) before any row is touched", async () => {
  // A throw used to surface as a 500 on the native route; a refusal is a
  // verdict on the credential and is audited (oidc-signin.ts).
  assert.equal(refusalReason(await findOrCreateOidcUser(oidcClaims({ emailVerified: false }))), "email_unverified");
  assert.equal(refusalReason(await findOrCreateOidcUser(oidcClaims({ email: null }))), "email_missing");
  assert.equal(users.length, 0);
  assert.equal(accounts.length, 0);
});

test("oidc: an existing (issuer, sub) account returns THAT identity regardless of the reported email, and refreshes the stored tokens", async () => {
  seedUser({ id: "u-oidc", email: "linked@example.com", name: "Linked", role: "ISSUE_ADMIN" });
  seedOidcAccount({ userId: "u-oidc", providerAccountId: "sub-1" });

  // The IdP now reports a completely different email — the subject binding wins.
  const result = await findOrCreateOidcUser(oidcClaims({ sub: "sub-1", email: "totally@different.example" }));
  assert.deepEqual(result, { id: "u-oidc", email: "linked@example.com", name: "Linked", role: "ISSUE_ADMIN" });
  assert.equal(users.length, 1, "no second row may be minted");
  assert.equal(accounts[0].access_token, "at-raw");
  assert.equal(accounts[0].refresh_token, "rt-raw");
  assert.equal(accounts[0].id_token, "idt-raw");
  assert.equal(accounts[0].expires_at, 1_234_567_890);
});

test("oidc: the returning-user lookup asks for no token column and no password hash", async () => {
  // A top-level account read decrypts every token column it returns; these are
  // about to be overwritten, and the user's secrets are not needed to sign in.
  seedUser({ id: "u-lean", email: "lean@example.com", role: "USER" });
  seedOidcAccount({ userId: "u-lean", providerAccountId: "sub-lean" });
  accountLookups.length = 0;
  asUser(await findOrCreateOidcUser(oidcClaims({ sub: "sub-lean" })));
  assert.deepEqual(accountLookups.map((a) => (a as { select?: unknown; include?: unknown })), [
    {
      where: { provider_providerAccountId: { provider: "oidc", providerAccountId: "sub-lean" } },
      select: { id: true, issuer: true, user: { select: { id: true, email: true, name: true, role: true } } },
    },
  ]);
});

test("oidc: a returning (issuer, sub) user signs in even when the IdP now omits or does not verify the email; a NEW link still needs both", async () => {
  seedUser({ id: "u-ret", email: "ret@example.com", name: "Ret", role: "USER" });
  seedOidcAccount({ userId: "u-ret", providerAccountId: "sub-ret" });
  const r1 = asUser(await findOrCreateOidcUser(oidcClaims({ sub: "sub-ret", emailVerified: false })));
  assert.equal(r1.id, "u-ret");
  const r2 = asUser(await findOrCreateOidcUser(oidcClaims({ sub: "sub-ret", email: null })));
  assert.equal(r2.id, "u-ret");
  assert.equal(refusalReason(await findOrCreateOidcUser(oidcClaims({ sub: "sub-other", emailVerified: false }))), "email_unverified");
});

test("oidc (34e): a subject bound under ANOTHER issuer is refused — no token refresh, no takeover, no second account", async () => {
  // OIDC_ISSUER was pointed at a new IdP whose user happens to carry the old
  // IdP's subject. A sub is unique only within its issuer.
  seedUser({ id: "u-old-idp", email: "owner@example.com", role: "ADMIN" });
  seedOidcAccount({ userId: "u-old-idp", providerAccountId: "sub-shared", issuer: "https://old-idp.example.com" });

  const result = await findOrCreateOidcUser(
    oidcClaims({ sub: "sub-shared", issuer: "https://new-idp.example.com", email: "someone@new-idp.example.com" }),
  );
  assert.equal(refusalReason(result), "issuer_mismatch");
  assert.equal(accounts[0].issuer, "https://old-idp.example.com");
  assert.equal(accounts[0].access_token, "old-at", "a refused sign-in must not overwrite the bound account's tokens");
  assert.equal(users.length, 1);
  assert.equal(accounts.length, 1);
});

test("oidc (34e): a pre-34e row (null issuer) adopts the issuer of its next sign-in, then refuses any other", async () => {
  seedUser({ id: "u-legacy-oidc", email: "legacy@example.com" });
  seedOidcAccount({ userId: "u-legacy-oidc", providerAccountId: "sub-legacy", issuer: null });

  const first = asUser(await findOrCreateOidcUser(oidcClaims({ sub: "sub-legacy" })));
  assert.equal(first.id, "u-legacy-oidc");
  assert.equal(accounts[0].issuer, ISS, "the first sign-in after the upgrade binds the issuer");
  assert.equal(accounts[0].access_token, "at-raw", "and still refreshes the tokens (a separate update — updateMany refuses token columns)");

  assert.equal(
    refusalReason(await findOrCreateOidcUser(oidcClaims({ sub: "sub-legacy", issuer: "https://other-idp.example.com" }))),
    "issuer_mismatch",
  );
});

test("oidc (34e): the null-issuer adoption is CONDITIONAL — a racing first sign-in under another issuer wins, this one is refused", async () => {
  seedUser({ id: "u-race-oidc", email: "race@example.com" });
  seedOidcAccount({ userId: "u-race-oidc", providerAccountId: "sub-race", issuer: null });
  const realUpdateMany = models.account.updateMany;
  models.account.updateMany = async (args) => {
    accounts[0].issuer = "https://racer.example.com";
    return realUpdateMany(args);
  };
  try {
    assert.equal(refusalReason(await findOrCreateOidcUser(oidcClaims({ sub: "sub-race" }))), "issuer_mismatch");
  } finally {
    models.account.updateMany = realUpdateMany;
  }
  assert.equal(accounts[0].issuer, "https://racer.example.com", "the winner's issuer is never overwritten");
  assert.equal(accounts[0].access_token, "old-at");
});

test("oidc (34e): an email in a reserved domain is refused before the email lookup — no row, no link", async () => {
  seedUser({ id: "u-jf-owner", email: "jellyfin-abc@jellyfin.local", jellyfinUserId: "abc" });
  for (const email of ["jellyfin-zzz@jellyfin.local", "Someone@DISCORD.local", "deleted-u1@deleted.invalid"]) {
    assert.equal(
      refusalReason(await findOrCreateOidcUser(oidcClaims({ sub: `sub-${email}`, email }))),
      "reserved_email",
      email,
    );
  }
  assert.equal(users.length, 1);
  assert.equal(accounts.length, 0);
});

test("oidc (34e): allowCreate:false refuses a NEW account (existing_users_only) but still admits a returning one", async () => {
  assert.equal(
    refusalReason(await findOrCreateOidcUser(oidcClaims({ sub: "sub-brand-new", email: "brand-new@example.com" }), { allowCreate: false })),
    "existing_users_only",
  );
  assert.equal(users.length, 0);
  assert.equal(accounts.length, 0);

  seedUser({ id: "u-existing-oidc", email: "existing@example.com" });
  seedOidcAccount({ userId: "u-existing-oidc", providerAccountId: "sub-existing" });
  assert.equal(asUser(await findOrCreateOidcUser(oidcClaims({ sub: "sub-existing" }), { allowCreate: false })).id, "u-existing-oidc");
});

test("plex (34e): a plex.tv account whose email is in a reserved domain is refused, never minted", async () => {
  assert.equal(
    refusalReason(await findOrCreatePlexUser({ plexUserId: "px-reserved", email: "jellyfin-victim@jellyfin.local" })),
    "reserved_email",
  );
  assert.equal(users.length, 0);
});

test("oidc: email collision with an unbound row is REFUSED (SSO-takeover guard); the create path issues a TOP-LEVEL account.create in one tx", async () => {
  // (a) Collision: an attacker-controlled IdP vouching the victim's email must
  // not inherit the victim's row — even with email_verified=true.
  seedUser({ id: "u-vic2", email: "victim2@example.com", role: "ADMIN" });
  assert.equal(
    await findOrCreateOidcUser(oidcClaims({ sub: "sub-evil", email: "Victim2@Example.com" })),
    PROVIDER_REBIND_REQUIRED,
  );
  assert.equal(users.length, 1);
  assert.equal(accounts.length, 0);
  assert.ok(warns.some((w) => w.includes("Manual rebind required")));

  // (b) Create: user + account in one $transaction, the account as a TOP-LEVEL
  // account.create (the shape the prisma.ts encryption extension hooks — a
  // nested relation write would bypass it, guardrail 7a) with the RAW tokens
  // passed through for the extension to encrypt.
  const txCountBefore = dbCalls.filter((c) => c === "$transaction").length;
  const created = asUser(
    await findOrCreateOidcUser(
      oidcClaims({ sub: "sub-new", email: "  OIDC.New@Example.COM ", name: " <O> New " }),
    ),
  );
  assert.equal(dbCalls.filter((c) => c === "$transaction").length, txCountBefore + 1);
  const row = userById(created.id);
  assert.equal(row.email, "oidc.new@example.com");
  assert.equal(row.notificationEmail, "oidc.new@example.com");
  assert.equal(row.name, "O New", "IdP display names must be sanitized");
  assert.equal(row.role, "USER");
  assert.equal(row.permissions, PRESETS.USER);
  const account = accounts.at(-1);
  assert.ok(account, "the tx must create the account row");
  assert.equal(account.userId, row.id);
  assert.equal(account.type, "oidc");
  assert.equal(account.provider, "oidc");
  assert.equal(account.providerAccountId, "sub-new");
  assert.equal(account.issuer, ISS, "the account is bound to the issuer it was created under (34e)");
  assert.equal(account.access_token, "at-raw");
  assert.equal(account.refresh_token, "rt-raw");
  assert.equal(account.id_token, "idt-raw");
  assert.equal(account.expires_at, 1_234_567_890);
});

// ── signInAndMintSession ────────────────────────────────────────────────────

function mintableUser(id: string, opts: { ua?: string; rememberMe?: string } = {}): AuthorizedSignIn {
  const row = userById(id);
  const device = buildDeviceMeta(new Headers({ "user-agent": opts.ua ?? chromeUa(`mint-${id}`) }));
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    ...(opts.rememberMe !== undefined ? { rememberMe: opts.rememberMe } : {}),
    ...device,
  };
}

test("mint (credentials): a password change landing between the verify and the mint refuses the sign-in — no AuthSession row, no token", async () => {
  seedUser({ id: "u-race", email: "race@example.com", passwordHash: PASSWORD_HASH });
  const user = await authorizeWithCredentials({ email: "race@example.com", password: PASSWORD }, makeReq(chromeUa("race")));
  assert.ok(user, "the password verified");

  // The owner changes the password before this sign-in mints.
  userById("u-race").passwordHash = await hashPassword("a brand new passphrase");
  const before = authSessions.size;
  await assert.rejects(signInAndMintSession({ user, providerId: "credentials" }), PasswordChangedDuringSignInError);
  assert.equal(authSessions.size, before, "no session row may survive the change");
  assert.ok(dbCalls.includes("$queryRaw"), "the stored hash is re-read under the row lock");

  // A purge (hash nulled) refuses the same way.
  const user2 = await authorizeWithCredentials({ email: "race@example.com", password: "a brand new passphrase" }, makeReq(chromeUa("race2")));
  assert.ok(user2);
  userById("u-race").passwordHash = null;
  await assert.rejects(signInAndMintSession({ user: user2, providerId: "credentials" }), PasswordChangedDuringSignInError);
});

test("mint (credentials): two-factor enabled between the password step and the mint refuses a password-only session", async () => {
  seedUser({ id: "u-mfa-race", email: "mfa-race@example.com", passwordHash: PASSWORD_HASH });
  const user = await authorizeWithCredentials({ email: "mfa-race@example.com", password: PASSWORD }, makeReq(chromeUa("mfa-race")));
  assert.ok(user, "the password verified");
  totpEnabled = true;
  const before = authSessions.size;
  await assert.rejects(signInAndMintSession({ user, providerId: "credentials" }), MfaEnabledDuringSignInError);
  assert.equal(authSessions.size, before, "no session row may survive the factor enable");
  totpEnabled = false;
});

test("mint (credentials): an unchanged password mints inside the locked re-check; SSO mints never take it", async () => {
  seedUser({ id: "u-steady", email: "steady@example.com", passwordHash: PASSWORD_HASH });
  const user = await authorizeWithCredentials({ email: "steady@example.com", password: PASSWORD }, makeReq(chromeUa("steady")));
  assert.ok(user);
  dbCalls.length = 0;
  const result = await signInAndMintSession({ user, providerId: "credentials" });
  assert.ok(authSessions.has(result.sessionId));
  assert.ok(dbCalls.includes("$queryRaw"));

  // A provider with no verified password writes the row without the re-check.
  seedUser({ id: "u-sso", email: "sso@example.com" });
  dbCalls.length = 0;
  const sso = await signInAndMintSession({ user: mintableUser("u-sso"), providerId: "plex" });
  assert.ok(authSessions.has(sso.sessionId));
  assert.ok(!dbCalls.includes("$queryRaw"));
});

test("mint (credentials): SignInResult + JWT claims, the AuthSession row, an emailHash-only audit, and the DB-resolved vs provider-pinned mediaServer", async () => {
  seedUser({
    id: "u-mint",
    email: "mint@example.com",
    name: "Minty",
    role: "USER",
    permissions: PRESETS.USER,
    mediaServer: "jellyfin",
  });
  const ua = chromeUa("mint-main");
  const user = mintableUser("u-mint", { ua });
  const result = await signInAndMintSession({ user, providerId: "credentials" });

  // Result shape.
  assert.deepEqual(result.user, {
    id: "u-mint",
    role: "USER",
    email: "mint@example.com",
    name: "Minty",
    provider: "credentials",
    mediaServer: "jellyfin", // credentials/oidc resolve the DB column
  });
  assert.equal(result.sessionId, user._sessionId);
  assertApprox(result.expiresInSeconds, 3600, "desktop default TTL");

  // The JWT round-trips with the full claim set.
  const claims = await verifySessionJwt(result.token);
  assert.ok(claims, "the minted JWT must verify");
  assert.equal(claims.id, "u-mint");
  assert.equal(claims.role, "USER");
  assert.equal(claims.permissions, PRESETS.USER.toString(), "the permissions claim is read from the DB row");
  assert.equal(claims.provider, "credentials");
  assert.equal(claims.mediaServer, "jellyfin");
  assert.equal(claims.sessionId, user._sessionId);
  assert.equal(claims.uaFingerprint, "chrome:windows:desktop");
  assert.equal(claims.deviceLabel, "Chrome on Windows");
  assert.equal(claims.isMobile, false);
  // No X-Summonarr-Client (no request scope at all here) ⇒ a browser session,
  // bound to the cookie transport, and the result says so (guardrail 6h).
  assert.equal(claims.transport, "cookie");
  assert.equal(result.transport, "cookie");

  // The backing AuthSession row carries the device metadata.
  const sessionRow = authSessions.get(result.sessionId);
  assert.ok(sessionRow, "the mint must upsert the AuthSession row");
  assert.equal(sessionRow.userId, "u-mint");
  assert.equal(sessionRow.deviceType, "desktop");
  assert.equal(sessionRow.deviceLabel, "Chrome on Windows");
  assert.equal(sessionRow.ipAddress, untrustedBucketFor(ua));

  // Audit: AUTH_LOGIN with a hash, never the raw email.
  await flushAsync();
  const audit = lastAudit();
  assert.equal(audit.action, "AUTH_LOGIN");
  assert.equal(audit.userId, "u-mint");
  assert.equal(audit.provider, "credentials");
  assert.equal(auditDetails(audit).emailHash, hashAuditEmail("mint@example.com"));
  assert.ok(!JSON.stringify(audit).includes("mint@example.com"), "the raw email must never land in the audit row");

  // Provider-pinned mediaServer: a plex mint for the SAME user reports "plex"
  // even though the DB column says "jellyfin".
  const plexResult = await signInAndMintSession({ user: mintableUser("u-mint"), providerId: "plex" });
  assert.equal(plexResult.user.mediaServer, "plex");
  const plexClaims = await verifySessionJwt(plexResult.token);
  assert.equal(plexClaims?.mediaServer, "plex");
});

test("mint (oidc): the UA fingerprint comes from the caller's buildDeviceMeta — there is no headers() fallback to reach for", async () => {
  // Both OIDC routes spread buildDeviceMeta(req.headers) into the user before
  // minting, and serializeFingerprint is never empty (an unknown UA still yields
  // "unknown:unknown:desktop"), so the former `!token.uaFingerprint && provider
  // === "oidc"` headers() branch was unreachable and was removed. Pin the sole
  // source: the claim is exactly the DeviceMeta value, for a known AND an
  // unknown UA. (No request scope exists here — a live headers() read would throw.)
  seedUser({ id: "u-oidc-fp", email: "oidc-fp@example.com", role: "USER" });
  const known = await signInAndMintSession({ user: mintableUser("u-oidc-fp", { ua: chromeUa("oidc-fp") }), providerId: "oidc" });
  assert.equal((await verifySessionJwt(known.token))?.uaFingerprint, "chrome:windows:desktop");
  const unknown = await signInAndMintSession({ user: mintableUser("u-oidc-fp", { ua: "" }), providerId: "oidc" });
  assert.equal((await verifySessionJwt(unknown.token))?.uaFingerprint, "unknown:unknown:desktop");
});

test("mint REFUSES a disabled account — no JWT, no AuthSession row, no AUTH_LOGIN audit", async () => {
  // Account removal disables rather than scrubs (src/lib/account-lifecycle.ts),
  // so the row keeps its email, provider-subject keys and OAuth rows and every
  // provider's lookup still MATCHES it. signInAndMintSession is the single
  // chokepoint that turns it away — and it must do so BEFORE minting, or a
  // removed user walks away with a token and a live session row that only dies
  // on their next request.
  seedUser({
    id: "u-off",
    email: "off@example.com",
    role: "USER",
    deactivatedAt: new Date("2026-07-20T09:00:00.000Z"),
  });
  const user = mintableUser("u-off");
  const sessionsBefore = authSessions.size;
  const auditsBefore = auditRows.length;

  await assert.rejects(
    () => signInAndMintSession({ user, providerId: "credentials" }),
    (err: unknown) => err instanceof AccountDeactivatedError && err instanceof Error,
  );

  assert.equal(authSessions.size, sessionsBefore, "no AuthSession row may be written for a disabled account");
  await flushAsync();
  assert.equal(auditRows.length, auditsBefore, "a refused sign-in must not log AUTH_LOGIN");

  // Re-enabling the account (an admin clearing deactivatedAt) lets it mint again.
  users.find((u) => u.id === "u-off")!.deactivatedAt = null;
  const ok = await signInAndMintSession({ user: mintableUser("u-off"), providerId: "credentials" });
  assert.equal(ok.user.id, "u-off");
});

test("mint TTL table: desktop/mobile/rememberMe pick their configured windows; a native sign-in never expires, on the X-Summonarr-Client header alone", async () => {
  seedUser({ id: "u-ttl", email: "ttl@example.com", name: "T" });

  // Outside any request scope headers() throws inside the native check and the
  // catch treats the caller as non-native — the safe default.
  const desktop = await signInAndMintSession({
    user: mintableUser("u-ttl", { ua: chromeUa("ttl-a") }),
    providerId: "credentials",
  });
  assertApprox(desktop.expiresInSeconds, 3600, "desktop, no rememberMe");

  const mobile = await signInAndMintSession({
    user: mintableUser("u-ttl", { ua: iphoneUa("ttl-b") }),
    providerId: "credentials",
  });
  assertApprox(mobile.expiresInSeconds, 604_800, "mobile, no rememberMe");

  const remembered = await signInAndMintSession({
    user: mintableUser("u-ttl", { ua: chromeUa("ttl-c"), rememberMe: "true" }),
    providerId: "credentials",
  });
  assertApprox(remembered.expiresInSeconds, 2_592_000, "web rememberMe → maxDuration");

  // Native app: the X-Summonarr-Client header — a custom header a cross-origin
  // page cannot attach (guardrail 6b) — mints the never-expiring sentinel
  // deadline (guardrail 6c). The JWT exp, the claim and the AuthSession row all
  // carry it, so nothing time-based can end the session; only revocation can.
  const native = await withRequestContext(
    { headers: { "x-summonarr-client": "ios; build=42", "user-agent": iphoneUa("ttl-d") } },
    () =>
      signInAndMintSession({
        user: mintableUser("u-ttl", { ua: iphoneUa("ttl-d"), rememberMe: "true" }),
        providerId: "credentials",
      }),
  );
  const nowSec = Math.floor(Date.now() / 1000);
  assertApprox(native.expiresInSeconds, NEVER_EXPIRES_AT_SEC - nowSec, "native client → never expires");
  const nativeClaims = await verifySessionJwt(native.token);
  assert.equal(nativeClaims?.expiresAt, NEVER_EXPIRES_AT_SEC, "the deadline claim is the sentinel itself");
  assert.equal(nativeClaims?.exp, NEVER_EXPIRES_AT_SEC, "the JWT exp sits AT the sentinel, not a year out");
  const nativeRow = authSessions.get(native.sessionId);
  assert.ok(nativeRow && isIndefiniteDeadline(nativeRow.expiresAt), "the AuthSession row mirrors the sentinel (the purge cron's `< now` never matches it)");

  // "All iOS logons": the header ALONE decides. No rememberMe and a desktop UA
  // (an iPad in desktop-class mode, a Mac Catalyst build) still never expire —
  // the UA only feeds the device label.
  const nativeBare = await withRequestContext(
    { headers: { "x-summonarr-client": "ios; build=42", "user-agent": chromeUa("ttl-d2") } },
    () =>
      signInAndMintSession({
        user: mintableUser("u-ttl", { ua: chromeUa("ttl-d2") }),
        providerId: "credentials",
      }),
  );
  assertApprox(nativeBare.expiresInSeconds, NEVER_EXPIRES_AT_SEC - nowSec, "native client without rememberMe/mobile UA → still never expires");

  // The spoof pin: a mobile UA + rememberMe WITHOUT the native header must NOT
  // mint a never-expiring session — any browser can lie about its UA.
  const spoofed = await withRequestContext(
    { headers: { "user-agent": iphoneUa("ttl-e") } },
    () =>
      signInAndMintSession({
        user: mintableUser("u-ttl", { ua: iphoneUa("ttl-e"), rememberMe: "true" }),
        providerId: "credentials",
      }),
  );
  assertApprox(spoofed.expiresInSeconds, 2_592_000, "spoofed mobile UA stays at maxDuration");
});

// Every NATIVE sign-in emails the owner (account-security-notify.ts "app-signed-in").
// A native session never expires (guardrail 6c), so a stolen credential used
// from a native client would otherwise hold the account unnoticed. A browser
// sign-in — even a spoofed mobile UA — sends nothing.
test("mint: a NATIVE sign-in emails the owner 'app signed in' with the device label; a browser sign-in sends nothing", async () => {
  invalidateFeatureFlagCache(); // feature.integration.email defaults on
  settings.set("enableUserEmails", "true");
  settings.set("emailBackend", "resend");
  settings.set("resendApiKey", "re_test_key");
  settings.set("siteUrl", "https://requests.example.com");
  seedUser({ id: "u-app", email: "app@example.com", name: "App" });
  const sent: Array<{ to: unknown; subject: string; html: string }> = [];
  respond = (url, init) => {
    if (url.hostname === "api.resend.com") {
      sent.push(JSON.parse(String(init?.body)));
      return jsonResponse({ id: "email_1" });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const settle = async () => {
    // The send is fire-and-forget; give it a bounded number of turns.
    for (let i = 0; i < 50; i++) await flushAsync();
  };

  await withRequestContext({ headers: { "user-agent": iphoneUa("app-web") } }, () =>
    signInAndMintSession({ user: mintableUser("u-app", { ua: iphoneUa("app-web"), rememberMe: "true" }), providerId: "credentials" }),
  );
  await settle();
  assert.equal(sent.length, 0, "a browser sign-in is not an app sign-in, whatever its UA");

  const native = await withRequestContext(
    { headers: { "x-summonarr-client": "ios; build=42", "user-agent": iphoneUa("app-ios") } },
    () => signInAndMintSession({ user: mintableUser("u-app", { ua: iphoneUa("app-ios") }), providerId: "jellyfin" }),
  );
  await settle();
  assert.equal(sent.length, 1, "exactly one email per native sign-in");
  assert.ok(authSessions.has(native.sessionId), "the session the email reports exists");
  assert.equal(sent[0].to, "app@example.com");
  assert.match(sent[0].subject, /new app sign-in/);
  assert.match(sent[0].html, /A Summonarr app signed in to your account\. Device: Safari on iPhone\./);
  assert.match(sent[0].html, /sign that device out under Active Sessions/);
  assert.match(sent[0].html, /href="https:\/\/requests\.example\.com\/profile#sessions"/, "the button opens the Sessions list");
});

test("first-admin promotion: fires for credentials pre-setup, is refused for OIDC, and the env flag opts OAuth in", async () => {
  // (a) Credentials sign-in before setup, no admin: promote + close setup.
  settings.delete("setup_completed_at");
  seedUser({ id: "boot-1", email: "boot1@example.com", role: "USER", permissions: PRESETS.USER });
  const promoted = await signInAndMintSession({ user: mintableUser("boot-1"), providerId: "credentials" });
  assert.equal(promoted.user.role, "ADMIN");
  assert.equal(userById("boot-1").role, "ADMIN");
  assert.equal(userById("boot-1").permissions, Permission.ADMIN, "promotion re-seeds the ADMIN preset");
  assert.ok(settings.has("setup_completed_at"), "promotion must close setup");
  const promotedClaims = await verifySessionJwt(promoted.token);
  assert.equal(promotedClaims?.role, "ADMIN", "the minted JWT must already carry the promoted role");
  assert.equal(promotedClaims?.permissions, Permission.ADMIN.toString());

  // (b) OIDC first sign-in pre-setup must NOT self-promote (an attacker
  // completing an IdP flow before the operator runs setup would inherit ADMIN).
  users.length = 0;
  settings.delete("setup_completed_at");
  seedUser({ id: "boot-2", email: "boot2@example.com", role: "USER" });
  const oidcMint = await signInAndMintSession({ user: mintableUser("boot-2"), providerId: "oidc" });
  assert.equal(oidcMint.user.role, "USER");
  assert.equal(userById("boot-2").role, "USER");
  assert.ok(!settings.has("setup_completed_at"), "a refused promotion must not close setup");

  // (c) The documented escape hatch for OAuth-only deployments.
  process.env.SUMMONARR_ALLOW_OAUTH_FIRST_ADMIN = "true";
  users.length = 0;
  seedUser({ id: "boot-3", email: "boot3@example.com", role: "USER" });
  const optedIn = await signInAndMintSession({ user: mintableUser("boot-3"), providerId: "oidc" });
  assert.equal(optedIn.user.role, "ADMIN");
  assert.ok(settings.has("setup_completed_at"));
});

// ── revocation orchestration ────────────────────────────────────────────────

test("revokeSessionById: deletes the row and marks in-memory only AFTER the commit — WITHOUT touching the per-user cutoff", async () => {
  const T1 = new Date("2026-07-01T00:00:00.000Z");
  const T2 = new Date("2026-07-02T00:00:00.000Z");

  // (a) Normal revoke: the row is deleted and the ledger mark follows. The
  // per-user cutoff is deliberately NOT stamped — see (b).
  seedUser({ id: "u-r1", email: "r1@example.com" });
  authSessions.set("sess-r1", {
    sessionId: "sess-r1", userId: "u-r1", deviceType: "desktop", deviceLabel: null,
    ipAddress: null, expiresAt: new Date(Date.now() + 3_600_000), createdAt: T1, lastSeenAt: T1,
  });
  await revokeSessionById("sess-r1");
  assert.equal(authSessions.has("sess-r1"), false);
  assert.equal(userById("u-r1").sessionsRevokedAt, null, "revoking ONE device must not stamp a per-user cutoff");
  assert.equal(shouldForceDbCheck("anyone", "sess-r1"), true, "the revoked session must be ledger-marked");

  // (b) PIN: an existing cutoff is left exactly as it was.
  //
  // The cutoff is `iat <= sessionsRevokedAt` and it is per-USER, so anchoring it
  // to one session's createdAt also killed every session minted earlier. Cookie
  // sessions hid that — they are re-signed constantly so their iat is always
  // newer — but a bearer/native token keeps its sign-in iat for its whole (now
  // indefinite, guardrail 6c) life, so revoking a laptop signed out every iOS
  // device signed in before it.
  // The bump bought nothing either: the cutoff is only read on the SLOW path,
  // where the AuthSession row-presence check has already rejected the deleted
  // session, and on the FAST path it is never reached at all.
  seedUser({ id: "u-r2", email: "r2@example.com", sessionsRevokedAt: T2 });
  authSessions.set("sess-r2", {
    sessionId: "sess-r2", userId: "u-r2", deviceType: "desktop", deviceLabel: null,
    ipAddress: null, expiresAt: new Date(Date.now() + 3_600_000), createdAt: T1, lastSeenAt: T1,
  });
  await revokeSessionById("sess-r2");
  assert.equal(userById("u-r2").sessionsRevokedAt?.getTime(), T2.getTime(), "a prior revoke-all cutoff is untouched");

  // (c) Guardrail 27: a failed transaction PROPAGATES and leaves NO in-memory
  // mark — a phantom mark on a still-live row would lie until restart.
  seedUser({ id: "u-r3", email: "r3@example.com" });
  authSessions.set("sess-r3", {
    sessionId: "sess-r3", userId: "u-r3", deviceType: "desktop", deviceLabel: null,
    ipAddress: null, expiresAt: new Date(Date.now() + 3_600_000), createdAt: T1, lastSeenAt: T1,
  });
  failTransactions = true;
  await assert.rejects(() => revokeSessionById("sess-r3"), /transaction failure/);
  failTransactions = false;
  assert.equal(authSessions.has("sess-r3"), true, "the row must survive the failed revoke");
  assert.equal(shouldForceDbCheck("anyone", "sess-r3"), false, "no mark may precede a successful commit");

  // (d) Idempotent under a race: two concurrent revokes of ONE session (a
  // retried native sign-out, or admin revoke racing the user's own DELETE
  // /api/sessions) both resolve. The loser's DELETE finds no row (P2025) — the
  // revocation it asked for is a fact, not a 500 that skips the audit. Any
  // OTHER failure still propagates (see (c)).
  seedUser({ id: "u-r4", email: "r4@example.com" });
  authSessions.set("sess-r4", {
    sessionId: "sess-r4", userId: "u-r4", deviceType: "desktop", deviceLabel: null,
    ipAddress: null, expiresAt: new Date(Date.now() + 3_600_000), createdAt: T1, lastSeenAt: T1,
  });
  await Promise.all([revokeSessionById("sess-r4"), revokeSessionById("sess-r4")]);
  assert.equal(authSessions.has("sess-r4"), false);
  assert.equal(shouldForceDbCheck("anyone", "sess-r4"), true, "both racers leave the session ledger-marked");
  await revokeSessionById("sess-never-existed");
  assert.equal(shouldForceDbCheck("anyone", "sess-never-existed"), true, "an already-gone session is still marked — the row is gone either way");
});

test("revokeAllUserSessions: deletes every row of the user, stamps a fresh cutoff, and marks each session plus the user", async () => {
  const past = new Date(Date.now() - 60_000);
  seedUser({ id: "u-all", email: "all@example.com" });
  seedUser({ id: "u-other", email: "other@example.com" });
  for (const [sid, uid] of [["sess-a1", "u-all"], ["sess-a2", "u-all"], ["sess-b1", "u-other"]] as const) {
    authSessions.set(sid, {
      sessionId: sid, userId: uid, deviceType: "desktop", deviceLabel: null,
      ipAddress: null, expiresAt: new Date(Date.now() + 3_600_000), createdAt: past, lastSeenAt: past,
    });
  }

  const before = Date.now();
  await revokeAllUserSessions("u-all");

  assert.equal(authSessions.has("sess-a1"), false);
  assert.equal(authSessions.has("sess-a2"), false);
  assert.equal(authSessions.has("sess-b1"), true, "other users' sessions must be untouched");
  const cutoff = userById("u-all").sessionsRevokedAt;
  assert.ok(cutoff && cutoff.getTime() >= before && cutoff.getTime() <= Date.now() + 1, "revoke-all stamps a fresh cutoff");
  assert.equal(userById("u-other").sessionsRevokedAt, null);
  assert.equal(dbCalls.filter((c) => c === "pushSubscription.deleteMany").length, 1, "the devices those sessions registered go too");

  // Ledger: both revoked sessions AND the user are marked; the bystander is not.
  assert.equal(shouldForceDbCheck("x", "sess-a1"), true);
  assert.equal(shouldForceDbCheck("x", "sess-a2"), true);
  assert.equal(shouldForceDbCheck("u-all", "sess-fresh"), true, "the user-level mark covers future replays");
  assert.equal(shouldForceDbCheck("u-other", "sess-b1"), false);
});

// auth.ts re-exports normalizeEmail for older importers; pin that the
// re-export still points at the real implementation.
test("normalizeEmail re-export stays wired to the NFKC/lowercase/trim canonicalizer", () => {
  assert.equal(normalizeEmail("  Ｕser@Example.COM "), "user@example.com"); // fullwidth U folds via NFKC
});

test("plex sign-in wiring: a token-cache hit never rewrites notificationEmail; a live plex.tv answer does", async () => {
  const ua = chromeUa("plex-fresh");
  settings.set("plexAdminToken", "admin-plex-token");
  settings.set("plexServerUrl", "http://203.0.113.10:32400");
  const FRIENDS_XML =
    '<?xml version="1.0"?><MediaContainer size="1">' +
    '<User id="1" email="fresh@example.com"><Server id="1" machineIdentifier="machine-1"/></User>' +
    "</MediaContainer>";
  respond = (url) => {
    if (url.hostname === "plex.tv" && url.pathname === "/api/v2/user") return jsonResponse({ id: 4242, email: "fresh@example.com", username: "Fresh", thumb: "" });
    if (url.hostname === "plex.tv" && url.pathname === "/api/v2/ping") return jsonResponse({});
    if (url.hostname === "203.0.113.10" && url.pathname === "/identity") return jsonResponse({ MediaContainer: { machineIdentifier: "machine-1" } });
    if (url.hostname === "plex.tv" && url.pathname === "/api/users") return new Response(FRIENDS_XML, { status: 200, headers: { "content-type": "application/xml" } });
    throw new Error(`unexpected fetch to ${url}`);
  };
  const first = await authorizeWithPlex({ plexToken: "plex-tok-fresh" }, makeReq(ua));
  assert.ok(first, "live sign-in admits the member");
  assert.equal(userById(first.id as string).notificationEmail, "fresh@example.com");

  // The user later sets a different notification address (profile).
  userById(first.id as string).notificationEmail = "custom@example.com";
  const cached = await authorizeWithPlex({ plexToken: "plex-tok-fresh" }, makeReq(ua));
  assert.ok(cached, "the cached path still admits");
  assert.ok(fetchCalls.some((c) => c.url.pathname === "/api/v2/ping"), "this sign-in really took the token-cache path");
  assert.equal(userById(first.id as string).notificationEmail, "custom@example.com", "a cached (up to 30 days old) email must not overwrite it");

  // Drop the cache: the next sign-in is answered live by plex.tv, which may refresh it.
  plexCacheRows.clear();
  assert.ok(await authorizeWithPlex({ plexToken: "plex-tok-fresh" }, makeReq(ua)));
  assert.equal(userById(first.id as string).notificationEmail, "fresh@example.com", "a live answer still refreshes it");
});

test("credentials: a successful sign-in refunds ITS OWN reserved hit, not a concurrent attacker's newer failure", async () => {
  const email = "refund-own@example.com";
  seedUser({ id: "u-ro", email, passwordHash: PASSWORD_HASH });
  const key = `login-email:${hashAuditEmail(email)}`;
  const realNow = Date.now;
  const T = realNow.call(Date);
  let clock = T;
  Date.now = () => clock;
  try {
    // A (correct password) reserves at T and parks inside the password hash; B (wrong password,
    // same account) reserves later, while A is still verifying.
    const a = authorizeWithCredentials({ email, password: PASSWORD }, makeReq(chromeUa("ro-a")));
    // Let A get as far as its reservation before the clock moves.
    while (peekRateLimit(key, 1, ACCOUNT_WINDOW_MS)) await new Promise((r) => setImmediate(r));
    clock = T + 10_000;
    const b = authorizeWithCredentials({ email, password: "wrong password" }, makeReq(chromeUa("ro-b")));
    const [ra, rb] = await Promise.all([a, b]);
    assert.ok(ra, "the correct password authorizes");
    assert.equal(rb, null);
    // Exactly B's (newer) hit must remain. Popping the newest instead leaves A's T-stamped hit,
    // which has aged out of a 5 s window: the attacker's failed guess would be forgiven early.
    assert.equal(peekRateLimit(key, 1, 5_000), false, "the attacker's failed attempt is still counted");
  } finally {
    Date.now = realNow;
  }
});

// ── provisioning races, name hygiene, log hygiene, the mint's row ordering ──

const P2002 = () => Object.assign(new Error("Unique constraint failed"), { name: "PrismaClientKnownRequestError", code: "P2002" });

// The first user.create throws P2002 after `winner` lands the racing request's
// row — two first sign-ins of one identity, this one losing.
async function withCreateRace<T>(winner: (data: Record<string, unknown>) => void, fn: () => Promise<T>): Promise<T> {
  const realCreate = models.user.create;
  let raced = false;
  models.user.create = async (args) => {
    if (!raced) {
      raced = true;
      winner(args.data);
      throw P2002();
    }
    return realCreate(args);
  };
  try {
    return await fn();
  } finally {
    models.user.create = realCreate;
  }
}

test("a concurrent FIRST sign-in that loses the create race (P2002) resolves to the winner's account — and the 34e binding is still checked", async () => {
  // Jellyfin, same server: the winner's identity comes back, no second row.
  const jf = asUser(await withCreateRace(
    (d) => { seedUser({ id: "u-jf-winner", email: d.email as string, jellyfinUserId: d.jellyfinUserId as string, jellyfinInstance: d.jellyfinInstance as string }); },
    () => findOrCreateJellyfinUser("jf-race", "Racer"),
  ));
  assert.equal(jf.id, "u-jf-winner");

  // Jellyfin, the winner signed in through ANOTHER server first: refused, never adopted.
  const mismatch = await withCreateRace(
    (d) => { seedUser({ id: "u-jf-other", email: d.email as string, jellyfinUserId: d.jellyfinUserId as string, jellyfinInstance: "remote" }); },
    () => findOrCreateJellyfinUser("jf-race-2", "Racer"),
  );
  assert.equal(refusalReason(mismatch), "instance_mismatch");

  // Plex: the winner's identity.
  const px = asUser(await withCreateRace(
    (d) => { seedUser({ id: "u-px-winner", email: d.email as string, plexUserId: d.plexUserId as string }); },
    () => findOrCreatePlexUser({ plexUserId: "px-race", email: "race@example.com" }),
  ));
  assert.equal(px.id, "u-px-winner");

  // Plex, the collision was on the EMAIL (another account took it meanwhile): the rebind refusal.
  const collided = await withCreateRace(
    (d) => { seedUser({ id: "u-px-email", email: d.email as string }); },
    () => findOrCreatePlexUser({ plexUserId: "px-race-2", email: "taken@example.com" }),
  );
  assert.equal(collided, PROVIDER_REBIND_REQUIRED);

  // OIDC: the P2002 surfaces from the create $transaction and is answered outside it.
  const oidc = asUser(await withCreateRace(
    (d) => {
      seedUser({ id: "u-oidc-winner", email: d.email as string });
      seedOidcAccount({ userId: "u-oidc-winner", providerAccountId: "sub-race" });
    },
    () => findOrCreateOidcUser(oidcClaims({ sub: "sub-race", email: "oidc-race@example.com" })),
  ));
  assert.equal(oidc.id, "u-oidc-winner");

  // Anything other than a unique violation still propagates.
  const realCreate = models.user.create;
  models.user.create = async () => { throw new Error("connection reset"); };
  try {
    await assert.rejects(() => findOrCreatePlexUser({ plexUserId: "px-boom", email: "boom@example.com" }), /connection reset/);
  } finally {
    models.user.create = realCreate;
  }
});

test("jellyfin: a display name made only of stripped characters is NO name — a returning user keeps theirs, a new one is created with null", async () => {
  seedUser({ id: "u-jf-named", email: "jellyfin-jf-named@jellyfin.local", name: "Stored Name", jellyfinUserId: "jf-named", jellyfinInstance: "" });
  const back = asUser(await findOrCreateJellyfinUser("jf-named", "<>"));
  assert.equal(back.name, "Stored Name", "an empty sanitized name must not replace the stored one in the session");
  assert.equal(userById("u-jf-named").name, "Stored Name");

  const fresh = asUser(await findOrCreateJellyfinUser("jf-blank", "   "));
  assert.equal(fresh.name, null);
  assert.equal(userById(fresh.id).name, null, "stored as null, like the Plex and OIDC paths — never \"\"");
});

test("provider refusals never write the raw email to the log: rebind warns name the colliding user's id and the email hash; pre-setup warns name no address", async () => {
  seedUser({ id: "u-holds-email", email: "victim@example.com", role: "ADMIN" });
  warns.length = 0;
  assert.equal(await findOrCreatePlexUser({ plexUserId: "px-log", email: "Victim@Example.com" }), PROVIDER_REBIND_REQUIRED);
  assert.equal(await findOrCreateOidcUser(oidcClaims({ sub: "sub-log", email: "victim@example.com" })), PROVIDER_REBIND_REQUIRED);
  const rebind = warns.filter((w) => w.includes("Manual rebind required"));
  assert.equal(rebind.length, 2);
  for (const w of rebind) {
    assert.ok(w.includes("u-holds-email"), "the admin needs the colliding row's id to rebind");
    assert.ok(w.includes(hashAuditEmail("victim@example.com")), "the keyed hash correlates with the audit row");
  }

  settings.delete("setup_completed_at");
  users.length = 0;
  await findOrCreatePlexUser({ plexUserId: "px-pre", email: "pre@example.com" });
  await findOrCreateOidcUser(oidcClaims({ sub: "sub-pre", email: "pre-oidc@example.com" }));
  assert.ok(warns.some((w) => w.includes("pre-setup")), "precondition: the pre-setup refusals logged");
  for (const addr of ["victim@example.com", "pre@example.com", "pre-oidc@example.com"]) {
    assert.ok(!warns.some((w) => w.toLowerCase().includes(addr)), `${addr} must not be in the log`);
  }
});

test("mint: a sign-in step that fails leaves NO AuthSession row — promotion and the permissions read run first, and a failed JWT sign removes the row it wrote", async () => {
  // (a) The first-admin promotion throws (pre-setup credentials sign-in, DB down).
  settings.delete("setup_completed_at");
  seedUser({ id: "u-first", email: "first@example.com" });
  failTransactions = true;
  await assert.rejects(() => signInAndMintSession({ user: mintableUser("u-first"), providerId: "credentials" }), /transaction failure/);
  failTransactions = false;
  assert.equal([...authSessions.values()].filter((r) => r.userId === "u-first").length, 0, "no orphan row from a failed promotion");

  // (b) The JWT can't be signed: the row written for it is removed again.
  settings.set("setup_completed_at", "2026-01-01T00:00:00.000Z");
  seedUser({ id: "u-nosign", email: "nosign@example.com" });
  const secret = process.env.NEXTAUTH_SECRET;
  delete process.env.NEXTAUTH_SECRET;
  try {
    await assert.rejects(() => signInAndMintSession({ user: mintableUser("u-nosign"), providerId: "credentials" }), /NEXTAUTH_SECRET/);
  } finally {
    process.env.NEXTAUTH_SECRET = secret;
  }
  assert.equal([...authSessions.values()].filter((r) => r.userId === "u-nosign").length, 0, "no device row without a token");
  await flushAsync();
  assert.ok(!auditRows.some((a) => a.action === "AUTH_LOGIN" && a.userId === "u-nosign"), "no AUTH_LOGIN for a session that never existed");
});

test("plex: the per-token bucket is keyed on a HASH of the token, and a tripped bucket refuses before any plex.tv call", async () => {
  const plexToken = "plex-token-bucket-0123456789";
  const key = `plex:${createHash("sha256").update(plexToken).digest("hex").slice(0, 16)}`;
  for (let i = 0; i < 10; i++) checkRateLimit(key, 10, 5 * 60 * 1000);
  assert.equal(await authorizeWithPlex({ plexToken }, makeReq(chromeUa("plex-bucket"))), null);
  assert.equal(fetchCalls.length, 0, "a rate-limited token never reaches plex.tv");
  await flushAsync();
  assert.equal(lastAudit().provider, "plex");
  assert.equal(auditDetails().reason, "rate_limited");
});

test("plex: a token-cache hit whose cache-row refresh fails (purged concurrently, P2025) still signs the member in", async () => {
  const ua = chromeUa("plex-cache-race");
  settings.set("plexAdminToken", "admin-plex-token");
  settings.set("plexServerUrl", "http://203.0.113.10:32400");
  const FRIENDS_XML =
    '<?xml version="1.0"?><MediaContainer size="1">' +
    '<User id="1" email="cache@example.com"><Server id="1" machineIdentifier="machine-1"/></User>' +
    "</MediaContainer>";
  respond = (url) => {
    if (url.hostname === "plex.tv" && url.pathname === "/api/v2/user") return jsonResponse({ id: 5151, email: "cache@example.com", username: "Cache", thumb: "" });
    if (url.hostname === "plex.tv" && url.pathname === "/api/v2/ping") return jsonResponse({});
    if (url.hostname === "203.0.113.10" && url.pathname === "/identity") return jsonResponse({ MediaContainer: { machineIdentifier: "machine-1" } });
    if (url.hostname === "plex.tv" && url.pathname === "/api/users") return new Response(FRIENDS_XML, { status: 200, headers: { "content-type": "application/xml" } });
    throw new Error(`unexpected fetch to ${url}`);
  };
  assert.ok(await authorizeWithPlex({ plexToken: "plex-tok-cache-race" }, makeReq(ua)), "the live sign-in writes the cache row");
  const realUpdate = models.plexTokenCache.update;
  models.plexTokenCache.update = async () => {
    throw Object.assign(new Error("record not found"), { name: "PrismaClientKnownRequestError", code: "P2025" });
  };
  try {
    fetchCalls.length = 0;
    const cached = await authorizeWithPlex({ plexToken: "plex-tok-cache-race" }, makeReq(ua));
    assert.ok(fetchCalls.some((c) => c.url.pathname === "/api/v2/ping"), "precondition: this sign-in took the token-cache path");
    assert.ok(cached, "a failed cache-lifetime bump must not fail a verified sign-in");
  } finally {
    models.plexTokenCache.update = realUpdate;
  }
});

test("plex: a plex.tv outage on the token-cache ping keeps the cache row and verifies live; only a 401 purges it", async () => {
  const ua = chromeUa("plex-ping-outage");
  settings.set("plexAdminToken", "admin-plex-token");
  settings.set("plexServerUrl", "http://203.0.113.10:32400");
  const FRIENDS_XML =
    '<?xml version="1.0"?><MediaContainer size="1">' +
    '<User id="1" email="outage@example.com"><Server id="1" machineIdentifier="machine-1"/></User>' +
    "</MediaContainer>";
  let pingStatus = 200;
  respond = (url) => {
    if (url.hostname === "plex.tv" && url.pathname === "/api/v2/user") return jsonResponse({ id: 6161, email: "outage@example.com", username: "Outage", thumb: "" });
    if (url.hostname === "plex.tv" && url.pathname === "/api/v2/ping") return jsonResponse({}, pingStatus);
    if (url.hostname === "203.0.113.10" && url.pathname === "/identity") return jsonResponse({ MediaContainer: { machineIdentifier: "machine-1" } });
    if (url.hostname === "plex.tv" && url.pathname === "/api/users") return new Response(FRIENDS_XML, { status: 200, headers: { "content-type": "application/xml" } });
    throw new Error(`unexpected fetch to ${url}`);
  };
  const token = "plex-tok-ping-outage";
  assert.ok(await authorizeWithPlex({ plexToken: token }, makeReq(ua)), "the live sign-in writes the cache row");
  assert.equal(plexCacheRows.size, 1, "fixture sanity: one cache row");
  const [tokenHash] = [...plexCacheRows.keys()];

  // plex.tv answers the ping with a 503: no answer about the token.
  pingStatus = 503;
  fetchCalls.length = 0;
  dbCalls.length = 0;
  assert.ok(await authorizeWithPlex({ plexToken: token }, makeReq(ua)), "the full lookup still signs the member in");
  assert.ok(fetchCalls.some((c) => c.url.pathname === "/api/v2/ping"), "precondition: this sign-in took the token-cache path");
  assert.ok(fetchCalls.some((c) => c.url.pathname === "/api/v2/user"), "an unanswered ping is never honored: plex.tv verifies the token live");
  assert.equal(dbCalls.includes("plexTokenCache.delete"), false, "an outage must not purge the row");
  assert.ok(plexCacheRows.has(tokenHash));

  // plex.tv refuses the token: the row goes.
  pingStatus = 401;
  dbCalls.length = 0;
  await authorizeWithPlex({ plexToken: token }, makeReq(ua)).catch(() => null);
  assert.ok(dbCalls.includes("plexTokenCache.delete"), "a 401 purges the row");
});

// ── one audit row per refusal, the token cache's scope, the username bucket,
//    the mint's single read, logged best-effort writes, typed inputs ─────────

function respondOnePlexServer(account: () => Record<string, unknown>, friends: () => string[]): void {
  respond = (url) => {
    if (url.hostname === "plex.tv" && url.pathname === "/api/v2/user") return jsonResponse(account());
    if (url.hostname === "plex.tv" && url.pathname === "/api/v2/ping") return jsonResponse({});
    if (url.hostname === "203.0.113.10" && url.pathname === "/identity") return jsonResponse({ MediaContainer: { machineIdentifier: "machine-1" } });
    if (url.hostname === "plex.tv" && url.pathname === "/api/users") {
      return xmlResponse(friendsXml(friends().map((email) => ({ email, machineId: "machine-1" }))));
    }
    throw new Error(`unexpected fetch to ${url}`);
  };
}

test("plex: a member whose provisioning is refused is audited ONCE, under that reason — no trailing invalid_credentials row — and the refusal is padded", async () => {
  settings.set("plexAdminToken", "admin-plex-token");
  settings.set("plexServerUrl", "http://203.0.113.10:32400");
  // A local account already holds the address the member's plex.tv account reports.
  seedUser({ id: "u-local-collide", email: "collide@example.com" });
  respondOnePlexServer(() => ({ id: 9191, email: "collide@example.com", username: "Collide", thumb: "" }), () => ["collide@example.com"]);

  const workBefore = scryptWorkDone();
  assert.equal(await authorizeWithPlex({ plexToken: "plex-tok-collide" }, makeReq(chromeUa("plex-refusal-once"))), null);
  await flushAsync();
  assert.ok(scryptWorkDone() > workBefore, "the refusal is padded with a dummy password check");
  const failures = auditRows.filter((r) => r.action === "AUTH_LOGIN_FAILED");
  assert.equal(failures.length, 1, "one refused sign-in, one AUTH_LOGIN_FAILED row");
  assert.equal(auditDetails(failures[0]).reason, "email_collision_needs_rebind");
  assert.equal(auditDetails(failures[0]).emailHash, hashAuditEmail("collide@example.com"));
});

test("plex: only a MEMBER's token answer is cached — a stranger leaves no row, and a row is not kept alive for someone no longer shared", async () => {
  settings.set("plexAdminToken", "admin-plex-token");
  settings.set("plexServerUrl", "http://203.0.113.10:32400");
  let account: Record<string, unknown> = { id: 7001, email: "outsider@example.com", username: "Outsider", thumb: "" };
  let friends = ["member@example.com"];
  respondOnePlexServer(() => account, () => friends);

  assert.equal(await authorizeWithPlex({ plexToken: "plex-tok-outsider-7001" }, makeReq(chromeUa("plex-cache-scope"))), null);
  assert.equal(plexCacheRows.size, 0, "a stranger's email has no business in the token cache");

  account = { id: 7002, email: "member@example.com", username: "Member", thumb: "" };
  assert.ok(await authorizeWithPlex({ plexToken: "plex-tok-member-7002" }, makeReq(chromeUa("plex-cache-scope"))));
  assert.equal(plexCacheRows.size, 1, "a member's answer is cached");
  const row = [...plexCacheRows.values()][0];
  assert.equal(row.email, "member@example.com");

  // Un-shared since: the next sign-in is answered from the cache and refused —
  // and leaves the row's lifetime exactly where it was.
  row.expiresAt = new Date(0);
  row.lastUsedAt = new Date(0);
  friends = [];
  fetchCalls.length = 0;
  assert.equal(await authorizeWithPlex({ plexToken: "plex-tok-member-7002" }, makeReq(chromeUa("plex-cache-scope"))), null);
  assert.ok(fetchCalls.some((c) => c.url.pathname === "/api/v2/ping"), "precondition: this sign-in took the token-cache path");
  assert.equal(row.expiresAt.getTime(), 0, "a refused sign-in never extends the cache row");
  assert.equal(row.lastUsedAt.getTime(), 0);
});

test("jellyfin: the per-username bucket keeps only WRONG passwords — a sign-in the server accepts, or one no server was asked about, gives its hit back", async () => {
  const key = "jellyfin-user:bucket-owner";
  const WINDOW_MS = 5 * 60 * 1000;

  // No server configured: nothing was guessed.
  assert.equal(await authorizeWithJellyfin({ username: "Bucket-Owner", password: "pw" }, makeReq(chromeUa("jf-bucket-nourl"))), null);
  assert.equal(peekRateLimit(key, 1, WINDOW_MS), true, "an attempt no server judged keeps no hit");

  settings.set("jellyfinUrl", "http://10.77.0.9:8096");
  mediaServerUsers.push({ id: "msu-bucket", source: "jellyfin", serverInstance: "", sourceUserId: "jf-bucket", active: true });
  let accept = true;
  respond = (url) => {
    if (url.pathname === "/Users/AuthenticateByName") {
      return accept ? jsonResponse({ User: { Id: "jf-bucket", Name: "Owner" } }) : new Response("Unauthorized", { status: 401 });
    }
    throw new Error(`unexpected fetch to ${url}`);
  };
  // The owner signs in from more devices than the bucket holds: every one is
  // admitted, because none of them was a wrong guess.
  for (let i = 0; i < 12; i++) {
    assert.ok(
      await authorizeWithJellyfin({ username: "Bucket-Owner", password: "pw" }, makeReq(chromeUa(`jf-bucket-device-${i}`))),
      `sign-in ${i + 1} is admitted`,
    );
  }
  assert.equal(peekRateLimit(key, 1, WINDOW_MS), true, "accepted passwords leave the bucket empty");

  accept = false;
  assert.equal(await authorizeWithJellyfin({ username: "bucket-owner", password: "wrong" }, makeReq(chromeUa("jf-bucket-wrong"))), null);
  assert.equal(peekRateLimit(key, 1, WINDOW_MS), false, "a refused password spends the budget");
});

test("jellyfin: a server that fails (5xx or unreachable) gives the hit back — only a 401 answer is a spent guess", async () => {
  const key = "jellyfin-user:flaky-owner";
  const WINDOW_MS = 5 * 60 * 1000;
  settings.set("jellyfinUrl", "http://10.77.0.9:8096");
  let mode: "503" | "throw" | "401" = "503";
  respond = (url) => {
    if (url.pathname !== "/Users/AuthenticateByName") throw new Error(`unexpected fetch to ${url}`);
    if (mode === "throw") throw new Error("connect ECONNREFUSED");
    return new Response("x", { status: mode === "503" ? 503 : 401 });
  };
  for (const m of ["503", "throw"] as const) {
    mode = m;
    for (let i = 0; i < 12; i++) {
      assert.equal(await authorizeWithJellyfin({ username: "Flaky-Owner", password: "pw" }, makeReq(chromeUa(`jf-flaky-${m}-${i}`))), null);
    }
    assert.equal(peekRateLimit(key, 1, WINDOW_MS), true, `${m}: failures of the server spend no budget`);
  }
  mode = "401";
  assert.equal(await authorizeWithJellyfin({ username: "flaky-owner", password: "bad" }, makeReq(chromeUa("jf-flaky-401"))), null);
  assert.equal(peekRateLimit(key, 1, WINDOW_MS), false, "a 401 spends the budget");
});

test("mint: ONE user read serves the disabled check, the permissions claim and mediaServer — and after setup no promotion transaction opens", async () => {
  seedUser({ id: "u-one-read", email: "one-read@example.com", mediaServer: "plex", permissions: PRESETS.USER });
  const user = mintableUser("u-one-read");
  dbCalls.length = 0;
  const result = await signInAndMintSession({ user, providerId: "credentials" });
  assert.equal(result.user.mediaServer, "plex", "credentials carry the stored column");
  assert.equal((await verifySessionJwt(result.token))?.permissions, PRESETS.USER.toString());
  assert.equal(dbCalls.filter((c) => c === "user.findUnique").length, 1, "one read of the user row");
  assert.equal(dbCalls.includes("$executeRawUnsafe"), false, "a sign-in after setup never waits on the setup lock");
});

test("best-effort sign-in writes that fail are logged under [auth], and the sign-in carries on", async () => {
  seedUser({ id: "u-be-plex", email: "be@example.com", plexUserId: "px-be" });
  const realUpdate = models.user.update;
  models.user.update = async () => { throw new Error("constraint drift"); };
  try {
    assert.equal(asUser(await findOrCreatePlexUser({ plexUserId: "px-be", email: "be@example.com", name: "BE" })).id, "u-be-plex");
  } finally {
    models.user.update = realUpdate;
  }
  assert.ok(errors.some((e) => e.startsWith("[auth] plex sign-in profile refresh failed:") && e.includes("constraint drift")));

  seedUser({ id: "u-be-jf", email: "jellyfin-jf-be@jellyfin.local", jellyfinUserId: "jf-be", jellyfinInstance: "", name: "Old Name" });
  const realUpdateMany = models.user.updateMany;
  models.user.updateMany = async () => { throw new Error("name write refused"); };
  try {
    assert.equal(asUser(await findOrCreateJellyfinUser("jf-be", "New Name")).id, "u-be-jf");
  } finally {
    models.user.updateMany = realUpdateMany;
  }
  assert.ok(errors.some((e) => e.startsWith("[auth] jellyfin sign-in name refresh failed:") && e.includes("name write refused")));
});

test("a sign-in input that is not a string refuses before any read or upstream call", async () => {
  const req = makeReq(chromeUa("typed-inputs"));
  assert.equal(await authorizeWithCredentials({ email: 42, password: "x" } as never, req), null);
  assert.equal(await authorizeWithCredentials({ email: "a@b.co", password: ["x"] } as never, req), null);
  assert.equal(await authorizeWithPlex({ plexToken: 123 } as never, req), null);
  assert.equal(await authorizeWithJellyfin({ username: ["u"], password: "pw" } as never, req), null);
  assert.equal(await authorizeWithJellyfinQuickConnect({ secret: { s: 1 } } as never, req), null);
  assert.equal(dbCalls.length, 0);
  assert.equal(fetchCalls.length, 0);
});

test("sessionDeadline: the header alone selects the never-expiring native deadline; a browser gets remember-me, else mobile, else desktop", async () => {
  const { sessionDeadline } = await import("../src/lib/auth-session-durations.ts");
  const durations = { desktopDuration: 3_600, mobileDuration: 604_800, maxDuration: 2_592_000 };
  const nowSec = 1_800_000_000;
  const at = (native: boolean, rememberMe: boolean, isMobile: boolean) => sessionDeadline({ native, rememberMe, isMobile, durations, nowSec });
  for (const rememberMe of [false, true]) {
    for (const isMobile of [false, true]) assert.equal(at(true, rememberMe, isMobile), NEVER_EXPIRES_AT_SEC);
  }
  assert.equal(at(false, true, true), nowSec + 2_592_000, "remember-me wins over the device class");
  assert.equal(at(false, true, false), nowSec + 2_592_000);
  assert.equal(at(false, false, true), nowSec + 604_800);
  assert.equal(at(false, false, false), nowSec + 3_600);
});

test("getSessionDurations: remember-me is never shorter than the desktop or mobile window", async () => {
  invalidateSessionDurationsCache();
  settings.set("sessionDefaultDuration", "7200");
  settings.set("sessionMobileDuration", "86400");
  settings.set("sessionMaxDuration", "600");
  const d = await getSessionDurations();
  assert.equal(d.maxDuration, 86_400);
  settings.delete("sessionDefaultDuration");
  settings.delete("sessionMobileDuration");
  settings.delete("sessionMaxDuration");
  invalidateSessionDurationsCache();
});

test("plex and QuickConnect sign-ins refuse an over-long credential before any read", async () => {
  const before = dbCalls.length;
  assert.equal(await authorizeWithPlex({ plexToken: "p".repeat(513) }, makeReq(chromeUa("long-plex"))), null);
  assert.equal(await authorizeWithJellyfinQuickConnect({ secret: "s".repeat(513) }, makeReq(chromeUa("long-qc"))), null);
  assert.equal(dbCalls.length, before);
});
