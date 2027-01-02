// Route-level unit tests for the push-notification API surface:
//   POST /api/push/subscribe       — register a Web Push (VAPID) subscription
//   POST /api/push/apns            — register an iOS APNs device token
//   GET  /api/push/vapid-key       — hand the browser the VAPID public key
//   POST /api/push/test            — fire a diagnostic push to the caller's devices
//   POST /api/push/announce-update — admin broadcast "update the app" to all iOS
//
// THE anchor assertion is guardrail 7a. /api/push/subscribe and /api/push/apns
// are the only routes allowed to call `encryptToken` themselves, because the
// PushSubscription table is NOT covered by the prisma crypto extension (see
// tests/token-crypto.test.mts + CLAUDE.md guardrail 7a). So the route alone decides
// how the row is stored at rest, and that is exactly the surface that regressed
// as double-encryption (`enc:v1:<enc:v1:…>`) or plaintext elsewhere. These tests
// register real subscriptions and prove the stored p256dh/auth (web) and
// deviceToken (iOS) are encrypted EXACTLY ONCE — they carry the `enc:v1:` marker
// AND decrypt in a single pass back to the original plaintext (a value that
// decrypts to a nested `enc:v1:…` would be the double-encryption bug). The E2E
// `publicKey` is pinned as the deliberate exception: stored in plaintext.
//
// Division of labour: tests/push.test.mts OWNS the push.ts orchestration
// internals (sendApnsTestToUser per-device results, sendAppUpdateNoticeToAllIos
// {sent,failed}, getOrCreateVapidPublicKey advisory-lock lifecycle, the APNs
// relay wire + E2E blob layout, recipient bitmask selection). This file only
// pins how the ROUTES wire into them: the auth wrapper (guardrail 6a — 401 before
// any body runs, ADMIN-gating on the broadcast), the body caps (guardrail 30),
// validation/SSRF/upsert semantics, feature-flag gating, and the response shapes
// native + web clients decode.
//
// No DB, network, or DNS: prisma.{setting,pushSubscription,authSession,user} and
// $transaction are shadowed in-memory (tests/_helpers.mts); dns/promises.lookup
// is stubbed to a public IP so the subscribe SSRF resolve + the APNs relay
// safe-fetch never leave the process; globalThis.fetch answers only the relay
// host. Sessions are REAL signed jose JWTs over the in-memory authSession/user
// stubs (tests/api-auth.test.mts idiom). maintenanceGuard()'s authActive()
// reaches cookies()/headers() from next/headers, which THROW outside a Next
// request scope, so every route call runs inside a minimal synthetic
// work/request async-storage scope (tests/maintenance.test.mts idiom).
// TOKEN_ENCRYPTION_KEY is set FIRST and identically so the route's encryptToken
// and this file's decryptToken share a key and genuinely round-trip.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { AsyncLocalStorage } from "node:async_hooks";
import { createECDH, randomBytes } from "node:crypto";
import dns from "node:dns/promises";

// Next's async-local-storage shim captures globalThis.AsyncLocalStorage at
// module load — assign it BEFORE anything pulls in next/headers.
(globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage = AsyncLocalStorage;

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32); // 64 hex — SAME key encrypt+decrypt round-trip
process.env.NEXTAUTH_SECRET = "push-routes-test-secret-0123456789abcdef"; // session JWT sign/verify
process.env.AUTH_URL = "http://localhost:3000"; // insecure context → unprefixed cookie name
process.env.TRUST_PROXY = "true"; // silence rate-limit's module-load warning
process.env.DATABASE_URL ??= "postgresql://unit:unit@127.0.0.1:9/never_connects";
// Keep next/headers off its dev-warning wrappers (they expect richer store shapes).
(process.env as Record<string, string | undefined>).NODE_ENV = "test";

// ── DNS stub (tests/push.test.mts rationale) — the subscribe SSRF resolve and
// the APNs relay safe-fetch both resolve a hostname; no real lookup may escape.
// `dnsDown` simulates a resolver outage (no records) for the unsubscribe pin.
let dnsDown = false;
const fakeLookup = async () => (dnsDown ? [] : [{ address: "93.184.216.34", family: 4 }]);
(dns as { lookup: unknown }).lookup = fakeLookup;
if ((dns as { lookup: unknown }).lookup !== fakeLookup) {
  throw new Error("could not stub dns.lookup — aborting before a real DNS query can leave the process");
}

// ── console capture ─────────────────────────────────────────────────────────
const warns: string[] = [];
const errors: string[] = [];
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

// ── scripted fetch: only the APNs relay host answers; anything else throws ────
type RelayBody = { deviceToken: string; payload: { aps?: unknown; url?: string; e2e?: string }; collapseId?: string };
type RelayCall = { url: string; auth: string | null; body: RelayBody };
const relayCalls: RelayCall[] = [];
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
let relayRespond: (call: RelayCall) => Response = () => jsonResponse({ ok: true });
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  const { hostname } = new URL(url);
  if (hostname === "summonapns.gadgetusaf.com") {
    const call: RelayCall = {
      url,
      auth: new Headers(init?.headers).get("authorization"),
      body: JSON.parse(String(init?.body)) as RelayBody,
    };
    relayCalls.push(call);
    return relayRespond(call);
  }
  throw new Error(`unexpected fetch: ${url} — no push route should reach this host`);
}) as typeof fetch;

// ── Next request-scope building blocks (tests/maintenance.test.mts idiom).
// createRequire pins the exact CJS singletons next/headers.js itself reads.
type RunStore = { run<T>(store: unknown, fn: () => T): T };
const cjsRequire = createRequire(import.meta.url);
const { workAsyncStorage } = cjsRequire("next/dist/server/app-render/work-async-storage.external.js") as { workAsyncStorage: RunStore };
const { workUnitAsyncStorage } = cjsRequire("next/dist/server/app-render/work-unit-async-storage.external.js") as { workUnitAsyncStorage: RunStore };
const { RequestCookies } = cjsRequire("next/dist/server/web/spec-extension/cookies.js") as { RequestCookies: new (h: Headers) => unknown };
const { RequestCookiesAdapter } = cjsRequire("next/dist/server/web/spec-extension/adapters/request-cookies.js") as { RequestCookiesAdapter: { seal(c: unknown): unknown } };
const { HeadersAdapter } = cjsRequire("next/dist/server/web/spec-extension/adapters/headers.js") as { HeadersAdapter: { seal(h: Headers): unknown } };

// Dynamic imports so the env/global stubs above genuinely precede the module graph.
const { NextRequest } = await import("next/server");
const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel, shadowPrismaClientMethod } = await import("./_helpers.mts");
const { signSessionJwt } = await import("../src/lib/session-jwt.ts");
const { getSessionCookieName } = await import("../src/lib/session-cookie.ts");
const { encryptToken, decryptToken } = await import("../src/lib/token-crypto.ts");
const { invalidateFeatureFlagCache } = await import("../src/lib/features.ts");
const { Prisma } = await import("@/generated/prisma");
const { apnsEndpointFor, legacyApnsToken, migrateLegacyApnsEndpoints } = await import("../src/lib/apns-endpoint.ts");
const { clearSessionFootholdsInTx } = await import("../src/lib/session-footholds.ts");
const { tombstoneRemovedPushRowsInTx, MAX_PUSH_REMOVALS_PER_USER, pushEndpointHash } = await import("../src/lib/push-registration.ts");

// ── Setting stub (feature flags, VAPID keys, relay config, maintenance, cap) ──
const settings = new Map<string, string>();
const settingModel = {
  findUnique: async (args: { where: { key: string } }) =>
    settings.has(args.where.key) ? { key: args.where.key, value: settings.get(args.where.key)! } : null,
  findMany: async (args: { where?: { key?: { in?: string[] } } }) => {
    const keys = args?.where?.key?.in ?? [...settings.keys()];
    return keys.filter((k) => settings.has(k)).map((k) => ({ key: k, value: settings.get(k)! }));
  },
  upsert: async (args: { where: { key: string }; create: { key: string; value: string } }) => {
    settings.set(args.where.key, args.create.value);
    return { key: args.where.key, value: args.create.value };
  },
};
shadowPrismaModel(prisma, "setting", settingModel);

// ── PushSubscription stub — the in-memory row store the routes write through.
// The SAME object backs both the top-level delegate and the tx-scoped delegate,
// so a tx upsert is visible to a post-call inspection.
type SubRow = {
  id: string;
  createdAt: Date;
  endpoint: string;
  platform: string;
  p256dh: string | null;
  auth: string | null;
  deviceToken: string | null;
  publicKey: string | null;
  label: string | null;
  userId: string | null;
  sessionRowId?: string | null;
};
let subRows: SubRow[] = [];
let subSeq = 0;

type SubWhere = { userId?: string | { in?: string[] }; platform?: string; endpoint?: string | { in?: string[]; startsWith?: string }; id?: string | { in?: string[] }; publicKey?: string | null; sessionRowId?: string | null | { in?: string[] }; NOT?: SubWhere };
function subMatches(row: SubRow, where: SubWhere | undefined): boolean {
  if (!where) return true;
  if (typeof where.userId === "string" && row.userId !== where.userId) return false;
  if (where.userId && typeof where.userId === "object" && where.userId.in && !where.userId.in.includes(row.userId ?? "")) return false;
  if (where.platform !== undefined && row.platform !== where.platform) return false;
  if (typeof where.endpoint === "string" && row.endpoint !== where.endpoint) return false;
  if (where.endpoint && typeof where.endpoint === "object") {
    if (where.endpoint.in && !where.endpoint.in.includes(row.endpoint)) return false;
    if (where.endpoint.startsWith !== undefined && !row.endpoint.startsWith(where.endpoint.startsWith)) return false;
  }
  if (typeof where.id === "string" && row.id !== where.id) return false;
  if (where.id && typeof where.id === "object" && where.id.in && !where.id.in.includes(row.id)) return false;
  if (where.publicKey !== undefined && row.publicKey !== where.publicKey) return false;
  if (where.sessionRowId !== undefined) {
    const linked = row.sessionRowId ?? null;
    const want = where.sessionRowId;
    if (want !== null && typeof want === "object" ? !want.in?.includes(linked ?? "") : linked !== want) return false;
  }
  if (where.NOT && subMatches(row, where.NOT)) return false;
  return true;
}

// How many rows each pushSubscription.findMany handed back, in call order.
const subFindManyCounts: number[] = [];

const pushModel = {
  findUnique: async (args: { where: { endpoint: string } }) =>
    subRows.find((r) => r.endpoint === args.where.endpoint) ?? null,
  findMany: async (args: { where?: SubWhere; orderBy?: { createdAt: "asc" }; take?: number }) => {
    const rows = subRows.filter((r) => subMatches(r, args?.where));
    if (args?.orderBy?.createdAt === "asc") rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    subFindManyCounts.push(Math.min(rows.length, args?.take ?? rows.length));
    return rows.slice(0, args?.take ?? rows.length).map((r) => ({ ...r }));
  },
  count: async (args: { where?: SubWhere }) => subRows.filter((r) => subMatches(r, args?.where)).length,
  findFirst: async (args: { where?: SubWhere }) => {
    const matched = subRows.filter((r) => subMatches(r, args?.where));
    matched.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    return matched[0] ?? null;
  },
  deleteMany: async (args: { where: SubWhere }) => {
    const before = subRows.length;
    subRows = subRows.filter((r) => !subMatches(r, args.where));
    return { count: before - subRows.length };
  },
  // `endpoint` is UNIQUE, like the real column: renaming onto a taken handle is P2002.
  updateMany: async (args: { where: SubWhere; data: Partial<SubRow> }) => {
    const hit = subRows.filter((r) => subMatches(r, args.where));
    if (args.data.endpoint !== undefined && subRows.some((r) => r.endpoint === args.data.endpoint && !hit.includes(r))) {
      throw new Prisma.PrismaClientKnownRequestError("Unique constraint failed on endpoint", { code: "P2002", clientVersion: "0.0.0-test" });
    }
    for (const r of hit) Object.assign(r, args.data);
    return { count: hit.length };
  },
  // `endpoint` is UNIQUE here too: inserting a taken one is P2002.
  create: async (args: { data: Partial<SubRow> & { endpoint: string } }) => {
    if (subRows.some((r) => r.endpoint === args.data.endpoint)) {
      throw new Prisma.PrismaClientKnownRequestError("Unique constraint failed on endpoint", { code: "P2002", clientVersion: "0.0.0-test" });
    }
    const row: SubRow = {
      id: `stored-${++subSeq}`,
      createdAt: new Date(),
      platform: "web", // schema default; apns create overrides to "ios"
      p256dh: null,
      auth: null,
      deviceToken: null,
      publicKey: null,
      label: null,
      userId: null,
      ...args.data,
    };
    subRows.push(row);
    return { ...row };
  },
  upsert: async (args: {
    where: { endpoint: string };
    create: Partial<SubRow> & { endpoint: string };
    update: Partial<SubRow>;
  }) => {
    const existing = subRows.find((r) => r.endpoint === args.where.endpoint);
    if (existing) {
      Object.assign(existing, args.update);
      return { ...existing };
    }
    const row: SubRow = {
      id: `stored-${++subSeq}`,
      createdAt: new Date(),
      platform: "web", // schema default; apns create overrides to "ios"
      p256dh: null,
      auth: null,
      deviceToken: null,
      publicKey: null,
      label: null,
      userId: null,
      ...args.create,
      endpoint: args.where.endpoint, // upsert key: where.endpoint === create.endpoint
    };
    subRows.push(row);
    return { ...row };
  },
};
shadowPrismaModel(prisma, "pushSubscription", pushModel);

// PushSubscriptionRemoval stub — the removal tombstones (push-registration.ts).
type RemovalRow = { id: string; userId: string; endpointHash: string; removedAt: Date };
let removalRows: RemovalRow[] = [];
let removalSeq = 0;
type RemovalWhere = { userId?: string; endpointHash?: string | { in?: string[] }; id?: { in?: string[] } };
function removalMatches(row: RemovalRow, where: RemovalWhere | undefined): boolean {
  if (!where) return true;
  if (where.userId !== undefined && row.userId !== where.userId) return false;
  if (typeof where.endpointHash === "string" && row.endpointHash !== where.endpointHash) return false;
  if (where.endpointHash && typeof where.endpointHash === "object" && where.endpointHash.in && !where.endpointHash.in.includes(row.endpointHash)) return false;
  if (where.id?.in && !where.id.in.includes(row.id)) return false;
  return true;
}
const removalModel = {
  findUnique: async (args: { where: { userId_endpointHash: { userId: string; endpointHash: string } } }) => {
    const k = args.where.userId_endpointHash;
    return removalRows.find((r) => r.userId === k.userId && r.endpointHash === k.endpointHash) ?? null;
  },
  findMany: async (args: { where?: RemovalWhere; orderBy?: { removedAt: "desc" }; skip?: number }) => {
    const rows = removalRows.filter((r) => removalMatches(r, args?.where));
    rows.sort((a, b) => b.removedAt.getTime() - a.removedAt.getTime());
    return rows.slice(args?.skip ?? 0).map((r) => ({ ...r }));
  },
  upsert: async (args: {
    where: { userId_endpointHash: { userId: string; endpointHash: string } };
    create: { userId: string; endpointHash: string };
    update: { removedAt: Date };
  }) => {
    const k = args.where.userId_endpointHash;
    const hit = removalRows.find((r) => r.userId === k.userId && r.endpointHash === k.endpointHash);
    if (hit) {
      hit.removedAt = args.update.removedAt;
      return { ...hit };
    }
    const row = { id: `removal-${++removalSeq}`, removedAt: new Date(), ...args.create };
    removalRows.push(row);
    return { ...row };
  },
  updateMany: async (args: { where: RemovalWhere; data: { removedAt: Date } }) => {
    const hit = removalRows.filter((r) => removalMatches(r, args.where));
    for (const r of hit) r.removedAt = args.data.removedAt;
    return { count: hit.length };
  },
  // (userId, endpointHash) is UNIQUE: skipDuplicates skips a pair already stored.
  createMany: async (args: { data: Array<{ userId: string; endpointHash: string }>; skipDuplicates?: boolean }) => {
    let count = 0;
    for (const d of args.data) {
      if (removalRows.some((r) => r.userId === d.userId && r.endpointHash === d.endpointHash)) {
        if (!args.skipDuplicates) throw new Error("unique violation");
        continue;
      }
      removalRows.push({ id: `removal-${++removalSeq}`, removedAt: new Date(), ...d });
      count++;
    }
    return { count };
  },
  deleteMany: async (args: { where: RemovalWhere }) => {
    const before = removalRows.length;
    removalRows = removalRows.filter((r) => !removalMatches(r, args.where));
    return { count: before - removalRows.length };
  },
};
shadowPrismaModel(prisma, "pushSubscriptionRemoval", removalModel);

// ── auth fixture (tests/api-auth.test.mts idiom): real signed JWT over an
// in-memory authSession + user row so the withAuth slow path is DB-checked.
type DbUser = {
  role: string;
  permissions: bigint;
  mediaServer: string | null;
  sessionsRevokedAt: Date | null;
  passwordChangedAt: Date | null;
  deactivatedAt: Date | null;
  email: string | null;
  notificationEmail: string | null;
};
const usersById = new Map<string, DbUser>();
// sessionId → the AuthSession row's owner and sign-in time.
const sessionRows = new Map<string, { userId: string; createdAt: Date }>();
function authSessionRow(sessionId: string) {
  const row = sessionRows.get(sessionId);
  return row ? { id: `row-${sessionId}`, sessionId, expiresAt: new Date(Date.now() + 86_400_000), ...row } : null;
}
shadowPrismaModel(prisma, "authSession", {
  findUnique: async (args: { where: { sessionId: string } }) => authSessionRow(args.where.sessionId),
  update: async () => ({}),
});
shadowPrismaModel(prisma, "user", {
  findUnique: async (args: { where: { id: string } }) => {
    const u = usersById.get(args.where.id);
    return u ? { ...u } : null;
  },
  update: async () => ({}),
});

// Audit rows the routes write (void logAudit — read after a tick).
const auditRows: Array<{ action: string; target: string | null; details: unknown }> = [];
shadowPrismaModel(prisma, "auditLog", {
  create: async (args: { data: { action: string; target?: string | null; details?: unknown } }) => {
    auditRows.push({ action: args.data.action, target: args.data.target ?? null, details: args.data.details });
    return {};
  },
});

// $transaction: interactive form only. The tx object exposes every delegate a
// push-route (or a would-be session rotation) callback might touch, all sharing
// the in-memory stores above so committed writes are observable afterwards.
// Every statement a push-registration transaction issues, in order: the
// advisory lock (its SQL) and the cap count — so the lock-first pin can read it.
const txOps: string[] = [];
// Runs once when a transaction takes its advisory lock: what committed while
// the transaction waited for it (a sign-out wipe, a password change).
let onLock: (() => void) | null = null;
const txObj = {
  $executeRaw: async (strings: TemplateStringsArray | string, ...values: unknown[]) => {
    txOps.push(`sql:${Array.isArray(strings) ? strings.join("?") : String(strings)}|${values.map(String).join(",")}`);
    const hook = onLock;
    onLock = null;
    hook?.();
    return 0;
  },
  pushSubscription: {
    ...pushModel,
    count: async (args: { where?: SubWhere }) => {
      txOps.push("count");
      return pushModel.count(args);
    },
  },
  pushSubscriptionRemoval: removalModel,
  setting: settingModel,
  authSession: {
    // By sessionId, or by the row id a push row is linked to.
    findUnique: async (args: { where: { sessionId?: string; id?: string } }) =>
      authSessionRow(args.where.sessionId ?? (args.where.id ?? "").replace(/^row-/, "")),
    update: async () => ({}),
  },
  user: {
    findUnique: async (args: { where: { id: string } }) => {
      const u = usersById.get(args.where.id);
      return u ? { sessionsRevokedAt: u.sessionsRevokedAt, passwordChangedAt: u.passwordChangedAt } : null;
    },
    update: async () => ({}),
  },
};
shadowPrismaClientMethod(prisma, "$transaction", async (arg: unknown) => {
  if (Array.isArray(arg)) return Promise.all(arg);
  return (arg as (tx: typeof txObj) => Promise<unknown>)(txObj);
});

// Route handlers (imported AFTER every stub is in place).
const { POST: subscribePost, DELETE: subscribeDelete } = await import("../src/app/api/push/subscribe/route.ts");
const { POST: apnsPost, DELETE: apnsDelete } = await import("../src/app/api/push/apns/route.ts");
const { POST: testPost } = await import("../src/app/api/push/test/route.ts");
const { GET: vapidGet } = await import("../src/app/api/push/vapid-key/route.ts");
const { POST: announcePost } = await import("../src/app/api/push/announce-update/route.ts");

// ── fixtures ──────────────────────────────────────────────────────────────
const COOKIE = getSessionCookieName();
let seq = 0;
// `signedInAt`: the AuthSession row's createdAt (default a minute ago, so a
// removal a test writes is newer than the session). `userId` signs a second
// session in to an account that already has one.
async function mintSession(
  opts: { role?: string; permissions?: string; signedInAt?: Date; userId?: string } = {},
): Promise<{ userId: string; token: string; sessionId: string }> {
  seq++;
  const userId = opts.userId ?? `user-${seq}`;
  const sessionId = `sess-${seq}`;
  const permissions = opts.permissions ?? "0";
  if (!usersById.has(userId)) usersById.set(userId, {
    role: opts.role ?? "USER",
    permissions: BigInt(permissions),
    mediaServer: null,
    sessionsRevokedAt: null,
    passwordChangedAt: null,
    deactivatedAt: null,
    email: "u@example.com",
    notificationEmail: null,
  });
  sessionRows.set(sessionId, { userId, createdAt: opts.signedInAt ?? new Date(Date.now() - 60_000) });
  const iat = Math.floor(Date.now() / 1000);
  const token = await signSessionJwt(
    { id: userId, role: opts.role ?? "USER", permissions, provider: "credentials", sessionId, expiresAt: iat + 86_400 },
    { expiresInSeconds: 7_200, iat },
  );
  return { userId, token, sessionId };
}

// A real Web Push key pair as a browser sends it: a 65-byte on-curve P-256
// point and a 16-byte auth secret, base64url.
function validWebKeys(): { p256dh: string; auth: string } {
  const ecdh = createECDH("prime256v1");
  return { p256dh: Buffer.from(ecdh.generateKeys()).toString("base64url"), auth: randomBytes(16).toString("base64url") };
}

// A real, valid X9.63 uncompressed P-256 point (65 bytes, 0x04-prefixed) as
// base64 — what the iOS app registers as its E2E public key.
function validDevicePublicKeyB64(): string {
  const ecdh = createECDH("prime256v1");
  return Buffer.from(ecdh.generateKeys()).toString("base64");
}

// Insert a stored iOS subscription directly (bypassing the route) so the
// test/announce fan-out helpers have devices to send to. deviceToken is stored
// ENCRYPTED, matching what /api/push/apns persists.
function seedIosSub(userId: string, token: string, opts: { label?: string | null; endpoint?: string } = {}): SubRow {
  const row: SubRow = {
    id: `stored-${++subSeq}`,
    createdAt: new Date(),
    endpoint: opts.endpoint ?? apnsEndpointFor(token),
    platform: "ios",
    p256dh: null,
    auth: null,
    deviceToken: encryptToken(token),
    publicKey: null,
    label: opts.label ?? null,
    userId,
  };
  subRows.push(row);
  return row;
}
function seedWebSub(userId: string, slug: string): SubRow {
  const row: SubRow = {
    id: `stored-${++subSeq}`,
    createdAt: new Date(),
    endpoint: `https://fcm.googleapis.com/fcm/send/${slug}`,
    platform: "web",
    p256dh: encryptToken("stored-p256"),
    auth: encryptToken("stored-auth"),
    deviceToken: null,
    publicKey: null,
    label: null,
    userId,
  };
  subRows.push(row);
  return row;
}

type Handler = (req: InstanceType<typeof NextRequest>, ctx: unknown) => Promise<Response>;
function pushReq(
  path: string,
  opts: { method?: string; token?: string; body?: unknown; rawBody?: string } = {},
): InstanceType<typeof NextRequest> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.token) headers.cookie = `${COOKIE}=${opts.token}`;
  const init: { method: string; headers: Record<string, string>; body?: string } = {
    method: opts.method ?? "POST",
    headers,
  };
  if (opts.rawBody !== undefined) init.body = opts.rawBody;
  else if (opts.body !== undefined) init.body = JSON.stringify(opts.body);
  return new NextRequest(`http://localhost:3000/api/push/${path}`, init);
}

// Run a route inside a minimal synthetic request scope with EMPTY ambient
// cookies — so maintenanceGuard()'s authActive() reads no session (→ anonymous,
// maintenance off → proceed), while the withAuth wrapper reads the real session
// from the NextRequest's own cookie header.
function callRoute(handler: Handler, req: InstanceType<typeof NextRequest>): Promise<Response> {
  const reqHeaders = new Headers();
  const workStore = { route: "/push-routes.test", forceStatic: false, dynamicShouldError: false };
  const requestStore = {
    type: "request",
    phase: "render",
    headers: HeadersAdapter.seal(reqHeaders),
    cookies: RequestCookiesAdapter.seal(new RequestCookies(reqHeaders)),
    usedDynamic: false,
  };
  return workAsyncStorage.run(workStore, () =>
    workUnitAsyncStorage.run(requestStore, () => handler(req, undefined)),
  );
}

const FCM = "https://fcm.googleapis.com/fcm/send"; // a recognized Web Push service host

beforeEach(() => {
  subRows = [];
  removalRows = [];
  txOps.length = 0;
  onLock = null;
  settings.clear();
  usersById.clear();
  sessionRows.clear();
  relayCalls.length = 0;
  relayRespond = () => jsonResponse({ ok: true });
  warns.length = 0;
  errors.length = 0;
  invalidateFeatureFlagCache(); // the 10s flag cache must not leak across tests
});

// ── guardrail 6a: the auth wrapper gates every route ────────────────────────

test("every push route rejects a request with no session (401) and mutates no state (guardrail 6a)", async () => {
  const cases: Array<[string, Handler, InstanceType<typeof NextRequest>]> = [
    ["subscribe", subscribePost, pushReq("subscribe", { token: undefined, body: { endpoint: `${FCM}/x`, keys: { p256dh: "p", auth: "a" } } })],
    ["apns", apnsPost, pushReq("apns", { token: undefined, body: { deviceToken: "ab".repeat(32) } })],
    ["test", testPost, pushReq("test", { token: undefined })],
    ["vapid-key", vapidGet, pushReq("vapid-key", { method: "GET", token: undefined })],
    ["announce-update", announcePost, pushReq("announce-update", { token: undefined })],
  ];
  for (const [name, handler, req] of cases) {
    const res = await callRoute(handler, req);
    assert.equal(res.status, 401, `${name} must 401 without a session`);
    assert.deepEqual(await res.json(), { error: "Unauthorized" }, `${name} body`);
  }
  assert.equal(subRows.length, 0, "no handler body ran → no subscription written");
  assert.equal(relayCalls.length, 0, "no handler body ran → no relay call");
});

// ── guardrail 7a: /api/push/subscribe — the web-push encryption pin ──────────

test("POST /api/push/subscribe stores p256dh+auth encrypted EXACTLY ONCE (guardrail 7a round-trip) and keeps the sanitized label", async () => {
  const { userId, token } = await mintSession();
  const { p256dh: P256DH, auth: AUTH } = validWebKeys(); // a real UA key pair

  const res = await callRoute(
    subscribePost,
    pushReq("subscribe", { token, body: { endpoint: `${FCM}/device-abc`, keys: { p256dh: P256DH, auth: AUTH }, label: "My Phone" } }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });

  assert.equal(subRows.length, 1, "exactly one subscription row was persisted");
  const stored = subRows[0];
  assert.equal(stored.userId, userId);
  assert.equal(stored.platform, "web");
  assert.equal(stored.label, "My Phone");
  assert.equal(stored.endpoint, `${FCM}/device-abc`, "the SSRF-resolved canonical endpoint is the stored key");

  // At rest the crypto material is ENCRYPTED — never the plaintext.
  assert.ok(stored.p256dh, "p256dh must be persisted");
  assert.ok(stored.auth, "auth must be persisted");
  assert.notEqual(stored.p256dh, P256DH, "p256dh must not be stored in plaintext");
  assert.ok(stored.p256dh!.startsWith("enc:v1:"), "p256dh must carry the token-crypto envelope marker");
  assert.ok(stored.auth!.startsWith("enc:v1:"), "auth must carry the token-crypto envelope marker");

  // ...and it is encrypted EXACTLY ONCE: a single decrypt pass returns the
  // original plaintext, not a nested envelope. A value that decrypted to another
  // `enc:v1:…` would be the double-encryption bug (enc:v1:<enc:v1:…>) — the
  // sender decrypts only once, so it would ship a corrupt key upstream.
  assert.equal(
    decryptToken(stored.p256dh!, "PushSubscription.p256dh"),
    P256DH,
    "guardrail 7a: stored p256dh must decrypt to the ORIGINAL plaintext in ONE pass — a nested enc:v1:… means double-encryption",
  );
  assert.equal(
    decryptToken(stored.auth!, "PushSubscription.auth"),
    AUTH,
    "guardrail 7a: stored auth must decrypt to the ORIGINAL plaintext in ONE pass — a nested enc:v1:… means double-encryption",
  );
  assert.ok(
    !decryptToken(stored.p256dh!, "x").startsWith("enc:v1:"),
    "guardrail 7a: one decrypt pass must yield plaintext, not another enc:v1: marker (double-encryption)",
  );
  assert.deepEqual(errors, []);
});

test("POST /api/push/subscribe re-subscribing the same endpoint upserts in place (no duplicate) and re-encrypts the rotated keys", async () => {
  const { token } = await mintSession();
  const endpoint = `${FCM}/rotating-device`;

  await callRoute(subscribePost, pushReq("subscribe", { token, body: { endpoint, keys: validWebKeys() } }));
  assert.equal(subRows.length, 1);

  // Same endpoint, rotated keys → the row is UPDATED, not duplicated.
  const second = validWebKeys();
  const res = await callRoute(subscribePost, pushReq("subscribe", { token, body: { endpoint, keys: second } }));
  assert.equal(res.status, 200);
  assert.equal(subRows.length, 1, "re-subscribing the same endpoint must not create a second row");
  const stored = subRows[0];
  assert.ok(stored.p256dh!.startsWith("enc:v1:"));
  assert.equal(decryptToken(stored.p256dh!, "p"), second.p256dh, "the rotated key must be re-encrypted, single-pass");
  assert.equal(decryptToken(stored.auth!, "a"), second.auth);
});

test("DELETE /api/push/subscribe by endpoint removes the caller's row even when the push service's DNS is down (no resolve needed)", async () => {
  const { userId, token } = await mintSession();
  const other = await mintSession();
  // A hostname never resolved elsewhere in this file, so no cached success can mask the outage.
  const endpoint = "https://updates.push.services.mozilla.com/wpush/v2/dns-outage";
  const mine = seedWebSub(userId, "unused");
  mine.endpoint = endpoint;
  const theirs = seedWebSub(other.userId, "unused-2");
  theirs.endpoint = "https://updates.push.services.mozilla.com/wpush/v2/other";

  dnsDown = true;
  try {
    const res = await callRoute(subscribeDelete, pushReq("subscribe", { method: "DELETE", token, body: { endpoint } }));
    assert.equal(res.status, 200, "a DNS failure must not turn an opt-out into a 400");
    assert.deepEqual(await res.json(), { ok: true });
  } finally {
    dnsDown = false;
  }
  assert.equal(subRows.some((r) => r.id === mine.id), false, "the caller's subscription row must be deleted");
  assert.equal(subRows.some((r) => r.id === theirs.id), true, "another user's row is untouched");

  // Canonicalization still matches the stored key: a bare-origin endpoint loses only its trailing slash.
  const bare = seedWebSub(userId, "bare");
  bare.endpoint = "https://fcm.googleapis.com";
  const res2 = await callRoute(subscribeDelete, pushReq("subscribe", { method: "DELETE", token, body: { endpoint: "https://FCM.googleapis.com/" } }));
  assert.equal(res2.status, 200);
  assert.equal(subRows.some((r) => r.id === bare.id), false, "bare-origin endpoint canonicalizes to the stored key");

  const bad = await callRoute(subscribeDelete, pushReq("subscribe", { method: "DELETE", token, body: { endpoint: "not a url" } }));
  assert.equal(bad.status, 400);
});

test("POST /api/push/subscribe rejects malformed and unsafe subscriptions with 400, writing nothing", async () => {
  const { token } = await mintSession();
  const cases: Array<[string, unknown]> = [
    ["missing keys", { endpoint: `${FCM}/x` }],
    ["missing auth half", { endpoint: `${FCM}/x`, keys: { p256dh: "p" } }],
    ["non-HTTPS endpoint", { endpoint: "http://fcm.googleapis.com/x", keys: { p256dh: "p", auth: "a" } }],
    ["unrecognized service host", { endpoint: "https://evil.example.com/x", keys: { p256dh: "p", auth: "a" } }],
    ["over-long p256dh field", { endpoint: `${FCM}/x`, keys: { p256dh: "p".repeat(300), auth: "a" } }],
  ];
  for (const [label, body] of cases) {
    const res = await callRoute(subscribePost, pushReq("subscribe", { token, body }));
    assert.equal(res.status, 400, `${label} must be a 400`);
    const parsed = (await res.json()) as { error: string };
    assert.ok(typeof parsed.error === "string" && parsed.error.length > 0, `${label} error message`);
  }
  assert.equal(subRows.length, 0, "no invalid subscription may be persisted");
});

test("POST /api/push/subscribe returns 403 when feature.integration.push is disabled", async () => {
  settings.set("feature.integration.push", "false");
  const { token } = await mintSession();
  const res = await callRoute(subscribePost, pushReq("subscribe", { token, body: { endpoint: `${FCM}/x`, keys: { p256dh: "p", auth: "a" } } }));
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: "Push notifications are disabled" });
  assert.equal(subRows.length, 0);
});

test("POST /api/push/subscribe caps the JSON body at 32 KB → 413 (guardrail 30), before parsing subscription fields", async () => {
  const { token } = await mintSession();
  // ~35 KB body (no Content-Length on a string body → the post-read chunked cap fires).
  const oversized = JSON.stringify({ endpoint: `${FCM}/x`, keys: { p256dh: "A".repeat(35_000), auth: "B" } });
  const res = await callRoute(subscribePost, pushReq("subscribe", { token, rawBody: oversized }));
  assert.equal(res.status, 413);
  const parsed = (await res.json()) as { error: string };
  assert.ok(parsed.error.includes("too large"), parsed.error);
  assert.equal(subRows.length, 0);
});

test("POST /api/push/subscribe returns 409 when the endpoint is already registered to another user", async () => {
  seedWebSub("someone-else", "shared-endpoint");
  const { token } = await mintSession();
  const res = await callRoute(
    subscribePost,
    pushReq("subscribe", { token, body: { endpoint: `${FCM}/shared-endpoint`, keys: validWebKeys() } }),
  );
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: "Endpoint already registered to another user" });
  assert.equal(subRows.length, 1, "the other user's row is untouched; no second row created");
});

// ── guardrail 7a: /api/push/apns — the iOS device-token encryption pin ───────

// ── per-user cap + removal tombstones (push-registration.ts) ─────────────────

function webBody(slug: string, extra: Record<string, unknown> = {}) {
  return { endpoint: `${FCM}/${slug}`, keys: validWebKeys(), ...extra };
}
function seedAgedWebSub(userId: string, slug: string, ageMs: number): SubRow {
  const row = seedWebSub(userId, slug);
  row.createdAt = new Date(Date.now() - ageMs);
  return row;
}

test("both registration routes take the per-user lock BEFORE the cap count, and a full account stays at exactly the cap", async () => {
  settings.set("maxPushSubscriptions", "2");
  const { userId, token } = await mintSession();
  seedAgedWebSub(userId, "oldest", 3_000);
  seedAgedWebSub(userId, "middle", 2_000);

  const web = await callRoute(subscribePost, pushReq("subscribe", { token, body: webBody("newest") }));
  assert.equal(web.status, 200);
  const lockAt = txOps.findIndex((op) => op === `sql:SELECT pg_advisory_xact_lock(4620, hashtext(?))|${userId}`);
  assert.notEqual(lockAt, -1, `no per-user lock in ${JSON.stringify(txOps)}`);
  assert.ok(lockAt < txOps.indexOf("count"), "the lock precedes the cap count");
  assert.deepEqual(subRows.map((r) => r.endpoint), [`${FCM}/middle`, `${FCM}/newest`]);

  txOps.length = 0;
  const ios = await callRoute(apnsPost, pushReq("apns", { token, body: { deviceToken: "cd".repeat(32) } }));
  assert.equal(ios.status, 200);
  assert.equal(txOps[0], `sql:SELECT pg_advisory_xact_lock(4620, hashtext(?))|${userId}`);
  assert.ok(txOps.indexOf("count") > 0, "the lock precedes the cap count");
  assert.equal(subRows.filter((r) => r.userId === userId).length, 2, "still exactly at the cap");
});

const IOS_TOKEN = "9f".repeat(32);
function apnsBody(deviceToken = IOS_TOKEN) {
  return { deviceToken, label: "iPhone" };
}

test("iOS Remove device sticks: the app's next-launch re-registration is refused 410 until it signs in again", async () => {
  const { userId, token } = await mintSession();
  assert.equal((await callRoute(apnsPost, pushReq("apns", { token, body: apnsBody() }))).status, 200);
  const row = subRows.find((r) => r.platform === "ios")!;

  const del = await callRoute(subscribeDelete, pushReq("subscribe", { method: "DELETE", token, body: { id: row.id } }));
  assert.equal(del.status, 200);
  assert.equal(subRows.length, 0);
  assert.deepEqual(removalRows.map((r) => r.endpointHash), [pushEndpointHash(apnsEndpointFor(IOS_TOKEN))]);

  // The app re-POSTs its token on every launch, under the same session.
  const relaunch = await callRoute(apnsPost, pushReq("apns", { token, body: apnsBody() }));
  assert.equal(relaunch.status, 410);
  assert.deepEqual(Object.keys(await relaunch.json()), ["error"]);
  assert.equal(subRows.length, 0, "the removed iPhone did not re-register itself");

  // Signing in again on the device is a deliberate re-registration.
  const fresh = await mintSession({ userId, signedInAt: new Date(Date.now() + 1_000) });
  const again = await callRoute(apnsPost, pushReq("apns", { token: fresh.token, body: apnsBody() }));
  assert.equal(again.status, 200);
  assert.equal(subRows.length, 1);
  assert.equal(removalRows.length, 0, "the tombstone is cleared");
});

test("a cap-evicted iPhone is tombstoned: its next launch can't come back and evict a browser in turn", async () => {
  settings.set("maxPushSubscriptions", "2");
  const { userId, token } = await mintSession();
  assert.equal((await callRoute(apnsPost, pushReq("apns", { token, body: apnsBody() }))).status, 200);
  subRows[0].createdAt = new Date(Date.now() - 5_000);
  seedAgedWebSub(userId, "laptop", 4_000);
  // A third device evicts the oldest: the iPhone.
  assert.equal((await callRoute(subscribePost, pushReq("subscribe", { token, body: webBody("desktop") }))).status, 200);
  assert.deepEqual(subRows.map((r) => r.platform).sort(), ["web", "web"]);

  const relaunch = await callRoute(apnsPost, pushReq("apns", { token, body: apnsBody() }));
  assert.equal(relaunch.status, 410);
  assert.deepEqual(subRows.map((r) => r.endpoint).sort(), [`${FCM}/desktop`, `https://fcm.googleapis.com/fcm/send/laptop`].sort(), "both browsers stay");
});

test("guardrail 6g: a registration whose session was revoked while it waited for the lock writes nothing (both routes)", async () => {
  // The wipe deleted the AuthSession row after withAuth's check.
  for (const [label, run] of [
    ["web", (token: string) => callRoute(subscribePost, pushReq("subscribe", { token, body: webBody("late") }))],
    ["ios", (token: string) => callRoute(apnsPost, pushReq("apns", { token, body: apnsBody() }))],
  ] as const) {
    const { sessionId, token } = await mintSession();
    onLock = () => sessionRows.delete(sessionId);
    const res = await run(token);
    assert.equal(res.status, 401, `${label}: a revoked session's registration is refused`);
    assert.equal(subRows.length, 0, `${label}: nothing written after the wipe`);
  }

  // A password change (or sign-out everywhere) stamped a cutoff after this
  // session's sign-in: the row may linger in a replica's view, the cutoff decides.
  for (const field of ["passwordChangedAt", "sessionsRevokedAt"] as const) {
    const { userId, token } = await mintSession();
    onLock = () => {
      usersById.get(userId)![field] = new Date();
    };
    const res = await callRoute(apnsPost, pushReq("apns", { token, body: apnsBody() }));
    assert.equal(res.status, 401, `${field} after the sign-in refuses the registration`);
    assert.equal(subRows.length, 0);
  }
});

test("POST /api/push/subscribe refuses keys that are not Web Push keys with 400, writing nothing", async () => {
  const { token } = await mintSession();
  const good = validWebKeys();
  for (const [label, keys] of [
    ["short point", { p256dh: randomBytes(64).toString("base64url"), auth: good.auth }],
    ["off-curve point", { p256dh: Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 1)]).toString("base64url"), auth: good.auth }],
    ["15-byte auth", { p256dh: good.p256dh, auth: randomBytes(15).toString("base64url") }],
    ["not base64url", { p256dh: good.p256dh, auth: "not base64!" }],
  ] as const) {
    const res = await callRoute(subscribePost, pushReq("subscribe", { token, body: { endpoint: `${FCM}/k`, keys } }));
    assert.equal(res.status, 400, label);
    assert.deepEqual(await res.json(), { error: "Push subscription keys are not valid Web Push keys" }, label);
  }
  assert.equal(subRows.length, 0);
});

test("Remove device sticks: after DELETE {id} the browser's page-load resync is refused 410 and re-creates nothing", async () => {
  const { userId, token } = await mintSession();
  const row = seedWebSub(userId, "laptop");

  const del = await callRoute(subscribeDelete, pushReq("subscribe", { method: "DELETE", token, body: { id: row.id } }));
  assert.equal(del.status, 200);
  assert.equal(subRows.length, 0);
  // A tombstone holds a hash of the endpoint, never the endpoint itself.
  assert.equal(removalRows.length, 1);
  assert.match(removalRows[0].endpointHash, /^[0-9a-f]{64}$/);

  const resync = await callRoute(subscribePost, pushReq("subscribe", { token, body: webBody("laptop", { resync: true }) }));
  assert.equal(resync.status, 410);
  assert.deepEqual(Object.keys(await resync.json()), ["error"]);
  assert.equal(subRows.length, 0, "the removed browser did not re-register itself");

  // The user turning push back on from that browser is a deliberate subscribe:
  // it works, and it clears the tombstone so later resyncs refresh normally.
  const again = await callRoute(subscribePost, pushReq("subscribe", { token, body: webBody("laptop") }));
  assert.equal(again.status, 200);
  assert.equal(subRows.length, 1);
  assert.equal(removalRows.length, 0);
  const refresh = await callRoute(subscribePost, pushReq("subscribe", { token, body: webBody("laptop", { resync: true }) }));
  assert.equal(refresh.status, 200);
  assert.equal(subRows.length, 1);
});

test("a cap the admin LOWERED is enforced on the next registration: every row past it is evicted (and tombstoned), oldest first", async () => {
  settings.set("maxPushSubscriptions", "2");
  const { userId, token } = await mintSession();
  for (const [slug, age] of [["a", 5_000], ["b", 4_000], ["c", 3_000], ["d", 2_000]] as const) seedAgedWebSub(userId, slug, age);

  const res = await callRoute(subscribePost, pushReq("subscribe", { token, body: webBody("e") }));
  assert.equal(res.status, 200);
  assert.deepEqual(subRows.map((r) => r.endpoint), [`${FCM}/d`, `${FCM}/e`], "back to exactly the cap");
  assert.deepEqual(
    removalRows.map((r) => r.endpointHash).sort(),
    [`${FCM}/a`, `${FCM}/b`, `${FCM}/c`].map(pushEndpointHash).sort(),
    "each evicted browser is tombstoned",
  );
});

test("a resync never evicts: an unknown endpoint at the cap is refused 410 and every other device stays", async () => {
  settings.set("maxPushSubscriptions", "2");
  const { userId, token } = await mintSession();
  const kept = [seedAgedWebSub(userId, "a", 2_000).id, seedAgedWebSub(userId, "b", 1_000).id];

  const res = await callRoute(subscribePost, pushReq("subscribe", { token, body: webBody("unknown", { resync: true }) }));
  assert.equal(res.status, 410);
  assert.deepEqual(subRows.map((r) => r.id), kept);
  assert.equal(removalRows.length, 0);
});

test("a cap-evicted browser is tombstoned: its resync can't come back and evict another device in turn", async () => {
  settings.set("maxPushSubscriptions", "2");
  const { userId, token } = await mintSession();
  seedAgedWebSub(userId, "old", 3_000);
  seedAgedWebSub(userId, "mid", 2_000);

  assert.equal((await callRoute(subscribePost, pushReq("subscribe", { token, body: webBody("fresh") }))).status, 200);
  assert.deepEqual(subRows.map((r) => r.endpoint), [`${FCM}/mid`, `${FCM}/fresh`]);

  // Room again (one browser unsubscribed itself — that writes no tombstone), so
  // only the tombstone can refuse the evicted browser now.
  const optOut = await callRoute(subscribeDelete, pushReq("subscribe", { method: "DELETE", token, body: { endpoint: `${FCM}/mid` } }));
  assert.equal(optOut.status, 200);
  assert.deepEqual(subRows.map((r) => r.endpoint), [`${FCM}/fresh`]);

  const back = await callRoute(subscribePost, pushReq("subscribe", { token, body: webBody("old", { resync: true }) }));
  assert.equal(back.status, 410);
  assert.deepEqual(subRows.map((r) => r.endpoint), [`${FCM}/fresh`]);
});

test("removal tombstones are bounded per user: the newest are kept, and an iOS row is tombstoned too", async () => {
  const base = Date.now() - 1_000_000;
  for (let i = 0; i < MAX_PUSH_REMOVALS_PER_USER; i++) {
    removalRows.push({ id: `old-${i}`, userId: "u-many", endpointHash: `h${i}`, removedAt: new Date(base + i) });
  }
  removalRows.push({ id: "other-user", userId: "u-other", endpointHash: "h0", removedAt: new Date(base - 1) });
  const tx = txObj as unknown as Parameters<typeof tombstoneRemovedPushRowsInTx>[0];

  const iosEndpoint = apnsEndpointFor("ef".repeat(32));
  await tombstoneRemovedPushRowsInTx(tx, "u-many", [
    { endpoint: `${FCM}/newest` },
    { endpoint: iosEndpoint },
  ]);
  const mine = removalRows.filter((r) => r.userId === "u-many");
  assert.equal(mine.length, MAX_PUSH_REMOVALS_PER_USER);
  assert.ok(mine.some((r) => r.endpointHash === pushEndpointHash(`${FCM}/newest`)));
  assert.ok(mine.some((r) => r.endpointHash === pushEndpointHash(iosEndpoint)), "the app re-POSTs its token on every launch");
  assert.equal(mine.some((r) => r.id === "old-2"), true, "only two slots were needed");
  assert.equal(mine.some((r) => r.id === "old-0" || r.id === "old-1"), false, "the oldest tombstones made room");
  assert.equal(removalRows.some((r) => r.id === "other-user"), true, "another user's tombstones are untouched");
});

test("an iOS row still under the legacy plaintext handle is tombstoned under the hashed handle the app's next registration derives", async () => {
  const tx = txObj as unknown as Parameters<typeof tombstoneRemovedPushRowsInTx>[0];
  const deviceToken = "cd".repeat(32);
  await tombstoneRemovedPushRowsInTx(tx, "u-legacy", [{ endpoint: `apns:${deviceToken}` }]);
  assert.deepEqual(removalRows.map((r) => r.endpointHash), [pushEndpointHash(apnsEndpointFor(deviceToken))]);
});

test("guardrail 6g: after the sign-out/password wipe a resync DOES restore the browser — the wipe writes no tombstone", async () => {
  const { userId, token } = await mintSession();
  seedWebSub(userId, "mine");
  const noop = { deleteMany: async () => ({ count: 0 }) };
  const footholdTx = { pushSubscription: pushModel, discordLinkToken: noop, discordMergeCode: noop, verificationToken: noop, $executeRaw: async () => 0 };
  await clearSessionFootholdsInTx(footholdTx as unknown as Parameters<typeof clearSessionFootholdsInTx>[0], userId);
  assert.equal(subRows.length, 0);
  assert.equal(removalRows.length, 0);

  const res = await callRoute(subscribePost, pushReq("subscribe", { token, body: webBody("mine", { resync: true }) }));
  assert.equal(res.status, 200);
  assert.deepEqual(subRows.map((r) => [r.userId, r.endpoint]), [[userId, `${FCM}/mine`]]);
});

test("POST /api/push/apns stores the APNs deviceToken encrypted (guardrail 7a) with the E2E publicKey in PLAINTEXT and platform ios", async () => {
  const { userId, token } = await mintSession();
  const DEVICE_TOKEN = "a1b2c3d4".repeat(8); // 64 hex = 32 bytes, matches DEVICE_TOKEN_RE
  const PUBLIC_KEY = validDevicePublicKeyB64();

  const res = await callRoute(apnsPost, pushReq("apns", { token, body: { deviceToken: DEVICE_TOKEN, publicKey: PUBLIC_KEY, label: "iPhone 15" } }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });

  assert.equal(subRows.length, 1);
  const stored = subRows[0];
  assert.equal(stored.userId, userId);
  assert.equal(stored.platform, "ios");
  assert.equal(stored.endpoint, apnsEndpointFor(DEVICE_TOKEN), "the synthetic apns: handle keys the row");
  // The handle is a HASH: the token itself is stored only encrypted — a
  // plaintext copy beside the ciphertext would make the encryption pointless.
  assert.ok(!stored.endpoint.includes(DEVICE_TOKEN.slice(0, 16)), "no part of the raw token in the unique key");
  assert.match(stored.endpoint, /^apns:sha256:[0-9a-f]{64}$/);
  assert.equal(stored.label, "iPhone 15");

  // deviceToken: encrypted at rest, single-pass round-trip (guardrail 7a).
  assert.ok(stored.deviceToken, "deviceToken must be persisted");
  assert.notEqual(stored.deviceToken, DEVICE_TOKEN, "deviceToken must not be stored in plaintext");
  assert.ok(stored.deviceToken!.startsWith("enc:v1:"), "deviceToken must carry the token-crypto envelope marker");
  assert.equal(
    decryptToken(stored.deviceToken!, "PushSubscription.deviceToken"),
    DEVICE_TOKEN,
    "guardrail 7a: stored deviceToken must decrypt to the ORIGINAL token in ONE pass — a nested enc:v1:… means double-encryption",
  );
  assert.ok(
    !decryptToken(stored.deviceToken!, "x").startsWith("enc:v1:"),
    "guardrail 7a: one decrypt pass must yield the plaintext token, not another enc:v1: marker",
  );

  // The E2E publicKey is the deliberate exception: stored in the clear. The server
  // uses it to encrypt payloads for this device, and a public key is not a secret.
  assert.equal(stored.publicKey, PUBLIC_KEY, "the E2E publicKey is stored verbatim, in plaintext by design");
  assert.ok(!stored.publicKey!.startsWith("enc:v1:"), "the E2E publicKey must NOT be encrypted");
  const pubBytes = Buffer.from(stored.publicKey!, "base64");
  assert.equal(pubBytes.length, 65);
  assert.equal(pubBytes[0], 0x04, "an uncompressed P-256 point");
  assert.deepEqual(errors, []);
});

test("POST /api/push/apns rejects a non-hex device token (400) and a token owned by another account (409)", async () => {
  const a = await mintSession();
  const bad = await callRoute(apnsPost, pushReq("apns", { token: a.token, body: { deviceToken: "not-a-hex-token" } }));
  assert.equal(bad.status, 400);
  assert.deepEqual(await bad.json(), { error: "deviceToken must be a hex APNs token" });
  assert.equal(subRows.length, 0);

  // An odd-length hex string is also rejected (the relay would never deliver it).
  const odd = await callRoute(apnsPost, pushReq("apns", { token: a.token, body: { deviceToken: "abc" } }));
  assert.equal(odd.status, 400);

  const DEVICE_TOKEN = "f0e1d2c3".repeat(8);
  seedIosSub("someone-else", DEVICE_TOKEN);
  const b = await mintSession();
  const conflict = await callRoute(apnsPost, pushReq("apns", { token: b.token, body: { deviceToken: DEVICE_TOKEN } }));
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), { error: "Device already registered to another account" });
  assert.equal(subRows.length, 1, "the other account's device row is untouched");
});

// ── one phone, two accounts ─────────────────────────────────────────────────

const SHARED_PHONE = "5a6b7c8d".repeat(8);
async function registerShared(token: string, publicKey?: string): Promise<Response> {
  return callRoute(apnsPost, pushReq("apns", { token, body: { deviceToken: SHARED_PHONE, label: "iPhone", ...(publicKey ? { publicKey } : {}) } }));
}

test("both registration routes link the row to the session that registered it, and a re-registration moves the link", async () => {
  const first = await mintSession();
  assert.equal((await registerShared(first.token)).status, 200);
  assert.equal((await callRoute(subscribePost, pushReq("subscribe", { token: first.token, body: webBody("linked") }))).status, 200);
  assert.deepEqual(subRows.map((r) => r.sessionRowId), [`row-${first.sessionId}`, `row-${first.sessionId}`]);

  const second = await mintSession({ userId: first.userId });
  assert.equal((await registerShared(second.token)).status, 200);
  assert.equal((await callRoute(subscribePost, pushReq("subscribe", { token: second.token, body: webBody("linked", { resync: true }) }))).status, 200);
  assert.deepEqual(subRows.map((r) => r.sessionRowId), [`row-${second.sessionId}`, `row-${second.sessionId}`]);
});

test("POST /api/push/apns: a device whose previous account's session is gone moves to the new account", async () => {
  const before = await mintSession();
  assert.equal((await registerShared(before.token, validDevicePublicKeyB64())).status, 200);
  const after = await mintSession();
  assert.equal((await registerShared(after.token)).status, 409, "still signed in there: the token alone moves nothing");
  assert.equal(subRows[0].userId, before.userId);

  sessionRows.delete(before.sessionId);
  assert.equal((await registerShared(after.token)).status, 200);
  assert.deepEqual(subRows.map((r) => [r.userId, r.sessionRowId]), [[after.userId, `row-${after.sessionId}`]], "one row, the new account's");
});

test("POST /api/push/apns: an offline sign-out — the previous session is still live, and the device's own public key proves it is the same phone", async () => {
  const before = await mintSession();
  const deviceKey = validDevicePublicKeyB64();
  assert.equal((await registerShared(before.token, deviceKey)).status, 200);

  const after = await mintSession();
  for (const [label, key] of [["no key", undefined], ["another key", validDevicePublicKeyB64()]] as const) {
    assert.equal((await registerShared(after.token, key)).status, 409, `${label} is refused`);
    assert.equal(subRows[0].userId, before.userId, `${label}: the owner's row is untouched`);
  }
  assert.equal((await registerShared(after.token, deviceKey)).status, 200);
  assert.deepEqual(subRows.map((r) => [r.userId, r.publicKey]), [[after.userId, deviceKey]]);
  assert.ok(sessionRows.has(before.sessionId), "the other account's session is not touched");
});

test("POST /api/push/apns: a row with no session link and no stored key is never handed over", async () => {
  seedIosSub("someone-else", SHARED_PHONE);
  const { token } = await mintSession();
  assert.equal((await registerShared(token, validDevicePublicKeyB64())).status, 409);
  assert.equal(subRows[0].userId, "someone-else");
});

test("POST /api/push/apns: a handoff refused for another reason (the caller removed this device) leaves the other account's row in place", async () => {
  const deviceKey = validDevicePublicKeyB64();
  const owner = await mintSession();
  assert.equal((await registerShared(owner.token, deviceKey)).status, 200);
  const caller = await mintSession();
  await tombstoneRemovedPushRowsInTx(prisma as never, caller.userId, [{ endpoint: apnsEndpointFor(SHARED_PHONE) }]);
  assert.equal((await registerShared(caller.token, deviceKey)).status, 410);
  assert.deepEqual(subRows.map((r) => r.userId), [owner.userId]);
});

test("POST /api/push/apns: an owner who registers again between the check and the release keeps the device", async () => {
  const owner = await mintSession();
  assert.equal((await registerShared(owner.token)).status, 200);
  sessionRows.delete(owner.sessionId);
  const back = await mintSession({ userId: owner.userId });
  const caller = await mintSession();
  const res = await withInsertAfterOwnershipRead(
    () => { subRows = subRows.map((r) => ({ ...r, sessionRowId: `row-${back.sessionId}` })); },
    () => registerShared(caller.token),
  );
  assert.equal(res.status, 409);
  assert.deepEqual(subRows.map((r) => r.userId), [owner.userId]);
});

test("POST /api/push/apns re-checks ownership under the lock: a device another account registered after the pre-check is a 409, and its row is not rewritten", async () => {
  const RACED = "9a8b7c6d".repeat(8);
  const { token } = await mintSession();
  // The other account's registration commits between the route's pre-check and
  // its transaction — the per-user lock serializes one account, not two.
  const realExec = txObj.$executeRaw;
  txObj.$executeRaw = async (strings: TemplateStringsArray | string, ...values: unknown[]) => {
    txObj.$executeRaw = realExec;
    seedIosSub("racing-account", RACED, { label: "Their phone" });
    return realExec(strings, ...values);
  };
  try {
    const res = await callRoute(apnsPost, pushReq("apns", { token, body: { deviceToken: RACED, label: "Mine now" } }));
    assert.equal(res.status, 409);
    assert.deepEqual(await res.json(), { error: "Device already registered to another account" });
  } finally {
    txObj.$executeRaw = realExec;
  }
  assert.equal(subRows.length, 1);
  assert.equal(subRows[0].userId, "racing-account");
  assert.equal(subRows[0].label, "Their phone", "the other account's row was not updated");
});

// Another account's registration of the same endpoint commits AFTER the
// transaction's ownership read and BEFORE its write: the per-user lock
// serializes one account, not two. `seed` runs right after that read answers.
async function withInsertAfterOwnershipRead<T>(seed: () => void, fn: () => Promise<T>): Promise<T> {
  const tx = txObj.pushSubscription as { findUnique: typeof pushModel.findUnique };
  const realFind = tx.findUnique;
  tx.findUnique = async (args) => {
    const found = await realFind(args);
    tx.findUnique = realFind;
    seed();
    return found;
  };
  try {
    return await fn();
  } finally {
    tx.findUnique = realFind;
  }
}

test("POST /api/push/subscribe: an endpoint another account inserts after the ownership read is a 409, and that account's keys are not rewritten", async () => {
  const { token } = await mintSession();
  let before: SubRow | undefined;
  const res = await withInsertAfterOwnershipRead(
    () => { before = { ...seedWebSub("racing-account", "raced-endpoint") }; },
    () => callRoute(subscribePost, pushReq("subscribe", { token, body: webBody("raced-endpoint", { label: "Mine now" }) })),
  );
  assert.ok(before, "the racing insert ran");
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: "Endpoint already registered to another user" });
  assert.equal(subRows.length, 1);
  assert.deepEqual(subRows[0], before, "the other account's row (keys, label, owner) is untouched");
});

test("POST /api/push/apns: a device another account inserts after the in-transaction ownership read is a 409, and its token and key are not rewritten", async () => {
  const RACED = "1f2e3d4c".repeat(8);
  const { token } = await mintSession();
  let before: SubRow | undefined;
  const res = await withInsertAfterOwnershipRead(
    () => { before = { ...seedIosSub("racing-account", RACED, { label: "Their phone" }) }; },
    () => callRoute(apnsPost, pushReq("apns", { token, body: { deviceToken: RACED, label: "Mine now" } })),
  );
  assert.ok(before, "the racing insert ran");
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: "Device already registered to another account" });
  assert.equal(subRows.length, 1);
  assert.deepEqual(subRows[0], before, "the other account's row is untouched");
});

test("a unique violation on any statement but the final insert is NOT answered as taken (the legacy-handle rename's still propagates)", async () => {
  const RACED = "5a6b7c8d".repeat(8);
  const { userId, token } = await mintSession();
  seedIosSub(userId, RACED, { endpoint: `apns:${RACED}` });
  // The hashed handle appears after the ownership read, so the rename collides.
  await assert.rejects(
    withInsertAfterOwnershipRead(
      () => { seedIosSub("racing-account", RACED); },
      () => callRoute(apnsPost, pushReq("apns", { token, body: { deviceToken: RACED } })),
    ),
    (err: unknown) => (err as { code?: string }).code === "P2002",
  );
});

// ── /api/push/apns — the endpoint handle is a hash, never the raw token ──────

const LEGACY_TOKEN = "0a1b2c3d".repeat(8);

test("POST /api/push/apns: a row still under the legacy plaintext handle is RENAMED onto the hash — same row, no plaintext left", async () => {
  const { userId, token } = await mintSession();
  const legacy = seedIosSub(userId, LEGACY_TOKEN, { endpoint: `apns:${LEGACY_TOKEN}`, label: "Old label" });
  const res = await callRoute(apnsPost, pushReq("apns", { token, body: { deviceToken: LEGACY_TOKEN.toUpperCase(), label: "iPhone" } }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true }, "the iOS wire contract is unchanged");
  assert.equal(subRows.length, 1, "updated in place, not duplicated");
  assert.equal(subRows[0].id, legacy.id, "the same row (its createdAt keeps its place in the cap's eviction order)");
  assert.equal(subRows[0].endpoint, apnsEndpointFor(LEGACY_TOKEN));
  assert.equal(subRows[0].label, "iPhone");
  assert.ok(!subRows.some((r) => r.endpoint.includes(LEGACY_TOKEN)), "no row carries the plaintext token any more");
});

test("POST /api/push/apns: a legacy-handle row owned by ANOTHER account is still a 409 — the hash change opens no hijack", async () => {
  seedIosSub("someone-else", LEGACY_TOKEN, { endpoint: `apns:${LEGACY_TOKEN}` });
  const b = await mintSession();
  const res = await callRoute(apnsPost, pushReq("apns", { token: b.token, body: { deviceToken: LEGACY_TOKEN } }));
  assert.equal(res.status, 409);
  assert.equal(subRows.length, 1);
  assert.equal(subRows[0].userId, "someone-else");
});

test("POST /api/push/apns: when both handles exist for the caller, the legacy duplicate is dropped", async () => {
  const { userId, token } = await mintSession();
  seedIosSub(userId, LEGACY_TOKEN, { endpoint: `apns:${LEGACY_TOKEN}` });
  seedIosSub(userId, LEGACY_TOKEN);
  const res = await callRoute(apnsPost, pushReq("apns", { token, body: { deviceToken: LEGACY_TOKEN } }));
  assert.equal(res.status, 200);
  assert.deepEqual(subRows.map((r) => r.endpoint), [apnsEndpointFor(LEGACY_TOKEN)]);
});

test("DELETE /api/push/apns removes the caller's row under EITHER handle, and never another account's", async () => {
  const { userId, token } = await mintSession();
  seedIosSub(userId, LEGACY_TOKEN, { endpoint: `apns:${LEGACY_TOKEN}` });
  const other = "f0f0f0f0".repeat(8);
  seedIosSub(userId, other);
  seedIosSub("someone-else", "1e1e1e1e".repeat(8));
  for (const deviceToken of [LEGACY_TOKEN, other.toUpperCase()]) {
    const res = await callRoute(apnsDelete, pushReq("apns", { method: "DELETE", token, body: { deviceToken } }));
    assert.equal(res.status, 200);
  }
  assert.deepEqual(subRows.map((r) => r.userId), ["someone-else"]);
  // Deleting someone else's token from this account does nothing.
  const res = await callRoute(apnsDelete, pushReq("apns", { method: "DELETE", token, body: { deviceToken: "1e1e1e1e".repeat(8) } }));
  assert.equal(res.status, 200);
  assert.equal(subRows.length, 1);
});

test("boot migration: every legacy plaintext handle becomes the hash; a device that already re-registered loses only its duplicate; web rows are untouched", async () => {
  const t2 = "2b2b2b2b".repeat(8);
  const a = seedIosSub("u-a", LEGACY_TOKEN, { endpoint: `apns:${LEGACY_TOKEN}`, label: "A" });
  seedIosSub("u-b", t2, { endpoint: `apns:${t2}` });
  const fresh = seedIosSub("u-b", t2); // re-registered under the hash already
  const already = seedIosSub("u-c", "3c3c3c3c".repeat(8));
  const web = seedWebSub("u-d", "web-endpoint");
  const odd = seedIosSub("u-e", "zz", { endpoint: "apns:not-hex" }); // not a token this route ever wrote
  const out = await migrateLegacyApnsEndpoints();
  assert.deepEqual(out, { migrated: 1, removed: 1 });
  assert.equal(subRows.find((r) => r.id === a.id)!.endpoint, apnsEndpointFor(LEGACY_TOKEN), "renamed in place");
  assert.deepEqual(subRows.filter((r) => r.userId === "u-b").map((r) => r.id), [fresh.id], "the hashed row wins, the legacy duplicate goes");
  assert.equal(subRows.find((r) => r.id === already.id)!.endpoint, apnsEndpointFor("3c3c3c3c".repeat(8)));
  assert.equal(subRows.find((r) => r.id === web.id)!.endpoint, web.endpoint);
  assert.equal(subRows.find((r) => r.id === odd.id)!.endpoint, "apns:not-hex");
  assert.ok(!subRows.some((r) => /^apns:(?:[0-9a-f]{2}){32,}$/.test(r.endpoint)), "no plaintext token handle is left");
  assert.deepEqual(await migrateLegacyApnsEndpoints(), { migrated: 0, removed: 0 }, "idempotent");
  assert.deepEqual(errors, []);
});

test("boot migration: with nothing legacy left it reads no hashed row", async () => {
  for (let i = 0; i < 5; i++) seedIosSub(`u-${i}`, `${i}a`.repeat(32));
  seedWebSub("u-w", "web-endpoint");
  subFindManyCounts.length = 0;
  assert.deepEqual(await migrateLegacyApnsEndpoints(), { migrated: 0, removed: 0 });
  assert.deepEqual(subFindManyCounts, [0], "one read, and the hashed handles are filtered out by the query");
});

test("boot runs the migration, awaited (instrumentation.ts)", () => {
  const text = readFileSync(join(process.cwd(), "src/instrumentation.ts"), "utf8");
  assert.match(
    text,
    /await import\("@\/lib\/apns-endpoint"\)\s*\.then\(\(\{ migrateLegacyApnsEndpoints \}\) => migrateLegacyApnsEndpoints\(\)\)/,
    "the legacy plaintext handles are rewritten on every boot, before the server takes requests",
  );
});

test("the hashed handle: stable, distinct per token, never derivable as a prefix of the token", () => {
  assert.equal(apnsEndpointFor(LEGACY_TOKEN), apnsEndpointFor(LEGACY_TOKEN));
  assert.notEqual(apnsEndpointFor(LEGACY_TOKEN), apnsEndpointFor("2b2b2b2b".repeat(8)));
  assert.equal(legacyApnsToken(`apns:${LEGACY_TOKEN}`), LEGACY_TOKEN);
  assert.equal(legacyApnsToken(apnsEndpointFor(LEGACY_TOKEN)), null, "a hashed handle never reads as a legacy one");
});

// ── /api/push/vapid-key ──────────────────────────────────────────────────────

test("GET /api/push/vapid-key returns the stored public key, and cold-starts a persistent keypair when none exists", async () => {
  // Warm path: a stored keypair is handed back verbatim, no generation.
  settings.set("vapidPublicKey", "stored-public-key");
  settings.set("vapidPrivateKey", "stored-private-key");
  const warm = await mintSession();
  const warmRes = await callRoute(vapidGet, pushReq("vapid-key", { method: "GET", token: warm.token }));
  assert.equal(warmRes.status, 200);
  assert.deepEqual(await warmRes.json(), { publicKey: "stored-public-key" });

  // Cold path: no keys → the route generates + persists one and returns it; a
  // second call returns the SAME key (proves the route wrote it through).
  settings.clear();
  const cold = await mintSession();
  const coldRes = await callRoute(vapidGet, pushReq("vapid-key", { method: "GET", token: cold.token }));
  assert.equal(coldRes.status, 200);
  const first = ((await coldRes.json()) as { publicKey: string }).publicKey;
  assert.ok(typeof first === "string" && first.length > 0, "cold start yields a usable public key");
  assert.ok(settings.get("vapidPublicKey"), "the generated public key was persisted");
  assert.ok(settings.get("vapidPrivateKey"), "the generated private key was persisted");

  const again = await callRoute(vapidGet, pushReq("vapid-key", { method: "GET", token: cold.token }));
  assert.equal(((await again.json()) as { publicKey: string }).publicKey, first, "the persisted key is stable across calls");
});

// ── /api/push/test ────────────────────────────────────────────────────────────

test("POST /api/push/test returns 404 when the caller has no registered subscriptions", async () => {
  const { token } = await mintSession();
  const res = await callRoute(testPost, pushReq("test", { token }));
  assert.equal(res.status, 404);
  const body = (await res.json()) as { error: string };
  assert.ok(body.error.includes("No push subscription"), body.error);
  assert.equal(relayCalls.length, 0);
});

test("POST /api/push/test fans a diagnostic push to the caller's OWN iOS devices and returns per-device results (200 when all deliver)", async () => {
  const { userId, token } = await mintSession();
  seedIosSub(userId, "test-device-1", { label: "iPhone" });
  seedIosSub("another-user", "not-mine"); // must NOT be selected

  const res = await callRoute(testPost, pushReq("test", { token }));
  assert.equal(res.status, 200);
  const body = (await res.json()) as { results: Array<{ platform: string; endpoint: string; ok: boolean }> };
  assert.equal(body.results.length, 1, "only the caller's own device is tested");
  assert.equal(body.results[0].platform, "ios");
  assert.equal(body.results[0].ok, true);
  assert.ok(body.results[0].endpoint.startsWith("apns:sha256:") && body.results[0].endpoint.endsWith("…"), "the endpoint is display-truncated");

  // The relay saw exactly one send, carrying the DECRYPTED device token.
  assert.equal(relayCalls.length, 1);
  assert.equal(relayCalls[0].body.deviceToken, "test-device-1", "the relay receives the decrypted token, never the ciphertext");
  assert.equal(relayCalls[0].body.collapseId, "test");
});

test("POST /api/push/test reports failures: a relay error → ok:false + 502; a web row with no VAPID keys → 'VAPID keys not configured' with zero wire calls", async () => {
  // iOS device whose relay send fails.
  const ios = await mintSession();
  seedIosSub(ios.userId, "flaky-device");
  relayRespond = () => jsonResponse({ error: "boom" }, 500);
  const iosRes = await callRoute(testPost, pushReq("test", { token: ios.token }));
  assert.equal(iosRes.status, 502, "any device failing flips the overall status to 502");
  const iosBody = (await iosRes.json()) as { results: Array<{ platform: string; ok: boolean }> };
  assert.equal(iosBody.results[0].ok, false);
  assert.equal(relayCalls.length, 1);

  // Web row present but no VAPID keys configured → a "not configured" result and
  // NO network call for the web branch.
  relayCalls.length = 0;
  const web = await mintSession();
  seedWebSub(web.userId, "web-only");
  const webRes = await callRoute(testPost, pushReq("test", { token: web.token }));
  assert.equal(webRes.status, 502);
  const webBody = (await webRes.json()) as { results: Array<{ platform: string; ok: boolean; message?: string }> };
  assert.equal(webBody.results.length, 1);
  assert.equal(webBody.results[0].platform, "web");
  assert.equal(webBody.results[0].ok, false);
  assert.equal(webBody.results[0].message, "VAPID keys not configured");
  assert.equal(relayCalls.length, 0, "the web branch reached no relay (iOS-only host) and no VAPID send");
});

// ── /api/push/announce-update ────────────────────────────────────────────────

test("POST /api/push/announce-update is ADMIN-gated: a plain USER gets 403 and triggers no broadcast (guardrail 6a, withAdmin)", async () => {
  const user = await mintSession({ role: "USER" });
  seedIosSub("anyone", "would-be-target");
  const res = await callRoute(announcePost, pushReq("announce-update", { token: user.token }));
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: "Forbidden" });
  assert.equal(relayCalls.length, 0, "a forbidden caller never reaches the broadcast");
});

test("POST /api/push/announce-update (admin) broadcasts to EVERY iOS device across users and returns {sent, failed}, excluding web rows", async () => {
  const admin = await mintSession({ role: "ADMIN" });
  seedIosSub("user-a", "ios-a");
  seedIosSub("user-b", "ios-b");
  seedWebSub("user-a", "web-excluded"); // platform filter must drop this
  relayRespond = (call) => (call.body.deviceToken === "ios-b" ? jsonResponse({ error: "later" }, 500) : jsonResponse({ ok: true }));

  const res = await callRoute(announcePost, pushReq("announce-update", { token: admin.token }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, sent: 1, failed: 1 });
  assert.equal(relayCalls.length, 2, "both iOS devices were hit; the web row was excluded");
  await new Promise((r) => setImmediate(r));
  const audit = auditRows.at(-1);
  assert.equal(audit?.action, "PUSH_BROADCAST", "a broadcast to every device is audited");
  assert.deepEqual(JSON.parse(String(audit?.details)), { kind: "app-update", sent: 1, failed: 1 });
  assert.deepEqual(
    relayCalls.map((c) => c.body.deviceToken).sort(),
    ["ios-a", "ios-b"],
  );
  for (const c of relayCalls) assert.equal(c.body.collapseId, "app_update");
});

test("POST /api/push/announce-update: the 2-per-hour budget is the SERVER's — a second admin can't double what every device receives", async () => {
  const { refundHit } = await import("../src/lib/rate-limit.ts");
  const drainServerBucket = () => { for (let i = 0; i < 5; i++) refundHit("push-announce-update:server"); };
  drainServerBucket();
  try {
    seedIosSub("user-a", "ios-a");
    const first = await mintSession({ role: "ADMIN" });
    const second = await mintSession({ role: "ADMIN" });
    assert.equal((await callRoute(announcePost, pushReq("announce-update", { token: first.token }))).status, 200);
    assert.equal((await callRoute(announcePost, pushReq("announce-update", { token: second.token }))).status, 200);
    relayCalls.length = 0;
    const third = await callRoute(announcePost, pushReq("announce-update", { token: second.token }));
    assert.equal(third.status, 429, "the server-wide budget is spent, whichever admin asks");
    assert.equal(relayCalls.length, 0);
    const { peekRateLimit } = await import("../src/lib/rate-limit.ts");
    assert.equal(
      peekRateLimit(`push-announce-update:${second.userId}`, 2, 60 * 60 * 1000),
      true,
      "a refusal by the server budget must not also spend the admin's own",
    );
  } finally {
    drainServerBucket();
  }
});

test("POST /api/push/announce-update: a failed device read answers 500 with an error and a [push] log line, not an unhandled throw", async () => {
  const { refundHit } = await import("../src/lib/rate-limit.ts");
  const realFindMany = pushModel.findMany;
  pushModel.findMany = async () => { throw new Error("db down"); };
  try {
    const admin = await mintSession({ role: "ADMIN" });
    const res = await callRoute(announcePost, pushReq("announce-update", { token: admin.token }));
    assert.equal(res.status, 500);
    assert.equal(typeof (await res.json()).error, "string");
    const auditsBefore = auditRows.length;
    assert.ok(errors.some((e) => e.startsWith("[push] update broadcast failed")), errors.join(" | "));
    await new Promise((r) => setImmediate(r));
    assert.equal(auditRows.length, auditsBefore, "nothing was sent, so nothing is audited");
  } finally {
    pushModel.findMany = realFindMany;
    errors.length = 0;
    refundHit("push-announce-update:server");
  }
});

test("POST /api/push/test: a web transport failure is a fixed phrase — the SafeFetchError message names the full endpoint the route truncates everywhere else", async () => {
  const { generateVapidKeys } = await import("../src/lib/web-push.ts");
  const keys = generateVapidKeys();
  settings.set("vapidPublicKey", keys.publicKey);
  settings.set("vapidPrivateKey", keys.privateKey);
  const web = await mintSession();
  // A real P-256 point and auth secret, so the send gets past key validation and
  // reaches the transport — whose only failure here is the scripted fetch throw.
  const row = seedWebSub(web.userId, "unreachable-endpoint-slug-xyz");
  row.p256dh = encryptToken(Buffer.from(createECDH("prime256v1").generateKeys()).toString("base64url"));
  row.auth = encryptToken(Buffer.alloc(16, 7).toString("base64url"));
  const res = await callRoute(testPost, pushReq("test", { token: web.token }));
  assert.equal(res.status, 502);
  const body = (await res.json()) as { results: Array<{ ok: boolean; message?: string }> };
  assert.equal(body.results.length, 1);
  assert.equal(body.results[0].ok, false);
  assert.equal(body.results[0].message, "Could not connect to Web Push");
  assert.ok(!JSON.stringify(body).includes("unreachable-endpoint-slug-xyz"), JSON.stringify(body));
});

test("POST /api/push/test: an internal fault on a web row is a fixed phrase and a log line, never the raw error text", async () => {
  const { generateVapidKeys } = await import("../src/lib/web-push.ts");
  const keys = generateVapidKeys();
  settings.set("vapidPublicKey", keys.publicKey);
  settings.set("vapidPrivateKey", keys.privateKey);
  const web = await mintSession();
  // The stored key material will not decrypt, so the send fails before any
  // transport with an error whose text is the library's own. (Keys that decrypt
  // but are not Web Push keys are a WebPushError with status 0 instead — a
  // refusal, not an internal fault.)
  const bad = seedWebSub(web.userId, "bad-key-slug");
  bad.p256dh = "enc:v1:not-a-real-ciphertext";
  errors.length = 0;
  const res = await callRoute(testPost, pushReq("test", { token: web.token }));
  assert.equal(res.status, 502);
  const body = (await res.json()) as { results: Array<{ ok: boolean; message?: string }> };
  assert.equal(body.results[0].ok, false);
  assert.equal(body.results[0].message, "The test push could not be sent");
  assert.ok(errors.some((e) => e.startsWith("[push] web test send failed")), errors.join(" | "));
});

test("POST /api/push/test: subscription keys this server refuses before any send read as the translated fixed phrase, with no status", async () => {
  const { generateVapidKeys } = await import("../src/lib/web-push.ts");
  const keys = generateVapidKeys();
  settings.set("vapidPublicKey", keys.publicKey);
  settings.set("vapidPrivateKey", keys.privateKey);
  const web = await mintSession();
  // Decrypts fine but is no P-256 point: sendPushNotification refuses it with
  // a WebPushError of status 0 — no push service ever answered.
  seedWebSub(web.userId, "not-a-point");
  const res = await callRoute(testPost, pushReq("test", { token: web.token }));
  const body = (await res.json()) as { results: Array<{ ok: boolean; status?: number; message?: string }> };
  assert.equal(body.results[0].ok, false);
  assert.equal(body.results[0].status, undefined, "no push service status to report");
  assert.equal(body.results[0].message, "The test push could not be sent");
});
