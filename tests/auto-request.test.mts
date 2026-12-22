// Watchlist auto-request (src/lib/auto-request.ts, src/lib/plex-watchlist.ts,
// POST /api/watchlist, /api/cron/sync-plex-watchlists) — guardrail 34b.
//
// What is pinned, and why:
//   1. THE LEDGER IS THE LOOP GUARD. A title the cron already filed is never
//      filed again — even after the request is declined or deleted — and the
//      terminal refusals (blacklisted, already available, …) are never retried.
//      Only quota/access/transient outcomes come back, and only after the
//      backoff. Without this the Plex poll re-requests a declined title every
//      30 minutes forever.
//   2. A WATCHLIST ADD NEVER FAILS BECAUSE OF AUTO-REQUEST. Every refusal
//      (quota, blacklist, already available) and an outright crash of the
//      request path still answer 201 with the item; the outcome rides in an
//      additive `autoRequest` field that is ABSENT whenever auto-request does
//      not apply (no permission, flag off) so the iOS-decoded body is unchanged.
//   3. IT FILES THROUGH THE REQUEST CHOKEPOINT. The created row carries the
//      source note and goes through createMediaRequest (quota, blacklist, the
//      Serializable tx) — no private create path.
//   4. PLEX GUID → TMDB, PAGINATION, METADATA FALLBACK, 401 HANDLING, and the
//      cron's per-user isolation: one user's plex.tv failure is counted and the
//      next user is still processed; a revoked token is deleted.
//   5. THE METADATA CACHE. A friend's GraphQL nodes carry no guid, so every one
//      needs a metadata lookup; the in-process ratingKey cache (positive AND
//      negative results, bounded, TTL'd) makes an unchanged watchlist cost ZERO
//      metadata GETs on the next run. A FAILED lookup is never cached, and a
//      user none of whose titles resolved because of failures reads "error"
//      (not "ok") and degrades the run; a metadata 401 on the admin token still
//      goes to rejectToken and never near an Account delete (guardrail 34b).
//
// Harness: in-memory prisma stubs, a REAL signed session JWT for the watchlist
// route (tests/requests-route.test.mts idiom), a synthetic request scope with a
// recording after() context, dns.lookup stubbed, and a scripted globalThis.fetch.
// No DB, no network.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { AsyncLocalStorage } from "node:async_hooks";
import dns from "node:dns/promises";

(globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage = AsyncLocalStorage;

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
process.env.NEXTAUTH_SECRET = "auto-request-test-secret-0123456789abcdef";
process.env.AUTH_URL = "http://localhost:3000";
process.env.TRUST_PROXY = "true";
process.env.TMDB_READ_TOKEN = "test-tmdb-read-token";
(process.env as Record<string, string | undefined>).NODE_ENV = "test";

const fakeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;
if ((dns as { lookup: unknown }).lookup !== fakeLookup) {
  throw new Error("could not stub dns.lookup — aborting before a real DNS query can leave the process");
}

const warns: string[] = [];
const errors: string[] = [];
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

// ── scripted fetch ───────────────────────────────────────────────────────────
type FetchCall = { url: URL; token: string | null; body: unknown };
const fetchCalls: FetchCall[] = [];
let respond: (url: URL, token: string | null, body: unknown) => Response | Promise<Response> = () => {
  throw new Error("unexpected fetch");
};
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  const headers = new Headers(init?.headers);
  const token = headers.get("x-plex-token");
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
  fetchCalls.push({ url, token, body });
  return respond(url, token, body);
}) as typeof fetch;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

type RunStore = { run<T>(store: unknown, fn: () => T): T };
const cjsRequire = createRequire(import.meta.url);
const { workAsyncStorage } = cjsRequire("next/dist/server/app-render/work-async-storage.external.js") as { workAsyncStorage: RunStore };
const { workUnitAsyncStorage } = cjsRequire("next/dist/server/app-render/work-unit-async-storage.external.js") as { workUnitAsyncStorage: RunStore };
const { RequestCookies } = cjsRequire("next/dist/server/web/spec-extension/cookies.js") as { RequestCookies: new (h: Headers) => unknown };
const { RequestCookiesAdapter } = cjsRequire("next/dist/server/web/spec-extension/adapters/request-cookies.js") as { RequestCookiesAdapter: { seal(c: unknown): unknown } };
const { HeadersAdapter } = cjsRequire("next/dist/server/web/spec-extension/adapters/headers.js") as { HeadersAdapter: { seal(h: Headers): unknown } };

const { NextRequest } = await import("next/server");
const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel, shadowPrismaClientMethod } = await import("./_helpers.mts");
const { signSessionJwt } = await import("../src/lib/session-jwt.ts");
const { getSessionCookieName } = await import("../src/lib/session-cookie.ts");
const { invalidateFeatureFlagCache } = await import("../src/lib/features.ts");
const { invalidateBlacklistCache } = await import("../src/lib/blacklist.ts");
const { Permission } = await import("../src/lib/permissions.ts");
const { resetLogDedup } = await import("../src/lib/log-dedup.ts");

// ── op log ───────────────────────────────────────────────────────────────────
type Op = { op: string; args?: unknown };
const ops: Op[] = [];
const rec = (op: string, args?: unknown) => { ops.push({ op, args }); };
const opsOf = (name: string) => ops.filter((o) => o.op === name);

// ── users + sessions ─────────────────────────────────────────────────────────
type DbUser = {
  id: string;
  role: string;
  permissions: bigint;
  name: string | null;
  email: string;
  mediaServer: string | null;
  sessionsRevokedAt: Date | null;
  passwordChangedAt: Date | null;
  deactivatedAt: Date | null;
  purgedAt: Date | null;
  notificationEmail: string | null;
  discordId: string | null;
  movieQuotaLimit: number | null;
  movieQuotaDays: number | null;
  tvQuotaLimit: number | null;
  tvQuotaDays: number | null;
  maxContentRating: string | null;
  instanceGrants: unknown;
  plexWatchlistAutoRequest: boolean;
  plexWatchlistOptInAt: Date | null;
  plexUserId: string | null;
};
// Evaluates the handful of `where` shapes the cron issues (token-path candidates,
// friend resolution, server-path eligibility). An unknown key fails loudly.
function matchesUserWhere(u: DbUser, where: Record<string, unknown> = {}): boolean {
  for (const [k, v] of Object.entries(where)) {
    if (k === "accounts") { if (!plexTokens.has(u.id)) return false; continue; }
    if (k === "id") { if (typeof v === "string" ? v !== u.id : !(v as { in: string[] }).in.includes(u.id)) return false; continue; }
    if (k === "plexUserId") { if (!u.plexUserId || !(v as { in: string[] }).in.includes(u.plexUserId)) return false; continue; }
    if (k === "deactivatedAt" || k === "purgedAt") { if (u[k] !== null) return false; continue; }
    if (k === "plexWatchlistAutoRequest") { if (u.plexWatchlistAutoRequest !== v) return false; continue; }
    if (k === "plexWatchlistOptInAt") { if (u.plexWatchlistOptInAt === null) return false; continue; }
    throw new Error(`user.findMany stub: unhandled where key ${k}`);
  }
  return true;
}
const users = new Map<string, DbUser>();
// Set to make the per-user re-read before filing fail.
let userReadFails = false;
const sessionRows = new Set<string>();
shadowPrismaModel(prisma, "authSession", {
  findUnique: async (args: { where: { sessionId: string } }) =>
    sessionRows.has(args.where.sessionId) ? { id: `row-${args.where.sessionId}`, sessionId: args.where.sessionId } : null,
  update: async () => ({}),
});
shadowPrismaModel(prisma, "user", {
  findUnique: async (args: { where: { id: string } }) => {
    const u = users.get(args.where.id);
    return u ? { ...u } : null;
  },
  findFirst: async (args: { where?: Record<string, unknown> }) => {
    rec("user.findFirst", args.where);
    if (userReadFails) throw new Error("user read failed");
    const u = [...users.values()].find((x) => matchesUserWhere(x, args.where));
    return u ? { ...u } : null;
  },
  findMany: async (args: { where?: Record<string, unknown> }) => {
    rec("user.findMany", args.where);
    return [...users.values()].filter((u) => matchesUserWhere(u, args.where)).map((u) => ({ ...u }));
  },
  update: async () => ({}),
});

let seq = 0;
function addUser(over: Partial<DbUser> = {}): DbUser {
  seq++;
  const u: DbUser = {
    id: `user-${seq}`,
    role: "USER",
    permissions: Permission.REQUEST | Permission.REQUEST_MOVIE | Permission.REQUEST_TV | Permission.AUTO_REQUEST,
    name: `User ${seq}`,
    email: `user-${seq}@example.com`,
    mediaServer: null,
    sessionsRevokedAt: null,
    passwordChangedAt: null,
    deactivatedAt: null,
    purgedAt: null,
    notificationEmail: null,
    discordId: null,
    movieQuotaLimit: null,
    movieQuotaDays: null,
    tvQuotaLimit: null,
    tvQuotaDays: null,
    maxContentRating: null,
    instanceGrants: null,
    plexWatchlistAutoRequest: true,
    plexWatchlistOptInAt: null,
    plexUserId: `plex-${seq}`,
    ...over,
  };
  users.set(u.id, u);
  return u;
}
async function tokenFor(u: DbUser): Promise<string> {
  const sessionId = `sess-${u.id}`;
  sessionRows.add(sessionId);
  const iat = Math.floor(Date.now() / 1000);
  return signSessionJwt(
    { id: u.id, role: u.role, permissions: u.permissions.toString(), provider: "credentials", sessionId, expiresAt: iat + 86_400 },
    { expiresInSeconds: 7_200, iat },
  );
}

// ── settings (feature flag, quota, …) ───────────────────────────────────────
const settings = new Map<string, string>();
let statusWriteFails = false;
shadowPrismaModel(prisma, "setting", {
  findUnique: async (args: { where: { key: string } }) => {
    const v = settings.get(args.where.key);
    return v === undefined ? null : { key: args.where.key, value: v };
  },
  findMany: async (args: { where?: { key?: { in?: string[]; startsWith?: string } } } = {}) => {
    const all = [...settings.entries()].map(([key, value]) => ({ key, value }));
    const k = args.where?.key;
    if (k?.in) return all.filter((r) => k.in!.includes(r.key));
    if (k?.startsWith) return all.filter((r) => r.key.startsWith(k.startsWith!));
    return all;
  },
  upsert: async (args: { where: { key: string }; create: { value: string } }) => {
    rec("setting.upsert", args);
    if (statusWriteFails && args.where.key === "plexWatchlistServerStatus") throw new Error("db write failed");
    settings.set(args.where.key, args.create.value);
    return {};
  },
});
const FLAG = "feature.behavior.watchlistAutoRequest";

// ── plex MediaServerUser rows (server-path friend resolution) ───────────────
type MsuRow = { source: string; sourceUserId: string; userId: string | null; manualUserLink: boolean };
let msuRows: MsuRow[] = [];
shadowPrismaModel(prisma, "mediaServerUser", {
  findMany: async (args: { where: { source: string; sourceUserId: { in: string[] } } }) =>
    msuRows.filter((r) => r.source === args.where.source && args.where.sourceUserId.in.includes(r.sourceUserId)),
});

// ── stored Plex tokens (Account rows) ───────────────────────────────────────
const plexTokens = new Map<string, string>();
// Trakt grants (src/lib/trakt-user.ts) — the Trakt cron files through the same
// fileAutoRequestTitles body, so its end-to-end filing is pinned here, beside Plex's.
type TraktAccount = { id: string; access_token: string; refresh_token: string; expires_at: number };
const traktAccounts = new Map<string, TraktAccount>();
shadowPrismaModel(prisma, "account", {
  findFirst: async (args: { where: { userId: string; provider: string } }) => {
    if (args.where.provider === "trakt") {
      const a = traktAccounts.get(args.where.userId);
      return a ? { ...a } : null;
    }
    const t = plexTokens.get(args.where.userId);
    return args.where.provider === "plex" && t ? { id: `acct-${args.where.userId}`, access_token: t } : null;
  },
  // The 401 branch's locked re-read: the decrypted token(s) the user holds now.
  findMany: async (args: { where: { userId: string; provider: string } }) => {
    const t = plexTokens.get(args.where.userId);
    return args.where.provider === "plex" && t ? [{ id: `acct-${args.where.userId}`, access_token: t }] : [];
  },
  deleteMany: async (args: { where: { userId: string; provider: string; id?: { in: string[] } } }) => {
    rec("account.deleteMany", args.where);
    if (args.where.id && !args.where.id.in.includes(`acct-${args.where.userId}`)) return { count: 0 };
    plexTokens.delete(args.where.userId);
    return { count: 1 };
  },
  upsert: async (args: unknown) => { rec("account.upsert", args); return {}; },
});
// Raw statements inside a transaction: the capture's locked opt-in re-read
// (answered from the user map, after `beforeOptInLock` runs) and the 401
// branch's row lock.
let beforeOptInLock: (() => void) | null = null;
const txQueryRaw = async (strings: TemplateStringsArray, ...values: unknown[]) => {
  const sql = strings.join("?");
  rec("tx.$queryRaw", sql);
  if (sql.includes('FROM "User"')) {
    beforeOptInLock?.();
    const u = users.get(values[0] as string);
    return u ? [{ optedIn: u.plexWatchlistAutoRequest }] : [];
  }
  return [];
};

// ── Trakt connections ───────────────────────────────────────────────────────
type TraktConn = { watchlistAutoRequest: boolean; historySeeds: boolean; historyActivityAt: Date | null; historyImportedAt: Date | null };
const traktConns = new Map<string, TraktConn>();
shadowPrismaModel(prisma, "traktConnection", {
  findMany: async () =>
    [...traktConns.entries()]
      .filter(([userId]) => {
        const u = users.get(userId);
        return u && !u.deactivatedAt && !u.purgedAt && traktAccounts.has(userId);
      })
      .map(([userId, c]) => ({ userId, ...c, user: { ...users.get(userId)! } })),
  // The pre-filing re-read: the user's connection while they are still active.
  findFirst: async (args: { where: { userId: string; user?: { deactivatedAt?: null; purgedAt?: null } } }) => {
    const c = traktConns.get(args.where.userId);
    const u = users.get(args.where.userId);
    // Only the filter the query sends is applied, so dropping it shows.
    const f = args.where.user;
    const active = !!u && !(f?.deactivatedAt === null && u.deactivatedAt) && !(f?.purgedAt === null && u.purgedAt);
    return c && u && active ? { ...c, user: { ...u } } : null;
  },
  updateMany: async (args: unknown) => { rec("traktConnection.updateMany", args); return { count: 1 }; },
});

// ── the ledger ───────────────────────────────────────────────────────────────
type LedgerRow = { userId: string; tmdbId: number; mediaType: string; source: string; outcome: string; requestId: string | null; attempts: number; updatedAt: Date };
const ledger = new Map<string, LedgerRow>();
const lkey = (userId: string, tmdbId: number, mediaType: string) => `${userId}|${mediaType}|${tmdbId}`;
let ledgerWriteFails = false;
shadowPrismaModel(prisma, "autoRequestLedger", {
  findMany: async (args: { where: { userId: string; tmdbId: { in: number[] } } }) =>
    [...ledger.values()].filter((r) => r.userId === args.where.userId && args.where.tmdbId.in.includes(r.tmdbId)),
  upsert: async (args: {
    where: { userId_tmdbId_mediaType: { userId: string; tmdbId: number; mediaType: string } };
    create: Omit<LedgerRow, "attempts" | "updatedAt">;
    update: { source: string; outcome: string; requestId: string | null };
  }) => {
    rec("autoRequestLedger.upsert", args);
    if (ledgerWriteFails) throw new Error("ledger write failed");
    const w = args.where.userId_tmdbId_mediaType;
    const key = lkey(w.userId, w.tmdbId, w.mediaType);
    const prior = ledger.get(key);
    ledger.set(key, prior
      ? { ...prior, ...args.update, attempts: prior.attempts + 1, updatedAt: new Date() }
      : { ...args.create, attempts: 1, updatedAt: new Date() });
    return {};
  },
});

// ── the request chokepoint's tables ──────────────────────────────────────────
let reqSeq = 0;
let requestCount = 0; // what the quota count reads
let existingRequest: Record<string, unknown> | null = null;
let createThrows: Error | null = null;
const mediaRequestModel = {
  findFirst: async (args: { where: Record<string, unknown> }) => {
    rec("mediaRequest.findFirst", args);
    if (args.where?.permanentlyDeclined === true) return existingRequest?.permanentlyDeclined ? existingRequest : null;
    if ("requestedBy" in (args.where ?? {})) return existingRequest;
    return null;
  },
  count: async () => requestCount,
  create: async (args: { data: Record<string, unknown> }) => {
    rec("mediaRequest.create", args);
    if (createThrows) throw createThrows;
    return { id: `req-${++reqSeq}`, createdAt: new Date(), updatedAt: new Date(), status: "PENDING", ...args.data };
  },
  deleteMany: async () => ({ count: 1 }),
  updateMany: async () => ({ count: 1 }),
};
shadowPrismaModel(prisma, "mediaRequest", mediaRequestModel);
shadowPrismaClientMethod(prisma, "$transaction", async (arg: unknown) => {
  if (Array.isArray(arg)) return Promise.all(arg);
  return (arg as (tx: unknown) => Promise<unknown>)({
    mediaRequest: mediaRequestModel,
    requestComment: { findMany: async () => [] },
    account: (prisma as unknown as { account: unknown }).account,
    $queryRaw: txQueryRaw,
  });
});
shadowPrismaModel(prisma, "tmdbMediaCore", {
  findUnique: async (args: { where: Record<string, unknown> }) => ({ title: `Title ${JSON.stringify(args.where)}`, posterPath: null, releaseYear: "2000" }),
});
shadowPrismaModel(prisma, "tmdbCache", { findUnique: async () => null, upsert: async () => ({}), deleteMany: async () => ({ count: 0 }) });
let blacklisted: Array<{ tmdbId: number; mediaType: string }> = [];
shadowPrismaModel(prisma, "blacklistItem", { findMany: async () => blacklisted });
let inPlex = false;
shadowPrismaModel(prisma, "plexLibraryItem", { findFirst: async () => (inPlex ? { tmdbId: 1 } : null) });
shadowPrismaModel(prisma, "jellyfinLibraryItem", { findFirst: async () => null });
shadowPrismaModel(prisma, "radarrAvailableItem", { findUnique: async () => null });
shadowPrismaModel(prisma, "sonarrAvailableItem", { findUnique: async () => null });
shadowPrismaModel(prisma, "deletionVote", { deleteMany: () => Promise.resolve({ count: 0 }) });
shadowPrismaModel(prisma, "pushSubscription", { findMany: async () => [] });
shadowPrismaModel(prisma, "auditLog", { create: async (args: unknown) => { rec("auditLog.create", args); return {}; } });

// ── watchlist table ──────────────────────────────────────────────────────────
let watchlistConflict = false;
shadowPrismaModel(prisma, "watchlistItem", {
  count: async () => 0,
  create: async (args: { data: Record<string, unknown> }) => {
    rec("watchlistItem.create", args);
    if (watchlistConflict) {
      const { Prisma } = await import("@/generated/prisma");
      throw new Prisma.PrismaClientKnownRequestError("dup", { code: "P2002", clientVersion: "0.0.0-test" });
    }
    const { tmdbId, mediaType, title, posterPath } = args.data;
    return { tmdbId, mediaType, title, posterPath, createdAt: new Date("2026-10-01T00:00:00Z") };
  },
});

// Modules under test — imported after every stub is in place.
const { POST: postWatchlist } = await import("../src/app/api/watchlist/route.ts");
const autoRequest = await import("../src/lib/auto-request.ts");
const plexWatchlist = await import("../src/lib/plex-watchlist.ts");
const traktUser = await import("../src/lib/trakt-user.ts");

const afterTasks: unknown[] = [];
function inScope<T>(fn: () => Promise<T>): Promise<T> {
  const workStore = {
    route: "/auto-request.test", forceStatic: false, dynamicShouldError: false,
    afterContext: { after: (task: unknown) => { afterTasks.push(task); } },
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

async function addToWatchlist(u: DbUser, tmdbId = 603, mediaType = "MOVIE"): Promise<Response> {
  const token = await tokenFor(u);
  const req = new NextRequest("http://localhost:3000/api/watchlist", {
    method: "POST",
    headers: { cookie: `${getSessionCookieName()}=${token}`, "content-type": "application/json" },
    body: JSON.stringify({ tmdbId, mediaType }),
  });
  return inScope(() => postWatchlist(req, undefined));
}

beforeEach(() => {
  userReadFails = false;
  ops.length = 0;
  fetchCalls.length = 0;
  warns.length = 0;
  errors.length = 0;
  afterTasks.length = 0;
  settings.clear();
  ledger.clear();
  plexTokens.clear();
  traktAccounts.clear();
  traktConns.clear();
  users.clear();
  requestCount = 0;
  existingRequest = null;
  createThrows = null;
  blacklisted = [];
  inPlex = false;
  watchlistConflict = false;
  ledgerWriteFails = false;
  statusWriteFails = false;
  msuRows = [];
  resetLogDedup();
  plexWatchlist.__resetPlexMetadataCacheForTests();
  invalidateFeatureFlagCache();
  invalidateBlacklistCache();
  respond = () => { throw new Error("unexpected fetch"); };
});

// ═══ the retry rule (pure) ═══════════════════════════════════════════════════

test("ledger rule: no row ⇒ attempt; a filed request and the terminal refusals are NEVER retried, however old", () => {
  const ancient = new Date(Date.now() - 365 * 86_400_000);
  assert.equal(autoRequest.shouldAttemptAutoRequest(null), true);
  assert.equal(autoRequest.shouldAttemptAutoRequest(undefined), true);
  for (const outcome of ["requested", "already-available", "already-requested", "blacklisted", "permanently-declined", "rating-cap"]) {
    assert.equal(
      autoRequest.shouldAttemptAutoRequest({ outcome, updatedAt: ancient }),
      false,
      `${outcome} must be terminal — a declined/deleted request re-filed every poll is the loop the ledger exists to stop`,
    );
  }
  assert.equal(autoRequest.shouldAttemptAutoRequest({ outcome: "from-a-newer-build", updatedAt: ancient }), false, "unknown outcomes are terminal");
});

test("ledger rule: quota/access/transient outcomes are retried, but only once the backoff has passed", () => {
  const now = Date.now();
  const fresh = new Date(now - 60_000);
  const stale = new Date(now - autoRequest.AUTO_REQUEST_RETRY_AFTER_MS);
  for (const outcome of ["quota", "forbidden", "instance-unavailable", "discord-link-required", "tmdb-unverified", "arr-unreachable", "maintenance", "rate-limited", "error"]) {
    assert.equal(autoRequest.shouldAttemptAutoRequest({ outcome, updatedAt: fresh }, now), false, `${outcome} inside the backoff`);
    assert.equal(autoRequest.shouldAttemptAutoRequest({ outcome, updatedAt: stale }, now), true, `${outcome} after the backoff`);
  }
});

// ═══ Plex guid → TMDB (pure) ═════════════════════════════════════════════════

test("tmdbIdFromPlexGuids picks the tmdb:// entry and rejects junk", () => {
  const { tmdbIdFromPlexGuids } = plexWatchlist;
  assert.equal(tmdbIdFromPlexGuids([{ id: "imdb://tt0133093" }, { id: "tmdb://603" }, { id: "tvdb://169" }]), 603);
  assert.equal(tmdbIdFromPlexGuids([{ id: "imdb://tt0133093" }, { id: "tvdb://169" }]), null);
  assert.equal(tmdbIdFromPlexGuids([{ id: "tmdb://0" }]), null);
  assert.equal(tmdbIdFromPlexGuids([{ id: "tmdb://abc" }, { id: "tmdb://12x" }, { id: "xtmdb://5" }]), null);
  assert.equal(tmdbIdFromPlexGuids([{ id: 603 }, null, "tmdb://603"]), null);
  assert.equal(tmdbIdFromPlexGuids(undefined), null);
  assert.equal(tmdbIdFromPlexGuids("tmdb://603"), null);
});

test("parseWatchlistEntry maps movie/show, refuses other types and unsafe ratingKeys", () => {
  const { parseWatchlistEntry } = plexWatchlist;
  assert.deepEqual(
    parseWatchlistEntry({ ratingKey: "5d776825880197001ec967c8", type: "movie", title: "The Matrix", Guid: [{ id: "tmdb://603" }] }),
    { ratingKey: "5d776825880197001ec967c8", title: "The Matrix", mediaType: "MOVIE", tmdbId: 603 },
  );
  assert.equal(parseWatchlistEntry({ ratingKey: "abc", type: "show", title: "X" })?.mediaType, "TV");
  assert.equal(parseWatchlistEntry({ ratingKey: "abc", type: "show", title: "X" })?.tmdbId, null);
  assert.equal(parseWatchlistEntry({ ratingKey: "abc", type: "episode" }), null);
  assert.equal(parseWatchlistEntry({ ratingKey: "../../admin", type: "movie" }), null, "a path-traversing key is never interpolated");
  assert.equal(parseWatchlistEntry({ type: "movie" }), null);
});

// ═══ the plex.tv client ═══════════════════════════════════════════════════════

test("fetchPlexWatchlist pages the list, sends the USER's token, and resolves guid-less entries via metadata", async () => {
  respond = (url) => {
    if (url.hostname === "discover.provider.plex.tv" && url.pathname === "/library/sections/watchlist/all") {
      const start = Number(url.searchParams.get("X-Plex-Container-Start"));
      if (start === 0) {
        const page = Array.from({ length: 50 }, (_, i) => ({ ratingKey: `k${i}`, type: "movie", title: `M${i}`, Guid: [{ id: `tmdb://${1000 + i}` }] }));
        return json({ MediaContainer: { totalSize: 52, Metadata: page } });
      }
      return json({ MediaContainer: { totalSize: 52, Metadata: [
        { ratingKey: "nog", type: "show", title: "No guid" },
        { ratingKey: "s1", type: "season", title: "Season" },
      ] } });
    }
    if (url.hostname === "metadata.provider.plex.tv" && url.pathname === "/library/metadata/nog") {
      return json({ MediaContainer: { Metadata: [{ Guid: [{ id: "tvdb://1" }, { id: "tmdb://1399" }] }] } });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const items = await plexWatchlist.fetchPlexWatchlist("user-plex-token");
  assert.equal(items.length, 51, "50 movies + the show; the season is skipped");
  assert.deepEqual(items.at(-1), { ratingKey: "nog", title: "No guid", mediaType: "TV", tmdbId: 1399 });
  assert.equal(fetchCalls.filter((c) => c.url.hostname === "discover.provider.plex.tv").length, 2);
  assert.equal(fetchCalls.filter((c) => c.url.hostname === "metadata.provider.plex.tv").length, 1, "only the guid-less entry costs a lookup");
  assert.ok(fetchCalls.every((c) => c.token === "user-plex-token"));
  assert.ok(fetchCalls.every((c) => (plexWatchlist.PLEX_WATCHLIST_HOSTS as readonly string[]).includes(c.url.hostname)));
});

test("fetchPlexWatchlist: a 401 is a revoked token (PlexTokenRevokedError), any other failure a plain error", async () => {
  respond = () => json({}, 401);
  await assert.rejects(plexWatchlist.fetchPlexWatchlist("t"), plexWatchlist.PlexTokenRevokedError);
  respond = () => json({}, 503);
  await assert.rejects(plexWatchlist.fetchPlexWatchlist("t"), (err: unknown) => !(err instanceof plexWatchlist.PlexTokenRevokedError));
});

// ═══ in-app: POST /api/watchlist ═════════════════════════════════════════════

test("no AUTO_REQUEST bit ⇒ the response is the bare item (no autoRequest key) and nothing is requested", async () => {
  settings.set(FLAG, "true");
  const u = addUser({ permissions: Permission.REQUEST });
  const res = await addToWatchlist(u);
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.equal("autoRequest" in body, false, "the iOS-decoded body must be unchanged");
  assert.equal(opsOf("mediaRequest.create").length, 0);
  assert.equal(opsOf("autoRequestLedger.upsert").length, 0);
});

test("feature flag off ⇒ the response is the bare item, even with the permission", async () => {
  const u = addUser();
  const res = await addToWatchlist(u);
  assert.equal(res.status, 201);
  assert.equal("autoRequest" in (await res.json()), false);
  assert.equal(opsOf("mediaRequest.create").length, 0);
});

test("success: the add files a PENDING request through the chokepoint with the source note, records the ledger and audits REQUEST_AUTO", async () => {
  settings.set(FLAG, "true");
  const u = addUser();
  const res = await addToWatchlist(u, 603, "MOVIE");
  assert.equal(res.status, 201);
  const body = await res.json() as { tmdbId: number; autoRequest: { outcome: string; requested: boolean; status: string } };
  assert.equal(body.tmdbId, 603);
  assert.equal(body.autoRequest.outcome, "requested");
  assert.equal(body.autoRequest.requested, true);
  assert.equal(body.autoRequest.status, "PENDING");
  const created = (opsOf("mediaRequest.create")[0].args as { data: Record<string, unknown> }).data;
  assert.equal(created.requestedBy, u.id);
  assert.equal(created.note, "Auto-requested from watchlist");
  assert.equal(ledger.get(lkey(u.id, 603, "MOVIE"))?.outcome, "requested");
  assert.equal(ledger.get(lkey(u.id, 603, "MOVIE"))?.source, "watchlist");
  await new Promise((r) => setImmediate(r));
  const audit = opsOf("auditLog.create").map((o) => (o.args as { data: { action: string } }).data.action);
  assert.deepEqual(audit, ["REQUEST_AUTO"]);
});

test("the type-specific bit only covers its type: AUTO_REQUEST_MOVIE auto-requests a movie, not a show", async () => {
  settings.set(FLAG, "true");
  const u = addUser({ permissions: Permission.REQUEST | Permission.AUTO_REQUEST_MOVIE });
  const tv = await addToWatchlist(u, 1399, "TV");
  assert.equal("autoRequest" in (await tv.json()), false);
  const movie = await addToWatchlist(u, 603, "MOVIE");
  assert.equal((await movie.json()).autoRequest.outcome, "requested");
});

for (const [name, arrange, outcome] of [
  ["quota hit", () => { users.forEach((u) => { u.movieQuotaLimit = 1; u.movieQuotaDays = 7; }); requestCount = 1; }, "quota"],
  ["blacklisted title", () => { blacklisted = [{ tmdbId: 603, mediaType: "MOVIE" }]; }, "blacklisted"],
  ["already available", () => { inPlex = true; }, "already-available"],
  ["already requested", () => { existingRequest = { id: "r0", status: "PENDING", permanentlyDeclined: false }; }, "already-requested"],
  ["request path crashes", () => { createThrows = new Error("connection reset"); }, "error"],
] as const) {
  test(`skip reason "${name}" never fails the watchlist add: 201 + item + autoRequest.outcome=${outcome}`, async () => {
    settings.set(FLAG, "true");
    const u = addUser();
    arrange();
    const res = await addToWatchlist(u, 603, "MOVIE");
    assert.equal(res.status, 201);
    const body = await res.json() as { tmdbId: number; title: string; autoRequest: { outcome: string; requested: boolean } };
    assert.equal(body.tmdbId, 603, "the watchlist item is still in the body");
    assert.equal(body.autoRequest.outcome, outcome);
    assert.equal(body.autoRequest.requested, false);
    assert.equal(opsOf("watchlistItem.create").length, 1);
    assert.equal(ledger.get(lkey(u.id, 603, "MOVIE"))?.outcome, outcome, "the outcome is recorded so the cron won't repeat it");
  });
}

test("a failing ledger write never fails the add or the request", async () => {
  settings.set(FLAG, "true");
  ledgerWriteFails = true;
  const u = addUser();
  const res = await addToWatchlist(u);
  assert.equal(res.status, 201);
  assert.equal((await res.json()).autoRequest.outcome, "requested");
  assert.ok(errors.some((e) => e.includes("[auto-request] ledger write")));
});

test("already on the watchlist ⇒ 409, and no auto-request is attempted", async () => {
  settings.set(FLAG, "true");
  watchlistConflict = true;
  const u = addUser();
  const res = await addToWatchlist(u);
  assert.equal(res.status, 409);
  assert.equal(opsOf("mediaRequest.create").length, 0);
});

// ═══ the Plex watchlist cron body ═════════════════════════════════════════════

function plexWatchlistResponder(lists: Record<string, Array<{ ratingKey: string; type: string; tmdb: number }>>, failing = new Set<string>(), revoked = new Set<string>()) {
  return (url: URL, token: string | null): Response => {
    if (url.hostname !== "discover.provider.plex.tv") throw new Error(`unexpected fetch ${url}`);
    if (token && revoked.has(token)) return json({}, 401);
    if (token && failing.has(token)) return json({}, 500);
    const list = (token && lists[token]) || [];
    return json({ MediaContainer: { totalSize: list.length, Metadata: list.map((i) => ({ ratingKey: i.ratingKey, type: i.type, title: i.ratingKey, Guid: [{ id: `tmdb://${i.tmdb}` }] })) } });
  };
}

test("cron: feature flag off ⇒ skipped, no user is read and no plex.tv call is made", async () => {
  const r = await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(r.skipped, "disabled");
  assert.equal(opsOf("user.findMany").length, 0);
  assert.equal(fetchCalls.length, 0);
});

test("cron: files new watchlist titles; the ledger stops every re-request on the next run — even once the request is gone", async () => {
  settings.set(FLAG, "true");
  const u = addUser();
  plexTokens.set(u.id, "tok-a");
  respond = plexWatchlistResponder({ "tok-a": [{ ratingKey: "a", type: "movie", tmdb: 603 }, { ratingKey: "b", type: "show", tmdb: 1399 }] });

  const first = await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(first.requested, 2);
  assert.equal(opsOf("mediaRequest.create").length, 2);
  const notes = opsOf("mediaRequest.create").map((o) => (o.args as { data: { note: string } }).data.note);
  assert.deepEqual(notes, ["Auto-requested from Plex watchlist", "Auto-requested from Plex watchlist"]);

  // The admin declines/deletes both requests; the titles stay on the Plex list.
  // Months pass — no backoff applies to a filed request.
  existingRequest = null;
  for (const row of ledger.values()) row.updatedAt = new Date(Date.now() - 365 * 86_400_000);
  ops.length = 0;
  const second = await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(second.requested, 0);
  assert.equal(second.alreadyHandled, 2);
  assert.equal(opsOf("mediaRequest.create").length, 0, "a filed title is never re-filed");
});

test("a title an admin removed: the cron never files it again on its own, but adding it to the Summonarr watchlist does", async () => {
  settings.set(FLAG, "true");
  const u = addUser();
  plexTokens.set(u.id, "tok-a");
  respond = plexWatchlistResponder({ "tok-a": [{ ratingKey: "a", type: "movie", tmdb: 603 }] });
  existingRequest = { id: "req-removed", status: "AVAILABLE", permanentlyDeclined: false, cleanedUpAt: new Date() };
  const run = await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(run.requested, 0);
  assert.equal(opsOf("mediaRequest.create").length, 0, "nobody asked for it back");
  assert.equal(ledger.get(lkey(u.id, 603, "MOVIE"))?.outcome, "already-requested");

  const res = await addToWatchlist(u, 603, "MOVIE");
  assert.equal((await res.json()).autoRequest.outcome, "requested");
  assert.equal(opsOf("mediaRequest.create").length, 1);
});

test("trakt cron: files new Trakt watchlist titles through the chokepoint as trakt-watchlist — and the SHARED ledger never re-files a title the Plex cron already filed", async () => {
  settings.set(FLAG, "true");
  settings.set("feature.page.forYou", "false");
  settings.set("traktClientId", "trakt-client");
  settings.set("traktClientSecret", "trakt-secret");
  const u = addUser();
  traktAccounts.set(u.id, { id: `trakt-${u.id}`, access_token: "trakt-tok", refresh_token: "trakt-ref", expires_at: Math.floor(Date.now() / 1000) + 86_400 });
  traktConns.set(u.id, { watchlistAutoRequest: true, historySeeds: false, historyActivityAt: null, historyImportedAt: null });
  // The Plex cron filed The Matrix last week; it is on the Trakt watchlist too.
  ledger.set(lkey(u.id, 603, "MOVIE"), {
    userId: u.id, tmdbId: 603, mediaType: "MOVIE", source: "plex-watchlist", outcome: "requested", requestId: "req-plex", attempts: 1, updatedAt: new Date(),
  });
  respond = (url) => {
    if (url.hostname !== "api.trakt.tv") throw new Error(`unexpected fetch ${url}`);
    if (url.pathname === "/sync/watchlist/movies/added/desc") {
      return json([{ type: "movie", movie: { title: "The Matrix", ids: { tmdb: 603 } } }, { type: "movie", movie: { title: "Tron", ids: { tmdb: 20526 } } }]);
    }
    if (url.pathname === "/sync/watchlist/shows/added/desc") return json([{ type: "show", show: { title: "Dark", ids: { tmdb: 70523 } } }]);
    throw new Error(`unexpected trakt path ${url.pathname}`);
  };

  const first = await inScope(() => traktUser.syncTraktUsers());
  assert.equal(first.requested, 2);
  assert.equal(first.alreadyHandled, 1, "603 was filed from Plex — never again from Trakt");
  const notes = opsOf("mediaRequest.create").map((o) => (o.args as { data: { note: string } }).data.note);
  assert.deepEqual(notes, ["Auto-requested from Trakt watchlist", "Auto-requested from Trakt watchlist"]);
  assert.equal(ledger.get(lkey(u.id, 20526, "MOVIE"))!.source, "trakt-watchlist");
  assert.equal(ledger.get(lkey(u.id, 70523, "TV"))!.source, "trakt-watchlist");

  ops.length = 0;
  const second = await inScope(() => traktUser.syncTraktUsers());
  assert.equal(second.requested, 0);
  assert.equal(second.alreadyHandled, 3);
  assert.equal(opsOf("mediaRequest.create").length, 0, "a filed title is never re-filed");
});

test("cron: a quota-blocked title waits out the backoff, then is retried and filed", async () => {
  settings.set(FLAG, "true");
  const u = addUser({ movieQuotaLimit: 1, movieQuotaDays: 7 });
  plexTokens.set(u.id, "tok-q");
  respond = plexWatchlistResponder({ "tok-q": [{ ratingKey: "a", type: "movie", tmdb: 603 }] });
  requestCount = 1;
  await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(ledger.get(lkey(u.id, 603, "MOVIE"))?.outcome, "quota");

  requestCount = 0; // the quota window rolled over…
  ops.length = 0;
  await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(opsOf("mediaRequest.create").length, 0, "…but not before the backoff");

  ledger.get(lkey(u.id, 603, "MOVIE"))!.updatedAt = new Date(Date.now() - autoRequest.AUTO_REQUEST_RETRY_AFTER_MS - 1);
  await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(opsOf("mediaRequest.create").length, 1);
  assert.equal(ledger.get(lkey(u.id, 603, "MOVIE"))?.outcome, "requested");
  assert.equal(ledger.get(lkey(u.id, 603, "MOVIE"))?.attempts, 2);
});

test("cron: per-user isolation — one user's plex.tv failure is counted and the next user is still processed", async () => {
  settings.set(FLAG, "true");
  const broken = addUser();
  const healthy = addUser();
  plexTokens.set(broken.id, "tok-broken");
  plexTokens.set(healthy.id, "tok-ok");
  respond = plexWatchlistResponder({ "tok-ok": [{ ratingKey: "a", type: "movie", tmdb: 603 }] }, new Set(["tok-broken"]));
  const r = await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(r.users, 2);
  assert.equal(r.errors, 1);
  assert.equal(r.requested, 1);
  const created = opsOf("mediaRequest.create").map((o) => (o.args as { data: { requestedBy: string } }).data.requestedBy);
  assert.deepEqual(created, [healthy.id]);
  assert.ok(errors.some((e) => e.includes(`[plex-watchlist] sync failed for user ${broken.id}`)));
});

test("cron: a revoked token (401) is deleted, not counted as a run error, and the other users still run", async () => {
  settings.set(FLAG, "true");
  const revoked = addUser();
  const ok = addUser();
  plexTokens.set(revoked.id, "tok-revoked");
  plexTokens.set(ok.id, "tok-ok");
  respond = plexWatchlistResponder({ "tok-ok": [{ ratingKey: "a", type: "movie", tmdb: 603 }] }, new Set(), new Set(["tok-revoked"]));
  const r = await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(r.tokensRevoked, 1);
  assert.equal(r.errors, 0);
  assert.equal(r.requested, 1);
  assert.deepEqual(opsOf("account.deleteMany").map((o) => o.args), [{ id: { in: [`acct-${revoked.id}`] }, userId: revoked.id, provider: "plex" }]);
  assert.equal(plexTokens.has(revoked.id), false);
});

test("cron: a 401 removes only the token plex.tv refused — a fresh one stored by a sign-in during the run is kept", async () => {
  settings.set(FLAG, "true");
  const u = addUser();
  plexTokens.set(u.id, "tok-old");
  respond = plexWatchlistResponder({}, new Set(), new Set(["tok-old"]));
  // The user signs in with Plex while their list is being read: the capture
  // rewrites the same Account row with a new token before the 401 is handled.
  const realFetch = respond;
  respond = async (...a: Parameters<typeof realFetch>) => {
    const res = await realFetch(...a);
    plexTokens.set(u.id, "tok-new");
    return res;
  };
  const r = await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(r.tokensRevoked, 1);
  assert.equal(opsOf("account.deleteMany").length, 0, "the stored token is no longer the refused one");
  assert.equal(plexTokens.get(u.id), "tok-new");
});

test("cron: users without an AUTO_REQUEST bit are skipped; ADMIN passes via the superbit; per-type bits filter titles", async () => {
  settings.set(FLAG, "true");
  const plain = addUser({ permissions: Permission.REQUEST });
  const admin = addUser({ role: "ADMIN", permissions: 0n });
  const tvOnly = addUser({ permissions: Permission.REQUEST | Permission.AUTO_REQUEST_TV });
  plexTokens.set(plain.id, "tok-plain");
  plexTokens.set(admin.id, "tok-admin");
  plexTokens.set(tvOnly.id, "tok-tv");
  const list = [{ ratingKey: "a", type: "movie", tmdb: 603 }, { ratingKey: "b", type: "show", tmdb: 1399 }];
  respond = plexWatchlistResponder({ "tok-plain": list, "tok-admin": list, "tok-tv": list });
  const r = await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(r.users, 2, "the plain requester is not even read from plex.tv");
  assert.ok(!fetchCalls.some((c) => c.token === "tok-plain"));
  const filed = opsOf("mediaRequest.create").map((o) => {
    const d = (o.args as { data: { requestedBy: string; mediaType: string } }).data;
    return `${d.requestedBy}:${d.mediaType}`;
  });
  assert.deepEqual(filed.sort(), [`${admin.id}:MOVIE`, `${admin.id}:TV`, `${tvOnly.id}:TV`].sort());
});

test("cron: new filings are capped per user per run; the rest follow on later runs", async () => {
  settings.set(FLAG, "true");
  const u = addUser();
  plexTokens.set(u.id, "tok-long");
  const cap = plexWatchlist.MAX_AUTO_REQUESTS_PER_USER_PER_RUN;
  respond = plexWatchlistResponder({
    "tok-long": Array.from({ length: cap + 5 }, (_, i) => ({ ratingKey: `k${i}`, type: "movie", tmdb: 5000 + i })),
  });
  const first = await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(opsOf("mediaRequest.create").length, cap);
  assert.equal((first as { deferred?: number }).deferred, 5, "the titles past the cap are counted, not dropped from the tally");
  ops.length = 0;
  const second = await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(opsOf("mediaRequest.create").length, 5);
  assert.equal((second as { deferred?: number }).deferred, undefined, "nothing left over");
});

test("cron: an aborted lock signal stops before the next user (guardrail 41) and returns rather than throwing", async () => {
  settings.set(FLAG, "true");
  const u = addUser();
  plexTokens.set(u.id, "tok-a");
  respond = plexWatchlistResponder({ "tok-a": [{ ratingKey: "a", type: "movie", tmdb: 603 }] });
  const controller = new AbortController();
  controller.abort();
  const r = await inScope(() => plexWatchlist.syncPlexWatchlists({ signal: controller.signal }));
  assert.equal(r.users, 0);
  assert.equal(fetchCalls.length, 0);
});

// ═══ the server-token path (guardrail 34b) ════════════════════════════════════
//
// A Plex instance's owner token lists friends (community GraphQL), bridges each
// friend's uuid to the numeric account id (plex.tv/api/v2/friends), reads the
// friend's watchlist (GraphQL), and resolves node ids to TMDB through the
// metadata lookup. Node ids here are `n<tmdb>` so the metadata stub can answer.

// The Plex cron reads its users at the run's start too: both paths must file
// only under the user's state when their list has been read.
for (const [what, change] of [
  ["the auto-request permission was removed", (u: DbUser) => { u.permissions = Permission.REQUEST; }],
  ["the account was deactivated", (u: DbUser) => { u.deactivatedAt = new Date(); }],
  ["the user switched the Plex auto-request off", (u: DbUser) => { u.plexWatchlistAutoRequest = false; }],
  ["the re-read of the user failed", () => { userReadFails = true; }],
] as const) {
  test(`plex token path: nothing is filed when ${what} after the run started`, async () => {
    settings.set(FLAG, "true");
    const u = addUser();
    plexTokens.set(u.id, "tok-mid");
    const inner = plexWatchlistResponder({ "tok-mid": [{ ratingKey: "a", type: "movie", tmdb: 603 }] });
    respond = (url, token) => { change(u); return inner(url, token); };
    const r = await inScope(() => plexWatchlist.syncPlexWatchlists());
    assert.equal(r.requested, 0);
    assert.equal(opsOf("mediaRequest.create").length, 0);
  });
}

test("plex token path: files under the permissions held at filing time, not the run-start copy", async () => {
  settings.set(FLAG, "true");
  const u = addUser({ permissions: Permission.REQUEST | Permission.AUTO_REQUEST });
  plexTokens.set(u.id, "tok-narrow");
  const inner = plexWatchlistResponder({ "tok-narrow": [{ ratingKey: "a", type: "movie", tmdb: 603 }, { ratingKey: "b", type: "show", tmdb: 1399 }] });
  respond = (url, token) => { u.permissions = Permission.REQUEST | Permission.AUTO_REQUEST_TV; return inner(url, token); };
  await inScope(() => plexWatchlist.syncPlexWatchlists());
  const filed = opsOf("mediaRequest.create").map((o) => (o.args as { data: { mediaType: string } }).data.mediaType);
  assert.deepEqual(filed, ["TV"]);
});

type Friend = { uuid: string; id: string; list: number[] | "private" };
type ServerSpec = { owner?: string; ownerList?: number[]; friends: Friend[]; unbridged?: string[]; reject?: "list" | "watchlist" };
function serverResponder(servers: Record<string, ServerSpec>, userLists: Record<string, Array<{ ratingKey: string; type: string; tmdb: number }>> = {}) {
  const userToken = plexWatchlistResponder(userLists);
  return (url: URL, token: string | null, body: unknown): Response => {
    if (url.hostname === "metadata.provider.plex.tv") {
      const id = url.pathname.split("/").pop()!;
      return json({ MediaContainer: { Metadata: [{ Guid: [{ id: `tmdb://${id.slice(1)}` }] }] } });
    }
    const spec = token ? servers[token] : undefined;
    if (!spec) return userToken(url, token);
    if (url.hostname === "discover.provider.plex.tv") {
      const list = spec.ownerList ?? [];
      return json({ MediaContainer: { totalSize: list.length, Metadata: list.map((t) => ({ ratingKey: `o${t}`, type: "movie", title: "", Guid: [{ id: `tmdb://${t}` }] })) } });
    }
    if (spec.reject === "list") return json({}, 401);
    if (url.hostname === "plex.tv" && url.pathname === "/api/v2/friends") {
      return json(spec.friends.map((f) => ({ id: Number(f.id), uuid: f.uuid })));
    }
    if (url.hostname === "plex.tv" && url.pathname === "/api/v2/user") return json({ id: Number(spec.owner ?? 0) });
    if (url.hostname === "community.plex.tv") {
      const q = (body as { query: string; variables?: { user: { id: string } } });
      if (q.query.includes("allFriendsV2")) {
        const all = [...spec.friends.map((f) => f.uuid), ...(spec.unbridged ?? [])];
        return json({ data: { allFriendsV2: all.map((id) => ({ user: { id, username: id } })) } });
      }
      if (spec.reject === "watchlist") return json({}, 401);
      const friend = spec.friends.find((f) => f.uuid === q.variables!.user.id);
      if (!friend || friend.list === "private") return json({ data: { userV2: { watchlist: null } }, errors: [{ message: "not allowed" }] });
      return json({ data: { userV2: { watchlist: { nodes: friend.list.map((t) => ({ id: `n${t}`, title: "", type: "MOVIE" })), pageInfo: { hasNextPage: false, endCursor: null } } } } });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
}
function configurePlex(slug: string, token: string) {
  const seg = slug ? slug[0].toUpperCase() + slug.slice(1) : "";
  settings.set(`plex${seg}ServerUrl`, `http://plex-${slug || "default"}.lan:32400`);
  settings.set(`plex${seg}AdminToken`, token);
}
const SERVER_SOURCE = "plexWatchlistServerSource";
const AUTO_ENROLL = "plexWatchlistServerAutoEnroll";
const graphqlWatchlistReads = () => fetchCalls.filter((c) => c.url.hostname === "community.plex.tv" && String((c.body as { query?: string })?.query).includes("userV2"));
const serverStatus = () => JSON.parse(settings.get("plexWatchlistServerStatus") ?? "null");

test("server path: off by default — a consenting friend is never read and community.plex.tv is never called", async () => {
  settings.set(FLAG, "true");
  configurePlex("", "admin-1");
  addUser({ plexUserId: "501", plexWatchlistOptInAt: new Date() });
  respond = serverResponder({ "admin-1": { friends: [{ uuid: "uuid-501", id: "501", list: [603] }] } });
  const r = await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(r.server, undefined);
  assert.equal(fetchCalls.length, 0);
});

test("server path: files a consenting friend's titles with the ADMIN token (uuid → numeric id → plexUserId), same ledger + source", async () => {
  settings.set(FLAG, "true");
  settings.set(SERVER_SOURCE, "true");
  configurePlex("", "admin-1");
  const friend = addUser({ plexUserId: "501", plexWatchlistOptInAt: new Date() });
  respond = serverResponder({ "admin-1": { owner: "1", friends: [{ uuid: "uuid-501", id: "501", list: [603, 1399] }] } });
  const r = await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(r.requested, 2);
  assert.equal(r.server?.users, 1);
  assert.equal(r.server?.matched, 1);
  assert.equal(plexWatchlist.plexWatchlistRunProblems(r), 0);
  assert.ok(fetchCalls.every((c) => c.token === "admin-1"), "only the server owner's token is ever sent");
  const filed = opsOf("mediaRequest.create").map((o) => (o.args as { data: { requestedBy: string; note: string } }).data);
  assert.deepEqual(filed.map((d) => d.requestedBy), [friend.id, friend.id]);
  assert.ok(filed.every((d) => d.note === "Auto-requested from Plex watchlist"));
  assert.ok([...ledger.values()].every((row) => row.source === "plex-watchlist"));
  assert.deepEqual(serverStatus().users, { [friend.id]: "ok" });
});

for (const [what, change] of [
  ["withdrew consent", (u: DbUser) => { u.plexWatchlistOptInAt = null; }],
  ["switched the Plex auto-request off", (u: DbUser) => { u.plexWatchlistAutoRequest = false; }],
  ["lost the auto-request permission", (u: DbUser) => { u.permissions = Permission.REQUEST; }],
  ["was deactivated", (u: DbUser) => { u.deactivatedAt = new Date(); }],
] as const) {
  test(`server path: nothing is filed for a friend who ${what} while their watchlist was being read`, async () => {
    settings.set(FLAG, "true");
    settings.set(SERVER_SOURCE, "true");
    configurePlex("", "admin-1");
    const friend = addUser({ plexUserId: "501", plexWatchlistOptInAt: new Date() });
    const inner = serverResponder({ "admin-1": { owner: "1", friends: [{ uuid: "uuid-501", id: "501", list: [603] }] } });
    respond = (url, token, body) => {
      if (url.hostname === "community.plex.tv" && String((body as { query?: string })?.query).includes("userV2")) change(friend);
      return inner(url, token, body);
    };
    const r = await inScope(() => plexWatchlist.syncPlexWatchlists());
    assert.equal(r.server?.users, 1, "the friend was eligible at the run's start");
    assert.equal(r.requested, 0);
    assert.equal(opsOf("mediaRequest.create").length, 0);
  });
}

test("server path: a user's OWN token takes precedence — their watchlist is never read through the admin token", async () => {
  settings.set(FLAG, "true");
  settings.set(SERVER_SOURCE, "true");
  configurePlex("", "admin-1");
  const u = addUser({ plexUserId: "501", plexWatchlistOptInAt: new Date() });
  plexTokens.set(u.id, "own-tok");
  respond = serverResponder(
    { "admin-1": { friends: [{ uuid: "uuid-501", id: "501", list: [1399] }] } },
    { "own-tok": [{ ratingKey: "a", type: "movie", tmdb: 603 }] },
  );
  const r = await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(graphqlWatchlistReads().length, 0);
  assert.equal(r.server?.users, 0);
  const filed = opsOf("mediaRequest.create").map((o) => (o.args as { data: { tmdbId: number } }).data.tmdbId);
  assert.deepEqual(filed, [603], "only the own-token list was filed");
});

test("server path: an admin-token 401 deletes NO Account rows, degrades the run, warns once, and the token-path users still run", async () => {
  settings.set(FLAG, "true");
  settings.set(SERVER_SOURCE, "true");
  configurePlex("", "admin-bad");
  addUser({ plexUserId: "501", plexWatchlistOptInAt: new Date() });
  const tokenUser = addUser();
  plexTokens.set(tokenUser.id, "own-tok");
  respond = serverResponder(
    { "admin-bad": { friends: [{ uuid: "uuid-501", id: "501", list: [1399] }], reject: "list" } },
    { "own-tok": [{ ratingKey: "a", type: "movie", tmdb: 603 }] },
  );
  const r = await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(opsOf("account.deleteMany").length, 0, "the ADMIN token's rejection must never delete a user's token");
  assert.equal(plexTokens.has(tokenUser.id), true);
  assert.equal(r.tokensRevoked, 0);
  assert.equal(r.server?.adminTokensRejected, 1);
  assert.ok(plexWatchlist.plexWatchlistRunProblems(r) > 0, "the run is marked degraded");
  assert.equal(r.requested, 1, "the own-token user was still processed");
  assert.equal(warns.filter((w) => w.startsWith("[plex-watchlist]") && w.includes("admin token")).length, 1);

  // Unchanged condition on the next run ⇒ no second line (guardrail 7b).
  await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(warns.filter((w) => w.includes("admin token")).length, 1);
});

test("server path: an admin-token 401 MID-RUN (on a friend's watchlist) also deletes nothing and stops that instance", async () => {
  settings.set(FLAG, "true");
  settings.set(SERVER_SOURCE, "true");
  configurePlex("", "admin-flaky");
  const a = addUser({ plexUserId: "501", plexWatchlistOptInAt: new Date() });
  const b = addUser({ plexUserId: "502", plexWatchlistOptInAt: new Date() });
  respond = serverResponder({
    "admin-flaky": { friends: [{ uuid: "uuid-501", id: "501", list: [603] }, { uuid: "uuid-502", id: "502", list: [604] }], reject: "watchlist" },
  });
  const r = await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(opsOf("account.deleteMany").length, 0);
  assert.equal(r.server?.adminTokensRejected, 1);
  assert.equal(graphqlWatchlistReads().length, 1, "the second friend is not tried with a rejected token");
  assert.equal(r.errors, 0, "a rejected admin token is one instance problem, not N user errors");
  assert.deepEqual(serverStatus().users, { [a.id]: "error", [b.id]: "error" });
});

test("server path: a private watchlist is a per-user status, not an error — the run is not degraded", async () => {
  settings.set(FLAG, "true");
  settings.set(SERVER_SOURCE, "true");
  configurePlex("", "admin-1");
  const u = addUser({ plexUserId: "501", plexWatchlistOptInAt: new Date() });
  respond = serverResponder({ "admin-1": { friends: [{ uuid: "uuid-501", id: "501", list: "private" }] } });
  const r = await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(r.server?.private, 1);
  assert.equal(r.errors, 0);
  assert.equal(plexWatchlist.plexWatchlistRunProblems(r), 0);
  assert.deepEqual(serverStatus().users, { [u.id]: "private" });
});

test("server path: CONSENT — a friend who never switched the toggle on is not read, unless the admin auto-enrolls", async () => {
  settings.set(FLAG, "true");
  settings.set(SERVER_SOURCE, "true");
  configurePlex("", "admin-1");
  const u = addUser({ plexUserId: "501", plexWatchlistOptInAt: null }); // toggle defaults on — not consent
  const optedOut = addUser({ plexUserId: "502", plexWatchlistAutoRequest: false });
  respond = serverResponder({
    "admin-1": { friends: [{ uuid: "uuid-501", id: "501", list: [603] }, { uuid: "uuid-502", id: "502", list: [604] }] },
  });
  const first = await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(first.server?.users, 0);
  assert.equal(graphqlWatchlistReads().length, 0);
  assert.equal(opsOf("mediaRequest.create").length, 0);

  settings.set(AUTO_ENROLL, "true");
  fetchCalls.length = 0;
  const second = await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(second.server?.users, 1, "auto-enroll reads the permitted friend whose toggle is on…");
  const filed = opsOf("mediaRequest.create").map((o) => (o.args as { data: { requestedBy: string } }).data.requestedBy);
  assert.deepEqual(filed, [u.id], "…but never one who switched it off");
  assert.ok(!filed.includes(optedOut.id));
});

test("server path: friends are unioned across Plex instances and deduped by account id; unmatched friends counted", async () => {
  settings.set(FLAG, "true");
  settings.set(SERVER_SOURCE, "true");
  configurePlex("", "admin-1");
  configurePlex("remote", "admin-2");
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  const shared = addUser({ plexUserId: "501", plexWatchlistOptInAt: new Date() });
  const remoteOnly = addUser({ plexUserId: "777", plexWatchlistOptInAt: new Date() });
  respond = serverResponder({
    "admin-1": { friends: [{ uuid: "uuid-501", id: "501", list: [603] }, { uuid: "uuid-900", id: "900", list: [1] }], unbridged: ["uuid-unknown"] },
    "admin-2": { friends: [{ uuid: "uuid-501", id: "501", list: [603] }, { uuid: "uuid-777", id: "777", list: [550] }] },
  });
  const r = await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(r.server?.instances, 2);
  assert.equal(r.server?.friends, 4, "501 (on both), 900, 777, and the unbridged uuid");
  assert.equal(r.server?.unmatchedFriends, 2, "900 has no account; the unbridged uuid has no numeric id");
  const reads = graphqlWatchlistReads().map((c) => `${c.token}:${(c.body as { variables: { user: { id: string } } }).variables.user.id}`);
  assert.deepEqual(reads.sort(), ["admin-1:uuid-501", "admin-2:uuid-777"], "the shared friend is read once, through the first instance");
  const filed = opsOf("mediaRequest.create").map((o) => (o.args as { data: { requestedBy: string } }).data.requestedBy).sort();
  assert.deepEqual(filed, [shared.id, remoteOnly.id].sort());
  assert.equal(serverStatus().unmatchedFriends, 2);
});

test("server path: the owner is matched through plex.tv/api/v2/user and read from the discover list with the admin token", async () => {
  settings.set(FLAG, "true");
  settings.set(SERVER_SOURCE, "true");
  configurePlex("", "admin-1");
  const owner = addUser({ role: "ADMIN", permissions: 0n, plexUserId: "1001", plexWatchlistOptInAt: new Date() });
  respond = serverResponder({ "admin-1": { owner: "1001", ownerList: [603], friends: [] } });
  const r = await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(r.server?.users, 1);
  const filed = opsOf("mediaRequest.create").map((o) => (o.args as { data: { requestedBy: string; tmdbId: number } }).data);
  assert.deepEqual(filed.map((d) => `${d.requestedBy}:${d.tmdbId}`), [`${owner.id}:603`]);
});

test("server path: an owner another server lists as a friend is still read with their own admin token, not subject to the friend privacy setting", async () => {
  settings.set(FLAG, "true");
  settings.set(SERVER_SOURCE, "true");
  configurePlex("", "admin-1");
  configurePlex("remote", "admin-2");
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  const owner2 = addUser({ plexUserId: "2002", plexWatchlistOptInAt: new Date() });
  respond = serverResponder({
    // The first server's owner sees the second one as a friend whose list is private.
    "admin-1": { owner: "1001", friends: [{ uuid: "uuid-2002", id: "2002", list: "private" }] },
    "admin-2": { owner: "2002", ownerList: [603], friends: [] },
  });
  const r = await inScope(() => plexWatchlist.syncPlexWatchlists());
  const filed = opsOf("mediaRequest.create").map((o) => (o.args as { data: { requestedBy: string; tmdbId: number } }).data);
  assert.deepEqual(filed.map((d) => `${d.requestedBy}:${d.tmdbId}`), [`${owner2.id}:603`]);
  assert.deepEqual(serverStatus().users, { [owner2.id]: "ok" });
  assert.equal(r.server?.users, 1, "one person, read once");
  assert.equal(graphqlWatchlistReads().length, 0);
});

test("server path: new filings are capped per user per run, as on the token path", async () => {
  settings.set(FLAG, "true");
  settings.set(SERVER_SOURCE, "true");
  configurePlex("", "admin-1");
  addUser({ plexUserId: "501", plexWatchlistOptInAt: new Date() });
  const cap = plexWatchlist.MAX_AUTO_REQUESTS_PER_USER_PER_RUN;
  respond = serverResponder({ "admin-1": { friends: [{ uuid: "uuid-501", id: "501", list: Array.from({ length: cap + 3 }, (_, i) => 7000 + i) }] } });
  await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(opsOf("mediaRequest.create").length, cap);
});

test("server path: the ledger is SHARED with the token path — moving a user between paths never re-files a title", async () => {
  settings.set(FLAG, "true");
  settings.set(SERVER_SOURCE, "true");
  configurePlex("", "admin-1");
  const u = addUser({ plexUserId: "501", plexWatchlistOptInAt: new Date() });
  plexTokens.set(u.id, "own-tok");
  respond = serverResponder(
    { "admin-1": { friends: [{ uuid: "uuid-501", id: "501", list: [603] }] } },
    { "own-tok": [{ ratingKey: "a", type: "movie", tmdb: 603 }] },
  );
  await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(opsOf("mediaRequest.create").length, 1);

  plexTokens.delete(u.id); // their own token is gone — now read through the server
  ops.length = 0;
  const r = await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(r.server?.users, 1);
  assert.equal(r.alreadyHandled, 1);
  assert.equal(opsOf("mediaRequest.create").length, 0);
});

test("server path: an aborted signal stops before any plex.tv call and returns (guardrail 41)", async () => {
  settings.set(FLAG, "true");
  settings.set(SERVER_SOURCE, "true");
  configurePlex("", "admin-1");
  addUser({ plexUserId: "501", plexWatchlistOptInAt: new Date() });
  respond = serverResponder({ "admin-1": { friends: [{ uuid: "uuid-501", id: "501", list: [603] }] } });
  const ctl = new AbortController();
  ctl.abort();
  const r = await inScope(() => plexWatchlist.syncPlexWatchlists({ signal: ctl.signal }));
  assert.equal(fetchCalls.length, 0);
  assert.equal(r.requested, 0);
});

test("server path: an abort between friends stops before the next friend's watchlist", async () => {
  settings.set(FLAG, "true");
  settings.set(SERVER_SOURCE, "true");
  configurePlex("", "admin-1");
  addUser({ plexUserId: "501", plexWatchlistOptInAt: new Date() });
  addUser({ plexUserId: "502", plexWatchlistOptInAt: new Date() });
  const ctl = new AbortController();
  const inner = serverResponder({
    "admin-1": { friends: [{ uuid: "uuid-501", id: "501", list: [603] }, { uuid: "uuid-502", id: "502", list: [604] }] },
  });
  respond = (url, token, body) => {
    const res = inner(url, token, body);
    if (url.hostname === "community.plex.tv" && String((body as { query: string }).query).includes("userV2")) ctl.abort();
    return res;
  };
  // The last complete run's verdicts. An aborted run read one friend at most:
  // writing its partial map would erase everyone else's "ok".
  const prior = JSON.stringify({ updatedAt: "2026-01-01T00:00:00.000Z", users: { "someone-else": "ok", other: "private" }, unmatchedFriends: 3 });
  settings.set("plexWatchlistServerStatus", prior);
  await inScope(() => plexWatchlist.syncPlexWatchlists({ signal: ctl.signal }));
  assert.equal(graphqlWatchlistReads().length, 1);
  assert.equal(settings.get("plexWatchlistServerStatus"), prior, "the stored snapshot is left as it was");
  assert.equal(opsOf("setting.upsert").length, 0, "no status write after the abort (guardrail 41)");
});

test("server path: an unbridged friend listed by two instances with different owner tokens is ONE friend", async () => {
  settings.set(FLAG, "true");
  settings.set(SERVER_SOURCE, "true");
  configurePlex("", "admin-1");
  configurePlex("remote", "admin-2");
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  addUser({ plexUserId: "501", plexWatchlistOptInAt: new Date() });
  respond = serverResponder({
    "admin-1": { friends: [{ uuid: "uuid-501", id: "501", list: [603] }], unbridged: ["uuid-ghost"] },
    "admin-2": { friends: [], unbridged: ["UUID-GHOST"] },
  });
  const r = await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(r.server?.instances, 2);
  assert.equal(r.server?.friends, 2, "501 and the ghost — not the ghost twice");
  assert.equal(r.server?.unmatchedFriends, 1);
  assert.equal(serverStatus().unmatchedFriends, 1);
});

// ─── the metadata lookup cache + lookup-failure accounting ───────────────────

const metadataLookups = () => fetchCalls.filter((c) => c.url.hostname === "metadata.provider.plex.tv");
// Wraps serverResponder so one metadata ratingKey can answer differently.
function withMetadataOverride(
  inner: ReturnType<typeof serverResponder>,
  override: (ratingKey: string) => Response | null,
): typeof respond {
  return (url, token, body) => {
    if (url.hostname === "metadata.provider.plex.tv") {
      const res = override(url.pathname.split("/").pop()!);
      if (res) return res;
    }
    return inner(url, token, body);
  };
}

test("server path: a second run over an unchanged friend watchlist issues ZERO metadata lookups — positive AND negative results are cached, and expire", async () => {
  settings.set(FLAG, "true");
  settings.set(SERVER_SOURCE, "true");
  configurePlex("", "admin-1");
  const u = addUser({ plexUserId: "501", plexWatchlistOptInAt: new Date() });
  // n77 is a title Plex knows only by TVDB — a NEGATIVE lookup (no tmdb guid).
  respond = withMetadataOverride(
    serverResponder({ "admin-1": { friends: [{ uuid: "uuid-501", id: "501", list: [603, 1399, 77] }] } }),
    (key) => (key === "n77" ? json({ MediaContainer: { Metadata: [{ Guid: [{ id: "tvdb://77" }] }] } }) : null),
  );
  const first = await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(metadataLookups().length, 3, "every guid-less node costs one lookup on a cold cache");
  assert.equal(first.requested, 2, "the TVDB-only title is skipped, never guessed");
  assert.equal(first.server?.lookupFailures, 0);
  assert.deepEqual(serverStatus().users, { [u.id]: "ok" });

  fetchCalls.length = 0;
  const second = await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(metadataLookups().length, 0, "an unchanged watchlist costs no metadata GET on the next run");
  assert.equal(second.server?.users, 1, "…and the user was still read and judged");
  assert.equal(second.alreadyHandled, 2, "the ledger still saw both resolved titles");
  assert.deepEqual(serverStatus().users, { [u.id]: "ok" });

  // A negative result is re-checked sooner than a positive one.
  const cache = plexWatchlist.__plexMetadataCacheForTests();
  assert.ok(plexWatchlist.METADATA_CACHE_NEGATIVE_TTL_MS < plexWatchlist.METADATA_CACHE_POSITIVE_TTL_MS);
  assert.equal(cache.get("n77")?.tmdbId, null);
  assert.ok(cache.get("n77")!.expiresAt < cache.get("n603")!.expiresAt, "the negative entry expires first");

  // Expired entries are looked up again.
  for (const entry of cache.values()) entry.expiresAt = 0;
  fetchCalls.length = 0;
  await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(metadataLookups().length, 3, "expired entries are re-fetched, not served stale");
});

test("server path: the metadata cache is bounded — at the cap the least-recently-used entry makes room", async () => {
  settings.set(FLAG, "true");
  settings.set(SERVER_SOURCE, "true");
  configurePlex("", "admin-1");
  addUser({ plexUserId: "501", plexWatchlistOptInAt: new Date() });
  const cache = plexWatchlist.__plexMetadataCacheForTests();
  const fresh = Date.now() + 60_000;
  for (let i = 0; i < plexWatchlist.METADATA_CACHE_MAX; i++) cache.set(`old${i}`, { tmdbId: i + 1, expiresAt: fresh });
  respond = serverResponder({ "admin-1": { friends: [{ uuid: "uuid-501", id: "501", list: [603] }] } });
  await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(cache.size, plexWatchlist.METADATA_CACHE_MAX, "never grows past the cap");
  assert.equal(cache.has("old0"), false, "the oldest entry was evicted");
  assert.equal(cache.has("old1"), true);
  assert.equal(cache.get("n603")?.tmdbId, 603);
});

test("server path: when EVERY metadata lookup fails the user reads \"error\", not \"ok\" — a run error (degraded), nothing filed, nothing cached, no Account row touched", async () => {
  settings.set(FLAG, "true");
  settings.set(SERVER_SOURCE, "true");
  configurePlex("", "admin-1");
  const u = addUser({ plexUserId: "501", plexWatchlistOptInAt: new Date() });
  const inner = serverResponder({ "admin-1": { friends: [{ uuid: "uuid-501", id: "501", list: [603, 1399] }] } });
  respond = withMetadataOverride(inner, () => json({}, 503));
  const r = await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.deepEqual(serverStatus().users, { [u.id]: "error" });
  assert.equal(r.errors, 1, "counted as a run error");
  assert.ok(plexWatchlist.plexWatchlistRunProblems(r) > 0, "the run is degraded");
  assert.equal(r.server?.lookupFailures, 2);
  assert.equal(r.server?.adminTokensRejected, 0, "a 503 is not a rejected token");
  assert.equal(opsOf("mediaRequest.create").length, 0);
  assert.equal(opsOf("account.deleteMany").length, 0);
  assert.equal(errors.filter((e) => e.includes("metadata lookup") && e.includes(u.id)).length, 1);

  // Nothing is cached for a failure: once plex.tv answers again the titles are
  // looked up and filed on the very next run.
  fetchCalls.length = 0;
  respond = inner;
  const again = await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(metadataLookups().length, 2);
  assert.equal(again.requested, 2);
  assert.equal(again.errors, 0);
  assert.deepEqual(serverStatus().users, { [u.id]: "ok" });
});

test("server path: a PARTIAL lookup failure files what resolved, counts the failures, stays \"ok\" and is not degraded — the failed title alone is retried next run", async () => {
  settings.set(FLAG, "true");
  settings.set(SERVER_SOURCE, "true");
  configurePlex("", "admin-1");
  const u = addUser({ plexUserId: "501", plexWatchlistOptInAt: new Date() });
  const inner = serverResponder({ "admin-1": { friends: [{ uuid: "uuid-501", id: "501", list: [603, 1399] }] } });
  respond = withMetadataOverride(inner, (key) => (key === "n1399" ? json({}, 503) : null));
  const r = await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(r.requested, 1);
  assert.equal(r.errors, 0);
  assert.equal(r.server?.lookupFailures, 1);
  assert.equal(plexWatchlist.plexWatchlistRunProblems(r), 0);
  assert.deepEqual(serverStatus().users, { [u.id]: "ok" });

  fetchCalls.length = 0;
  respond = inner;
  const again = await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.deepEqual(metadataLookups().map((c) => c.url.pathname.split("/").pop()), ["n1399"], "only the failed title is looked up again");
  assert.equal(again.requested, 1);
  assert.equal(again.alreadyHandled, 1);
});

test("server path: a metadata-lookup 401 on the ADMIN token goes to rejectToken — degraded, no Account row, not a user error, not a lookup failure", async () => {
  settings.set(FLAG, "true");
  settings.set(SERVER_SOURCE, "true");
  configurePlex("", "admin-1");
  const u = addUser({ plexUserId: "501", plexWatchlistOptInAt: new Date() });
  respond = withMetadataOverride(
    serverResponder({ "admin-1": { friends: [{ uuid: "uuid-501", id: "501", list: [603, 1399] }] } }),
    () => json({}, 401),
  );
  const r = await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(opsOf("account.deleteMany").length, 0, "the ADMIN token's rejection must never delete a user's token");
  assert.equal(r.tokensRevoked, 0);
  assert.equal(r.server?.adminTokensRejected, 1);
  assert.equal(r.errors, 0, "an instance problem, not a user error");
  assert.equal(r.server?.lookupFailures, 0, "a rejected token is not a swallowed lookup failure");
  assert.ok(plexWatchlist.plexWatchlistRunProblems(r) > 0);
  assert.deepEqual(serverStatus().users, { [u.id]: "error" });
  assert.equal(warns.filter((w) => w.includes("admin token")).length, 1);
});

test("getPlexWatchlistConnection: token wins; server needs the source on, the toggle on, consent, and an ok status", async () => {
  const u = addUser({ plexWatchlistOptInAt: null });
  assert.deepEqual(await plexWatchlist.getPlexWatchlistConnection(u, true), { serverSource: false, serverOptedIn: false, serverStatus: null, connectedVia: "token" });
  settings.set(SERVER_SOURCE, "true");
  settings.set("plexWatchlistServerStatus", JSON.stringify({ updatedAt: new Date().toISOString(), users: { [u.id]: "ok" }, unmatchedFriends: 0 }));
  assert.equal((await plexWatchlist.getPlexWatchlistConnection(u, false)).connectedVia, null, "no consent yet");
  const opted = { id: u.id, plexWatchlistOptInAt: new Date(), plexWatchlistAutoRequest: true };
  assert.deepEqual(await plexWatchlist.getPlexWatchlistConnection(opted, false), { serverSource: true, serverOptedIn: true, serverStatus: "ok", connectedVia: "server" });
  settings.set("plexWatchlistServerStatus", JSON.stringify({ updatedAt: new Date().toISOString(), users: { [u.id]: "private" }, unmatchedFriends: 0 }));
  const priv = await plexWatchlist.getPlexWatchlistConnection(opted, false);
  assert.equal(priv.serverStatus, "private");
  assert.equal(priv.connectedVia, null);
  assert.equal(plexWatchlist.parsePlexWatchlistServerStatus("{not json"), null);
});

test("getPlexWatchlistConnection: with auto-enroll on, a user who switched the toggle OFF reads opted-out and unconnected at once — not after the next cron run", async () => {
  const u = addUser({ plexWatchlistOptInAt: null, plexWatchlistAutoRequest: true });
  settings.set(SERVER_SOURCE, "true");
  settings.set(AUTO_ENROLL, "true");
  // The last run read them (toggle was on then) and wrote "ok".
  settings.set("plexWatchlistServerStatus", JSON.stringify({ updatedAt: new Date().toISOString(), users: { [u.id]: "ok" }, unmatchedFriends: 0 }));
  assert.deepEqual(
    await plexWatchlist.getPlexWatchlistConnection(u, false),
    { serverSource: true, serverOptedIn: true, serverStatus: "ok", connectedVia: "server" },
    "toggle on + auto-enroll: read through the server",
  );
  // PATCH false: the toggle is off and the stamp cleared, but the status JSON
  // still names them until the cron runs again. The cron will not read them.
  const off = { id: u.id, plexWatchlistOptInAt: null, plexWatchlistAutoRequest: false };
  assert.deepEqual(
    await plexWatchlist.getPlexWatchlistConnection(off, false),
    { serverSource: true, serverOptedIn: false, serverStatus: "ok", connectedVia: null },
    "toggle off: not opted in, not connected — whatever the stale status says",
  );
  // The same holds when consent came from their own stamp rather than auto-enroll.
  settings.delete(AUTO_ENROLL);
  const stampedButOff = { id: u.id, plexWatchlistOptInAt: new Date(), plexWatchlistAutoRequest: false };
  const c = await plexWatchlist.getPlexWatchlistConnection(stampedButOff, false);
  assert.equal(c.serverOptedIn, false);
  assert.equal(c.connectedVia, null);
});

// ═══ token capture at sign-in ═════════════════════════════════════════════════

test("rememberPlexWatchlistToken stores the raw token on a plex Account row only while the feature is on", async () => {
  const u = addUser({ plexUserId: "777" });
  await plexWatchlist.rememberPlexWatchlistToken(u.id, "plex-raw-token");
  assert.equal(opsOf("account.upsert").length, 0, "feature off ⇒ no Plex token is ever stored");

  settings.set(FLAG, "true");
  invalidateFeatureFlagCache();
  await plexWatchlist.rememberPlexWatchlistToken(u.id, "plex-raw-token");
  const [up] = opsOf("account.upsert").map((o) => o.args as {
    where: { provider_providerAccountId: { provider: string; providerAccountId: string } };
    create: Record<string, unknown>;
  });
  assert.deepEqual(up.where.provider_providerAccountId, { provider: "plex", providerAccountId: "777" });
  // Raw at the call site — the Prisma extension encrypts it (guardrail 7a).
  assert.equal(up.create.access_token, "plex-raw-token");
  assert.equal(up.create.userId, u.id);
});

test("rememberPlexWatchlistToken never stores a token for a user without the permission or who opted out", async () => {
  settings.set(FLAG, "true");
  invalidateFeatureFlagCache();
  const noPerm = addUser({ plexUserId: "801", permissions: Permission.REQUEST });
  const optedOut = addUser({ plexUserId: "802", plexWatchlistAutoRequest: false });
  const before = opsOf("account.upsert").length;
  await plexWatchlist.rememberPlexWatchlistToken(noPerm.id, "tok-a");
  await plexWatchlist.rememberPlexWatchlistToken(optedOut.id, "tok-b");
  assert.equal(opsOf("account.upsert").length, before, "a full-account Plex credential is kept only when the cron would use it");
});

test("rememberPlexWatchlistToken stores nothing when the user opts out between its checks and its write", async () => {
  settings.set(FLAG, "true");
  invalidateFeatureFlagCache();
  const u = addUser({ plexUserId: "803" });
  const before = opsOf("account.upsert").length;
  // The opt-out (PATCH /api/profile/auto-request) commits after the first read
  // passed: the locked re-read inside the write's transaction must see it.
  beforeOptInLock = () => { u.plexWatchlistAutoRequest = false; };
  try {
    await plexWatchlist.rememberPlexWatchlistToken(u.id, "tok-c");
  } finally {
    beforeOptInLock = null;
  }
  assert.equal(opsOf("account.upsert").length, before, "no credential is stored for a user who has opted out");
  // Control: still opted in ⇒ stored.
  u.plexWatchlistAutoRequest = true;
  await plexWatchlist.rememberPlexWatchlistToken(u.id, "tok-c");
  assert.equal(opsOf("account.upsert").length, before + 1);
});

// ═══ language of the user-facing text ═════════════════════════════════════════

async function addToWatchlistWith(u: DbUser, headers: Record<string, string>): Promise<Response> {
  const token = await tokenFor(u);
  const { cookie, ...rest } = headers;
  const req = new NextRequest("http://localhost:3000/api/watchlist", {
    method: "POST",
    headers: { cookie: `${getSessionCookieName()}=${token}${cookie ? `; ${cookie}` : ""}`, "content-type": "application/json", ...rest },
    body: JSON.stringify({ tmdbId: 603, mediaType: "MOVIE" }),
  });
  return inScope(() => postWatchlist(req, undefined));
}

test("i18n: autoRequest.message follows the request's language; the outcome and the stored note do not", async () => {
  settings.set(FLAG, "true");
  const en = await addToWatchlist(addUser());
  const enBody = await en.json() as { autoRequest: { outcome: string; message: string } };
  assert.equal(enBody.autoRequest.message, "Requested — waiting for approval");

  const es = await addToWatchlistWith(addUser(), { cookie: "summonarr-locale=es" });
  const esBody = await es.json() as { autoRequest: { outcome: string; message: string } };
  assert.equal(esBody.autoRequest.outcome, "requested");
  assert.equal(esBody.autoRequest.message, "Solicitado — pendiente de aprobación");
  const notes = opsOf("mediaRequest.create").map((o) => (o.args as { data: { note: string } }).data.note);
  assert.deepEqual(notes, ["Auto-requested from watchlist", "Auto-requested from watchlist"]);
});

test("i18n: a chokepoint refusal reaches autoRequest.message translated, and the watchlist 409 is translated too", async () => {
  settings.set(FLAG, "true");
  blacklisted = [{ tmdbId: 603, mediaType: "MOVIE" }];
  const res = await addToWatchlistWith(addUser(), { "accept-language": "es" });
  const body = await res.json() as { autoRequest: { outcome: string; message: string } };
  assert.equal(body.autoRequest.outcome, "blacklisted");
  assert.equal(body.autoRequest.message, "Un administrador ha bloqueado este título");

  watchlistConflict = true;
  const dup = await addToWatchlistWith(addUser(), { cookie: "summonarr-locale=es" });
  assert.equal(dup.status, 409);
  assert.deepEqual(await dup.json(), { error: "Ya está en tu lista de seguimiento" });
});

test("token path: every metadata lookup failing with nothing resolved is a run error, as on the server path — never a quiet success", async () => {
  settings.set(FLAG, "true");
  const u = addUser();
  plexTokens.set(u.id, "tok-nog");
  respond = (url) => {
    if (url.hostname === "discover.provider.plex.tv") {
      return json({ MediaContainer: { totalSize: 1, Metadata: [{ ratingKey: "nog", type: "movie", title: "No guid" }] } });
    }
    if (url.hostname === "metadata.provider.plex.tv") return json({}, 503);
    throw new Error(`unexpected fetch ${url}`);
  };
  const r = await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(r.errors, 1);
  assert.equal(r.requested, 0);
  assert.equal(plexWatchlist.plexWatchlistRunProblems(r), 1, "the run degrades");
  assert.ok(errors.some((e) => e.includes(`[plex-watchlist] sync failed for user ${u.id}`) && e.includes("metadata lookup")));
});

test("server path: a failed status write is warned, and the run still answers", async () => {
  settings.set(FLAG, "true");
  settings.set(SERVER_SOURCE, "true");
  configurePlex("", "admin-1");
  addUser({ plexUserId: "501", plexWatchlistOptInAt: new Date() });
  respond = serverResponder({ "admin-1": { friends: [{ uuid: "uuid-501", id: "501", list: "private" }] } });
  statusWriteFails = true;
  const r = await inScope(() => plexWatchlist.syncPlexWatchlists());
  assert.equal(r.server?.private, 1);
  assert.ok(warns.some((w) => w.startsWith("[plex-watchlist]") && w.includes("server-path status") && w.includes("db write failed")), warns.join("\n"));
});

test("an abort ends a watchlist request in flight, not only the loop around it", async () => {
  settings.set(FLAG, "true");
  const u = addUser();
  plexTokens.set(u.id, "tok-hang");
  // plex.tv never answers; like a real fetch, the request ends when its signal does.
  const realFetch = globalThis.fetch;
  let inFlight = 0;
  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
    inFlight++;
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    });
  }) as typeof fetch;
  try {
    const controller = new AbortController();
    const started = Date.now();
    const run = inScope(() => plexWatchlist.syncPlexWatchlists({ signal: controller.signal }));
    for (let i = 0; i < 200 && inFlight === 0; i++) await new Promise((r) => setImmediate(r));
    assert.equal(inFlight, 1, "the watchlist request is in flight");
    controller.abort();
    const r = await run;
    assert.ok(Date.now() - started < 5_000, "returned on the abort, not after the request timeout");
    assert.equal(r.requested, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// A sync run reads every user once at its start; a later user's turn can come
// minutes after. What is filed must follow the user's state at filing time.
for (const [what, change] of [
  ["the auto-request permission was removed", (u: DbUser) => { u.permissions = Permission.REQUEST; }],
  ["the account was deactivated", (u: DbUser) => { u.deactivatedAt = new Date(); }],
  ["the user switched the Trakt auto-request off", (u: DbUser) => { traktConns.get(u.id)!.watchlistAutoRequest = false; }],
] as const) {
  test(`trakt: nothing is filed when ${what} after the run started`, async () => {
    settings.set(FLAG, "true");
    settings.set("feature.page.forYou", "false");
    settings.set("traktClientId", "trakt-client");
    settings.set("traktClientSecret", "trakt-secret");
    const u = addUser();
    traktAccounts.set(u.id, { id: `trakt-${u.id}`, access_token: "trakt-tok", refresh_token: "trakt-ref", expires_at: Math.floor(Date.now() / 1000) + 86_400 });
    traktConns.set(u.id, { watchlistAutoRequest: true, historySeeds: false, historyActivityAt: null, historyImportedAt: null });
    respond = (url) => {
      if (url.hostname !== "api.trakt.tv") throw new Error(`unexpected fetch ${url}`);
      // The change lands while this user's watchlist is being read.
      change(u);
      if (url.pathname === "/sync/watchlist/movies/added/desc") return json([{ type: "movie", movie: { title: "Tron", ids: { tmdb: 20526 } } }]);
      if (url.pathname === "/sync/watchlist/shows/added/desc") return json([]);
      throw new Error(`unexpected trakt path ${url.pathname}`);
    };
    const result = await inScope(() => traktUser.syncTraktUsers());
    assert.equal(result.requested, 0);
    assert.equal(opsOf("mediaRequest.create").length, 0);
    assert.equal(result.errors, 0);
  });
}

test("fileAutoRequestTitles: the per-run cap takes never-tried titles first, then the OLDEST retries — a movies-first list can't starve its shows", async () => {
  settings.set(FLAG, "true");
  const u = addUser();
  const cap = autoRequest.MAX_AUTO_REQUESTS_PER_USER_PER_RUN;
  const hour = 60 * 60 * 1000;
  // More due retries than the cap, listed first (Trakt lists every movie, then
  // every show). Ages differ so the oldest attempts are known.
  const movies = Array.from({ length: cap + 2 }, (_, i) => 9000 + i);
  movies.forEach((tmdbId, i) => {
    ledger.set(lkey(u.id, tmdbId, "MOVIE"), {
      userId: u.id, tmdbId, mediaType: "MOVIE", source: "trakt-watchlist", outcome: "forbidden", requestId: null, attempts: 1,
      // The first movie was tried most recently; the last one longest ago.
      updatedAt: new Date(Date.now() - (7 + i) * hour),
    });
  });
  const items = [
    ...movies.map((tmdbId) => ({ tmdbId, mediaType: "MOVIE" as const })),
    { tmdbId: 8001, mediaType: "TV" as const },
    { tmdbId: 8002, mediaType: "TV" as const },
  ];
  const tally = { requested: 0, refused: 0, alreadyHandled: 0, outcomes: {} } as Parameters<typeof autoRequest.fileAutoRequestTitles>[3];
  await inScope(() => autoRequest.fileAutoRequestTitles(u, items, "trakt-watchlist", tally, undefined));
  const filed = opsOf("autoRequestLedger.upsert").map((o) => {
    const w = (o.args as { where: { userId_tmdbId_mediaType: { tmdbId: number; mediaType: string } } }).where.userId_tmdbId_mediaType;
    return `${w.mediaType}:${w.tmdbId}`;
  });
  assert.equal(filed.length, cap);
  assert.deepEqual(filed.slice(0, 2), ["TV:8001", "TV:8002"], "never-tried titles go first, in list order");
  // Then the retries, oldest attempt first: the last-listed movies.
  const expectedMovies = [...movies].reverse().slice(0, cap - 2).map((id) => `MOVIE:${id}`);
  assert.deepEqual(filed.slice(2), expectedMovies);
  assert.equal(tally.deferred, 4, "the four most recently tried movies wait");
});
