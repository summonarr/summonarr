// Route-level unit tests for the media-request API (src/app/api/requests/route.ts):
//   POST /api/requests — create a request (the app's central chokepoint)
//   GET  /api/requests — the paged/scoped request list
//
// Guardrail-23 angle here is the OTHER sanctioned pattern (vs. the votes
// route's outside-the-tx gate): the request insert runs inside a Serializable
// $transaction where the unique-violating create is the tx's LAST op, so a
// concurrent duplicate's P2002 PROPAGATES out of the transaction and the outer
// catch maps it to 409 "Already requested" — nothing after the throw runs
// in-tx, no side effect (SSE, vote-clear, admin notify) fires for the loser,
// and the response is never a phantom 201. Also pinned: the P2034
// write-conflict retry around the same tx (runWithSerializableRetry — a quota
// race retries into a clean 201 instead of a 500), and the in-tx quota
// re-check that turns a concurrent over-quota create into 429 with no row.
//
// The rest of the surface pinned here:
//   - authentication (401 before any business read) and the GET visibility
//     scope: MANAGE_REQUESTS holders see every request (relation include),
//     everyone else only their own (narrow select), plus statusCounts;
//   - the gates in front of the insert: Discord-link requirement, the
//     Setting-driven per-user rate limit, guardrail-30 body caps, field/token
//     validation, blacklist, and the parental content-rating cap;
//   - multi-instance resolution (guardrail 32): explicit `arrInstance` slug
//     validated against the registry (unknown → 400, unconfigured → 400,
//     ungranted-but-explicit → hard 403), the legacy `is4k:true` shorthand
//     mapping to the "4k" instance (whose skipLibraryCheck ignores the shared
//     library), and `routeMediaToSlug` auto-routing — an anime-genre TMDB
//     payload (genre 16 + ja, served from the seeded details cache with ZERO
//     wire fetches) lands on the granted anime instance and falls back to the
//     default for a user without the grant (auto-route never 403s);
//   - quota: the pre-check 429 (per-user override window label) and the in-tx
//     re-check race path;
//   - dedupe semantics: PENDING duplicate → 409, permanently-declined → 403,
//     a plain DECLINED row is CAS-deleted (status+permanentlyDeclined predicate)
//     and re-requested fresh;
//   - the already-available short-circuit (library hit → 200, no row);
//   - branch behavior: auto-approve creates APPROVED with the 90s
//     pendingNotifyAt backstop and, on an ARR push failure, CAS-rolls back to
//     PENDING (status-guarded updateMany) with a corrective SSE and a 201
//     PENDING body; mirror-approved copies a greenlit row's status (AVAILABLE
//     gains availableAt) and never alerts admins; the plain pending branch
//     emits SSE, clears the caller's contradictory deletion vote, and enqueues
//     the admin notify fan-out via after() only when no earlier pending peer
//     exists (notify channel INTERNALS are owned by their own test files — here
//     the unconfigured channels must short-circuit before any network).
//
// Harness: withAuth-wrapped handlers invoked as real route functions with a
// NextRequest + REAL signed session JWT over in-memory authSession/user stubs
// (tests/api-auth.test.mts idiom); maintenanceGuard's cookies() and the notify
// after() run inside a synthetic work/request async-storage scope whose work
// store records after() tasks (tests/maintenance.test.mts idiom, extended);
// $transaction is a recording stub with tx-tagged ops (tests/
// discord-merge.test.mts idiom); dns.lookup is stubbed and globalThis.fetch is
// a recording thrower — every test asserts its wire budget (a fetch is EXPECTED
// only on the quality-profile 502 path, where the throw IS the scripted outage,
// and in the auto-approve push-outcome tests, which script the arr via scriptArr).
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { AsyncLocalStorage } from "node:async_hooks";
import dns from "node:dns/promises";

// Next's async-local-storage shim captures globalThis.AsyncLocalStorage at
// module load — assign it BEFORE anything pulls in next/*.
(globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage = AsyncLocalStorage;

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32); // prisma.ts pulls in token-crypto
process.env.NEXTAUTH_SECRET = "requests-route-test-secret-0123456789abcdef"; // session JWT + request token HMAC
process.env.AUTH_URL = "http://localhost:3000"; // insecure context → unprefixed cookie name
process.env.TRUST_PROXY = "true"; // silence rate-limit's module-load warning
process.env.TMDB_READ_TOKEN = "test-tmdb-read-token"; // tmdb.ts reads it at call time
(process.env as Record<string, string | undefined>).NODE_ENV = "test";

// ── DNS stub (tests/tmdb.test.mts pattern) — safe-fetch resolves the admin-
// configured ARR host before fetching; no real lookup may leave the process.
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

// ── recording fetch: every wire attempt is logged, none succeeds ────────────
const fetchCalls: URL[] = [];
let fetchImpl: (url: URL) => Response | Promise<Response> = () => {
  throw new Error("unexpected fetch — this test's flow must be satisfied from stubs/caches");
};
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = new URL(String(input));
  fetchCalls.push(url);
  return fetchImpl(url);
}) as typeof fetch;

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
// These suites script a dead arr and assert ONE attempt: no retry backoff.
(await import("../src/lib/arr.ts")).arrReadRetry.delaysMs = [];
const { shadowPrismaModel, shadowPrismaClientMethod } = await import("./_helpers.mts");
const { Prisma } = await import("@/generated/prisma");
const { signSessionJwt } = await import("../src/lib/session-jwt.ts");
const { getSessionCookieName } = await import("../src/lib/session-cookie.ts");
const { generateRequestToken } = await import("../src/lib/request-token.ts");
const { invalidateFeatureFlagCache } = await import("../src/lib/features.ts");
const { invalidateBlacklistCache } = await import("../src/lib/blacklist.ts");
const { Permission } = await import("../src/lib/permissions.ts");
const { sseEmitter } = await import("../src/lib/sse-emitter.ts");

// ── recorded SSE events ─────────────────────────────────────────────────────
const sseEvents: Array<Record<string, unknown>> = [];
sseEmitter.on("event", (e: Record<string, unknown>) => { sseEvents.push(e); });

// ── recording op log (business models only) ─────────────────────────────────
type Op = { op: string; args?: unknown; inTx: boolean };
const ops: Op[] = [];
let txDepth = 0;
let txCalls = 0;
const rec = (op: string, args?: unknown) => { ops.push({ op, args, inTx: txDepth > 0 }); };
function opsOf(name: string): Op[] {
  return ops.filter((o) => o.op === name);
}

// ── auth fixture + the route's own user read (one shared user table) ────────
type DbUser = {
  role: string;
  permissions: bigint;
  mediaServer: string | null;
  sessionsRevokedAt: Date | null;
  passwordChangedAt: Date | null;
  deactivatedAt: Date | null;
  email: string | null;
  notificationEmail: string | null;
  // POST /api/requests selects these off the same row:
  discordId: string | null;
  movieQuotaLimit: number | null;
  movieQuotaDays: number | null;
  tvQuotaLimit: number | null;
  tvQuotaDays: number | null;
  maxContentRating: string | null;
  instanceGrants: unknown;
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
  update: async () => ({}),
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
async function mintSession(opts: {
  role?: string;
  permissions?: string;
  discordId?: string | null;
  movieQuotaLimit?: number | null;
  movieQuotaDays?: number | null;
  maxContentRating?: string | null;
  instanceGrants?: unknown;
} = {}): Promise<{ userId: string; token: string }> {
  seq++;
  const userId = `requester-${seq}`;
  const sessionId = `sess-${seq}`;
  const permissions = opts.permissions ?? "0"; // unseeded ⇒ USER preset (base requester)
  usersById.set(userId, {
    role: opts.role ?? "USER",
    permissions: BigInt(permissions),
    mediaServer: null,
    sessionsRevokedAt: null,
    passwordChangedAt: null,
    deactivatedAt: null,
    email: `requester-${seq}@example.com`,
    notificationEmail: null,
    discordId: opts.discordId ?? null,
    movieQuotaLimit: opts.movieQuotaLimit ?? null,
    movieQuotaDays: opts.movieQuotaDays ?? null,
    tvQuotaLimit: null,
    tvQuotaDays: null,
    maxContentRating: opts.maxContentRating ?? null,
    instanceGrants: opts.instanceGrants ?? null,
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

// ── Setting stub (registry, connections, quota, rate limit, notify config) ──
const settings = new Map<string, string>();
// Setting reads, recorded by shape — the instance-resolution query-count pin
// (review 2026-09 f56) reads these; everything else ignores them.
const settingReads: Array<{ op: "findUnique"; key: string } | { op: "findMany"; keys: string[] }> = [];
shadowPrismaModel(prisma, "setting", {
  findUnique: async (args: { where: { key: string } }) => {
    settingReads.push({ op: "findUnique", key: args.where.key });
    const v = settings.get(args.where.key);
    return v === undefined ? null : { key: args.where.key, value: v };
  },
  findMany: async (args: { where: { key: { in: string[] } } }) => {
    settingReads.push({ op: "findMany", keys: [...args.where.key.in] });
    return args.where.key.in
      .filter((k) => settings.has(k))
      .map((k) => ({ key: k, value: settings.get(k) }));
  },
});

function seedAnimeInstance(opts: { configured?: boolean } = {}): void {
  settings.set(
    "arrRadarrInstances",
    JSON.stringify([
      {
        slug: "anime",
        name: "Anime",
        restricted: true,
        serverAll: false,
        skipLibraryCheck: false,
        autoRoute: { animeOnly: true },
      },
    ]),
  );
  if (opts.configured !== false) {
    settings.set("radarrAnimeUrl", "http://radarr-anime.example.com:7878");
    settings.set("radarrAnimeApiKey", "anime-api-key");
  }
}
function seedFourKInstance(): void {
  settings.set("radarr4kUrl", "http://radarr-4k.example.com:7878");
  settings.set("radarr4kApiKey", "4k-api-key");
}

// ── mediaRequest stub — the tx create/count are per-test scriptable ─────────
let reqSeq = 0;
function defaultCreate(args: { data: Record<string, unknown> }): Record<string, unknown> {
  return {
    id: `req-${++reqSeq}`,
    createdAt: new Date(),
    updatedAt: new Date(),
    status: "PENDING",
    note: null,
    qualityProfileId: null,
    availableAt: null,
    pendingNotifyAt: null,
    tvdbId: null,
    permanentlyDeclined: false,
    ...args.data,
  };
}
let createImpls: Array<(args: { data: Record<string, unknown> }) => Record<string, unknown>> = [];
let requestCounts: number[] = []; // shifted per mediaRequest.count call
let existingRow: Record<string, unknown> | null = null; // the caller's own prior request
// The caller's permanently declined request for this title on ANOTHER instance.
let otherInstanceBan: { id: string; arrInstance: string } | null = null;
let greenlitRow: { status: string; cleanedUpAt?: Date | null } | null = null; // any APPROVED/AVAILABLE peer
let earlierPendingRow: { id: string } | null = null; // a pending peer (notify dedupe)
// Scripted answers for successive PENDING-peer reads (shifted per read); empty ⇒
// earlierPendingRow. Lets a P2034 retry see a peer its first attempt did not.
let pendingPeerAnswers: Array<{ id: string } | null> = [];
let updateManyImpl: (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => Promise<{ count: number }> =
  async () => ({ count: 1 });
let listRows: Array<Record<string, unknown>> = [];
let statusGroups: Array<{ status: string; _count: { status: number } }> = [];
// What a request must still be for a re-request to replace it: an ordinary
// decline, or an AVAILABLE one whose title an admin removed (guardrail 14b).
const REPLACEABLE = {
  permanentlyDeclined: false,
  OR: [{ status: "DECLINED" }, { status: "AVAILABLE", cleanedUpAt: { not: null } }],
};
const mediaRequestModel = {
  findFirst: async (args: { where: Record<string, unknown> }) => {
    rec("mediaRequest.findFirst", args);
    const w = args.where ?? {};
    // The cross-instance permanent-decline check, honouring its arrInstance scope
    // (`{ not: "4k" }` for a non-4K target, absent for a 4K one).
    if (w.permanentlyDeclined === true) {
      const scope = w.arrInstance as { not?: string } | undefined;
      const inScope = (row: { arrInstance?: unknown }) => !scope || row.arrInstance !== scope.not;
      if (otherInstanceBan && inScope(otherInstanceBan)) return otherInstanceBan;
      return existingRow?.permanentlyDeclined === true && inScope(existingRow) ? existingRow : null;
    }
    if ("requestedBy" in w) return existingRow; // the pre-tx duplicate check
    if (w.status && typeof w.status === "object" && "in" in (w.status as object)) {
      // A lookup carrying `cleanedUpAt: null` never sees a stamped (removed) peer.
      if (w.cleanedUpAt === null && greenlitRow?.cleanedUpAt) return null;
      // Honour the queried status list, like the real lookup.
      const wanted = (w.status as { in: string[] }).in;
      return greenlitRow && wanted.includes(greenlitRow.status) ? greenlitRow : null;
    }
    // The pending peer: read inside the create tx for a pending request, after the
    // commit (with the earlier-than ordering) for a rolled-back auto-approve.
    if (w.status === "PENDING") return pendingPeerAnswers.length > 0 ? pendingPeerAnswers.shift()! : earlierPendingRow;
    return null;
  },
  count: async (args: unknown) => {
    rec("mediaRequest.count", args);
    return requestCounts.shift() ?? 0;
  },
  create: async (args: { data: Record<string, unknown> }) => {
    rec("mediaRequest.create", args);
    const impl = createImpls.shift() ?? defaultCreate;
    return impl(args);
  },
  deleteMany: async (args: unknown) => {
    rec("mediaRequest.deleteMany", args);
    return { count: staleDeleteCount };
  },
  updateMany: async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
    rec("mediaRequest.updateMany", args);
    return updateManyImpl(args);
  },
  update: async (args: unknown) => {
    rec("mediaRequest.update", args);
    return {};
  },
  findMany: async (args: unknown) => {
    rec("mediaRequest.findMany", args);
    return listRows;
  },
  groupBy: async (args: unknown) => {
    rec("mediaRequest.groupBy", args);
    return statusGroups;
  },
};
shadowPrismaModel(prisma, "mediaRequest", mediaRequestModel);

// The comment thread of the stale DECLINED row a re-request replaces (oldest
// first). findMany answers it the way the real query is written: newest first,
// capped by `take`.
type ThreadRow = { id: string; createdAt: Date; authorId: string; body: string; fromAdmin: boolean };
let staleThread: ThreadRow[] = [];
let staleDeleteCount = 1; // what the stale row's CAS deleteMany reports
const requestCommentModel = {
  findMany: async (args: { take?: number }) => {
    rec("requestComment.findMany", args);
    const newestFirst = [...staleThread].reverse();
    return args.take === undefined ? newestFirst : newestFirst.slice(0, args.take);
  },
  createMany: async (args: { data: unknown[] }) => {
    rec("requestComment.createMany", args);
    return { count: args.data.length };
  },
};

// resolveMediaMeta prefers the pre-warmed TmdbMediaCore row — serving it from
// the stub keeps TMDB entirely off the wire (its live shape is owned by
// tests/request-meta.test.mts).
let metaRow: { title: string; posterPath: string | null; releaseYear: string } | null = {
  title: "The Matrix",
  posterPath: "/matrix.jpg",
  releaseYear: "1999",
};
shadowPrismaModel(prisma, "tmdbMediaCore", {
  findUnique: async () => metaRow,
});

// The details cache backs auto-routing metadata and the certification read.
// Seeded blobs carry every lazy-upgrade trigger field (null, not undefined) so
// getMovieDetails serves the row with zero fetches and zero rewrites.
type CacheRow = { key: string; data: string; cachedAt: Date; expiresAt: Date };
const detailsRows = new Map<string, CacheRow>();
const detailsReads: string[] = [];
shadowPrismaModel(prisma, "tmdbCache", {
  findUnique: async (args: { where: { key: string } }) => {
    detailsReads.push(args.where.key);
    return detailsRows.get(args.where.key) ?? null;
  },
  upsert: async (args: { where: { key: string } }) => args,
  deleteMany: async () => ({ count: 0 }),
  delete: async (args: { where: { key: string } }) => args,
});
function seedMovieDetails(tmdbId: number, over: Record<string, unknown> = {}): void {
  const media = {
    id: tmdbId,
    mediaType: "movie",
    title: "Ghost in the Shell",
    posterPath: "/gits.jpg",
    releaseYear: "1995",
    releaseDate: "1995-11-18",
    originalLanguage: "en",
    genreList: [{ id: 878, name: "Science Fiction" }],
    imdbRating: null,
    rtAudienceScore: null,
    traktRating: null,
    mdblistScore: null,
    letterboxdRating: null,
    malRating: null,
    rogerEbertRating: null,
    digitalReleaseDate: null,
    physicalReleaseDate: null,
    ...over,
  };
  detailsRows.set(`movie:${tmdbId}:details`, {
    key: `movie:${tmdbId}:details`,
    data: JSON.stringify(media),
    cachedAt: new Date(Date.now() - 1_000),
    expiresAt: new Date(Date.now() + 3_600_000),
  });
}

let blacklistRows: Array<{ tmdbId: number; mediaType: string }> = [];
shadowPrismaModel(prisma, "blacklistItem", {
  findMany: async () => blacklistRows,
});

let plexHas = false;
let jellyfinHas = false;
let radarrHas = false; // the instance's *arr-available cache holds the title
shadowPrismaModel(prisma, "plexLibraryItem", {
  findFirst: async (args: { where: { serverInstance?: { in: string[] } } }) => {
    rec("plexLibraryItem.findFirst", args);
    if (args.where.serverInstance?.in.length === 0) return null;
    return plexHas ? { tmdbId: 603, mediaType: "MOVIE" } : null;
  },
});
shadowPrismaModel(prisma, "jellyfinLibraryItem", {
  findFirst: async (args: { where: { serverInstance?: { in: string[] } } }) => {
    rec("jellyfinLibraryItem.findFirst", args);
    if (args.where.serverInstance?.in.length === 0) return null;
    return jellyfinHas ? { tmdbId: 603, mediaType: "MOVIE" } : null;
  },
});
shadowPrismaModel(prisma, "radarrAvailableItem", {
  findUnique: async (args: unknown) => {
    rec("radarrAvailableItem.findUnique", args);
    return radarrHas ? { tmdbId: 603, arrInstance: "" } : null;
  },
});
shadowPrismaModel(prisma, "sonarrAvailableItem", {
  findUnique: async () => null,
});
// LAZY thenable, mirroring a real PrismaPromise: the query is dispatched only once
// a continuation is attached, so a detached delete that nothing awaits (which
// never runs in production) records nothing here. The vote clear runs in its own
// small transaction with the threshold re-arm (request-create.ts).
const deletionVoteModel = {
  deleteMany: (args: unknown) => {
    const run = async (): Promise<{ count: number }> => {
      rec("deletionVote.deleteMany", args);
      return { count: 0 };
    };
    return {
      then: (onOk?: unknown, onErr?: unknown) => run().then(onOk as never, onErr as never),
      catch: (onErr?: unknown) => run().catch(onErr as never),
      finally: (onDone?: unknown) => run().finally(onDone as never),
    };
  },
};
shadowPrismaModel(prisma, "deletionVote", deletionVoteModel);
// The pending-branch notify fan-out reads push subscriptions; empty ⇒ the push
// channel short-circuits (channel internals are owned by tests/push.test.mts).
shadowPrismaModel(prisma, "pushSubscription", {
  findMany: async () => [],
});

// $transaction stub: callback form (the request insert) tags ops inTx and
// PROPAGATES the callback's rejection — the abort semantics the route's outer
// catch depends on. Array form covers any batched shape.
const txObj = { mediaRequest: mediaRequestModel, requestComment: requestCommentModel, deletionVote: deletionVoteModel };
// Serializable aborts at COMMIT for this many transactions (Postgres SSI often
// reports the read/write cycle there, after the callback has run to the end).
let commitFailures = 0;
shadowPrismaClientMethod(prisma, "$transaction", async (arg: unknown) => {
  txCalls++;
  if (Array.isArray(arg)) return Promise.all(arg);
  txDepth++;
  const firstOp = ops.length;
  let result: unknown;
  try {
    result = await (arg as (tx: typeof txObj) => Promise<unknown>)(txObj);
  } finally {
    txDepth--;
    // The detached deletion-vote clear is its own transaction; `txCalls`
    // counts the request insert's attempts only.
    const own = ops.slice(firstOp);
    if (own.length > 0 && own.every((o) => o.op.startsWith("deletionVote."))) txCalls--;
  }
  if (commitFailures > 0) {
    commitFailures--;
    throw prismaKnownError("P2034");
  }
  return result;
});

// Routes under test (imported AFTER every stub is in place).
const { GET: listRequests, POST: postRequest } = await import("../src/app/api/requests/route.ts");

// ── synthetic request scope with a recording afterContext ───────────────────
const afterTasks: Array<() => Promise<unknown>> = [];
function inScope<T>(fn: () => Promise<T>): Promise<T> {
  const workStore = {
    route: "/requests-route.test",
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

function requestsReq(token: string | null, init: { method: string; body?: string; query?: string }): InstanceType<typeof NextRequest> {
  return new NextRequest(`http://localhost:3000/api/requests${init.query ?? ""}`, {
    method: init.method,
    headers: {
      ...(token ? { cookie: `${COOKIE}=${token}` } : {}),
      "content-type": "application/json",
    },
    ...(init.body !== undefined ? { body: init.body } : {}),
  });
}

async function post(token: string | null, body: unknown, rawBody?: string): Promise<Response> {
  const req = requestsReq(token, { method: "POST", body: rawBody ?? JSON.stringify(body) });
  return inScope(() => postRequest(req, undefined));
}

async function list(token: string, query = ""): Promise<Response> {
  return inScope(() => listRequests(requestsReq(token, { method: "GET", query }), undefined));
}

// A well-formed request body with a genuine HMAC token for this user.
function requestBody(userId: string, over: Record<string, unknown> = {}): Record<string, unknown> {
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

const createdData = (i = 0): Record<string, unknown> =>
  (opsOf("mediaRequest.create")[i].args as { data: Record<string, unknown> }).data;

beforeEach(() => {
  ops.length = 0;
  txCalls = 0;
  txDepth = 0;
  afterTasks.length = 0;
  sseEvents.length = 0;
  fetchCalls.length = 0;
  warns.length = 0;
  errors.length = 0;
  settings.clear();
  settingReads.length = 0;
  createImpls = [];
  requestCounts = [];
  existingRow = null;
  otherInstanceBan = null;
  staleThread = [];
  staleDeleteCount = 1;
  greenlitRow = null;
  earlierPendingRow = null;
  pendingPeerAnswers = [];
  commitFailures = 0;
  updateManyImpl = async () => ({ count: 1 });
  listRows = [];
  statusGroups = [];
  metaRow = { title: "The Matrix", posterPath: "/matrix.jpg", releaseYear: "1999" };
  detailsRows.clear();
  detailsReads.length = 0;
  blacklistRows = [];
  plexHas = false;
  jellyfinHas = false;
  radarrHas = false;
  invalidateFeatureFlagCache();
  invalidateBlacklistCache(); // 30s memo would otherwise leak a prior test's block
  fetchImpl = () => {
    throw new Error("unexpected fetch — this test's flow must be satisfied from stubs/caches");
  };
});

// ── auth + GET scope ────────────────────────────────────────────────────────

test("POST without a session → 401 Unauthorized; the handler body never runs", async () => {
  const res = await post(null, { tmdbId: 603, mediaType: "MOVIE" });
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: "Unauthorized" });
  assert.equal(ops.length, 0);
});

test("GET scopes a plain USER to their own requests (narrow select) while MANAGE_REQUESTS sees everything (relation include), and maps statusCounts", async () => {
  listRows = [{ id: "req-1", title: "The Matrix", status: "PENDING" }];
  statusGroups = [
    { status: "PENDING", _count: { status: 2 } },
    { status: "APPROVED", _count: { status: 1 } },
  ];

  const user = await mintSession();
  const own = await list(user.token, "?status=PENDING&q=matrix");
  assert.equal(own.status, 200);
  const ownBody = (await own.json()) as { statusCounts: unknown; total: number; pageSize: number };
  assert.deepEqual(ownBody.statusCounts, { PENDING: 2, APPROVED: 1 });
  assert.equal(ownBody.pageSize, 20);
  const ownArgs = opsOf("mediaRequest.findMany")[0].args as {
    where: Record<string, unknown>;
    select?: unknown;
    include?: unknown;
  };
  assert.equal(ownArgs.where.requestedBy, user.userId, "a plain user must only see their own rows");
  assert.equal(ownArgs.where.status, "PENDING");
  assert.deepEqual(ownArgs.where.title, { contains: "matrix", mode: "insensitive" });
  assert.ok(ownArgs.select, "the non-manager path uses the narrow select");
  assert.equal(ownArgs.include, undefined);
  // The chip counts honor q but ignore the selected status filter.
  const groupArgs = opsOf("mediaRequest.groupBy")[0].args as { where: Record<string, unknown> };
  assert.equal(groupArgs.where.status, undefined);

  ops.length = 0;
  const manager = await mintSession({ permissions: String(Permission.MANAGE_REQUESTS) });
  const all = await list(manager.token);
  assert.equal(all.status, 200);
  const allArgs = opsOf("mediaRequest.findMany")[0].args as {
    where: Record<string, unknown>;
    include?: unknown;
  };
  assert.equal(allArgs.where.requestedBy, undefined, "MANAGE_REQUESTS must see every user's requests");
  assert.ok(allArgs.include, "the manager path includes the requesting user relation");
});

test("GET is rate-limited per user: the 61st list read in a minute is a 429 with Retry-After that reads nothing", async () => {
  const { token } = await mintSession();
  for (let i = 0; i < 60; i++) assert.equal((await list(token)).status, 200, `read ${i + 1}`);
  ops.length = 0;
  const limited = await list(token);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "60");
  assert.equal(opsOf("mediaRequest.findMany").length, 0);
  // Another caller's budget is their own.
  assert.equal((await list((await mintSession()).token)).status, 200);
});

// ── pre-body gates ──────────────────────────────────────────────────────────

test("the site-wide Discord-link requirement blocks unlinked users with 403 and passes linked ones through", async () => {
  settings.set("discordRequireLinkedAccountSite", "true");

  const unlinked = await mintSession();
  const blocked = await post(unlinked.token, requestBody(unlinked.userId));
  assert.equal(blocked.status, 403);
  assert.deepEqual(await blocked.json(), {
    error: "You must link your Discord account before making requests",
  });

  const linked = await mintSession({ discordId: "123456789012345678" });
  const through = await post(linked.token, {});
  assert.equal(through.status, 400, "a linked user reaches ordinary body validation");
});

test("the Setting-driven request rate limit 429s past the cap with Retry-After", async () => {
  settings.set("rateLimitRequests", "1");
  const { token } = await mintSession();
  const first = await post(token, {});
  assert.equal(first.status, 400, "the first call consumes the bucket and fails validation instead");
  const second = await post(token, {});
  assert.equal(second.status, 429);
  assert.equal(second.headers.get("retry-after"), "60");
  assert.deepEqual(await second.json(), { error: "Too many requests — try again later" });
});

test("body handling: oversized → 413 (64 KB cap), malformed → 400, missing ids → 400, missing/non-string token → 403, over-long note → 400", async () => {
  const { userId, token } = await mintSession();

  const oversized = await post(token, null, JSON.stringify({ note: "x".repeat(70_000) }));
  assert.equal(oversized.status, 413);
  assert.deepEqual(await oversized.json(), { error: "Request body too large (max 64KB)" });

  const malformed = await post(token, null, "{not json");
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { error: "Invalid request body" });

  const missing = await post(token, {});
  assert.deepEqual(await missing.json(), { error: "tmdbId and mediaType are required" });

  const tokenless = await post(token, { tmdbId: 603, mediaType: "MOVIE" });
  assert.equal(tokenless.status, 403);
  assert.deepEqual(await tokenless.json(), { error: "Invalid or expired request token" });

  // A TRUTHY non-string token is the case the old `!_token` guard missed:
  // verifyRequestToken → Buffer.from(a, "hex") throws ERR_INVALID_ARG_TYPE, which
  // escaped the handler as a 500. It must land on the same 403 as a bad string.
  for (const bad of [123, {}, true] as const) {
    const res = await post(token, { tmdbId: 603, mediaType: "MOVIE", _token: bad });
    assert.equal(res.status, 403, `non-string _token ${JSON.stringify(bad)} must 403, not 500`);
    assert.deepEqual(await res.json(), { error: "Invalid or expired request token" });
  }

  const longNote = await post(token, requestBody(userId, { note: "n".repeat(501) }));
  assert.equal(longNote.status, 400);
  assert.deepEqual(await longNote.json(), { error: "note must be a string under 500 characters" });
  assert.equal(opsOf("mediaRequest.create").length, 0);
});

// ── instance resolution (guardrail 32) ──────────────────────────────────────

test("an unknown instance slug → 400 for a request manager, and a registered-but-unconfigured named instance → 400 for a granted requester", async () => {
  const a = await mintSession({ permissions: String(Permission.REQUEST | Permission.MANAGE_REQUESTS) });
  const unknown = await post(a.token, requestBody(a.userId, { arrInstance: "plex9000" }));
  assert.equal(unknown.status, 400);
  assert.deepEqual(await unknown.json(), { error: "That instance isn't available for requests" });

  seedAnimeInstance({ configured: false });
  const b = await mintSession({ instanceGrants: { anime: { request: true } } });
  const unconfigured = await post(b.token, requestBody(b.userId, { arrInstance: "anime" }));
  assert.equal(unconfigured.status, 400);
  assert.deepEqual(await unconfigured.json(), {
    error: 'Requests to "Anime" aren\'t available — that instance isn\'t configured',
  });
  assert.equal(opsOf("mediaRequest.create").length, 0);
});

test("a plain requester can't tell an unknown slug from a restricted or unconfigured instance they hold no grant for: the same 403, no name", async () => {
  // 400 for "exists but unavailable" against 403 for "not granted" let any
  // signed-in user map the restricted instances and read an unconfigured one's
  // display name.
  seedAnimeInstance({ configured: false });
  const u = await mintSession();
  const answers = [];
  for (const arrInstance of ["plex9000", "anime"]) {
    const res = await post(u.token, requestBody(u.userId, { arrInstance }));
    answers.push([res.status, await res.json()]);
  }
  seedAnimeInstance();
  const configured = await post(u.token, requestBody(u.userId, { arrInstance: "anime" }));
  answers.push([configured.status, await configured.json()]);
  const forbidden = [403, { error: "You don't have permission to request this" }];
  assert.deepEqual(answers, [forbidden, forbidden, forbidden]);
  assert.equal(opsOf("mediaRequest.create").length, 0);
});

test("an EXPLICITLY targeted restricted instance without a grant is a hard 403; with the per-user grant the request lands on that instance", async () => {
  seedAnimeInstance();

  const ungranted = await mintSession();
  const denied = await post(ungranted.token, requestBody(ungranted.userId, { arrInstance: "anime" }));
  assert.equal(denied.status, 403);
  assert.deepEqual(await denied.json(), { error: "You don't have permission to request this" });
  assert.equal(opsOf("mediaRequest.create").length, 0);

  const granted = await mintSession({ instanceGrants: { anime: { request: true } } });
  const res = await post(granted.token, requestBody(granted.userId, { arrInstance: "anime" }));
  assert.equal(res.status, 201);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.arrInstance, "anime");
  assert.equal(body.status, "PENDING");
  assert.equal(createdData().arrInstance, "anime");
  assert.equal(opsOf("mediaRequest.create")[0].inTx, true, "the insert runs inside the Serializable tx");
});

test("auto-routing: an anime-genre TMDB payload (cache-served, zero fetches) routes to the granted anime instance and FALLS BACK to the default without the grant — never a 403", async () => {
  seedAnimeInstance();
  seedMovieDetails(603, { genreList: [{ id: 16, name: "Animation" }], originalLanguage: "ja" });

  const granted = await mintSession({ instanceGrants: { anime: { request: true } } });
  const routed = await post(granted.token, requestBody(granted.userId)); // no arrInstance, no is4k
  assert.equal(routed.status, 201);
  assert.equal(((await routed.json()) as Record<string, unknown>).arrInstance, "anime");
  assert.equal(createdData().arrInstance, "anime");
  assert.equal(fetchCalls.length, 0, "routing metadata must come from the details cache, not the wire");

  ops.length = 0;
  const ungranted = await mintSession();
  const fallback = await post(ungranted.token, requestBody(ungranted.userId));
  assert.equal(fallback.status, 201, "a server-side routing decision must never block a base requester");
  assert.equal(((await fallback.json()) as Record<string, unknown>).arrInstance, "");
  assert.equal(createdData().arrInstance, "");
});

test("instance resolution is ONE registry read + ONE batched connection probe per request — auto-routed and explicit alike (no re-read, no per-slug re-probe)", async () => {
  seedAnimeInstance();
  seedMovieDetails(603, { genreList: [{ id: 16, name: "Animation" }], originalLanguage: "ja" });
  const granted = await mintSession({ instanceGrants: { anime: { request: true } } });
  settingReads.length = 0;
  const routed = await post(granted.token, requestBody(granted.userId));
  assert.equal(routed.status, 201);
  assert.equal(createdData().arrInstance, "anime");

  const registryReads = settingReads.filter((r) => r.op === "findUnique" && r.key === "arrRadarrInstances");
  assert.equal(registryReads.length, 1, "the registry row is read once per request, not once per helper");
  const animeProbes = settingReads.filter(
    (r) => r.op === "findMany" && r.keys.includes("radarrAnimeUrl") && r.keys.includes("radarrAnimeApiKey"),
  );
  // One batched probe over every instance's keys (default + 4k + anime); the
  // auto-routed slug was picked from that configured subset, so the per-slug
  // isInstanceConfigured re-probe must not run for it.
  assert.equal(animeProbes.length, 1, `anime connection keys probed ${animeProbes.length}×, expected once`);
  assert.ok(
    animeProbes[0].op === "findMany" && animeProbes[0].keys.includes("radarrUrl") && animeProbes[0].keys.includes("radarr4kUrl"),
    "the one probe is batched over every instance's keys",
  );

  // The explicit path shares the read: a registered-but-unconfigured slug is still
  // the "isn't configured" 400 (pinned above) without any per-slug re-probe.
  settings.clear();
  seedAnimeInstance({ configured: false });
  settingReads.length = 0;
  const explicit = await post(granted.token, requestBody(granted.userId, { arrInstance: "anime" }));
  assert.equal(explicit.status, 400);
  assert.equal(settingReads.filter((r) => r.op === "findUnique" && r.key === "arrRadarrInstances").length, 1);
  assert.equal(settingReads.filter((r) => r.op === "findMany" && r.keys.includes("radarrAnimeUrl")).length, 1);
});

test("auto-route fallback still enforces the BASE request permission — a request-revoked user can't bypass it by omitting the instance target", async () => {
  seedAnimeInstance();
  seedMovieDetails(603, { genreList: [{ id: 16, name: "Animation" }], originalLanguage: "ja" });

  // A user whose base REQUEST bit was cleared. permissions must be NON-ZERO or it's
  // the "unseeded ⇒ USER preset" sentinel (which restores REQUEST). MANAGE_ISSUES is a
  // non-request bit, so effectivePermissions() carries it authoritatively with no REQUEST.
  const revoked = await mintSession({ permissions: String(Permission.MANAGE_ISSUES) });
  ops.length = 0;
  // No arrInstance / is4k → auto-route. The anime instance denies (no grant AND no base
  // perm); the fallback to the DEFAULT instance must re-check the base permission rather
  // than silently create the request — otherwise omitting the target bypasses revocation.
  const res = await post(revoked.token, requestBody(revoked.userId));
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: "You don't have permission to request this" });
  assert.equal(ops.length, 0, "no MediaRequest row may be created for a request-revoked user");
});

test("the legacy is4k:true shorthand maps to the '4k' instance, skips the shared-library check, and gates on the REQUEST_4K bits", async () => {
  seedFourKInstance();
  plexHas = true; // in the shared library — must NOT suppress a 4K request

  const no4k = await mintSession(); // base requester without any 4K bit
  const denied = await post(no4k.token, requestBody(no4k.userId, { is4k: true }));
  assert.equal(denied.status, 403);
  assert.deepEqual(await denied.json(), { error: "You don't have permission to request this" });

  const with4k = await mintSession({ permissions: String(Permission.REQUEST | Permission.REQUEST_4K) });
  const res = await post(with4k.token, requestBody(with4k.userId, { is4k: true }));
  assert.equal(res.status, 201);
  assert.equal(((await res.json()) as Record<string, unknown>).arrInstance, "4k");
  assert.equal(createdData().arrInstance, "4k");
  assert.equal(
    opsOf("plexLibraryItem.findFirst").length,
    0,
    "skipLibraryCheck: a library copy at another quality must not block the 4K request",
  );
});

test("quality-profile override: gated on REQUEST_ADVANCED, integer-validated, rejected against an unconfigured instance, and an ARR outage maps to 502 — not 500", async () => {
  const plain = await mintSession();
  const noPerm = await post(plain.token, requestBody(plain.userId, { qualityProfileId: 3 }));
  assert.equal(noPerm.status, 403);
  assert.deepEqual(await noPerm.json(), { error: "You don't have permission to choose a quality profile" });

  const advanced = await mintSession({ permissions: String(Permission.REQUEST | Permission.REQUEST_ADVANCED) });
  const badId = await post(advanced.token, requestBody(advanced.userId, { qualityProfileId: 0 }));
  assert.equal(badId.status, 400);
  assert.deepEqual(await badId.json(), { error: "qualityProfileId must be a positive integer" });

  // Default instance with no ARR configured: listQualityProfiles returns null
  // → the picked id can't be validated → 400.
  const unvalidatable = await post(advanced.token, requestBody(advanced.userId, { qualityProfileId: 3 }));
  assert.equal(unvalidatable.status, 400);
  assert.deepEqual(await unvalidatable.json(), { error: "Invalid quality profile for this request" });

  // A CONFIGURED instance whose ARR is down: the profile fetch failure maps to
  // a clean 502 (the scripted fetch throw IS the outage).
  seedFourKInstance();
  const adv4k = await mintSession({
    permissions: String(Permission.REQUEST | Permission.REQUEST_4K | Permission.REQUEST_ADVANCED),
  });
  const outage = await post(adv4k.token, requestBody(adv4k.userId, { is4k: true, qualityProfileId: 3 }));
  assert.equal(outage.status, 502);
  assert.deepEqual(await outage.json(), { error: "Could not connect to radarr" });
  assert.equal(fetchCalls.length, 1, "exactly the one profile fetch was attempted");
  assert.ok(errors.some((e) => e.includes("[requests] Failed to fetch radarr profiles")));
  assert.equal(opsOf("mediaRequest.create").length, 0);
});

// ── quota ───────────────────────────────────────────────────────────────────

test("the quota pre-check 429s an over-quota user with the per-user override's window label, before the transaction", async () => {
  const { userId, token } = await mintSession({ movieQuotaLimit: 1, movieQuotaDays: 3 });
  requestCounts = [1]; // already at the override limit
  const res = await post(token, requestBody(userId));
  assert.equal(res.status, 429);
  assert.deepEqual(await res.json(), {
    error: "You have reached your request quota of 1 per 3 days",
  });
  const countArgs = opsOf("mediaRequest.count")[0].args as { where: Record<string, unknown> };
  // quotaUsageWhere (guardrail 6g): what the user requested AND what they filed
  // for others on their behalf both count against their quota.
  assert.deepEqual(countArgs.where.OR, [{ requestedBy: userId }, { filedBy: userId }]);
  assert.equal(countArgs.where.mediaType, "MOVIE");
  assert.deepEqual(countArgs.where.status, { notIn: ["DECLINED"] }, "declined rows never consume quota");
  assert.equal(txCalls, 0);
  assert.equal(opsOf("mediaRequest.create").length, 0);
});

test("an over-quota user asking for a title already in a library is answered 200 { alreadyAvailable }, not 429", async () => {
  plexHas = true;
  const { userId, token } = await mintSession({ movieQuotaLimit: 1, movieQuotaDays: 3 });
  requestCounts = [1, 1]; // at the limit for both the pre-check and the in-tx re-check
  const res = await post(token, requestBody(userId));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { alreadyAvailable: true, tmdbId: 603, mediaType: "MOVIE", title: "The Matrix" });
  assert.equal(opsOf("mediaRequest.create").length, 0);
  assert.deepEqual(sseEvents, []);
});

test("the IN-TX quota re-check catches a concurrent race: pre-check passes, tx count is at the limit → 429 with no row created", async () => {
  settings.set("quotaLimit", "2");
  settings.set("quotaPeriod", "week");
  const { userId, token } = await mintSession();
  requestCounts = [0, 2]; // pre-check clean; a concurrent create filled the window before the tx count
  const res = await post(token, requestBody(userId));
  assert.equal(res.status, 429);
  assert.deepEqual(await res.json(), {
    error: "You have reached your request quota of 2 per week",
  });
  assert.equal(txCalls, 1, "QUOTA_EXCEEDED is not a write conflict — no serializable retry");
  assert.equal(opsOf("mediaRequest.count")[1].inTx, true, "the re-check must run inside the tx");
  assert.equal(opsOf("mediaRequest.create").length, 0);
  assert.deepEqual(sseEvents, []);
});

// ── the tx create: guardrail-23 propagate pattern + the P2034 retry ─────────

test("a concurrent duplicate's P2002 propagates out of the tx (the create is the LAST op) and maps to 409 with ZERO side effects", async () => {
  createImpls = [() => { throw prismaKnownError("P2002"); }];
  const { userId, token } = await mintSession();
  const res = await post(token, requestBody(userId));
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: "Already requested" });
  assert.equal(txCalls, 1, "P2002 is not retried — it must surface on the first attempt");
  // Guardrail 23: nothing may run after the throwing create, in-tx or out.
  assert.equal(ops[ops.length - 1].op, "mediaRequest.create");
  assert.deepEqual(sseEvents, [], "no SSE for a request that never committed");
  assert.equal(afterTasks.length, 0, "no admin notify for a request that never committed");
  assert.equal(opsOf("deletionVote.deleteMany").length, 0, "no vote-clear for a request that never committed");
});

test("a Serializable write conflict (P2034) is retried into a clean 201 — the whole tx re-runs once", async () => {
  createImpls = [() => { throw prismaKnownError("P2034"); }]; // attempt 1 aborts; attempt 2 falls back to the default create
  const { userId, token } = await mintSession();
  const res = await post(token, requestBody(userId));
  assert.equal(res.status, 201);
  assert.equal(txCalls, 2, "runWithSerializableRetry must re-run the transaction");
  assert.equal(opsOf("mediaRequest.create").length, 2);
  assert.equal(((await res.json()) as Record<string, unknown>).status, "PENDING");
});

// ── availability + duplicate semantics ──────────────────────────────────────

test("a title already in a library short-circuits with 200 { alreadyAvailable } and creates nothing", async () => {
  plexHas = true;
  const { userId, token } = await mintSession();
  const res = await post(token, requestBody(userId));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    alreadyAvailable: true,
    tmdbId: 603,
    mediaType: "MOVIE",
    title: "The Matrix",
  });
  assert.equal(opsOf("mediaRequest.create").length, 0);
  assert.deepEqual(sseEvents, []);
  assert.equal(afterTasks.length, 0);
});

test("a switched-off Plex or Jellyfin integration's leftover rows never answer already available", async () => {
  plexHas = true;
  jellyfinHas = true;
  settings.set("feature.integration.plex", "false");
  const a = await mintSession();
  assert.equal((await post(a.token, requestBody(a.userId))).status, 200, "Jellyfin is still on and holds it");
  const plexScope = (opsOf("plexLibraryItem.findFirst").at(-1)?.args as { where: { serverInstance: unknown } } | undefined)?.where.serverInstance;
  assert.deepEqual(plexScope, { in: [] });

  invalidateFeatureFlagCache();
  settings.set("feature.integration.jellyfin", "false");
  ops.length = 0;
  const b = await mintSession();
  assert.equal((await post(b.token, requestBody(b.userId))).status, 201);
  assert.deepEqual((opsOf("jellyfinLibraryItem.findFirst").at(-1)?.args as { where: { serverInstance: unknown } }).where.serverInstance, { in: [] });
});

test("a permanent decline on another non-4K instance refuses the title with the same 403", async () => {
  const a = await mintSession();
  otherInstanceBan = { id: "req-banned-anime", arrInstance: "anime" };
  const res = await post(a.token, requestBody(a.userId));
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: "This request has been permanently denied" });
  assert.equal(txCalls, 0, "a refused request never opens the tx");
  const ban = opsOf("mediaRequest.findFirst").map((o) => (o.args as { where: Record<string, unknown> }).where)
    .find((w) => w.permanentlyDeclined === true);
  assert.ok(ban, "the permanent-decline lookup ran");
  assert.deepEqual(ban.arrInstance, { not: "4k" }, "only a 4K decline is left out of a non-4K request's check");
  assert.equal(ban.requestedBy, a.userId);
});

test("a permanent decline on the 4K instance refuses only 4K: the default instance stays requestable", async () => {
  const a = await mintSession();
  otherInstanceBan = { id: "req-banned-4k", arrInstance: "4k" };
  const res = await post(a.token, requestBody(a.userId));
  assert.equal(res.status, 201, "a 4K-only decline does not refuse the title elsewhere");
});

test("a permanent decline on a non-4K instance refuses 4K too", async () => {
  seedFourKInstance();
  const a = await mintSession({ permissions: String(Permission.REQUEST | Permission.REQUEST_4K) });
  otherInstanceBan = { id: "req-banned-default", arrInstance: "" };
  const res = await post(a.token, requestBody(a.userId, { is4k: true }));
  assert.equal(res.status, 403);
  const ban = opsOf("mediaRequest.findFirst").map((o) => (o.args as { where: Record<string, unknown> }).where)
    .find((w) => w.permanentlyDeclined === true);
  assert.equal(ban && "arrInstance" in ban, false, "a 4K request is refused by a decline on any instance");
});

test("a live request on the instance answers 409 even when a decline elsewhere would refuse a new one", async () => {
  const a = await mintSession();
  existingRow = { id: "req-live", status: "PENDING", permanentlyDeclined: false };
  otherInstanceBan = { id: "req-banned-anime", arrInstance: "anime" };
  const res = await post(a.token, requestBody(a.userId));
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: "Already requested" });
});

test("duplicates: PENDING → 409; permanently declined → 403; a plain DECLINED row is CAS-deleted and re-requested fresh", async () => {
  const a = await mintSession();
  existingRow = { id: "req-old", status: "PENDING", permanentlyDeclined: false };
  const dup = await post(a.token, requestBody(a.userId));
  assert.equal(dup.status, 409);
  assert.deepEqual(await dup.json(), { error: "Already requested" });
  assert.equal(txCalls, 0, "a visible duplicate never opens the tx");

  const b = await mintSession();
  existingRow = { id: "req-banned", status: "DECLINED", permanentlyDeclined: true };
  const banned = await post(b.token, requestBody(b.userId));
  assert.equal(banned.status, 403);
  assert.deepEqual(await banned.json(), { error: "This request has been permanently denied" });

  ops.length = 0;
  const c = await mintSession();
  existingRow = { id: "req-declined", status: "DECLINED", permanentlyDeclined: false };
  const retried = await post(c.token, requestBody(c.userId));
  assert.equal(retried.status, 201, "an ordinary decline is not terminal — the user may re-request");
  // The stale-row delete is a CAS on status + permanentlyDeclined so a racing
  // re-approve or fresh permanent ban survives (deleteMany, never delete).
  assert.deepEqual((opsOf("mediaRequest.deleteMany")[0].args as { where: unknown }).where, {
    id: "req-declined",
    ...REPLACEABLE,
  });
  assert.equal(opsOf("mediaRequest.create").length, 1);
});

test("the owner of a request whose title an admin removed can request it again; one still available stays a 409", async () => {
  const a = await mintSession();
  existingRow = { id: "req-here", status: "AVAILABLE", permanentlyDeclined: false, cleanedUpAt: null };
  assert.equal((await post(a.token, requestBody(a.userId))).status, 409);

  ops.length = 0;
  const b = await mintSession();
  existingRow = { id: "req-removed", status: "AVAILABLE", permanentlyDeclined: false, cleanedUpAt: new Date("2026-10-01T00:00:00Z") };
  assert.equal((await post(b.token, requestBody(b.userId))).status, 201);
  assert.deepEqual((opsOf("mediaRequest.deleteMany")[0].args as { where: unknown }).where, { id: "req-removed", ...REPLACEABLE });
  const [created] = opsOf("mediaRequest.create");
  assert.equal((created.args as { data: { status?: string } }).data.status ?? "PENDING", "PENDING", "an admin decides again");
});

test("a re-request keeps the declined row's comment thread: read before the delete, written onto the new row, announced to nobody", async () => {
  const { userId, token } = await mintSession();
  existingRow = { id: "req-declined", status: "DECLINED", permanentlyDeclined: false };
  const t0 = new Date("2026-10-31T10:00:00.000Z");
  const t1 = new Date("2026-10-31T11:00:00.000Z");
  staleThread = [
    { id: "c-1", createdAt: t0, authorId: "u-admin", body: "Declined for now, request the 4K once it releases", fromAdmin: true },
    { id: "c-2", createdAt: t1, authorId: userId, body: "Will do", fromAdmin: false },
  ];
  const res = await post(token, requestBody(userId));
  assert.equal(res.status, 201);
  const newId = ((await res.json()) as { id: string }).id;

  // Order inside the one tx: thread read → CAS delete (cascade) → create → restore.
  const order = ops.filter((o) => o.inTx).map((o) => o.op);
  assert.deepEqual(
    order.filter((op) => /^(requestComment\.|mediaRequest\.(deleteMany|create)$)/.test(op)),
    ["requestComment.findMany", "mediaRequest.deleteMany", "mediaRequest.create", "requestComment.createMany"],
  );
  const read = opsOf("requestComment.findMany")[0].args as { where: unknown; take: number };
  assert.deepEqual(read.where, { requestId: "req-declined", request: REPLACEABLE });
  // The SAME comments, moved: ids, authors, bodies, fromAdmin and createdAt kept, oldest first.
  assert.deepEqual((opsOf("requestComment.createMany")[0].args as { data: unknown[] }).data, [
    { ...staleThread[0], requestId: newId },
    { ...staleThread[1], requestId: newId },
  ]);
  // Not new comments: no comment SSE (and the route has no comment audit/notify path).
  assert.deepEqual(sseEvents.map((e) => e.type), ["request:new"]);
});

test("a re-request whose CAS delete removed nothing carries no thread (the surviving row keeps it)", async () => {
  const { userId, token } = await mintSession();
  existingRow = { id: "req-declined", status: "DECLINED", permanentlyDeclined: false };
  staleThread = [{ id: "c-1", createdAt: new Date(), authorId: "u-admin", body: "no", fromAdmin: true }];
  staleDeleteCount = 0;
  const res = await post(token, requestBody(userId));
  assert.equal(res.status, 201, "the stub's create succeeds; on a real DB the surviving row makes it 409");
  assert.equal(opsOf("requestComment.createMany").length, 0);
});

test("a fresh request with no stale DECLINED row reads and writes no comments", async () => {
  const { userId, token } = await mintSession();
  const res = await post(token, requestBody(userId));
  assert.equal(res.status, 201);
  assert.equal(opsOf("requestComment.findMany").length + opsOf("requestComment.createMany").length, 0);
});

// ── branch behavior ─────────────────────────────────────────────────────────

test("auto-approve creates APPROVED with the 90s pendingNotifyAt backstop; a failed ARR push CAS-rolls back to PENDING with a corrective SSE and a 201 PENDING body", async () => {
  // AUTO_APPROVE on the (unconfigured) default instance: the create succeeds,
  // then addMovieToRadarr throws "not configured" — the documented outage shape.
  const { userId, token } = await mintSession({
    permissions: String(Permission.REQUEST | Permission.AUTO_APPROVE),
  });
  const before = Date.now();
  const res = await post(token, requestBody(userId));
  assert.equal(res.status, 201);

  const data = createdData();
  assert.equal(data.status, "APPROVED");
  assert.ok(data.approvedAt instanceof Date, "auto-approve is an approval — the watch grade reads approvedAt");
  const pendingNotifyAt = data.pendingNotifyAt as Date;
  assert.ok(pendingNotifyAt instanceof Date);
  const offset = pendingNotifyAt.getTime() - before;
  assert.ok(offset >= 80_000 && offset <= 100_000, `pendingNotifyAt must arm the ~90s backstop (got ${offset}ms)`);

  // The rollback is status-guarded (CAS) so a concurrent AVAILABLE flip could
  // never be clobbered back to PENDING.
  const rollback = opsOf("mediaRequest.updateMany")[0].args as { where: Record<string, unknown>; data: unknown };
  assert.equal(rollback.where.status, "APPROVED");
  // approvedAt is left alone: the approval was made, only the push failed.
  assert.deepEqual(rollback.data, { status: "PENDING", pendingNotifyAt: null });

  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.status, "PENDING", "the response must reflect the rolled-back state, not the stale APPROVED row");
  // Both rolled-back fields: the DB row's pendingNotifyAt is null after the CAS
  // rollback, so the body must not still carry the armed ~90s backstop (the
  // PATCH rollback in requests/[id] returns the same two-field correction).
  assert.equal(body.pendingNotifyAt, null, "a rolled-back body must not carry the armed pendingNotifyAt");
  assert.deepEqual(
    sseEvents.map((e) => e.type),
    ["request:new", "request:updated"],
    "the client that saw request:new must also see the corrective update",
  );
  assert.equal((sseEvents[1] as { status?: string }).status, "PENDING");
  assert.ok(errors.some((e) => e.includes("[arr] Auto-approve push failed")));
  // A SUCCESSFUL auto-approve fires no admin alert (nothing to review). This is the
  // ROLLBACK path though: the ARR push failed, the row is back to PENDING, and
  // `pendingNotifyAt` was cleared — so the orchestrator's overdue scan (which only
  // looks at rows with it set) will never surface it either. Without an admin alert
  // here the request is orphaned: the user got a 201 and nothing was created in
  // Radarr/Sonarr. The alert is the only thing that tells an admin it needs picking up.
  assert.equal(afterTasks.length, 1, "a rolled-back auto-approve must alert admins like any other PENDING request");
});

// A configured default Radarr/Sonarr whose lookups, root folders, profiles and
// tags answer, so the add itself is the only scripted outcome.
function scriptArr(add: (url: URL) => Response | Promise<Response>): void {
  settings.set("radarrUrl", "http://radarr.example.com:7878");
  settings.set("radarrApiKey", "radarr-key");
  settings.set("sonarrUrl", "http://sonarr.example.com:8989");
  settings.set("sonarrApiKey", "sonarr-key");
  const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "content-type": "application/json" } });
  fetchImpl = (url) => {
    const p = url.pathname;
    if (p.endsWith("/movie/lookup")) return json([{ tmdbId: 603, title: "The Matrix", year: 1999, images: [], titleSlug: "the-matrix", status: "released" }]);
    if (p.endsWith("/series/lookup")) return json([{ tmdbId: 1399, tvdbId: 4242, title: "Game of Thrones", year: 2011, images: [], titleSlug: "got", seasons: [], firstAired: "2011-04-17" }]);
    if (p.endsWith("/rootfolder")) return json([{ path: "/media" }]);
    if (p.endsWith("/qualityprofile")) return json([{ id: 1, name: "HD" }]);
    if (p.endsWith("/tag")) return json([{ id: 7, label: "x" }]);
    if (p.endsWith("/api/v3/movie") || p.endsWith("/api/v3/series")) return add(url);
    throw new Error(`unexpected fetch ${url.href}`);
  };
}

async function withDownloadCheckSpy<T>(fn: () => Promise<T>): Promise<{ result: T; queued: number }> {
  const { DOWNLOAD_CHECK_DELAY_MS } = await import("../src/lib/download-check.ts");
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

for (const [label, answer] of [
  ["a gateway 504", () => new Response("gateway timeout", { status: 504 })],
  ["a timeout", () => { throw Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }); }],
] as Array<[string, () => Response]>) {
  test(`an auto-approve push with no definite answer (${label}) stays APPROVED: no rollback, no admin alert, the download check still queued`, async () => {
    // Radarr may have added the title before the answer was lost. Rolled back to
    // PENDING, admins would review a request for a title already downloading; the
    // sync re-pushes an APPROVED title the arr doesn't hold instead.
    scriptArr(answer);
    const { userId, token } = await mintSession({ permissions: String(Permission.REQUEST | Permission.AUTO_APPROVE) });
    const { result: res, queued } = await withDownloadCheckSpy(() => post(token, requestBody(userId)));
    assert.equal(res.status, 201);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.status, "APPROVED");
    assert.ok(body.pendingNotifyAt, "the 90s backstop stays armed");
    assert.ok(fetchCalls.some((u) => u.pathname.endsWith("/api/v3/movie")), "fixture sanity: the add was sent");
    assert.equal(opsOf("mediaRequest.updateMany").length, 0, "no rollback write");
    assert.equal(afterTasks.length, 0, "nothing for admins to review");
    assert.deepEqual(sseEvents.map((e) => e.type), ["request:new"], "no corrective PENDING update");
    assert.equal(queued, 1, "the download check consumes the armed backstop");
    assert.ok(errors.some((e) => e.includes("[arr] Auto-approve push outcome unknown")));
  });
}

test("a Sonarr add with no definite answer stays APPROVED too (the series add marks itself sent)", async () => {
  scriptArr(() => new Response("gateway timeout", { status: 504 }));
  const { userId, token } = await mintSession({ permissions: String(Permission.REQUEST | Permission.AUTO_APPROVE) });
  const res = await post(token, requestBody(userId, { tmdbId: 1399, mediaType: "TV" }));
  assert.equal(res.status, 201);
  assert.equal(((await res.json()) as Record<string, unknown>).status, "APPROVED");
  assert.ok(fetchCalls.some((u) => u.pathname.endsWith("/api/v3/series")), "fixture sanity: the add was sent");
  assert.equal(opsOf("mediaRequest.updateMany").length, 0, "no rollback, and no tvdbId to stamp");
  assert.equal(afterTasks.length, 0);
});

test("a dark arr that refuses the connection before the add is sent still rolls back: nothing was added", async () => {
  // A network failure reads as an unknown outcome only once the add itself went
  // out; here the lookup never connected.
  scriptArr(() => new Response(null, { status: 201 }));
  const scripted = fetchImpl;
  fetchImpl = (url) => {
    if (url.pathname.endsWith("/movie/lookup")) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    return scripted(url);
  };
  const { userId, token } = await mintSession({ permissions: String(Permission.REQUEST | Permission.AUTO_APPROVE) });
  const res = await post(token, requestBody(userId));
  assert.equal(res.status, 201);
  assert.equal(((await res.json()) as Record<string, unknown>).status, "PENDING");
  assert.ok(!fetchCalls.some((u) => u.pathname.endsWith("/api/v3/movie")), "fixture sanity: no add was sent");
  assert.equal(opsOf("mediaRequest.updateMany").length, 1, "rolled back");
  assert.equal(afterTasks.length, 1);
});

test("an auto-approve push the arr definitely refused still rolls back to PENDING and alerts admins", async () => {
  scriptArr(() => new Response(JSON.stringify([{ errorMessage: "Invalid Path" }]), { status: 400 }));
  const { userId, token } = await mintSession({ permissions: String(Permission.REQUEST | Permission.AUTO_APPROVE) });
  const res = await post(token, requestBody(userId));
  assert.equal(res.status, 201);
  assert.equal(((await res.json()) as Record<string, unknown>).status, "PENDING");
  assert.equal(opsOf("mediaRequest.updateMany").length, 1);
  assert.equal(afterTasks.length, 1);
});

test("a failed rollback write never turns a committed auto-approve into a 500: logged, answered 201 with the row as it stands", async () => {
  updateManyImpl = async () => { throw new Error("P2024 pool timeout"); };
  const { userId, token } = await mintSession({ permissions: String(Permission.REQUEST | Permission.AUTO_APPROVE) });
  const res = await post(token, requestBody(userId)); // unconfigured default Radarr ⇒ a definite failure
  assert.equal(res.status, 201);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.status, "APPROVED", "the rollback never landed — the row is still APPROVED");
  assert.ok(errors.some((e) => e.includes("[requests] rollback to PENDING failed")));
  assert.deepEqual(sseEvents.map((e) => e.type), ["request:new"], "no corrective PENDING update for a row that did not move");
  assert.equal(afterTasks.length, 0, "a row that is not PENDING is not announced as one");
});

test("a failed earlier-pending read on the rollback path alerts the admins anyway, never a 500", async () => {
  const { userId, token } = await mintSession({ permissions: String(Permission.REQUEST | Permission.AUTO_APPROVE) });
  const orig = mediaRequestModel.findFirst;
  mediaRequestModel.findFirst = async (args: { where: Record<string, unknown> }) => {
    if (args.where?.id && typeof args.where.id === "object") throw new Error("P2024 pool timeout");
    return orig(args);
  };
  try {
    const res = await post(token, requestBody(userId));
    assert.equal(res.status, 201);
    assert.equal(((await res.json()) as Record<string, unknown>).status, "PENDING");
  } finally {
    mediaRequestModel.findFirst = orig;
  }
  assert.ok(errors.some((e) => e.includes("[requests] earlier-pending check failed")));
  assert.equal(afterTasks.length, 1, "a duplicate alert is cheaper than a lost one");
});

test("a failed tvdbId stamp after Sonarr accepted the series is logged: still 201 APPROVED, the download check still queued", async () => {
  scriptArr(() => new Response(JSON.stringify({ id: 1, tvdbId: 4242 }), { status: 201, headers: { "content-type": "application/json" } }));
  updateManyImpl = async (args) => {
    if ("tvdbId" in args.data) throw new Error("P2024 pool timeout");
    return { count: 1 };
  };
  const { userId, token } = await mintSession({ permissions: String(Permission.REQUEST | Permission.AUTO_APPROVE) });
  const { result: res, queued } = await withDownloadCheckSpy(() =>
    post(token, requestBody(userId, { tmdbId: 1399, mediaType: "TV" })));
  assert.equal(res.status, 201);
  assert.equal(((await res.json()) as Record<string, unknown>).status, "APPROVED");
  assert.ok(opsOf("mediaRequest.updateMany").some((o) => "tvdbId" in (o.args as { data: Record<string, unknown> }).data), "fixture sanity: the stamp was tried");
  assert.ok(errors.some((e) => e.includes("[requests] tvdbId stamp failed")));
  assert.equal(queued, 1, "the download check is still queued");
});

test("a greenlit peer is mirrored: APPROVED copies the status, AVAILABLE also stamps availableAt — and admins are never re-alerted", async () => {
  greenlitRow = { status: "APPROVED" };
  const a = await mintSession();
  const approved = await post(a.token, requestBody(a.userId));
  assert.equal(approved.status, 201);
  assert.equal(createdData().status, "APPROVED");
  assert.equal(createdData().availableAt, undefined);
  // The copy made no decision; the watch grade counts it through the peer's approval.
  assert.equal(createdData().approvedAt, undefined, "a copy records no approval of its own");
  assert.equal(afterTasks.length, 0, "nothing to review ⇒ no admin alert");
  assert.deepEqual(sseEvents.map((e) => e.type), ["request:new"]);

  ops.length = 0;
  sseEvents.length = 0;
  greenlitRow = { status: "AVAILABLE" };
  radarrHas = true; // the instance's *arr holds the file — available to this requester too
  const b = await mintSession();
  const available = await post(b.token, requestBody(b.userId));
  assert.equal(available.status, 201);
  assert.equal(createdData().status, "AVAILABLE");
  assert.ok(createdData().availableAt instanceof Date, "mirroring AVAILABLE must stamp availableAt");
  assert.equal(createdData().approvedAt, undefined, "a copy records no approval of its own");
});

test("an AVAILABLE peer with no *arr-available row is NOT a greenlight: the request goes PENDING and alerts admins", async () => {
  // The peer was marked AVAILABLE by the library pass — off a restricted server this
  // caller holds no grant for (guardrail 35), or off the HD copy of a 4K request —
  // with no admin ever approving it. No visible library copy (else alreadyAvailable),
  // no *arr-available row. Copied as APPROVED, the sync's re-push of APPROVED rows
  // the *arr lacks would download the title with no admin decision.
  greenlitRow = { status: "AVAILABLE" };
  radarrHas = false;
  const a = await mintSession();
  const res = await post(a.token, requestBody(a.userId));
  assert.equal(res.status, 201);
  const lookup = opsOf("mediaRequest.findFirst").map((o) => (o.args as { where: Record<string, unknown> }).where)
    .find((w) => w.status && typeof w.status === "object" && "in" in (w.status as object));
  assert.deepEqual((lookup?.status as { in: string[] }).in, ["APPROVED"], "without the arr row only an APPROVED peer is a greenlight");
  assert.equal(createdData().status, undefined, "the pending branch: the schema default, never a copied APPROVED");
  assert.equal(((await res.json()) as { status: string }).status, "PENDING");
  assert.equal(createdData().approvedAt, undefined);
  assert.equal(afterTasks.length, 1, "a request nobody approved goes to the admins for review");
});

test("a switched-off Radarr's leftover available row counts for nothing: an AVAILABLE peer is not mirrored, an auto-approver is not told 'already available'", async () => {
  settings.set("feature.integration.radarr", "false");
  radarrHas = true;
  greenlitRow = { status: "AVAILABLE" };
  const a = await mintSession();
  assert.equal((await post(a.token, requestBody(a.userId))).status, 201);
  assert.equal(createdData().status, undefined, "filed for review");
  assert.equal(opsOf("radarrAvailableItem.findUnique").length, 0);

  greenlitRow = null;
  const b = await mintSession({ permissions: String(Permission.REQUEST | Permission.AUTO_APPROVE) });
  const res = await post(b.token, requestBody(b.userId));
  assert.equal(res.status, 201);
  assert.equal(((await res.json()) as { status: string }).status, "PENDING", "the push is refused, so the approval goes back to review");
});

test("an APPROVED peer is still a greenlight without an *arr-available row", async () => {
  greenlitRow = { status: "APPROVED" };
  radarrHas = false;
  const a = await mintSession();
  const res = await post(a.token, requestBody(a.userId));
  assert.equal(res.status, 201);
  assert.equal(createdData().status, "APPROVED");
  assert.equal(createdData().approvedAt, undefined, "a copy records no approval of its own");
  assert.equal(afterTasks.length, 0, "an approved title has nothing to review");
});

test("a peer stamped cleanedUpAt is a REMOVAL, not a greenlight: the request goes PENDING and alerts admins (guardrail 14b)", async () => {
  // An admin removed the title from this instance (title manager Remove or
  // Library cleanup); the stamped AVAILABLE row is all that is left of it.
  // Mirroring it would create an APPROVED row the sync re-pushes — the
  // deleted title would download again with no admin decision.
  greenlitRow = { status: "AVAILABLE", cleanedUpAt: new Date("2026-10-01T00:00:00Z") };
  radarrHas = false;
  const a = await mintSession();
  const res = await post(a.token, requestBody(a.userId));
  assert.equal(res.status, 201);
  const lookup = opsOf("mediaRequest.findFirst").map((o) => (o.args as { where: Record<string, unknown> }).where)
    .find((w) => w.status && typeof w.status === "object" && "in" in (w.status as object));
  assert.ok(lookup && lookup.cleanedUpAt === null, "the greenlit lookup excludes stamped rows");
  assert.equal(createdData().status, undefined, "the pending branch: the schema default, never a copied APPROVED");
  assert.equal(((await res.json()) as { status: string }).status, "PENDING");
  assert.equal(createdData().approvedAt, undefined);
  assert.equal(afterTasks.length, 1, "a request for a removed title goes to the admins for review");
});

test("the pending branch: first pending request emits SSE, clears the caller's contradictory deletion vote, and enqueues ONE admin notify fan-out that completes offline; an earlier pending peer suppresses it", async () => {
  const a = await mintSession();
  const res = await post(a.token, requestBody(a.userId, { note: "please and thank you" }));
  assert.equal(res.status, 201);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.status, "PENDING");
  assert.equal(body.note, "please and thank you");
  assert.equal(createdData().approvedAt, undefined, "a pending request isn't approved");
  assert.deepEqual(sseEvents.map((e) => e.type), ["request:new"]);

  // A request and a deletion vote for the same title are contradictory.
  assert.deepEqual((opsOf("deletionVote.deleteMany")[0].args as { where: unknown }).where, {
    userId: a.userId,
    tmdbId: 603,
    mediaType: "MOVIE",
  });

  // Exactly one notify fan-out enqueued; with nothing configured every channel
  // (email/push/discord) must short-circuit before the network.
  assert.equal(afterTasks.length, 1);
  const wireBefore = fetchCalls.length;
  await afterTasks[0]();
  assert.equal(fetchCalls.length, wireBefore, "unconfigured notify channels must never reach the network");
  assert.deepEqual(errors, []);

  // An EARLIER pending peer for the same (tmdbId, mediaType, instance) means
  // this duplicate must not re-alert the admins.
  afterTasks.length = 0;
  ops.length = 0;
  earlierPendingRow = { id: "req-earlier" };
  const b = await mintSession();
  const second = await post(b.token, requestBody(b.userId));
  assert.equal(second.status, 201);
  assert.equal(afterTasks.length, 0, "only the earliest pending request alerts admins");
  // Decided inside the Serializable create tx, before the insert — never by a
  // post-commit read two interleaved requests could both miss each other in.
  const peerReads = opsOf("mediaRequest.findFirst").filter((o) => (o.args as { where: Record<string, unknown> }).where.status === "PENDING");
  assert.equal(peerReads.length, 1, "one pending-peer read");
  assert.equal(peerReads[0].inTx, true, "the pending-peer read runs inside the create tx");
  assert.deepEqual((peerReads[0].args as { where: unknown }).where, { tmdbId: 603, mediaType: "MOVIE", arrInstance: "", status: "PENDING" });
  const order = ops.filter((o) => o.inTx).map((o) => o.op);
  assert.ok(order.indexOf("mediaRequest.findFirst") < order.indexOf("mediaRequest.create"), "the peer read precedes the insert");
});

test("a pending request whose first attempt aborts (P2034) and whose retry sees the committed peer does not alert the admins", async () => {
  // Two users request one title at once: each tx reads "no PENDING peer" and
  // inserts one. Postgres aborts one of the pair at commit; its retry sees the
  // other's row. The aborted attempt ran to the end and had decided to alert.
  pendingPeerAnswers = [null, { id: "req-concurrent" }];
  commitFailures = 1;
  const a = await mintSession();
  const res = await post(a.token, requestBody(a.userId));
  assert.equal(res.status, 201);
  assert.equal(txCalls, 2, "the whole tx re-ran");
  assert.equal(opsOf("mediaRequest.create").length, 2, "the aborted insert plus the one that committed");
  assert.equal(afterTasks.length, 0, "the peer that committed first is the one that alerts");

  // The other way round: attempt 1 saw a peer, the retry finds none (the peer
  // was withdrawn) — the committed attempt's own answer decides.
  afterTasks.length = 0;
  pendingPeerAnswers = [{ id: "req-withdrawn" }, null];
  commitFailures = 1;
  const b = await mintSession();
  assert.equal((await post(b.token, requestBody(b.userId))).status, 201);
  assert.equal(afterTasks.length, 1);
});

// ── content gates ───────────────────────────────────────────────────────────

test("an admin-blacklisted title can never be requested (403), before any row is created", async () => {
  blacklistRows = [{ tmdbId: 603, mediaType: "MOVIE" }];
  const { userId, token } = await mintSession();
  const res = await post(token, requestBody(userId));
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: "This title has been blocked by an administrator" });
  assert.equal(txCalls, 0);
  assert.equal(opsOf("mediaRequest.create").length, 0);
});

test("the parental content-rating cap blocks a capped user when the cached certification exceeds it (403)", async () => {
  seedMovieDetails(603, { certification: "R" });
  const { userId, token } = await mintSession({ maxContentRating: "PG-13" });
  const res = await post(token, requestBody(userId));
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: "This title's rating exceeds your account's limit" });
  assert.equal(fetchCalls.length, 0, "the certification is read from the details cache, not the wire");
  assert.equal(opsOf("mediaRequest.create").length, 0);
});

test("auto-routing and the rating cap share ONE details read: the cap still refuses, and an allowed request still routes", async () => {
  seedAnimeInstance();
  seedMovieDetails(603, { genreList: [{ id: 16, name: "Animation" }], originalLanguage: "ja", certification: "R" });
  const capped = await mintSession({ instanceGrants: { anime: { request: true } }, maxContentRating: "PG-13" });
  const refused = await post(capped.token, requestBody(capped.userId));
  assert.equal(refused.status, 403);
  assert.deepEqual(await refused.json(), { error: "This title's rating exceeds your account's limit" });
  assert.equal(detailsReads.filter((k) => k === "movie:603:details").length, 1, "routing and the cap read the details once");

  detailsReads.length = 0;
  seedMovieDetails(603, { genreList: [{ id: 16, name: "Animation" }], originalLanguage: "ja", certification: "PG" });
  const allowed = await mintSession({ instanceGrants: { anime: { request: true } }, maxContentRating: "PG-13" });
  const routed = await post(allowed.token, requestBody(allowed.userId));
  assert.equal(routed.status, 201);
  assert.equal(createdData().arrInstance, "anime");
  assert.equal(detailsReads.filter((k) => k === "movie:603:details").length, 1);
  assert.equal(fetchCalls.length, 0);
});

// A capped requester's certification that can't be read (TMDB down, no cached
// details) is not refused — an outage must not block every capped user — but
// it is never auto-approved: an admin reviews it, so the outage can't slip a
// title past the cap and straight into Radarr/Sonarr.
test("the rating cap: an auto-approver whose certification can't be read is filed PENDING, never auto-approved", async () => {
  fetchImpl = () => { throw new Error("TMDB unreachable"); };
  const capped = await mintSession({ permissions: String(Permission.REQUEST | Permission.AUTO_APPROVE), maxContentRating: "PG-13" });
  const res = await post(capped.token, requestBody(capped.userId));
  assert.equal(res.status, 201);
  assert.equal(createdData().status ?? "PENDING", "PENDING", "an unverified rating is reviewed, not auto-approved");
  assert.equal("approvedAt" in createdData(), false);
  assert.equal(((await res.json()) as Record<string, unknown>).status, "PENDING");

  // An uncapped auto-approver is untouched by the outage: no cap, no lookup.
  ops.length = 0;
  const uncapped = await mintSession({ permissions: String(Permission.REQUEST | Permission.AUTO_APPROVE) });
  await post(uncapped.token, requestBody(uncapped.userId));
  assert.equal(createdData().status, "APPROVED");
});

// The Discord picker's auto-approve role is the global auto-approve bit and no
// more: it never auto-approves onto a restricted (or 4K) instance the requester
// may only REQUEST on — that takes the instance's own auto-approve grant.
test("a Discord auto-approve role auto-approves on the default instance, never on a restricted one it holds no auto-approve grant for", async () => {
  const { createMediaRequest } = await import("../src/lib/request-create.ts");
  seedAnimeInstance();
  const grants = { anime: { request: true } };
  const { userId } = await mintSession({ instanceGrants: grants });
  const session = { user: { id: userId, role: "USER", permissions: Permission.REQUEST, name: "Picker", email: "picker@example.com" } };
  const ctx = {
    settings: {},
    userRecord: { discordId: null, movieQuotaLimit: null, movieQuotaDays: null, tvQuotaLimit: null, tvQuotaDays: null, maxContentRating: null, instanceGrants: grants },
  };
  const runNow = (task: () => Promise<void>) => { afterTasks.push(task); };
  fetchImpl = () => { throw new Error("arr unreachable"); };

  const restricted = await createMediaRequest(session as never, ctx, { tmdbId: 603, mediaType: "MOVIE", arrInstance: "anime" }, undefined, { autoApprove: true, afterResponse: runNow });
  assert.equal(restricted.ok, true);
  assert.equal(createdData().arrInstance, "anime");
  assert.equal(createdData().status ?? "PENDING", "PENDING", "the role does not reach a restricted instance");

  ops.length = 0;
  await createMediaRequest(session as never, ctx, { tmdbId: 604, mediaType: "MOVIE" }, undefined, { autoApprove: true, afterResponse: runNow });
  assert.equal(createdData().arrInstance, "");
  assert.equal(createdData().status, "APPROVED", "on the default instance the role auto-approves");
});

// ── language of the refusal text (apiUser.* catalog) ────────────────────────
// The refusal `error` is written in the caller's language: the picker cookie,
// else Accept-Language — except for a native client, which gets the instance
// default. Every test above sends no hint and pins the English text verbatim.

async function postWithHeaders(token: string, body: unknown, headers: Record<string, string>): Promise<Response> {
  const req = new NextRequest("http://localhost:3000/api/requests", {
    method: "POST",
    headers: { cookie: `${COOKIE}=${token}; ${headers.cookie ?? ""}`, "content-type": "application/json", ...Object.fromEntries(Object.entries(headers).filter(([k]) => k !== "cookie")) },
    body: JSON.stringify(body),
  });
  return inScope(() => postRequest(req, undefined));
}

test("i18n: the route's own validation and the chokepoint's refusals follow the locale cookie / Accept-Language", async () => {
  const { userId, token } = await mintSession({ movieQuotaLimit: 1, movieQuotaDays: 3 });

  const missing = await postWithHeaders(token, { mediaType: "MOVIE" }, { cookie: "summonarr-locale=es" });
  assert.equal(missing.status, 400);
  assert.deepEqual(await missing.json(), { error: "tmdbId y mediaType son obligatorios" });

  requestCounts = [1];
  const quota = await postWithHeaders(token, requestBody(userId), { "accept-language": "es-ES,es;q=0.9" });
  assert.equal(quota.status, 429);
  assert.deepEqual(await quota.json(), { error: "Has alcanzado tu cuota de solicitudes de 1 por 3 días" });
});

test("i18n: a weekly-quota and a duplicate refusal in Spanish; a native client ignores Accept-Language", async () => {
  settings.set("quotaLimit", "2");
  settings.set("quotaPeriod", "week");
  const { userId, token } = await mintSession();
  requestCounts = [2];
  const quota = await postWithHeaders(token, requestBody(userId), { cookie: "summonarr-locale=es" });
  assert.deepEqual(await quota.json(), { error: "Has alcanzado tu cuota de solicitudes de 2 por semana" });

  settings.clear();
  requestCounts = [];
  existingRow = { id: "req-old", status: "PENDING", permanentlyDeclined: false };
  const dup = await postWithHeaders(token, requestBody(userId), { "accept-language": "es" });
  assert.equal(dup.status, 409);
  assert.deepEqual(await dup.json(), { error: "Ya solicitado" });

  const native = await postWithHeaders(token, requestBody(userId), { "accept-language": "es", "x-summonarr-client": "ios; build=40" });
  assert.deepEqual(await native.json(), { error: "Already requested" });
});
