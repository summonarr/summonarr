// Route-level unit tests for the issue-report API:
//   POST /api/issues                 — file an issue (the reporter chokepoint)
//   GET  /api/issues                 — the reporter-scoped vs. MANAGE_ISSUES list
//   PATCH /api/issues/[id]           — status transitions + refetch (withIssueAdmin)
//   POST  /api/issues/[id]/messages  — thread replies (withAuth + ownership)
//   POST  /api/issues/[id]/releases  — the "Replace" grab (withIssueAdmin, IssueGrab)
//   POST  /api/issues/[id]/claim     — claim / release an issue for an admin
//
// What THIS file pins (contracts none of the leaf tests reach):
//   - guardrail 6a: the wrappers gate every handler. POST/GET /api/issues and
//     the messages POST are withAuth (any authenticated user); a missing session
//     is 401 before the body runs. PATCH + releases are withIssueAdmin — a plain
//     USER (no MANAGE_ISSUES bit) is 403, an ISSUE_ADMIN/ADMIN passes. The
//     messages POST is withAuth but self-enforces ownership (non-reporter, non
//     admin ⇒ 403). Wrapper mechanics themselves are owned by tests/
//     api-auth.test.mts; here they're invoked as real route functions.
//   - guardrail 30: the create body cap (65 536) 413s an oversized body and the
//     readJsonCapped 400s malformed JSON, ahead of any DB write. body-size.ts's
//     own limits are owned by tests/body-size.test.mts.
//   - guardrail 26: the routes audit with the SWALLOWING logAudit AFTER their
//     mutation has committed — a thrown audit write must NOT turn a successful
//     transition into a 500. Pinned by making auditLog.create throw and asserting
//     the PATCH still returns the updated issue.
//   - guardrail 32: the releases grab is instance-slug-scoped — an invalid slug
//     is 400, a valid-but-unconfigured named instance is 422, and the resolved
//     slug lands in IssueGrab.arrInstance. (Request-time instance routing is
//     owned by tests/requests-route.test.mts.)
//   - the created Issue row shape: tmdbId/title/posterPath come from the TMDB
//     verify, tvdbId is resolved SERVER-SIDE (never client-supplied) and is null
//     when Sonarr is unconfigured, and the admin new-issue notify fan-out is
//     enqueued via after() and reached but short-circuits offline (channel
//     internals are owned by tests/push.test.mts / email / discord-notify).
//   - the "notify the other party" inbox write: an admin reply / a resolve
//     writes an in-app Notification row for the reporter, and a self-action
//     (issue-admin acting on their OWN reported issue) suppresses it.
//   - POST /api/issues/[id]/claim's OPTIONAL `expectedClaimedBy` precondition:
//     a stale expectation is refused 409 before any write, a matching one still
//     toggles, and an ABSENT key keeps the original body-less contract intact.
//
// Harness mirrors tests/requests-route.test.mts: withAuth/withIssueAdmin handlers
// invoked as real route functions over in-memory prisma stubs + a REAL signed
// session JWT; maintenanceGuard's cookies() and the notify after() run inside a
// synthetic work/request async-storage scope whose work store records after()
// tasks; dns.lookup is stubbed and globalThis.fetch is a recording thrower — the
// only wire the happy paths permit is the scripted TMDB verify (and one scripted
// Radarr grab), and every test asserts its wire budget.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { AsyncLocalStorage } from "node:async_hooks";
import dns from "node:dns/promises";

// Next's async-local-storage shim captures globalThis.AsyncLocalStorage at
// module load — assign it BEFORE anything pulls in next/*.
(globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage = AsyncLocalStorage;

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32); // prisma.ts pulls in token-crypto
process.env.NEXTAUTH_SECRET = "issues-routes-test-secret-0123456789abcdef"; // session JWT HMAC
process.env.AUTH_URL = "http://localhost:3000"; // insecure context → unprefixed cookie name
process.env.TRUST_PROXY = "true"; // silence rate-limit's module-load warning
process.env.TMDB_READ_TOKEN = "test-tmdb-read-token"; // tmdb.ts reads it at call time
(process.env as Record<string, string | undefined>).NODE_ENV = "test";

// ── DNS stub (tests/requests-route.test.mts pattern) — safe-fetch resolves the
// TMDB/ARR host before fetching; no real lookup may leave the process.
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

// ── recording fetch: every wire attempt is logged; only a scripted impl succeeds ─
const fetchCalls: URL[] = [];
let fetchImpl: (url: URL, init?: RequestInit) => Response | Promise<Response> = () => {
  throw new Error("unexpected fetch — this test's flow must be satisfied from stubs/caches");
};
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  fetchCalls.push(url);
  return fetchImpl(url, init);
}) as typeof fetch;

// A JSON Response the scripted fetch impls return.
function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// TMDB verify (verifyTmdbMedia) hits /3/movie/{id} or /3/tv/{id}. This impl
// answers both with a well-formed payload so the create path proceeds.
function tmdbVerifyFetch(url: URL): Response {
  if (url.hostname !== "api.themoviedb.org") {
    throw new Error(`unexpected non-TMDB fetch: ${url.href}`);
  }
  if (url.pathname.includes("/movie/")) {
    return jsonResponse({ id: 603, title: "The Matrix", poster_path: "/matrix.jpg", release_date: "1999-03-31" });
  }
  if (url.pathname.includes("/tv/")) {
    return jsonResponse({ id: 1396, name: "Breaking Bad", poster_path: "/bb.jpg", first_air_date: "2008-01-20" });
  }
  throw new Error(`unexpected TMDB path: ${url.pathname}`);
}

type RunStore = { run<T>(store: unknown, fn: () => T): T };
const cjsRequire = createRequire(import.meta.url);
const { workAsyncStorage } = cjsRequire("next/dist/server/app-render/work-async-storage.external.js") as { workAsyncStorage: RunStore };
const { workUnitAsyncStorage } = cjsRequire("next/dist/server/app-render/work-unit-async-storage.external.js") as { workUnitAsyncStorage: RunStore };
const { RequestCookies } = cjsRequire("next/dist/server/web/spec-extension/cookies.js") as { RequestCookies: new (h: Headers) => unknown };
const { RequestCookiesAdapter } = cjsRequire("next/dist/server/web/spec-extension/adapters/request-cookies.js") as { RequestCookiesAdapter: { seal(c: unknown): unknown } };
const { HeadersAdapter } = cjsRequire("next/dist/server/web/spec-extension/adapters/headers.js") as { HeadersAdapter: { seal(h: Headers): unknown } };

// Dynamic imports so the env/global stubs above genuinely precede the module
// graph load (static imports would hoist above them).
const { NextRequest } = await import("next/server");
const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel, shadowPrismaClientMethod } = await import("./_helpers.mts");
const { signSessionJwt } = await import("../src/lib/session-jwt.ts");
const { getSessionCookieName } = await import("../src/lib/session-cookie.ts");
const { Permission } = await import("../src/lib/permissions.ts");
const { invalidateFeatureFlagCache } = await import("../src/lib/features.ts");
const { sseEmitter } = await import("../src/lib/sse-emitter.ts");

// ── recorded SSE events ─────────────────────────────────────────────────────
const sseEvents: Array<Record<string, unknown>> = [];
sseEmitter.on("event", (e: Record<string, unknown>) => { sseEvents.push(e); });

// ── recording op log ─────────────────────────────────────────────────────────
type Op = { op: string; args?: unknown };
const ops: Op[] = [];
const rec = (op: string, args?: unknown) => { ops.push({ op, args }); };
function opsOf(name: string): Op[] {
  return ops.filter((o) => o.op === name);
}

// ── auth fixture (the api-auth.test.mts DB shape) ────────────────────────────
type DbUser = {
  role: string;
  permissions: bigint;
  mediaServer: string | null;
  sessionsRevokedAt: Date | null;
  passwordChangedAt: Date | null;
  deactivatedAt: Date | null;
  email: string | null;
  notificationEmail: string | null;
  // The reporter's language, for what a reply is labelled in.
  locale?: string | null;
};
const usersById = new Map<string, DbUser>();
// User ids whose findUnique throws (a transient read failure).
const userReadThrows = new Set<string>();
const sessionRows = new Set<string>();

// No outbound notification channels configured (notify-agents.ts).
shadowPrismaModel(prisma, "notificationAgent", { findMany: async () => { rec("notificationAgent.findMany"); return []; } });
shadowPrismaModel(prisma, "authSession", {
  findUnique: async (args: { where: { sessionId: string } }) =>
    sessionRows.has(args.where.sessionId)
      ? { id: `row-${args.where.sessionId}`, sessionId: args.where.sessionId }
      : null,
  update: async () => ({}),
});
shadowPrismaModel(prisma, "user", {
  findUnique: async (args: { where: { id: string } }) => {
    // Recorded so a test can observe WHICH user rows a handler reads — the
    // self-reply pin keys off the reporter lookup not happening at all.
    rec("user.findUnique", args);
    if (userReadThrows.has(args.where.id)) throw new Error("connection reset");
    const u = usersById.get(args.where.id);
    return u ? { ...u } : null;
  },
  // The notify fan-out (admin recipients) short-circuits before this, but stub it
  // so an unexpected read returns empty rather than hitting a real delegate.
  findMany: async (args: unknown) => { rec("user.findMany", args); return []; },
  update: async () => ({}),
});

let seq = 0;
async function mintSession(opts: { role?: string; permissions?: string } = {}): Promise<{ userId: string; sessionId: string; token: string }> {
  seq++;
  const userId = `reporter-${seq}`;
  const sessionId = `sess-${seq}`;
  const permissions = opts.permissions ?? "0"; // unseeded ⇒ role preset
  usersById.set(userId, {
    role: opts.role ?? "USER",
    permissions: BigInt(permissions),
    mediaServer: null,
    sessionsRevokedAt: null,
    passwordChangedAt: null,
    deactivatedAt: null,
    email: `reporter-${seq}@example.com`,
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
  return { userId, sessionId, token };
}

const COOKIE = getSessionCookieName();

// ── Setting stub (features, maintenance, rate limit, notify, arr config) ─────
const settings = new Map<string, string>();
let settingReads = 0;
shadowPrismaModel(prisma, "setting", {
  findUnique: async (args: { where: { key: string } }) => {
    settingReads++;
    const v = settings.get(args.where.key);
    return v === undefined ? null : { key: args.where.key, value: v };
  },
  findMany: async (args: { where: { key: { in: string[] } } }) => {
    settingReads++;
    return args.where.key.in
      .filter((k) => settings.has(k))
      .map((k) => ({ key: k, value: settings.get(k) }));
  },
});

// ── issue stub — findUnique returns a SNAPSHOT copy so the route's captured
// `issue` doesn't mutate under it; updateMany mutates the base row on count>0. ─
let issueSeq = 0;
let issueRow: Record<string, unknown> | null = null; // the row findUnique returns
let issueListRows: Array<Record<string, unknown>> = [];
let issueUpdateManyCount = 1; // scriptable CAS result
let issueUpdateManyThrows = false; // the status write rejects
// Every row create() returned this test: what createIssue's duplicate check reads.
let createdIssues: Array<Record<string, unknown>> = [];
const issueModel = {
  create: async (args: { data: Record<string, unknown> }) => {
    rec("issue.create", args);
    const row = {
      id: `issue-${++issueSeq}`,
      status: "OPEN",
      resolution: null,
      claimedBy: null,
      claimedAt: null,
      createdAt: new Date(),
      ...args.data,
    };
    createdIssues.push(row);
    return row;
  },
  // Equality on every key of the where, plus `status: { in }`.
  findFirst: async (args: { where: Record<string, unknown> }) => {
    rec("issue.findFirst", args);
    const hit = createdIssues.filter((row) => Object.entries(args.where).every(([k, v]) =>
      v !== null && typeof v === "object" && Array.isArray((v as { in?: unknown[] }).in)
        ? (v as { in: unknown[] }).in.includes(row[k])
        : (row[k] ?? null) === v,
    ));
    return hit.length > 0 ? { ...hit[hit.length - 1] } : null;
  },
  delete: async (args: { where: { id: string } }) => {
    rec("issue.delete", args);
    if (issueDeleteThrows) throw issueDeleteThrows;
    return issueRow ? { ...issueRow } : {};
  },
  findUnique: async (args: { where: { id: string } }) => {
    rec("issue.findUnique", args);
    return issueRow ? { ...issueRow } : null;
  },
  findMany: async (args: unknown) => {
    rec("issue.findMany", args);
    return issueListRows;
  },
  updateMany: async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
    rec("issue.updateMany", args);
    if (issueUpdateManyThrows) throw new Error("stubbed status write failure");
    const count = issueUpdateManyCount;
    if (count > 0 && issueRow) Object.assign(issueRow, args.data);
    return { count };
  },
};
// When set, issue.delete rejects with it (a concurrent delete's P2025).
let issueDeleteThrows: unknown = null;
shadowPrismaModel(prisma, "issue", issueModel);

// What the thread read returns, in the order the query asked for (newest first).
let messageRows: Array<Record<string, unknown>> = [];
// When set, issueMessage.create rejects with it (the issue deleted since the read).
let messageCreateThrows: unknown = null;
shadowPrismaModel(prisma, "issueMessage", {
  create: async (args: { data: Record<string, unknown> }) => {
    rec("issueMessage.create", args);
    if (messageCreateThrows) throw messageCreateThrows;
    return { id: `msg-${Date.now()}`, createdAt: new Date(), author: { name: "n", role: "USER" }, ...args.data };
  },
  findMany: async (args: unknown) => {
    rec("issueMessage.findMany", args);
    return messageRows.map((m) => ({ ...m }));
  },
});

// A reply's owed announcement (outbox.ts queueAnnouncement), written in the
// message's own transaction and deleted once its channels have returned.
shadowPrismaModel(prisma, "outbox", {
  create: async (args: unknown) => { rec("outbox.create", args); return {}; },
  deleteMany: async (args: unknown) => { rec("outbox.deleteMany", args); return { count: 1 }; },
});
// The issue DELETE's transaction (and the reply's): its callback runs against the shadowed client.
shadowPrismaClientMethod(prisma, "$transaction", async (fn: (tx: unknown) => Promise<unknown>) => {
  rec("$transaction");
  return fn(prisma);
});
// The filing's per-reporter lock (createIssue's duplicate check + insert).
shadowPrismaClientMethod(prisma, "$executeRaw", async (strings: TemplateStringsArray) => {
  rec("$executeRaw", strings.join("?"));
  return 0;
});

shadowPrismaModel(prisma, "issueGrab", {
  create: async (args: { data: Record<string, unknown> }) => {
    rec("issueGrab.create", args);
    return { id: `grab-${Date.now()}`, ...args.data };
  },
});

// The in-app inbox writer (createInAppNotification) — the observable "notify the
// other party" signal. Recording so tests can assert it fired / was suppressed.
shadowPrismaModel(prisma, "notification", {
  create: async (args: { data: Record<string, unknown> }) => {
    rec("notification.create", args);
    return { id: `note-${Date.now()}`, ...args.data };
  },
});

// logAudit (swallowing) writes here; auditThrows flips it to reject so guardrail
// 26 (a failed post-commit audit must not break the request) can be pinned.
let auditThrows = false;
shadowPrismaModel(prisma, "auditLog", {
  create: async (args: unknown) => {
    rec("auditLog.create", args);
    if (auditThrows) throw new Error("stubbed audit write failure");
    return {};
  },
});

// Library-presence gate (issues can only be filed for available media).
let plexHas = false;
let jellyfinHas = false;
shadowPrismaModel(prisma, "plexLibraryItem", {
  findFirst: async (args: unknown) => {
    rec("plexLibraryItem.findFirst", args);
    return plexHas ? { tmdbId: 603 } : null;
  },
});
shadowPrismaModel(prisma, "jellyfinLibraryItem", {
  findFirst: async (args: unknown) => {
    rec("jellyfinLibraryItem.findFirst", args);
    return jellyfinHas ? { tmdbId: 603 } : null;
  },
});
// The push notify fan-out reads subscriptions; empty ⇒ it short-circuits.

// resolveMediaMeta's first two tiers (TmdbMediaCore, the details TmdbCache
// blob). Default to misses so the existing tests keep exercising the tier-3
// live-verify wire path; a test can point `metaRow` at a row to pin the
// cached tier short-circuiting the wire.
let metaRow: { title: string; posterPath: string | null; releaseYear: string } | null = null;
shadowPrismaModel(prisma, "tmdbMediaCore", {
  findUnique: async () => metaRow,
});
shadowPrismaModel(prisma, "tmdbCache", {
  findUnique: async () => null,
  upsert: async (args: { where: { key: string } }) => args,
  deleteMany: async () => ({ count: 0 }),
});

// Playback context (issue-playback-context-data.ts): the reporter has no linked media-server
// identity in these tests, so the lookup finds nothing and writes no context.
shadowPrismaModel(prisma, "mediaServerUser", { findMany: async () => [] });
shadowPrismaModel(prisma, "playHistory", { findMany: async () => [] });

shadowPrismaModel(prisma, "pushSubscription", {
  findMany: async () => [],
});

// Routes under test (imported AFTER every stub is in place).
const { GET: getIssues, POST: postIssues } = await import("../src/app/api/issues/route.ts");
const { PATCH: patchIssueRoute, DELETE: deleteIssueRoute } = await import("../src/app/api/issues/[id]/route.ts");
const { GET: getMessagesRoute, POST: postMessageRoute } = await import("../src/app/api/issues/[id]/messages/route.ts");
const { GET: getReleaseRoute, POST: postReleaseRoute } = await import("../src/app/api/issues/[id]/releases/route.ts");
const { POST: postClaimRoute } = await import("../src/app/api/issues/[id]/claim/route.ts");

// ── synthetic request scope with a recording afterContext ────────────────────
const afterTasks: Array<() => Promise<unknown>> = [];
function inScope<T>(fn: () => Promise<T>): Promise<T> {
  const workStore = {
    route: "/issues-routes.test",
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

type Ctx = { params: Promise<{ id: string }> };
function idCtx(id: string): Ctx {
  return { params: Promise.resolve({ id }) };
}

function issuesReq(
  token: string | null,
  init: { method: string; body?: string; query?: string; path?: string },
): InstanceType<typeof NextRequest> {
  return new NextRequest(`http://localhost:3000/api/issues${init.path ?? ""}${init.query ?? ""}`, {
    method: init.method,
    headers: {
      ...(token ? { cookie: `${COOKIE}=${token}` } : {}),
      "content-type": "application/json",
    },
    ...(init.body !== undefined ? { body: init.body } : {}),
  });
}

async function postIssue(token: string | null, body: unknown, rawBody?: string): Promise<Response> {
  const req = issuesReq(token, { method: "POST", body: rawBody ?? JSON.stringify(body) });
  return inScope(() => postIssues(req, undefined));
}
async function listIssues(token: string | null, query = ""): Promise<Response> {
  return inScope(() => getIssues(issuesReq(token, { method: "GET", query }), undefined));
}
async function patchIssue(token: string | null, id: string, body: unknown): Promise<Response> {
  const req = issuesReq(token, { method: "PATCH", body: JSON.stringify(body), path: `/${id}` });
  return inScope(() => patchIssueRoute(req, idCtx(id)));
}
async function postMessage(token: string | null, id: string, body: unknown, rawBody?: string): Promise<Response> {
  const req = issuesReq(token, { method: "POST", body: rawBody ?? JSON.stringify(body), path: `/${id}/messages` });
  return inScope(() => postMessageRoute(req, idCtx(id)));
}
async function postRelease(token: string | null, id: string, body: unknown): Promise<Response> {
  const req = issuesReq(token, { method: "POST", body: JSON.stringify(body), path: `/${id}/releases` });
  return inScope(() => postReleaseRoute(req, idCtx(id)));
}
async function getReleases(token: string | null, id: string, query = ""): Promise<Response> {
  const req = issuesReq(token, { method: "GET", path: `/${id}/releases`, query });
  return inScope(() => getReleaseRoute(req, idCtx(id)));
}
// One grabbable Radarr release for the grab tests. The grab POSTs the opaque
// handle this issue's own search issued (release-handles.ts), never the raw
// indexer guid — so each grab test searches first.
const RELEASE_ROW = {
  guid: "release-guid-123", title: "The.Matrix.1999.1080p", size: 1, indexerId: 7, indexer: "NZBGeek",
  quality: { quality: { id: 7, name: "Bluray-1080p" }, revision: { version: 1 } },
  qualityWeight: 1, protocol: "usenet", age: 1, rejected: false, rejections: [], downloadAllowed: true,
};
async function searchHandle(token: string, id: string, query = "?instance=4k"): Promise<string> {
  return ((await (await getReleases(token, id, query)).json()) as Array<{ guid: string }>)[0].guid;
}
// `body` omitted ⇒ a genuinely BODY-LESS POST (the legacy caller shape), not `{}`.
async function postClaim(token: string | null, id: string, body?: unknown): Promise<Response> {
  const req = issuesReq(token, {
    method: "POST",
    path: `/${id}/claim`,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return inScope(() => postClaimRoute(req, idCtx(id)));
}

// A minimal valid create body. tvdbId is deliberately NOT included — the route
// resolves it server-side (guardrail against a client pairing a mismatched id).
function createBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { mediaType: "MOVIE", tmdbId: 603, issueType: "BAD_VIDEO", ...over };
}

const createdIssueData = (i = 0): Record<string, unknown> =>
  (opsOf("issue.create")[i].args as { data: Record<string, unknown> }).data;

// Flush pending fire-and-forget notify microtasks (messages route notifies via
// void ...catch, not after()) so a "no network" assertion is stable.
async function flushMicrotasks(): Promise<void> {
  await new Promise((r) => setImmediate(r));
}

beforeEach(() => {
  ops.length = 0;
  createdIssues = [];
  messageRows = [];
  afterTasks.length = 0;
  sseEvents.length = 0;
  fetchCalls.length = 0;
  warns.length = 0;
  errors.length = 0;
  settings.clear();
  issueRow = null;
  issueListRows = [];
  issueUpdateManyCount = 1;
  auditThrows = false;
  plexHas = false;
  jellyfinHas = false;
  invalidateFeatureFlagCache();
  fetchImpl = () => {
    throw new Error("unexpected fetch — this test's flow must be satisfied from stubs/caches");
  };
});

// ═══════════════════════════ POST /api/issues (create) ═══════════════════════

test("POST without a session → 401 Unauthorized; the handler body never runs", async () => {
  const res = await postIssue(null, createBody());
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: "Unauthorized" });
  assert.equal(ops.length, 0);
});

test("POST is gated on the issues feature flag: disabled → 403 before any work", async () => {
  settings.set("feature.page.issues", "false");
  const { userId, token } = await mintSession();
  const res = await postIssue(token, createBody({ tmdbId: 603, mediaType: "MOVIE", issueType: "BAD_VIDEO" }));
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: "Issue reporting is disabled" });
  assert.equal(opsOf("issue.create").length, 0);
  assert.equal(fetchCalls.length, 0, "a disabled feature must not reach the TMDB verify");
  void userId;
});

test("POST body handling (guardrail 30): oversized → 413, malformed → 400, and field validation → 400/422 with no row created", async () => {
  settings.set("rateLimitIssues", "1000"); // decouple this multi-POST test from the rate limiter
  const { token } = await mintSession();

  const oversized = await postIssue(token, null, JSON.stringify({ note: "x".repeat(70_000) }));
  assert.equal(oversized.status, 413);
  assert.deepEqual(await oversized.json(), { error: "Request body too large (max 64KB)" });

  const malformed = await postIssue(token, null, "{not json");
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { error: "Invalid request body" });

  const missing = await postIssue(token, { mediaType: "MOVIE", tmdbId: 603 }); // no issueType
  assert.equal(missing.status, 400);
  assert.deepEqual(await missing.json(), { error: "mediaType, tmdbId, and issueType are required" });

  const badMedia = await postIssue(token, createBody({ mediaType: "PERSON" }));
  assert.equal(badMedia.status, 400);
  assert.deepEqual(await badMedia.json(), { error: "mediaType must be MOVIE or TV" });

  const badId = await postIssue(token, createBody({ tmdbId: -3 }));
  assert.equal(badId.status, 400);
  assert.deepEqual(await badId.json(), { error: "tmdbId must be a positive integer" });

  const badType = await postIssue(token, createBody({ issueType: "NONSENSE" }));
  assert.equal(badType.status, 400);
  assert.ok(((await badType.json()) as { error: string }).error.startsWith("issueType must be one of"));

  const seasonless = await postIssue(token, createBody({ mediaType: "TV", scope: "SEASON" }));
  assert.equal(seasonless.status, 400);
  assert.deepEqual(await seasonless.json(), { error: "seasonNumber is required for SEASON or EPISODE scope" });

  assert.equal(opsOf("issue.create").length, 0, "no create for any rejected body");
  assert.equal(fetchCalls.length, 0, "validation must reject before the TMDB verify");
});

test("POST 422s when TMDB can't verify the media, and again when the title isn't in any library — no row either way", async () => {
  // TMDB verify returns null (fetch throws → verifyTmdbMedia catches → null).
  const a = await mintSession();
  const unverified = await postIssue(a.token, createBody());
  assert.equal(unverified.status, 422);
  assert.deepEqual(await unverified.json(), { error: "Could not verify media with TMDB" });
  assert.equal(fetchCalls.length, 1, "exactly the one TMDB verify attempt was made");

  // Verify succeeds, but neither library has the title → 422 (library gate).
  fetchImpl = tmdbVerifyFetch;
  plexHas = false;
  jellyfinHas = false;
  const b = await mintSession();
  const notInLibrary = await postIssue(b.token, createBody());
  assert.equal(notInLibrary.status, 422);
  assert.deepEqual(await notInLibrary.json(), {
    error: "This title isn't in the library — issues can only be filed for available media.",
  });
  assert.equal(opsOf("issue.create").length, 0);
});

test("POST create (movie): the Issue row is shaped from the verify, tvdbId stays null, SSE fires, and the response is 201", async () => {
  fetchImpl = tmdbVerifyFetch;
  plexHas = true; // in the library
  const { userId, token } = await mintSession();

  const res = await postIssue(token, createBody({ note: "  audio drops out at 12:00  ", issueType: "WRONG_AUDIO" }));
  assert.equal(res.status, 201);

  const data = createdIssueData();
  assert.equal(data.reportedBy, userId);
  assert.equal(data.tmdbId, 603);
  assert.equal(data.mediaType, "MOVIE");
  assert.equal(data.tvdbId, null, "a movie never resolves a tvdbId");
  assert.equal(data.title, "The Matrix", "title comes from the TMDB verify, not the client");
  assert.equal(data.posterPath, "/matrix.jpg");
  assert.equal(data.issueType, "WRONG_AUDIO");
  assert.equal(data.scope, "FULL", "the default scope is FULL");
  assert.equal(data.seasonNumber, null);
  assert.equal(data.note, "audio drops out at 12:00", "the note is sanitized/trimmed");

  assert.deepEqual(sseEvents.map((e) => e.type), ["issue:new"]);
  assert.equal(fetchCalls.length, 1, "only the TMDB verify hit the wire");
});

test("POST create: a warm TmdbMediaCore row serves the metadata WITHOUT touching the TMDB wire (three-tier resolver)", async () => {
  // The route resolves via resolveMediaMeta — issues are filed from a detail
  // page the reporter just viewed, so the metadata is almost always local and
  // a TMDB outage must not 422 issue filing for known titles.
  metaRow = { title: "Core Matrix", posterPath: "/core.jpg", releaseYear: "1999" };
  fetchImpl = () => { throw new Error("the wire must not be touched when tier 1 serves"); };
  plexHas = true;
  const { token } = await mintSession();
  try {
    const res = await postIssue(token, createBody({ issueType: "WRONG_AUDIO" }));
    assert.equal(res.status, 201);
    assert.equal(fetchCalls.length, 0, "tier 1 (TmdbMediaCore) must short-circuit the live verify");
    const data = createdIssueData();
    assert.equal(data.title, "Core Matrix");
    assert.equal(data.posterPath, "/core.jpg");
  } finally {
    metaRow = null;
  }
});

test("POST create (TV, unconfigured Sonarr): tvdbId resolves to null server-side and EPISODE scope carries season+episode", async () => {
  fetchImpl = tmdbVerifyFetch;
  jellyfinHas = true;
  const { token } = await mintSession();

  const res = await postIssue(
    token,
    // A client-supplied tvdbId must be ignored — the route never destructures it.
    createBody({ mediaType: "TV", tmdbId: 1396, tvdbId: 999999, scope: "EPISODE", seasonNumber: 2, episodeNumber: 5, issueType: "MISSING_SUBTITLES" }),
  );
  assert.equal(res.status, 201);

  const data = createdIssueData();
  assert.equal(data.mediaType, "TV");
  assert.equal(data.title, "Breaking Bad");
  assert.equal(data.tvdbId, null, "Sonarr is unconfigured → resolveTvdbIdFromTmdbId returns null (not the client's 999999)");
  assert.equal(data.scope, "EPISODE");
  assert.equal(data.seasonNumber, 2);
  assert.equal(data.episodeNumber, 5);
  assert.equal(fetchCalls.length, 1, "the TV verify is the only wire call — Sonarr short-circuits with no config");
});

test("POST create (movie) sent with an EPISODE scope is stored as FULL with no season or episode, and the insert runs under the reporter's lock", async () => {
  fetchImpl = tmdbVerifyFetch;
  plexHas = true;
  const { token } = await mintSession();

  const res = await postIssue(token, createBody({ scope: "EPISODE", seasonNumber: 1, episodeNumber: 3 }));
  assert.equal(res.status, 201);
  const data = createdIssueData();
  assert.equal(data.scope, "FULL");
  assert.equal(data.seasonNumber, null);
  assert.equal(data.episodeNumber, null);
  const lock = ops.findIndex((o) => o.op === "$executeRaw" && String(o.args).includes("pg_advisory_xact_lock(4630"));
  const read = ops.findIndex((o) => o.op === "issue.findFirst");
  assert.ok(lock !== -1 && read > lock, "the duplicate check reads under the lock");
});

test("POST enqueues exactly one admin new-issue notify fan-out via after() that completes offline with unconfigured channels", async () => {
  fetchImpl = tmdbVerifyFetch;
  plexHas = true;
  const { token } = await mintSession();

  const res = await postIssue(token, createBody());
  assert.equal(res.status, 201);
  assert.equal(afterTasks.length, 1, "the admin notify is deferred to exactly one after() task");

  const wireBefore = fetchCalls.length;
  await afterTasks[0]();
  assert.equal(fetchCalls.length, wireBefore, "email/push/discord all short-circuit before the network when unconfigured");
  assert.deepEqual(errors, []);
});

test("POST honors the rateLimitIssues Setting: past the cap → 429 before the body is parsed", async () => {
  settings.set("rateLimitIssues", "1");
  const { token } = await mintSession();
  const first = await postIssue(token, {}); // consumes the bucket, then 400s on the empty body
  assert.equal(first.status, 400);
  const second = await postIssue(token, createBody());
  assert.equal(second.status, 429);
  assert.deepEqual(await second.json(), { error: "Too many requests — try again later" });
  assert.equal(opsOf("issue.create").length, 0);
});

// ═══════════════════════════ GET /api/issues (list) ══════════════════════════

test("GET scopes a plain USER to their OWN issues (name-only include) while MANAGE_ISSUES sees all (name+email), and clamps limit", async () => {
  issueListRows = [{ id: "issue-1", title: "The Matrix", status: "OPEN" }];

  const user = await mintSession();
  const own = await listIssues(user.token, "?limit=500");
  assert.equal(own.status, 200);
  const ownArgs = opsOf("issue.findMany")[0].args as { where: Record<string, unknown>; include: { user: { select: Record<string, boolean> } }; take: number };
  assert.equal(ownArgs.where.reportedBy, user.userId, "a plain user only sees their own reports");
  assert.equal(ownArgs.include.user.select.name, true);
  assert.equal(ownArgs.include.user.select.email, undefined, "a non-manager must not receive reporter emails");
  assert.equal(ownArgs.take, 100, "limit is clamped to 100");

  ops.length = 0;
  const manager = await mintSession({ permissions: String(Permission.MANAGE_ISSUES) });
  const all = await listIssues(manager.token); // default limit
  assert.equal(all.status, 200);
  const allArgs = opsOf("issue.findMany")[0].args as { where: Record<string, unknown>; include: { user: { select: Record<string, boolean> } }; take: number };
  assert.equal(allArgs.where.reportedBy, undefined, "MANAGE_ISSUES sees every reporter's issues");
  assert.equal(allArgs.include.user.select.email, true, "the manager include exposes reporter emails");
  assert.equal(allArgs.take, 50, "the default page size is 50");
});

test("GET is gated on the issues feature flag for a non-manager; MANAGE_ISSUES still lists", async () => {
  settings.set("feature.page.issues", "false");
  const user = await mintSession();
  const refused = await listIssues(user.token);
  assert.equal(refused.status, 403);
  assert.deepEqual(await refused.json(), { error: "Issue reporting is disabled" });
  assert.equal(opsOf("issue.findMany").length, 0);

  const manager = await mintSession({ permissions: String(Permission.MANAGE_ISSUES) });
  const listed = await listIssues(manager.token);
  assert.equal(listed.status, 200);
});

// ═══════════════════════ PATCH /api/issues/[id] (status) ═════════════════════

test("PATCH is withIssueAdmin-gated: a plain USER is 403, an ISSUE_ADMIN and an ADMIN pass", async () => {
  issueRow = { id: "issue-1", status: "OPEN", reportedBy: "reporter-x", title: "The Matrix", mediaType: "MOVIE", tmdbId: 603, resolution: null, posterPath: "/m.jpg" };

  const plain = await mintSession(); // USER, no MANAGE_ISSUES
  const denied = await patchIssue(plain.token, "issue-1", { status: "IN_PROGRESS" });
  assert.equal(denied.status, 403);
  assert.deepEqual(await denied.json(), { error: "Forbidden" });
  assert.equal(opsOf("issue.updateMany").length, 0, "a forbidden caller never reaches the mutation");

  for (const role of ["ISSUE_ADMIN", "ADMIN"]) {
    issueRow = { id: "issue-1", status: "OPEN", reportedBy: "reporter-x", title: "The Matrix", mediaType: "MOVIE", tmdbId: 603, resolution: null, posterPath: "/m.jpg" };
    const admin = await mintSession({ role });
    const ok = await patchIssue(admin.token, "issue-1", { status: "IN_PROGRESS" });
    assert.equal(ok.status, 200, `${role} must pass withIssueAdmin`);
  }
});

test("PATCH OPEN→RESOLVED: CAS updateMany, an issue:updated SSE, a resolved inbox row for the reporter, and an audit entry", async () => {
  usersById.set("reporter-victim", {
    role: "USER", permissions: 0n, mediaServer: null, sessionsRevokedAt: null,
    passwordChangedAt: null, deactivatedAt: null, email: null, notificationEmail: null,
  });
  issueRow = { id: "issue-9", status: "OPEN", reportedBy: "reporter-victim", title: "Dune", mediaType: "MOVIE", tmdbId: 438631, resolution: null, posterPath: "/dune.jpg" };
  const admin = await mintSession({ role: "ISSUE_ADMIN" });

  const res = await patchIssue(admin.token, "issue-9", { status: "RESOLVED", resolution: "Re-downloaded a clean copy." });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { status: string };
  assert.equal(body.status, "RESOLVED");

  // The status change is a CAS on the prior status so a concurrent transition wins.
  const cas = opsOf("issue.updateMany")[0].args as { where: Record<string, unknown>; data: Record<string, unknown> };
  assert.equal(cas.where.id, "issue-9");
  assert.equal(cas.where.status, "OPEN", "the CAS guards the observed status");
  assert.equal(cas.data.status, "RESOLVED");
  assert.equal(cas.data.resolution, "Re-downloaded a clean copy.");
  // resolvedAt backs the /admin/stats time-to-resolve figure.
  assert.ok(cas.data.resolvedAt instanceof Date, "resolving stamps resolvedAt");

  assert.deepEqual(sseEvents.map((e) => e.type), ["issue:updated"]);
  assert.equal((sseEvents[0] as { userId: string }).userId, "reporter-victim", "the SSE targets the reporter");

  // The reporter (a different user) gets the "resolved" inbox row.
  const note = opsOf("notification.create")[0].args as { data: Record<string, unknown> };
  assert.equal(note.data.userId, "reporter-victim");
  assert.equal(note.data.type, "ISSUE_RESOLVED");
  assert.equal(opsOf("auditLog.create").length, 1, "a status change is audited");
});

test("PATCH OPEN→RESOLVED writes no inbox row when the reporter is deactivated", async () => {
  usersById.set("reporter-off", {
    role: "USER", permissions: 0n, mediaServer: null, sessionsRevokedAt: null,
    passwordChangedAt: null, deactivatedAt: new Date("2026-01-01T00:00:00.000Z"), email: "off@example.com", notificationEmail: null,
  });
  issueRow = { id: "issue-off", status: "OPEN", reportedBy: "reporter-off", title: "Dune", mediaType: "MOVIE", tmdbId: 438631, resolution: null, posterPath: "/dune.jpg" };
  const admin = await mintSession({ role: "ISSUE_ADMIN" });
  const res = await patchIssue(admin.token, "issue-off", { status: "RESOLVED", resolution: "Re-downloaded." });
  assert.equal(res.status, 200);
  assert.equal(opsOf("notification.create").length, 0);
});

test("PATCH: an issue-admin resolving their OWN reported issue gets NO self-notification inbox row", async () => {
  const admin = await mintSession({ role: "ISSUE_ADMIN" });
  issueRow = { id: "issue-self", status: "OPEN", reportedBy: admin.userId, title: "Arrival", mediaType: "MOVIE", tmdbId: 329865, resolution: null, posterPath: "/a.jpg" };

  const res = await patchIssue(admin.token, "issue-self", { status: "RESOLVED", resolution: "Fixed it myself." });
  assert.equal(res.status, 200);
  assert.equal(opsOf("notification.create").length, 0, "resolving your own report must not notify yourself");
});

test("PATCH edge cases: unknown id → 404, invalid status → 400, and a lost CAS (count 0) → 409 conflict", async () => {
  const admin = await mintSession({ role: "ISSUE_ADMIN" });

  issueRow = null; // findUnique misses
  const notFound = await patchIssue(admin.token, "ghost", { status: "RESOLVED" });
  assert.equal(notFound.status, 404);
  assert.deepEqual(await notFound.json(), { error: "Not found" });

  issueRow = { id: "issue-1", status: "OPEN", reportedBy: "r", title: "t", mediaType: "MOVIE", tmdbId: 1, resolution: null, posterPath: null };
  const badStatus = await patchIssue(admin.token, "issue-1", { status: "SIDEWAYS" });
  assert.equal(badStatus.status, 400);
  assert.ok(((await badStatus.json()) as { error: string }).error.startsWith("status must be one of"));

  issueRow = { id: "issue-1", status: "OPEN", reportedBy: "r", title: "t", mediaType: "MOVIE", tmdbId: 1, resolution: null, posterPath: null };
  issueUpdateManyCount = 0; // a concurrent admin already moved it
  const conflict = await patchIssue(admin.token, "issue-1", { status: "RESOLVED" });
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), {
    error: "status-conflict",
    message: "Issue was modified concurrently. Refresh and try again.",
  });
});

test("PATCH audit is post-commit + swallowing (guardrail 26): a thrown audit write still returns the updated issue, not a 500", async () => {
  issueRow = { id: "issue-a", status: "OPEN", reportedBy: "reporter-z", title: "Tenet", mediaType: "MOVIE", tmdbId: 577922, resolution: null, posterPath: null };
  auditThrows = true; // logAudit's auditLog.create rejects
  const admin = await mintSession({ role: "ADMIN" });

  const res = await patchIssue(admin.token, "issue-a", { status: "IN_PROGRESS" });
  assert.equal(res.status, 200, "the committed transition must survive a failed audit write");
  assert.equal((await res.json() as { status: string }).status, "IN_PROGRESS");
  assert.ok(errors.some((e) => e.includes("[audit] Failed to write audit log")), "the swallow variant logs the failure");
});

// ═══════════════════ POST /api/issues/[id]/messages (thread) ═════════════════

test("messages POST is ownership-gated: a non-reporter USER is 403; the reporter and an issue-admin may post", async () => {
  issueRow = { id: "issue-m", status: "OPEN", reportedBy: "reporter-owner", title: "Sicario", mediaType: "MOVIE", tmdbId: 273481, posterPath: null, claimedBy: null };

  const stranger = await mintSession(); // a different plain USER
  const denied = await postMessage(stranger.token, "issue-m", { body: "not my issue" });
  assert.equal(denied.status, 403);
  assert.deepEqual(await denied.json(), { error: "Forbidden" });
  assert.equal(opsOf("issueMessage.create").length, 0);

  // The reporter themselves may reply.
  issueRow = { id: "issue-m", status: "OPEN", reportedBy: "reporter-owner", title: "Sicario", mediaType: "MOVIE", tmdbId: 273481, posterPath: null, claimedBy: null };
  usersById.set("reporter-owner", {
    role: "USER", permissions: 0n, mediaServer: null, sessionsRevokedAt: null,
    passwordChangedAt: null, deactivatedAt: null, email: null, notificationEmail: null,
  });
  const iat = Math.floor(Date.now() / 1000);
  sessionRows.add("sess-owner");
  const ownerToken = await signSessionJwt(
    { id: "reporter-owner", role: "USER", permissions: "0", provider: "credentials", sessionId: "sess-owner", expiresAt: iat + 86_400 },
    { expiresInSeconds: 7_200, iat },
  );
  const asReporter = await postMessage(ownerToken, "issue-m", { body: "still broken" });
  assert.equal(asReporter.status, 201, "the reporter can always post on their own thread");
  // Text that sanitizes to nothing is refused like an empty one: it stored an
  // empty bubble and still ran the reply's status change and notifications.
  const hollow = await postMessage(ownerToken, "issue-m", { body: "<>" });
  assert.equal(hollow.status, 400, "a message that is empty once sanitized");
  await flushMicrotasks();
});

test("messages POST (admin reply): creates a fromAdmin IssueMessage, notifies the reporter's inbox, and auto-promotes OPEN→IN_PROGRESS", async () => {
  usersById.set("reporter-owner2", {
    role: "USER", permissions: 0n, mediaServer: null, sessionsRevokedAt: null,
    passwordChangedAt: null, deactivatedAt: null, email: null, notificationEmail: null,
  });
  issueRow = { id: "issue-t", status: "OPEN", reportedBy: "reporter-owner2", title: "Prisoners", mediaType: "MOVIE", tmdbId: 146233, posterPath: "/p.jpg", claimedBy: null };
  const admin = await mintSession({ role: "ISSUE_ADMIN" });

  const res = await postMessage(admin.token, "issue-t", { body: "  looking into it now  " });
  assert.equal(res.status, 201);

  const created = opsOf("issueMessage.create")[0].args as { data: Record<string, unknown> };
  assert.equal(created.data.issueId, "issue-t");
  assert.equal(created.data.authorId, admin.userId);
  assert.equal(created.data.fromAdmin, true);
  assert.equal(created.data.body, "looking into it now", "the body is trimmed + sanitized");

  // The reporter (the other party) gets an ISSUE_REPLY inbox row.
  const note = opsOf("notification.create")[0].args as { data: Record<string, unknown> };
  assert.equal(note.data.userId, "reporter-owner2");
  assert.equal(note.data.type, "ISSUE_REPLY");

  // Admin's first reply on an OPEN issue CAS-promotes it to IN_PROGRESS.
  const promote = opsOf("issue.updateMany").find(
    (o) => (o.args as { data: Record<string, unknown> }).data.status === "IN_PROGRESS",
  );
  assert.ok(promote, "the admin's first reply promotes OPEN→IN_PROGRESS");
  const sseTypes = sseEvents.map((e) => e.type);
  assert.ok(sseTypes.includes("issue:updated") && sseTypes.includes("issuemessage:created"));

  await flushMicrotasks();
  assert.equal(fetchCalls.length, 0, "unconfigured message-notify channels never reach the network");
});

test("messages POST still answers 201 for the stored message when the status follow-up write fails", async () => {
  issueRow = { id: "issue-sf", status: "OPEN", reportedBy: "reporter-sf", title: "Prisoners", mediaType: "MOVIE", tmdbId: 146233, posterPath: null, claimedBy: null };
  const admin = await mintSession({ role: "ISSUE_ADMIN" });
  issueUpdateManyThrows = true;
  try {
    const res = await postMessage(admin.token, "issue-sf", { body: "on it" });
    assert.equal(res.status, 201);
    assert.equal(opsOf("issueMessage.create").length, 1);
    assert.ok(errors.some((e) => e.includes("Reply stored but its status change failed")), errors.join(" | "));
  } finally {
    issueUpdateManyThrows = false;
  }
});

test("messages POST: an issue deleted between the read and the insert is the 404, with no status change or SSE; any other write error still throws", async () => {
  issueRow = { id: "issue-gone", status: "OPEN", reportedBy: "reporter-gone", title: "Prisoners", mediaType: "MOVIE", tmdbId: 146233, posterPath: null, claimedBy: null };
  const admin = await mintSession({ role: "ISSUE_ADMIN" });
  const known = (code: string) => Object.assign(new Error(code), { name: "PrismaClientKnownRequestError", code });
  try {
    messageCreateThrows = known("P2003");
    const res = await postMessage(admin.token, "issue-gone", { body: "too late" });
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: "Not found" });
    assert.equal(opsOf("issue.updateMany").length, 0);
    assert.equal(sseEvents.length, 0);

    messageCreateThrows = known("P2002");
    await assert.rejects(postMessage(admin.token, "issue-gone", { body: "something else" }), /P2002/);
  } finally {
    messageCreateThrows = null;
  }
});

test("messages POST writes no inbox row when the reporter is deactivated", async () => {
  usersById.set("reporter-off2", {
    role: "USER", permissions: 0n, mediaServer: null, sessionsRevokedAt: null,
    passwordChangedAt: null, deactivatedAt: new Date("2026-01-01T00:00:00.000Z"), email: "off2@example.com", notificationEmail: null,
  });
  issueRow = { id: "issue-off2", status: "OPEN", reportedBy: "reporter-off2", title: "Prisoners", mediaType: "MOVIE", tmdbId: 146233, posterPath: "/p.jpg", claimedBy: null };
  const admin = await mintSession({ role: "ISSUE_ADMIN" });
  const res = await postMessage(admin.token, "issue-off2", { body: "looking into it" });
  assert.equal(res.status, 201);
  assert.equal(opsOf("notification.create").length, 0);
});

test("messages POST body validation: a non-string body → 400, whitespace-only → 400, over-2000-chars → 400", async () => {
  issueRow = { id: "issue-v", status: "OPEN", reportedBy: "reporter-owner3", title: "t", mediaType: "MOVIE", tmdbId: 1, posterPath: null, claimedBy: null };
  const admin = await mintSession({ role: "ISSUE_ADMIN" });

  const nonString = await postMessage(admin.token, "issue-v", { body: 123 });
  assert.equal(nonString.status, 400);
  assert.deepEqual(await nonString.json(), { error: "body is required" });

  const blank = await postMessage(admin.token, "issue-v", { body: "   " });
  assert.equal(blank.status, 400);

  const tooLong = await postMessage(admin.token, "issue-v", { body: "y".repeat(2001) });
  assert.equal(tooLong.status, 400);
  assert.deepEqual(await tooLong.json(), { error: "body must be under 2000 characters" });
  assert.equal(opsOf("issueMessage.create").length, 0);
});

// ═══════════════════ POST /api/issues/[id]/releases (grab) ═══════════════════

test("releases POST is withIssueAdmin-gated and refuses a RESOLVED issue with 409", async () => {
  issueRow = { id: "issue-r", status: "OPEN", reportedBy: "r", title: "t", mediaType: "MOVIE", tmdbId: 603, tvdbId: null, scope: "FULL", seasonNumber: null, episodeNumber: null };

  const plain = await mintSession();
  const denied = await postRelease(plain.token, "issue-r", { guid: "abc", indexerId: 1 });
  assert.equal(denied.status, 403);
  assert.deepEqual(await denied.json(), { error: "Forbidden" });

  issueRow = { id: "issue-r", status: "RESOLVED", reportedBy: "r", title: "t", mediaType: "MOVIE", tmdbId: 603, tvdbId: null, scope: "FULL", seasonNumber: null, episodeNumber: null };
  const admin = await mintSession({ role: "ISSUE_ADMIN" });
  const resolved = await postRelease(admin.token, "issue-r", { guid: "abc", indexerId: 1 });
  assert.equal(resolved.status, 409);
  assert.deepEqual(await resolved.json(), { error: "Issue is resolved — reopen it before grabbing a release" });
  assert.equal(opsOf("issueGrab.create").length, 0);
  assert.deepEqual(sseEvents, [], "a refused grab announces nothing — the row never changed");
});

test("releases POST is instance-slug-scoped (guardrail 32): an invalid slug → 400, a valid-but-unconfigured named instance → 422", async () => {
  issueRow = { id: "issue-r2", status: "OPEN", reportedBy: "r", title: "t", mediaType: "MOVIE", tmdbId: 603, tvdbId: null, scope: "FULL", seasonNumber: null, episodeNumber: null };
  const admin = await mintSession({ role: "ADMIN" });

  const badSlug = await postRelease(admin.token, "issue-r2", { guid: "abc", indexerId: 1, instance: "9nope" }); // fails ^[a-z]
  assert.equal(badSlug.status, 400);
  assert.deepEqual(await badSlug.json(), { error: "Invalid instance" });

  const unconfigured = await postRelease(admin.token, "issue-r2", { guid: "abc", indexerId: 1, instance: "anime" });
  assert.equal(unconfigured.status, 422);
  assert.deepEqual(await unconfigured.json(), { error: "radarr (anime) is not configured" });
  assert.equal(opsOf("issueGrab.create").length, 0);

  // Guardrail 32: the REGISTRY decides which slugs exist. A de-registered
  // instance's Url/ApiKey rows can outlive it, and they alone must not turn a
  // guessed slug into searches and grabs on a server the admin removed.
  settings.set("radarrAnimeUrl", "http://radarr-anime.example.com:7878");
  settings.set("radarrAnimeApiKey", "anime-key");
  const stranded = await postRelease(admin.token, "issue-r2", { guid: "abc", indexerId: 1, instance: "anime" });
  assert.equal(stranded.status, 422, "configured keys without a registry entry are not an instance");
  assert.deepEqual(await stranded.json(), { error: "radarr (anime) is not configured" });
  assert.equal(fetchCalls.length, 0, "nothing was asked of the stranded server");
});

test("an instance that is present but not a string (number, array, object) is a 400 on the grab and the refetch, never the default instance", async () => {
  issueRow = { id: "issue-r2n", status: "OPEN", reportedBy: "r", title: "t", mediaType: "MOVIE", tmdbId: 603, tvdbId: null, scope: "FULL", seasonNumber: null, episodeNumber: null };
  settings.set("radarrUrl", "http://radarr.example.com:7878");
  settings.set("radarrApiKey", "hd-key");
  const admin = await mintSession({ role: "ADMIN" });
  for (const instance of [5, ["4k"], { slug: "4k" }]) {
    const grab = await postRelease(admin.token, "issue-r2n", { guid: "abc", indexerId: 1, instance });
    assert.equal(grab.status, 400, `grab instance ${JSON.stringify(instance)}`);
    assert.deepEqual(await grab.json(), { error: "Invalid instance" });
    const refetch = await patchIssue(admin.token, "issue-r2n", { refetch: true, instance });
    assert.equal(refetch.status, 400, `refetch instance ${JSON.stringify(instance)}`);
    assert.deepEqual(await refetch.json(), { error: "Invalid instance" });
  }
  assert.equal(fetchCalls.length, 0, "nothing was asked of any instance");
  assert.equal(opsOf("issueGrab.create").length, 0);
});

test("releases POST (happy grab): the resolved instance slug flows into IssueGrab.arrInstance and the issue is claimed IN_PROGRESS", async () => {
  issueRow = { id: "issue-r3", status: "OPEN", reportedBy: "r", title: "The Matrix", mediaType: "MOVIE", tmdbId: 603, tvdbId: null, scope: "FULL", seasonNumber: null, episodeNumber: null };
  // Configure the legacy 4K Radarr instance and script its two grab calls.
  settings.set("radarr4kUrl", "http://radarr-4k.example.com:7878");
  settings.set("radarr4kApiKey", "4k-api-key");
  const grabBodies: Array<Record<string, unknown>> = [];
  fetchImpl = (url: URL, init?: RequestInit) => {
    if (url.pathname.startsWith("/api/v3/movie")) return jsonResponse([{ id: 42, tmdbId: 603 }]);
    if (url.pathname === "/api/v3/release") {
      if (url.searchParams.has("movieId")) return jsonResponse([RELEASE_ROW]);
      grabBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return jsonResponse({ ok: true });
    }
    throw new Error(`unexpected grab fetch: ${url.href}`);
  };
  const admin = await mintSession({ role: "ADMIN" });

  // The body's indexerId (99) deliberately DISAGREES with the searched release's
  // (RELEASE_ROW, 7): the grab and its audit must take the handle's, never the
  // browser's (guardrail 5e — a browser value only NAMES what the instance reported).
  const res = await postRelease(admin.token, "issue-r3", { guid: await searchHandle(admin.token, "issue-r3"), indexerId: 99, instance: "4k" });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });

  const grab = opsOf("issueGrab.create")[0].args as { data: Record<string, unknown> };
  assert.equal(grab.data.arrInstance, "4k", "the grab is recorded against the picked instance");
  assert.equal(grab.data.tmdbId, 603);
  assert.equal(grab.data.triggeredById, admin.userId);

  // The pre-grab CAS flips the OPEN issue IN_PROGRESS on its own OPEN predicate,
  // so of two callers that both read OPEN only the one whose write matched announces.
  const claim = opsOf("issue.updateMany")[0].args as { where: Record<string, unknown>; data: Record<string, unknown> };
  assert.deepEqual(claim.where.status, "OPEN");
  assert.equal(claim.data.status, "IN_PROGRESS");
  // Two audit rows: the OPEN→IN_PROGRESS flip (written right after its CAS, so
  // it exists even when the grab then fails — pinned below) and the grab itself.
  // audit.ts stores `details` as a JSON string.
  const audits = opsOf("auditLog.create").map((o) => JSON.parse((o.args as { data: { details: string } }).data.details) as Record<string, unknown>);
  assert.equal(audits.length, 2, "the status flip and the grab are each audited");
  assert.deepEqual(audits[0], { trigger: "grab", scope: "FULL", before: { status: "OPEN" }, after: { status: "IN_PROGRESS" } });
  assert.equal(audits[1].trigger, "grab");
  assert.ok(typeof audits[1].grabId === "string" && (audits[1].grabId as string).startsWith("grab-"), "the grab audit carries the IssueGrab id");
  assert.equal(audits[1].instance, "4k");
  assert.equal(audits[1].indexerId, 7, "the audited indexer comes from the handle, not the body's 99");
  assert.equal(grabBodies.length, 1, "exactly one grab reached Radarr");
  assert.equal(grabBodies[0].indexerId, 7, "the grabbed indexer comes from the handle, not the body's 99");
  assert.equal(grabBodies[0].guid, RELEASE_ROW.guid, "the arr is sent its own guid, resolved from the handle");
  assert.equal(audits[1].release, "The.Matrix.1999.1080p", "the release NAME is audited, never the guid");
  assert.equal(audits[1].before, undefined, "the flip is not recorded twice");

  // The OPEN→IN_PROGRESS flip is broadcast like every sibling transition (refetch,
  // claim, message auto-promote): without it other admins' lists and the reporter's
  // own /issues page kept showing OPEN until they navigated.
  assert.deepEqual(sseEvents.map((e) => e.type), ["issue:updated"]);
  assert.equal((sseEvents[0] as { status: string }).status, "IN_PROGRESS");
  assert.equal((sseEvents[0] as { userId: string }).userId, "r", "the SSE targets the reporter");
});

test("releases POST: an already-IN_PROGRESS issue is not re-announced, and a grab that fails AFTER the claim still announces the flip", async () => {
  settings.set("radarr4kUrl", "http://radarr-4k.example.com:7878");
  settings.set("radarr4kApiKey", "4k-api-key");
  fetchImpl = (url: URL) => {
    if (url.pathname.startsWith("/api/v3/movie")) return jsonResponse([{ id: 42, tmdbId: 603 }]);
    if (url.pathname === "/api/v3/release") return url.searchParams.has("movieId") ? jsonResponse([RELEASE_ROW]) : jsonResponse({ ok: true });
    throw new Error(`unexpected grab fetch: ${url.href}`);
  };
  const admin = await mintSession({ role: "ADMIN" });

  // Unchanged status ⇒ no broadcast (the CAS still runs, but nothing to tell anyone).
  issueRow = { id: "issue-r4", status: "IN_PROGRESS", reportedBy: "r", title: "The Matrix", mediaType: "MOVIE", tmdbId: 603, tvdbId: null, scope: "FULL", seasonNumber: null, episodeNumber: null };
  const same = await postRelease(admin.token, "issue-r4", { guid: await searchHandle(admin.token, "issue-r4"), indexerId: 7, instance: "4k" });
  assert.equal(same.status, 200);
  assert.equal(opsOf("issue.updateMany").length, 1, "the CAS still runs");
  assert.equal(sseEvents.length, 0, "an unchanged IN_PROGRESS status is not re-broadcast");
  assert.equal(opsOf("auditLog.create").length, 1, "an unchanged status is not audited as a flip — only the grab is");
  assert.equal((JSON.parse((opsOf("auditLog.create")[0].args as { data: { details: string } }).data.details) as Record<string, unknown>).before, undefined);

  // A 502 grab failure leaves the row IN_PROGRESS by design (an admin attempted it),
  // so the SSE must fire BEFORE the grab — the early return cannot swallow it.
  ops.length = 0;
  sseEvents.length = 0;
  fetchImpl = (url: URL) => {
    if (url.pathname.startsWith("/api/v3/movie")) return jsonResponse([{ id: 42, tmdbId: 603 }]);
    if (url.pathname === "/api/v3/release") return url.searchParams.has("movieId") ? jsonResponse([RELEASE_ROW]) : new Response("boom", { status: 500 });
    throw new Error(`unexpected grab fetch: ${url.href}`);
  };
  issueRow = { id: "issue-r5", status: "OPEN", reportedBy: "r", title: "The Matrix", mediaType: "MOVIE", tmdbId: 603, tvdbId: null, scope: "FULL", seasonNumber: null, episodeNumber: null };
  const failed = await postRelease(admin.token, "issue-r5", { guid: await searchHandle(admin.token, "issue-r5"), indexerId: 7, instance: "4k" });
  assert.equal(failed.status, 502);
  // The client gets the translated generic; the upstream detail ("Arr server
  // error (500) — check the arr service logs") goes to console.error only.
  assert.deepEqual(await failed.json(), { error: "Arr service request failed" });
  assert.ok(errors.some((e) => e.includes("[releases] Grab failed")), "the detail is logged");
  assert.equal(opsOf("issueGrab.create").length, 0, "no grab row for a failed grab");
  assert.deepEqual(sseEvents.map((e) => e.type), ["issue:updated"], "the flip the row still holds is announced");
  assert.equal((sseEvents[0] as { status: string }).status, "IN_PROGRESS");
  // ...and AUDITED: the row is IN_PROGRESS for good (an admin did try), so the
  // audit log must say who moved it even though the grab 502'd. Before the fix
  // the only logAudit sat after the catch's early return — a failed grab left
  // a committed flip with no ISSUE_STATUS_CHANGE row.
  const flipAudits = opsOf("auditLog.create").map((o) => (o.args as { data: { action: string; details: string } }).data);
  assert.equal(flipAudits.length, 1, "exactly the flip is audited — no grab audit for a grab that failed");
  assert.equal(flipAudits[0].action, "ISSUE_STATUS_CHANGE");
  assert.deepEqual(JSON.parse(flipAudits[0].details), { trigger: "grab", scope: "FULL", before: { status: "OPEN" }, after: { status: "IN_PROGRESS" } });
});

test("releases GET returns ONLY the ArrRelease field list — an upstream downloadUrl/infoUrl/magnetUrl (indexer apikey carriers) never reaches a MANAGE_ISSUES holder", async () => {
  issueRow = { id: "issue-g1", status: "OPEN", reportedBy: "r", title: "The Matrix", mediaType: "MOVIE", tmdbId: 603, tvdbId: null, scope: "FULL", seasonNumber: null, episodeNumber: null };
  settings.set("radarr4kUrl", "http://radarr-4k.example.com:7878");
  settings.set("radarr4kApiKey", "4k-api-key");
  // A raw Radarr ReleaseResource: the ArrRelease fields PLUS the ones the
  // interface only pretends aren't there. Newznab/Torznab download URLs embed
  // the admin's indexer apikey.
  const raw = (over: Record<string, unknown>) => ({
    guid: "g1", title: "The.Matrix.1999.2160p", size: 123, indexerId: 7, indexer: "NZBGeek",
    quality: { quality: { id: 19, name: "Remux-2160p", source: "bluray", resolution: 2160 }, revision: { version: 1, real: 0, isRepack: false } },
    qualityWeight: 100, protocol: "usenet", seeders: null, leechers: null, age: 3, rejected: false, rejections: [], downloadAllowed: true,
    downloadUrl: "https://api.nzbgeek.info/api?t=get&id=abc&apikey=INDEXER-SECRET",
    infoUrl: "https://nzbgeek.info/geekseek.php?guid=abc",
    magnetUrl: "magnet:?xt=urn:btih:abc",
    publishDate: "2026-10-01T00:00:00Z", releaseGroup: "GRP", languages: [{ id: 1, name: "English" }],
    ...over,
  });
  fetchImpl = (url: URL) => {
    if (url.pathname.startsWith("/api/v3/movie")) return jsonResponse([{ id: 42, tmdbId: 603 }]);
    if (url.pathname === "/api/v3/release") return jsonResponse([raw({}), raw({ guid: "g2", downloadAllowed: false })]);
    throw new Error(`unexpected releases fetch: ${url.href}`);
  };
  const issueAdmin = await mintSession({ role: "ISSUE_ADMIN" });

  const res = await getReleases(issueAdmin.token, "issue-g1", "?instance=4k");
  assert.equal(res.status, 200);
  const text = await res.text();
  for (const leak of ["downloadUrl", "infoUrl", "magnetUrl", "INDEXER-SECRET", "publishDate", "releaseGroup", "isRepack", "resolution"]) {
    assert.ok(!text.includes(leak), `response must not carry ${leak}`);
  }
  const body = JSON.parse(text) as Array<Record<string, unknown>>;
  assert.equal(body.length, 1, "a downloadAllowed=false release is still filtered out");
  assert.deepEqual(
    Object.keys(body[0]).sort(),
    ["age", "customFormatScore", "customFormats", "downloadAllowed", "guid", "indexer", "indexerId", "languages", "leechers", "protocol", "qualityWeight", "quality", "rejected", "rejections", "releaseWeight", "seeders", "size", "title"].sort(),
    "exactly the ArrRelease field list",
  );
  assert.deepEqual(body[0].quality, { quality: { id: 19, name: "Remux-2160p" }, revision: { version: 1 } }, "nested quality is projected too");
  assert.deepEqual(body[0].languages, ["English"], "languages are projected as NAMES only");
  assert.match(String(body[0].guid), /^[0-9a-f]{32}$/, "an opaque handle");
  assert.ok(!text.includes('"g1"'), "the raw guid never reaches the delegate");
});

test("releases GET/POST: an UNCONFIGURED DEFAULT instance is a translated 422 before any wire, not an English 502; an upstream failure is the translated generic", async () => {
  issueRow = { id: "issue-g2", status: "OPEN", reportedBy: "r", title: "The Matrix", mediaType: "MOVIE", tmdbId: 603, tvdbId: null, scope: "FULL", seasonNumber: null, episodeNumber: null };
  const admin = await mintSession({ role: "ADMIN" });

  // No radarrUrl/radarrApiKey ⇒ the default "" instance is not configured. The
  // old code only checked NAMED slugs and let the arr helper throw "Radarr is not
  // configured" into the catch → 502 + raw English. Same rule for GET and POST.
  const get = await getReleases(admin.token, "issue-g2");
  assert.equal(get.status, 422);
  assert.deepEqual(await get.json(), { error: "Radarr is not configured" });
  const post = await postRelease(admin.token, "issue-g2", { guid: "abc", indexerId: 1 });
  assert.equal(post.status, 422);
  assert.deepEqual(await post.json(), { error: "Radarr is not configured" });
  assert.equal(fetchCalls.length, 0, "a config gap is answered without touching Radarr");
  assert.equal(opsOf("issue.updateMany").length, 0, "the POST never reaches the CAS");

  // Translated: the same two conditions in Spanish.
  const es = new NextRequest("http://localhost:3000/api/issues/issue-g2/releases", {
    method: "GET",
    headers: { cookie: `${COOKIE}=${admin.token}`, "accept-language": "es-ES,es;q=0.9" },
  });
  const esRes = await inScope(() => getReleaseRoute(es, idCtx("issue-g2")));
  assert.equal(esRes.status, 422);
  assert.deepEqual(await esRes.json(), { error: "Radarr no está configurado" });

  // Configured, but Radarr 500s on the release search: 502 with the translated
  // generic — never arrErrorMessage's English/raw err.message.
  settings.set("radarrUrl", "http://radarr.example.com:7878");
  settings.set("radarrApiKey", "hd-api-key");
  fetchImpl = (url: URL) => {
    if (url.pathname.startsWith("/api/v3/movie")) return jsonResponse([{ id: 42, tmdbId: 603 }]);
    if (url.pathname === "/api/v3/release") return new Response("boom", { status: 500 });
    throw new Error(`unexpected releases fetch: ${url.href}`);
  };
  errors.length = 0;
  const upstream = await getReleases(admin.token, "issue-g2");
  assert.equal(upstream.status, 502);
  assert.deepEqual(await upstream.json(), { error: "Arr service request failed" });
  assert.ok(errors.some((e) => e.includes("[releases] Fetch failed")), "the detail is logged, not returned");
  const esUpstream = await inScope(() => getReleaseRoute(new NextRequest("http://localhost:3000/api/issues/issue-g2/releases", {
    method: "GET",
    headers: { cookie: `${COOKIE}=${admin.token}`, "accept-language": "es" },
  }), idCtx("issue-g2")));
  assert.deepEqual(await esUpstream.json(), { error: "La solicitud al servicio Radarr/Sonarr falló" });
});

// ── refetch instance routing (guardrail 32) ────────────────────────────────

test("refetch searches the instance the caller names, not the default", async () => {
  // Issue has no arrInstance column — the same series can sit on several instances —
  // so the caller names it, exactly as the Replace flow does. Without this the search
  // always went to the DEFAULT instance: a SEASON issue filed against the 4K copy
  // re-grabbed and re-imported the HD one, leaving the reported problem untouched
  // while the issue moved to IN_PROGRESS as though it had been handled.
  issueRow = { id: "issue-rf1", status: "OPEN", reportedBy: "r", title: "Show", mediaType: "TV", tmdbId: 1399, tvdbId: 121361, scope: "SEASON", seasonNumber: 2, episodeNumber: null };
  settings.set("sonarr4kUrl", "http://sonarr-4k.example.com:8989");
  settings.set("sonarr4kApiKey", "4k-api-key");
  fetchImpl = (url: URL) => {
    if (url.pathname === "/api/v3/series") return jsonResponse([{ id: 9, tvdbId: 121361 }]);
    if (url.pathname === "/api/v3/command") return jsonResponse({ id: 1 });
    throw new Error(`unexpected refetch fetch: ${url.href}`);
  };
  const admin = await mintSession({ role: "ADMIN" });

  const res = await patchIssue(admin.token, "issue-rf1", { refetch: true, instance: "4k" });
  assert.equal(res.status, 200);

  // The assertion that matters is WHICH server was contacted.
  assert.ok(fetchCalls.length > 0, "refetch must reach Sonarr");
  for (const u of fetchCalls) {
    assert.equal(u.host, "sonarr-4k.example.com:8989", `a refetch call escaped to ${u.href}`);
  }
});

test("refetch with no instance still targets the default — existing callers unchanged", async () => {
  issueRow = { id: "issue-rf2", status: "OPEN", reportedBy: "r", title: "Show", mediaType: "TV", tmdbId: 1399, tvdbId: 121361, scope: "SEASON", seasonNumber: 2, episodeNumber: null };
  settings.set("sonarrUrl", "http://sonarr-hd.example.com:8989");
  settings.set("sonarrApiKey", "hd-api-key");
  settings.set("sonarr4kUrl", "http://sonarr-4k.example.com:8989");
  settings.set("sonarr4kApiKey", "4k-api-key");
  fetchImpl = (url: URL) => {
    if (url.pathname === "/api/v3/series") return jsonResponse([{ id: 9, tvdbId: 121361 }]);
    if (url.pathname === "/api/v3/command") return jsonResponse({ id: 1 });
    throw new Error(`unexpected refetch fetch: ${url.href}`);
  };
  const admin = await mintSession({ role: "ADMIN" });

  assert.equal((await patchIssue(admin.token, "issue-rf2", { refetch: true })).status, 200);

  assert.ok(fetchCalls.length > 0);
  for (const u of fetchCalls) {
    assert.equal(u.host, "sonarr-hd.example.com:8989", "an absent instance must mean the default, not a named one");
  }
});

test("refetch REJECTS a malformed instance slug instead of coercing it to the default", async () => {
  // Coercion would silently search the wrong server on a request that named another.
  issueRow = { id: "issue-rf3", status: "OPEN", reportedBy: "r", title: "Show", mediaType: "TV", tmdbId: 1399, tvdbId: 121361, scope: "FULL", seasonNumber: null, episodeNumber: null };
  const admin = await mintSession({ role: "ADMIN" });

  const res = await patchIssue(admin.token, "issue-rf3", { refetch: true, instance: "../../etc" });
  assert.equal(res.status, 400);
  assert.equal(fetchCalls.length, 0, "a rejected request must not have contacted any server");
});

test("refetch REFUSES a RESOLVED issue with 409 before contacting any arr server", async () => {
  // The post-search CAS only avoided flipping the status; the search itself had
  // already queued a download for a closed issue (stale tab / native / direct API).
  issueRow = { id: "issue-rf4", status: "RESOLVED", reportedBy: "r", title: "Show", mediaType: "TV", tmdbId: 1399, tvdbId: 121361, scope: "SEASON", seasonNumber: 2, episodeNumber: null };
  settings.set("sonarrUrl", "http://sonarr-hd.example.com:8989");
  settings.set("sonarrApiKey", "hd-api-key");
  fetchImpl = (url: URL) => {
    if (url.pathname === "/api/v3/series") return jsonResponse([{ id: 9, tvdbId: 121361 }]);
    if (url.pathname === "/api/v3/command") return jsonResponse({ id: 1 });
    throw new Error(`unexpected refetch fetch: ${url.href}`);
  };
  const admin = await mintSession({ role: "ADMIN" });

  const res = await patchIssue(admin.token, "issue-rf4", { refetch: true });
  assert.equal(res.status, 409);
  assert.equal(fetchCalls.length, 0, "a resolved issue must not trigger a search");
  assert.equal(opsOf("issue.updateMany").length, 0);
  assert.deepEqual(sseEvents, []);
});

test("PATCH reopen (RESOLVED→OPEN) clears the stale resolution; a non-reopen move leaves it alone", async () => {
  // Otherwise a later re-resolve with no note falls back to issue.resolution and
  // re-announces the EARLIER fix to the reporter.
  issueRow = { id: "issue-ro", status: "RESOLVED", reportedBy: "r", title: "t", mediaType: "MOVIE", tmdbId: 1, resolution: "replaced file", posterPath: null };
  const admin = await mintSession({ role: "ISSUE_ADMIN" });

  const res = await patchIssue(admin.token, "issue-ro", { status: "OPEN" });
  assert.equal(res.status, 200);
  const cas = opsOf("issue.updateMany")[0].args as { data: Record<string, unknown> };
  assert.equal(cas.data.status, "OPEN");
  assert.ok("resolution" in cas.data, "the reopen must write the resolution column");
  assert.equal(cas.data.resolution, null);
  assert.ok("resolvedAt" in cas.data, "the reopen must clear resolvedAt");
  assert.equal(cas.data.resolvedAt, null);

  // Control: an OPEN→IN_PROGRESS move never touches the resolution.
  issueRow = { id: "issue-ro2", status: "OPEN", reportedBy: "r", title: "t", mediaType: "MOVIE", tmdbId: 1, resolution: null, posterPath: null };
  await patchIssue(admin.token, "issue-ro2", { status: "IN_PROGRESS" });
  const cas2 = opsOf("issue.updateMany")[1].args as { data: Record<string, unknown> };
  assert.ok(!("resolution" in cas2.data));
});

test("PATCH reopen audits the resolution the row now holds (null), not the cleared note", async () => {
  issueRow = { id: "issue-ra", status: "RESOLVED", reportedBy: "r", title: "t", mediaType: "MOVIE", tmdbId: 1, resolution: "replaced file", posterPath: null };
  const admin = await mintSession({ role: "ISSUE_ADMIN" });
  assert.equal((await patchIssue(admin.token, "issue-ra", { status: "OPEN" })).status, 200);
  const audits = opsOf("auditLog.create").map((o) => JSON.parse((o.args as { data: { details: string } }).data.details) as { after: Record<string, unknown> });
  assert.equal(audits.length, 1);
  assert.deepEqual(audits[0].after, { status: "OPEN", resolution: null });
});

test("PATCH `resolution: null` is an empty note: alone it is the empty-resolution 400, beside a status change it is dropped", async () => {
  issueRow = { id: "issue-rnull", status: "OPEN", reportedBy: "r", title: "t", mediaType: "MOVIE", tmdbId: 1, resolution: null, posterPath: null };
  const admin = await mintSession({ role: "ISSUE_ADMIN" });
  const alone = await patchIssue(admin.token, "issue-rnull", { resolution: null });
  assert.equal(alone.status, 400);
  assert.deepEqual(await alone.json(), { error: "resolution must not be empty" }, "never the misleading 'too long' text");
  assert.equal(opsOf("issue.updateMany").length, 0);

  const withStatus = await patchIssue(admin.token, "issue-rnull", { status: "IN_PROGRESS", resolution: null });
  assert.equal(withStatus.status, 200);
  const cas = opsOf("issue.updateMany")[0].args as { data: Record<string, unknown> };
  assert.equal(cas.data.status, "IN_PROGRESS");
  assert.ok(!("resolution" in cas.data));
  // A non-string note is still the type/length refusal.
  assert.equal((await patchIssue(admin.token, "issue-rnull", { resolution: 5 })).status, 400);
});

test("refetch and Replace release refuse an instance whose integration is OFF (404) or that the registry doesn't list (422), contacting nothing", async () => {
  issueRow = { id: "issue-gate", status: "OPEN", reportedBy: "r", title: "The Matrix", mediaType: "MOVIE", tmdbId: 603, tvdbId: null, scope: "FULL", seasonNumber: null, episodeNumber: null };
  settings.set("radarrUrl", "http://radarr.example.com:7878");
  settings.set("radarrApiKey", "hd-api-key");
  const admin = await mintSession({ role: "ADMIN" });

  settings.set("feature.integration.radarr", "false");
  invalidateFeatureFlagCache();
  const off = await patchIssue(admin.token, "issue-gate", { refetch: true });
  assert.equal(off.status, 404);
  assert.deepEqual(await off.json(), { error: "Radarr integration is disabled" });
  assert.equal((await getReleases(admin.token, "issue-gate", "?instance=")).status, 404);
  assert.equal((await postRelease(admin.token, "issue-gate", { guid: "a".repeat(32), indexerId: 1 })).status, 404);

  settings.delete("feature.integration.radarr");
  invalidateFeatureFlagCache();
  // Guardrail 32: keys left behind by a de-registered named instance are not an instance.
  settings.set("radarrAnimeUrl", "http://radarr-anime.example.com:7878");
  settings.set("radarrAnimeApiKey", "anime-key");
  const stranded = await patchIssue(admin.token, "issue-gate", { refetch: true, instance: "anime" });
  assert.equal(stranded.status, 422);
  assert.deepEqual(await stranded.json(), { error: "radarr (anime) is not configured" });

  assert.equal(fetchCalls.length, 0, "no refused request reached any server");
  assert.equal(opsOf("issue.updateMany").length, 0);
  assert.equal(opsOf("issueGrab.create").length, 0);
});

test("PATCH resolution-only edit on a RESOLVED issue leaves resolvedAt alone (the resolve time is the transition, not the last edit)", async () => {
  issueRow = { id: "issue-rn", status: "RESOLVED", reportedBy: "r", title: "t", mediaType: "MOVIE", tmdbId: 1, resolution: "old", posterPath: null };
  const admin = await mintSession({ role: "ISSUE_ADMIN" });
  const res = await patchIssue(admin.token, "issue-rn", { resolution: "clarified note" });
  assert.equal(res.status, 200);
  const write = opsOf("issue.updateMany")[0].args as { data: Record<string, unknown> };
  assert.equal(write.data.resolution, "clarified note");
  assert.ok(!("resolvedAt" in write.data), "a note edit must not move resolvedAt");

  // Re-sending the SAME status (a native client may echo it with a note) is not
  // a transition either.
  issueRow = { id: "issue-rn2", status: "RESOLVED", reportedBy: "r", title: "t", mediaType: "MOVIE", tmdbId: 1, resolution: "old", posterPath: null };
  await patchIssue(admin.token, "issue-rn2", { status: "RESOLVED", resolution: "same status, new note" });
  const write2 = opsOf("issue.updateMany")[1].args as { data: Record<string, unknown> };
  assert.ok(!("resolvedAt" in write2.data), "an unchanged status must not re-stamp resolvedAt");
});

test("PATCH resolution-only edit is audited with the note before and after", async () => {
  issueRow = { id: "issue-ra", status: "RESOLVED", reportedBy: "r", title: "t", mediaType: "MOVIE", tmdbId: 1, resolution: "old", posterPath: null };
  const admin = await mintSession({ role: "ISSUE_ADMIN" });
  const res = await patchIssue(admin.token, "issue-ra", { resolution: "clarified note" });
  assert.equal(res.status, 200);
  const audits = opsOf("auditLog.create").map((o) => JSON.parse((o.args as { data: { details: string } }).data.details) as Record<string, unknown>);
  assert.equal(audits.length, 1);
  assert.deepEqual(audits[0].before, { status: "RESOLVED", resolution: "old" });
  assert.deepEqual(audits[0].after, { status: "RESOLVED", resolution: "clarified note" });
});

test("messages POST: the reporter replying to a RESOLVED issue reopens it AND clears resolvedAt", async () => {
  issueRow = { id: "issue-rr", status: "RESOLVED", reportedBy: "reporter-rr", title: "Heat", mediaType: "MOVIE", tmdbId: 949, posterPath: null, claimedBy: null, resolution: "fixed" };
  usersById.set("reporter-rr", {
    role: "USER", permissions: 0n, mediaServer: null, sessionsRevokedAt: null,
    passwordChangedAt: null, deactivatedAt: null, email: null, notificationEmail: null,
  });
  const iat = Math.floor(Date.now() / 1000);
  sessionRows.add("sess-rr");
  const token = await signSessionJwt(
    { id: "reporter-rr", role: "USER", permissions: "0", provider: "credentials", sessionId: "sess-rr", expiresAt: iat + 86_400 },
    { expiresInSeconds: 7_200, iat },
  );
  const res = await postMessage(token, "issue-rr", { body: "it broke again" });
  assert.equal(res.status, 201);
  const reopen = opsOf("issue.updateMany").find(
    (o) => (o.args as { data: Record<string, unknown> }).data.status === "OPEN",
  );
  assert.ok(reopen, "the reporter's reply reopens the issue");
  const data = (reopen.args as { data: Record<string, unknown> }).data;
  assert.ok("resolvedAt" in data);
  assert.equal(data.resolvedAt, null);
  await flushMicrotasks();
});

// An issue admin who REPORTED the issue and then replies is talking to
// themselves. The inbox row skipped that case from the start; Discord, push and
// email gated only on the reporter being ACTIVE, so a self-hosted instance where
// the admin files their own issues sent them a DM, a push and an email about
// every one of their own replies. Commit 40fea6e fixed the identical shape in
// the sibling PATCH resolve path and this handler was missed — hence a pin
// rather than a second silent fix.
//
// This asserts on the reporter LOOKUP, not on outbound fetches. A first attempt
// asserted "no network calls on a self-reply" and its own control proved that
// worthless: the reporter-facing channels never reach the wire under this
// harness at all, so the assertion passed against the buggy code too. The
// lookup is the honest observable — the fix short-circuits the read, so its
// absence is visible and its presence on a normal reply is the control.
test("admin replying in their OWN reported thread reads no reporter row and notifies nobody", async () => {
  const admin = await mintSession({ role: "ISSUE_ADMIN" });

  // (1) Admin IS the reporter — nothing reporter-facing may run.
  issueRow = { id: "issue-self", status: "OPEN", reportedBy: admin.userId, title: "Dune", mediaType: "MOVIE", tmdbId: 438631, posterPath: null, claimedBy: null };
  ops.length = 0;
  const selfReply = await postMessage(admin.token, "issue-self", { body: "noting this for myself" });
  assert.equal(selfReply.status, 201);
  await flushMicrotasks();

  // Filtered by SELECT shape, not by id: the session-verification path reads the
  // same row on every request, and in the self case that is the same user. Only
  // the notification read asks for notifyOnIssue.
  const isReporterRead = (o: { args?: unknown }) =>
    !!(o.args as { select?: Record<string, boolean> } | undefined)?.select?.notifyOnIssue;
  const selfLookups = opsOf("user.findUnique").filter(isReporterRead);
  assert.equal(
    selfLookups.length, 0,
    "a self-reply must not even look the reporter up — that read is what gates Discord, push and email",
  );
  assert.equal(opsOf("notification.create").length, 0, "and no inbox row — that guard was already correct");

  // (2) THE CONTROL. Same admin, somebody else's thread: the reporter IS read.
  // Without this the assertion above would also pass on a handler that never
  // notified anyone at all.
  const other = await mintSession({ role: "USER" });
  usersById.set(other.userId, {
    role: "USER", permissions: 0n, mediaServer: null, sessionsRevokedAt: null,
    passwordChangedAt: null, deactivatedAt: null, email: "other@example.com", notificationEmail: null,
  });
  issueRow = { id: "issue-other", status: "OPEN", reportedBy: other.userId, title: "Dune", mediaType: "MOVIE", tmdbId: 438631, posterPath: null, claimedBy: null };
  ops.length = 0;
  const otherReply = await postMessage(admin.token, "issue-other", { body: "on it" });
  assert.equal(otherReply.status, 201);
  await flushMicrotasks();

  const otherLookups = opsOf("user.findUnique").filter(isReporterRead);
  assert.ok(
    otherLookups.length > 0,
    "control: a reply to someone else's thread DOES read the reporter — otherwise the pin above is vacuous",
  );
  assert.equal(
    otherLookups.length, 1,
    "and reads it exactly once — the deactivatedAt chokepoint and the email prefs share one query",
  );
});

// ══════════════════ POST /api/issues/[id]/claim (take-over race) ═════════════
//
// The handler's own CAS (`updateMany where claimedBy = <what I just read>`) only
// guards ITS read→write window — microseconds. The race that actually bites is
// wider: two admins have the issue list open, admin B claims, and admin A's page
// has not received the issue:updated refresh yet. A's button still reads "Claim",
// so A clicks it expecting to take an UNCLAIMED issue and silently takes B's
// claim over, never seeing the take-over confirmation the UI shows when it knows
// the issue is claimed. The route now accepts the claim state the caller was
// rendering and refuses when the row has moved on.
//
// Three properties are pinned below, and they pull in opposite directions on
// purpose — a mutation that satisfies one breaks another:
//   (a) a STALE expectation ⇒ 409 and NO write. Both stale directions are
//       covered, and the unclaimed-expectation case is deliberately expressed as
//       `expectedClaimedBy: null`: `null` is a MEANINGFUL expectation ("I saw
//       this unclaimed"), so presence must be tested with `in`, never
//       truthiness. A truthiness check passes every other test in this section.
//   (b) a MATCHING expectation ⇒ the claim/release toggle still happens.
//   (c) an ABSENT key (a body-less legacy caller — the shipped iOS build and any
//       older web bundle send no body at all) ⇒ the ORIGINAL contract, silent
//       take-over included. Backward compatibility is the reason the field is
//       optional rather than required.

test("claim: a STALE expectation is refused 409 in BOTH directions, with no write, no SSE and no audit", async () => {
  const admin = await mintSession({ role: "ISSUE_ADMIN" });

  // Direction 1 — the caller rendered "unclaimed"; another admin got there first.
  // `null` must be honoured as an expectation: under a truthiness test it would
  // read as "no expectation" and this take-over would go through silently.
  issueRow = {
    id: "issue-claim-1", status: "OPEN", reportedBy: "reporter-c1", title: "Heat",
    claimedBy: "admin-other", claimedUser: { name: "Ada", email: "ada@example.com" },
  };
  const stale = await postClaim(admin.token, "issue-claim-1", { expectedClaimedBy: null });
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), {
    error: "claim-conflict",
    message: "Ada claimed this issue first.",
  });

  // Direction 2 — the caller rendered "claimed by X"; X released it meanwhile.
  issueRow = {
    id: "issue-claim-2", status: "OPEN", reportedBy: "reporter-c2", title: "Heat",
    claimedBy: null, claimedUser: null,
  };
  const released = await postClaim(admin.token, "issue-claim-2", { expectedClaimedBy: "admin-other" });
  assert.equal(released.status, 409);
  assert.deepEqual(await released.json(), {
    error: "claim-conflict",
    message: "This issue is no longer claimed.",
  });

  // The precondition is checked BEFORE the mutation, so a refusal leaves the row
  // — and everything downstream of it — completely untouched.
  assert.equal(opsOf("issue.updateMany").length, 0, "a refused take-over must not touch the row");
  assert.deepEqual(sseEvents, [], "no issue:updated may be broadcast for a refused take-over");
  assert.equal(opsOf("auditLog.create").length, 0, "nothing happened, so nothing is audited");
  assert.equal(issueRow.claimedBy, null, "the row still holds the value the CAS read");
});

test("claim: a MATCHING expectation still claims, and still releases — the toggle is unchanged", async () => {
  const admin = await mintSession({ role: "ISSUE_ADMIN" });

  // Unclaimed row + "I saw it unclaimed" ⇒ claim for me.
  issueRow = {
    id: "issue-claim-3", status: "OPEN", reportedBy: "reporter-c3", title: "Sicario",
    claimedBy: null, claimedUser: null,
  };
  const claimed = await postClaim(admin.token, "issue-claim-3", { expectedClaimedBy: null });
  assert.equal(claimed.status, 200);
  assert.equal((await claimed.json() as { claimedBy: string }).claimedBy, admin.userId);
  const claimCas = opsOf("issue.updateMany")[0].args as { where: Record<string, unknown>; data: Record<string, unknown> };
  assert.equal(claimCas.where.claimedBy, null, "the handler's own CAS still guards the value it read");
  assert.equal(claimCas.data.claimedBy, admin.userId);
  assert.equal(opsOf("auditLog.create").length, 1);
  assert.equal((opsOf("auditLog.create")[0].args as { data: Record<string, unknown> }).data.action, "ISSUE_CLAIM");

  // Self-claimed row + "I saw it claimed by me" ⇒ release.
  ops.length = 0;
  issueRow = {
    id: "issue-claim-4", status: "OPEN", reportedBy: "reporter-c4", title: "Sicario",
    claimedBy: admin.userId, claimedUser: { name: "Me", email: "me@example.com" },
  };
  const releasedRes = await postClaim(admin.token, "issue-claim-4", { expectedClaimedBy: admin.userId });
  assert.equal(releasedRes.status, 200);
  assert.equal((await releasedRes.json() as { claimedBy: string | null }).claimedBy, null);
  const releaseCas = opsOf("issue.updateMany")[0].args as { data: Record<string, unknown> };
  assert.deepEqual(releaseCas.data, { claimedBy: null, claimedAt: null });
  assert.equal((opsOf("auditLog.create")[0].args as { data: Record<string, unknown> }).data.action, "ISSUE_UNCLAIM");
});

test("claim: an issue deleted between the claim's swap and its re-read is a 404 — never a 200 with a null body, announced or audited", async () => {
  const admin = await mintSession({ role: "ISSUE_ADMIN" });
  issueRow = { id: "issue-claim-gone", status: "OPEN", reportedBy: "reporter-g", title: "Sicario", claimedBy: null, claimedUser: null };
  const realUpdateMany = issueModel.updateMany;
  issueModel.updateMany = async (args) => {
    const res = await realUpdateMany(args);
    issueRow = null; // another admin deleted it right after this swap
    return res;
  };
  try {
    const res = await postClaim(admin.token, "issue-claim-gone", { expectedClaimedBy: null });
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: "Not found" });
  } finally {
    issueModel.updateMany = realUpdateMany;
  }
  assert.deepEqual(sseEvents, []);
  assert.equal(opsOf("auditLog.create").length, 0);
});

test("claim: an ABSENT expectedClaimedBy keeps the ORIGINAL contract — a body-less caller still takes a claim over", async () => {
  // Backward compatibility, not an oversight: the shipped iOS build and any web
  // bundle older than this change POST with no body at all. Making the field
  // required (or defaulting a missing key to `null`) would 409 every one of them
  // on any claimed issue — a take-over they are entitled to perform.
  const admin = await mintSession({ role: "ISSUE_ADMIN" });

  issueRow = {
    id: "issue-claim-5", status: "OPEN", reportedBy: "reporter-c5", title: "Tenet",
    claimedBy: "admin-other", claimedUser: { name: "Ada", email: "ada@example.com" },
  };
  const bodyless = await postClaim(admin.token, "issue-claim-5"); // no body whatsoever
  assert.equal(bodyless.status, 200, "a legacy body-less caller must keep working");
  assert.equal((await bodyless.json() as { claimedBy: string }).claimedBy, admin.userId);
  assert.equal(opsOf("issue.updateMany").length, 1, "the take-over really happened");
  assert.deepEqual(sseEvents.map((e) => e.type), ["issue:updated"]);

  // `{}` is the same thing over the wire — an object with no such key.
  ops.length = 0;
  issueRow = {
    id: "issue-claim-6", status: "OPEN", reportedBy: "reporter-c6", title: "Tenet",
    claimedBy: "admin-other", claimedUser: { name: "Ada", email: "ada@example.com" },
  };
  const emptyBody = await postClaim(admin.token, "issue-claim-6", {});
  assert.equal(emptyBody.status, 200);
  assert.equal((await emptyBody.json() as { claimedBy: string }).claimedBy, admin.userId);
});

test("claim: a literal JSON `null` (or primitive) body toggles exactly like an empty body — no precondition, no 500", async () => {
  // The distinguishing case is an issue ALREADY claimed by someone else: a body
  // of `null` must NOT be read as `{ expectedClaimedBy: null }` ("I saw it
  // unclaimed"), which would 409 this legitimate take-over; and it must not
  // reach the `in` operator raw (a TypeError → 500).
  const admin = await mintSession({ role: "ISSUE_ADMIN" });
  for (const [i, body] of ([null, 5, "x"] as unknown[]).entries()) {
    ops.length = 0;
    issueRow = {
      id: `issue-claim-null-${i}`, status: "OPEN", reportedBy: "reporter-n", title: "Tenet",
      claimedBy: "admin-other", claimedUser: { name: "Ada", email: "ada@example.com" },
    };
    const res = await postClaim(admin.token, `issue-claim-null-${i}`, body);
    assert.equal(res.status, 200, `body ${JSON.stringify(body)} must behave like an absent body`);
    assert.equal((await res.json() as { claimedBy: string }).claimedBy, admin.userId, "the take-over happened");
    assert.equal(opsOf("issue.updateMany").length, 1);
  }
  // And a self-held claim is released by a `null` body, as by an empty one.
  ops.length = 0;
  issueRow = {
    id: "issue-claim-null-self", status: "OPEN", reportedBy: "reporter-n", title: "Tenet",
    claimedBy: admin.userId, claimedUser: { name: "Me", email: "me@example.com" },
  };
  const released = await postClaim(admin.token, "issue-claim-null-self", null);
  assert.equal(released.status, 200);
  assert.equal((await released.json() as { claimedBy: string | null }).claimedBy, null);
});

test("claim: a present-but-non-string, non-null expectedClaimedBy → 400 before any read or write", async () => {
  const admin = await mintSession({ role: "ISSUE_ADMIN" });
  issueRow = {
    id: "issue-claim-7", status: "OPEN", reportedBy: "reporter-c7", title: "Dune",
    claimedBy: null, claimedUser: null,
  };
  const res = await postClaim(admin.token, "issue-claim-7", { expectedClaimedBy: 42 });
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: "Invalid expectedClaimedBy" });
  assert.equal(opsOf("issue.findUnique").length, 0, "the shape check precedes the row read");
  assert.equal(opsOf("issue.updateMany").length, 0);
});

test("messages POST: a NAME-LESS manager's reply reaches the reporter as 'Admin' — never the manager's email (the GET strips it for them too)", async () => {
  usersById.set("reporter-owner9", {
    role: "USER", permissions: 0n, mediaServer: null, sessionsRevokedAt: null,
    passwordChangedAt: null, deactivatedAt: null, email: "owner9@example.com", notificationEmail: null,
  });
  issueRow = { id: "issue-n9", status: "OPEN", reportedBy: "reporter-owner9", title: "Heat", mediaType: "MOVIE", tmdbId: 949, posterPath: "/h.jpg", claimedBy: null };
  const admin = await mintSession({ role: "ISSUE_ADMIN" }); // no display name on the session
  const res = await postMessage(admin.token, "issue-n9", { body: "on it" });
  assert.equal(res.status, 201);
  const note = opsOf("notification.create")[0].args as { data: { userId: string; body: string; data: { author: string } } };
  assert.equal(note.data.userId, "reporter-owner9");
  assert.equal(note.data.body, "Admin replied: on it");
  assert.equal(note.data.data.author, "Admin");
  assert.ok(!JSON.stringify(note).includes("@example.com"), JSON.stringify(note));
});

test("messages POST: a NAME-LESS manager's reply is labelled in the REPORTER's language, never the replying admin's", async () => {
  usersById.set("reporter-es", {
    role: "USER", permissions: 0n, mediaServer: null, sessionsRevokedAt: null,
    passwordChangedAt: null, deactivatedAt: null, email: "es@example.com", notificationEmail: null, locale: "es",
  });
  usersById.set("reporter-en", {
    role: "USER", permissions: 0n, mediaServer: null, sessionsRevokedAt: null,
    passwordChangedAt: null, deactivatedAt: null, email: "en@example.com", notificationEmail: null, locale: "en",
  });
  const admin = await mintSession({ role: "ISSUE_ADMIN" }); // no display name
  const post = (id: string, acceptLanguage: string) => {
    const req = new NextRequest(`http://localhost:3000/api/issues/${id}/messages`, {
      method: "POST",
      headers: { cookie: `${COOKIE}=${admin.token}`, "content-type": "application/json", "accept-language": acceptLanguage },
      body: JSON.stringify({ body: "on it" }),
    });
    return inScope(() => postMessageRoute(req, idCtx(id)));
  };
  // A Spanish-speaking admin replies to an English reporter: "Admin", not "Administrador".
  issueRow = { id: "issue-l1", status: "IN_PROGRESS", reportedBy: "reporter-en", title: "Heat", mediaType: "MOVIE", tmdbId: 949, posterPath: null, claimedBy: null };
  assert.equal((await post("issue-l1", "es")).status, 201);
  // An English admin replies to a Spanish reporter: the reporter's word.
  issueRow = { id: "issue-l2", status: "IN_PROGRESS", reportedBy: "reporter-es", title: "Heat", mediaType: "MOVIE", tmdbId: 949, posterPath: null, claimedBy: null };
  assert.equal((await post("issue-l2", "en")).status, 201);
  const notes = opsOf("notification.create").map((o) => (o.args as { data: { userId: string; data: { author: string } } }).data);
  assert.deepEqual(notes.map((n) => [n.userId, n.data.author]), [["reporter-en", "Admin"], ["reporter-es", "Administrador"]]);
});

test("messages GET is gated on the issues feature flag for the reporter, like POST — an issue admin still reads the thread", async () => {
  const reporter = await mintSession();
  issueRow = { id: "issue-gated", status: "OPEN", reportedBy: reporter.userId, title: "t", mediaType: "MOVIE", tmdbId: 1, posterPath: null, claimedBy: null };
  settings.set("feature.page.issues", "false");
  const res = await inScope(() => getMessagesRoute(issuesReq(reporter.token, { method: "GET", path: "/issue-gated/messages" }), idCtx("issue-gated")));
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: "Issue reporting is disabled" });
  assert.equal(opsOf("issueMessage.findMany").length, 0);

  const admin = await mintSession({ role: "ISSUE_ADMIN" });
  const asAdmin = await inScope(() => getMessagesRoute(issuesReq(admin.token, { method: "GET", path: "/issue-gated/messages" }), idCtx("issue-gated")));
  assert.equal(asAdmin.status, 200);
});

// ═══════════════════ filing the same report twice ════════════════════════════

test("POST filed again while the first is still open answers that issue: one row, one issue:new, one admin fan-out — a different note files anew", async () => {
  settings.set("rateLimitIssues", "1000");
  fetchImpl = tmdbVerifyFetch;
  plexHas = true;
  const { userId, token } = await mintSession();
  const body = createBody({ note: "audio drops out at 12:00" });

  const first = await postIssue(token, body);
  assert.equal(first.status, 201);
  const firstId = ((await first.json()) as { id: string }).id;
  const again = await postIssue(token, body);
  assert.equal(again.status, 201, "the success shape is kept — the web POST and Discord's /issue both read it");
  assert.equal(((await again.json()) as { id: string }).id, firstId, "the open issue is answered");
  assert.equal(opsOf("issue.create").length, 1, "no second row");
  assert.deepEqual(sseEvents.map((e) => e.type), ["issue:new"], "no second announcement");
  const dupCheck = opsOf("issue.findFirst")[1].args as { where: Record<string, unknown> };
  assert.equal(dupCheck.where.reportedBy, userId, "only the reporter's own reports count");
  assert.deepEqual(dupCheck.where.status, { in: ["OPEN", "IN_PROGRESS"] }, "a resolved report can be filed again");

  // The first POST's fan-out does work; the duplicate's does none.
  assert.equal(afterTasks.length, 2);
  settingReads = 0;
  await afterTasks[0]();
  assert.ok(settingReads > 0, "control: the real fan-out reads its channel settings");
  settingReads = 0;
  await afterTasks[1]();
  assert.equal(settingReads, 0, "the duplicate's fan-out is a no-op");

  // A different note is new information: filed, never dropped.
  const withNote = await postIssue(token, createBody({ note: "and the subtitles are out of sync" }));
  assert.equal(withNote.status, 201);
  assert.notEqual(((await withNote.json()) as { id: string }).id, firstId);
  assert.equal(opsOf("issue.create").length, 2);
});

test("POST: a TV issue for a title in no library is refused before any Sonarr lookup; past the gate the lookup runs", async () => {
  settings.set("rateLimitIssues", "1000");
  settings.set("sonarrUrl", "http://sonarr.example.com:8989");
  settings.set("sonarrApiKey", "sonarr-key");
  fetchImpl = tmdbVerifyFetch;
  const { token } = await mintSession();
  const tv = createBody({ mediaType: "TV", tmdbId: 1396 });

  const refused = await postIssue(token, tv);
  assert.equal(refused.status, 422);
  assert.deepEqual(await refused.json(), { error: "This title isn't in the library — issues can only be filed for available media." });
  assert.deepEqual(fetchCalls.map((u) => `${u.hostname}${u.pathname}`), ["api.themoviedb.org/3/tv/1396"], "only the TMDB verify — no tvdb lookup for a refused report");

  // Control: in the library, the tvdb resolution does run (after the gate).
  fetchCalls.length = 0;
  jellyfinHas = true;
  const filed = await postIssue(token, tv);
  assert.equal(filed.status, 201);
  assert.ok(fetchCalls.length > 1, `the tvdb lookup ran: ${fetchCalls.map((u) => u.href).join(", ")}`);
});

// ═══════════════════ GET /api/issues paging ══════════════════════════════════

test("GET pages with an optional keyset cursor over (createdAt, id) desc; a malformed cursor serves the first page; a full page names the next cursor", async () => {
  const manager = await mintSession({ permissions: String(Permission.MANAGE_ISSUES) });
  const at = new Date("2026-10-01T12:00:00.000Z");
  type ListArgs = { where: Record<string, unknown>; orderBy: unknown; take: number };
  const argsOf = () => opsOf("issue.findMany").at(-1)!.args as ListArgs;

  await listIssues(manager.token, `?cursor=${encodeURIComponent(`${at.toISOString()}|issue-50`)}`);
  assert.deepEqual(argsOf().where.OR, [{ createdAt: { lt: at } }, { createdAt: at, id: { lt: "issue-50" } }]);
  assert.deepEqual(argsOf().orderBy, [{ createdAt: "desc" }, { id: "desc" }], "a stable order the cursor can continue");
  assert.equal(argsOf().take, 50, "the default page size is unchanged");

  // A plain user's page is still their own issues only.
  const user = await mintSession();
  await listIssues(user.token, `?limit=500&cursor=${encodeURIComponent(`${at.toISOString()}|issue-50`)}`);
  assert.equal(argsOf().where.reportedBy, user.userId);
  assert.ok(Array.isArray(argsOf().where.OR));
  assert.equal(argsOf().take, 100, "the clamp is unchanged");

  for (const bad of ["garbage", "|issue-1", "not-a-date|issue-1", `${at.toISOString()}|`]) {
    const res = await listIssues(manager.token, `?cursor=${encodeURIComponent(bad)}`);
    assert.equal(res.status, 200, bad);
    assert.deepEqual(argsOf().where, {}, `${bad}: the first page`);
  }

  // The response stays a bare array; a FULL page carries the next cursor.
  issueListRows = [
    { id: "issue-b", title: "B", status: "OPEN", createdAt: new Date("2026-10-03T00:00:00.000Z") },
    { id: "issue-a", title: "A", status: "OPEN", createdAt: at },
  ];
  const full = await listIssues(manager.token, "?limit=2");
  assert.ok(Array.isArray(await full.json()));
  assert.equal(full.headers.get("x-next-cursor"), `${at.toISOString()}|issue-a`);
  const short = await listIssues(manager.token, "?limit=3");
  assert.equal(short.headers.get("x-next-cursor"), null, "a short page is the last");
});

// ═══════════════════ PATCH that changes nothing ══════════════════════════════

test("PATCH that changes nothing (the current status, an empty body, refetch:false) answers the issue with no write, no SSE and no audit; a note-only edit still writes", async () => {
  const admin = await mintSession({ role: "ISSUE_ADMIN" });
  const open = { id: "issue-noop", status: "OPEN", reportedBy: "r", title: "t", mediaType: "MOVIE", tmdbId: 1, resolution: null, posterPath: null };
  for (const body of [{ status: "OPEN" }, {}, { refetch: false }, { status: "OPEN", resolution: "  " }]) {
    ops.length = 0;
    sseEvents.length = 0;
    issueRow = { ...open };
    const res = await patchIssue(admin.token, "issue-noop", body);
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(((await res.json()) as { id: string; status: string }).status, "OPEN");
    assert.equal(opsOf("issue.updateMany").length, 0, `${JSON.stringify(body)}: no write`);
    assert.deepEqual(sseEvents, [], `${JSON.stringify(body)}: nothing to announce`);
    assert.equal(opsOf("auditLog.create").length, 0, `${JSON.stringify(body)}: nothing to audit`);
  }

  // A resolution-only edit on an OPEN issue is a real edit (deliberate — not gated).
  ops.length = 0;
  sseEvents.length = 0;
  issueRow = { ...open };
  const note = await patchIssue(admin.token, "issue-noop", { resolution: "x" });
  assert.equal(note.status, 200);
  assert.deepEqual((opsOf("issue.updateMany")[0].args as { data: Record<string, unknown> }).data, { resolution: "x" });
  assert.deepEqual(sseEvents.map((e) => e.type), ["issue:updated"]);
});

// ═══════════════════ the IN_PROGRESS promotion, shared ═══════════════════════

test("refetch on an issue already IN_PROGRESS re-announces and re-audits nothing; from OPEN it announces and audits the flip once", async () => {
  settings.set("radarrUrl", "http://radarr.example.com:7878");
  settings.set("radarrApiKey", "hd-api-key");
  fetchImpl = (url: URL) => {
    if (url.pathname.startsWith("/api/v3/movie")) return jsonResponse([{ id: 42, tmdbId: 603 }]);
    if (url.pathname === "/api/v3/command") return jsonResponse({ id: 1 });
    throw new Error(`unexpected refetch fetch: ${url.href}`);
  };
  const admin = await mintSession({ role: "ADMIN" });
  const flips = () => opsOf("auditLog.create").filter((o) => (o.args as { data: { action: string } }).data.action === "ISSUE_STATUS_CHANGE");

  issueRow = { id: "issue-ip", status: "IN_PROGRESS", reportedBy: "r", title: "The Matrix", mediaType: "MOVIE", tmdbId: 603, tvdbId: null, scope: "FULL", seasonNumber: null, episodeNumber: null };
  const same = await patchIssue(admin.token, "issue-ip", { refetch: true });
  assert.equal(same.status, 200);
  assert.equal(((await same.json()) as { arrError: unknown }).arrError, null);
  assert.equal(opsOf("issue.updateMany").length, 1, "the CAS still runs");
  assert.deepEqual(sseEvents.filter((e) => e.type === "issue:updated"), [], "IN_PROGRESS → IN_PROGRESS is not news");
  assert.equal(flips().length, 0, "and not a status change to audit");

  ops.length = 0;
  sseEvents.length = 0;
  issueRow = { ...issueRow, id: "issue-op", status: "OPEN" };
  const fromOpen = await patchIssue(admin.token, "issue-op", { refetch: true });
  assert.equal(fromOpen.status, 200);
  assert.deepEqual(sseEvents.filter((e) => e.type === "issue:updated").map((e) => e.status), ["IN_PROGRESS"]);
  assert.equal(flips().length, 1);
  assert.deepEqual(JSON.parse((flips()[0].args as { data: { details: string } }).data.details), {
    trigger: "refetch", before: { status: "OPEN" }, after: { status: "IN_PROGRESS" },
  });
});

// ═══════════════════ the resolve announcement, shared ════════════════════════

test("PATCH resolve with no note stores the inbox row the auto-resolve stores: the English body and { v: 1, resolution: null }", async () => {
  usersById.set("reporter-plain", {
    role: "USER", permissions: 0n, mediaServer: null, sessionsRevokedAt: null,
    passwordChangedAt: null, deactivatedAt: null, email: null, notificationEmail: null,
  });
  issueRow = { id: "issue-plain", status: "OPEN", reportedBy: "reporter-plain", title: "Dune", mediaType: "MOVIE", tmdbId: 438631, resolution: null, posterPath: null, issueType: "BAD_VIDEO" };
  const admin = await mintSession({ role: "ISSUE_ADMIN" });
  const res = await patchIssue(admin.token, "issue-plain", { status: "RESOLVED" });
  assert.equal(res.status, 200);
  const note = (opsOf("notification.create")[0].args as { data: Record<string, unknown> }).data;
  assert.equal(note.userId, "reporter-plain");
  assert.equal(note.body, "Your reported issue was resolved.");
  assert.deepEqual(note.data, { v: 1, resolution: null });
});

// ═══════════════════ GET /api/issues/[id]/messages ═══════════════════════════

test("messages GET reads the newest 500 and answers them oldest first, as a bare array", async () => {
  const reporter = await mintSession();
  issueRow = { id: "issue-thread", status: "OPEN", reportedBy: reporter.userId, title: "t", mediaType: "MOVIE", tmdbId: 1, posterPath: null, claimedBy: null };
  // The query asks newest first: the stub answers in that order.
  messageRows = [3, 2, 1].map((n) => ({ id: `m${n}`, body: `message ${n}`, createdAt: new Date(Date.UTC(2026, 9, n)), author: { name: "n", role: "USER" } }));

  const res = await inScope(() => getMessagesRoute(issuesReq(reporter.token, { method: "GET", path: "/issue-thread/messages" }), idCtx("issue-thread")));
  assert.equal(res.status, 200);
  const body = (await res.json()) as Array<{ id: string }>;
  assert.deepEqual(body.map((m) => m.id), ["m1", "m2", "m3"], "oldest first");
  const args = opsOf("issueMessage.findMany")[0].args as { take: number; orderBy: unknown; include: { author: { select: Record<string, boolean> } } };
  assert.equal(args.take, 501, "the read is bounded, one row past the cap to detect a cut");
  assert.equal(res.headers.get("x-truncated"), "false");
  assert.deepEqual(args.orderBy, [{ createdAt: "desc" }, { id: "desc" }], "the bound keeps the NEWEST messages");
  assert.equal(args.include.author.select.email, undefined, "the reporter is not sent authors' emails");
});

test("messages GET reports a cut thread in X-Truncated and drops only the oldest row", async () => {
  const reporter = await mintSession();
  issueRow = { id: "issue-thread", status: "OPEN", reportedBy: reporter.userId, title: "t", mediaType: "MOVIE", tmdbId: 1, posterPath: null, claimedBy: null };
  // Newest first, one row more than the cap.
  messageRows = Array.from({ length: 501 }, (_, i) => ({ id: `m${501 - i}`, body: "b", createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 501 - i)), author: { name: "n", role: "USER" } }));

  const res = await inScope(() => getMessagesRoute(issuesReq(reporter.token, { method: "GET", path: "/issue-thread/messages" }), idCtx("issue-thread")));
  const body = (await res.json()) as Array<{ id: string }>;
  assert.equal(body.length, 500);
  assert.equal(body[0].id, "m2", "the oldest row is the one dropped");
  assert.equal(res.headers.get("x-truncated"), "true");
  assert.equal(res.headers.get("x-truncated-cap"), "500");
});

test("messages GET with ?before= asks for the messages strictly older than that one, under the same cap; a malformed cursor reads the newest page", async () => {
  const reporter = await mintSession();
  issueRow = { id: "issue-thread", status: "OPEN", reportedBy: reporter.userId, title: "t", mediaType: "MOVIE", tmdbId: 1, posterPath: null, claimedBy: null };
  messageRows = [];
  const at = "2026-10-01T12:00:00.000Z";
  const get = (query: string) => inScope(() => getMessagesRoute(issuesReq(reporter.token, { method: "GET", path: "/issue-thread/messages", query }), idCtx("issue-thread")));
  await get(`?before=${encodeURIComponent(`${at}|m-9`)}`);
  await get("?before=garbage");
  const finds = opsOf("issueMessage.findMany").map((o) => o.args as { where: Record<string, unknown>; take: number });
  assert.deepEqual(finds[0].where, {
    issueId: "issue-thread",
    OR: [{ createdAt: { lt: new Date(at) } }, { createdAt: new Date(at), id: { lt: "m-9" } }],
  });
  assert.equal(finds[0].take, 501);
  assert.deepEqual(finds[1].where, { issueId: "issue-thread" });
});

// ═══════════════════ DELETE /api/issues/[id] ═════════════════════════════════

test("DELETE answers 404, not a 500, when another admin deleted the issue first", async () => {
  issueRow = { id: "issue-gone", status: "OPEN", reportedBy: "reporter-d", title: "Heat", mediaType: "MOVIE", tmdbId: 949, posterPath: null };
  const admin = await mintSession({ role: "ISSUE_ADMIN" });
  issueDeleteThrows = Object.assign(new Error("Record to delete does not exist."), { name: "PrismaClientKnownRequestError", code: "P2025" });
  try {
    const req = new NextRequest("http://localhost:3000/api/issues/issue-gone", {
      method: "DELETE",
      headers: { cookie: `${COOKIE}=${admin.token}` },
    });
    const res = await inScope(() => deleteIssueRoute(req, idCtx("issue-gone")));
    assert.equal(res.status, 404);
    assert.equal(sseEvents.length, 0, "nothing was deleted by this call, so nothing is broadcast");
  } finally {
    issueDeleteThrows = null;
  }
});

test("DELETE audits inside its transaction through the shared row builder: a control character in the user agent is stripped", async () => {
  issueRow = { id: "issue-del", status: "OPEN", reportedBy: "reporter-d", title: "Heat", mediaType: "MOVIE", tmdbId: 949, posterPath: null };
  const admin = await mintSession({ role: "ISSUE_ADMIN" });
  const ua = "curl/8\x1b[2J\x9bforged";
  const req = new NextRequest("http://localhost:3000/api/issues/issue-del", {
    method: "DELETE",
    headers: { cookie: `${COOKIE}=${admin.token}`, "user-agent": ua },
  });
  const res = await inScope(() => deleteIssueRoute(req, idCtx("issue-del")));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });

  // In order, inside the one transaction: the delete, then its audit row.
  const order = ops.map((o) => o.op).filter((op) => ["$transaction", "issue.delete", "auditLog.create"].includes(op));
  assert.deepEqual(order, ["$transaction", "issue.delete", "auditLog.create"]);
  const row = (opsOf("auditLog.create")[0].args as { data: Record<string, unknown> }).data;
  assert.equal(row.action, "ISSUE_DELETE");
  assert.equal(row.target, "issue:issue-del");
  assert.deepEqual(JSON.parse(row.details as string), { action: "delete", title: "Heat", mediaType: "MOVIE" });
  assert.equal(row.userAgent, "curl/8[2Jforged", "ESC and the C1 control are stripped");
  assert.deepEqual(sseEvents.map((e) => e.type), ["issue:deleted"]);
});

// ═══ A reply's announcement is queued WITH the message (guardrail 14f) ═════

test("messages POST queues ONE outbox row right after the message insert and settles it once the channels returned", async () => {
  usersById.set("reporter-ob", {
    role: "USER", permissions: 0n, mediaServer: null, sessionsRevokedAt: null,
    passwordChangedAt: null, deactivatedAt: null, email: null, notificationEmail: null,
  });
  issueRow = { id: "issue-ob", status: "IN_PROGRESS", reportedBy: "reporter-ob", title: "Prisoners", mediaType: "MOVIE", tmdbId: 146233, posterPath: "/p.jpg", issueType: "BAD_VIDEO", claimedBy: null };
  const admin = await mintSession({ role: "ISSUE_ADMIN" });

  const res = await postMessage(admin.token, "issue-ob", { body: "fixed, try again" });
  assert.equal(res.status, 201);
  const messageId = ((await res.json()) as { id: string }).id;

  const order = ops.map((o) => o.op).filter((op) => op === "issueMessage.create" || op === "outbox.create");
  assert.deepEqual(order, ["issueMessage.create", "outbox.create"]);
  const row = (opsOf("outbox.create")[0].args as { data: Record<string, unknown> }).data;
  assert.equal(row.kind, "issue.reply");
  assert.equal(row.dedupeKey, `issue.reply:${messageId}:all`);
  assert.equal(row.userId, admin.userId);
  const payload = row.payload as { issue: Record<string, unknown>; messageId: string };
  assert.equal(payload.messageId, messageId);
  // A projection of the issue — plain JSON, only what the announcer reads.
  assert.deepEqual(Object.keys(payload.issue).sort(), ["claimedBy", "id", "issueType", "mediaType", "posterPath", "reportedBy", "title", "tmdbId"]);

  for (let i = 0; i < 30; i++) await flushMicrotasks();
  const settled = opsOf("outbox.deleteMany").map((o) => (o.args as { where: { dedupeKey: { in: string[] } } }).where.dedupeKey.in);
  assert.deepEqual(settled, [[`issue.reply:${messageId}:all`]]);
});

test("a reply whose reporter read FAILS sends nothing — no agent, no admin channel — and stays owed for one whole redelivery", async () => {
  const { invalidateAgentCache } = await import("../src/lib/notify-agents.ts");
  usersById.set("reporter-rf", {
    role: "USER", permissions: 0n, mediaServer: null, sessionsRevokedAt: null,
    passwordChangedAt: null, deactivatedAt: null, email: null, notificationEmail: null,
  });
  issueRow = { id: "issue-rf", status: "IN_PROGRESS", reportedBy: "reporter-rf", title: "Prisoners", mediaType: "MOVIE", tmdbId: 146233, posterPath: null, issueType: "BAD_VIDEO", claimedBy: null };
  const admin = await mintSession({ role: "ISSUE_ADMIN" });

  userReadThrows.add("reporter-rf");
  try {
    invalidateAgentCache();
    ops.length = 0;
    assert.equal((await postMessage(admin.token, "issue-rf", { body: "fixed?" })).status, 201);
    for (let i = 0; i < 30; i++) await flushMicrotasks();
    assert.equal(opsOf("outbox.create").length, 1);
    assert.equal(opsOf("outbox.deleteMany").length, 0, "owed: the drain announces it again");
    assert.equal(opsOf("notificationAgent.findMany").length, 0, "no agent emit before the reporter read answered");
    assert.equal(opsOf("user.findMany").length, 0, "no admin-side channel started");
  } finally {
    userReadThrows.delete("reporter-rf");
  }

  // Control: a readable reporter — the agents and the admin side go out, settled.
  invalidateAgentCache();
  ops.length = 0;
  assert.equal((await postMessage(admin.token, "issue-rf", { body: "fixed now" })).status, 201);
  for (let i = 0; i < 30; i++) await flushMicrotasks();
  assert.ok(opsOf("notificationAgent.findMany").length > 0, "fixture sanity: the emit reads the agents");
  assert.ok(opsOf("user.findMany").length > 0, "fixture sanity: an admin-side channel reads its recipients");
  assert.equal(opsOf("outbox.deleteMany").length, 1);
});

test("a reply to a DEACTIVATED reporter still reaches the admin side and is settled", async () => {
  usersById.set("reporter-dz", {
    role: "USER", permissions: 0n, mediaServer: null, sessionsRevokedAt: null,
    passwordChangedAt: null, deactivatedAt: new Date(), email: null, notificationEmail: null,
  });
  issueRow = { id: "issue-dz", status: "IN_PROGRESS", reportedBy: "reporter-dz", title: "Prisoners", mediaType: "MOVIE", tmdbId: 146233, posterPath: null, issueType: "BAD_VIDEO", claimedBy: null };
  const admin = await mintSession({ role: "ISSUE_ADMIN" });
  ops.length = 0;
  assert.equal((await postMessage(admin.token, "issue-dz", { body: "fixed?" })).status, 201);
  for (let i = 0; i < 30; i++) await flushMicrotasks();
  assert.ok(opsOf("user.findMany").length > 0, "the admin side still goes out");
  assert.equal(opsOf("notification.create").length, 0, "the disabled reporter gets nothing");
  assert.equal(opsOf("outbox.deleteMany").length, 1, "nobody to wait for: settled");
});

// A claimed issue narrows the admin side to the claimer, but only while the
// claimer can still hear it: nothing clears `claimedBy`, so a claimer since
// disabled or stripped of MANAGE_ISSUES would leave every admin unaware. The
// admin side's recipient read (user.findMany) carries the narrowing as its id
// filter.
function adminSideIdFilters(): unknown[] {
  return opsOf("user.findMany").map((o) => (o.args as { where?: { id?: unknown } }).where?.id);
}

async function replyOnClaimedIssue(claimer: Partial<DbUser> | null, issueId: string): Promise<{ status: number; reporterId: string }> {
  const reporter = await mintSession();
  if (claimer) {
    usersById.set(`claimer-${issueId}`, {
      role: "ISSUE_ADMIN", permissions: 0n, mediaServer: null, sessionsRevokedAt: null,
      passwordChangedAt: null, deactivatedAt: null, email: null, notificationEmail: null,
      ...claimer,
    });
  }
  issueRow = { id: issueId, status: "IN_PROGRESS", reportedBy: reporter.userId, title: "Prisoners", mediaType: "MOVIE", tmdbId: 146233, posterPath: null, issueType: "BAD_VIDEO", claimedBy: `claimer-${issueId}` };
  ops.length = 0;
  const res = await postMessage(reporter.token, issueId, { body: "still broken" });
  for (let i = 0; i < 30; i++) await flushMicrotasks();
  return { status: res.status, reporterId: reporter.userId };
}

test("a reply on an issue claimed by an active issue admin goes to the claimer alone", async () => {
  const { status } = await replyOnClaimedIssue({}, "issue-cl-ok");
  assert.equal(status, 201);
  const filters = adminSideIdFilters();
  assert.ok(filters.length > 0, "fixture sanity: an admin-side channel reads its recipients");
  assert.ok(filters.every((f) => f === "claimer-issue-cl-ok"), JSON.stringify(filters));
  assert.equal(opsOf("outbox.deleteMany").length, 1);
});

test("a reply on an issue whose claimer is DISABLED, DEMOTED or gone reaches every issue admin but the author", async () => {
  for (const [claimer, id] of [
    [{ deactivatedAt: new Date() }, "issue-cl-off"],
    [{ role: "USER", permissions: 0n }, "issue-cl-demoted"],
    [null, "issue-cl-gone"],
  ] as const) {
    const { status, reporterId } = await replyOnClaimedIssue(claimer, id);
    assert.equal(status, 201);
    const filters = adminSideIdFilters();
    assert.ok(filters.length > 0, `${id}: an admin-side channel reads its recipients`);
    assert.ok(filters.every((f) => JSON.stringify(f) === JSON.stringify({ not: reporterId })), `${id}: ${JSON.stringify(filters)}`);
    assert.equal(opsOf("outbox.deleteMany").length, 1, `${id}: settled`);
  }
});

test("a raw MANAGE_ISSUES grant keeps the claimer's restriction, and a failed claimer read sends nothing and stays owed", async () => {
  const { status } = await replyOnClaimedIssue({ role: "USER", permissions: 1n << 3n }, "issue-cl-grant");
  assert.equal(status, 201);
  assert.ok(adminSideIdFilters().every((f) => f === "claimer-issue-cl-grant"));

  userReadThrows.add("claimer-issue-cl-fail");
  try {
    const failed = await replyOnClaimedIssue({}, "issue-cl-fail");
    assert.equal(failed.status, 201);
    assert.equal(opsOf("user.findMany").length, 0, "no admin-side channel started");
    assert.equal(opsOf("outbox.deleteMany").length, 0, "owed: the drain announces it again");
  } finally {
    userReadThrows.delete("claimer-issue-cl-fail");
  }
});
