// Route-level unit tests for the deletion-vote API:
//   POST /api/votes            (src/app/api/votes/route.ts)
//   GET  /api/votes            (same file — the grouped vote list)
//   DELETE/PATCH /api/votes/[tmdbId]  (src/app/api/votes/[tmdbId]/route.ts)
//
// The main contract is CLAUDE.md guardrail 23, which this route once broke.
// A one-shot "notify admins when the vote threshold is reached" gate did a
// tx.setting.create of a unique key AFTER the vote insert, inside one
// $transaction, and swallowed the error. Once the key existed, every later vote
// hit a unique-key error. In Postgres that error aborts the whole transaction
// (there is no SAVEPOINT at the top level), so the vote was silently ROLLED
// BACK while the route still answered 201. The fix moved the gate OUT of the
// vote's write; the claim is now an upsert under the title's advisory lock.
// This file pins that fix:
//   - the vote insert is one standalone create, never inside a transaction.
//     The only transaction on the POST path is the claim's own, AFTER the vote
//     committed: the claim and the outbox row that owes the alert (outbox.ts),
//     neither of which can raise a duplicate-key error;
//   - the threshold gate runs only AFTER the vote create and cannot undo it:
//     when a marker for the current threshold stands (someone else already claimed it)
//     the response is STILL 201 with the created vote row;
//   - only the single claim winner (no marker for this threshold under the lock, and a recount still at or
//     above the threshold) queues the admin notification via after(); losers,
//     votes below the threshold, and a recount that dropped (an admin dismissed
//     the votes meanwhile) queue nothing;
//   - a duplicate vote's P2002 (Prisma's "unique constraint" error) comes out
//     of the create and becomes 409 "Already voted" — never a 500 or a fake 201;
//   - DELETE clears the one-shot claim key INSIDE its transaction when the
//     tally drops below the threshold (or the one its marker fired at), counting
//     only under the title's advisory lock, and leaves it alone when the tally
//     stays at/above it (or no marker stands).
// Also covered: auth (401 before any business read), the feature-flag and
// maintenance gates, the per-user rate limit, guardrail-30 body caps, field
// validation, the request-token check, TMDB verification failure, the
// "must be in a library" rule, the "can't vote on your own request" rule, the
// admin dismiss (PATCH), and the GET list shape (voteCount / userVoted /
// deduped-and-capped reasons).
//
// Harness: the handlers are wrapped in withAuth/withAdmin (guardrail 6a), so we
// call the real route functions with a NextRequest carrying a REAL signed
// session JWT, backed by in-memory authSession/user stubs (the
// tests/api-auth.test.mts fixture). maintenanceGuard reads cookies() from
// next/headers and the winner path calls after() from next/server — both throw
// outside a Next request — so every call runs inside a fake
// workAsyncStorage + workUnitAsyncStorage scope (the tests/maintenance.test.mts
// pattern). Its afterContext RECORDS queued after() tasks instead of running
// them. No DB or network: every prisma model the routes touch is replaced
// in-memory (tests/_helpers.mts), $transaction is a recording stub (the
// tests/discord-merge.test.mts pattern), dns.lookup is stubbed, and
// globalThis.fetch answers per URL (only TMDB verification uses it).
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { AsyncLocalStorage } from "node:async_hooks";
import dns from "node:dns/promises";

// Next's async-local-storage shim captures globalThis.AsyncLocalStorage at
// module load — assign it BEFORE anything pulls in next/*.
(globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage = AsyncLocalStorage;

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32); // prisma.ts pulls in token-crypto
process.env.NEXTAUTH_SECRET = "votes-route-test-secret-0123456789abcdef"; // session JWT + request token HMAC
process.env.AUTH_URL = "http://localhost:3000"; // insecure context → unprefixed cookie name
process.env.TRUST_PROXY = "true"; // silence rate-limit's module-load warning
process.env.TMDB_READ_TOKEN = "test-tmdb-read-token"; // verifyTmdbMedia goes to the (scripted) wire
// Keep next/headers off its dev-warnings wrappers (they expect richer store
// shapes). Cast: next/types marks NODE_ENV readonly at the type level.
(process.env as Record<string, string | undefined>).NODE_ENV = "test";

// ── DNS stub (the tests/tmdb.test.mts pattern) ──────────────────────────────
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

// ── scripted fetch — TMDB verification is the only sanctioned wire call ─────
const fetchCalls: URL[] = [];
let respond: (url: URL) => Response | Promise<Response> = () => {
  throw new Error("unexpected fetch — script a responder for this test");
};
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = new URL(String(input));
  fetchCalls.push(url);
  return respond(url);
}) as typeof fetch;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// The storage singletons + request-store building blocks (createRequire so we
// get the exact CJS instances next/headers.js and next/server.js read).
type RunStore = { run<T>(store: unknown, fn: () => T): T };
const cjsRequire = createRequire(import.meta.url);
const { workAsyncStorage } = cjsRequire("next/dist/server/app-render/work-async-storage.external.js") as { workAsyncStorage: RunStore };
const { workUnitAsyncStorage } = cjsRequire("next/dist/server/app-render/work-unit-async-storage.external.js") as { workUnitAsyncStorage: RunStore };
const { RequestCookies } = cjsRequire("next/dist/server/web/spec-extension/cookies.js") as { RequestCookies: new (h: Headers) => unknown };
const { RequestCookiesAdapter } = cjsRequire("next/dist/server/web/spec-extension/adapters/request-cookies.js") as { RequestCookiesAdapter: { seal(c: unknown): unknown } };
const { HeadersAdapter } = cjsRequire("next/dist/server/web/spec-extension/adapters/headers.js") as { HeadersAdapter: { seal(h: Headers): unknown } };

// Dynamic imports so the env/global stubs above genuinely precede the
// module-graph load (static imports would hoist above them).
const { NextRequest } = await import("next/server");
const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel, shadowPrismaClientMethod } = await import("./_helpers.mts");
const { Prisma } = await import("@/generated/prisma");
const { signSessionJwt } = await import("../src/lib/session-jwt.ts");
const { getSessionCookieName } = await import("../src/lib/session-cookie.ts");
const { generateRequestToken } = await import("../src/lib/request-token.ts");
const { invalidateFeatureFlagCache } = await import("../src/lib/features.ts");

// ── recording op log (business models only — wrapper auth reads not logged) ─
type Op = { op: string; args?: unknown; inTx: boolean };
const ops: Op[] = [];
let txDepth = 0;
let txCalls = 0;
const rec = (op: string, args?: unknown) => { ops.push({ op, args, inTx: txDepth > 0 }); };
const opNames = () => ops.map((o) => o.op);
function opsOf(name: string): Op[] {
  return ops.filter((o) => o.op === name);
}

// ── in-memory auth fixture (the api-auth.test.mts idiom) ────────────────────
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
const sessionRows = new Set<string>();

// No outbound notification channels configured (notify-agents.ts).
shadowPrismaModel(prisma, "notificationAgent", { findMany: async () => [] });
shadowPrismaModel(prisma, "authSession", {
  findUnique: async (args: { where: { sessionId: string } }) =>
    sessionRows.has(args.where.sessionId)
      ? { id: `row-${args.where.sessionId}`, sessionId: args.where.sessionId }
      : null,
  update: async () => ({}), // lastSeenAt fire-and-forget touch
});
shadowPrismaModel(prisma, "user", {
  findUnique: async (args: { where: { id: string } }) => {
    const u = usersById.get(args.where.id);
    return u ? { ...u } : null;
  },
  // The admin notify fan-out's push channel reads the active users first and
  // keeps the permission holders (push.ts), then reads their devices — none
  // here, so it still stops before any network call.
  findMany: async () =>
    [...usersById].filter(([, u]) => u.deactivatedAt === null).map(([id, u]) => ({ id, ...u })),
  update: async () => ({}),
});

let seq = 0;
async function mintSession(opts: { role?: string; permissions?: string } = {}): Promise<{ userId: string; token: string }> {
  seq++;
  const userId = `voter-${seq}`;
  const sessionId = `sess-${seq}`;
  const permissions = opts.permissions ?? "0";
  usersById.set(userId, {
    role: opts.role ?? "USER",
    permissions: BigInt(permissions),
    mediaServer: null,
    sessionsRevokedAt: null,
    passwordChangedAt: null,
    deactivatedAt: null,
    email: `voter-${seq}@example.com`,
    notificationEmail: null,
  });
  sessionRows.add(sessionId);
  const iat = Math.floor(Date.now() / 1000);
  const token = await signSessionJwt(
    {
      id: userId,
      role: opts.role ?? "USER",
      permissions,
      provider: "credentials",
      sessionId,
      expiresAt: iat + 86_400,
    },
    { expiresInSeconds: 7_200, iat },
  );
  return { userId, token };
}

const COOKIE = getSessionCookieName();

// ── business-model stubs ────────────────────────────────────────────────────
const settings = new Map<string, string>();
let claimThrows = false; // the claim write fails (a transient DB error after the vote committed)
let onLock: (() => void) | null = null; // runs when a transaction takes the title's advisory lock
const settingModel = {
  findUnique: async (args: { where: { key: string } }) => {
    rec("setting.findUnique", args);
    const v = settings.get(args.where.key);
    return v === undefined ? null : { key: args.where.key, value: v };
  },
  upsert: async (args: { where: { key: string }; create: { key: string; value: string }; update: { value: string } }) => {
    rec("setting.upsert", args);
    if (claimThrows && args.where.key.startsWith("deletionVoteNotified:")) throw new Error("claim write failed");
    settings.set(args.where.key, args.create.value);
    return { key: args.where.key, value: args.create.value };
  },
  findMany: async (args: { where: { key: { in?: string[]; startsWith?: string } } }) => {
    rec("setting.findMany", args);
    const k = args.where.key;
    if (k.startsWith !== undefined) {
      return [...settings.entries()].filter(([key]) => key.startsWith(k.startsWith!)).map(([key, value]) => ({ key, value }));
    }
    return (k.in ?? [])
      .filter((k) => settings.has(k))
      .map((k) => ({ key: k, value: settings.get(k) }));
  },
  createMany: async (args: { data: { key: string; value: string }[]; skipDuplicates?: boolean }) => {
    rec("setting.createMany", args);
    return { count: 0 };
  },
  deleteMany: async (args: { where: { key: string | { in: string[] } } }) => {
    rec("setting.deleteMany", args);
    const keys = typeof args.where.key === "string" ? [args.where.key] : args.where.key.in;
    for (const k of keys) settings.delete(k);
    return { count: keys.length };
  },
};
shadowPrismaModel(prisma, "setting", settingModel);

// The notification outbox (outbox.ts): the claim's transaction queues the
// alert here; it is deleted once the alert was handed to the senders.
const outboxRows = new Map<string, { kind: string; channel: string; userId: string | null; payload: unknown }>();
const outboxModel = {
  upsert: async (args: { where: { dedupeKey: string }; create: { kind: string; channel: string; userId: string | null; payload: unknown } }) => {
    rec("outbox.upsert", args);
    outboxRows.set(args.where.dedupeKey, args.create);
    return args.create;
  },
  deleteMany: async (args: { where: { dedupeKey: { in: string[] } } }) => {
    rec("outbox.deleteMany", args);
    let count = 0;
    for (const key of args.where.dedupeKey.in) count += outboxRows.delete(key) ? 1 : 0;
    return { count };
  },
};
shadowPrismaModel(prisma, "outbox", outboxModel);
const VOTE_ALERT_KEY = "vote.threshold:603:MOVIE:all";

let voteSeq = 0;
let voteCreateImpl: (args: { data: Record<string, unknown> }) => Promise<Record<string, unknown>> = async (args) => ({
  id: `vote-${++voteSeq}`,
  createdAt: new Date(),
  ...args.data,
});
let voteCounts: number[] = []; // shifted per deletionVote.count call; empty ⇒ 0
let voteDeleteCount = 1; // deletionVote.deleteMany result (the caller's own vote rows removed)
let groupRows: Array<{ tmdbId: number; mediaType: string; _count: { id: number }; _max: { createdAt: Date } }> = [];
let repRows: Array<{ tmdbId: number; mediaType: string; title: string; posterPath: string | null }> = [];
let userVoteRows: Array<{ tmdbId: number; mediaType: string; id: string; reason: string | null }> = [];
let otherReasonRows: Array<{ tmdbId: number; mediaType: string; id: string; reason: string | null }> = [];
const deletionVoteModel = {
  create: async (args: { data: Record<string, unknown> }) => {
    rec("deletionVote.create", args);
    return voteCreateImpl(args);
  },
  count: async (args: unknown) => {
    rec("deletionVote.count", args);
    return voteCounts.shift() ?? 0;
  },
  deleteMany: async (args: unknown) => {
    rec("deletionVote.deleteMany", args);
    return { count: voteDeleteCount };
  },
  groupBy: async (args: { skip?: number }) => {
    rec("deletionVote.groupBy", args);
    // The paged list call carries skip/take; the total call does not.
    return args.skip !== undefined
      ? groupRows
      : groupRows.map((g) => ({ tmdbId: g.tmdbId, mediaType: g.mediaType, _count: g._count }));
  },
  findMany: async (args: { distinct?: string[]; take?: number; where?: { userId?: unknown; tmdbId?: number; mediaType?: string } }) => {
    rec("deletionVote.findMany", args);
    if (args.distinct) return repRows; // representative title/poster rows (and the voted-title reads)
    if (typeof args.where?.userId === "string") return userVoteRows; // the caller's own votes
    // Other users' recent reasons (userId: { not }), read per title.
    const w = args.where;
    // newest first, as the rows are listed; `take` bounds it like the real query.
    return otherReasonRows
      .filter((r) => w?.tmdbId === undefined || (r.tmdbId === w.tmdbId && r.mediaType === w.mediaType))
      .slice(0, args.take);
  },
};
shadowPrismaModel(prisma, "deletionVote", deletionVoteModel);
// The list's distinct-title COUNT (votes-list-data.ts countVotedTitles).
shadowPrismaClientMethod(prisma, "$queryRaw", async (...args: unknown[]) => {
  rec("$queryRaw", args);
  return [{ count: BigInt(groupRows.length) }];
});

let plexHas = true;
let jellyfinHas = false;
shadowPrismaModel(prisma, "plexLibraryItem", {
  findFirst: async (args: unknown) => {
    rec("plexLibraryItem.findFirst", args);
    return plexHas ? { tmdbId: 603, mediaType: "MOVIE" } : null;
  },
});
shadowPrismaModel(prisma, "jellyfinLibraryItem", {
  findFirst: async (args: unknown) => {
    rec("jellyfinLibraryItem.findFirst", args);
    return jellyfinHas ? { tmdbId: 603, mediaType: "MOVIE" } : null;
  },
});

let ownRequestRow: { id: string } | null = null;
shadowPrismaModel(prisma, "mediaRequest", {
  findFirst: async (args: unknown) => {
    rec("mediaRequest.findFirst", args);
    return ownRequestRow;
  },
});

shadowPrismaModel(prisma, "auditLog", {
  create: async (args: unknown) => {
    rec("auditLog.create", args);
    return {};
  },
});

// The first two lookup tiers of resolveMediaMeta (TmdbMediaCore, then the
// cached TMDB details blob). Both miss by default, so tests reach tier 3 (the
// live TMDB call). A test can set `metaRow` to prove the cached tier skips it.
let metaRow: { title: string; posterPath: string | null; releaseYear: string } | null = null;
shadowPrismaModel(prisma, "tmdbMediaCore", {
  findUnique: async () => metaRow,
});
shadowPrismaModel(prisma, "tmdbCache", {
  findUnique: async () => null,
  upsert: async (args: { where: { key: string } }) => args,
  deleteMany: async () => ({ count: 0 }),
});

// The winner's notify fan-out reads push subscriptions. Keeping the list empty
// makes that channel stop before any network call (each channel's internals
// are tested in push/email/discord-notify tests).
shadowPrismaModel(prisma, "pushSubscription", {
  findMany: async () => [],
});

// $transaction recording stub. Callback form: ops inside it are marked inTx.
// Array form (what PATCH dismiss uses): just awaits the already-started calls.
const txObj = {
  deletionVote: deletionVoteModel,
  setting: settingModel,
  outbox: outboxModel,
  $executeRaw: async (strings: readonly string[], ...values: unknown[]) => {
    rec("$executeRaw", { sql: strings.join("?"), values });
    onLock?.();
    return 1;
  },
};
shadowPrismaClientMethod(prisma, "$transaction", async (arg: unknown) => {
  txCalls++;
  if (Array.isArray(arg)) return Promise.all(arg);
  txDepth++;
  try {
    return await (arg as (tx: typeof txObj) => Promise<unknown>)(txObj);
  } finally {
    txDepth--;
  }
});

// Routes under test (imported AFTER every stub is in place).
const { GET: listVotes, POST: postVote } = await import("../src/app/api/votes/route.ts");
const { DELETE: deleteVote, PATCH: dismissVotes } = await import("../src/app/api/votes/[tmdbId]/route.ts");

// ── synthetic request scope with a recording afterContext ───────────────────
// maintenanceGuard calls cookies()/headers() (next/headers) and the winner
// path calls after() (next/server) — both need a live request store. This
// store has NO session cookie, so authActive() sees an anonymous visitor and
// the admin maintenance bypass never fires. Queued after() tasks are saved,
// not run; a test runs them itself when it needs to.
const afterTasks: Array<() => Promise<unknown>> = [];
function inScope<T>(fn: () => Promise<T>): Promise<T> {
  const workStore = {
    route: "/votes-route.test",
    forceStatic: false,
    dynamicShouldError: false,
    afterContext: {
      after: (task: unknown) => {
        afterTasks.push(typeof task === "function" ? (task as () => Promise<unknown>) : async () => task);
      },
    },
  };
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

// ── invocation helpers ──────────────────────────────────────────────────────
function votesReq(token: string | null, init: { method: string; body?: string; query?: string }): InstanceType<typeof NextRequest> {
  return new NextRequest(`http://localhost:3000/api/votes${init.query ?? ""}`, {
    method: init.method,
    headers: {
      ...(token ? { cookie: `${COOKIE}=${token}` } : {}),
      "content-type": "application/json",
    },
    ...(init.body !== undefined ? { body: init.body } : {}),
  });
}

async function post(token: string | null, body: unknown, rawBody?: string): Promise<Response> {
  const req = votesReq(token, { method: "POST", body: rawBody ?? JSON.stringify(body) });
  return inScope(() => postVote(req, undefined));
}

async function del(token: string, rawId: string, mediaType?: string): Promise<Response> {
  const req = new NextRequest(
    `http://localhost:3000/api/votes/${rawId}${mediaType ? `?mediaType=${mediaType}` : ""}`,
    { method: "DELETE", headers: { cookie: `${COOKIE}=${token}` } },
  );
  return inScope(() => deleteVote(req, { params: Promise.resolve({ tmdbId: rawId }) }));
}

async function dismiss(token: string, rawId: string, mediaType?: string): Promise<Response> {
  const req = new NextRequest(
    `http://localhost:3000/api/votes/${rawId}${mediaType ? `?mediaType=${mediaType}` : ""}`,
    { method: "PATCH", headers: { cookie: `${COOKIE}=${token}` } },
  );
  return inScope(() => dismissVotes(req, { params: Promise.resolve({ tmdbId: rawId }) }));
}

// A well-formed vote body with a genuine HMAC request token for this user.
function voteBody(userId: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  const tmdbId = (over.tmdbId as number) ?? 603;
  const mediaType = (over.mediaType as string) ?? "MOVIE";
  return { tmdbId, mediaType, _token: generateRequestToken(tmdbId, mediaType, userId), ...over };
}

function prismaKnownError(code: string): InstanceType<typeof Prisma.PrismaClientKnownRequestError> {
  return new Prisma.PrismaClientKnownRequestError(`stubbed prisma error ${code}`, {
    code,
    clientVersion: "0.0.0-test",
  });
}

const MOVIE_603 = { title: "The Matrix", poster_path: "/matrix.jpg", release_date: "1999-03-31" };

beforeEach(() => {
  ops.length = 0;
  txCalls = 0;
  txDepth = 0;
  afterTasks.length = 0;
  outboxRows.clear();
  fetchCalls.length = 0;
  warns.length = 0;
  errors.length = 0;
  settings.clear();
  onLock = null;
  claimThrows = false;
  voteCreateImpl = async (args) => ({ id: `vote-${++voteSeq}`, createdAt: new Date(), ...args.data });
  voteCounts = [];
  voteDeleteCount = 1;
  groupRows = [];
  repRows = [];
  userVoteRows = [];
  otherReasonRows = [];
  plexHas = true;
  jellyfinHas = false;
  ownRequestRow = null;
  invalidateFeatureFlagCache(); // the 10s flag memo would otherwise leak a prior test's toggle
  respond = (url) => {
    if (url.pathname === "/3/movie/603") return jsonResponse(MOVIE_603);
    throw new Error(`unexpected fetch to ${url.href} — script a responder`);
  };
});

// ── auth and pre-body gates ─────────────────────────────────────────────────

test("POST without a session → 401 Unauthorized; no business read or write ever runs", async () => {
  const res = await post(null, { tmdbId: 603, mediaType: "MOVIE" });
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: "Unauthorized" });
  assert.equal(ops.length, 0, "the handler body must never run unauthenticated (guardrail 6a)");
  assert.equal(afterTasks.length, 0);
});

test("feature.page.votes=false disables BOTH the vote POST and the un-vote DELETE with 403", async () => {
  settings.set("feature.page.votes", "false");
  const { userId, token } = await mintSession();

  const posted = await post(token, voteBody(userId));
  assert.equal(posted.status, 403);
  assert.deepEqual(await posted.json(), { error: "Deletion voting is disabled" });

  const removed = await del(token, "603", "MOVIE");
  assert.equal(removed.status, 403);
  assert.deepEqual(await removed.json(), { error: "Deletion voting is disabled" });
  assert.equal(opsOf("deletionVote.create").length, 0);
  assert.equal(opsOf("deletionVote.deleteMany").length, 0);
});

test("maintenance mode 503s a non-admin vote before any vote work", async () => {
  settings.set("maintenanceEnabled", "true");
  const { userId, token } = await mintSession();
  const res = await post(token, voteBody(userId));
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: "Service unavailable", message: "Under maintenance" });
  assert.equal(opsOf("deletionVote.create").length, 0);
});

test("the per-user vote rate limit honors the rateLimitRequests Setting and 429s with Retry-After", async () => {
  settings.set("rateLimitRequests", "1");
  const { token } = await mintSession();
  // Every POST entry consumes the bucket — even one that later fails validation.
  const first = await post(token, {});
  assert.equal(first.status, 400, "the first call passes the limiter and fails validation instead");
  const second = await post(token, {});
  assert.equal(second.status, 429);
  assert.equal(second.headers.get("retry-after"), "60");
  assert.deepEqual(await second.json(), { error: "Too many requests — try again later" });
});

// ── body handling (guardrail 30) and field validation ───────────────────────

test("body caps: oversized → 413, malformed → 400, empty → 400 (readJsonCapped, 16 KB)", async () => {
  const { token } = await mintSession();

  const oversized = await post(token, null, JSON.stringify({ pad: "x".repeat(17_000) }));
  assert.equal(oversized.status, 413);
  assert.deepEqual(await oversized.json(), { error: "Request body too large (max 16KB)" });

  const malformed = await post(token, null, "{not json");
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { error: "Invalid request body" });

  const empty = await inScope(() => postVote(votesReq(token, { method: "POST" }), undefined));
  assert.equal(empty.status, 400);
  assert.equal(opsOf("deletionVote.create").length, 0);
});

test("field validation 400s: missing ids, non-integer tmdbId, junk mediaType, over-long reason", async () => {
  const { userId, token } = await mintSession();

  const missing = await post(token, {});
  assert.equal(missing.status, 400);
  assert.deepEqual(await missing.json(), { error: "tmdbId and mediaType are required" });

  const negative = await post(token, { ...voteBody(userId), tmdbId: -5 });
  assert.deepEqual(await negative.json(), { error: "tmdbId must be a positive integer" });
  const fractional = await post(token, { ...voteBody(userId), tmdbId: 1.5 });
  assert.equal(fractional.status, 400);

  const lowercase = await post(token, { tmdbId: 603, mediaType: "movie", _token: "x" });
  assert.deepEqual(await lowercase.json(), { error: "mediaType must be MOVIE or TV" });

  const longReason = await post(token, voteBody(userId, { reason: "r".repeat(201) }));
  assert.deepEqual(await longReason.json(), { error: "reason must be a string under 200 characters" });
  assert.equal(opsOf("deletionVote.create").length, 0);
});

test("an INT4-overflowing tmdbId is a 400 on POST /api/votes and DELETE /api/votes/[tmdbId]", async () => {
  const { userId, token } = await mintSession();
  const big = await post(token, { ...voteBody(userId), tmdbId: 2_147_483_648 });
  assert.equal(big.status, 400);
  assert.equal(opsOf("deletionVote.create").length, 0);
  const del400 = await del(token, "2147483648", "MOVIE");
  assert.equal(del400.status, 400);
  assert.equal(opsOf("deletionVote.deleteMany").length, 0);
  const admin = await mintSession({ role: "ADMIN" });
  const dismissed = await dismiss(admin.token, "2147483648", "MOVIE");
  assert.equal(dismissed.status, 400);
  assert.equal(opsOf("deletionVote.deleteMany").length, 0);
});

// parseInt read "550abc" and "1.5" as 550 and 1, so one title answered under
// paths that weren't its own. Only the canonical spelling is a tmdbId.
test("DELETE /api/votes/[tmdbId] takes only a canonical id: a suffix, a fraction or a leading zero is a 400", async () => {
  const { token } = await mintSession();
  const admin = await mintSession({ role: "ADMIN" });
  for (const raw of ["550abc", "1.5", "0550", "1e3"]) {
    assert.equal((await del(token, raw, "MOVIE")).status, 400, raw);
    assert.equal((await dismiss(admin.token, raw, "MOVIE")).status, 400, raw);
  }
  assert.equal(opsOf("deletionVote.deleteMany").length, 0);
});

test("the request token is required and scoped to the caller: garbage, non-string and another user's token all 403", async () => {
  const { token } = await mintSession();
  const garbage = await post(token, { tmdbId: 603, mediaType: "MOVIE", _token: "deadbeef" });
  assert.equal(garbage.status, 403);
  assert.deepEqual(await garbage.json(), { error: "Invalid or expired request token" });

  // A TRUTHY non-string token is the case the old `!_token` guard missed:
  // verifyRequestToken → Buffer.from(a, "hex") throws ERR_INVALID_ARG_TYPE, which
  // escaped the handler as a 500. It must land on the same 403 as a bad string.
  for (const bad of [123, {}, true] as const) {
    const res = await post(token, { tmdbId: 603, mediaType: "MOVIE", _token: bad });
    assert.equal(res.status, 403, `non-string _token ${JSON.stringify(bad)} must 403, not 500`);
    assert.deepEqual(await res.json(), { error: "Invalid or expired request token" });
  }

  // A perfectly valid token minted for a DIFFERENT user must not transfer.
  const stolen = await post(token, {
    tmdbId: 603,
    mediaType: "MOVIE",
    _token: generateRequestToken(603, "MOVIE", "someone-else"),
  });
  assert.equal(stolen.status, 403);
  assert.equal(opsOf("deletionVote.create").length, 0);
});

// ── upstream/library preconditions ──────────────────────────────────────────

test("a TMDB-unverifiable title → 422 before any vote write (wire 404 → null)", async () => {
  respond = () => jsonResponse({ status_code: 34 }, 404);
  const { userId, token } = await mintSession();
  const res = await post(token, voteBody(userId));
  assert.equal(res.status, 422);
  assert.deepEqual(await res.json(), { error: "Could not verify media with TMDB" });
  assert.equal(fetchCalls.length, 1, "exactly one TMDB verification fetch");
  assert.equal(opsOf("deletionVote.create").length, 0);
});

test("the title must be in SOME library: neither → 422; a Jellyfin-only hit suffices", async () => {
  plexHas = false;
  jellyfinHas = false;
  const a = await mintSession();
  const nowhere = await post(a.token, voteBody(a.userId));
  assert.equal(nowhere.status, 422);
  assert.deepEqual(await nowhere.json(), { error: "Media is not in any library" });
  assert.equal(opsOf("deletionVote.create").length, 0);

  // A Jellyfin-only install (zero Plex rows) must still allow the vote.
  jellyfinHas = true;
  const b = await mintSession();
  const jellyfinOnly = await post(b.token, voteBody(b.userId));
  assert.equal(jellyfinOnly.status, 201);
});

test("a warm TmdbMediaCore row serves the vote's metadata WITHOUT touching the TMDB wire (three-tier resolver)", async () => {
  // The route resolves via resolveMediaMeta, not a direct live verify — a vote
  // targets a title the voter just viewed, so the metadata is almost always
  // already local, and a TMDB outage must not 422 votes for known titles.
  metaRow = { title: "Core Matrix", posterPath: "/core.jpg", releaseYear: "1999" };
  respond = () => { throw new Error("the wire must not be touched when tier 1 serves"); };
  try {
    const { userId, token } = await mintSession();
    const res = await post(token, voteBody(userId));
    assert.equal(res.status, 201);
    assert.equal(fetchCalls.length, 0, "tier 1 (TmdbMediaCore) must short-circuit the live verify");
    const body = (await res.json()) as { title: string; posterPath: string | null };
    assert.equal(body.title, "Core Matrix");
    assert.equal(body.posterPath, "/core.jpg");
  } finally {
    metaRow = null;
  }
});

test("a user who ever requested the title cannot vote to delete it (403)", async () => {
  ownRequestRow = { id: "req-1" };
  const { userId, token } = await mintSession();
  const res = await post(token, voteBody(userId));
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: "Cannot vote to delete your own request" });
  assert.equal(opsOf("deletionVote.create").length, 0);
  assert.deepEqual((opsOf("mediaRequest.findFirst")[0].args as { where: unknown }).where, {
    tmdbId: 603,
    mediaType: "MOVIE",
    OR: [{ requestedBy: userId }, { filedBy: userId }],
  });
});

// ── the vote insert itself + guardrail 23 ───────────────────────────────────

test("a valid vote commits as ONE bare create — no $transaction around it — and 201s the row", async () => {
  const { userId, token } = await mintSession();
  const res = await post(token, voteBody(userId, { reason: "Low quality rip" }));
  assert.equal(res.status, 201);

  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.tmdbId, 603);
  assert.equal(body.mediaType, "MOVIE");
  assert.equal(body.title, "The Matrix");
  assert.equal(body.posterPath, "/matrix.jpg");
  assert.equal(body.userId, userId);
  assert.equal(body.reason, "Low quality rip");
  assert.ok(typeof body.id === "string" && (body.id as string).startsWith("vote-"));

  const creates = opsOf("deletionVote.create");
  assert.equal(creates.length, 1);
  assert.equal(creates[0].inTx, false, "the vote insert must NOT run inside a transaction");
  assert.equal(txCalls, 0, "guardrail 23: no interactive tx exists for a caught gate error to abort");
  assert.deepEqual((creates[0].args as { data: unknown }).data, {
    tmdbId: 603,
    mediaType: "MOVIE",
    title: "The Matrix",
    posterPath: "/matrix.jpg",
    userId,
    reason: "Low quality rip",
  });

  // No deletionVoteThreshold Setting configured ⇒ the gate never counts or claims.
  assert.equal(opsOf("deletionVote.count").length, 0);
  assert.equal(opsOf("setting.createMany").length, 0);
  assert.equal(afterTasks.length, 0);
});

test("a duplicate vote's P2002 propagates from the bare create and maps to 409 'Already voted'", async () => {
  voteCreateImpl = async () => { throw prismaKnownError("P2002"); };
  const { userId, token } = await mintSession();
  const res = await post(token, voteBody(userId));
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: "Already voted" });
  // The failed insert must not evaluate the threshold gate or enqueue notifies.
  assert.equal(opsOf("deletionVote.count").length, 0);
  assert.equal(opsOf("setting.createMany").length, 0);
  assert.equal(afterTasks.length, 0);
});

test("threshold WINNER: the gate runs strictly AFTER the create, claims under the title's lock with the threshold in the marker, recounts, and enqueues exactly one notify task that completes offline", async () => {
  settings.set("deletionVoteThreshold", "5");
  voteCounts = [5, 5, 5]; // count at threshold, the locked count, the recount
  const { userId, token } = await mintSession();

  const res = await post(token, voteBody(userId));
  assert.equal(res.status, 201);

  // Structural pin (guardrail 23): everything gate-shaped happens after the
  // committed insert, and the vote is in no transaction.
  const fromCreate = opNames().slice(opNames().indexOf("deletionVote.create"));
  assert.deepEqual(fromCreate, [
    "deletionVote.create",
    "setting.findUnique", // deletionVoteThreshold read
    "deletionVote.count",
    "setting.findUnique", // already-alerted check
    "$executeRaw", // the title's lock…
    "deletionVote.count", // …the count under it…
    "setting.findUnique", // …the marker under it…
    "setting.upsert", // …the claim…
    "outbox.upsert", // …and the alert it owes, in the claim's transaction
    "deletionVote.count", // the wipe-race recount, only after winning
  ]);
  // The claim's transaction: lock, count, marker read, and two writes that
  // cannot raise a duplicate-key error (both upserts).
  assert.deepEqual(ops.filter((o) => o.inTx).map((o) => o.op), ["$executeRaw", "deletionVote.count", "setting.findUnique", "setting.upsert", "outbox.upsert"]);
  assert.deepEqual(opsOf("$executeRaw")[0].args, { sql: "SELECT pg_advisory_xact_lock(4650, hashtext(?))", values: ["603:MOVIE"] });
  assert.equal(opsOf("setting.createMany").length, 0);
  assert.equal(txCalls, 1);
  const queued = outboxRows.get(VOTE_ALERT_KEY);
  assert.deepEqual(
    queued && { kind: queued.kind, channel: queued.channel, userId: queued.userId, payload: queued.payload },
    { kind: "vote.threshold", channel: "all", userId: null, payload: { title: "The Matrix", mediaType: "MOVIE", voteCount: 5, posterPath: "/matrix.jpg", tmdbId: 603 } },
    "the alert is owed from the moment the claim commits",
  );

  const claim = opsOf("setting.upsert").find((o) => (o.args as { where: { key: string } }).where.key.startsWith("deletionVoteNotified:"))!.args;
  assert.deepEqual(claim, {
    where: { key: "deletionVoteNotified:603:MOVIE" },
    create: { key: "deletionVoteNotified:603:MOVIE", value: "at:5" },
    update: { value: "at:5" },
  }, "the marker records the threshold it fired at");

  // Exactly one notify fan-out enqueued via after(); running it must
  // short-circuit every channel (nothing configured) without touching the wire.
  assert.equal(afterTasks.length, 1);
  const wireBefore = fetchCalls.length;
  await afterTasks[0]();
  assert.equal(fetchCalls.length, wireBefore, "unconfigured notify channels must never reach the network");
  assert.deepEqual(errors, [], "the notify fan-out must complete without channel errors");
  assert.equal(outboxRows.has(VOTE_ALERT_KEY), false, "a delivered alert is no longer owed");
});

test("a marker written under ANOTHER threshold is no claim: the title alerts again and the marker is rewritten for the current one", async () => {
  settings.set("deletionVoteThreshold", "5");
  settings.set("deletionVoteNotified:603:MOVIE", "at:3"); // fired when the threshold was 3
  voteCounts = [5, 5, 5];
  const { userId, token } = await mintSession();
  assert.equal((await post(token, voteBody(userId))).status, 201);
  assert.equal(settings.get("deletionVoteNotified:603:MOVIE"), "at:5");
  assert.equal(afterTasks.length, 1, "the new threshold's alert fires");

  // Now it stands for 5: the next vote claims nothing.
  ops.length = 0;
  afterTasks.length = 0;
  voteCounts = [6];
  const b = await mintSession();
  assert.equal((await post(b.token, voteBody(b.userId))).status, 201);
  assert.equal(txCalls, 1, "no second claim transaction");
  assert.equal(opsOf("setting.upsert").length, 0);
  assert.equal(afterTasks.length, 0);
});

test("a crash between the claim and the send leaves the alert queued; the drain's half sends it only while it is still owed", async () => {
  const { deliverQueuedVoteAlert } = await import("../src/lib/deletion-vote-threshold.ts");
  settings.set("deletionVoteThreshold", "5");
  voteCounts = [5, 5, 5];
  const { userId, token } = await mintSession();
  assert.equal((await post(token, voteBody(userId))).status, 201);
  // The process dies before after() runs: the row stays.
  assert.ok(outboxRows.has(VOTE_ALERT_KEY));
  const queued = outboxRows.get(VOTE_ALERT_KEY)!.payload as Parameters<typeof deliverQueuedVoteAlert>[0];
  const requeue = () => outboxRows.set(VOTE_ALERT_KEY, { kind: "vote.threshold", channel: "all", userId: null, payload: queued });

  // Still claimed and still over the threshold: sent, and the row goes.
  settings.set("deletionVoteNotified:603:MOVIE", "at:5");
  voteCounts = [6];
  assert.equal(await deliverQueuedVoteAlert(queued), true);
  assert.equal(outboxRows.has(VOTE_ALERT_KEY), false);

  // The votes are gone: dropped unsent.
  requeue();
  voteCounts = [2];
  assert.equal(await deliverQueuedVoteAlert(queued), false);
  assert.equal(outboxRows.has(VOTE_ALERT_KEY), false);

  // The claim was given back (a dismiss, or the title became available): dropped
  // without even counting, and the claim is NOT re-won.
  requeue();
  settings.delete("deletionVoteNotified:603:MOVIE");
  ops.length = 0;
  voteCounts = [9];
  assert.equal(await deliverQueuedVoteAlert(queued), false);
  assert.equal(opsOf("deletionVote.count").length, 0);
  assert.equal(opsOf("setting.createMany").length, 0);
  assert.equal(outboxRows.has(VOTE_ALERT_KEY), false);

  // The threshold changed since: the marker stands for the old one, so the
  // alert it queued is not owed — dropped without counting.
  requeue();
  settings.set("deletionVoteNotified:603:MOVIE", "at:5");
  settings.set("deletionVoteThreshold", "8");
  ops.length = 0;
  voteCounts = [9];
  assert.equal(await deliverQueuedVoteAlert(queued), false);
  assert.equal(opsOf("deletionVote.count").length, 0);

  // The threshold was switched off since.
  requeue();
  settings.delete("deletionVoteThreshold");
  assert.equal(await deliverQueuedVoteAlert(queued), false);
});

test("threshold LOSER (another caller claimed while this one waited on the lock): the vote STILL commits behind 201 and nothing is notified — the exact silent-rollback bug guardrail 23 documents", async () => {
  settings.set("deletionVoteThreshold", "5");
  voteCounts = [5, 5];
  // The winner commits its marker while this caller waits on the title's lock.
  onLock = () => { settings.set("deletionVoteNotified:603:MOVIE", "at:5"); };
  const { userId, token } = await mintSession();

  const res = await post(token, voteBody(userId));
  assert.equal(res.status, 201, "losing the notify claim must never fail the vote");
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.userId, userId, "the committed vote row is still returned");

  assert.equal(opsOf("deletionVote.create").length, 1, "the vote insert happened and nothing rolled it back");
  assert.equal(opsOf("deletionVote.create")[0].inTx, false, "the vote is in no tx whose abort could discard it");
  assert.equal(opsOf("setting.upsert").length, 0, "a loser writes no marker");
  assert.equal(opsOf("outbox.upsert").length, 0, "a loser queues nothing");
  assert.equal(opsOf("deletionVote.count").length, 2, "losers must not recount");
  assert.equal(afterTasks.length, 0, "only the single claim winner notifies");
});

test("a marker standing for the current threshold stops a later vote before any transaction", async () => {
  settings.set("deletionVoteThreshold", "5");
  settings.set("deletionVoteNotified:603:MOVIE", "at:5");
  voteCounts = [7];
  const { userId, token } = await mintSession();
  assert.equal((await post(token, voteBody(userId))).status, 201);
  assert.equal(txCalls, 0);
  assert.equal(afterTasks.length, 0);
});

test("a failing threshold alert never turns the committed vote into a 500", async () => {
  settings.set("deletionVoteThreshold", "5");
  voteCounts = [5, 5];
  claimThrows = true;
  const { userId, token } = await mintSession();

  const res = await post(token, voteBody(userId));
  assert.equal(res.status, 201);
  assert.equal(opsOf("deletionVote.create").length, 1);
  assert.ok(errors.some((e) => e.includes("[votes] threshold alert failed")), "the failure is logged, not thrown");
});

test("the gate stays quiet below the threshold, and the winner's recount suppresses a dismiss-raced alert", async () => {
  // Below threshold: no claim is even attempted.
  settings.set("deletionVoteThreshold", "5");
  voteCounts = [3];
  const a = await mintSession();
  const below = await post(a.token, voteBody(a.userId));
  assert.equal(below.status, 201);
  assert.equal(opsOf("setting.upsert").length, 0);
  assert.equal(afterTasks.length, 0);

  // Below threshold once the lock is held (an un-vote or dismiss got there
  // first): nothing claimed.
  ops.length = 0;
  voteCounts = [5, 4];
  const c = await mintSession();
  assert.equal((await post(c.token, voteBody(c.userId))).status, 201);
  assert.equal(opsOf("setting.upsert").length, 0, "the locked count decides");
  assert.equal(afterTasks.length, 0);

  // Winner whose RECOUNT dropped below threshold (a "now available" wipe raced
  // the claim): claim key created, but no alert for a title whose votes were wiped.
  ops.length = 0;
  voteCounts = [5, 5, 4, 4];
  const b = await mintSession();
  const raced = await post(b.token, voteBody(b.userId));
  assert.equal(raced.status, 201);
  assert.equal(opsOf("setting.upsert").length, 1, "the claim itself was won");
  assert.equal(opsOf("deletionVote.count").length, 4, "the recount ran, and the release counted again under the lock");
  assert.equal(afterTasks.length, 0, "a recount below threshold must not alert");
  assert.equal(outboxRows.has(VOTE_ALERT_KEY), false, "the alert the claim queued is taken back with the claim");
  assert.deepEqual(
    opsOf("setting.deleteMany").map((o) => (o.args as { where: { key: { in: string[] } } }).where.key.in),
    [["deletionVoteNotified:603:MOVIE"]],
    "the claim is given back so a real re-crossing alerts",
  );
});

test("a claim released after a dropped recount takes the title's lock and leaves a newer claimer's marker and queued alert alone", async () => {
  settings.set("deletionVoteThreshold", "3");
  // count, locked count, the unlocked recount (an un-vote re-armed meanwhile),
  // then the release's count under the lock: another voter re-crossed.
  voteCounts = [3, 3, 2, 3];
  let locks = 0;
  onLock = () => {
    locks++;
    // The second lock is the release's: before it, the newer voter took the
    // lock, found no marker and claimed the title again.
    if (locks === 2) {
      settings.set("deletionVoteNotified:603:MOVIE", "at:3");
      outboxRows.set(VOTE_ALERT_KEY, { kind: "vote.threshold", channel: "all", userId: null, payload: { title: "newer" } });
    }
  };
  const { userId, token } = await mintSession();
  assert.equal((await post(token, voteBody(userId))).status, 201);
  assert.equal(afterTasks.length, 0, "the dropped recount sends nothing itself");
  assert.equal(txCalls, 2, "the release is its own transaction");
  assert.equal(locks, 2, "the release takes the title's lock");
  assert.equal(settings.get("deletionVoteNotified:603:MOVIE"), "at:3", "the newer claim's marker stands");
  assert.ok(outboxRows.has(VOTE_ALERT_KEY), "the newer claim's queued alert is still owed");
  assert.equal(opsOf("setting.deleteMany").length, 0);
  assert.equal(opsOf("outbox.deleteMany").length, 0);
});

// ── DELETE /api/votes/[tmdbId] (un-vote) ────────────────────────────────────

test("DELETE validates its params: non-numeric tmdbId → 400, missing/junk mediaType → 400, no vote → 404", async () => {
  const { token } = await mintSession();

  const badId = await del(token, "abc", "MOVIE");
  assert.equal(badId.status, 400);
  assert.deepEqual(await badId.json(), { error: "Invalid tmdbId" });

  const noType = await del(token, "603");
  assert.equal(noType.status, 400);
  assert.deepEqual(await noType.json(), { error: "mediaType query param must be MOVIE or TV" });
  assert.equal(opsOf("deletionVote.deleteMany").length, 0, "param validation precedes the tx");

  voteDeleteCount = 0;
  const missing = await del(token, "603", "MOVIE");
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: "Vote not found" });
});

test("DELETE is rate-limited per user like every sibling mutation: the 61st un-vote in a minute is a 429 with Retry-After", async () => {
  const { token } = await mintSession();
  voteDeleteCount = 0;
  for (let i = 0; i < 60; i++) {
    assert.equal((await del(token, "603", "MOVIE")).status, 404, `call ${i + 1} is under the cap`);
  }
  const txBefore = opsOf("deletionVote.deleteMany").length;
  const limited = await del(token, "603", "MOVIE");
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("Retry-After"), "60");
  assert.equal(typeof (await limited.json()).error, "string");
  assert.equal(opsOf("deletionVote.deleteMany").length, txBefore, "a limited call never reaches the tx");
  // Another user's budget is untouched.
  const other = await mintSession();
  assert.equal((await del(other.token, "603", "MOVIE")).status, 404);
});

test("DELETE re-arms the one-shot notify gate INSIDE its tx when the tally drops below threshold, counting only under the title's lock", async () => {
  settings.set("deletionVoteThreshold", "2");
  settings.set("deletionVoteNotified:603:MOVIE", "at:2");
  voteDeleteCount = 1;
  voteCounts = [1]; // remaining after removal < threshold
  const { userId, token } = await mintSession();

  const res = await del(token, "603", "MOVIE");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });

  const removed = opsOf("deletionVote.deleteMany")[0];
  assert.equal(removed.inTx, true);
  assert.deepEqual((removed.args as { where: unknown }).where, {
    tmdbId: 603,
    mediaType: "MOVIE",
    userId,
  });
  // Delete, THEN the lock, THEN the count: two concurrent un-votes are
  // decided one after the other, the second counting with the first committed.
  const txOps = ops.filter((o) => o.inTx).map((o) => o.op);
  assert.deepEqual(txOps, ["deletionVote.deleteMany", "$executeRaw", "setting.findUnique", "setting.findUnique", "deletionVote.count", "setting.deleteMany"]);
  assert.deepEqual(opsOf("$executeRaw")[0].args, { sql: "SELECT pg_advisory_xact_lock(4650, hashtext(?))", values: ["603:MOVIE"] });
  const rearm = opsOf("setting.deleteMany");
  assert.equal(rearm.length, 1, "the claim key must be cleared so a future re-crossing can alert again");
  assert.equal(rearm[0].inTx, true, "the re-arm must be atomic with the vote removal");
  assert.deepEqual((rearm[0].args as { where: unknown }).where, {
    key: "deletionVoteNotified:603:MOVIE",
  });
});

test("DELETE leaves the claim key alone when the tally stays at/above threshold, and counts nothing when no marker stands", async () => {
  settings.set("deletionVoteThreshold", "2");
  settings.set("deletionVoteNotified:603:MOVIE", "at:2");
  voteCounts = [2]; // still at threshold after removal
  const a = await mintSession();
  const still = await del(a.token, "603", "MOVIE");
  assert.equal(still.status, 200);
  assert.equal(opsOf("setting.deleteMany").length, 0, "an armed gate above threshold must stay armed");

  ops.length = 0;
  settings.delete("deletionVoteNotified:603:MOVIE");
  const b = await mintSession();
  const noMarker = await del(b.token, "603", "MOVIE");
  assert.equal(noMarker.status, 200);
  assert.equal(opsOf("deletionVote.count").length, 0, "no marker ⇒ nothing to re-arm, no count");
  assert.equal(opsOf("setting.deleteMany").length, 0);
});

test("DELETE with the threshold switched off still re-arms a title below the threshold its marker fired at", async () => {
  settings.set("deletionVoteNotified:603:MOVIE", "at:3");
  voteCounts = [2];
  const { token } = await mintSession();
  assert.equal((await del(token, "603", "MOVIE")).status, 200);
  assert.equal(settings.has("deletionVoteNotified:603:MOVIE"), false, "2 votes left, under the 3 it fired at");

  // At or over the threshold it fired at, it stays.
  ops.length = 0;
  settings.set("deletionVoteNotified:603:MOVIE", "at:3");
  voteCounts = [3];
  const b = await mintSession();
  assert.equal((await del(b.token, "603", "MOVIE")).status, 200);
  assert.equal(settings.has("deletionVoteNotified:603:MOVIE"), true);
});

// ── PATCH /api/votes/[tmdbId] (admin dismiss-all) ───────────────────────────

test("PATCH is admin-only (USER → 403) and dismisses votes + claim key together, reporting the count and auditing", async () => {
  const user = await mintSession({ role: "USER" });
  const denied = await dismiss(user.token, "603", "MOVIE");
  assert.equal(denied.status, 403);
  assert.deepEqual(await denied.json(), { error: "Forbidden" });
  assert.equal(opsOf("deletionVote.deleteMany").length, 0);

  voteDeleteCount = 4;
  const admin = await mintSession({ role: "ADMIN" });
  const res = await dismiss(admin.token, "603", "MOVIE");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, dismissed: 4 });
  assert.equal(txCalls >= 1, true, "the dismiss pairs both deletes in one $transaction");
  assert.deepEqual(
    ops.filter((o) => o.inTx).map((o) => o.op),
    ["deletionVote.deleteMany", "$executeRaw", "setting.deleteMany"],
    "the votes, then the title's lock (so no claim writes the marker back between them), then the marker",
  );
  assert.deepEqual((opsOf("deletionVote.deleteMany")[0].args as { where: unknown }).where, {
    tmdbId: 603,
    mediaType: "MOVIE",
  });
  assert.deepEqual((opsOf("setting.deleteMany")[0].args as { where: unknown }).where, {
    key: "deletionVoteNotified:603:MOVIE",
  });
  // logAudit is fire-and-forget (guardrail 26's swallowing variant) — give the
  // microtask a beat, then confirm the audit row was written.
  await new Promise((resolve) => setImmediate(resolve));
  const audit = opsOf("auditLog.create");
  assert.equal(audit.length, 1);
  assert.equal((audit[0].args as { data: { action: string } }).data.action, "VOTE_DISMISS_ALL");
});

// ── GET /api/votes (grouped list) ───────────────────────────────────────────

test("GET groups votes with voteCount, the caller's own vote/reason, and others' reasons deduped and capped at 3", async () => {
  const now = new Date();
  groupRows = [
    { tmdbId: 603, mediaType: "MOVIE", _count: { id: 4 }, _max: { createdAt: now } },
    { tmdbId: 1399, mediaType: "TV", _count: { id: 2 }, _max: { createdAt: now } },
  ];
  repRows = [
    { tmdbId: 603, mediaType: "MOVIE", title: "The Matrix", posterPath: "/matrix.jpg" },
    { tmdbId: 1399, mediaType: "TV", title: "Game of Thrones", posterPath: null },
  ];
  userVoteRows = [{ tmdbId: 603, mediaType: "MOVIE", id: "vote-9", reason: "my own reason" }];
  otherReasonRows = [
    { tmdbId: 603, mediaType: "MOVIE", id: "v-a", reason: "bad encode" },
    { tmdbId: 603, mediaType: "MOVIE", id: "v-b", reason: "bad encode" }, // duplicate → deduped (keeps the newest, v-a)
    { tmdbId: 603, mediaType: "MOVIE", id: "v-c", reason: "   " }, // whitespace-only → dropped
    { tmdbId: 603, mediaType: "MOVIE", id: "v-d", reason: "wrong cut" },
    { tmdbId: 603, mediaType: "MOVIE", id: "v-e", reason: "nobody watches it" },
    { tmdbId: 603, mediaType: "MOVIE", id: "v-f", reason: "a fourth reason past the cap" },
  ];

  const { token } = await mintSession();
  const res = await inScope(() =>
    listVotes(votesReq(token, { method: "GET" }), undefined),
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    items: Array<Record<string, unknown>>;
    total: number;
    page: number;
    pageSize: number;
  };
  assert.equal(body.total, 2);
  assert.equal(body.page, 1);
  assert.equal(body.pageSize, 40);
  assert.deepEqual(body.items[0], {
    tmdbId: 603,
    mediaType: "MOVIE",
    title: "The Matrix",
    posterPath: "/matrix.jpg",
    voteCount: 4,
    userVoted: true,
    userReason: "my own reason",
    reasons: ["bad encode", "wrong cut", "nobody watches it"],
    // Same list with each reason's vote id — what POST /api/report
    // `vote_reason` needs (it 404s anything that isn't a DeletionVote id).
    reasonEntries: [
      { id: "v-a", reason: "bad encode" },
      { id: "v-d", reason: "wrong cut" },
      { id: "v-e", reason: "nobody watches it" },
    ],
  });
  assert.deepEqual(body.items[1], {
    tmdbId: 1399,
    mediaType: "TV",
    title: "Game of Thrones",
    posterPath: null,
    voteCount: 2,
    userVoted: false,
    userReason: null,
    reasons: [],
    reasonEntries: [],
  });
  // The other-reasons read must select the vote id, or the entries carry none.
  const otherReasonsReads = opsOf("deletionVote.findMany").filter(
    (o) => (o.args as { where?: { reason?: unknown } }).where?.reason !== undefined,
  );
  assert.equal((otherReasonsReads[0]?.args as { select?: { id?: boolean } })?.select?.id, true);
  // One read per title on the page, so no title's reasons depend on another's.
  assert.deepEqual(
    otherReasonsReads.map((o) => { const w = (o.args as { where: { tmdbId: number; mediaType: string } }).where; return `${w.mediaType}:${w.tmdbId}`; }).sort(),
    ["MOVIE:603", "TV:1399"],
  );
});

test("GET shows each title its own other-voters' reasons: a heavily voted title on the page can't crowd another's out", async () => {
  const now = new Date();
  groupRows = [
    { tmdbId: 1, mediaType: "MOVIE", _count: { id: 300 }, _max: { createdAt: now } },
    { tmdbId: 2, mediaType: "MOVIE", _count: { id: 1 }, _max: { createdAt: now } },
  ];
  repRows = [];
  userVoteRows = [];
  // 300 newer reasoned votes on title 1, then the one on title 2.
  otherReasonRows = [
    ...Array.from({ length: 300 }, (_, i) => ({ tmdbId: 1, mediaType: "MOVIE", id: `busy-${i}`, reason: `reason ${i}` })),
    { tmdbId: 2, mediaType: "MOVIE", id: "quiet-1", reason: "never watched" },
  ];
  const { token } = await mintSession();
  const res = await inScope(() => listVotes(votesReq(token, { method: "GET" }), undefined));
  const body = (await res.json()) as { items: Array<{ tmdbId: number; reasons: string[] }> };
  assert.deepEqual(body.items.find((i) => i.tmdbId === 2)?.reasons, ["never watched"]);
  assert.equal(body.items.find((i) => i.tmdbId === 1)?.reasons.length, 3);
});

test("GET on an unrestricted deployment counts the voted titles with one COUNT, not a read of every voted title", async () => {
  const now = new Date();
  groupRows = [{ tmdbId: 603, mediaType: "MOVIE", _count: { id: 2 }, _max: { createdAt: now } }];
  const { token } = await mintSession();
  const body = (await (await inScope(() => listVotes(votesReq(token, { method: "GET" }), undefined))).json()) as { total: number };
  assert.equal(body.total, 1);
  assert.equal(opsOf("$queryRaw").length, 1);
  const unpaged = opsOf("deletionVote.groupBy").filter((o) => (o.args as { skip?: number }).skip === undefined);
  assert.equal(unpaged.length, 0, "no groupBy over every voted title");
  assert.equal(opsOf("deletionVote.findMany").filter((o) => (o.args as { take?: number }).take === undefined && (o.args as { distinct?: unknown }).distinct !== undefined && (o.args as { where?: { OR?: unknown } }).where?.OR === undefined).length, 0);
});

test("GET reads each title's representative row newest-first, so the shown title is deterministic", async () => {
  groupRows = [{ tmdbId: 603, mediaType: "MOVIE", _count: { id: 2 }, _max: { createdAt: new Date() } }];
  const { token } = await mintSession();
  await inScope(() => listVotes(votesReq(token, { method: "GET" }), undefined));
  const rep = opsOf("deletionVote.findMany").find(
    (o) => (o.args as { distinct?: unknown; where?: { OR?: unknown } }).distinct !== undefined && (o.args as { where?: { OR?: unknown } }).where?.OR !== undefined,
  );
  assert.ok(rep, "the representative read ran");
  assert.deepEqual((rep.args as { orderBy?: unknown }).orderBy, { createdAt: "desc" });
});

test("GET scopes ?mine=1 to the caller, filters ?q= by title, and falls back to the votes sort on junk", async () => {
  const { userId, token } = await mintSession();
  const res = await inScope(() =>
    listVotes(votesReq(token, { method: "GET", query: "?mine=1&q=matrix&sort=bogus" }), undefined),
  );
  assert.equal(res.status, 200);
  // The voted-titles read (the total and the guardrail-35 scope) runs first —
  // a distinct read of the caller's titles — and is what mine=1 and q= scope:
  // under the votes sort the paged call then counts EVERY voter's rows on those
  // titles, so it carries neither filter itself.
  const voted = opsOf("deletionVote.findMany").find((o) => (o.args as { distinct?: unknown }).distinct !== undefined)!.args as {
    where: { userId?: string; title?: { contains: string; mode: string } };
  };
  assert.equal(voted.where.userId, userId, "mine=1 must scope the voted-titles read to the caller");
  assert.deepEqual(voted.where.title, { contains: "matrix", mode: "insensitive" });
  const paged = opsOf("deletionVote.groupBy").find((o) => (o.args as { skip?: number }).skip !== undefined)!.args as {
    where: { userId?: string; title?: unknown; OR?: unknown };
    orderBy: unknown;
  };
  assert.equal(paged.where.userId, undefined, "the by-count page must not count only the caller's own row");
  assert.equal(paged.where.title, undefined);
  assert.deepEqual(paged.where.OR, [], "no voted title selects nothing");
  // The whole group key is a deliberate secondary sort, not incidental: groups tied
  // on _count (most titles sit at 1-2 votes) otherwise have no total order, so page=1
  // and page=2 can return them in different sequences and OFFSET paging duplicates one
  // row while skipping another. Same tiebreaker discipline as the play-history
  // list query. `mediaType` is required alongside `tmdbId` because groupBy keys on
  // both, and a MOVIE and a TV group can share one TMDB id. The FIRST element is what
  // pins the "unknown sort falls back to votes" behaviour this test is actually about.
  assert.deepEqual(
    paged.orderBy,
    [{ _count: { id: "desc" } }, { tmdbId: "asc" }, { mediaType: "asc" }],
    "an unknown sort falls back to 'votes', with the full group key as the paging tiebreaker",
  );
  const body = (await res.json()) as { items: unknown[]; total: number };
  assert.deepEqual(body.items, []);
  assert.equal(body.total, 0);
});

// Under mine=1 the caller holds exactly one row per title
// (@@unique([tmdbId, mediaType, userId])), so a caller-scoped groupBy ties every
// group at _count 1 and "most votes" fell through to tmdbId order, while the
// badge showed the real totals. A small groupBy that honours where/orderBy/skip
// stands in for Postgres here, so the ORDER is what is asserted.
type VoteRow = { tmdbId: number; mediaType: "MOVIE" | "TV"; userId: string; createdAt: Date; title?: string };
type KeyIn = { mediaType: string; tmdbId: { in: number[] } };
function voteRowMatches(r: VoteRow, w: Record<string, unknown>): boolean {
  const inKeys = (keys: KeyIn[]) => keys.some((k) => k.mediaType === r.mediaType && k.tmdbId.in.includes(r.tmdbId));
  if (typeof w.userId === "string" && r.userId !== w.userId) return false;
  const title = w.title as { contains: string } | undefined;
  if (title && !(r.title ?? "").toLowerCase().includes(title.contains.toLowerCase())) return false;
  if (w.OR && !inKeys(w.OR as KeyIn[])) return false;
  if (w.NOT && inKeys((w.NOT as { OR: KeyIn[] }).OR)) return false;
  if (w.AND && !(w.AND as Record<string, unknown>[]).every((x) => voteRowMatches(r, x))) return false;
  return true;
}
function groupVoteRows(rows: VoteRow[], args: { where?: Record<string, unknown>; orderBy?: Array<Record<string, unknown>>; skip?: number; take?: number }) {
  const groups = new Map<string, { tmdbId: number; mediaType: string; _count: { id: number }; _max: { createdAt: Date } }>();
  for (const r of rows.filter((x) => voteRowMatches(x, args.where ?? {}))) {
    const k = `${r.mediaType}:${r.tmdbId}`;
    const g = groups.get(k) ?? { tmdbId: r.tmdbId, mediaType: r.mediaType, _count: { id: 0 }, _max: { createdAt: r.createdAt } };
    g._count.id++;
    if (r.createdAt > g._max.createdAt) g._max.createdAt = r.createdAt;
    groups.set(k, g);
  }
  const keyOf = (g: { tmdbId: number; mediaType: string; _count: { id: number }; _max: { createdAt: Date } }, o: Record<string, unknown>): [number | string, string] => {
    if (o._count) return [g._count.id, (o._count as { id: string }).id];
    if (o._max) return [g._max.createdAt.getTime(), (o._max as { createdAt: string }).createdAt];
    if (o.tmdbId) return [g.tmdbId, o.tmdbId as string];
    return [g.mediaType, o.mediaType as string];
  };
  const sorted = [...groups.values()].sort((a, b) => {
    for (const o of args.orderBy ?? []) {
      const [x, dir] = keyOf(a, o);
      const [y] = keyOf(b, o);
      if (x !== y) return (x < y ? -1 : 1) * (dir === "desc" ? -1 : 1);
    }
    return 0;
  });
  return args.skip === undefined ? sorted : sorted.slice(args.skip, args.skip + (args.take ?? sorted.length));
}

test("GET ?mine=1 sorted by votes orders the caller's titles by their REAL vote totals", async () => {
  const { userId, token } = await mintSession();
  const rows: VoteRow[] = [
    { tmdbId: 101, mediaType: "MOVIE", userId, createdAt: new Date("2026-01-03T00:00:00Z") },
    { tmdbId: 202, mediaType: "MOVIE", userId, createdAt: new Date("2026-01-01T00:00:00Z") },
    { tmdbId: 202, mediaType: "MOVIE", userId: "other-a", createdAt: new Date("2026-01-02T00:00:00Z") },
    { tmdbId: 202, mediaType: "MOVIE", userId: "other-b", createdAt: new Date("2026-01-02T00:00:00Z") },
    // Not the caller's title: never on their list, however many votes it holds.
    { tmdbId: 303, mediaType: "MOVIE", userId: "other-a", createdAt: new Date("2026-01-02T00:00:00Z") },
  ];
  repRows = [
    { tmdbId: 101, mediaType: "MOVIE", title: "One Vote", posterPath: null },
    { tmdbId: 202, mediaType: "MOVIE", title: "Three Votes", posterPath: null },
  ];
  userVoteRows = [
    { tmdbId: 101, mediaType: "MOVIE", id: "v-101", reason: null },
    { tmdbId: 202, mediaType: "MOVIE", id: "v-202", reason: null },
  ];
  const stockGroupBy = deletionVoteModel.groupBy;
  deletionVoteModel.groupBy = (async (args: Parameters<typeof groupVoteRows>[1]) => {
    rec("deletionVote.groupBy", args);
    return groupVoteRows(rows, args);
  }) as typeof deletionVoteModel.groupBy;
  try {
    const res = await inScope(() =>
      listVotes(votesReq(token, { method: "GET", query: "?mine=1&sort=votes" }), undefined),
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as { items: Array<{ tmdbId: number; voteCount: number; userVoted: boolean }>; total: number };
    assert.deepEqual(
      body.items.map((i) => [i.tmdbId, i.voteCount, i.userVoted]),
      [[202, 3, true], [101, 1, true]],
      "the 3-vote title must lead, with its real total",
    );
    assert.equal(body.total, 2);
  } finally {
    deletionVoteModel.groupBy = stockGroupBy;
  }
});

test("GET ?q= picks titles, and each one keeps every vote — also those cast under its old name", async () => {
  const { token } = await mintSession();
  const at = (d: number) => new Date(Date.UTC(2026, 0, d));
  const rows: VoteRow[] = [
    // Renamed on TMDB after two of its three votes.
    { tmdbId: 101, mediaType: "MOVIE", userId: "a", createdAt: at(1), title: "Working Title" },
    { tmdbId: 101, mediaType: "MOVIE", userId: "b", createdAt: at(2), title: "Working Title" },
    { tmdbId: 101, mediaType: "MOVIE", userId: "c", createdAt: at(3), title: "Dune: Final" },
    { tmdbId: 202, mediaType: "MOVIE", userId: "a", createdAt: at(4), title: "Dune: Other" },
    { tmdbId: 202, mediaType: "MOVIE", userId: "b", createdAt: at(4), title: "Dune: Other" },
    { tmdbId: 303, mediaType: "MOVIE", userId: "a", createdAt: at(5), title: "Unrelated" },
  ];
  repRows = [
    { tmdbId: 101, mediaType: "MOVIE", title: "Dune: Final", posterPath: null },
    { tmdbId: 202, mediaType: "MOVIE", title: "Dune: Other", posterPath: null },
  ];
  const stockGroupBy = deletionVoteModel.groupBy;
  deletionVoteModel.groupBy = (async (args: Parameters<typeof groupVoteRows>[1]) => {
    rec("deletionVote.groupBy", args);
    return groupVoteRows(rows, args);
  }) as typeof deletionVoteModel.groupBy;
  try {
    const res = await inScope(() =>
      listVotes(votesReq(token, { method: "GET", query: "?q=dune&sort=votes" }), undefined),
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as { items: Array<{ tmdbId: number; voteCount: number }>; total: number };
    assert.deepEqual(body.items.map((i) => [i.tmdbId, i.voteCount]), [[101, 3], [202, 2]]);
    assert.equal(body.total, 2);
  } finally {
    deletionVoteModel.groupBy = stockGroupBy;
  }
});

test("GET ?sort=recent orders by newest vote and carries the same full-group-key tiebreaker", async () => {
  const { token } = await mintSession();
  const res = await inScope(() =>
    listVotes(votesReq(token, { method: "GET", query: "?sort=recent" }), undefined),
  );
  assert.equal(res.status, 200);
  const paged = opsOf("deletionVote.groupBy").find((o) => (o.args as { skip?: number }).skip !== undefined)!.args as { orderBy: unknown };
  assert.deepEqual(
    paged.orderBy,
    [{ _max: { createdAt: "desc" } }, { tmdbId: "asc" }, { mediaType: "asc" }],
    "the recent sort needs the same total order as the votes sort or OFFSET paging skips rows",
  );
});
