// Route-level unit tests for the per-source library sync routes —
// src/app/api/sync/plex/route.ts and src/app/api/sync/jellyfin/route.ts (the
// admin "Resync" buttons + docker cron targets). Division of labour:
//   - tests/cron-auth.test.mts OWNS isCronAuthorized's Bearer internals,
//     batchCreateMany chunking, and withCronRunRecording's ok-derivation.
//     This file pins only the routes' USE of them: the auth gate runs BEFORE
//     any body read / fetch / DB write, the admin-session path (which
//     cron-auth.test can't exercise offline) actually authorizes, and each
//     route records its cron ledger under its own target name.
//   - tests/plex.test.mts + tests/jellyfin.test.mts OWN the library fetch
//     layers (paging, header pins, field mapping edge cases). Here the fetch is
//     scripted with minimal 1–2 item payloads only to observe what the ROUTE
//     does with the result.
// What THIS file pins — the guardrail-13 contract above all:
//   - `{ "full": true }` is the ONLY body that selects the full-replace path
//     (recentOnly = rawBody.full !== true): full drives Plex /all + a wholesale
//     deleteMany, recentOnly drives Plex /recentlyAdded + Jellyfin's ~2h
//     MinDateLastSaved window (RECENT_WINDOW_MS) and is INSERT-ONLY — any
//     library-table deleteMany on the recentOnly path beyond the stale-mapping
//     clears (Plex: the incoming ratingKeys; Jellyfin: a stored row every copy
//     of which arrives under another title) fails these tests loudly, because an
//     empty window would otherwise nuke the whole library;
//   - full-replace atomicity: the deleteMany and the batchCreateMany repopulate
//     run inside ONE $transaction callback (with the advisory lock and
//     BATCH_TX_TIMEOUT), so a failed insert propagates and rolls the delete
//     back instead of leaving the library empty behind a 2xx;
//   - unconfigured source → 400 with zero fetches; unreachable source → 502
//     with the library untouched; malformed/non-boolean bodies fall back to
//     recentOnly via readJsonCappedOr (guardrail 30's tolerant reader).
//
// No DB and no network: globalThis.prisma is pre-seeded with a recording fake
// BEFORE the module graph loads (the tests/cron-auth.test.mts /
// tests/poster-cache.test.mts idiom), fetch is scripted per test, and the
// server base URLs are RFC1918 IP literals so safeFetchAdminConfigured's SSRF
// stack (allowPrivate=true, isIP short-circuit) needs no DNS stub. Admin
// sessions are REAL jose JWTs against in-memory AuthSession/User rows.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Client } from "pg";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32); // prisma.ts pulls in token-crypto
process.env.NEXTAUTH_SECRET = "sync-routes-test-secret-0123456789abcdef";
process.env.AUTH_URL = "http://localhost:3000"; // unprefixed cookie name + session trusted origin
process.env.TRUST_PROXY = "true"; // silence rate-limit's module-load warning
const CRON_SECRET = "sync-routes-cron-secret-0123456789abcdef"; // ≥32 chars, boot-shaped
process.env.CRON_SECRET = CRON_SECRET;
process.env.DATABASE_URL = "postgres://u:p@127.0.0.1:5432/db"; // Client.prototype is stubbed; never dialed

// ── pg Client prototype stub (the withAdvisoryLock seam) ────────────────────
// Both routes are single-flight under their own session lock (2111 Plex, 2112
// Jellyfin). withAdvisoryLock news up its own Client, so patching the prototype
// runs the REAL lock control flow with no network; lockAcquire decides
// pg_try_advisory_lock per id.
type PgResult = { rows: unknown[] };
const pgLockCalls: Array<{ op: "try" | "unlock"; lockId: number }> = [];
let lockAcquire: (lockId: number) => boolean = () => true;
const pgProto = Client.prototype as unknown as {
  connect: () => Promise<void>;
  query: (text: string, values?: unknown[]) => Promise<PgResult>;
  end: () => Promise<void>;
};
// The Client each lock id was taken on, so a test can drop that connection
// while held work is running (withAdvisoryLock aborts its signal on "end").
const lockClients = new Map<number, { emit: (event: string) => boolean }>();
pgProto.connect = async () => {};
pgProto.query = async function (this: { emit: (event: string) => boolean }, text, values) {
  if (text.includes("pg_try_advisory_lock")) {
    const lockId = Number((values ?? [])[0]);
    pgLockCalls.push({ op: "try", lockId });
    lockClients.set(lockId, this);
    return { rows: [{ acquired: lockAcquire(lockId) }] };
  }
  if (text.includes("pg_advisory_unlock")) {
    pgLockCalls.push({ op: "unlock", lockId: Number((values ?? [])[0]) });
    return { rows: [] };
  }
  return { rows: [] };
};
pgProto.end = async () => {};

// ── console capture (guardrail 7: warn/error only, [scope]-prefixed) ────────
const warns: string[] = [];
const errors: string[] = [];
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

// ── scripted fetch ──────────────────────────────────────────────────────────
type FetchCall = { url: URL; method: string };
const fetchCalls: FetchCall[] = [];
let respond: (url: URL) => Response | Promise<Response> = (url) => {
  throw new Error(`unexpected fetch ${url} — script a responder for this test`);
};
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  fetchCalls.push({ url, method: init?.method ?? "GET" });
  return respond(url);
}) as typeof fetch;

const okJson = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// ── recording fake prisma, seeded on globalThis BEFORE the module graph ─────
type Op = { model: string; method: string; args: unknown };
type TxRecord = { ops: Op[]; timeout: number | undefined; failed: boolean };
const transactions: TxRecord[] = [];
// Top-level (non-tx) $executeRaw statements — the plex route's show file-path
// patch (patchPlexShowFilePaths) issues ONE VALUES-joined UPDATE per chunk here.
const rawStatements: Array<{ sql: string; values: unknown[] }> = [];
let failCreateManyOn: string | null = null; // tx model whose createMany should throw

const settings = new Map<string, string>();
// Opt-in fixtures for the marking / notify pass. Empty by default so every existing
// test keeps the "notify path never runs" guarantee above.
interface PendingRequest {
  id: string; tmdbId: number; mediaType: "MOVIE" | "TV"; requestedBy: string;
  title: string; posterPath: string | null; notifiedAvailable: boolean;
  // Optional so the movie fixtures stay untouched; the routes select it for the
  // guardrail-14a gate, which keys on (tmdbId, arrInstance).
  arrInstance?: string;
}
interface RequesterRow {
  id: string; role: string; permissions: bigint; mediaServerGrants: unknown; mediaServer: string | null;
  // Optional so the existing visibility fixtures stay untouched: absent ⇒ active.
  deactivatedAt?: Date | null;
}
let pendingRequests: PendingRequest[] = [];
let requesterRows: RequesterRow[] = [];
const sonarrWantedRows: Array<{ tmdbId: number; arrInstance: string }> = [];
let casCalls = 0;
const casStatements: string[] = [];
// Ids the notifiedAvailable CAS should report as winners. Default [] — every
// existing test keeps the "nothing was claimed, so the notify path stops here"
// behaviour it was written against.
let casWinnerIds: string[] = [];
const requestUpdateManys: unknown[] = [];
const mediaRequestFindManyWheres: Array<Record<string, unknown> | undefined> = [];
// clearDeletionVotesForTmdbs' two writes + the in-app inbox fan-out. All three
// are only reachable once the CAS actually returns a winner.
const deletionVoteDeleteWheres: Array<Record<string, unknown> | undefined> = [];
const settingDeleteManyWheres: Array<Record<string, unknown> | undefined> = [];
const notificationCreateManyData: Array<Record<string, unknown>> = [];

const settingUpserts: Array<{ key: string; value: string }> = [];
const auditRows: Array<Record<string, unknown>> = [];
const existingPlexByType = new Map<string, number[]>();
let plexRowsUnderLegacyKeys = 0;
const existingJellyfinByType = new Map<string, number[]>();
const plexFindManyWheres: Array<Record<string, unknown>> = []; // every plexLibraryItem.findMany where (dedupe + recentOnly reads)

// verifyAndRefreshSession's DB surface for the admin-session tests (the
// api-auth.test.mts fixture shape — claims always mirror the row, no rotation).
type DbUser = {
  role: string; permissions: bigint; mediaServer: string | null;
  sessionsRevokedAt: Date | null; passwordChangedAt: Date | null; deactivatedAt: Date | null;
  email: string | null; notificationEmail: string | null;
};
const usersById = new Map<string, DbUser>();
const sessionRows = new Set<string>();

type FindManyByTmdbArgs = { where: { mediaType?: string; tmdbId?: { in: number[] } } };
function existingRowsFor(store: Map<string, number[]>, args: FindManyByTmdbArgs) {
  const inList = args.where.tmdbId?.in ?? [];
  const known = store.get(args.where.mediaType ?? "") ?? [];
  return known.filter((id) => inList.includes(id)).map((tmdbId) => ({ tmdbId }));
}

// Stored rows the Jellyfin recentOnly write reads INSIDE its locked transaction
// (the rows holding an incoming item id, for the re-identification clear).
// Empty by default: no stored row holds an incoming copy.
type StoredJellyfinRow = { tmdbId: number; mediaType: string; serverInstance: string; jellyfinItemId: string | null; jellyfinItemIds: string[] };
const storedJellyfinRows: StoredJellyfinRow[] = [];
// The Plex twin: rows the recentOnly write reads inside its transaction (the
// rows whose canonical ratingKey an incoming row carries). Empty by default.
type StoredPlexRow = { tmdbId: number; mediaType: string; serverInstance: string; plexRatingKey: string | null; plexRatingKeys: string[] };
const storedPlexRows: StoredPlexRow[] = [];

function recordingDelegate(rec: TxRecord, model: string) {
  return {
    findMany: async (args: { where: { serverInstance?: string; jellyfinItemId?: { in: string[] }; plexRatingKey?: { in: string[] } } }) => {
      rec.ops.push({ model, method: "findMany", args });
      if (model === "plexLibraryItem") {
        const keys = args.where.plexRatingKey?.in ?? [];
        return storedPlexRows
          .filter((r) => r.serverInstance === args.where.serverInstance && r.plexRatingKey !== null && keys.includes(r.plexRatingKey))
          .map(({ tmdbId, mediaType, plexRatingKey, plexRatingKeys }) => ({ tmdbId, mediaType, plexRatingKey, plexRatingKeys }));
      }
      if (model !== "jellyfinLibraryItem") return [];
      const ids = args.where.jellyfinItemId?.in ?? [];
      return storedJellyfinRows
        .filter((r) => r.serverInstance === args.where.serverInstance && r.jellyfinItemId !== null && ids.includes(r.jellyfinItemId))
        .map(({ tmdbId, mediaType, jellyfinItemId, jellyfinItemIds }) => ({ tmdbId, mediaType, jellyfinItemId, jellyfinItemIds }));
    },
    deleteMany: async (args?: unknown) => {
      rec.ops.push({ model, method: "deleteMany", args: args ?? null });
      return { count: 0 };
    },
    updateMany: async (args: unknown) => {
      rec.ops.push({ model, method: "updateMany", args });
      return { count: 1 };
    },
    createMany: async (args: { data: unknown[]; skipDuplicates?: boolean }) => {
      rec.ops.push({ model, method: "createMany", args });
      if (failCreateManyOn === model) throw new Error(`${model} insert exploded (unit test)`);
      return { count: args.data.length };
    },
  };
}

// Staged-load bookkeeping for the episode-cache rewrite: chunk sizes handed to
// the staging table, and every staging deleteMany (the stale sweep + this run's
// cleanup). Both happen outside the swap transaction by design.
const episodeStagingLoads: number[] = [];
const episodeStagingRows: Array<Record<string, unknown>> = [];
const episodeStagingDeletes: (Record<string, unknown> | undefined)[] = [];
// The library twins (replacePlexLibraryForInstances / replaceJellyfinLibraryForInstances),
// which the full-mode branch of both routes now goes through: every staged load
// with its rows, and every staging deleteMany (stale sweep + this run's cleanup).
// Both run OUTSIDE the swap transaction by design — the transaction holds only
// the scoped delete and one INSERT ... SELECT (tests/library-swap.test.mts pins
// the helper itself; here the pins are what each ROUTE hands it).
type LibraryStagingModel = "plexLibraryItemStaging" | "jellyfinLibraryItemStaging";
const libraryStagingLoads: Array<{ model: LibraryStagingModel; data: Array<Record<string, unknown>> }> = [];
const libraryStagingDeletes: Array<{ model: LibraryStagingModel; where: Record<string, unknown> | undefined }> = [];
// Live tables whose swap INSERT ... SELECT throws inside the transaction.
const failSwapOnTables = new Set<string>();
function stagingDelegate(model: LibraryStagingModel) {
  return {
    createMany: async (args: { data: Array<Record<string, unknown>> }) => {
      libraryStagingLoads.push({ model, data: args.data });
      return { count: args.data.length };
    },
    deleteMany: async (args?: { where?: Record<string, unknown> }) => {
      libraryStagingDeletes.push({ model, where: args?.where });
      return { count: 0 };
    },
  };
}
/** Every row staged for one library table across the run, minus the per-call runId. */
function stagedLibraryRows<T = Record<string, unknown>>(model: LibraryStagingModel): T[] {
  return libraryStagingLoads
    .filter((l) => l.model === model)
    .flatMap((l) => l.data.map(({ runId: _runId, ...row }) => row as T));
}
/** The swap's server-side repopulate, as the tx recorder sees it. */
const SWAP_INSERT = {
  PlexLibraryItem: /^INSERT INTO "PlexLibraryItem" \(.*\) SELECT .* FROM "PlexLibraryItemStaging" WHERE "runId" = \?$/,
  JellyfinLibraryItem: /^INSERT INTO "JellyfinLibraryItem" \(.*\) SELECT .* FROM "JellyfinLibraryItemStaging" WHERE "runId" = \?$/,
};

const fakePrisma = {
  // No outbound notification channels configured (notify-agents.ts).
  notificationAgent: { findMany: async () => [] },
  setting: {
    findUnique: async (args: { where: { key: string } }) => {
      const value = settings.get(args.where.key);
      return value === undefined ? null : { key: args.where.key, value };
    },
    upsert: async (args: { where: { key: string }; create: { key: string; value: string } }) => {
      settingUpserts.push({ key: args.where.key, value: args.create.value });
      settings.set(args.where.key, args.create.value);
      return args.create;
    },
    // Reached only once a claim produces deliverable winners: the Discord and
    // push channels batch-read their config through it, and both short-circuit
    // on the empty result an unconfigured harness gives them.
    findMany: async (args: { where: { key: { in: string[] } } }) =>
      args.where.key.in.filter((k) => settings.has(k)).map((k) => ({ key: k, value: settings.get(k) as string })),
    deleteMany: async (args?: { where?: Record<string, unknown> }) => {
      settingDeleteManyWheres.push(args?.where);
      return { count: 0 };
    },
  },
  deletionVote: {
    deleteMany: async (args?: { where?: Record<string, unknown> }) => {
      deletionVoteDeleteWheres.push(args?.where);
      return { count: 0 };
    },
    count: async () => 0,
  },
  notification: {
    createMany: async (args: { data: Record<string, unknown>[] }) => {
      notificationCreateManyData.push(...args.data);
      return { count: args.data.length };
    },
  },
  // Never reached with push unconfigured (pushContext() returns null first), but
  // stubbed so a regression surfaces as an assertion rather than a TypeError
  // swallowed by the channel's own try/catch.
  pushSubscription: { findMany: async () => [] },
  plexLibraryItem: {
    findMany: async (args: FindManyByTmdbArgs) => {
      plexFindManyWheres.push(args.where as Record<string, unknown>);
      return existingRowsFor(existingPlexByType, args);
    },
    // "Do stored rows depend on a legacy lookup that did not answer?"
    count: async () => plexRowsUnderLegacyKeys,
  },
  jellyfinLibraryItem: {
    findMany: async (args: FindManyByTmdbArgs) => existingRowsFor(existingJellyfinByType, args),
  },
  mediaRequest: {
    findMany: async (args?: { where?: Record<string, unknown> }) => {
      mediaRequestFindManyWheres.push(args?.where);
      return pendingRequests.map((r) => ({ ...r }));
    },
    updateMany: async (args: unknown) => {
      requestUpdateManys.push(args);
      return { count: 0 };
    },
  },
  // Seedable (guardrail 14a): a wanted row on the request's instance HOLDS a TV
  // request back from the marking pass, however present the show is in the library.
  sonarrWantedItem: {
    findMany: async (args?: { where?: { tmdbId?: { in?: number[] }; arrInstance?: { in?: string[] } } }) => {
      const ids = args?.where?.tmdbId?.in;
      const slugs = args?.where?.arrInstance?.in;
      return sonarrWantedRows
        .filter((r) => (!ids || ids.includes(r.tmdbId)) && (!slugs || slugs.includes(r.arrInstance)))
        .map((r) => ({ tmdbId: r.tmdbId, arrInstance: r.arrInstance }));
    },
  },
  user: {
    findUnique: async (args: { where: { id: string } }) => {
      const u = usersById.get(args.where.id);
      return u ? { ...u } : null;
    },
    findMany: async (args: { where?: { id?: { in?: string[] }; deactivatedAt?: unknown } }) => {
      const want = args?.where?.id?.in;
      if (!want) return [];
      const rows = requesterRows.filter((u) => want.includes(u.id));
      // claimAvailableNotifications asks for the DISABLED subset so it can drop
      // those recipients. Honour the predicate — answering with every id would
      // read as "everyone is disabled" and silently suppress every notification.
      if (args?.where?.deactivatedAt !== undefined) {
        return rows.filter((u) => u.deactivatedAt != null).map((u) => ({ id: u.id }));
      }
      return rows.map((u) => ({ ...u }));
    },
    update: async () => ({}),
  },
  authSession: {
    findUnique: async (args: { where: { sessionId: string } }) =>
      sessionRows.has(args.where.sessionId)
        ? { id: `row-${args.where.sessionId}`, sessionId: args.where.sessionId }
        : null,
    update: async () => ({}), // lastSeenAt fire-and-forget touch
  },
  auditLog: {
    create: async (args: { data: Record<string, unknown> }) => {
      auditRows.push(args.data);
      return args.data;
    },
  },
  // The notification CAS (claimAvailableNotificationWinners) is raw SQL. With no
  // pending requests it must never fire, and throwing keeps that guarantee for every
  // fixture that does not opt in. The visibility tests below DO seed pending
  // requests, so there the call is counted instead — reaching the CAS at all is the
  // failure those tests are looking for.
  // replaceEpisodeCacheForSource's unchanged-set check is raw SQL too. No answer
  // reads as "changed", so the episode swaps these suites pin still run.
  $queryRaw: async (query?: { sql?: string }) => {
    if (String(query?.sql ?? "").includes(`FROM "TVEpisodeCache"`)) return [];
    casStatements.push(String(query?.sql ?? ""));
    if (pendingRequests.length === 0) {
      throw new Error("unexpected prisma.$queryRaw — the notify path must not run in these tests");
    }
    casCalls++;
    return casWinnerIds.map((id) => ({ id }));
  },
  $executeRaw: async (query: { sql: string; values: unknown[] }) => {
    rawStatements.push({ sql: query.sql, values: query.values ?? [] });
    return 0;
  },
  plexLibraryItemStaging: stagingDelegate("plexLibraryItemStaging"),
  jellyfinLibraryItemStaging: stagingDelegate("jellyfinLibraryItemStaging"),
  // Whole-table episode rewrites (replaceEpisodeCacheForSource) stage their rows
  // here OUTSIDE any transaction, then swap them across inside one. Unstubbed,
  // these calls reach the real Prisma client and block forever on a DB that does
  // not exist in this harness — the route simply never resolves.
  tVEpisodeCacheStaging: {
    createMany: async (args: { data: unknown[] }) => {
      episodeStagingLoads.push(args.data.length);
      for (const row of args.data) episodeStagingRows.push(row as Record<string, unknown>);
      return { count: args.data.length };
    },
    deleteMany: async (args?: { where?: Record<string, unknown> }) => {
      episodeStagingDeletes.push(args?.where);
      return { count: 0 };
    },
  },
  $transaction: async (arg: unknown, opts?: { timeout?: number }) => {
    if (typeof arg === "function") {
      const rec: TxRecord = { ops: [], timeout: opts?.timeout, failed: false };
      transactions.push(rec);
      const tx = {
        $executeRaw: async (strings: TemplateStringsArray, ..._values: unknown[]) => {
          const sqlText = strings.join("?").replace(/\s+/g, " ").trim();
          rec.ops.push({ model: "$executeRaw", method: "raw", args: sqlText });
          for (const table of failSwapOnTables) {
            if (sqlText.startsWith(`INSERT INTO "${table}"`)) throw new Error(`${table} swap insert exploded (unit test)`);
          }
          return 0;
        },
        plexLibraryItem: recordingDelegate(rec, "plexLibraryItem"),
        jellyfinLibraryItem: recordingDelegate(rec, "jellyfinLibraryItem"),
        tVEpisodeCache: recordingDelegate(rec, "tVEpisodeCache"),
        // The spent-votes wipe (clearDeletionVotesForTmdbs): its deletes, the
        // title's vote lock, then the re-arm reads.
        deletionVote: fakePrisma.deletionVote,
        setting: fakePrisma.setting,
      };
      try {
        return await (arg as (t: unknown) => Promise<unknown>)(tx);
      } catch (err) {
        rec.failed = true;
        throw err;
      }
    }
    return Promise.all(arg as Promise<unknown>[]);
  },
};
(globalThis as unknown as { prisma: unknown }).prisma = fakePrisma;

// Dynamic imports so the env/global stubs above genuinely precede the module
// graph (static imports would hoist past them).
const { NextRequest } = await import("next/server");
const { BATCH_TX_TIMEOUT } = await import("../src/lib/batch-write.ts");
const { parseCronLastRun } = await import("../src/lib/cron-history.ts");
const { signSessionJwt } = await import("../src/lib/session-jwt.ts");
const { getSessionCookieName } = await import("../src/lib/session-cookie.ts");
const { POST: postPlexSync, GET: getPlexSync } = await import("../src/app/api/sync/plex/route.ts");
const { POST: postJellyfinSync, GET: getJellyfinSync } = await import("../src/app/api/sync/jellyfin/route.ts");
const { resetLogDedup } = await import("../src/lib/log-dedup.ts");
const { CRON_SKIPPED_HEADER } = await import("../src/lib/cron-history.ts");

type Req = InstanceType<typeof NextRequest>;

// ── fixtures ────────────────────────────────────────────────────────────────
const COOKIE = getSessionCookieName(); // "summonarr-session" under the http AUTH_URL
const PLEX_BASE = "http://10.77.0.1:32400"; // RFC1918 literal: admin SSRF mode, no DNS
const JF_BASE = "http://10.77.0.2:8096";
const AS_CRON = { authorization: `Bearer ${CRON_SECRET}` };

function syncReq(path: string, opts: { headers?: Record<string, string>; body?: string } = {}): Req {
  return new NextRequest(`http://localhost:3000${path}`, {
    method: "POST",
    headers: opts.headers,
    ...(opts.body !== undefined ? { body: opts.body } : {}),
  });
}
const plexReq = (opts: { headers?: Record<string, string>; body?: string } = {}) =>
  syncReq("/api/sync/plex", opts);
const jfReq = (opts: { headers?: Record<string, string>; body?: string } = {}) =>
  syncReq("/api/sync/jellyfin", opts);

function configurePlex(): void {
  settings.set("plexServerUrl", PLEX_BASE);
  settings.set("plexAdminToken", "plex-admin-token-1");
}
function configureJellyfin(): void {
  settings.set("jellyfinUrl", JF_BASE);
  settings.set("jellyfinApiKey", "jf-api-key-1");
}

let seq = 0;
async function mintSession(role: string): Promise<{ userId: string; token: string }> {
  seq++;
  const userId = `sync-user-${seq}`;
  const sessionId = `sync-sess-${seq}`;
  usersById.set(userId, {
    role, permissions: 0n, mediaServer: null,
    sessionsRevokedAt: null, passwordChangedAt: null, deactivatedAt: null,
    email: "admin@example.com", notificationEmail: null,
  });
  sessionRows.add(sessionId);
  const token = await signSessionJwt(
    {
      id: userId, role, permissions: "0", provider: "credentials", sessionId,
      expiresAt: Math.floor(Date.now() / 1000) + 86_400,
    },
    { expiresInSeconds: 7_200 },
  );
  return { userId, token };
}

// Minimal one-section movie library. No show sections, so the TV fetch and the
// episode-cache fire-and-forget resolve without extra requests, keeping the
// library write the only interesting output.
function plexMovieResponder(items: unknown[]): (url: URL) => Response {
  return (url) => {
    if (url.pathname === "/library/sections") {
      return okJson({ MediaContainer: { Directory: [{ key: "1", title: "Movies", type: "movie" }] } });
    }
    if (url.pathname === "/library/sections/1/recentlyAdded" || url.pathname === "/library/sections/1/all") {
      return okJson({ MediaContainer: { totalSize: items.length, Metadata: items } });
    }
    throw new Error(`unexpected Plex fetch ${url}`);
  };
}
function jellyfinMovieResponder(items: unknown[]): (url: URL) => Response {
  return (url) => {
    if (url.pathname === "/Items" && url.searchParams.get("IncludeItemTypes") === "Movie") {
      return okJson({ Items: items, TotalRecordCount: items.length });
    }
    if (url.pathname === "/Items" && url.searchParams.get("IncludeItemTypes") === "Series") {
      return okJson({ Items: [], TotalRecordCount: 0 });
    }
    throw new Error(`unexpected Jellyfin fetch ${url}`);
  };
}
// One TMDB-identified Series (plus its single episode) so the episode-cache
// fire-and-forget has real work to do: getJellyfinTVEpisodes short-circuits on an
// empty series map, so a movies-only fixture would report "zero Episode fetches"
// no matter what the route does.
function jellyfinSeriesResponder(): (url: URL) => Response {
  return (url) => {
    if (url.pathname !== "/Items") throw new Error(`unexpected Jellyfin fetch ${url}`);
    switch (url.searchParams.get("IncludeItemTypes")) {
      case "Movie":
        return okJson({ Items: [], TotalRecordCount: 0 });
      case "Series":
        return okJson({
          Items: [{ Id: "jf-show-1", Name: "Show One", ProviderIds: { Tmdb: "1399" } }],
          TotalRecordCount: 1,
        });
      case "Episode":
        return okJson({
          Items: [{ SeriesId: "jf-show-1", ParentIndexNumber: 1, IndexNumber: 1 }],
          TotalRecordCount: 1,
        });
      default:
        throw new Error(`unexpected Jellyfin fetch ${url}`);
    }
  };
}
const episodeFetches = () =>
  fetchCalls.filter((c) => c.url.pathname === "/Items" && c.url.searchParams.get("IncludeItemTypes") === "Episode");

// Wire payloads + the exact rows the route must derive from them (including the
// sanitizeStr `<>`-strip and the epoch-seconds → Date conversion).
const PLEX_ITEM_FULL = {
  ratingKey: "rk603", type: "movie", title: "Evil <Movie> One", year: 1999,
  summary: "A hacker learns the truth.", contentRating: "R", addedAt: 1_700_000_000,
  Guid: [{ id: "tmdb://603" }],
  Media: [{ Part: [{ file: "/data/movies/one.mkv" }] }],
};
const PLEX_ITEM_MIN = { ratingKey: "rk604", type: "movie", title: "Two", Guid: [{ id: "tmdb://604" }] };
const PLEX_ROW_603 = {
  // serverInstance is part of every row pin: the deletes on these routes are scoped
  // to the instance, so a row written without it lands on the DEFAULT server and
  // silently relocates a named server's whole library.
  tmdbId: 603, serverInstance: "", mediaType: "MOVIE", filePath: "/data/movies/one.mkv", plexRatingKey: "rk603", plexRatingKeys: ["rk603"],
  title: "Evil Movie One", year: "1999", overview: "A hacker learns the truth.",
  contentRating: "R", addedAt: new Date(1_700_000_000 * 1000),
};
const PLEX_ROW_604 = {
  tmdbId: 604, serverInstance: "", mediaType: "MOVIE", filePath: null, plexRatingKey: "rk604", plexRatingKeys: ["rk604"],
  title: "Two", year: null, overview: null, contentRating: null, addedAt: null,
};

const JF_ITEM_FULL = {
  Id: "jf-550", Name: "Fight <b>Club</b>", Path: "/media/movies/fc.mkv", ProductionYear: 1999,
  Overview: "Rules apply.", OfficialRating: "R", CommunityRating: 8.8,
  DateCreated: "2026-07-01T00:00:00.000Z", ProviderIds: { Tmdb: "550" },
};
const JF_ITEM_MIN = { Id: "jf-551", Name: "Second", ProviderIds: { Tmdb: "551" } };
// jellyfinItemIds carries EVERY id the title occupies, the stored one included
// (guardrail 37) — a single-copy item is therefore a one-element array, not [].
const JF_ROW_550 = {
  tmdbId: 550, serverInstance: "", mediaType: "MOVIE", filePath: "/media/movies/fc.mkv", jellyfinItemId: "jf-550",
  jellyfinItemIds: ["jf-550"],
  title: "Fight bClub/b", year: "1999", overview: "Rules apply.", contentRating: "R",
  communityRating: 8.8, addedAt: new Date("2026-07-01T00:00:00.000Z"),
};
const JF_ROW_551 = {
  tmdbId: 551, serverInstance: "", mediaType: "MOVIE", filePath: null, jellyfinItemId: "jf-551",
  jellyfinItemIds: ["jf-551"],
  title: "Second", year: null, overview: null, contentRating: null,
  communityRating: null, addedAt: null,
};

// ── assertion helpers ───────────────────────────────────────────────────────
const LIBRARY_MODELS = ["plexLibraryItem", "jellyfinLibraryItem"] as const;

function opsFor(model: string, method?: string): Op[] {
  return transactions
    .flatMap((t) => t.ops)
    .filter((o) => o.model === model && (method === undefined || o.method === method));
}

// The transaction that touched a library table (the episode-cache
// fire-and-forget writes only tVEpisodeCache, so this filter isolates the
// library write cleanly).
function libraryTx(model: (typeof LIBRARY_MODELS)[number]): TxRecord {
  const matches = transactions.filter((t) => t.ops.some((o) => o.model === model));
  assert.equal(matches.length, 1, `expected exactly one ${model} transaction, saw ${matches.length}`);
  return matches[0];
}

function assertNoLibraryDeletes(model: (typeof LIBRARY_MODELS)[number]): void {
  assert.equal(
    opsFor(model, "deleteMany").length,
    0,
    `guardrail 13 violated: the recentOnly path issued a ${model}.deleteMany — recentOnly is ` +
      "insert-only, and a delete here nukes the whole library whenever the 2h window is empty",
  );
}

function ledgerFor(target: string): ReturnType<typeof parseCronLastRun> {
  const write = settingUpserts.filter((u) => u.key === `cron:lastRun:${target}`).at(-1);
  return write ? parseCronLastRun(write.value) : null;
}

async function bodyOf(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

// Let the episode-cache fire-and-forget (and void logAudit) settle before
// assertions / the next test's reset — the route deliberately does not await
// them.
async function settleFireAndForget(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

beforeEach(() => {
  pgLockCalls.length = 0;
  lockClients.clear();
  lockAcquire = () => true;
  resetLogDedup(); // warnOnChange is process-wide; a prior test's signature must not mute this one's warn
  fetchCalls.length = 0;
  warns.length = 0;
  errors.length = 0;
  transactions.length = 0;
  rawStatements.length = 0;
  settingUpserts.length = 0;
  auditRows.length = 0;
  settings.clear();
  existingPlexByType.clear();
  plexRowsUnderLegacyKeys = 0;
  existingJellyfinByType.clear();
  storedJellyfinRows.length = 0;
  storedPlexRows.length = 0;
  plexFindManyWheres.length = 0;
  failCreateManyOn = null;
  failSwapOnTables.clear();
  libraryStagingLoads.length = 0;
  libraryStagingDeletes.length = 0;
  episodeStagingLoads.length = 0;
  episodeStagingRows.length = 0;
  episodeStagingDeletes.length = 0;
  pendingRequests = [];
  requesterRows = [];
  sonarrWantedRows.length = 0;
  requestUpdateManys.length = 0;
  mediaRequestFindManyWheres.length = 0;
  casCalls = 0;
  casStatements.length = 0;
  casWinnerIds = [];
  deletionVoteDeleteWheres.length = 0;
  settingDeleteManyWheres.length = 0;
  notificationCreateManyData.length = 0;
  respond = (url) => {
    throw new Error(`unexpected fetch ${url} — script a responder for this test`);
  };
});

// ── auth gating (guardrail 6: the routes funnel through isCronAuthorized) ───

test("unauthenticated POST → 403 Forbidden before any body read, fetch, DB write, or ledger record", async () => {
  for (const [label, post] of [["plex", postPlexSync], ["jellyfin", postJellyfinSync]] as const) {
    const res = await post(label === "plex" ? plexReq() : jfReq());
    assert.equal(res.status, 403, `${label}: unauthenticated must be 403`);
    assert.deepEqual(await bodyOf(res), { error: "Forbidden" });
  }
  await settleFireAndForget();
  assert.equal(fetchCalls.length, 0, "the auth gate must run before any upstream fetch");
  assert.equal(transactions.length, 0, "no DB transaction may run for an unauthorized caller");
  assert.equal(settingUpserts.length, 0, "withCronRunRecording must not be entered pre-auth (no ledger row)");
  assert.equal(auditRows.length, 0);
});

test("a wrong bearer secret → 403 with zero fetches (route wiring; compare internals owned by cron-auth tests)", async () => {
  const headers = { authorization: "Bearer definitely-not-the-cron-secret-0123456789" };
  for (const [label, post] of [["plex", postPlexSync], ["jellyfin", postJellyfinSync]] as const) {
    const res = await post(label === "plex" ? plexReq({ headers }) : jfReq({ headers }));
    assert.equal(res.status, 403, `${label}: a wrong secret must fail closed`);
  }
  assert.equal(fetchCalls.length, 0);
  assert.equal(transactions.length, 0);
});

test("Bearer CRON_SECRET authorizes; an unconfigured source then 400s with zero fetches and an ok:false ledger row", async () => {
  // No plexServerUrl/jellyfinUrl Settings at all. 400 (not 403) proves the auth
  // gate opened; the config guard must reject before any upstream request.
  const plexRes = await postPlexSync(plexReq({ headers: AS_CRON }));
  assert.equal(plexRes.status, 400);
  assert.deepEqual(await bodyOf(plexRes), { error: "Plex server not configured" });

  const jfRes = await postJellyfinSync(jfReq({ headers: AS_CRON }));
  assert.equal(jfRes.status, 400);
  assert.deepEqual(await bodyOf(jfRes), { error: "Jellyfin server not configured" });

  await settleFireAndForget();
  assert.equal(fetchCalls.length, 0, "an unconfigured source must never be fetched");
  assert.equal(transactions.length, 0);
  // The routes' withCronRunRecording targets are pinned here: per-route ledger
  // keys, recording the 400 as a failed run (status >= 400 ⇒ ok:false).
  assert.equal(ledgerFor("plex-sync")?.ok, false);
  assert.equal(ledgerFor("jellyfin-sync")?.ok, false);
});

test("an ADMIN cookie session (DB-checked, same-origin) authorizes and attributes a LIBRARY_SYNC audit row; a USER session cannot sync", async () => {
  configurePlex();
  respond = plexMovieResponder([PLEX_ITEM_FULL, PLEX_ITEM_MIN]);
  const admin = await mintSession("ADMIN");
  const adminHeaders = {
    cookie: `${COOKIE}=${admin.token}`,
    origin: "http://localhost:3000", // isCronAuthorized's admin path enforces same-origin
  };
  const res = await postPlexSync(plexReq({ headers: adminHeaders, body: JSON.stringify({ full: true }) }));
  assert.equal(res.status, 200);
  assert.deepEqual(await bodyOf(res), {
    scanned: { movies: 2, tv: 0 },
    checked: 0,
    marked: 0,
    full: true,
  });
  await settleFireAndForget();
  assert.equal(auditRows.length, 1, "an admin-triggered sync must write the LIBRARY_SYNC audit row");
  assert.equal(auditRows[0].action, "LIBRARY_SYNC");
  assert.equal(auditRows[0].target, "sync:plex");
  assert.equal(auditRows[0].userId, admin.userId);
  // The row records WHICH write mode ran, like the Jellyfin twin's — an admin
  // reading the audit log can tell a full replace from an incremental add.
  assert.equal((JSON.parse(auditRows[0].details as string) as { full?: boolean }).full, true);

  // A plain USER session must not drive a sync — 403, no further audit.
  const user = await mintSession("USER");
  const denied = await postPlexSync(
    plexReq({ headers: { cookie: `${COOKIE}=${user.token}`, origin: "http://localhost:3000" } }),
  );
  assert.equal(denied.status, 403);
  await settleFireAndForget();
  assert.equal(auditRows.length, 1);
});

// ── guardrail 13: the { full: true } body flag and its two write modes ──────

test("plex { full: true } → /all fetch and a full replace: deleteMany + repopulate INSIDE ONE transaction with BATCH_TX_TIMEOUT", async () => {
  configurePlex();
  respond = plexMovieResponder([PLEX_ITEM_FULL, PLEX_ITEM_MIN]);
  const res = await postPlexSync(plexReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }));
  assert.equal(res.status, 200);
  assert.deepEqual(await bodyOf(res), { scanned: { movies: 2, tv: 0 }, checked: 0, marked: 0, full: true });
  await settleFireAndForget();

  // The full flag reaches the fetch layer: the movie page is /all, never the
  // recentOnly /recentlyAdded window. Exactly two requests — one sections
  // listing, one movie page (the pre-fetched sections list is reused by the TV
  // and episode passes, which have no show sections to visit).
  const paths = fetchCalls.map((c) => c.url.pathname);
  assert.equal(fetchCalls.length, 2);
  assert.ok(paths.includes("/library/sections/1/all"), "full sync must page the /all listing");
  assert.ok(!paths.some((p) => p.includes("recentlyAdded")), "full sync must not use /recentlyAdded");

  // Atomicity structure (guardrail 13): the wholesale delete and the repopulate
  // share one $transaction callback under the Plex advisory lock — if the
  // insert fails, Postgres rolls the delete back and the library survives.
  const tx = libraryTx("plexLibraryItem");
  assert.equal(tx.timeout, BATCH_TX_TIMEOUT, "library-sized writes must pass BATCH_TX_TIMEOUT (guardrail 4)");
  assert.equal(BATCH_TX_TIMEOUT, 30_000);
  assert.deepEqual(tx.ops.slice(0, 2), [
    { model: "$executeRaw", method: "raw", args: "SELECT pg_advisory_xact_lock(2001, 1)" },
    // Scoped to the instance being resynced — the default ("") here, since the
    // body names no instance. An unscoped delete would also wipe every named
    // server's rows.
    { model: "plexLibraryItem", method: "deleteMany", args: { where: { serverInstance: "" } } },
  ]);
  // The repopulate is the staged swap's server-side INSERT ... SELECT — the
  // transaction never carries row data (tests/library-swap.test.mts).
  assert.equal(tx.ops.length, 3, "lock, one scoped delete, one swap insert — nothing else in the transaction");
  assert.match(String(tx.ops[2].args), SWAP_INSERT.PlexLibraryItem);
  // Field mapping pinned on the STAGED rows (loaded outside the transaction):
  // tmdb guid → tmdbId, sanitizeStr strips <>, year stringified, addedAt
  // epoch-seconds → Date, absent fields → null.
  assert.deepEqual(stagedLibraryRows("plexLibraryItemStaging"), [PLEX_ROW_603, PLEX_ROW_604]);

  assert.ok(settings.has("lastPlexSyncSucceededAt"), "success must stamp the orchestrator-staleness marker");
  assert.equal(ledgerFor("plex-sync")?.ok, true);
  assert.equal(auditRows.length, 0, "a CRON_SECRET run has no session to attribute — no audit row");
});

test("plex bodyless POST is recentOnly: /recentlyAdded fetch, insert-only of NEW tmdbIds, and ONLY the ratingKey-scoped stale-mapping clear", async () => {
  configurePlex();
  existingPlexByType.set("MOVIE", [603]); // tmdb 603 already in the library
  respond = plexMovieResponder([PLEX_ITEM_FULL, PLEX_ITEM_MIN]);
  const res = await postPlexSync(plexReq({ headers: AS_CRON })); // no body ⇒ recentOnly
  assert.equal(res.status, 200);
  assert.deepEqual(await bodyOf(res), { scanned: { movies: 2, tv: 0 }, checked: 0, marked: 0, full: false });
  await settleFireAndForget();

  const paths = fetchCalls.map((c) => c.url.pathname);
  assert.ok(paths.includes("/library/sections/1/recentlyAdded"), "recentOnly must page /recentlyAdded");
  assert.ok(!paths.includes("/library/sections/1/all"), "recentOnly must not page the full /all listing");

  // Insert-only: the already-present tmdbId is filtered out, so only 604 is
  // inserted (skipDuplicates on, per batchCreateMany).
  const creates = opsFor("plexLibraryItem", "createMany");
  assert.deepEqual(
    creates.map((c) => c.args),
    [{ data: [PLEX_ROW_604], skipDuplicates: true }],
    "recentOnly must insert only rows whose tmdbId is not already in the library",
  );

  // Guardrail 13: the ONLY delete the Plex recentOnly path may issue is the
  // stale plexRatingKey→tmdbId mapping clear, scoped to EXACTLY the incoming
  // batch's ratingKeys AND to the default instance (ratingKeys are server-local
  // integers, so a named instance can legitimately hold the same key for a
  // different title). Any wholesale (mediaType-scoped or unscoped) deleteMany
  // here is the library-nuking bug the guardrail exists to prevent.
  // With no stored row holding an incoming key, there is nothing to clear: the
  // holders read is the only statement, scoped to the batch's keys and instance.
  assert.deepEqual(
    opsFor("plexLibraryItem", "findMany").filter((o) => (o.args as { select?: { plexRatingKeys?: boolean } }).select?.plexRatingKeys).map((o) => o.args),
    [{
      where: { serverInstance: "", plexRatingKey: { in: ["rk604"] } },
      select: { tmdbId: true, mediaType: true, plexRatingKey: true, plexRatingKeys: true },
    }],
  );
  assert.deepEqual(
    opsFor("plexLibraryItem", "deleteMany"),
    [],
    "guardrail 13 violated: the Plex recentOnly path may only clear stale mappings for the " +
      "incoming batch's ratingKeys (default instance only) — any other deleteMany nukes the library when the window is empty",
  );
});

test("plex recentOnly clears a RE-IDENTIFIED mapping by every copy (guardrail 37c): a row keeping another copy is narrowed, never deleted", async () => {
  configurePlex();
  respond = plexMovieResponder([PLEX_ITEM_FULL, PLEX_ITEM_MIN]); // rk603 → 603, rk604 → 604
  storedPlexRows.push(
    // Its only copy now arrives as 604: the old title is gone from this server.
    { tmdbId: 900, mediaType: "MOVIE", serverInstance: "", plexRatingKey: "rk604", plexRatingKeys: ["rk604"] },
    // A legacy row (no copies recorded): its canonical key is its only key.
    { tmdbId: 903, mediaType: "MOVIE", serverInstance: "", plexRatingKey: "rk603", plexRatingKeys: [] },
    // Its canonical copy moved, but a second copy (another section) is still 901.
    { tmdbId: 901, mediaType: "MOVIE", serverInstance: "", plexRatingKey: "rk603", plexRatingKeys: ["rk603", "rk-901-4k"] },
    // Another server's row is never read (ratingKeys are server-local).
    { tmdbId: 902, mediaType: "MOVIE", serverInstance: "remote", plexRatingKey: "rk604", plexRatingKeys: ["rk604"] },
  );

  const res = await postPlexSync(plexReq({ headers: AS_CRON })); // no body ⇒ recentOnly
  assert.equal(res.status, 200);
  await settleFireAndForget();

  const tx = libraryTx("plexLibraryItem");
  assert.deepEqual(
    tx.ops.map((o) => `${o.model}.${o.method}`),
    ["$executeRaw.raw", "plexLibraryItem.findMany", "plexLibraryItem.deleteMany", "plexLibraryItem.updateMany", "plexLibraryItem.createMany"],
    "lock first, then the read, the clear, the narrowing and the insert — one statement at a time in ONE transaction",
  );
  assert.deepEqual(
    opsFor("plexLibraryItem", "deleteMany").map((o) => o.args),
    [{ where: { serverInstance: "", OR: [{ tmdbId: 900, mediaType: "MOVIE" }, { tmdbId: 903, mediaType: "MOVIE" }] } }],
    "only the rows whose every copy was re-identified, scoped to this server",
  );
  assert.deepEqual(
    opsFor("plexLibraryItem", "updateMany").map((o) => o.args),
    [{
      where: { serverInstance: "", tmdbId: 901, mediaType: "MOVIE" },
      data: { plexRatingKey: "rk-901-4k", plexRatingKeys: ["rk-901-4k"], filePath: null },
    }],
    "the row keeping a copy loses only the moved key and falls back to its next copy",
  );
});

test("a named instance resyncs ITS OWN rows: config, selection and every delete follow the slug", async () => {
  configurePlex();
  settings.set("plexRemoteServerUrl", PLEX_BASE);
  settings.set("plexRemoteAdminToken", "plex-admin-token-remote");
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  // A REAL Plex metadata item: tmdbId is carried in Guid, so a bare
  // `{ tmdbId, ratingKey }` parses to nothing and the library comes back empty.
  // The delete assertions below pass either way (a full replace deletes
  // unconditionally), so an empty fixture silently made this test weaker than it
  // reads — the insert assertions are what require real rows.
  respond = plexMovieResponder([
    { ratingKey: "rk700", type: "movie", title: "Seven Hundred", Guid: [{ id: "tmdb://700" }] },
  ]);

  const res = await postPlexSync(plexReq({ headers: AS_CRON, body: JSON.stringify({ full: true, instance: "remote" }) }));
  assert.equal(res.status, 200);
  await settleFireAndForget();

  // Every scoped write must name the instance being resynced. A delete that
  // still said "" would wipe the DEFAULT server's library on a resync the admin
  // aimed at a different server entirely.
  const deletes = opsFor("plexLibraryItem", "deleteMany");
  assert.ok(deletes.length > 0, "a full resync must delete before repopulating");
  for (const d of deletes) {
    const where = (d.args as { where?: { serverInstance?: unknown } }).where ?? {};
    assert.equal(where.serverInstance, "remote", `a delete escaped the instance scope: ${JSON.stringify(where)}`);
  }

  // ...and so must every INSERTED row. Scoped deletes with UNSCOPED inserts is
  // strictly worse than doing neither: the named server's rows are deleted and
  // re-created under the schema default "", relocating its entire library onto the
  // DEFAULT server — which un-restricts a restricted server (slug "" is visible to
  // everyone) and drops its server-local ratingKeys into the default's namespace.
  const staged = stagedLibraryRows<{ serverInstance?: unknown }>("plexLibraryItemStaging");
  assert.ok(staged.length > 0, "a full resync must repopulate");
  for (const row of staged) {
    assert.equal(row.serverInstance, "remote", `an inserted row escaped the instance scope: ${JSON.stringify(row)}`);
  }
});

// ── the orchestrator-staleness stamp means ONE thing: a FULL replace of the DEFAULT ──
// The orchestrator's `lastPlexSyncSucceededAt` means "every configured instance
// synced clean this run", and its 24h-stale fallback (plexStale → a Plex-pinned
// requester may be notified off Jellyfin alone) can only fire once that stamp
// ages. A per-source resync that stamped on ANY success broke it two ways: an
// hourly `{instance:"remote"}` call kept the stamp fresh for as long as the
// DEFAULT server stayed down (the fallback never fired — the starvation it exists
// to end), and a bodiless recentOnly run stamped off an insert-only window that
// is not a complete picture of the library.

test("a bodiless recentOnly resync does NOT stamp last-success on either source — only a full replace proves the library picture", async () => {
  configurePlex();
  respond = plexMovieResponder([PLEX_ITEM_FULL, PLEX_ITEM_MIN]);
  const plexRes = await postPlexSync(plexReq({ headers: AS_CRON })); // no body ⇒ recentOnly
  assert.equal(plexRes.status, 200);
  assert.equal((await bodyOf(plexRes)).full, false);
  assert.ok(!settings.has("lastPlexSyncSucceededAt"), "an insert-only window must not refresh the orchestrator's staleness marker");
  assert.equal(ledgerFor("plex-sync")?.ok, true, "the run itself still records as a success");

  configureJellyfin();
  respond = jellyfinMovieResponder([JF_ITEM_FULL, JF_ITEM_MIN]);
  const jfRes = await postJellyfinSync(jfReq({ headers: AS_CRON })); // no body ⇒ recentOnly
  assert.equal(jfRes.status, 200);
  assert.equal((await bodyOf(jfRes)).full, false);
  assert.ok(!settings.has("lastJellyfinSyncSucceededAt"));
  await settleFireAndForget();
});

test("a NAMED instance's full resync does NOT stamp last-success — the stamp is about the default server the fallback waits on", async () => {
  configurePlex();
  settings.set("plexRemoteServerUrl", PLEX_BASE);
  settings.set("plexRemoteAdminToken", "plex-admin-token-remote");
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  respond = plexMovieResponder([
    { ratingKey: "rk700", type: "movie", title: "Seven Hundred", Guid: [{ id: "tmdb://700" }] },
  ]);

  const res = await postPlexSync(plexReq({ headers: AS_CRON, body: JSON.stringify({ full: true, instance: "remote" }) }));
  assert.equal(res.status, 200);
  await settleFireAndForget();
  assert.ok(stagedLibraryRows("plexLibraryItemStaging").length > 0, "control: the named server WAS resynced");
  assert.ok(!settings.has("lastPlexSyncSucceededAt"), "a healthy named server says nothing about the default one");
});

test("the DEFAULT server's full resync does NOT stamp last-success while another server is registered — that server may be the one that is down", async () => {
  // The orchestrator stamps only when EVERY configured instance synced clean. A
  // stamp from the default alone kept plexStale false for 24h while a named
  // server was down, holding back the fallback that notifies its pinned users.
  configurePlex();
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  respond = plexMovieResponder([PLEX_ITEM_FULL]);
  const plexRes = await postPlexSync(plexReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }));
  assert.equal(plexRes.status, 200);
  await settleFireAndForget();
  assert.ok(stagedLibraryRows("plexLibraryItemStaging").length > 0, "control: the default server WAS resynced");
  assert.ok(!settings.has("lastPlexSyncSucceededAt"), "one server's success says nothing about the other's");

  configureJellyfin();
  settings.set("jellyfinInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  respond = jellyfinMovieResponder([JF_ITEM_FULL]);
  const jfRes = await postJellyfinSync(jfReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }));
  assert.equal(jfRes.status, 200);
  await settleFireAndForget();
  assert.ok(stagedLibraryRows("jellyfinLibraryItemStaging").length > 0, "control: the default server WAS resynced");
  assert.ok(!settings.has("lastJellyfinSyncSucceededAt"));
});

test("a malformed instance slug is REJECTED, never coerced to the default", async () => {
  // Coercion would aim a destructive scoped delete at the default server on a
  // request that named something else — the worst possible reading of bad input.
  configurePlex();
  respond = plexMovieResponder([]);
  const res = await postPlexSync(plexReq({ headers: AS_CRON, body: JSON.stringify({ full: true, instance: "../../etc" }) }));
  assert.equal(res.status, 400);
  const deletes = opsFor("plexLibraryItem", "deleteMany");
  assert.equal(deletes.length, 0, "a rejected request must not have deleted anything");
});

test("with a SECOND Plex server registered, a resync leaves the shared TVEpisodeCache alone", async () => {
  // TVEpisodeCache has no serverInstance: every Plex server shares one
  // `source: "plex"` namespace. This route used to delete that namespace
  // unscoped and repopulate from one server, destroying every other server's
  // episode rows until the next orchestrator run. It can only own the cache when
  // it is the only Plex server.
  configurePlex();
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  respond = plexMovieResponder([{ tmdbId: 700, ratingKey: "rk700" }]);

  const res = await postPlexSync(plexReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }));
  assert.equal(res.status, 200);
  await settleFireAndForget();

  const episodeOps = transactions.flatMap((t) => t.ops).filter((o) => o.model === "tVEpisodeCache");
  assert.deepEqual(episodeOps, [], "the shared episode cache must not be touched while another Plex server exists");
});

test("as the ONLY Plex server it still rewrites the episode cache — single-server behaviour is unchanged", async () => {
  configurePlex();
  respond = plexMovieResponder([{ tmdbId: 700, ratingKey: "rk700" }]);

  const res = await postPlexSync(plexReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }));
  assert.equal(res.status, 200);
  await settleFireAndForget();

  assert.ok(
    transactions.flatMap((t) => t.ops).some((o) => o.model === "tVEpisodeCache" && o.method === "deleteMany"),
    "a lone Plex server must still maintain the episode cache, exactly as before",
  );
});

// One movie section (empty) + one show section with TMDB-identified shows
// whose type=4 episode listing carries on-disk files — the data the full
// path's show file-path patch runs on.
function plexShowResponder(shows: Array<{ ratingKey: string; tmdbId: number; file: string }>): (url: URL) => Response {
  return (url) => {
    if (url.pathname === "/library/sections") {
      return okJson({ MediaContainer: { Directory: [
        { key: "1", title: "Movies", type: "movie" },
        { key: "2", title: "TV", type: "show" },
      ] } });
    }
    if (url.pathname === "/library/sections/1/all") return okJson({ MediaContainer: { totalSize: 0, Metadata: [] } });
    if (url.pathname === "/library/sections/2/all" && url.searchParams.get("type") === "2") {
      return okJson({ MediaContainer: {
        totalSize: shows.length,
        Metadata: shows.map((s) => ({ ratingKey: s.ratingKey, type: "show", title: `Show ${s.tmdbId}`, Guid: [{ id: `tmdb://${s.tmdbId}` }] })),
      } });
    }
    if (url.pathname === "/library/sections/2/all" && url.searchParams.get("type") === "4") {
      return okJson({ MediaContainer: {
        totalSize: shows.length,
        Metadata: shows.map((s) => ({ grandparentRatingKey: s.ratingKey, parentIndex: 1, index: 1, Media: [{ Part: [{ file: s.file }] }] })),
      } });
    }
    throw new Error(`unexpected Plex fetch ${url}`);
  };
}

test("plex { full: true } show file-path patch: ONE VALUES-joined UPDATE for every show (never one updateMany per show), default-instance-scoped and filePath-IS-NULL-guarded", async () => {
  configurePlex();
  respond = plexShowResponder([
    { ratingKey: "show-a", tmdbId: 1399, file: "/tv/a/s01e01.mkv" },
    { ratingKey: "show-b", tmdbId: 1400, file: "/tv/b/s01e01.mkv" },
  ]);

  const res = await postPlexSync(plexReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }));
  assert.equal(res.status, 200);
  await settleFireAndForget();

  // The full replace wrote the show rows pathless (the TV walk reads no
  // path) …
  const tvRows = stagedLibraryRows<{ mediaType: string; plexRatingKey: string; filePath: string | null }>("plexLibraryItemStaging")
    .filter((r) => r.mediaType === "TV");
  assert.deepEqual(tvRows.map((r) => [r.plexRatingKey, r.filePath]).sort(), [["show-a", null], ["show-b", null]]);
  // … and the patch that follows the episode walk is ONE statement, not a
  // per-show updateMany loop inside a BATCH_TX_TIMEOUT transaction.
  assert.deepEqual(opsFor("plexLibraryItem", "updateMany"), [], "never one updateMany per show");
  const patches = rawStatements.filter((r) => r.sql.includes('UPDATE "PlexLibraryItem"'));
  assert.equal(patches.length, 1, "one VALUES-joined UPDATE for the whole instance");
  const [patch] = patches;
  assert.ok(patch.sql.includes('"filePath" IS NULL'), "the concurrent-writer no-op guard must survive");
  assert.ok(patch.sql.includes('"serverInstance" = '), "must stay instance-scoped");
  assert.ok(patch.values.includes(""), "the default instance's slug is bound");
  for (const v of ["show-a", "show-b", "/tv/a/s01e01.mkv", "/tv/b/s01e01.mkv"]) assert.ok(patch.values.includes(v), `${v} bound`);
});

test("with a SECOND Jellyfin server registered, a resync leaves the shared TVEpisodeCache alone — and never walks the Episode list", async () => {
  // Same shared-namespace reasoning as the Plex twin above. The ownership check
  // has to run BEFORE the fetch, not inside the .then(): deciding afterwards
  // page-walked every Episode in the library against the upstream server and then
  // discarded the whole result.
  configureJellyfin();
  settings.set("jellyfinInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  respond = jellyfinSeriesResponder();

  const res = await postJellyfinSync(jfReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }));
  assert.equal(res.status, 200);
  await settleFireAndForget();

  const episodeOps = transactions.flatMap((t) => t.ops).filter((o) => o.model === "tVEpisodeCache");
  assert.deepEqual(episodeOps, [], "the shared episode cache must not be touched while another Jellyfin server exists");
  assert.equal(
    episodeFetches().length,
    0,
    "a resync that cannot own the episode cache must not pay for the library-wide Episode walk",
  );
});

test("guardrail 7b: the 'leaving the episode cache to the orchestrator' warning is logged once per server count, not on every resync", async () => {
  configurePlex();
  configureJellyfin();
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  settings.set("jellyfinInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  for (let i = 0; i < 2; i++) {
    respond = plexMovieResponder([]);
    assert.equal((await postPlexSync(plexReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }))).status, 200);
    respond = jellyfinMovieResponder([]);
    assert.equal((await postJellyfinSync(jfReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }))).status, 200);
    await settleFireAndForget();
  }
  const ownerLines = (prefix: string) => warns.filter((w) => w.startsWith(prefix) && w.includes("leaving the shared TVEpisodeCache"));
  assert.equal(ownerLines("[sync/plex]").length, 1, warns.join(" | "));
  assert.equal(ownerLines("[sync/jellyfin]").length, 1, warns.join(" | "));
});

test("as the ONLY Jellyfin server it still walks episodes and rewrites the cache — single-server behaviour is unchanged", async () => {
  configureJellyfin();
  respond = jellyfinSeriesResponder();

  const res = await postJellyfinSync(jfReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }));
  assert.equal(res.status, 200);
  await settleFireAndForget();

  assert.equal(episodeFetches().length, 1, "a lone Jellyfin server must still walk the Episode list");
  assert.ok(
    transactions.flatMap((t) => t.ops).some((o) => o.model === "tVEpisodeCache" && o.method === "deleteMany"),
    "a lone Jellyfin server must still maintain the episode cache, exactly as before",
  );
});

test("an UNREADABLE server registry never makes a Resync the episode cache's owner, on either source", async () => {
  // An unreadable registry lists only the default server. Counted as it is, a
  // default-server Resync read as the only server, rewrote the shared namespace
  // from itself and wiped every named server's episodes; it also stamped the
  // orchestrator's last-success as if it had the whole picture.
  configurePlex();
  configureJellyfin();
  settings.set("plexInstances", "{not json");
  settings.set("jellyfinInstances", "{not json");

  respond = plexMovieResponder([PLEX_ITEM_FULL]);
  assert.equal((await postPlexSync(plexReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }))).status, 200);
  respond = jellyfinSeriesResponder();
  assert.equal((await postJellyfinSync(jfReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }))).status, 200);
  await settleFireAndForget();

  assert.ok(stagedLibraryRows("plexLibraryItemStaging").length > 0, "control: the default Plex server WAS resynced");
  assert.ok(stagedLibraryRows("jellyfinLibraryItemStaging").length > 0, "control: the default Jellyfin server WAS resynced");
  assert.deepEqual(transactions.flatMap((t) => t.ops).filter((o) => o.model === "tVEpisodeCache"), [], "the shared episode cache is left alone");
  assert.deepEqual(episodeStagingLoads, [], "no whole-source episode rewrite was staged");
  assert.equal(episodeFetches().length, 0, "no Episode walk is paid for a cache it will not write");
  assert.ok(!settings.has("lastPlexSyncSucceededAt"), "no complete-picture stamp without the registry");
  assert.ok(!settings.has("lastJellyfinSyncSucceededAt"));
  assert.ok(warns.some((w) => w.startsWith("[sync/plex] the Plex server registry could not be read")), warns.join(" | "));
  assert.ok(warns.some((w) => w.startsWith("[sync/jellyfin] the Jellyfin server registry could not be read")), warns.join(" | "));
});

test("jellyfin recentOnly with a small windowed series set fetches episodes PER SERIES (ParentId-scoped), never the library-wide walk", async () => {
  // getJellyfinTVEpisodes page-walks EVERY Episode in the library and filters
  // client-side — the right shape for a full sync, but the 2h recentOnly window
  // typically holds 1-2 shows, so the walk cost scaled with the whole library to
  // rewrite a couple of rows. At ≤50 windowed series the route fetches each
  // series' episodes directly instead (the fix-match pattern).
  configureJellyfin();
  respond = jellyfinSeriesResponder();

  const res = await postJellyfinSync(jfReq({ headers: AS_CRON })); // no body ⇒ recentOnly
  assert.equal(res.status, 200);
  await settleFireAndForget();

  const eps = episodeFetches();
  assert.equal(eps.length, 1, "one windowed series ⇒ exactly one episode fetch");
  assert.equal(
    eps[0].url.searchParams.get("ParentId"),
    "jf-show-1",
    "the episode fetch must be ParentId-scoped to the windowed series, not a library-wide Episode walk",
  );

  // Episode-tuple-scoped delete + insert (never a tmdbId-wide delete — see the
  // multi-library test below).
  const epOps = transactions.flatMap((t) => t.ops).filter((o) => o.model === "tVEpisodeCache");
  assert.deepEqual(
    epOps.map((o) => ({ method: o.method, args: o.args })),
    [
      // The stored rows of the tuples it re-inserts: their earliest arrival and
      // warmed metadata are kept.
      { method: "findMany", args: { where: { source: "jellyfin", OR: [{ tmdbId: 1399, seasonNumber: 1, episodeNumber: { in: [1] } }] }, select: { tmdbId: true, seasonNumber: true, episodeNumber: true, addedAt: true, episodeName: true, airDate: true, stillPath: true, runtime: true, overview: true } } },
      { method: "deleteMany", args: { where: { source: "jellyfin", OR: [{ tmdbId: 1399, seasonNumber: 1, episodeNumber: { in: [1] } }] } } },
      // addedAt from the per-show helper's DateCreated (the fixture serves none ⇒ null).
      { method: "createMany", args: { data: [{ source: "jellyfin", tmdbId: 1399, seasonNumber: 1, episodeNumber: 1, addedAt: null }], skipDuplicates: true } },
    ],
  );
});

test("jellyfin recentOnly episode refresh deletes ONLY the episodes it re-inserts — another library copy's seasons survive (guardrail 37)", async () => {
  // The MinDateLastSaved window returns only the copy of a show saved in the last
  // 2h. A show split across two libraries (copy A: seasons 1-2, old; copy B:
  // season 3, recent) yields only copy B's episodes here, so a tmdbId-wide delete
  // wiped seasons 1-2 from TVEpisodeCache until the next full rebuild.
  configureJellyfin();
  respond = (url) => {
    if (url.pathname !== "/Items") throw new Error(`unexpected Jellyfin fetch ${url}`);
    switch (url.searchParams.get("IncludeItemTypes")) {
      case "Movie":
        return okJson({ Items: [], TotalRecordCount: 0 });
      case "Series":
        return okJson({
          Items: [{ Id: "jf-show-b", Name: "Show One", ProviderIds: { Tmdb: "1399" } }],
          TotalRecordCount: 1,
        });
      case "Episode":
        return okJson({
          Items: [
            { SeriesId: "jf-show-b", ParentIndexNumber: 3, IndexNumber: 1 },
            { SeriesId: "jf-show-b", ParentIndexNumber: 3, IndexNumber: 2 },
          ],
          TotalRecordCount: 2,
        });
      default:
        throw new Error(`unexpected Jellyfin fetch ${url}`);
    }
  };

  const res = await postJellyfinSync(jfReq({ headers: AS_CRON })); // no body ⇒ recentOnly
  assert.equal(res.status, 200);
  await settleFireAndForget();

  const deletes = transactions
    .flatMap((t) => t.ops)
    .filter((o) => o.model === "tVEpisodeCache" && o.method === "deleteMany");
  assert.equal(deletes.length, 1);
  assert.deepEqual(
    deletes[0].args,
    { where: { source: "jellyfin", OR: [{ tmdbId: 1399, seasonNumber: 3, episodeNumber: { in: [1, 2] } }] } },
    "the recentOnly delete must be scoped to the re-inserted episode tuples, never the whole tmdbId",
  );
});

test("plex recentOnly merges ONLY the window's shows into the episode cache — no whole-library show walk and no whole-source rewrite (guardrail 13)", async () => {
  // A recentOnly resync used to rebuild the WHOLE show map and rewrite the
  // whole Plex episode cache, however small the window. It now walks only the
  // shows /recentlyAdded returned and merges their episodes in, scoped to the
  // tuples it re-inserts.
  configurePlex();
  respond = (url) => {
    if (url.pathname === "/library/sections") {
      return okJson({ MediaContainer: { Directory: [
        { key: "1", title: "Movies", type: "movie" },
        { key: "2", title: "TV", type: "show" },
      ] } });
    }
    if (url.pathname === "/library/sections/1/recentlyAdded") return okJson({ MediaContainer: { totalSize: 0, Metadata: [] } });
    if (url.pathname === "/library/sections/2/recentlyAdded") {
      return okJson({ MediaContainer: { totalSize: 1, Metadata: [{ ratingKey: "show-new", type: "show", title: "New Show", Guid: [{ id: "tmdb://1399" }] }] } });
    }
    if (url.pathname === "/library/metadata/show-new/allLeaves") {
      return okJson({ MediaContainer: { totalSize: 1, Metadata: [
        { grandparentRatingKey: "show-new", parentIndex: 1, index: 1, Media: [{ Part: [{ file: "/tv/new/s01e01.mkv" }] }] },
      ] } });
    }
    throw new Error(`unexpected Plex fetch ${url}`);
  };

  const res = await postPlexSync(plexReq({ headers: AS_CRON })); // no body ⇒ recentOnly
  assert.equal(res.status, 200);
  await settleFireAndForget();

  assert.ok(
    !fetchCalls.some((c) => c.url.pathname === "/library/sections/2/all" && c.url.searchParams.get("type") === "4"),
    "a one-show window reads that show's allLeaves, never the whole section's episode listing",
  );

  assert.ok(
    !fetchCalls.some((c) => c.url.pathname === "/library/sections/2/all" && c.url.searchParams.get("type") === "2"),
    "recentOnly must not page the whole show list to rebuild a library-wide map",
  );
  assert.deepEqual(episodeStagingLoads, [], "recentOnly must not stage a whole-source episode rewrite");
  const episodeOps = transactions.flatMap((t) => t.ops).filter((o) => o.model === "tVEpisodeCache");
  assert.deepEqual(episodeOps.map((o) => [o.method, o.args]), [
    ["findMany", { where: { source: "plex", OR: [{ tmdbId: 1399, seasonNumber: 1, episodeNumber: { in: [1] } }] }, select: { tmdbId: true, seasonNumber: true, episodeNumber: true, addedAt: true, episodeName: true, airDate: true, stillPath: true, runtime: true, overview: true } }],
    ["deleteMany", { where: { source: "plex", OR: [{ tmdbId: 1399, seasonNumber: 1, episodeNumber: { in: [1] } }] } }],
    ["createMany", { data: [{ source: "plex", tmdbId: 1399, seasonNumber: 1, episodeNumber: 1, addedAt: null }], skipDuplicates: true }],
  ], "only the window's show reaches the cache, and the delete is scoped to its re-inserted tuples");
});

test("the full flag is strictly boolean true: a truthy non-true value and a malformed body both fall back to recentOnly", async () => {
  configurePlex();
  respond = plexMovieResponder([]);

  // rawBody.full !== true — the string "yes" must NOT select the full path.
  const truthy = await postPlexSync(plexReq({ headers: AS_CRON, body: JSON.stringify({ full: "yes" }) }));
  assert.equal(truthy.status, 200);
  assert.equal((await bodyOf(truthy)).full, false);

  // readJsonCappedOr tolerance (guardrail 30): malformed JSON is a valid
  // "no options" request, not a 400 — and it lands on the SAFE (recentOnly)
  // side, never on the full-replace side.
  const malformed = await postPlexSync(plexReq({ headers: AS_CRON, body: "{{{not json" }));
  assert.equal(malformed.status, 200);
  assert.equal((await bodyOf(malformed)).full, false);

  await settleFireAndForget();
  const paths = fetchCalls.map((c) => c.url.pathname);
  assert.equal(paths.filter((p) => p === "/library/sections/1/recentlyAdded").length, 2);
  assert.ok(!paths.includes("/library/sections/1/all"));
});

test("a recentOnly resync reads only the requests for the titles it saw — and none at all for an empty window", async () => {
  // Only a request for a title in this run's window can match, so the
  // incremental path need not read the whole PENDING/APPROVED backlog.
  configurePlex();
  respond = plexMovieResponder([PLEX_ITEM_FULL, PLEX_ITEM_MIN]);
  assert.equal((await postPlexSync(plexReq({ headers: AS_CRON }))).status, 200);
  await settleFireAndForget();
  assert.deepEqual(mediaRequestFindManyWheres, [
    { status: { in: ["PENDING", "APPROVED"] }, OR: [{ mediaType: "MOVIE", tmdbId: { in: [603, 604] } }] },
  ]);

  mediaRequestFindManyWheres.length = 0;
  respond = plexMovieResponder([]);
  assert.equal((await postPlexSync(plexReq({ headers: AS_CRON }))).status, 200);
  await settleFireAndForget();
  assert.deepEqual(mediaRequestFindManyWheres, [], "an empty window can match nothing");

  // A FULL resync still reads every pending request (a library-sized IN list
  // would overrun the bind-parameter limit).
  respond = plexMovieResponder([PLEX_ITEM_FULL]);
  assert.equal((await postPlexSync(plexReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }))).status, 200);
  await settleFireAndForget();
  assert.deepEqual(mediaRequestFindManyWheres, [{ status: { in: ["PENDING", "APPROVED"] } }]);
});

test("guardrail 13: an EMPTY recentOnly window deletes NOTHING on either source (the nuke guard)", async () => {
  configurePlex();
  configureJellyfin();
  respond = (url) =>
    url.origin === PLEX_BASE ? plexMovieResponder([])(url) : jellyfinMovieResponder([])(url);

  const plexRes = await postPlexSync(plexReq({ headers: AS_CRON }));
  assert.deepEqual(await bodyOf(plexRes), { scanned: { movies: 0, tv: 0 }, checked: 0, marked: 0, full: false });
  const jfRes = await postJellyfinSync(jfReq({ headers: AS_CRON }));
  assert.deepEqual(await bodyOf(jfRes), { scanned: { movies: 0, tv: 0 }, checked: 0, marked: 0, full: false });
  await settleFireAndForget();

  // The single most important property of the recentOnly contract: an empty
  // 2h window is a NO-OP on the library tables, never a wipe.
  assertNoLibraryDeletes("plexLibraryItem");
  assertNoLibraryDeletes("jellyfinLibraryItem");
  for (const model of LIBRARY_MODELS) {
    assert.equal(opsFor(model, "createMany").length, 0, `${model}: nothing to insert from an empty window`);
  }
});

// ── the Jellyfin recentOnly window and full replace ─────────────────────────

test("jellyfin recentOnly rides a ~2h MinDateLastSaved window (RECENT_WINDOW_MS) and is insert-only — zero deleteMany", async () => {
  configureJellyfin();
  existingJellyfinByType.set("MOVIE", [550]); // tmdb 550 already in the library
  respond = jellyfinMovieResponder([JF_ITEM_FULL, JF_ITEM_MIN]);
  const before = Date.now();
  const res = await postJellyfinSync(jfReq({ headers: AS_CRON }));
  const after = Date.now();
  assert.equal(res.status, 200);
  assert.deepEqual(await bodyOf(res), { scanned: { movies: 2, tv: 0 }, checked: 0, marked: 0, full: false });
  await settleFireAndForget();

  // The 2-hour window (intentionally wider than the 1h sync interval so one
  // missed run is survivable) must reach the wire as MinDateLastSaved.
  const RECENT_WINDOW_MS = 2 * 60 * 60 * 1000;
  const movieFetch = fetchCalls.find(
    (c) => c.url.pathname === "/Items" && c.url.searchParams.get("IncludeItemTypes") === "Movie",
  );
  assert.ok(movieFetch, "expected a Movie /Items fetch");
  const minDateParam = movieFetch.url.searchParams.get("MinDateLastSaved");
  assert.ok(minDateParam, "recentOnly must send the MinDateLastSaved window");
  const minDateMs = Date.parse(minDateParam);
  assert.ok(
    minDateMs >= before - RECENT_WINDOW_MS && minDateMs <= after - RECENT_WINDOW_MS,
    `MinDateLastSaved must sit exactly RECENT_WINDOW_MS (2h) in the past — got ${minDateParam}`,
  );

  // Guardrail 13: with no stored row re-identified, the Jellyfin recentOnly
  // path has NO delete of any kind.
  assertNoLibraryDeletes("jellyfinLibraryItem");
  const creates = opsFor("jellyfinLibraryItem", "createMany");
  assert.deepEqual(
    creates.map((c) => c.args),
    [{ data: [JF_ROW_551], skipDuplicates: true }],
    "recentOnly must insert only the NEW tmdbId, with skipDuplicates on",
  );
});

test("jellyfin recentOnly drops a stored row Jellyfin RE-IDENTIFIED — only when every copy it holds moved, and only on this server", async () => {
  // The Plex twin clears a stale ratingKey mapping; the Jellyfin path had no
  // equivalent, so an item re-identified in Jellyfin left its old title's row
  // reading as available until the next full sync.
  configureJellyfin();
  respond = jellyfinMovieResponder([
    JF_ITEM_MIN, // jf-551 → 551
    { Id: "jf-552", Name: "Third", ProviderIds: { Tmdb: "552" } },
  ]);
  storedJellyfinRows.push(
    // Its only copy now arrives as 551: the old title is gone from this server.
    { tmdbId: 900, mediaType: "MOVIE", serverInstance: "", jellyfinItemId: "jf-551", jellyfinItemIds: ["jf-551"] },
    // Its canonical copy moved, but another copy still IS 901: the row stays.
    { tmdbId: 901, mediaType: "MOVIE", serverInstance: "", jellyfinItemId: "jf-552", jellyfinItemIds: ["jf-552", "jf-901-other"] },
    // Another server's row is never read (item ids are server-local).
    { tmdbId: 902, mediaType: "MOVIE", serverInstance: "remote", jellyfinItemId: "jf-551", jellyfinItemIds: ["jf-551"] },
  );

  const res = await postJellyfinSync(jfReq({ headers: AS_CRON })); // no body ⇒ recentOnly
  assert.equal(res.status, 200);
  await settleFireAndForget();

  const tx = libraryTx("jellyfinLibraryItem");
  assert.deepEqual(
    tx.ops.map((o) => `${o.model}.${o.method}`),
    ["$executeRaw.raw", "jellyfinLibraryItem.findMany", "jellyfinLibraryItem.deleteMany", "jellyfinLibraryItem.createMany"],
    "lock first, then the read, the clear and the insert — all in ONE transaction",
  );
  assert.match(String(tx.ops[0].args), /pg_advisory_xact_lock\(2001, 2\)/);
  assert.deepEqual(
    opsFor("jellyfinLibraryItem", "findMany").map((o) => o.args),
    [{
      where: { serverInstance: "", jellyfinItemId: { in: ["jf-551", "jf-552"] } },
      select: { tmdbId: true, mediaType: true, jellyfinItemId: true, jellyfinItemIds: true },
    }],
  );
  assert.deepEqual(
    opsFor("jellyfinLibraryItem", "deleteMany").map((o) => o.args),
    [{ where: { serverInstance: "", OR: [{ tmdbId: 900, mediaType: "MOVIE" }] } }],
    "only the row whose every copy was re-identified, scoped to this server",
  );
});

// guardrail 37. The same title in two libraries on one server collapses to one
// row — @@id([tmdbId, mediaType, serverInstance]) allows no more — but the
// losing copy's item id must still be PERSISTED, or the poller can't attribute a
// watch of it and the episodes filed under it drop out of TVEpisodeCache.
test("guardrail 37: a title in two Jellyfin libraries writes ONE row carrying BOTH item ids", async () => {
  configureJellyfin();
  respond = jellyfinMovieResponder([
    // Newest first on purpose — arrival order must not decide the winner.
    { Id: "jf-dup-new", Name: "Dup", ProviderIds: { Tmdb: "552" }, DateCreated: "2026-08-01T00:00:00.000Z" },
    { Id: "jf-dup-old", Name: "Dup", ProviderIds: { Tmdb: "552" }, DateCreated: "2026-01-01T00:00:00.000Z" },
  ]);
  const res = await postJellyfinSync(jfReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }));
  assert.equal(res.status, 200);
  await settleFireAndForget();

  const rows = stagedLibraryRows("jellyfinLibraryItemStaging");
  assert.equal(rows.length, 1, "one row per (tmdbId, mediaType, serverInstance) — the collapse itself is correct");
  assert.equal(rows[0].jellyfinItemId, "jf-dup-new", "the newest copy is the canonical stored id");
  assert.deepEqual(
    rows[0].jellyfinItemIds,
    ["jf-dup-new", "jf-dup-old"],
    "both ids persist, stored id first — dropping the loser is what made its watches unattributable",
  );
});

test("jellyfin { full: true } → NO MinDateLastSaved; wholesale deleteMany + repopulate share one BATCH_TX_TIMEOUT transaction", async () => {
  configureJellyfin();
  respond = jellyfinMovieResponder([JF_ITEM_FULL, JF_ITEM_MIN]);
  const res = await postJellyfinSync(jfReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }));
  assert.equal(res.status, 200);
  assert.deepEqual(await bodyOf(res), { scanned: { movies: 2, tv: 0 }, checked: 0, marked: 0, full: true });
  await settleFireAndForget();

  const movieFetch = fetchCalls.find(
    (c) => c.url.pathname === "/Items" && c.url.searchParams.get("IncludeItemTypes") === "Movie",
  );
  assert.ok(movieFetch);
  assert.equal(
    movieFetch.url.searchParams.get("MinDateLastSaved"),
    null,
    "a full sync must fetch the WHOLE library — no recentOnly window param",
  );

  const tx = libraryTx("jellyfinLibraryItem");
  assert.equal(tx.timeout, BATCH_TX_TIMEOUT);
  assert.deepEqual(tx.ops.slice(0, 2), [
    { model: "$executeRaw", method: "raw", args: "SELECT pg_advisory_xact_lock(2001, 2)" },
    // Scoped to the instance being resynced — the default ("") here, since the
    // body names no instance. An unscoped delete would wipe every named server's
    // rows and repopulate only this one's. It still deletes ALL of this
    // instance's rows, inside the same transaction as the repopulate.
    { model: "jellyfinLibraryItem", method: "deleteMany", args: { where: { serverInstance: "" } } },
  ]);
  assert.equal(tx.ops.length, 3, "lock, one scoped delete, one swap insert — nothing else in the transaction");
  assert.match(String(tx.ops[2].args), SWAP_INSERT.JellyfinLibraryItem);
  assert.deepEqual(stagedLibraryRows("jellyfinLibraryItemStaging"), [JF_ROW_550, JF_ROW_551]);
  assert.ok(settings.has("lastJellyfinSyncSucceededAt"));
  assert.equal(ledgerFor("jellyfin-sync")?.ok, true);
});

// ── failure paths ───────────────────────────────────────────────────────────

test("a Plex listing that ends before the server's own count → 502, the library untouched", async () => {
  configurePlex();
  const whole = plexMovieResponder([]);
  respond = (url) => {
    if (url.pathname !== "/library/sections/1/all") return whole(url);
    const first = url.searchParams.get("X-Plex-Container-Start") === "0";
    return okJson({
      MediaContainer: {
        totalSize: 5,
        Metadata: first ? [{ ratingKey: "rk603", type: "movie", title: "M", Guid: [{ id: "tmdb://603" }] }] : [],
      },
    });
  };

  const res = await postPlexSync(plexReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }));
  assert.equal(res.status, 502);
  await settleFireAndForget();
  assert.equal(transactions.length, 0, "a short listing must not replace the server's rows");
  assert.ok(errors.some((e) => e.includes("came back short: 1 of 5")), errors.join(" | "));
  assert.ok(!settings.has("lastPlexSyncSucceededAt"));
});

// A legacy-agent movie (imdb:// guid, no tmdb id) beside a modern one. This
// suite stubs no TmdbCache read, so the lookup fails and resolution is incomplete.
const LEGACY_LIBRARY = [
  { ratingKey: "rk603", type: "movie", title: "M", Guid: [{ id: "tmdb://603" }] },
  { ratingKey: "rk-old", type: "movie", title: "Old Agent", guid: "com.plexapp.agents.imdb://tt0133093?lang=en" },
];

test("a full Plex resync whose legacy-agent lookups did not answer keeps the library when stored rows depend on them", async () => {
  configurePlex();
  respond = plexMovieResponder(LEGACY_LIBRARY);
  plexRowsUnderLegacyKeys = 1;

  const res = await postPlexSync(plexReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }));
  assert.equal(res.status, 502);
  await settleFireAndForget();
  assert.equal(transactions.length, 0, "the replace would delete the legacy title's stored row");
  assert.ok(errors.some((e) => e.includes("legacy-agent lookups did not all answer")), errors.join(" | "));
});

test("unanswered legacy-agent lookups never block a resync with nothing to lose: no stored row, or a recent-only (insert-only) run", async () => {
  configurePlex();
  respond = plexMovieResponder(LEGACY_LIBRARY);
  const full = await postPlexSync(plexReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }));
  assert.equal(full.status, 200);

  plexRowsUnderLegacyKeys = 1;
  const recent = await postPlexSync(plexReq({ headers: AS_CRON }));
  assert.equal(recent.status, 200);
});

test("an unreachable source → 502, the library untouched (zero transactions), and an ok:false ledger row", async () => {
  configurePlex();
  configureJellyfin();
  respond = (url) => {
    if (url.origin === PLEX_BASE) return new Response("gone", { status: 404 }); // 404 not 500 — 5xx pays the real retry backoff
    // 401 fast-fails jellyfin's fetchPage on the first attempt (no retry loop).
    return new Response("unauthorized", { status: 401 });
  };

  const plexRes = await postPlexSync(plexReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }));
  assert.equal(plexRes.status, 502);
  assert.deepEqual(await bodyOf(plexRes), { error: "Could not reach Plex server" });

  const jfRes = await postJellyfinSync(jfReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }));
  assert.equal(jfRes.status, 502);
  assert.deepEqual(await bodyOf(jfRes), { error: "Could not reach Jellyfin server" });

  await settleFireAndForget();
  // The fetch precedes every write: a failed FULL sync must return before any
  // deleteMany can run, so the existing library rows survive the outage.
  assert.equal(transactions.length, 0, "a failed library fetch must not open any write transaction");
  assert.ok(errors.some((e) => e.includes("[sync/plex] Failed to fetch library:")));
  assert.ok(errors.some((e) => e.includes("[sync/jellyfin] Failed to fetch library:")));
  assert.equal(ledgerFor("plex-sync")?.ok, false);
  assert.equal(ledgerFor("jellyfin-sync")?.ok, false);
  assert.ok(!settings.has("lastPlexSyncSucceededAt"), "a failed run must not stamp last-success");
  assert.ok(!settings.has("lastJellyfinSyncSucceededAt"));
});

test("a failed full-replace insert propagates out of the SHARED transaction (rollback covers the delete) and records ok:false", async () => {
  configureJellyfin();
  respond = jellyfinMovieResponder([JF_ITEM_MIN]);
  failSwapOnTables.add("JellyfinLibraryItem");

  // The throw must escape the route (withCronRunRecording rethrows after the
  // ledger write) — swallowing it inside the tx would commit the delete with
  // nothing repopulated (guardrail 23's failure mode).
  await assert.rejects(
    postJellyfinSync(jfReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) })),
    /JellyfinLibraryItem swap insert exploded/,
  );
  await settleFireAndForget();

  // Code-structure pin for guardrail 13's atomicity leg: the wholesale delete
  // and the failed repopulate (the swap's INSERT ... SELECT) sit in the SAME
  // transaction callback, so the real Postgres rollback discards the delete
  // when the insert throws.
  const tx = libraryTx("jellyfinLibraryItem");
  assert.equal(tx.failed, true);
  const steps = tx.ops.map((o) =>
    o.model === "$executeRaw" ? (String(o.args).startsWith("INSERT INTO") ? "swapInsert" : "lock") : `${o.model}.${o.method}`,
  );
  assert.deepEqual(
    steps,
    ["lock", "jellyfinLibraryItem.deleteMany", "swapInsert"],
    "the deleteMany and the failing swap insert must share one $transaction callback — " +
      "splitting them would leave the library deleted with nothing repopulated",
  );
  // The staged copy of the library does not outlive the failed swap.
  const staged = libraryStagingLoads.filter((l) => l.model === "jellyfinLibraryItemStaging");
  assert.equal(staged.length, 1, "control: the rows were staged (outside the transaction) before the swap");
  const runId = staged[0].data[0].runId;
  assert.ok(
    libraryStagingDeletes.some((d) => d.model === "jellyfinLibraryItemStaging" && d.where?.runId === runId),
    "a failed swap must drop its runId's staged rows",
  );
  assert.equal(ledgerFor("jellyfin-sync")?.ok, false);
});

// ── multi-server safety: a Resync touches only the instance it names ────────
// With no `instance` in the body these routes resync the default ("") server,
// and every read and delete stays on that server's rows, so an admin Resync can
// never clobber a different (named) server.

test("multi-server safety: BOTH routes' full-replace deletes are scoped to the default instance — a named instance's rows survive the admin Resync", async () => {
  configurePlex();
  configureJellyfin();
  respond = (url) =>
    url.origin === PLEX_BASE ? plexMovieResponder([PLEX_ITEM_MIN])(url) : jellyfinMovieResponder([JF_ITEM_MIN])(url);

  const plexRes = await postPlexSync(plexReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }));
  assert.equal(plexRes.status, 200);
  const jfRes = await postJellyfinSync(jfReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }));
  assert.equal(jfRes.status, 200);
  await settleFireAndForget();

  for (const model of LIBRARY_MODELS) {
    const deletes = opsFor(model, "deleteMany");
    assert.ok(deletes.length > 0, `${model}: the full path must still delete + repopulate (guardrail 13's full-replace leg)`);
    for (const d of deletes) {
      assert.equal(
        (d.args as { where?: { serverInstance?: string } } | null)?.where?.serverInstance,
        "",
        `${model}: every full-replace delete must be scoped to the DEFAULT instance — an unscoped ` +
          "delete wipes every named instance's rows and repopulates only the default's",
      );
    }
  }
});

test("multi-server safety: the plex dedupe clone's prior-mapping lookup is default-instance-scoped (agreement with the orchestrator's dedupe)", async () => {
  configurePlex();
  // ONE item carrying TWO tmdb guids — genuine conflation within the batch — so
  // the shared dedupe's prior-mapping DB read (plex-dedupe.ts) fires. full:true keeps that read the ONLY
  // plexLibraryItem.findMany (recentOnly's already-present check would add more).
  respond = plexMovieResponder([
    { ratingKey: "rk-dup", type: "movie", title: "Conflated", Guid: [{ id: "tmdb://601" }, { id: "tmdb://602" }] },
  ]);
  const res = await postPlexSync(plexReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }));
  assert.equal(res.status, 200);
  await settleFireAndForget();

  assert.deepEqual(
    plexFindManyWheres,
    [{ mediaType: "MOVIE", serverInstance: "", plexRatingKey: { in: ["rk-dup"] } }],
    "the conflated-ratingKey read must consult only the default instance's rows — ratingKeys are " +
      "small server-local integers, so an unscoped read could import a named instance's mapping " +
      "and wrongly drop this server's row",
  );
  // No prior mapping ⇒ the order-independent tiebreak: only tmdb 601 is inserted.
  assert.deepEqual(stagedLibraryRows<{ tmdbId: number }>("plexLibraryItemStaging").map((r) => r.tmdbId), [601]);
});

// ── restricted-server visibility gate (guardrail 35) ────────────────────────

const REMOTE_MOVIE = { ratingKey: "rk700", type: "movie", title: "Seven Hundred", Guid: [{ id: "tmdb://700" }] };
function pendingFor(userId: string): PendingRequest {
  return { id: "req-1", tmdbId: 700, mediaType: "MOVIE", requestedBy: userId, title: "Seven Hundred", posterPath: null, notifiedAvailable: false };
}
function configureRestrictedRemote(): void {
  configurePlex();
  settings.set("plexRemoteServerUrl", PLEX_BASE);
  settings.set("plexRemoteAdminToken", "plex-admin-token-remote");
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote", restricted: true }]));
  respond = plexMovieResponder([REMOTE_MOVIE]);
}
async function resyncRemote(): Promise<Response> {
  const res = await postPlexSync(plexReq({ headers: AS_CRON, body: JSON.stringify({ full: true, instance: "remote" }) }));
  await settleFireAndForget();
  return res;
}

test("a RESTRICTED server does NOT flip or notify a requester holding no grant, and never burns the once-only claim", async () => {
  // This route resyncs whichever server the body names, so a restricted one can now
  // reach the marking pass — which had no visibility term. An ungranted requester was
  // told a title on a server they cannot see was ready to watch, the row went
  // permanently AVAILABLE while every read path still rendered it unavailable, and
  // the notifiedAvailable claim was burned so the legitimate later notification could
  // never fire.
  configureRestrictedRemote();
  pendingRequests = [pendingFor("u1")];
  requesterRows = [{ id: "u1", role: "USER", permissions: 0n, mediaServerGrants: {}, mediaServer: null }];

  assert.equal((await resyncRemote()).status, 200);

  assert.equal(casCalls, 0, "the CAS must never see a request the requester cannot see the server for");
  assert.equal(requestUpdateManys.length, 0, "no AVAILABLE flip for an invisible server");
});

test("the SAME restricted server still notifies a requester who HAS the grant", async () => {
  // The counterpart: without it, a gate that denied everyone would pass the test above.
  configureRestrictedRemote();
  pendingRequests = [pendingFor("u2")];
  requesterRows = [{
    id: "u2", role: "USER", permissions: 0n,
    mediaServerGrants: { plex: { remote: { view: true } } }, mediaServer: null,
  }];

  assert.equal((await resyncRemote()).status, 200);

  assert.equal(casCalls, 1, "a granted requester must reach the notification CAS exactly once");
});

test("a legacy ADMIN row whose permissions column was never seeded is NOT denied", async () => {
  // `permissions` is @default(0) and only seeded by a manual one-shot script, so an
  // upgraded deployment can hold role="ADMIN" with permissions=0. Reading the raw
  // column here would deny the ADMIN short-circuit that every READ path grants (they
  // all go through effectivePermissions), stranding the operator's own requests as
  // PENDING while the UI insists the title is available.
  configureRestrictedRemote();
  pendingRequests = [pendingFor("admin1")];
  requesterRows = [{ id: "admin1", role: "ADMIN", permissions: 0n, mediaServerGrants: {}, mediaServer: null }];

  assert.equal((await resyncRemote()).status, 200);

  assert.equal(casCalls, 1, "an unseeded ADMIN must still be notified");
});

test("an UNRESTRICTED named server notifies everyone — the gate costs nothing when nothing is restricted", async () => {
  configurePlex();
  settings.set("plexRemoteServerUrl", PLEX_BASE);
  settings.set("plexRemoteAdminToken", "plex-admin-token-remote");
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }])); // no `restricted`
  respond = plexMovieResponder([REMOTE_MOVIE]);
  pendingRequests = [pendingFor("u3")];
  requesterRows = [{ id: "u3", role: "USER", permissions: 0n, mediaServerGrants: {}, mediaServer: null }];

  assert.equal((await resyncRemote()).status, 200);

  assert.equal(casCalls, 1, "an unrestricted server is visible to everyone");
});

// ── a DEACTIVATED requester (guardrail 33 on top of guardrail 14) ───────────
//
// The sibling of the orchestrator pin in tests/sync-orchestrator-route.test.mts.
// claimAvailableNotifications returns `claimed` (every row the CAS really
// flipped) and `deliverable` (`claimed` minus DISABLED requesters — account
// removal disables rather than scrubs, so a removed user keeps a live email
// address and push subscriptions). Only the four DELIVERY channels may key off
// `deliverable`; the deletion-vote wipe and the pendingNotifyAt disarm are
// consequences of the TRANSITION and must key off `claimed`, because the claim is
// BURNED on the way past — AVAILABLE is terminal — so a consequence skipped here
// is skipped forever, not deferred.
//
// Both requesters ride the same run and the same CAS call; the only difference is
// `deactivatedAt`. That keeps the "no notification" assertion honest — the active
// requester's notification has to land in the very same array.

test("a DEACTIVATED requester's winner still wipes stale deletion votes and disarms pendingNotifyAt — only the notification is withheld", async () => {
  configurePlex();
  respond = plexMovieResponder([
    { ratingKey: "rk700", type: "movie", title: "Seven Hundred", Guid: [{ id: "tmdb://700" }] },
    { ratingKey: "rk701", type: "movie", title: "Seven Oh One", Guid: [{ id: "tmdb://701" }] },
  ]);
  pendingRequests = [
    { id: "req-disabled", tmdbId: 700, mediaType: "MOVIE", requestedBy: "u-disabled", title: "Seven Hundred", posterPath: null, notifiedAvailable: false },
    { id: "req-active", tmdbId: 701, mediaType: "MOVIE", requestedBy: "u-active", title: "Seven Oh One", posterPath: null, notifiedAvailable: false },
  ];
  requesterRows = [
    { id: "u-disabled", role: "USER", permissions: 0n, mediaServerGrants: {}, mediaServer: null, deactivatedAt: new Date("2026-02-01T00:00:00.000Z") },
    { id: "u-active", role: "USER", permissions: 0n, mediaServerGrants: {}, mediaServer: null },
  ];
  casWinnerIds = ["req-disabled", "req-active"]; // the CAS flipped BOTH rows
  // Both titles' threshold alerts had fired; neither is in a library row, so
  // the flip is their arrival and every vote is spent.
  settings.set("deletionVoteNotified:700:MOVIE", "at:3");
  settings.set("deletionVoteNotified:701:MOVIE", "at:3");

  const res = await postPlexSync(plexReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }));
  assert.equal(res.status, 200);
  await settleFireAndForget();

  assert.equal(casCalls, 1, "one markAvailable claim covering both requests");

  // THE DEFECT THIS PINS: the wipe follows the CAS winners, so it carries the
  // disabled requester's tmdbId too. Keyed off `deliverable` it would carry 701
  // alone, and 700's stale "delete this" votes would outlive the re-add forever.
  assert.deepEqual(
    deletionVoteDeleteWheres,
    [{ tmdbId: 700, mediaType: "MOVIE" }, { tmdbId: 701, mediaType: "MOVIE" }],
    "the deletion-vote wipe must follow `claimed` — the disabled requester's row went AVAILABLE too " +
      "and its claim is already burned, so no later run would ever clear its votes",
  );
  assert.deepEqual(
    settingDeleteManyWheres,
    [{ key: "deletionVoteNotified:700:MOVIE" }, { key: "deletionVoteNotified:701:MOVIE" }],
    "and so must the per-item deletionVoteNotified: re-arm key",
  );

  // The disarm rides the claim statement, which covered BOTH requests.
  assert.equal(casStatements.length, 1);
  assert.match(
    casStatements[0],
    /"pendingNotifyAt" = NULL/,
    "the 90s still-pending backstop must be disarmed by the claim on every row that went AVAILABLE",
  );
  assert.deepEqual(requestUpdateManys, [], "no separate post-claim write: the claim disarms in the same statement");

  // …and the half that must NOT happen. The active requester is the inline
  // control: without them this would also pass on a run that notified nobody.
  assert.deepEqual(
    notificationCreateManyData.map((d) => d.userId),
    ["u-active"],
    "guardrail 33: a disabled account keeps a live email address and push subscriptions — the claim " +
      "is burned but the delivery is suppressed",
  );
  assert.deepEqual(errors, [], "no channel blew up on the way through");
});

// ── guardrail 14a on the per-source Resync routes ───────────────────────────
//
// The admin "Resync" button runs THIS marking pass, not the orchestrator's, so
// without its own gate it would announce a show as ready off its first imported
// episode while the hourly run held the request back. A SonarrWantedItem row on
// the request's (configured) instance means Sonarr still lists the series as
// incomplete, and the row must never reach the notification CAS.

// Plex fixture: the file's existing plexShowResponder (one movie section, one
// show section with a TMDB-identified show and its on-disk episode).
function configureSonarr(): void {
  settings.set("sonarrUrl", "http://10.77.0.4:8989");
  settings.set("sonarrApiKey", "sonarr-api-key");
}
function pendingShowFor(userId: string, arrInstance = ""): PendingRequest {
  return { id: "req-show", tmdbId: 1399, mediaType: "TV", arrInstance, requestedBy: userId, title: "Show 1399", posterPath: null, notifiedAvailable: false };
}

test("guardrail 14a: a Plex resync does NOT flip or notify a TV request whose series Sonarr still lists as wanted", async () => {
  configurePlex();
  configureSonarr();
  respond = plexShowResponder([{ ratingKey: "show-1399", tmdbId: 1399, file: "/tv/got/s01e01.mkv" }]);
  sonarrWantedRows.push({ tmdbId: 1399, arrInstance: "" });
  pendingRequests = [pendingShowFor("u1")];
  requesterRows = [{ id: "u1", role: "USER", permissions: 0n, mediaServerGrants: {}, mediaServer: null }];

  const res = await postPlexSync(plexReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }));
  await settleFireAndForget();
  assert.equal(res.status, 200);

  assert.equal(casCalls, 0, "a request Sonarr lists as wanted must never reach the notification CAS");
  assert.equal(requestUpdateManys.length, 0, "no AVAILABLE flip off a partial series");
});

test("guardrail 14a counterpart: with NO wanted row the same resync flips and notifies", async () => {
  configurePlex();
  configureSonarr();
  respond = plexShowResponder([{ ratingKey: "show-1399", tmdbId: 1399, file: "/tv/got/s01e01.mkv" }]);
  pendingRequests = [pendingShowFor("u1")];
  requesterRows = [{ id: "u1", role: "USER", permissions: 0n, mediaServerGrants: {}, mediaServer: null }];

  const res = await postPlexSync(plexReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }));
  await settleFireAndForget();
  assert.equal(res.status, 200);

  assert.equal(casCalls, 1, "an ungated request reaches the claim exactly once");
});

test("guardrail 14a: a wanted row on an UNCONFIGURED Sonarr does not hold (stale rows must not strand a request), and the hold is per instance", async () => {
  configurePlex();
  // No Sonarr configured at all: the row is stale, Sonarr is not the oracle.
  respond = plexShowResponder([{ ratingKey: "show-1399", tmdbId: 1399, file: "/tv/got/s01e01.mkv" }]);
  sonarrWantedRows.push({ tmdbId: 1399, arrInstance: "" });
  pendingRequests = [pendingShowFor("u1")];
  requesterRows = [{ id: "u1", role: "USER", permissions: 0n, mediaServerGrants: {}, mediaServer: null }];
  assert.equal((await postPlexSync(plexReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }))).status, 200);
  await settleFireAndForget();
  assert.equal(casCalls, 1, "stale wanted rows on an unconfigured instance must not hold");

  // Configured default Sonarr with a wanted row, but the request targets "anime":
  // nothing tracks it there, so library presence decides.
  casCalls = 0;
  configureSonarr();
  pendingRequests = [pendingShowFor("u1", "anime")];
  assert.equal((await postPlexSync(plexReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }))).status, 200);
  await settleFireAndForget();
  assert.equal(casCalls, 1, "a wanted row on the DEFAULT instance does not hold a request on another instance");
});

// ── single-flight: one resync per source at a time ──────────────────────────

test("a resync while another one holds the source's lock answers 200 {skipped} with X-Cron-Skipped — no fetch, no write, no ledger row", async () => {
  configurePlex();
  configureJellyfin();
  lockAcquire = () => false; // both sources' locks are held by a run already going
  for (const [label, post, lockId] of [["plex", postPlexSync, 2111], ["jellyfin", postJellyfinSync, 2112]] as const) {
    const res = await post(label === "plex"
      ? plexReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) })
      : jfReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }));
    assert.equal(res.status, 200, `${label}: busy is not an error`);
    assert.equal(res.headers.get(CRON_SKIPPED_HEADER), "1", `${label}: a busy answer must stay out of the run ledger`);
    assert.equal((await bodyOf(res)).skipped, true);
    assert.ok(pgLockCalls.some((c) => c.op === "try" && c.lockId === lockId), `${label}: must try its own lock ${lockId}`);
  }
  await settleFireAndForget();
  assert.equal(fetchCalls.length, 0, "a skipped resync must not walk the library");
  assert.equal(transactions.length, 0, "a skipped resync must not write");
  assert.equal(libraryStagingLoads.length, 0);
  assert.equal(ledgerFor("plex-sync"), null, "no run happened, so no ledger row");
  assert.equal(ledgerFor("jellyfin-sync"), null);
});

test("each source has its OWN lock: a busy Plex resync does not block Jellyfin's", async () => {
  configureJellyfin();
  lockAcquire = (id) => id !== 2111;
  respond = jellyfinMovieResponder([JF_ITEM_FULL]);
  const res = await postJellyfinSync(jfReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get(CRON_SKIPPED_HEADER), null);
  assert.equal((await bodyOf(res)).full, true);
  await settleFireAndForget();
  assert.deepEqual(
    pgLockCalls.filter((c) => c.op === "try").map((c) => c.lockId),
    [2112],
    "the Jellyfin resync takes 2112 only",
  );
});

test("i18n: the admin Resync's error follows the caller's language; cron (no hints) stays English", async () => {
  const es = await postPlexSync(plexReq({ headers: { ...AS_CRON, cookie: "summonarr-locale=es" } }));
  assert.equal(es.status, 400);
  assert.deepEqual(await bodyOf(es), { error: "El servidor Plex no está configurado" });
  const jf = await postJellyfinSync(jfReq({ headers: { ...AS_CRON, "accept-language": "es-ES" } }));
  assert.equal(jf.status, 400);
  assert.deepEqual(await bodyOf(jf), { error: "El servidor Jellyfin no está configurado" });
  const en = await postPlexSync(plexReq({ headers: AS_CRON }));
  assert.deepEqual(await bodyOf(en), { error: "Plex server not configured" });
  await settleFireAndForget();
  assert.equal(fetchCalls.length, 0);
});

// ── the episode refresh runs under the Resync's lock (guardrail 41) ─────────
//
// The refresh crawls the whole TV library and used to run detached after the
// lock was released: back-to-back resyncs stacked crawls, an older one could
// land last, and a lost lock never reached it. The caller is still answered as
// soon as the library half is done; the lock is released only once the refresh
// has finished.

// The Jellyfin series fixture with its Episode listing held until released.
function gatedJellyfinSeries(): { respond: (url: URL) => Response | Promise<Response>; release: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const base = jellyfinSeriesResponder();
  return {
    respond: (url) => (url.searchParams.get("IncludeItemTypes") === "Episode" ? gate.then(() => base(url)) : base(url)),
    release,
  };
}
const unlocked = (lockId: number) => pgLockCalls.some((c) => c.op === "unlock" && c.lockId === lockId);
// Waits on the lock's own release — an observable step, never a fixed sleep.
async function untilUnlocked(lockId: number): Promise<void> {
  for (let i = 0; i < 400 && !unlocked(lockId); i++) await new Promise<void>((r) => setImmediate(r));
  assert.ok(unlocked(lockId), `lock ${lockId} was never released`);
}
const episodeCacheOps = () => transactions.flatMap((t) => t.ops).filter((o) => o.model === "tVEpisodeCache");

test("a Resync answers before its episode refresh finishes, but holds the lock until the refresh has written", async () => {
  configureJellyfin();
  const gated = gatedJellyfinSeries();
  respond = gated.respond;

  const res = await postJellyfinSync(jfReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }));
  assert.equal(res.status, 200, "the caller is answered while the episode crawl is still running");
  assert.equal(unlocked(2112), false, "the lock must stay held while the episode refresh runs");
  assert.deepEqual(episodeCacheOps(), [], "precondition: the refresh has not written yet");

  gated.release();
  await untilUnlocked(2112);
  assert.ok(
    episodeCacheOps().some((o) => o.method === "deleteMany"),
    "the lock is released only after the episode cache was written",
  );
});

test("a held episode refresh whose lock was LOST does not write (guardrail 41)", async () => {
  configureJellyfin();
  const gated = gatedJellyfinSeries();
  respond = gated.respond;

  const res = await postJellyfinSync(jfReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }));
  assert.equal(res.status, 200);
  lockClients.get(2112)?.emit("end"); // the lock's connection dropped: another resync may take it now
  gated.release();
  await untilUnlocked(2112);
  assert.equal(episodeFetches().length, 1, "precondition: the refresh did fetch");
  assert.deepEqual(episodeCacheOps(), [], "a refresh that lost its lock must not write beside the next one");
});

// The lock's signal reaches the Jellyfin walks themselves (guardrail 41): an
// abort mid-listing rejects, so no further page is asked for and no partial
// library reaches a write.
const jellyfinPagesAfter = (index: number, type: string) =>
  fetchCalls.slice(index).filter((c) => c.url.searchParams.get("IncludeItemTypes") === type);

test("guardrail 41: a Jellyfin Resync whose lock is lost mid-walk sends no further page, writes nothing, and answers the wind-down — not 'unreachable'", async () => {
  configureJellyfin();
  let dropAt = -1;
  respond = (url) => {
    if (url.searchParams.get("IncludeItemTypes") === "Series") return okJson({ Items: [], TotalRecordCount: 0 });
    if (url.searchParams.get("StartIndex") === "0") {
      dropAt = fetchCalls.length;
      lockClients.get(2112)?.emit("end");
    }
    // Counts more than the 5,000-item page, so the walk wants StartIndex=5000.
    return okJson({ Items: [{ Id: "jf-m1", Name: "M", ProviderIds: { Tmdb: "603" } }], TotalRecordCount: 9000 });
  };

  const res = await postJellyfinSync(jfReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }));
  await untilUnlocked(2112);

  assert.ok(dropAt > 0, "precondition: the lock dropped while the first page was served");
  assert.deepEqual(jellyfinPagesAfter(dropAt, "Movie").map((c) => c.url.href), [], "the walk must not ask for another page once the lock is gone");
  assert.equal(res.status, 503, "a lost lock is a wind-down, never 'Jellyfin unreachable' (502)");
  assert.equal(transactions.length, 0, "the stored rows stay: no write transaction ran");
  assert.deepEqual(libraryStagingLoads, [], "no partial library was staged");
  assert.ok(!errors.some((e) => e.includes("[sync/jellyfin] Failed to fetch library:")), errors.join(" | "));
});

test("guardrail 41: a held Jellyfin episode walk whose lock is lost stops paging, writes no episode cache, and is not logged as a failure", async () => {
  configureJellyfin();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const base = jellyfinSeriesResponder();
  let dropAt = -1;
  respond = async (url) => {
    if (url.searchParams.get("IncludeItemTypes") !== "Episode") return base(url);
    await gate; // held until the caller has its answer
    if (dropAt < 0) {
      dropAt = fetchCalls.length;
      lockClients.get(2112)?.emit("end");
    }
    // A full 1,000-episode page of 2,000: the walk wants StartIndex=1000 next.
    const items = Array.from({ length: 1000 }, (_, i) => ({ SeriesId: "jf-show-1", ParentIndexNumber: 1, IndexNumber: i + 1 }));
    return okJson({ Items: items, TotalRecordCount: 2000 });
  };

  const res = await postJellyfinSync(jfReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }));
  assert.equal(res.status, 200, "the caller is answered while the episode walk is still running");
  release();
  await untilUnlocked(2112);
  // A dropped connection frees the lock at once; give a walk that ignored the
  // signal the turns it would need to ask for its next page.
  for (let i = 0; i < 50; i++) await new Promise<void>((resolve) => setImmediate(resolve));

  assert.ok(dropAt > 0, "precondition: the lock dropped during the episode walk");
  assert.deepEqual(jellyfinPagesAfter(dropAt, "Episode").map((c) => c.url.href), [], "the episode walk must not ask for another page once the lock is gone");
  assert.deepEqual(episodeCacheOps(), [], "a walk that lost its lock must not rewrite the episode cache");
  assert.ok(!errors.some((e) => e.includes("[sync/jellyfin] Episode cache failed")), "a lost lock is not logged as a failed refresh");
});

// ── background resync (the admin buttons — guardrail 37a) ───────────────────

function pollReq(path: string, job: string, headers: Record<string, string>): Req {
  return new NextRequest(`http://localhost:3000${path}?job=${encodeURIComponent(job)}`, { method: "GET", headers });
}

// Polls until the job stops answering 202 — a bounded wait on the job's own
// state, never a fixed sleep.
async function pollUntilDone(get: (r: Req) => Promise<Response>, path: string, job: string, headers: Record<string, string>): Promise<Response> {
  for (let i = 0; i < 500; i++) {
    const res = await get(pollReq(path, job, headers));
    if (res.status !== 202) return res;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("the background resync never finished");
}

test("an admin's { async: true } resync answers 202 { job } at once, and the poll returns exactly the synchronous answer", async () => {
  configurePlex();
  configureJellyfin();
  const admin = await mintSession("ADMIN");
  const headers = { cookie: `${COOKIE}=${admin.token}`, origin: "http://localhost:3000" };
  for (const [label, post, get, path] of [
    ["plex", postPlexSync, getPlexSync, "/api/sync/plex"],
    ["jellyfin", postJellyfinSync, getJellyfinSync, "/api/sync/jellyfin"],
  ] as const) {
    respond = label === "plex" ? plexMovieResponder([PLEX_ITEM_FULL, PLEX_ITEM_MIN]) : jellyfinMovieResponder([JF_ITEM_FULL]);
    const start = await post(syncReq(path, { headers, body: JSON.stringify({ full: true, async: true }) }));
    assert.equal(start.status, 202, `${label}: the start answers at once`);
    const { job } = await bodyOf(start) as { job: string };
    assert.match(job, /^[0-9a-f]{32}$/);

    const done = await pollUntilDone(get, path, job, headers);
    assert.equal(done.status, 200, label);
    const body = await bodyOf(done);
    assert.equal(body.full, true, `${label}: the full flag reached the run`);
    assert.deepEqual(body.scanned, label === "plex" ? { movies: 2, tv: 0 } : { movies: 1, tv: 0 });
    await settleFireAndForget();
    assert.ok(ledgerFor(`${label}-sync`)?.ok, `${label}: the run is recorded like any other`);

    // Someone else's job id reads as gone; a USER session can't poll at all.
    const other = await mintSession("ADMIN");
    assert.equal((await get(pollReq(path, job, { cookie: `${COOKIE}=${other.token}`, origin: "http://localhost:3000" }))).status, 404);
    const user = await mintSession("USER");
    assert.equal((await get(pollReq(path, job, { cookie: `${COOKIE}=${user.token}`, origin: "http://localhost:3000" }))).status, 403);
  }
});

test("the async flag is the admin's only: a cron caller asking for it still gets the synchronous answer", async () => {
  configurePlex();
  respond = plexMovieResponder([PLEX_ITEM_FULL, PLEX_ITEM_MIN]);
  const res = await postPlexSync(plexReq({ headers: AS_CRON, body: JSON.stringify({ full: true, async: true }) }));
  assert.equal(res.status, 200);
  assert.deepEqual(await bodyOf(res), { scanned: { movies: 2, tv: 0 }, checked: 0, marked: 0, full: true });
  await settleFireAndForget();
  // …and a cron caller has no job to poll.
  assert.equal((await getPlexSync(pollReq("/api/sync/plex", "0".repeat(32), AS_CRON))).status, 403);
});

// ── Plex walks under the Resync's lock (guardrail 41) and show file paths ────
// The lock's signal reaches every Plex walk: an abort mid-listing REJECTS (no
// partial library ever reaches a write) and sends no further request. Show
// file paths come from the type=4 episode listing on every path — never from
// one allLeaves request per show.

const PLEX_ORIGIN = new URL(PLEX_BASE).origin;
const WIND_DOWN = "Sync stopped early: it lost its lock, so the remaining steps were skipped";
const plexFetchesAfter = (index: number) => fetchCalls.slice(index).filter((c) => c.url.origin === PLEX_ORIGIN);
const showPathPatches = () => rawStatements.filter((r) => r.sql.includes('UPDATE "PlexLibraryItem"'));

// A movie section listed one item per page over two pages; `onPage` runs as
// each page is served (the hook a test drops the lock from).
function twoPageMovies(onPage: (start: number) => void): (url: URL) => Response {
  return (url) => {
    if (url.pathname === "/library/sections") {
      return okJson({ MediaContainer: { Directory: [{ key: "1", title: "Movies", type: "movie" }] } });
    }
    if (url.pathname === "/library/sections/1/all") {
      const start = Number(url.searchParams.get("X-Plex-Container-Start"));
      onPage(start);
      return okJson({ MediaContainer: { totalSize: 2, Metadata: [{ ratingKey: `rk${800 + start}`, type: "movie", title: `M${start}`, Guid: [{ id: `tmdb://${800 + start}` }] }] } });
    }
    throw new Error(`unexpected Plex fetch ${url}`);
  };
}

test("guardrail 41: a Plex Resync whose lock is lost mid-walk sends no further request, writes nothing, and answers the wind-down — not 'unreachable'", async () => {
  configurePlex();
  let dropAt = -1;
  respond = twoPageMovies((start) => {
    if (start !== 0) return;
    dropAt = fetchCalls.length;
    lockClients.get(2111)?.emit("end");
  });

  const res = await postPlexSync(plexReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }));
  await untilUnlocked(2111);

  assert.ok(dropAt > 0, "precondition: the lock dropped while the first page was served");
  assert.deepEqual(plexFetchesAfter(dropAt).map((c) => c.url.href), [], "the walk must not ask for another page once the lock is gone");
  assert.equal(res.status, 503, "a lost lock is a wind-down, never 'Plex unreachable' (502)");
  assert.deepEqual(await bodyOf(res), { error: WIND_DOWN });
  assert.equal(transactions.length, 0, "the stored rows stay: no write transaction ran");
  assert.deepEqual(libraryStagingLoads, [], "no partial library was staged");
  assert.deepEqual(showPathPatches(), []);
  assert.ok(!errors.some((e) => e.includes("[sync/plex] Failed to fetch library:")), errors.join(" | "));
  assert.equal(ledgerFor("plex-sync")?.ok, false, "the run is recorded as not completed");
});

// One movie section (empty) and one show section. Shows are listed at type=2
// on /all and /recentlyAdded alike; their episodes (one each, carrying the
// file) at type=4. The type=4 listing is paged one episode per page when
// `pagedEpisodes` is set, with `onEpisodePage` run as each page is served. An
// allLeaves read answers too, so a per-show probe would succeed — only the
// request count can tell it ran.
function plexShows(
  shows: Array<{ ratingKey: string; tmdbId: number; file: string }>,
  opts: { pagedEpisodes?: boolean; onEpisodePage?: (start: number) => void | Promise<void> } = {},
): (url: URL) => Response | Promise<Response> {
  return async (url) => {
    const type = url.searchParams.get("type");
    if (url.pathname === "/library/sections") {
      return okJson({ MediaContainer: { Directory: [
        { key: "1", title: "Movies", type: "movie" },
        { key: "2", title: "TV", type: "show" },
      ] } });
    }
    if (url.pathname === "/library/sections/1/all" || url.pathname === "/library/sections/1/recentlyAdded") {
      return okJson({ MediaContainer: { totalSize: 0, Metadata: [] } });
    }
    if ((url.pathname === "/library/sections/2/all" || url.pathname === "/library/sections/2/recentlyAdded") && type === "2") {
      return okJson({ MediaContainer: {
        totalSize: shows.length,
        Metadata: shows.map((s) => ({ ratingKey: s.ratingKey, type: "show", title: `Show ${s.tmdbId}`, Guid: [{ id: `tmdb://${s.tmdbId}` }] })),
      } });
    }
    if (url.pathname === "/library/sections/2/all" && type === "4") {
      const episodes = shows.map((s) => ({ grandparentRatingKey: s.ratingKey, parentIndex: 1, index: 1, Media: [{ Part: [{ file: s.file }] }] }));
      if (!opts.pagedEpisodes) return okJson({ MediaContainer: { totalSize: episodes.length, Metadata: episodes } });
      const start = Number(url.searchParams.get("X-Plex-Container-Start"));
      await opts.onEpisodePage?.(start);
      return okJson({ MediaContainer: { totalSize: episodes.length, Metadata: episodes.slice(start, start + 1) } });
    }
    // One show's own episode listing: the recent-only per-show read.
    const leaves = /^\/library\/metadata\/([^/]+)\/allLeaves$/.exec(url.pathname);
    if (leaves) {
      const show = shows.find((s) => s.ratingKey === decodeURIComponent(leaves[1]));
      const Metadata = show ? [{ grandparentRatingKey: show.ratingKey, parentIndex: 1, index: 1, Media: [{ Part: [{ file: show.file }] }] }] : [];
      return okJson({ MediaContainer: { totalSize: Metadata.length, Metadata } });
    }
    throw new Error(`unexpected Plex fetch ${url}`);
  };
}

test("guardrail 41: a held Plex episode walk whose lock is lost stops paging and writes neither the episode cache nor a file path", async () => {
  configurePlex();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let dropAt = -1;
  respond = plexShows(
    [{ ratingKey: "show-a", tmdbId: 1399, file: "/tv/a/s01e01.mkv" }, { ratingKey: "show-b", tmdbId: 1400, file: "/tv/b/s01e01.mkv" }],
    {
      pagedEpisodes: true,
      onEpisodePage: async (start) => {
        if (start !== 0) return;
        await gate; // held until the caller has its answer
        dropAt = fetchCalls.length;
        lockClients.get(2111)?.emit("end");
      },
    },
  );

  const res = await postPlexSync(plexReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }));
  assert.equal(res.status, 200, "the caller is answered while the episode walk is still running");
  release();
  await untilUnlocked(2111);

  assert.ok(dropAt > 0, "precondition: the lock dropped during the episode walk");
  assert.deepEqual(plexFetchesAfter(dropAt).map((c) => c.url.href), [], "the episode walk must not ask for another page once the lock is gone");
  assert.deepEqual(episodeCacheOps(), [], "a walk that lost its lock must not rewrite the episode cache");
  assert.deepEqual(showPathPatches(), [], "nor patch file paths beside the next run");
  assert.ok(!errors.some((e) => e.includes("[sync/plex] Episode walk failed")), "a lost lock is not logged as a failed walk");
});

const SHOW_A = { ratingKey: "show-a", tmdbId: 1399, file: "/tv/a/s01e01.mkv" };
const SHOW_B = { ratingKey: "show-b", tmdbId: 1400, file: "/tv/b/s01e01.mkv" };
const allLeavesFetches = () => fetchCalls.filter((c) => c.url.pathname.endsWith("/allLeaves"));
const episodeListings = () => fetchCalls.filter((c) => c.url.pathname === "/library/sections/2/all" && c.url.searchParams.get("type") === "4");
function registerSecondPlexServer(): void {
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
}
// The one patch statement's (ratingKey, path) pairs, for the default instance.
function patchedShowPaths(): Array<[unknown, unknown]> {
  const patches = showPathPatches();
  assert.equal(patches.length, 1, `expected one file-path patch, saw ${patches.length}`);
  const [{ values }] = patches;
  assert.equal(values[values.length - 1], "", "scoped to the default instance");
  const pairs: Array<[unknown, unknown]> = [];
  for (let i = 0; i + 1 < values.length - 1; i += 2) pairs.push([values[i], values[i + 1]]);
  return pairs.sort((a, b) => String(a[0]).localeCompare(String(b[0])));
}

for (const [label, full, multi] of [
  ["a full resync of the only Plex server", true, false],
  ["a full resync with a second Plex server registered", true, true],
] as const) {
  test(`${label} sends no per-show allLeaves request and lands the show file paths from the episode listing`, async () => {
    configurePlex();
    if (multi) registerSecondPlexServer();
    respond = plexShows([SHOW_A, SHOW_B]);

    const res = await postPlexSync(plexReq({ headers: AS_CRON, ...(full ? { body: JSON.stringify({ full: true }) } : {}) }));
    assert.equal(res.status, 200);
    await untilUnlocked(2111);

    assert.deepEqual(allLeavesFetches().map((c) => c.url.pathname), [], "a full resync reads every show from the section listing");
    assert.equal(episodeListings().length, 1, "the paths come from ONE type=4 listing of the show section");
    assert.deepEqual(patchedShowPaths(), [["show-a", SHOW_A.file], ["show-b", SHOW_B.file]]);
  });
}

// A recent-only window names only a few shows: each is read through its own
// allLeaves rather than paging every show section's type=4 listing and
// filtering it client-side — the same episodes and file paths.
for (const [label, multi] of [
  ["a recent-only resync of the only Plex server", false],
  ["a recent-only resync with a second Plex server registered", true],
] as const) {
  test(`${label} reads a small window's shows one by one, never the section's whole episode listing, and lands their file paths`, async () => {
    configurePlex();
    if (multi) registerSecondPlexServer();
    respond = plexShows([SHOW_A, SHOW_B]);

    const res = await postPlexSync(plexReq({ headers: AS_CRON }));
    assert.equal(res.status, 200);
    await untilUnlocked(2111);

    assert.deepEqual(
      allLeavesFetches().map((c) => c.url.pathname).sort(),
      ["/library/metadata/show-a/allLeaves", "/library/metadata/show-b/allLeaves"],
      "one listing per windowed show",
    );
    assert.equal(episodeListings().length, 0, "the whole section's type=4 listing is not paged for a small window");
    assert.deepEqual(patchedShowPaths(), [["show-a", SHOW_A.file], ["show-b", SHOW_B.file]]);
  });
}

test("guardrail 37b: a full resync writes a conflated show item's episodes for the key's winner only — never for the title the dedupe dropped", async () => {
  configurePlex();
  respond = (url) => {
    if (url.pathname === "/library/sections") {
      return okJson({ MediaContainer: { Directory: [
        { key: "1", title: "Movies", type: "movie" },
        { key: "2", title: "TV", type: "show" },
      ] } });
    }
    if (url.pathname === "/library/sections/1/all") return okJson({ MediaContainer: { totalSize: 0, Metadata: [] } });
    if (url.pathname === "/library/sections/2/all" && url.searchParams.get("type") === "2") {
      return okJson({ MediaContainer: { totalSize: 1, Metadata: [
        { ratingKey: "70", type: "show", title: "Conflated", Guid: [{ id: "tmdb://100" }, { id: "tmdb://200" }] },
      ] } });
    }
    if (url.pathname === "/library/sections/2/all" && url.searchParams.get("type") === "4") {
      return okJson({ MediaContainer: { totalSize: 1, Metadata: [
        { grandparentRatingKey: "70", parentIndex: 1, index: 1, Media: [{ Part: [{ file: "/tv/r/s01e01.mkv" }] }] },
      ] } });
    }
    throw new Error(`unexpected Plex fetch ${url}`);
  };

  const res = await postPlexSync(plexReq({ headers: AS_CRON, body: JSON.stringify({ full: true }) }));
  assert.equal(res.status, 200);
  await untilUnlocked(2111);

  assert.deepEqual(
    episodeStagingRows.map((r) => [r.tmdbId, r.seasonNumber, r.episodeNumber]),
    [[100, 1, 1]],
    "200 lost key 70 to 100 and has no library row, so it must get no TVEpisodeCache rows either",
  );
});

test("a recent-only window past the per-show cap falls back to ONE section episode listing", async () => {
  const { PLEX_PER_SHOW_EPISODE_MAX } = await import("../src/lib/plex-episodes.ts");
  configurePlex();
  const many = Array.from({ length: PLEX_PER_SHOW_EPISODE_MAX + 1 }, (_, i) => ({ ratingKey: `show-${i}`, tmdbId: 5000 + i, file: `/tv/${i}/s01e01.mkv` }));
  respond = plexShows(many);

  const res = await postPlexSync(plexReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  await untilUnlocked(2111);

  assert.deepEqual(allLeavesFetches(), [], "past the cap the section listing is fewer requests");
  assert.equal(episodeListings().length, 1);
});

test("a recent-only resync fills the path of the shows it INSERTED only — a stored show row stays as the run found it", async () => {
  for (const multi of [false, true]) {
    settings.clear();
    fetchCalls.length = 0;
    rawStatements.length = 0;
    pgLockCalls.length = 0;
    configurePlex();
    if (multi) registerSecondPlexServer();
    existingPlexByType.set("TV", [SHOW_B.tmdbId]); // already in the library: not re-inserted
    respond = plexShows([SHOW_A, SHOW_B]);

    const res = await postPlexSync(plexReq({ headers: AS_CRON }));
    assert.equal(res.status, 200);
    await untilUnlocked(2111);
    assert.deepEqual(patchedShowPaths(), [["show-a", SHOW_A.file]], `multi=${multi}: recentOnly is insert-only (guardrail 13)`);
  }
});

test("with a second Plex server, a recent-only resync that inserted no show sends no episode listing at all", async () => {
  configurePlex();
  registerSecondPlexServer();
  existingPlexByType.set("TV", [SHOW_A.tmdbId, SHOW_B.tmdbId]); // every windowed show is stored already
  respond = plexShows([SHOW_A, SHOW_B]);

  const res = await postPlexSync(plexReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  await untilUnlocked(2111);
  assert.deepEqual(episodeListings(), [], "nothing new to fill, so no type=4 walk of the whole show section");
  assert.deepEqual(allLeavesFetches(), []);
  assert.deepEqual(showPathPatches(), []);
});
