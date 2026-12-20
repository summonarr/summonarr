// Route-level unit tests for the three /api/requests/* routes that change an
// existing request:
//   PATCH        /api/requests/batch             bulk approve / decline
//   PATCH/DELETE /api/requests/[id]              single-request transitions + cancel
//   GET          /api/requests/quality-profiles  the approve/request profile picker
//
// tests/requests-route.test.mts covers request CREATION; these are the routes
// that MUTATE an existing request, and every one of their sharp edges is a race
// or a data-loss bug the code comments already name:
//
//   1. EVERY TRANSITION IS A COMPARE-AND-SWAP ON THE CURRENT STATUS. (A
//      compare-and-swap, or CAS, only writes a row if it still has the status we
//      expect, so two racing callers can't both win.) batch claims its rows with
//      ONE `updateManyAndReturn({ where: { id: { in }, status: "PENDING" }})` —
//      a single UPDATE … RETURNING that re-checks each row's status at write
//      time — and drives every side effect off the rows it returned. (It used to
//      be one updateMany per id: up to 100 sequential round-trips per click.)
//      An even older read-then-update snapshot let two concurrent calls both act
//      on the same request and double-push it to ARR. requests/[id] does the
//      same against `existing.status` and answers 409 when the row changed
//      underneath it, because its transition-table check ran on a stale read.
//   2. THE adminNote GUARD IS ON THE **RAW** BODY FIELD. sanitizeOptional maps
//      undefined → null, so guarding on the sanitized value is always truthy and
//      wipes the stored note on EVERY status transition. Both routes guard on
//      `adminNote !== undefined` instead, and both are pinned here.
//   3. APPROVING CLEARS permanentlyDeclined. Otherwise an APPROVED row keeps the
//      sticky flag and the owner's future re-requests stay blocked by the gate in
//      requests/route.ts. Reopening a DECLINED row to PENDING must clear it too,
//      or the row reads PENDING while the user is still blocked.
//   4. A FAILED ARR PUSH ROLLS BACK TO PENDING AND IS NOT NOTIFIED. Otherwise the
//      user gets an "Approved!" ping for a request that is really back in the
//      queue with no ARR backing.
//   5. DELETE IS OWNERSHIP-GATED AND RACE-SAFE: an owner may cancel only their own
//      PENDING request, and both branches use a guarded deleteMany rather than
//      delete so a concurrent removal is a 404 instead of a P2025 500.
//   6. Permanent declines are capped at 25, below the general 100, so one click
//      can't blast a hundred users into the terminal state.
//
// Harness: real wrapped handlers, genuine signed session JWTs, a synthetic Next
// request scope, in-memory prisma stubs whose mediaRequest delegate MODELS the
// status state machine (updateMany / updateManyAndReturn honour the status
// predicate, so the CAS is actually exercised rather than assumed). No DB, no
// network.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { AsyncLocalStorage } from "node:async_hooks";
import dns from "node:dns/promises";
import { ADMIN_NOTE_MAX } from "../src/lib/request-limits.ts";

(globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage = AsyncLocalStorage;

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
process.env.NEXTAUTH_SECRET = "requests-mutation-secret-0123456789abc";
process.env.AUTH_URL = "http://localhost:3000";
process.env.TRUST_PROXY = "true";
process.env.TMDB_READ_TOKEN = "test-tmdb-read-token";
(process.env as Record<string, string | undefined>).NODE_ENV = "test";

const fakeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;
if ((dns as { lookup: unknown }).lookup !== fakeLookup) throw new Error("could not stub dns.lookup");

const warns: string[] = [];
const errors: string[] = [];
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

// ── scripted upstreams ───────────────────────────────────────────────────────
const fetchCalls: Array<{ url: URL; method: string; body?: string }> = [];
let arrOk = true;
let arrFailTmdbIds = new Set<number>();
// Adds for these tmdbIds get a gateway 504: no definite answer from the arr.
let arrGatewayTmdbIds = new Set<number>();
let profilesOk = true;
// A Sonarr library for PATCH { search: true } on a TV request: the series row
// the tvdbId resolves to (id 77) and its episode list. null ⇒ the branches
// below stay out of the way and every other test sees the old stub.
// `seriesRows` overrides what the tvdbId lookup answers; `acceptCommands`
// accepts that many commands and answers 500 to every later one.
let sonarrSearch: { episodes: unknown[]; seriesRows?: unknown[]; acceptCommands?: number } | null = null;
let commandSeq = 500;
// What Radarr's library answers for GET /api/v3/movie?tmdbId= (a movie Search).
// null ⇒ the generic stub below.
let radarrMovies: unknown[] | null = null;

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  fetchCalls.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined });
  const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "content-type": "application/json" } });

  if (sonarrSearch) {
    const method = init?.method ?? "GET";
    if (method === "GET" && url.pathname.endsWith("/api/v3/series") && url.searchParams.has("tvdbId")) {
      return json(sonarrSearch.seriesRows ?? [{ id: 77, tvdbId: Number(url.searchParams.get("tvdbId")) }]);
    }
    if (method === "GET" && url.pathname.endsWith("/api/v3/series/77")) return json({ id: 77 });
    if (method === "GET" && url.pathname.endsWith("/api/v3/episode") && url.searchParams.get("seriesId") === "77") {
      return json(sonarrSearch.episodes);
    }
    if (method === "POST" && url.pathname.endsWith("/api/v3/command")) {
      if (sonarrSearch.acceptCommands !== undefined && sonarrSearch.acceptCommands-- <= 0) return json({ message: "COMMAND REFUSED" }, 500);
      return json({ id: ++commandSeq });
    }
  }

  if (radarrMovies && (init?.method ?? "GET") === "GET" && url.pathname.endsWith("/api/v3/movie") && url.searchParams.has("tmdbId")) {
    return json(radarrMovies);
  }
  if (url.pathname.includes("/api/v3/qualityprofile")) {
    // The whole QualityProfileResource, as Radarr sends it: the quality-profiles
    // route must forward only `{ id, name }` (its deepEqual below pins that).
    return profilesOk
      ? json([
          { id: 1, name: "HD-1080p", upgradeAllowed: true, cutoff: 7, items: [{ quality: { id: 7, name: "Bluray-1080p" }, allowed: true }], minFormatScore: 0, formatItems: [] },
          { id: 2, name: "Ultra-HD", upgradeAllowed: false, cutoff: 19, items: [], language: { id: 1, name: "English" } },
        ])
      : json({ error: "ARR PROFILES DOWN" }, 500);
  }
  if (url.pathname.includes("/api/v3/rootfolder")) return json([{ path: "/media" }]);
  // LOOKUP comes before the add and must return an ARRAY containing the tmdbId
  // being requested — otherwise addMovieToRadarr / addSeriesToSonarr throw
  // "no movie found", every approve rolls back, and the whole file silently
  // tests the failure path instead of the success one.
  if (url.pathname.includes("/lookup")) {
    const term = url.searchParams.get("term") ?? "";
    const tmdbId = Number(term.replace(/^tmdb:/, "")) || 0;
    if (!arrOk) return json({ message: "ARR LOOKUP FAILED" }, 500);
    return json([{ tmdbId, tvdbId: 4242, title: "The Matrix", year: 1999, titleSlug: "the-matrix", images: [], seasons: [] }]);
  }
  // The actual add. Failure is keyed on the tmdbId in the POST body.
  if (url.pathname.includes("/api/v3/movie") || url.pathname.includes("/api/v3/series")) {
    const body = typeof init?.body === "string" ? init.body : "";
    // Match the tmdbId FIELD, not a bare substring: the lookup fixture carries
    // year 1999, so a substring test made a sentinel like 999 fail every add.
    const failing = [...arrFailTmdbIds].some((id) =>
      new RegExp(`"tmdbId"\\s*:\\s*${id}\\b`).test(body) || new RegExp(`"tvdbId"\\s*:\\s*${id}\\b`).test(body),
    );
    if (!arrOk || failing) return json({ message: "ARR ADD FAILED" }, 500);
    if ([...arrGatewayTmdbIds].some((id) => new RegExp(`"tmdbId"\\s*:\\s*${id}\\b`).test(body))) {
      return new Response("upstream timed out", { status: 504 });
    }
    return json({ id: 1, tvdbId: 4242 });
  }
  if ((url.hostname === "themoviedb.org" || url.hostname.endsWith(".themoviedb.org"))) return json({ id: 603, title: "The Matrix", results: [] });
  // Discord's DM-channel open (only a test that configures the bot gets here).
  if (url.hostname === "discord.com" && url.pathname.endsWith("/users/@me/channels")) return json({ id: "333333333333333333" });
  return json({});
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
const { getSessionCookieName } = await import("../src/lib/session-cookie.ts");
const { Permission } = await import("../src/lib/permissions.ts");
const { invalidateAgentCache } = await import("../src/lib/notify-agents.ts");

// ── op log ───────────────────────────────────────────────────────────────────
type Op = { op: string; args?: unknown };
let ops: Op[] = [];
const rec = (op: string, args?: unknown) => { ops.push({ op, args }); };
const opsOf = (name: string) => ops.filter((o) => o.op === name);

// ── auth fixture ─────────────────────────────────────────────────────────────
type AppUser = Record<string, unknown> & { id: string; email: string };
let appUsers: AppUser[] = [];
const sessionRows = new Set<string>();

// Outbound notification channels (notify-agents.ts): none unless a test seeds one
// with agentRow(). A generic webhook on an RFC1918 literal (admin-mode SSRF, no
// DNS); the scripted fetch above answers it 200 {} and records the body, which is
// the only place the emitted event's `request` block can be read back. The
// feature flag defaults ON and notify-agents caches the agent list for 30s —
// hence the invalidate in beforeEach.
const AGENT_URL = "http://10.77.0.9:9/hook";
type AgentRow = { id: string; kind: string; name: string; events: string[]; config: unknown; secret: string | null };
const agentRows: AgentRow[] = [];
function agentRow(...events: string[]): AgentRow {
  return { id: "agent-1", kind: "webhook", name: "Hook", events, config: { url: AGENT_URL, template: null, headerName: "Authorization" }, secret: null };
}
shadowPrismaModel(prisma, "notificationAgent", {
  findMany: async () => agentRows.map((a) => ({ ...a })),
  update: async () => ({ id: "agent-1" }), // recordOutcome bookkeeping
});
type AgentPost = { event: string; request: { id: string | null; instance: string } | null; text: string | null };
function agentPosts(): AgentPost[] {
  return fetchCalls.filter((c) => c.url.href === AGENT_URL && c.body).map((c) => JSON.parse(c.body!) as AgentPost);
}
// The emit is fire-and-forget behind the response; settle until the expected
// post has landed, then keep draining so a SECOND post (the bug) has every
// chance to show up before "exactly one" is asserted.
async function settleAgentPosts(expected: number): Promise<void> {
  for (let i = 0; i < 400 && agentPosts().length < expected; i++) await new Promise<void>((r) => setImmediate(r));
  for (let i = 0; i < 40; i++) await new Promise<void>((r) => setImmediate(r));
}
shadowPrismaModel(prisma, "authSession", {
  findUnique: async (args: { where: { sessionId: string } }) =>
    sessionRows.has(args.where.sessionId) ? { id: `row-${args.where.sessionId}`, sessionId: args.where.sessionId } : null,
  update: async () => ({}),
});
shadowPrismaModel(prisma, "user", {
  findUnique: async (args: { where: { id: string } }) => {
    const u = appUsers.find((x) => x.id === args.where.id);
    return u ? { ...u } : null;
  },
  findMany: async (args: { where?: { id?: { in?: string[] }; deactivatedAt?: unknown } } = {}) => {
    rec("user.findMany", args.where);
    let rows = appUsers;
    const ids = args.where?.id?.in;
    if (ids) rows = rows.filter((u) => ids.includes(u.id));
    if (args.where && "deactivatedAt" in args.where) rows = rows.filter((u) => u.deactivatedAt === args.where!.deactivatedAt);
    return rows.map((u) => ({ ...u }));
  },
  update: async () => ({}),
  count: async () => appUsers.length,
});

// ── MediaRequest store: MODELS the status state machine ──────────────────────
// updateMany / updateManyAndReturn honour a `status` predicate, so the
// compare-and-swap the routes rely on is genuinely exercised — a mutation that
// drops the predicate produces a different count / row set here and the
// assertions move.
type ReqStatus = "PENDING" | "APPROVED" | "DECLINED" | "AVAILABLE";
type ReqRow = {
  id: string; tmdbId: number; mediaType: "MOVIE" | "TV"; arrInstance: string;
  requestedBy: string; title: string; posterPath: string | null; releaseYear: string | null;
  status: ReqStatus; permanentlyDeclined: boolean; adminNote: string | null;
  pendingNotifyAt: Date | null; availableAt: Date | null; qualityProfileId: number | null;
  tvdbId: number | null; createdAt: Date; approvedAt: Date | null;
};
let reqRows: ReqRow[] = [];
// Makes ONLY the post-Sonarr tvdbId bookkeeping write fail (the CAS transitions
// never carry tvdbId), so a test can prove that write is outside the rollback try.
let failTvdbBookkeeping = false;
let failDeclineNoticeRead = false;
let failApprovalRead = false;

function matchReq(r: ReqRow, where: Record<string, unknown> | undefined): boolean {
  if (!where) return true;
  for (const [k, v] of Object.entries(where)) {
    if (k === "id") {
      const idf = v as string | { in?: string[] };
      if (typeof idf === "string") { if (r.id !== idf) return false; continue; }
      if (idf.in && !idf.in.includes(r.id)) return false;
      continue;
    }
    if (k === "status") {
      const sf = v as string | { not?: string; in?: string[] };
      if (typeof sf === "string") { if (r.status !== sf) return false; continue; }
      if (sf.not !== undefined && r.status === sf.not) return false;
      if (sf.in && !sf.in.includes(r.status)) return false;
      continue;
    }
    if ((r as unknown as Record<string, unknown>)[k] !== v) return false;
  }
  return true;
}

shadowPrismaModel(prisma, "mediaRequest", {
  findUnique: async (args: { where: { id: string } }) => {
    rec("mediaRequest.findUnique", args.where);
    const r = reqRows.find((x) => x.id === args.where.id);
    return r ? { ...r } : null;
  },
  findFirst: async (args: { where?: Record<string, unknown> } = {}) => {
    rec("mediaRequest.findFirst", args.where);
    const r = reqRows.find((x) => matchReq(x, args.where));
    return r ? { ...r } : null;
  },
  // Projects through `select` like Prisma does, so a column a route forgets to
  // select is missing here too.
  findMany: async (args: { where?: Record<string, unknown>; select?: Record<string, boolean> } = {}) => {
    rec("mediaRequest.findMany", args.where);
    if (failDeclineNoticeRead && args.where?.status === "DECLINED") throw new Error("P2024 pool timeout");
    if (failApprovalRead && args.where?.status === "APPROVED") throw new Error("P2024 pool timeout");
    return reqRows
      .filter((r) => matchReq(r, args.where))
      .map((r) => (args.select ? Object.fromEntries(Object.entries(r).filter(([k]) => args.select![k] === true)) : { ...r }));
  },
  updateMany: async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
    rec("mediaRequest.updateMany", args);
    if (failTvdbBookkeeping && "tvdbId" in args.data) throw new Error("P2024 pool timeout");
    let n = 0;
    for (const r of reqRows) {
      if (!matchReq(r, args.where)) continue;
      Object.assign(r, args.data);
      n++;
    }
    return { count: n };
  },
  // Same matchReq + Object.assign semantics as updateMany, but returns the rows
  // it transitioned projected through `select` — models `UPDATE … RETURNING`,
  // which is how the batch route learns WHICH rows this call claimed.
  updateManyAndReturn: async (args: { where: Record<string, unknown>; data: Record<string, unknown>; select?: Record<string, boolean> }) => {
    rec("mediaRequest.updateManyAndReturn", args);
    const out: Array<Record<string, unknown>> = [];
    for (const r of reqRows) {
      if (!matchReq(r, args.where)) continue;
      Object.assign(r, args.data);
      const full = { ...r } as Record<string, unknown>;
      out.push(
        args.select
          ? Object.fromEntries(Object.entries(full).filter(([k]) => args.select![k] === true))
          : full,
      );
    }
    return out;
  },
  update: async (args: { where: { id: string }; data: Record<string, unknown> }) => {
    rec("mediaRequest.update", args);
    const r = reqRows.find((x) => x.id === args.where.id);
    if (r) Object.assign(r, args.data);
    return r ? { ...r } : {};
  },
  deleteMany: async (args: { where: Record<string, unknown> }) => {
    rec("mediaRequest.deleteMany", args.where);
    const keep = reqRows.filter((r) => !matchReq(r, args.where));
    const removed = reqRows.length - keep.length;
    reqRows = keep;
    return { count: removed };
  },
  delete: async (args: unknown) => { rec("mediaRequest.delete", args); return {}; },
  count: async (args: { where?: Record<string, unknown> } = {}) => reqRows.filter((r) => matchReq(r, args.where)).length,
});

const settings = new Map<string, string>();
shadowPrismaModel(prisma, "setting", {
  findUnique: async (args: { where: { key: string } }) => {
    const v = settings.get(args.where.key);
    return v === undefined ? null : { key: args.where.key, value: v };
  },
  findMany: async (args: { where?: { key?: { in?: string[] } } } = {}) => {
    const keys = args.where?.key?.in;
    const all = [...settings.entries()].map(([key, value]) => ({ key, value }));
    return keys ? all.filter((r) => keys.includes(r.key)) : all;
  },
  upsert: async () => ({}), create: async () => ({}), update: async () => ({}), deleteMany: async () => ({ count: 0 }),
});

shadowPrismaModel(prisma, "auditLog", { create: async (args: unknown) => { rec("auditLog.create", args); return { id: "a1" }; } });
shadowPrismaModel(prisma, "notification", {
  createMany: async (args: { data: unknown[] }) => { rec("notification.createMany", args); return { count: args.data.length }; },
  create: async (args: unknown) => { rec("notification.create", args); return {}; },
  findMany: async () => [], count: async () => 0, deleteMany: async () => ({ count: 0 }), updateMany: async () => ({ count: 0 }),
});
for (const m of ["pushSubscription", "issue", "deletionVote", "plexLibraryItem", "jellyfinLibraryItem", "tmdbCache", "tmdbMediaCore", "radarrWantedItem", "sonarrWantedItem"]) {
  shadowPrismaModel(prisma, m, {
    findMany: async () => [], findUnique: async () => null, findFirst: async () => null, count: async () => 0,
    create: async () => ({}), createMany: async () => ({ count: 0 }), update: async () => ({}),
    updateMany: async () => ({ count: 0 }), deleteMany: async () => ({ count: 0 }), upsert: async () => ({}),
  });
}
shadowPrismaClientMethod(prisma, "$transaction", async (arg: unknown) =>
  Array.isArray(arg) ? Promise.all(arg) : (arg as (tx: unknown) => Promise<unknown>)(prisma));
// Raw reads answer nothing unless a test scripts them. The manual "mark
// available" claims its notice through $queryRaw (notify-available.ts).
type RawQuery = { sql: string; values: unknown[] };
const rawQueries: RawQuery[] = [];
let rawQueryImpl: (q: RawQuery) => Promise<unknown[]> = async () => [];
shadowPrismaClientMethod(prisma, "$queryRaw", async (q: RawQuery) => {
  if (q && typeof q.sql === "string") rawQueries.push(q);
  return rawQueryImpl(q);
});
shadowPrismaClientMethod(prisma, "$queryRawUnsafe", async () => []);
shadowPrismaClientMethod(prisma, "$executeRaw", async () => 1);
shadowPrismaClientMethod(prisma, "$executeRawUnsafe", async () => 1);

const batchRoute = await import("../src/app/api/requests/batch/route.ts");
const idRoute = await import("../src/app/api/requests/[id]/route.ts");
const { DOWNLOAD_CHECK_DELAY_MS } = await import("../src/lib/download-check.ts");
const profilesRoute = await import("../src/app/api/requests/quality-profiles/route.ts");

// ── scope ────────────────────────────────────────────────────────────────────
const afterTasks: Array<() => Promise<unknown>> = [];
function inScope<T>(fn: () => Promise<T>): Promise<T> {
  const workStore = {
    route: "/requests-mutation.test", forceStatic: false, dynamicShouldError: false,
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
async function mintSession(opts: { permissions?: bigint; role?: string } = {}): Promise<{ userId: string; token: string }> {
  seq++;
  const userId = `actor-${seq}`;
  const sessionId = `sess-${seq}`;
  const role = opts.role ?? "USER";
  const permissions = (opts.permissions ?? 0n).toString();
  appUsers.push({
    id: userId, name: `Actor ${seq}`, email: `actor-${seq}@example.com`, role,
    permissions: BigInt(permissions), mediaServer: null, sessionsRevokedAt: null,
    passwordChangedAt: null, deactivatedAt: null, notificationEmail: null,
    emailOnApproved: true, emailOnDeclined: true,
  });
  sessionRows.add(sessionId);
  const iat = Math.floor(Date.now() / 1000);
  const token = await signSessionJwt(
    { id: userId, role, permissions, provider: "credentials", sessionId, expiresAt: iat + 86_400 },
    { expiresInSeconds: 7_200, iat },
  );
  return { userId, token };
}
const COOKIE = getSessionCookieName();
const manager = () => mintSession({ permissions: Permission.MANAGE_REQUESTS });

function mk(path: string, token: string | null, init: { method: string; body?: string; query?: string }) {
  return new NextRequest(`http://localhost:3000${path}${init.query ?? ""}`, {
    method: init.method,
    headers: { ...(token ? { cookie: `${COOKIE}=${token}` } : {}), "content-type": "application/json" },
    ...(init.body !== undefined ? { body: init.body } : {}),
  });
}
const doBatch = (t: string | null, body: unknown, raw?: string) =>
  inScope(() => batchRoute.PATCH(mk("/api/requests/batch", t, { method: "PATCH", body: raw ?? JSON.stringify(body) }), undefined));
const doPatch = (t: string | null, id: string, body: unknown, raw?: string) =>
  inScope(() => idRoute.PATCH(mk(`/api/requests/${id}`, t, { method: "PATCH", body: raw ?? JSON.stringify(body) }), { params: Promise.resolve({ id }) }));
const doDelete = (t: string | null, id: string) =>
  inScope(() => idRoute.DELETE(mk(`/api/requests/${id}`, t, { method: "DELETE" }), { params: Promise.resolve({ id }) }));
const doProfiles = (t: string | null, q: string) =>
  inScope(() => profilesRoute.GET(mk("/api/requests/quality-profiles", t, { method: "GET", query: q }), undefined));

function reqRow(over: Partial<ReqRow> & { id: string; requestedBy: string }): ReqRow {
  return {
    tmdbId: 603, mediaType: "MOVIE", arrInstance: "", title: "The Matrix",
    posterPath: null, releaseYear: "1999", status: "PENDING", permanentlyDeclined: false,
    adminNote: null, pendingNotifyAt: null, availableAt: null, qualityProfileId: null,
    tvdbId: null, createdAt: new Date(), approvedAt: null, ...over,
  };
}
async function drainAfter(): Promise<void> {
  const tasks = [...afterTasks];
  afterTasks.length = 0;
  for (const t of tasks) await t();
}

beforeEach(() => {
  ops = [];
  appUsers = [];
  reqRows = [];
  afterTasks.length = 0;
  fetchCalls.length = 0;
  warns.length = 0;
  errors.length = 0;
  settings.clear();
  settings.set("radarrUrl", "http://10.0.0.2:7878");
  settings.set("radarrApiKey", "radarr-key");
  settings.set("sonarrUrl", "http://10.0.0.3:8989");
  settings.set("sonarrApiKey", "sonarr-key");
  arrOk = true;
  arrFailTmdbIds = new Set();
  arrGatewayTmdbIds = new Set();
  profilesOk = true;
  sonarrSearch = null;
  radarrMovies = null;
  failTvdbBookkeeping = false;
  failDeclineNoticeRead = false;
  failApprovalRead = false;
  agentRows.length = 0;
  invalidateAgentCache();
});

// ── gating ───────────────────────────────────────────────────────────────────

test("all three routes refuse an anonymous caller with 401", async () => {
  assert.equal((await doBatch(null, { ids: ["r1"], status: "APPROVED" })).status, 401);
  assert.equal((await doPatch(null, "r1", { status: "APPROVED" })).status, 401);
  assert.equal((await doDelete(null, "r1")).status, 401);
  assert.equal((await doProfiles(null, "?mediaType=MOVIE")).status, 401);
});

test("batch and the single PATCH require MANAGE_REQUESTS", async () => {
  const { token } = await mintSession();
  assert.equal((await doBatch(token, { ids: ["r1"], status: "APPROVED" })).status, 403);
  assert.equal((await doPatch(token, "r1", { status: "APPROVED" })).status, 403);
  assert.equal(opsOf("mediaRequest.updateMany").length, 0);
});

test("quality-profiles admits MANAGE_REQUESTS or REQUEST_ADVANCED, not just admins", async () => {
  // It is deliberately NOT withAdmin: settings/arr-options is ADMIN-only and
  // would 403 a non-admin approver or an advanced requester.
  for (const perm of [Permission.MANAGE_REQUESTS, Permission.REQUEST_ADVANCED]) {
    const { token } = await mintSession({ permissions: perm });
    assert.equal((await doProfiles(token, "?mediaType=MOVIE")).status, 200, `perm ${perm} should be admitted`);
  }
  const plain = await mintSession();
  assert.equal((await doProfiles(plain.token, "?mediaType=MOVIE")).status, 403);
});

// ── 1: the batch compare-and-swap ────────────────────────────────────────────

test("batch claims its rows in ONE updateManyAndReturn and drives side effects off the RETURNED set", async () => {
  const { token, userId } = await manager();
  const owner = await mintSession();
  reqRows = [
    reqRow({ id: "r1", requestedBy: owner.userId, tmdbId: 1 }),
    reqRow({ id: "r2", requestedBy: owner.userId, tmdbId: 2, status: "APPROVED" }), // already moved
    reqRow({ id: "r3", requestedBy: owner.userId, tmdbId: 3 }),
  ];
  void userId;
  const res = await doBatch(token, { ids: ["r1", "r2", "r3"], status: "APPROVED" });
  assert.equal(res.status, 200);
  // ONE claim statement for the whole batch — `UPDATE … WHERE id IN (…) AND
  // status = 'PENDING' RETURNING` — not one round-trip per id (the old shape was
  // up to 100 sequential updateMany calls per click).
  const claims = opsOf("mediaRequest.updateManyAndReturn");
  assert.equal(claims.length, 1, "one bulk claim, not one update per id");
  const claim = claims[0].args as { where: Record<string, unknown>; select: Record<string, boolean> };
  assert.deepEqual(claim.where, { id: { in: ["r1", "r2", "r3"] }, status: "PENDING" }, "the CAS predicate must ride the single UPDATE");
  // The RETURNING projection carries the owner, so the SSE emit needs no re-read.
  assert.equal(claim.select.id, true);
  assert.equal(claim.select.requestedBy, true);
  // No per-id claim loop survives: the only updateMany calls left in an approve
  // are the post-Sonarr tvdbId bookkeeping and the failed-push rollback.
  assert.equal(
    opsOf("mediaRequest.updateMany").filter((o) => (o.args as { where: { status?: string } }).where.status === "PENDING").length,
    0,
    "no per-id updateMany claim",
  );
  // Only the PENDING rows transitioned; r2 was already APPROVED and is skipped.
  assert.equal(reqRows.find((r) => r.id === "r1")!.status, "APPROVED");
  assert.equal(reqRows.find((r) => r.id === "r3")!.status, "APPROVED");
  const adds = fetchCalls.filter((c) => c.method === "POST" && c.url.pathname.includes("/api/v3/movie"));
  assert.deepEqual(
    adds.map((c) => JSON.parse(String(c.body)).tmdbId).sort(),
    [1, 3],
    "ARR push only for the rows THIS call claimed — r2 must not be re-pushed",
  );
  // The third findMany (id IN claimedIds, select id+requestedBy) is gone — the
  // owners came back with the claim.
  const ownerReads = opsOf("mediaRequest.findMany").filter((o) => {
    const w = o.args as { id?: { in?: string[] }; status?: unknown } | undefined;
    return w?.id?.in !== undefined && w.status === undefined;
  });
  assert.equal(ownerReads.length, 0, "no status-less owner re-read after the claim");
});

test("a row that is ALREADY non-PENDING is skipped, not re-approved", async () => {
  // A concurrent batch on the same ids finds them non-PENDING (count 0), so the
  // ARR push and notifications can't double-fire.
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId, status: "DECLINED" })];
  await doBatch(token, { ids: ["r1"], status: "APPROVED" });
  assert.equal(reqRows[0].status, "DECLINED", "a non-PENDING row must not transition");
  assert.deepEqual(fetchCalls.filter((c) => c.method === "POST"), [], "no ARR push for an unclaimed row");
});

test("batch approve pushes to ARR once per claimed row", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [
    reqRow({ id: "r1", requestedBy: owner.userId, tmdbId: 11 }),
    reqRow({ id: "r2", requestedBy: owner.userId, tmdbId: 22 }),
  ];
  await doBatch(token, { ids: ["r1", "r2"], status: "APPROVED" });
  const adds = fetchCalls.filter((c) => c.method === "POST" && c.url.pathname.includes("/api/v3/movie"));
  assert.equal(adds.length, 2);
});

// ── 4: failed ARR push rolls back and is not notified ────────────────────────

test("a FAILED ARR push rolls the row back to PENDING", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [
    reqRow({ id: "ok", requestedBy: owner.userId, tmdbId: 100 }),
    reqRow({ id: "bad", requestedBy: owner.userId, tmdbId: 999 }),
  ];
  arrFailTmdbIds = new Set([999]);
  const res = await doBatch(token, { ids: ["ok", "bad"], status: "APPROVED" });
  assert.equal(res.status, 200);
  assert.equal(reqRows.find((r) => r.id === "ok")!.status, "APPROVED");
  assert.equal(reqRows.find((r) => r.id === "bad")!.status, "PENDING", "a failed push must not leave the row APPROVED");
  assert.equal(reqRows.find((r) => r.id === "bad")!.pendingNotifyAt, null);
});

// The batch used to answer a bare { ok: true } even when rows bounced, so the admin
// saw a clean approve while those requests quietly went back to PENDING — the
// reason ("Sonarr: no series found for tmdbId 304842") existed only in the log.
test("a FAILED push is REPORTED: `failed` names each rolled-back row, `arrError` summarizes; a clean batch is unchanged", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  const reason = "Arr server error (500) — check the arr service logs";
  reqRows = [
    reqRow({ id: "ok", requestedBy: owner.userId, tmdbId: 100 }),
    reqRow({ id: "bad", requestedBy: owner.userId, tmdbId: 999, title: "Bad Movie" }),
  ];
  arrFailTmdbIds = new Set([999]);
  const body = await (await doBatch(token, { ids: ["ok", "bad"], status: "APPROVED" })).json();
  assert.deepEqual(body.failed, [{ id: "bad", title: "Bad Movie", error: reason }]);
  assert.equal(body.arrError, `1 request couldn't be sent to Radarr/Sonarr and went back to Pending — "Bad Movie": ${reason}`);

  // Five failures: three named, the rest counted, all five listed in `failed`.
  reqRows = [1, 2, 3, 4, 5].map((n) => reqRow({ id: `f${n}`, requestedBy: owner.userId, tmdbId: 990 + n, title: `Movie ${n}` }));
  arrFailTmdbIds = new Set([991, 992, 993, 994, 995]);
  const many = await (await doBatch(token, { ids: reqRows.map((r) => r.id), status: "APPROVED" })).json();
  assert.equal(many.failed.length, 5);
  assert.match(many.arrError, /^5 requests couldn't be sent .* "Movie 1": .*"Movie 2": .*"Movie 3": .*; and 2 more$/);

  arrFailTmdbIds = new Set();
  reqRows = [reqRow({ id: "clean", requestedBy: owner.userId, tmdbId: 101 })];
  assert.deepEqual(await (await doBatch(token, { ids: ["clean"], status: "APPROVED" })).json(), { ok: true });
});

// A gateway 504 after the add was sent is no answer: Radarr may already hold the
// title. Like the single PATCH, the batch leaves that row APPROVED (the sync
// re-pushes one the arr doesn't hold); only a definite failure rolls back.
test("a batch push with no definite answer (gateway 504) stays APPROVED: reported apart from `failed`, notified, audited", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [
    reqRow({ id: "ok", requestedBy: owner.userId, tmdbId: 100 }),
    reqRow({ id: "slow", requestedBy: owner.userId, tmdbId: 777, title: "Slow Movie" }),
    reqRow({ id: "bad", requestedBy: owner.userId, tmdbId: 999, title: "Bad Movie" }),
  ];
  arrGatewayTmdbIds = new Set([777]);
  arrFailTmdbIds = new Set([999]);
  const res = await doBatch(token, { ids: ["ok", "slow", "bad"], status: "APPROVED" });
  assert.equal(res.status, 200);
  const body = await res.json();

  const slow = reqRows.find((r) => r.id === "slow")!;
  assert.equal(slow.status, "APPROVED", "no rollback on an unknown outcome");
  assert.ok(slow.pendingNotifyAt instanceof Date, "the backstop stays armed");
  assert.equal(reqRows.find((r) => r.id === "bad")!.status, "PENDING", "a definite failure still rolls back");

  assert.deepEqual(body.failed.map((f: { id: string }) => f.id), ["bad"], "the queue keeps only rolled-back rows selected");
  assert.deepEqual(body.outcomeUnknown, ["slow"]);

  await drainAfter();
  const inbox = opsOf("notification.createMany").flatMap((o) => (o.args as { data: Array<{ requestId?: string }> }).data);
  assert.equal(inbox.length, 2, "the approval stands for ok and slow, so both are told; bad is not");

  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  const details = JSON.parse((opsOf("auditLog.create")[0].args as { data: { details: string } }).data.details);
  // Positions in `ids` (["ok", "slow", "bad"]).
  assert.deepEqual(details.rolledBackAt, [2]);
  assert.deepEqual(details.outcomeUnknownAt, [1]);
  assert.deepEqual(details.unclaimedAt, []);
  assert.equal(details.transitioned, 2);
});

// Sonarr has ALREADY accepted the series when the tvdbId write runs, so that write
// must sit outside the try whose catch rolls APPROVED → PENDING — otherwise a
// P2025 (row deleted mid-push) or a transient pool error reverts a request Sonarr
// is actively grabbing. Mirrors the documented hoist in requests/route.ts.
test("the post-Sonarr tvdbId write is an updateMany OUTSIDE the rollback try", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "tv1", requestedBy: owner.userId, mediaType: "TV", tmdbId: 1399 })];
  const res = await doPatch(token, "tv1", { status: "APPROVED" });
  assert.equal(res.status, 200);
  assert.equal(reqRows[0].tvdbId, 4242);
  const write = opsOf("mediaRequest.updateMany").find((o) => "tvdbId" in (o.args as { data: Record<string, unknown> }).data);
  assert.ok(write, "the tvdbId write must go through updateMany — it no-ops on a concurrently deleted row");
  assert.deepEqual((write.args as { where: Record<string, unknown> }).where, { id: "tv1" });
  assert.ok(
    !opsOf("mediaRequest.update").some((o) => "tvdbId" in ((o.args as { data?: Record<string, unknown> }).data ?? {})),
    "a bare update would throw P2025 on a deleted row and trip the rollback",
  );
});

test("a FAILED tvdbId bookkeeping write must NOT roll a grabbed request back to PENDING", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "tv1", requestedBy: owner.userId, mediaType: "TV", tmdbId: 1399 })];
  failTvdbBookkeeping = true;
  const res = await doBatch(token, { ids: ["tv1"], status: "APPROVED" });
  assert.equal(res.status, 200);
  assert.equal(reqRows[0].status, "APPROVED", "a bookkeeping failure is not an ARR push failure");
  assert.ok(reqRows[0].pendingNotifyAt instanceof Date, "the 90s backstop must stay armed");
});

test("a rolled-back row is NOT notified — no misleading Approved ping", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "bad", requestedBy: owner.userId, tmdbId: 999 })];
  arrFailTmdbIds = new Set([999]);
  await doBatch(token, { ids: ["bad"], status: "APPROVED" });
  await drainAfter();
  const inbox = opsOf("notification.createMany");
  const rows = inbox.flatMap((o) => (o.args as { data: Array<{ userId: string }> }).data);
  assert.equal(rows.length, 0, "a request that rolled back must not produce an approval notification");
});

test("a successful batch approve DOES write an inbox row for the owner", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId })];
  await doBatch(token, { ids: ["r1"], status: "APPROVED" });
  await drainAfter();
  const rows = opsOf("notification.createMany").flatMap((o) => (o.args as { data: Array<{ userId: string; type: string }> }).data);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].userId, owner.userId);
  assert.equal(rows[0].type, "REQUEST_APPROVED");
});

test("the acting admin gets no self-notification for their OWN request", async () => {
  const { token, userId } = await manager();
  reqRows = [reqRow({ id: "mine", requestedBy: userId })];
  await doBatch(token, { ids: ["mine"], status: "APPROVED" });
  await drainAfter();
  const rows = opsOf("notification.createMany").flatMap((o) => (o.args as { data: Array<{ userId: string }> }).data);
  assert.ok(!rows.some((r) => r.userId === userId), "no self-ping");
});

test("a DEACTIVATED owner is excluded from the email fan-out (guardrail 33)", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  appUsers.find((u) => u.id === owner.userId)!.deactivatedAt = new Date();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId })];
  await doBatch(token, { ids: ["r1"], status: "APPROVED" });
  await drainAfter();
  const emailQuery = opsOf("user.findMany").find((o) => {
    const w = o.args as { deactivatedAt?: unknown } | undefined;
    return w && "deactivatedAt" in w;
  });
  assert.ok(emailQuery, "the email fan-out must filter on deactivatedAt");
  assert.equal((emailQuery.args as { deactivatedAt: unknown }).deactivatedAt, null);
});

// The outbound channels (webhook/ntfy/Gotify) have no per-user gate of their
// own, so the batch route must hand them — and every legacy channel — the SAME
// set with disabled owners already dropped (guardrail 14c's "a disabled
// requester sends nothing to them either", guardrail 33). The active owner in
// the same batch is the inline control: their event has to appear in the very
// same post list, so "nothing was sent" cannot pass vacuously.
test("batch approve: a DEACTIVATED owner's request produces NO outbound request.approved — the active owner's in the same batch does (guardrails 14c + 33)", async () => {
  const { token } = await manager();
  const gone = await mintSession();
  const live = await mintSession();
  appUsers.find((u) => u.id === gone.userId)!.deactivatedAt = new Date();
  agentRows.push(agentRow("request.approved", "request.declined"));
  reqRows = [
    reqRow({ id: "r-gone", requestedBy: gone.userId, tmdbId: 603 }),
    reqRow({ id: "r-live", requestedBy: live.userId, tmdbId: 604 }),
  ];

  const res = await doBatch(token, { ids: ["r-gone", "r-live"], status: "APPROVED" });
  assert.equal(res.status, 200);
  await drainAfter();
  await settleAgentPosts(1);

  // Both rows DID transition — the gate is on delivery, never on the transition.
  assert.equal(reqRows[0].status, "APPROVED");
  assert.equal(reqRows[1].status, "APPROVED");
  assert.deepEqual(
    agentPosts().map((p) => [p.event, p.request?.id]),
    [["request.approved", "r-live"]],
    "exactly one outbound event, for the ACTIVE owner's request",
  );
  // The legacy inbox channel agrees — same filtered set.
  const inbox = opsOf("notification.createMany").flatMap((o) => (o.args as { data: Array<{ userId: string }> }).data);
  assert.deepEqual(inbox.map((r) => r.userId), [live.userId]);
});

test("batch decline: a DEACTIVATED owner's request produces NO outbound request.declined — the active owner's does, with the note", async () => {
  const { token } = await manager();
  const gone = await mintSession();
  const live = await mintSession();
  appUsers.find((u) => u.id === gone.userId)!.deactivatedAt = new Date();
  agentRows.push(agentRow("request.approved", "request.declined"));
  reqRows = [
    reqRow({ id: "r-gone", requestedBy: gone.userId }),
    reqRow({ id: "r-live", requestedBy: live.userId, tmdbId: 604 }),
  ];

  const res = await doBatch(token, { ids: ["r-gone", "r-live"], status: "DECLINED", adminNote: "not this year" });
  assert.equal(res.status, 200);
  await drainAfter();
  await settleAgentPosts(1);

  assert.equal(reqRows[0].status, "DECLINED");
  assert.equal(reqRows[1].status, "DECLINED");
  assert.deepEqual(
    agentPosts().map((p) => [p.event, p.request?.id, p.text]),
    [["request.declined", "r-live", "not this year"]],
    "exactly one outbound event, for the ACTIVE owner's request",
  );
});

test("batch decline: a failed read of the decline notices leaves the committed decline a 200", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r-1", requestedBy: owner.userId })];
  failDeclineNoticeRead = true;

  const res = await doBatch(token, { ids: ["r-1"], status: "DECLINED" });
  assert.equal(res.status, 200);
  assert.equal(reqRows[0].status, "DECLINED");
});

test("batch approve: a failed read of the claimed rows leaves the committed approval a 200, unpushed but audited", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r-1", requestedBy: owner.userId })];
  failApprovalRead = true;

  const res = await doBatch(token, { ids: ["r-1"], status: "APPROVED" });
  await drainAfter();
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(reqRows[0].status, "APPROVED", "the approval stands; the sync's re-push sends it");
  assert.deepEqual(fetchCalls.filter((c) => c.method === "POST"), [], "nothing was pushed this time");
  const audits = opsOf("auditLog.create").map((o) => (o.args as { data: { action: string } }).data.action);
  assert.deepEqual(audits, ["REQUEST_APPROVE"]);
});

// The batch decline is the single decline's fan-out for many rows: the same
// inbox row and the same admin note on every channel — each row's note as the
// decline left it, so a batch that sends no note still carries a note already
// stored on the row, exactly as the single decline does.
test("single and batch declines of equivalent rows tell the requester the same thing — inbox type and body, and the row's stored note by email, Discord and the outbound channels", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  // A linked Discord account (a DM carries the note; the shared channel doesn't)
  // and the Resend backend, so both channels reach the scripted wire.
  appUsers.find((u) => u.id === owner.userId)!.discordId = "111111111111111111";
  settings.set("discordBotToken", "bot-token");
  settings.set("emailBackend", "resend");
  settings.set("resendApiKey", "rk_test");
  settings.set("smtpFrom", "noreply@summonarr.test");
  settings.set("enableUserEmails", "true");
  agentRows.push(agentRow("request.declined"));
  reqRows = [
    reqRow({ id: "single", requestedBy: owner.userId, tmdbId: 701, adminNote: "stored note" }),
    reqRow({ id: "batch", requestedBy: owner.userId, tmdbId: 702, adminNote: "stored note" }),
  ];

  // Neither decision sends a note.
  assert.equal((await doPatch(token, "single", { status: "DECLINED" })).status, 200);
  assert.equal((await doBatch(token, { ids: ["batch"], status: "DECLINED" })).status, 200);
  await drainAfter();
  await settleAgentPosts(2);

  const texts = Object.fromEntries(agentPosts().map((p) => [p.request?.id, p.text]));
  assert.deepEqual(texts, { single: "stored note", batch: "stored note" }, "both carry the row's stored note");

  // One inbox writer for both: the same type and body.
  assert.equal(opsOf("notification.create").length, 0, "no single-row inbox write");
  const inbox = opsOf("notification.createMany").map((o) => (o.args as { data: Array<{ userId: string; type: string; body: string }> }).data);
  assert.deepEqual(
    inbox.map((rows) => rows.map((r) => ({ userId: r.userId, type: r.type, body: r.body }))),
    [0, 1].map(() => [{ userId: owner.userId, type: "REQUEST_DECLINED", body: "Your movie request was declined." }]),
    "one identical inbox row per decision",
  );

  // Email and the Discord DM: one each per decision, identical, and both carry
  // the stored note. The DM queue spaces DMs out, so wait for the second.
  const emails = () => fetchCalls.filter((c) => c.url.href === "https://api.resend.com/emails");
  const dms = () => fetchCalls.filter((c) => c.url.hostname === "discord.com" && /\/channels\/\d+\/messages$/.test(c.url.pathname));
  for (let i = 0; i < 500 && (emails().length < 2 || dms().length < 2); i++) await new Promise((r) => setTimeout(r, 10));
  const mails = emails().map((c) => JSON.parse(c.body!) as { to: string; subject: string; html: string });
  assert.equal(mails.length, 2, "one decline email per decision");
  for (const m of mails) {
    assert.equal(m.to, `${owner.userId}@example.com`);
    assert.ok(m.html.includes("stored note"), "the email carries the row's stored note");
  }
  assert.equal(mails[0].subject, mails[1].subject);
  const embeds = dms().map((c) => (JSON.parse(c.body!) as { embeds: Array<{ title: string; description: string }> }).embeds[0]);
  assert.equal(embeds.length, 2, "one Discord DM per decision");
  for (const e of embeds) assert.ok(e.description.includes("stored note"), `the DM carries the row's stored note: ${e.description}`);
  assert.deepEqual(
    { title: embeds[0].title, description: embeds[0].description },
    { title: embeds[1].title, description: embeds[1].description },
  );
});

// ── 2: the adminNote raw-field guard ─────────────────────────────────────────

test("batch: OMITTING adminNote leaves the stored note intact", async () => {
  // sanitizeOptional maps undefined → null, so guarding on the SANITIZED value
  // is always truthy and wipes the note on every transition.
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId, adminNote: "keep me" })];
  await doBatch(token, { ids: ["r1"], status: "APPROVED" });
  assert.equal(reqRows[0].adminNote, "keep me");
});

test("batch: SUPPLYING adminNote overwrites it", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId, adminNote: "old" })];
  await doBatch(token, { ids: ["r1"], status: "DECLINED", adminNote: "new reason" });
  assert.equal(reqRows[0].adminNote, "new reason");
});

test("single PATCH: omitting adminNote leaves the stored note intact", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId, adminNote: "keep me" })];
  await doPatch(token, "r1", { status: "APPROVED" });
  assert.equal(reqRows[0].adminNote, "keep me");
});

test("single PATCH: supplying adminNote overwrites it", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId, adminNote: "old" })];
  await doPatch(token, "r1", { status: "DECLINED", adminNote: "not this one" });
  assert.equal(reqRows[0].adminNote, "not this one");
});

// ── 3: permanentlyDeclined lifecycle ─────────────────────────────────────────

test("batch approve CLEARS permanentlyDeclined", async () => {
  // Otherwise the row is APPROVED while the owner stays blocked from re-requesting.
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId, permanentlyDeclined: true })];
  await doBatch(token, { ids: ["r1"], status: "APPROVED" });
  assert.equal(reqRows[0].permanentlyDeclined, false);
});

test("single approve CLEARS permanentlyDeclined", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId, status: "DECLINED", permanentlyDeclined: true })];
  await doPatch(token, "r1", { status: "APPROVED" });
  assert.equal(reqRows[0].permanentlyDeclined, false);
});

test("reopening a DECLINED request to PENDING clears the sticky flag", async () => {
  // Else the row reads PENDING while the user is still blocked by the
  // permanentlyDeclined gate in requests/route.ts.
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId, status: "DECLINED", permanentlyDeclined: true })];
  await doPatch(token, "r1", { status: "PENDING" });
  assert.equal(reqRows[0].status, "PENDING");
  assert.equal(reqRows[0].permanentlyDeclined, false);
});

test("a permanent batch decline sets the flag; a normal one does not", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "p", requestedBy: owner.userId }), reqRow({ id: "n", requestedBy: owner.userId })];
  await doBatch(token, { ids: ["p"], status: "DECLINED", permanent: true });
  await doBatch(token, { ids: ["n"], status: "DECLINED" });
  assert.equal(reqRows.find((r) => r.id === "p")!.permanentlyDeclined, true);
  assert.equal(reqRows.find((r) => r.id === "n")!.permanentlyDeclined, false);
});

test("`permanent` is ignored on an APPROVE — it only qualifies a decline", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId })];
  await doBatch(token, { ids: ["r1"], status: "APPROVED", permanent: true });
  assert.equal(reqRows[0].permanentlyDeclined, false);
});

// ── 3a: approvedAt — what the watch grade reads to skip unapproved requests ──
// A library sync marks a PENDING request AVAILABLE when its title arrives, so only
// these decision routes can say a request was approved (guardrail 34a).

test("single approve stamps approvedAt, and a push that fails and rolls back to PENDING keeps it", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "ok", requestedBy: owner.userId, tmdbId: 100 }), reqRow({ id: "bad", requestedBy: owner.userId, tmdbId: 999 })];
  arrFailTmdbIds = new Set([999]);
  await doPatch(token, "ok", { status: "APPROVED" });
  await doPatch(token, "bad", { status: "APPROVED" });
  const ok = reqRows.find((r) => r.id === "ok")!;
  const bad = reqRows.find((r) => r.id === "bad")!;
  assert.equal(ok.status, "APPROVED");
  assert.ok(ok.approvedAt instanceof Date);
  assert.equal(bad.status, "PENDING", "the push failed and rolled back");
  assert.ok(bad.approvedAt instanceof Date, "the approval was made; only the push failed");
});

test("single decline withdraws an approval, even one a failed push rolled back to PENDING", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId, approvedAt: new Date() })];
  await doPatch(token, "r1", { status: "DECLINED" });
  assert.equal(reqRows[0].status, "DECLINED");
  assert.equal(reqRows[0].approvedAt, null);
});

// The single PATCH is the one route that reaches APPROVED and DECLINED from more
// than PENDING, so the stamp and the clear are pinned from those states too.
test("single PATCH: approving a DECLINED request stamps approvedAt; declining an APPROVED one clears it", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [
    reqRow({ id: "was-declined", requestedBy: owner.userId, tmdbId: 100, status: "DECLINED" }),
    reqRow({ id: "was-approved", requestedBy: owner.userId, tmdbId: 101, status: "APPROVED", approvedAt: new Date("2026-01-02T03:04:05Z") }),
  ];
  assert.equal((await doPatch(token, "was-declined", { status: "APPROVED" })).status, 200);
  assert.equal((await doPatch(token, "was-approved", { status: "DECLINED" })).status, 200);
  const wasDeclined = reqRows.find((r) => r.id === "was-declined")!;
  const wasApproved = reqRows.find((r) => r.id === "was-approved")!;
  assert.equal(wasDeclined.status, "APPROVED");
  assert.ok(wasDeclined.approvedAt instanceof Date);
  assert.equal(wasApproved.status, "DECLINED");
  assert.equal(wasApproved.approvedAt, null);
});

test("marking an approved request AVAILABLE keeps its approval", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  const approvedAt = new Date("2026-01-02T03:04:05Z");
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId, status: "APPROVED", approvedAt })];
  await doPatch(token, "r1", { status: "AVAILABLE" });
  assert.equal(reqRows[0].status, "AVAILABLE");
  assert.equal(reqRows[0].approvedAt, approvedAt);
});

test("batch approve stamps approvedAt (a rolled-back push keeps it); batch decline withdraws it", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [
    reqRow({ id: "ok", requestedBy: owner.userId, tmdbId: 100 }),
    reqRow({ id: "bad", requestedBy: owner.userId, tmdbId: 999 }),
  ];
  arrFailTmdbIds = new Set([999]);
  await doBatch(token, { ids: ["ok", "bad"], status: "APPROVED" });
  assert.ok(reqRows.find((r) => r.id === "ok")!.approvedAt instanceof Date);
  const bad = reqRows.find((r) => r.id === "bad")!;
  assert.equal(bad.status, "PENDING");
  assert.ok(bad.approvedAt instanceof Date, "the approval was made; only the push failed");

  await doBatch(token, { ids: ["bad"], status: "DECLINED" });
  assert.equal(bad.status, "DECLINED");
  assert.equal(bad.approvedAt, null);
});

// ── 6: batch validation and caps ─────────────────────────────────────────────

for (const [label, body] of [
  ["a missing ids array", { status: "APPROVED" }],
  ["an empty ids array", { ids: [], status: "APPROVED" }],
  ["ids as a string", { ids: "r1", status: "APPROVED" }],
  ["non-string ids", { ids: ["r1", 2], status: "APPROVED" }],
  ["a missing status", { ids: ["r1"] }],
  ["an unknown status", { ids: ["r1"], status: "AVAILABLE" }],
  ["a lowercase status", { ids: ["r1"], status: "approved" }],
  ["a non-boolean permanent", { ids: ["r1"], status: "DECLINED", permanent: "yes" }],
] as const) {
  test(`batch with ${label} is 400 and transitions nothing`, async () => {
    const { token } = await manager();
    const owner = await mintSession();
    reqRows = [reqRow({ id: "r1", requestedBy: owner.userId })];
    const res = await doBatch(token, body);
    assert.equal(res.status, 400);
    assert.equal(reqRows[0].status, "PENDING");
  });
}

test("batch caps the id list at 100", async () => {
  const { token } = await manager();
  const ids = Array.from({ length: 101 }, (_, i) => `r${i}`);
  const res = await doBatch(token, { ids, status: "APPROVED" });
  assert.equal(res.status, 400);
});

test("batch accepts exactly 100 ids", async () => {
  const { token } = await manager();
  const ids = Array.from({ length: 100 }, (_, i) => `r${i}`);
  assert.equal((await doBatch(token, { ids, status: "APPROVED" })).status, 200);
});

test("PERMANENT declines are capped at 25, well below the general 100", async () => {
  // A terminal state that blocks re-requests; one click must not blast a hundred
  // users into it.
  const { token } = await manager();
  const ids = Array.from({ length: 26 }, (_, i) => `r${i}`);
  const res = await doBatch(token, { ids, status: "DECLINED", permanent: true });
  assert.equal(res.status, 400);
  // Human text in `error` (both web callers render data.error verbatim); the
  // machine token rides under `code`, like every sibling 400 in the handler.
  const body = await res.json();
  assert.equal(body.error, "Permanent declines are limited to 25 at a time.");
  assert.equal(body.code, "permanent-batch-too-large");
});

test("a NON-permanent decline of 26 is fine — the tighter cap is permanent-only", async () => {
  const { token } = await manager();
  const ids = Array.from({ length: 26 }, (_, i) => `r${i}`);
  assert.equal((await doBatch(token, { ids, status: "DECLINED" })).status, 200);
});

test("batch rejects an over-long adminNote", async () => {
  const { token } = await manager();
  const res = await doBatch(token, { ids: ["r1"], status: "DECLINED", adminNote: "x".repeat(1001) });
  assert.equal(res.status, 400);
});

// The queue's note inputs cap at ADMIN_NOTE_MAX (maxLength), so the routes must
// accept exactly that many characters and refuse one more — or a reason the
// form let through would still fail after submit.
test("both routes accept an adminNote of exactly ADMIN_NOTE_MAX and refuse one character more", async () => {
  assert.equal(ADMIN_NOTE_MAX, 1000, "the cap the API has always documented");
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId }), reqRow({ id: "r2", requestedBy: owner.userId })];
  assert.equal((await doPatch(token, "r1", { status: "DECLINED", adminNote: "x".repeat(ADMIN_NOTE_MAX + 1) })).status, 400);
  assert.equal((await doBatch(token, { ids: ["r2"], status: "DECLINED", adminNote: "y".repeat(ADMIN_NOTE_MAX + 1) })).status, 400);
  assert.equal(reqRows[0].status, "PENDING", "a refused note writes nothing");
  assert.equal((await doPatch(token, "r1", { status: "DECLINED", adminNote: "x".repeat(ADMIN_NOTE_MAX) })).status, 200);
  assert.equal(reqRows[0].adminNote?.length, ADMIN_NOTE_MAX);
  assert.equal((await doBatch(token, { ids: ["r2"], status: "DECLINED", adminNote: "y".repeat(ADMIN_NOTE_MAX) })).status, 200);
  assert.equal(reqRows[1].adminNote?.length, ADMIN_NOTE_MAX);
});

test("batch is rate-limited per acting admin", async () => {
  const { token } = await manager();
  for (let i = 0; i < 10; i++) {
    assert.notEqual((await doBatch(token, { ids: ["nope"], status: "APPROVED" })).status, 429, `call ${i + 1}`);
  }
  assert.equal((await doBatch(token, { ids: ["nope"], status: "APPROVED" })).status, 429);
});

test("batch rejects a malformed body with 400", async () => {
  const { token } = await manager();
  assert.equal((await doBatch(token, undefined, "{nope")).status, 400);
});

// ── requests/[id] PATCH: the CAS and 409 ─────────────────────────────────────

test("single PATCH 404s an unknown id", async () => {
  const { token } = await manager();
  assert.equal((await doPatch(token, "nope", { status: "APPROVED" })).status, 404);
});

test("a normal approve transitions the row and stamps pendingNotifyAt", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId })];
  const res = await doPatch(token, "r1", { status: "APPROVED" });
  assert.equal(res.status, 200);
  assert.equal(reqRows[0].status, "APPROVED");
  assert.ok(reqRows[0].pendingNotifyAt instanceof Date);
});

// The one-time profile override is validated against the request's OWN instance
// BEFORE the CAS, mirroring the create path (request-create.ts): a stale picker id
// must not approve + audit + roll back behind a generic "Arr request failed (400)".
test("approve with a qualityProfileId the instance does not list is a 400 BEFORE the CAS — no write, no push", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId })];
  const res = await doPatch(token, "r1", { status: "APPROVED", qualityProfileId: 99 });
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: "Invalid quality profile for this request" });
  assert.equal(reqRows[0].status, "PENDING", "the row must not be claimed");
  assert.equal(opsOf("mediaRequest.updateMany").length, 0, "the membership check runs before any write");
  assert.deepEqual(fetchCalls.filter((c) => c.method === "POST"), [], "nothing is pushed to the arr");
});

test("approve with a qualityProfileId while the profile list is unreachable is a 502, not an approve-then-rollback", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId })];
  profilesOk = false;
  const res = await doPatch(token, "r1", { status: "APPROVED", qualityProfileId: 1 });
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { error: "Could not connect to radarr" });
  assert.equal(reqRows[0].status, "PENDING");
  assert.equal(opsOf("mediaRequest.updateMany").length, 0);
});

test("approve with a LISTED qualityProfileId claims the row and forwards that id to the arr", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId })];
  const res = await doPatch(token, "r1", { status: "APPROVED", qualityProfileId: 2 });
  assert.equal(res.status, 200);
  assert.equal(reqRows[0].status, "APPROVED");
  const adds = fetchCalls.filter((c) => c.method === "POST" && c.url.pathname.includes("/api/v3/movie"));
  assert.equal(adds.length, 1);
  assert.equal((JSON.parse(adds[0].body!) as { qualityProfileId?: number }).qualityProfileId, 2);
});

// The admin's picker choice is stored on the row, so the profile the admin
// picked is the one a later Re-push (and the sync's re-push) sends — it used to
// be used once and dropped, and a retry after a failed approve fell back to the
// requester's profile or the instance default.
test("approve with a qualityProfileId STORES it: a Re-push after the approve sends the admin's choice", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId, qualityProfileId: 1 })];
  const res = await doPatch(token, "r1", { status: "APPROVED", qualityProfileId: 2, qualityProfileName: "Ultra-HD" });
  assert.equal(res.status, 200);
  assert.equal(reqRows[0].qualityProfileId, 2, "the override is the row's profile now");
  assert.equal(((await res.json()) as { qualityProfileId: number }).qualityProfileId, 2);

  fetchCalls.length = 0;
  assert.equal((await doPatch(token, "r1", { retry: true })).status, 200);
  const adds = fetchCalls.filter((c) => c.method === "POST" && c.url.pathname.includes("/api/v3/movie"));
  assert.equal(adds.length, 1);
  assert.equal((JSON.parse(adds[0].body!) as { qualityProfileId?: number }).qualityProfileId, 2, "the Re-push keeps the admin's choice");
});

test("approve WITHOUT a qualityProfileId leaves the requester's stored profile alone", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId, qualityProfileId: 1 })];
  await doPatch(token, "r1", { status: "APPROVED" });
  assert.equal(reqRows[0].qualityProfileId, 1);
  const claim = opsOf("mediaRequest.updateMany")[0].args as { data: Record<string, unknown> };
  assert.equal("qualityProfileId" in claim.data, false);
});

// A TV request with no stored tvdbId has nothing to search: the route answers
// with a TRANSLATED arrError instead of throwing an English Error into the
// generic arr catch (which arrErrorMessage passes through verbatim).
test("search on a TV request with no tvdbId returns a translated arrError and never calls Sonarr", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId, mediaType: "TV", status: "APPROVED", tvdbId: null })];
  const res = await doPatch(token, "r1", { search: true });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.arrError, "No TVDB ID stored for this request — re-push it first");
  assert.equal(body.status, "APPROVED");
  assert.deepEqual(fetchCalls.filter((c) => c.url.pathname.includes("/api/v3/command")), [], "no Sonarr search command");
  assert.deepEqual(errors.filter((e) => e.includes("Search failed")), [], "not routed through the generic arr catch");
});

// The Why? panel offers this Search for an incomplete series. SeriesSearch
// would search every monitored season, files on disk included — upgrade grabs
// nobody asked for and a season search per complete season — so the TV branch
// queues the Missing page's plan instead (planSeriesSearch), never SeriesSearch.
const AIRED = "2020-01-01T00:00:00Z";
const ep = (id: number, seasonNumber: number, episodeNumber: number, over: Record<string, unknown> = {}) =>
  ({ id, seasonNumber, episodeNumber, airDateUtc: AIRED, monitored: true, hasFile: false, title: `E${id}`, ...over });
const sonarrCommands = () => fetchCalls
  .filter((c) => c.method === "POST" && c.url.pathname.endsWith("/api/v3/command"))
  .map((c) => ({ host: c.url.host, body: JSON.parse(c.body!) as Record<string, unknown> }));

test("search on a TV request queues only what is missing — SeasonSearch/EpisodeSearch, never SeriesSearch", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  sonarrSearch = {
    episodes: [
      ep(11, 1, 1, { hasFile: true }), ep(12, 1, 2, { hasFile: true }),                // season 1 complete
      ep(21, 2, 1), ep(22, 2, 2), ep(23, 2, 3),                                        // season 2: nothing on disk
      ep(31, 3, 1, { hasFile: true }), ep(32, 3, 2), ep(33, 3, 3),                     // season 3: partly on disk
      ep(1, 0, 1),                                                                     // a missing special
      ep(34, 3, 4, { monitored: false }),                                              // unmonitored
      ep(35, 3, 5, { airDateUtc: "2999-01-01T00:00:00Z" }),                            // not aired
    ],
  };
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId, mediaType: "TV", status: "APPROVED", tvdbId: 4242 })];
  const res = await doPatch(token, "r1", { search: true });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.arrError, null);
  const commands = sonarrCommands();
  assert.ok(commands.every((c) => c.body.name !== "SeriesSearch"), "never a whole-series SeriesSearch");
  assert.deepEqual(commands.map((c) => c.body), [
    { name: "SeasonSearch", seriesId: 77, seasonNumber: 2 },
    { name: "EpisodeSearch", episodeIds: [32, 33] },
  ]);
  assert.ok(commands.every((c) => c.host === "10.0.0.3:8989"), "on the request's own (default) Sonarr");
  const lookup = fetchCalls.find((c) => c.url.pathname.endsWith("/api/v3/series") && c.url.searchParams.has("tvdbId"));
  assert.equal(lookup?.url.searchParams.get("tvdbId"), "4242", "the series is resolved by the request's tvdbId");
});

test("search on a COMPLETE series answers a translated arrError and queues nothing — no upgrade hunt", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  sonarrSearch = { episodes: [ep(11, 1, 1, { hasFile: true }), ep(12, 1, 2, { hasFile: true }), ep(1, 0, 1)] };
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId, mediaType: "TV", status: "AVAILABLE", tvdbId: 4242 })];
  const res = await doPatch(token, "r1", { search: true });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.arrError, "Nothing to search — no aired, monitored episode of this series is missing");
  assert.equal(body.status, "AVAILABLE");
  assert.deepEqual(sonarrCommands(), [], "no command at all");
  assert.deepEqual(errors.filter((e) => e.includes("Search failed")), [], "an answer, not a logged failure");
});

// NothingMissingError also answers a series none of whose AIRED episodes is
// monitored (added with "Monitor: Future", or unmonitored since) — zero files on
// disk. The answer must not claim the series is downloaded.
test("search on a series whose aired episodes are all UNMONITORED says nothing is missing — never 'already downloaded'", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  sonarrSearch = {
    episodes: [
      ep(11, 1, 1, { monitored: false }), ep(12, 1, 2, { monitored: false }),        // aired, unmonitored, no file
      ep(21, 2, 1, { airDateUtc: "2999-01-01T00:00:00Z" }),                         // the monitored upcoming one
    ],
  };
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId, mediaType: "TV", status: "APPROVED", tvdbId: 4242 })];
  const res = await doPatch(token, "r1", { search: true });
  assert.equal(res.status, 200);
  const body = await res.json() as { arrError: string | null; status: string };
  assert.equal(body.arrError, "Nothing to search — no aired, monitored episode of this series is missing");
  assert.ok(!/downloaded/i.test(body.arrError ?? ""), "zero episodes are on disk");
  assert.equal(body.status, "APPROVED");
  assert.deepEqual(sonarrCommands(), [], "no command at all");
});

test("search on a TV request on a NAMED instance runs on that instance (guardrail 32)", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  settings.set("arrSonarrInstances", JSON.stringify([{ slug: "anime", name: "Anime" }]));
  settings.set("sonarrAnimeUrl", "http://10.0.0.9:8989");
  settings.set("sonarrAnimeApiKey", "anime-key");
  sonarrSearch = { episodes: [ep(41, 1, 1, { hasFile: true }), ep(42, 1, 2)] };
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId, mediaType: "TV", status: "APPROVED", tvdbId: 4242, arrInstance: "anime" })];
  const res = await doPatch(token, "r1", { search: true });
  assert.equal((await res.json()).arrError, null);
  const commands = sonarrCommands();
  assert.deepEqual(commands.map((c) => c.body), [{ name: "EpisodeSearch", episodeIds: [42] }]);
  assert.deepEqual(commands.map((c) => c.host), ["10.0.0.9:8989"], "the anime instance, not the default");
  assert.ok(
    fetchCalls.filter((c) => c.url.pathname.startsWith("/api/v3/")).every((c) => c.url.host === "10.0.0.9:8989"),
    "every Sonarr read and write went to the request's own instance",
  );
});

test("search on a TV request whose named instance left the registry answers a translated arrError, never a blank one", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  // Connection keys outlived the registry entry: the lookup can reach the
  // instance, but the Missing plan refuses an instance the registry doesn't list.
  settings.set("sonarrGoneUrl", "http://10.0.0.8:8989");
  settings.set("sonarrGoneApiKey", "gone-key");
  sonarrSearch = { episodes: [ep(42, 1, 2)] };
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId, mediaType: "TV", status: "APPROVED", tvdbId: 4242, arrInstance: "gone" })];
  const res = await doPatch(token, "r1", { search: true });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).arrError, "This request's Sonarr instance isn't configured any more");
  assert.deepEqual(sonarrCommands(), [], "nothing queued on an unregistered instance");
  assert.deepEqual(fetchCalls.filter((c) => c.url.host === "10.0.0.8:8989"), [], "not even the series lookup reaches an instance the registry doesn't list (guardrail 32)");
});

// searchMissing answers `partial` (not a throw) once Sonarr refused a command
// after earlier ones were queued — those ARE running. The request row must not
// read that as the whole plan having started.
test("search whose plan Sonarr refused part-way answers the translated partial arrError, not a bare success", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  sonarrSearch = {
    episodes: [ep(11, 1, 1), ep(12, 1, 2), ep(21, 2, 1), ep(22, 2, 2)],               // two fully missing seasons
    acceptCommands: 1,
  };
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId, mediaType: "TV", status: "APPROVED", tvdbId: 4242 })];
  const res = await doPatch(token, "r1", { search: true });
  assert.equal(res.status, 200);
  const body = await res.json() as { arrError: string | null; status: string };
  assert.equal(body.arrError, "Only part of the search started — Sonarr refused the rest. Search again later for what is still missing.");
  assert.equal(body.status, "APPROVED");
  assert.deepEqual(sonarrCommands().map((c) => c.body), [
    { name: "SeasonSearch", seriesId: 77, seasonNumber: 1 },                          // accepted
    { name: "SeasonSearch", seriesId: 77, seasonNumber: 2 },                          // refused — nothing after it
  ]);
  assert.deepEqual(errors.filter((e) => e.includes("Search failed")), [], "the queued part is running: an answer, not a failed search");
});

// The series left the request's Sonarr instance (deleted there since the push):
// a translated arrError pointing at Re-push, never the English
// "Series not found in Sonarr library" the old lookup threw into the generic catch.
for (const [label, seriesRows] of [
  ["answers no row", []],
  ["ignores the tvdbId filter and lists another series", [{ id: 91, tvdbId: 9999 }]],
] as const) {
  test(`search on a series no longer on its instance (Sonarr ${label}) answers a translated arrError and queues nothing`, async () => {
    const { token } = await manager();
    const owner = await mintSession();
    sonarrSearch = { episodes: [ep(42, 1, 2)], seriesRows: [...seriesRows] };
    reqRows = [reqRow({ id: "r1", requestedBy: owner.userId, mediaType: "TV", status: "APPROVED", tvdbId: 4242 })];
    const res = await doPatch(token, "r1", { search: true });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).arrError, "This series isn't in this request's Sonarr instance — re-push the request to add it again");
    assert.deepEqual(sonarrCommands(), [], "nothing queued");
    assert.ok(!fetchCalls.some((c) => c.url.pathname.endsWith("/api/v3/episode")), "no plan read for a series that isn't there");
    assert.deepEqual(errors.filter((e) => e.includes("Search failed")), [], "an answer, not a logged failure");
  });
}

test("search on a movie Radarr no longer holds answers a translated arrError pointing at Re-push and queues nothing", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  radarrMovies = [{ id: 9, tmdbId: 604 }]; // another movie only
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId, status: "APPROVED" })];
  const res = await doPatch(token, "r1", { search: true });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).arrError, "Radarr doesn't have this title yet — re-push the request first");
  assert.ok(!fetchCalls.some((c) => c.url.pathname.endsWith("/api/v3/command")), "no search command");
  assert.deepEqual(errors.filter((e) => e.includes("Search failed")), [], "an answer, not a logged failure");
});

test("the approve write carries a CAS predicate on the CURRENT status", async () => {
  // The transition-table check ran against a stale read, so two concurrent
  // admins could both pass it; the status predicate makes the write atomic.
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId })];
  await doPatch(token, "r1", { status: "APPROVED" });
  const claim = opsOf("mediaRequest.updateMany")[0].args as { where: { id: string; status?: string } };
  assert.equal(claim.where.id, "r1");
  assert.equal(claim.where.status, "PENDING", "the CAS must pin the status it read");
});

test("a row that moved underneath the read yields 409, not a silent overwrite", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId })];
  // Simulate the concurrent move: the route reads PENDING, then the row flips.
  const realFindUnique = (prisma as unknown as { mediaRequest: { findUnique: unknown } }).mediaRequest.findUnique;
  let flipped = false;
  (prisma as unknown as { mediaRequest: Record<string, unknown> }).mediaRequest.findUnique = async (args: { where: { id: string } }) => {
    rec("mediaRequest.findUnique", args.where);
    const r = reqRows.find((x) => x.id === args.where.id);
    const snapshot = r ? { ...r } : null;
    if (r && !flipped) { flipped = true; r.status = "DECLINED"; } // moves after the read
    return snapshot;
  };
  const res = await doPatch(token, "r1", { status: "APPROVED" });
  assert.equal(res.status, 409);
  assert.match((await res.json()).error, /concurrently/i);
  (prisma as unknown as { mediaRequest: Record<string, unknown> }).mediaRequest.findUnique = realFindUnique;
});

test("marking AVAILABLE stamps availableAt and clears pendingNotifyAt", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId, status: "APPROVED", pendingNotifyAt: new Date() })];
  await doPatch(token, "r1", { status: "AVAILABLE" });
  assert.equal(reqRows[0].status, "AVAILABLE");
  assert.ok(reqRows[0].availableAt instanceof Date);
  assert.equal(reqRows[0].pendingNotifyAt, null);
});

test("single PATCH rejects an over-long adminNote and a bad qualityProfileId", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId })];
  assert.equal((await doPatch(token, "r1", { status: "DECLINED", adminNote: "x".repeat(1001) })).status, 400);
  for (const qp of [0, -1, 1.5, "1"]) {
    assert.equal((await doPatch(token, "r1", { status: "APPROVED", qualityProfileId: qp })).status, 400, `qp ${qp}`);
  }
});

// ── requests/[id] DELETE: ownership + race safety ────────────────────────────

test("DELETE 404s an unknown id", async () => {
  const { token } = await mintSession();
  assert.equal((await doDelete(token, "nope")).status, 404);
});

test("an OWNER may cancel their own PENDING request", async () => {
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId })];
  const res = await doDelete(owner.token, "r1");
  assert.equal(res.status, 200);
  assert.equal(reqRows.length, 0);
});

test("an owner may NOT cancel their own APPROVED request", async () => {
  // It has already been pushed to ARR; cancelling is an admin action.
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId, status: "APPROVED" })];
  const res = await doDelete(owner.token, "r1");
  assert.equal(res.status, 403);
  assert.equal(reqRows.length, 1);
});

test("a NON-owner without MANAGE_REQUESTS cannot delete someone else's request", async () => {
  const owner = await mintSession();
  const stranger = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId })];
  const res = await doDelete(stranger.token, "r1");
  assert.equal(res.status, 403);
  assert.equal(reqRows.length, 1);
});

test("a MANAGE_REQUESTS holder may delete any request, in any status", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId, status: "AVAILABLE" })];
  assert.equal((await doDelete(token, "r1")).status, 200);
  assert.equal(reqRows.length, 0);
});

test("an owner's self-cancels are rate limited per user; a manager's deletes are not", async () => {
  // Cancelling a PENDING request frees its quota slot, so without a limit
  // create → cancel loops as fast as the create limit allows.
  const owner = await mintSession();
  for (let i = 0; i < 10; i++) {
    reqRows = [reqRow({ id: `c${i}`, requestedBy: owner.userId })];
    assert.equal((await doDelete(owner.token, `c${i}`)).status, 200);
  }
  reqRows = [reqRow({ id: "c10", requestedBy: owner.userId })];
  const refused = await doDelete(owner.token, "c10");
  assert.equal(refused.status, 429);
  assert.equal(refused.headers.get("retry-after"), "60");
  assert.equal(reqRows.length, 1, "the row is still there");

  // Another owner has their own allowance, and moderation is never limited.
  const other = await mintSession();
  reqRows = [reqRow({ id: "o1", requestedBy: other.userId })];
  assert.equal((await doDelete(other.token, "o1")).status, 200);
  const { token } = await manager();
  for (let i = 0; i < 15; i++) {
    reqRows = [reqRow({ id: `m${i}`, requestedBy: owner.userId })];
    assert.equal((await doDelete(token, `m${i}`)).status, 200);
  }
});

test("both DELETE branches use a GUARDED deleteMany, never a bare delete", async () => {
  // A concurrent removal between the stale read and the write would make a bare
  // delete throw P2025 → 500; deleteMany reports count 0 → 404.
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId })];
  await doDelete(owner.token, "r1");
  assert.equal(opsOf("mediaRequest.delete").length, 0);
  assert.ok(opsOf("mediaRequest.deleteMany").length > 0);

  ops = [];
  const { token } = await manager();
  const o2 = await mintSession();
  reqRows = [reqRow({ id: "r2", requestedBy: o2.userId })];
  await doDelete(token, "r2");
  assert.equal(opsOf("mediaRequest.delete").length, 0);
});

test("the owner self-cancel delete is scoped to owner AND still-PENDING", async () => {
  // An admin may have approved (and pushed to ARR) between the read and the
  // write; the scoped delete turns that race into a 404 rather than deleting an
  // approved row out from under the ARR push.
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId })];
  await doDelete(owner.token, "r1");
  const where = opsOf("mediaRequest.deleteMany")[0].args as Record<string, unknown>;
  assert.equal(where.requestedBy, owner.userId);
  assert.equal(where.status, "PENDING");
});

// ── quality-profiles ─────────────────────────────────────────────────────────

for (const bad of [undefined, "", "movie", "ANIME"]) {
  test(`quality-profiles rejects mediaType ${JSON.stringify(bad)}`, async () => {
    const { token } = await manager();
    const q = bad === undefined ? "" : `?mediaType=${encodeURIComponent(bad)}`;
    assert.equal((await doProfiles(token, q)).status, 400);
  });
}

for (const bad of ["Bad Slug", "UPPER", "with/slash"]) {
  test(`quality-profiles rejects the invalid instance slug ${JSON.stringify(bad)}`, async () => {
    const { token } = await manager();
    const res = await doProfiles(token, `?mediaType=MOVIE&instance=${encodeURIComponent(bad)}`);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, "Invalid instance");
  });
}

test("quality-profiles routes MOVIE to radarr and TV to sonarr", async () => {
  const { token } = await manager();
  await doProfiles(token, "?mediaType=MOVIE");
  assert.ok(fetchCalls.some((c) => c.url.hostname === "10.0.0.2"), "MOVIE should hit radarr");
  fetchCalls.length = 0;
  await doProfiles(token, "?mediaType=TV");
  assert.ok(fetchCalls.some((c) => c.url.hostname === "10.0.0.3"), "TV should hit sonarr");
});

test("quality-profiles is rate-limited per user (live arr read)", async () => {
  const { token } = await mintSession({ permissions: Permission.REQUEST_ADVANCED });
  for (let i = 0; i < 120; i++) {
    assert.notEqual((await doProfiles(token, "?mediaType=MOVIE")).status, 429, `call ${i + 1} is inside the 120/min budget`);
  }
  const over = await doProfiles(token, "?mediaType=MOVIE");
  assert.equal(over.status, 429, "the 121st call within a minute is refused");
  assert.ok(over.headers.get("retry-after"));
});

test("quality-profiles returns the profile list and the default id", async () => {
  const { token } = await manager();
  const body = await (await doProfiles(token, "?mediaType=MOVIE")).json();
  assert.deepEqual(body.qualityProfiles, [{ id: 1, name: "HD-1080p" }, { id: 2, name: "Ultra-HD" }]);
  assert.ok("defaultId" in body);
});

test("the legacy ?is4k=true shorthand selects the 4k instance", async () => {
  const { token } = await manager();
  settings.set("radarr4kUrl", "http://10.0.0.4:7878");
  settings.set("radarr4kApiKey", "radarr-4k-key");
  await doProfiles(token, "?mediaType=MOVIE&is4k=true");
  assert.ok(fetchCalls.some((c) => c.url.hostname === "10.0.0.4"));
});

test("an explicit ?instance= wins over the legacy ?is4k=", async () => {
  const { token } = await manager();
  await doProfiles(token, "?mediaType=MOVIE&instance=&is4k=true");
  assert.ok(fetchCalls.some((c) => c.url.hostname === "10.0.0.2"), "instance='' should select the default");
});

test("quality-profiles is 422 when the target instance is unconfigured", async () => {
  const { token } = await manager();
  settings.delete("radarrUrl");
  settings.delete("radarrApiKey");
  const res = await doProfiles(token, "?mediaType=MOVIE");
  assert.equal(res.status, 422);
  assert.match((await res.json()).error, /not configured/);
});

test("quality-profiles maps a connection failure to 502 without leaking the body", async () => {
  const { token } = await manager();
  profilesOk = false;
  const res = await doProfiles(token, "?mediaType=MOVIE");
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { error: "Could not connect to radarr" });
  assert.ok(errors.some((e) => e.includes("[requests/quality-profiles]")));
});

test("quality-profiles never echoes the arr API key", async () => {
  const { token } = await manager();
  const text = await (await doProfiles(token, "?mediaType=MOVIE")).text();
  assert.ok(!text.includes("radarr-key"));
});

// ── auditing ─────────────────────────────────────────────────────────────────

test("a batch transition is audited", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId })];
  await doBatch(token, { ids: ["r1"], status: "APPROVED" });
  await drainAfter();
  assert.ok(opsOf("auditLog.create").length > 0);
});

test("a single approve is audited with the before/after status", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId })];
  await doPatch(token, "r1", { status: "APPROVED" });
  await drainAfter();
  const data = (opsOf("auditLog.create")[0].args as { data: { action: string; details: string } }).data;
  assert.equal(data.action, "REQUEST_APPROVE");
  const details = JSON.parse(data.details);
  assert.equal(details.before.status, "PENDING");
  assert.equal(details.after.status, "APPROVED");
});

// The approval is audited once the push's outcome is known, so the trail says
// whether the request reached Radarr/Sonarr or went back to PENDING.
async function approveAuditDetails(tmdbId: number): Promise<Record<string, unknown>> {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: `r${tmdbId}`, requestedBy: owner.userId, tmdbId })];
  await doPatch(token, `r${tmdbId}`, { status: "APPROVED" });
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  const rows = opsOf("auditLog.create").map((o) => (o.args as { data: { action: string; details: string } }).data);
  const approve = rows.filter((d) => d.action === "REQUEST_APPROVE");
  assert.equal(approve.length, 1, "one REQUEST_APPROVE row");
  return JSON.parse(approve[0].details) as Record<string, unknown>;
}

test("the single approve audit records the push outcome: landed, rolled back, or unknown", async () => {
  const landed = await approveAuditDetails(100);
  assert.equal(landed.arrPushSucceeded, true);
  assert.equal(landed.rolledBack, false);
  assert.equal("arrPushOutcomeUnknown" in landed, false);

  ops = [];
  arrFailTmdbIds = new Set([999]);
  const refused = await approveAuditDetails(999);
  assert.equal(reqRows[0].status, "PENDING", "fixture sanity: the push failed and rolled back");
  assert.equal(refused.arrPushSucceeded, false);
  assert.equal(refused.rolledBack, true);

  ops = [];
  arrGatewayTmdbIds = new Set([777]);
  const unknown = await approveAuditDetails(777);
  assert.equal(unknown.arrPushSucceeded, false);
  assert.equal(unknown.rolledBack, false);
  assert.equal(unknown.arrPushOutcomeUnknown, true);
});

test("a single approve whose push gets no definite answer (gateway 504) stays APPROVED: arrError + marker, notified, download check queued", async () => {
  // Radarr may have added the title before the gateway gave up. Rolled back, the
  // queue would offer to decline a title already downloading; the sync re-pushes
  // an APPROVED title the arr doesn't hold instead.
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "slow", requestedBy: owner.userId, tmdbId: 777 })];
  arrGatewayTmdbIds = new Set([777]);
  const { result, queued } = await withTimeoutSpy(() => doPatch(token, "slow", { status: "APPROVED" }));
  assert.equal(result.status, 200);
  const body = await result.json();
  assert.equal(body.status, "APPROVED");
  assert.ok(typeof body.arrError === "string" && body.arrError.length > 0, "the admin is still told the push had trouble");
  assert.equal(body.arrPushOutcomeUnknown, true);
  assert.equal(reqRows[0].status, "APPROVED", "no rollback");
  assert.ok(reqRows[0].pendingNotifyAt instanceof Date, "the backstop stays armed");
  assert.equal(queued, 1, "the download check consumes the armed backstop");
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  const told = opsOf("notification.createMany").flatMap((o) => (o.args as { data: Array<{ type: string }> }).data);
  assert.deepEqual(told.map((r) => r.type), ["REQUEST_APPROVED"], "the approval stands, so the requester is told");
});

test("search/retry flags must be the boolean true: a truthy string never reaches Radarr/Sonarr", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId, status: "APPROVED" })];
  for (const body of [{ search: "false" }, { retry: "false" }, { search: 1 }, { retry: "yes" }]) {
    fetchCalls.length = 0;
    const res = await doPatch(token, "r1", body);
    assert.equal(res.status, 400, `${JSON.stringify(body)} is not a search or retry`);
    const json = await res.json();
    assert.equal("arrError" in json, false, "not answered as a search/retry");
    assert.equal(fetchCalls.length, 0, `${JSON.stringify(body)} made no arr call`);
  }
  assert.equal(reqRows[0].status, "APPROVED");
  // The real booleans still work.
  const search = await doPatch(token, "r1", { search: true });
  assert.equal(search.status, 200);
  assert.ok(fetchCalls.length > 0, "search: true reaches Radarr");
});

test("the batch audit keeps every requested id and records what actually changed: claimed, rolled back, transitioned", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [
    reqRow({ id: "ok", requestedBy: owner.userId, tmdbId: 100 }),
    reqRow({ id: "already", requestedBy: owner.userId, tmdbId: 200, status: "APPROVED" }),
    reqRow({ id: "bad", requestedBy: owner.userId, tmdbId: 999 }),
  ];
  arrFailTmdbIds = new Set([999]);
  await doBatch(token, { ids: ["ok", "already", "bad"], status: "APPROVED" });
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  const data = (opsOf("auditLog.create")[0].args as { data: { action: string; target: string; details: string } }).data;
  assert.equal(data.action, "REQUEST_APPROVE");
  assert.equal(data.target, "batch:3", "the target still counts the requested ids (the purge scrub keys on it)");
  const details = JSON.parse(data.details);
  assert.deepEqual(details.ids, ["ok", "already", "bad"]);
  assert.equal(details.count, 3);
  // What changed is recorded as positions in `ids`: "already" was not claimed,
  // so "ok" and "bad" were; "bad" rolled back.
  assert.deepEqual(details.unclaimedAt, [1]);
  assert.deepEqual(details.rolledBackAt, [2]);
  assert.equal(details.transitioned, 1);
});

test("a full 100-id batch, every push rolled back, with a 1000-character note, keeps its whole audit detail", async () => {
  // Three full id lists of 100 cuids plus the note outgrew the details cap, and
  // the row degraded to a keys-only marker that lost which requests were decided.
  const { token } = await manager();
  const owner = await mintSession();
  const cuid = (n: number) => `c${String(n).padStart(3, "0")}${"k7q2m9x4z8w1v5b3n6r0t"}`;
  reqRows = Array.from({ length: 100 }, (_, n) => reqRow({ id: cuid(n), requestedBy: owner.userId, tmdbId: 5000 + n }));
  arrFailTmdbIds = new Set(reqRows.map((r) => r.tmdbId as number));
  // A quote, a backslash and a newline each JSON-escape to two characters.
  const note = '"\\\nq'.repeat(250);
  assert.equal(note.length, 1000);
  const ids = reqRows.map((r) => r.id as string);
  const res = await doBatch(token, { ids, status: "APPROVED", adminNote: note });
  assert.equal(res.status, 200);
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  const details = JSON.parse((opsOf("auditLog.create")[0].args as { data: { details: string } }).data.details);
  assert.equal(details.truncated, undefined, "the row keeps its details, not the truncation marker");
  assert.deepEqual(details.ids, ids);
  assert.deepEqual(details.unclaimedAt, [], "every id was claimed");
  assert.deepEqual(details.rolledBackAt, ids.map((_, i) => i), "every approval rolled back");
  assert.equal(details.transitioned, 0);
  assert.equal(details.adminNote, note);
});

test("the batch audit records an id that can't name a request as null, so junk ids can't push the row past its cap", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "ok", requestedBy: owner.userId, tmdbId: 100 })];
  const junk = Array.from({ length: 99 }, (_, n) => `${"x".repeat(5000)}${n}`);
  const res = await doBatch(token, { ids: ["ok", ...junk], status: "DECLINED", adminNote: "no\ud800" });
  assert.equal(res.status, 200);
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  const details = JSON.parse((opsOf("auditLog.create")[0].args as { data: { details: string } }).data.details);
  assert.equal(details.truncated, undefined);
  assert.deepEqual(details.ids, ["ok", ...junk.map(() => null)]);
  assert.deepEqual(details.unclaimedAt, junk.map((_, i) => i + 1));
  assert.equal(details.adminNote, "no\ufffd", "a lone surrogate is stored well-formed");
});

// ── the 90s download-check job is queued only for a push that LANDED ─────────
// scheduleDelayed (src/lib/delayed-jobs.ts) is the only thing on the PATCH path
// that arms a DOWNLOAD_CHECK_DELAY_MS timer, so recording setTimeout delays is a
// faithful "was the job queued?" probe without reaching into the pool.
async function withTimeoutSpy<T>(fn: () => Promise<T>): Promise<{ result: T; queued: number }> {
  const orig = globalThis.setTimeout;
  const delays: number[] = [];
  globalThis.setTimeout = ((cb: (...a: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
    delays.push(ms ?? 0);
    return (orig as unknown as (...a: unknown[]) => ReturnType<typeof setTimeout>)(cb, ms, ...rest);
  }) as unknown as typeof setTimeout;
  try {
    const result = await fn();
    return { result, queued: delays.filter((d) => d === DOWNLOAD_CHECK_DELAY_MS).length };
  } finally {
    globalThis.setTimeout = orig;
  }
}

test("a successful single approve queues the 90s download check", async () => {
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "r1", requestedBy: owner.userId })];
  const { result, queued } = await withTimeoutSpy(() => doPatch(token, "r1", { status: "APPROVED" }));
  assert.equal(result.status, 200);
  assert.equal(reqRows[0].status, "APPROVED");
  assert.equal(queued, 1, "the prompt path must be scheduled — arming pendingNotifyAt alone waits for the sync sweep");
});

test("a FAILED ARR push does NOT queue the download check for the rolled-back row", async () => {
  // Mirrors the POST auto-approve and batch routes: the rollback has already
  // cleared pendingNotifyAt, so the job would only burn a bounded pool slot — and
  // if the admin re-approves inside the 90s window it fires alongside the
  // re-approve's own job for the same row.
  const { token } = await manager();
  const owner = await mintSession();
  reqRows = [reqRow({ id: "bad", requestedBy: owner.userId, tmdbId: 999 })];
  arrFailTmdbIds = new Set([999]);
  const { result, queued } = await withTimeoutSpy(() => doPatch(token, "bad", { status: "APPROVED" }));
  assert.equal(result.status, 200);
  assert.equal(reqRows[0].status, "PENDING", "fixture sanity: the push failed and the row rolled back");
  assert.equal(reqRows[0].pendingNotifyAt, null);
  assert.equal(queued, 0, "a rolled-back row has nothing for the job to consume");
});


// ═══ The manual "mark available" takes THE claim (guardrails 14, 14f) ══════
// It used its own updateMany on notifiedAvailable, so its notice was never
// queued: a restart after the mark lost it. It now claims through
// claimAvailableNotifications, which queues the notice in the same statement.

const claimStatements = () => rawQueries.filter((q) => q.sql.includes(`"notifiedAvailable" = true`));
const settleAll = async () => { for (let i = 0; i < 40; i++) await new Promise<void>((r) => setImmediate(r)); };

test("marking AVAILABLE claims the notice through the shared claim — already-AVAILABLE rows only, naming the marking admin", async () => {
  rawQueries.length = 0;
  rawQueryImpl = async (q) => (q.sql.includes(`"notifiedAvailable" = true`) ? [{ id: "r1" }] : []);
  try {
    const admin = await manager();
    const owner = await mintSession();
    reqRows = [reqRow({ id: "r1", requestedBy: owner.userId, status: "APPROVED", title: "Dune" })];
    ops.length = 0;
    assert.equal((await doPatch(admin.token, "r1", { status: "AVAILABLE" })).status, 200);
    await settleAll();

    const [claim] = claimStatements();
    assert.ok(claim, "the notice was claimed");
    const sql = claim.sql.replace(/\s+/g, " ");
    assert.match(sql, /AND "status" = 'AVAILABLE'/, "claims only a row that IS available — it never flips status itself");
    assert.match(sql, /INSERT INTO "Outbox"/, "the notice is queued in the claim's own statement");
    assert.match(sql, /WHERE c\."requestedBy" <> \?/, "a request the marking admin filed queues no notice");
    assert.deepEqual(claim.values, ["r1", admin.userId]);
    // No private compare-and-swap is left beside it.
    assert.ok(!opsOf("mediaRequest.updateMany").some((o) => "notifiedAvailable" in ((o.args as { data: Record<string, unknown> }).data)));
    // The requester was told: the fan-out wrote their inbox row.
    const inbox = opsOf("notification.createMany").flatMap((o) => (o.args as { data: Array<{ userId: string; type: string }> }).data);
    assert.deepEqual(inbox.map((n) => [n.userId, n.type]), [[owner.userId, "REQUEST_AVAILABLE"]]);
  } finally {
    rawQueryImpl = async () => [];
  }
});

test("marking your OWN request AVAILABLE, a lost claim, and a claim that throws all send nothing and still answer 200", async () => {
  try {
    const admin = await manager();
    const owner = await mintSession();

    // Own request: claimed (the votes are still cleared), nobody is told.
    rawQueryImpl = async (q) => (q.sql.includes(`"notifiedAvailable" = true`) ? [{ id: "r1" }] : []);
    reqRows = [reqRow({ id: "r1", requestedBy: admin.userId, status: "APPROVED" })];
    ops.length = 0;
    assert.equal((await doPatch(admin.token, "r1", { status: "AVAILABLE" })).status, 200);
    await settleAll();
    assert.equal(opsOf("notification.createMany").length, 0, "own request");

    // A sync or webhook already announced it: the claim answers no row.
    rawQueryImpl = async () => [];
    reqRows = [reqRow({ id: "r1", requestedBy: owner.userId, status: "APPROVED" })];
    ops.length = 0;
    assert.equal((await doPatch(admin.token, "r1", { status: "AVAILABLE" })).status, 200);
    await settleAll();
    assert.equal(opsOf("notification.createMany").length, 0, "lost claim");

    rawQueryImpl = async (q) => {
      if (q.sql.includes(`"notifiedAvailable" = true`)) throw new Error("db down (unit test)");
      return [];
    };
    reqRows = [reqRow({ id: "r1", requestedBy: owner.userId, status: "APPROVED" })];
    ops.length = 0;
    assert.equal((await doPatch(admin.token, "r1", { status: "AVAILABLE" })).status, 200);
    await settleAll();
    assert.equal(opsOf("notification.createMany").length, 0, "failed claim");
    assert.equal(reqRows[0].status, "AVAILABLE", "the mark itself stands");
  } finally {
    rawQueryImpl = async () => [];
  }
});
