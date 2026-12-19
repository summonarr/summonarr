// Route-level unit tests for the 5s play-history poller —
// src/app/api/sync/play-history/route.ts (POST). This is the OTHER half of the
// live-session finalize story: plex-events.ts is the real-time SSE writer,
// this route is the polling /status/sessions + /Sessions writer and the
// stall/absence-grace *safety net* beneath it. The two headline pins are
// CLAUDE.md guardrails 20 and 21, restated for the POLLER writer here:
//
//   Guardrail 20 — the stall anchor tracks playhead MOVEMENT, not advance.
//   The poller finalizes a STILL-PLAYING Plex session only when its playhead
//   has been FROZEN (snapshot viewOffset === stored progressMs) for
//   >= PLEX_STALL_THRESHOLD_MS (60s). A session whose playhead MOVED —
//   forward OR backward (a rewind is liveness) — must NOT stall-finalize; it
//   refreshes progressUpdatedAt (`viewOffset !== progressMs`) and updates in
//   place. Regressing the check to a strict `>` advance lets the poller
//   stall-finalize a live, rewinding stream whenever SSE wrote progressMs last.
//   The headline test seeds a frozen ghost and a moving stream side-by-side in
//   ONE snapshot and asserts only the ghost's PlayHistory row lands.
//
//   Guardrail 21 — reanchorActiveSessionsOnBoot() runs at the TOP of
//   syncPlayHistory, BEFORE any ActiveSession read that feeds a stale sweep.
//   The recorded prisma call order proves it: the very first ActiveSession
//   operation of the process is the where-less updateMany({data:{lastSeenAt}}),
//   and it precedes the source:"plex" stale-sweep findMany. The re-anchor is
//   once-guarded per process (play-history memoizes the promise), so this order
//   pin lives on the FIRST full run and later runs assert it does NOT recur.
//
// Also pinned: guardrail 27 (the recentlyFinalized ledger mark goes AFTER the
// recordCompletedSession DB write — a failed write leaves no phantom ledger
// entry, so a later poll can retry); guardrail 19 (the finalize reaches
// recordCompletedSession with the `${sessionKey}:${startedAt}` dedup key +
// skipDuplicates); SESSION_ABSENCE_GRACE_MS (absent past the 60s grace
// finalizes, within it is spared); the create/update/increment wiring for
// new + continuing sessions; auth gating through isCronAuthorized (bearer +
// admin session); and the degraded-source X-Cron-Degraded contract.
//
// Division of labour — this file pins only the ROUTE'S USE of these:
//   - tests/cron-auth.test.mts OWNS isCronAuthorized's bearer/compare internals
//     and withCronRunRecording's ok-derivation.
//   - tests/play-history.test.mts OWNS recordCompletedSession's internals
//     (playDuration math, watched/completed, the dedup key, the CAS delete) and
//     reanchorActiveSessionsOnBoot's once-guard/failure-release. Here they are
//     observed only through the prisma calls the route drives them to issue.
//   - tests/plex-events.test.mts OWNS the SSE writer's guardrail 20/21 pins;
//     this file mirrors its assertion style for the poller half.
//   - tests/rate-limit.test.mts OWNS checkRateLimit; not re-pinned here.
//
// Harness: no DB, network, or DNS. globalThis.prisma is pre-seeded with a
// recording fake + a small stateful ActiveSession store BEFORE the module graph
// loads (the poster-cache/plex-events idiom), so the route AND play-history.ts
// underneath it share one in-memory surface. globalThis.fetch is scripted per
// path (/status/sessions, /Sessions, plex.tv owner, marker metadata). The Plex
// and Jellyfin server URLs are RFC1918 IP literals — safeFetchAdminConfigured
// admits them with allowPrivate=true and (being literals) never resolves DNS;
// dns.lookup is stubbed as belt-and-braces for the plex.tv owner fetch.
//
// The one deliberate fiction (documented at the fake): the route fires
// reconcilePlexEventStream() fire-and-forget on every run. Satisfied, reconcile
// would open a real SSE connection whose 22h recycle timer leaks under the test
// process AND whose bootstrap would double-finalize the very rows this file
// seeds. Reconcile is tested in plex-events.test.mts; here it is STARVED — and
// the two callers' DB reads are told apart BY SHAPE, not by counting:
//   - plex-events reads the registry via ONE findUnique on `plexInstances`
//     (served — an absent key yields a default-only manager map) and each
//     manager's connection config via ONE findMany over
//     [plex<Slug>ServerUrl, plex<Slug>AdminToken] (doReconcile). That findMany
//     shape is starved UNCONDITIONALLY below, so every manager resolves
//     shouldRun=false and no SSE loop ever opens.
//   - the route reads its own Plex config via getMediaInstances (the same
//     served `plexInstances` findUnique) + per-instance getPlexConfig — two
//     findUniques — which the findUnique stub serves from syncSettings. The
//     route deliberately does NOT use getSyncableMediaInstances for Plex:
//     its isMediaInstanceConfigured check would issue a findMany
//     byte-identical to doReconcile's and collapse this shape split (the old
//     harness needed a fragile odd/even parity counter for exactly that).
// Real timers throughout; every source read is a bounded findMany, so short
// setImmediate drains suffice for the fire-and-forget markers/logAudit tails.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import dns from "node:dns/promises";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32); // prisma.ts pulls in token-crypto
process.env.NEXTAUTH_SECRET = "play-history-route-secret-0123456789abcdef";
process.env.AUTH_URL = "http://localhost:3000"; // unprefixed cookie name + session trusted origin
process.env.TRUST_PROXY = "true"; // silence rate-limit's module-load warning
const CRON_SECRET = "play-history-route-cron-secret-0123456789abcdef"; // >= 32 chars
process.env.CRON_SECRET = CRON_SECRET;
delete process.env.PORT;
delete process.env.BASE_PATH;

// ── real clock captured before any override; row timestamps ride it ─────────
// The poller times stall/absence off `new Date()` (system clock, NOT Date.now),
// so seeded rows MUST be built relative to the REAL clock or the gaps drift.
// Date.now is offset only to expire play-history's 15s settings cache when the
// enable flags change (the play-history.test pattern) — never for row timing.
const realNow = Date.now.bind(Date);
let clockOffsetMs = 0;
Date.now = () => realNow() + clockOffsetMs;
const agoReal = (ms: number): Date => new Date(realNow() - ms);

// ── DNS stub (belt and braces — the plex.tv owner fetch is the only DNS user) ─
const fakeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;
if ((dns as { lookup: unknown }).lookup !== fakeLookup) {
  throw new Error("could not stub dns.lookup — aborting before a real DNS query can leave the process");
}

// ── console capture (guardrail 7: warn/error only, [scope]-prefixed) ────────
const warns: string[] = [];
const errors: string[] = [];
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

// ── recording fake prisma + a stateful ActiveSession store ──────────────────
type DbCall = { model: string; op: string; args: unknown };
const dbCalls: DbCall[] = [];
function rec(model: string, op: string, args: unknown): void {
  dbCalls.push({ model, op, args });
}

interface ActiveRow {
  id: string;
  source: string;
  serverInstance: string;
  sessionKey: string;
  startedAt: Date;
  lastSeenAt: Date;
  state: string;
  mediaServerUserId: string;
  serverUsername: string;
  tmdbId: number | null;
  mediaType: string | null;
  title: string;
  year: string | null;
  seasonNumber: number | null;
  episodeNumber: number | null;
  episodeTitle: string | null;
  sourceItemId: string | null;
  posterPath: string | null;
  progressPercent: number;
  progressMs: bigint;
  startProgressMs?: bigint;
  progressUpdatedAt: Date;
  playtimeMs: bigint;
  durationMs: bigint;
  platform: string | null;
  player: string | null;
  device: string | null;
  ipAddress: string | null;
  playMethod: string | null;
  videoCodec: string | null;
  audioCodec: string | null;
  resolution: string | null;
  bitrate: number | null;
  videoDecision: string | null;
  audioDecision: string | null;
  container: string | null;
  transcodeReason: string | null;
  location: string | null;
  bandwidth: number | null;
  secure: boolean | null;
  relayed: boolean | null;
  introStartMs: number | null;
  introEndMs: number | null;
  creditsStartMs: number | null;
  creditsEndMs: number | null;
}

const activeStore = new Map<string, ActiveRow>();
let playHistoryCreateError: Error | null = null;
// ActiveSession inserts for these ids throw (a title too long for its column).
const activeCreateErrorFor = new Set<string>();
// Another writer (an overlapping tick) gets there first: a create of one of
// these ids finds the row already inserted; an update of one finds lastSeenAt
// moved by 1ms — the CAS loses, the row stays as old as it was.
const activeCreateRaceFor = new Set<string>();
const activeUpdateRaceFor = new Set<string>();
// The now-playing snapshot read (the only activeSession.findMany with an orderBy) throws.
let snapshotReadError: Error | null = null;
// The retention claim's row count, and a failing purge delete.
let retentionClaim = 0;
let playHistoryDeleteError: Error | null = null;

// Settings live in two maps to keep the reconcile-starvation fiction honest:
//   - `settings`      : play-history enable flags + thresholds (loadSettings
//                        read) and the instance registries
//                        (plexInstances/jellyfinInstances), served to any read.
//   - `syncSettings`  : the per-instance connection URLs/keys. Served to
//                        findUnique reads (getPlexConfig / getJellyfinConfig —
//                        the route's own config path) and to jellyfin-shaped
//                        findManys (getSyncableMediaInstances' configured
//                        check), but NEVER to a plex-connection-shaped findMany
//                        — that shape belongs exclusively to plex-events'
//                        per-manager doReconcile and is starved unconditionally
//                        so shouldRun=false and no SSE connection opens.
const settings = new Map<string, string>();
const syncSettings = new Map<string, string>();
const settingUpserts: Array<{ key: string; value: string }> = [];

// verifyAndRefreshSession's DB surface for the admin-session test (the
// sync-routes.test.mts fixture shape).
type DbUser = {
  role: string; permissions: bigint; mediaServer: string | null;
  sessionsRevokedAt: Date | null; passwordChangedAt: Date | null; deactivatedAt: Date | null;
  email: string | null; notificationEmail: string | null;
};
const usersById = new Map<string, DbUser>();
const sessionRows = new Set<string>();

interface ActiveWhere {
  id?: string | { in: string[] };
  source?: string;
  serverInstance?: string;
  lastSeenAt?: Date | { lt: Date };
  OR?: unknown[];
}
// The Jellyfin existing-row prefetch: `OR: [{ id: { in } }, { sessionKey: { in } }]`
// under a (source, serverInstance) filter. Served so the Jellyfin UPDATE branch is
// reachable; the (msUserId, itemId) fallback query has a different OR shape and
// still gets no rows.
type JfPrefetchOr = [{ id: { in: string[] } }, { sessionKey: { in: string[] } }];
function isJfPrefetchOr(or: unknown[]): or is JfPrefetchOr {
  const first = or[0] as { id?: { in?: unknown } } | undefined;
  const second = or[1] as { sessionKey?: { in?: unknown } } | undefined;
  return or.length === 2 && Array.isArray(first?.id?.in) && Array.isArray(second?.sessionKey?.in);
}
interface FindManyArgs { where?: ActiveWhere; select?: unknown; orderBy?: unknown }
interface UpdateManyArgs { where?: ActiveWhere; data: Record<string, unknown> }
interface DeleteManyArgs { where: ActiveWhere }
interface CreateManyArgs { data: Array<Record<string, unknown>>; skipDuplicates?: boolean }

function matchesFindMany(row: ActiveRow, where?: ActiveWhere): boolean {
  if (!where) return true;
  if (where.OR) {
    if (!isJfPrefetchOr(where.OR)) return false; // jellyfin (msUser,itemId) fallback — no rows seeded for it
    if (where.source !== undefined && row.source !== where.source) return false;
    if (where.serverInstance !== undefined && row.serverInstance !== where.serverInstance) return false;
    return where.OR[0].id.in.includes(row.id) || where.OR[1].sessionKey.in.includes(row.sessionKey);
  }
  if (typeof where.id === "object" && "in" in where.id) return where.id.in.includes(row.id);
  if (typeof where.id === "string") return row.id === where.id;
  if (where.source !== undefined && row.source !== where.source) return false;
  // Both sources' absence sweeps are serverInstance-scoped — honoring the
  // filter is what makes the cross-instance isolation tests below meaningful.
  if (where.serverInstance !== undefined && row.serverInstance !== where.serverInstance) return false;
  if (where.lastSeenAt && typeof where.lastSeenAt === "object" && "lt" in where.lastSeenAt) {
    return row.lastSeenAt.getTime() < where.lastSeenAt.lt.getTime();
  }
  return true;
}

const fakePrisma = {
  setting: {
    findMany: async (args?: { where?: { key?: { in?: string[] } } }) => {
      rec("setting", "findMany", args);
      const keys = args?.where?.key?.in ?? [];
      // A findMany over plex<Slug>ServerUrl/plex<Slug>AdminToken is, by
      // construction, plex-events' per-manager doReconcile connection read —
      // the route's own Plex config path is findUnique-shaped (getPlexConfig)
      // precisely so this starvation can be UNCONDITIONAL. Serving these keys
      // here would let reconcile open a real SSE connection under test (22h
      // recycle timer leak + a bootstrap that double-finalizes seeded rows).
      // Side benefit: if the route ever regresses to a plex findMany read
      // (e.g. getSyncableMediaInstances("plex")), every plex test in this
      // file fails loudly instead of the two callers silently interleaving.
      const isPlexEventsRead = keys.some((k) => /^plex([A-Z][A-Za-z0-9]*)?(ServerUrl|AdminToken)$/.test(k));
      if (isPlexEventsRead) return [];
      // The media-instance registry's isMediaInstanceConfigured("jellyfin", slug)
      // check is the only OTHER caller of this bulk path; it asks for
      // jellyfin<Slug>Url/jellyfin<Slug>ApiKey (jellyfinUrl/jellyfinApiKey for the
      // default instance, jellyfinRemoteUrl/jellyfinRemoteApiKey for a named one —
      // see jellyfinSettingKey in media-instances.ts) and must keep seeing them
      // for EVERY instance, not just the default's exact key spelling.
      const isSyncRead = keys.some((k) => /^jellyfin([A-Z][A-Za-z0-9]*)?(Url|ApiKey)$/.test(k));
      const rows: Array<{ key: string; value: string }> = [];
      for (const k of keys) {
        if (isSyncRead && syncSettings.has(k)) rows.push({ key: k, value: syncSettings.get(k)! });
        else if (settings.has(k)) rows.push({ key: k, value: settings.get(k)! });
      }
      return rows;
    },
    upsert: async (args: { where: { key: string }; create: { key: string; value: string } }) => {
      rec("setting", "upsert", args);
      settingUpserts.push({ key: args.where.key, value: args.create.value });
      settings.set(args.where.key, args.create.value);
      return args.create;
    },
    // getJellyfinConfig, getPlexConfig (the route's per-instance connection
    // reads), and the media-instance registry all read single keys via
    // findUnique rather than the bulk findMany above. Connection URLs/keys
    // live in syncSettings; a registry key (jellyfinInstances/plexInstances)
    // with nothing seeded returns null, so the instance list resolves to just
    // the default ("") instance — exactly what every single-server test here
    // assumes. NOTE: the registry findUnique is shared by the route AND
    // plex-events' map reconcile — serving it to both is fine, because each
    // manager it spawns starves on the findMany above and never starts.
    findUnique: async (args?: { where?: { key?: string } }) => {
      rec("setting", "findUnique", args);
      const key = args?.where?.key;
      if (!key) return null;
      if (syncSettings.has(key)) return { key, value: syncSettings.get(key)! };
      if (settings.has(key)) return { key, value: settings.get(key)! };
      return null;
    },
  },
  activeSession: {
    findMany: async (args?: FindManyArgs) => {
      rec("activeSession", "findMany", args);
      if (snapshotReadError && args?.orderBy) throw snapshotReadError;
      return [...activeStore.values()].filter((r) => matchesFindMany(r, args?.where));
    },
    updateMany: async (args: UpdateManyArgs) => {
      rec("activeSession", "updateMany", args);
      if (!args.where) return { count: activeStore.size }; // the where-less boot re-anchor
      const id = typeof args.where.id === "string" ? args.where.id : undefined;
      if (!id) return { count: 0 };
      const row = activeStore.get(id);
      if (!row) return { count: 0 };
      if (activeUpdateRaceFor.has(id)) row.lastSeenAt = new Date(row.lastSeenAt.getTime() - 1);
      // CAS on lastSeenAt: a stale prefetch loses to a concurrent writer.
      if (args.where.lastSeenAt instanceof Date && row.lastSeenAt.getTime() !== args.where.lastSeenAt.getTime()) {
        return { count: 0 };
      }
      return { count: 1 };
    },
    createMany: async (args: CreateManyArgs) => {
      rec("activeSession", "createMany", args);
      if (args.data.some((d) => activeCreateErrorFor.has(String(d.id)))) {
        throw new Error("value too long for type character varying(500)");
      }
      // ON CONFLICT DO NOTHING: the count is the rows actually inserted.
      let count = 0;
      for (const d of args.data) {
        const row = d as unknown as ActiveRow;
        if (activeCreateRaceFor.has(row.id) && !activeStore.has(row.id)) activeStore.set(row.id, { ...row });
        if (activeStore.has(row.id)) continue;
        activeStore.set(row.id, row);
        count++;
      }
      return { count };
    },
    deleteMany: async (args: DeleteManyArgs) => {
      rec("activeSession", "deleteMany", args);
      const id = typeof args.where.id === "string" ? args.where.id : undefined;
      if (id && activeStore.has(id)) {
        const row = activeStore.get(id)!;
        if (!(args.where.lastSeenAt instanceof Date) || row.lastSeenAt.getTime() === args.where.lastSeenAt.getTime()) {
          activeStore.delete(id);
          return { count: 1 };
        }
      }
      return { count: 0 };
    },
  },
  playHistory: {
    createMany: async (args: CreateManyArgs) => {
      // Record only a SUCCESSFUL write so historyRows() reflects rows that
      // actually landed — a throwing createMany writes nothing in a real DB
      // (the guardrail-27 failed-finalize case).
      if (playHistoryCreateError) throw playHistoryCreateError;
      rec("playHistory", "createMany", args);
      return { count: args.data.length };
    },
    findFirst: async (args: unknown) => {
      rec("playHistory", "findFirst", args);
      return null; // no resume-group chaining in these fixtures
    },
    // The retention purge reads the ids of one batch before deleting them.
    findMany: async (args: unknown) => {
      rec("playHistory", "findMany", args);
      return [{ id: "old-1" }];
    },
    deleteMany: async (args: unknown) => {
      rec("playHistory", "deleteMany", args);
      if (playHistoryDeleteError) throw playHistoryDeleteError;
      return { count: 0 };
    },
  },
  plexLibraryItem: {
    // Returns whatever plexLibRows holds — the movie-prefetch fallback for a
    // session whose Guid carries no tmdb id (guardrail 37c) reads through here.
    findMany: async (args: unknown) => { rec("plexLibraryItem", "findMany", args); return plexLibRows; },
    findFirst: async (args: unknown) => { rec("plexLibraryItem", "findFirst", args); return null; },
  },
  jellyfinLibraryItem: {
    // Returns whatever jfLibRows holds — the poller's tmdbId fallback for a
    // session whose payload carries no ProviderIds.Tmdb reads through here.
    findMany: async (args: unknown) => { rec("jellyfinLibraryItem", "findMany", args); return jfLibRows; },
    findFirst: async (args: unknown) => { rec("jellyfinLibraryItem", "findFirst", args); return null; },
  },
  tmdbMediaCore: {
    findMany: async (args: unknown) => { rec("tmdbMediaCore", "findMany", args); return []; },
  },
  tmdbCache: {
    findUnique: async (args: unknown) => { rec("tmdbCache", "findUnique", args); return null; },
    findMany: async (args: unknown) => { rec("tmdbCache", "findMany", args); return []; },
  },
  user: {
    findUnique: async (args: { where: { id: string } }) => {
      const u = usersById.get(args.where.id);
      return u ? { ...u } : null;
    },
    // The concurrent-stream alert's admin read (stream-limit-data.ts).
    findMany: async (args: unknown) => { rec("user", "findMany", args); return [{ id: "stream-admin" }]; },
  },
  // The concurrent-stream alert's inbox row and agent fan-out (no agents).
  notification: {
    create: async (args: { data: Record<string, unknown> }) => { rec("notification", "create", args); return args.data; },
  },
  notificationAgent: {
    findMany: async () => [],
  },
  authSession: {
    findUnique: async (args: { where: { sessionId: string } }) =>
      sessionRows.has(args.where.sessionId)
        ? { id: `row-${args.where.sessionId}`, sessionId: args.where.sessionId }
        : null,
    update: async () => ({}), // lastSeenAt fire-and-forget touch
  },
  // Retention CAS: INSERT ... ON CONFLICT ... — 0 (not claimed) by default so
  // purgeOldHistory never runs (retention is unset in these fixtures anyway).
  $executeRaw: async (strings: TemplateStringsArray, ..._v: unknown[]) => {
    rec("$", "executeRaw", strings.join("?"));
    return retentionClaim;
  },
  $queryRaw: async () => {
    throw new Error("unexpected prisma.$queryRaw — no poller path uses it in these tests");
  },
  // resolveMediaServerUser's serialized upsert. The poller passes no email and
  // no serverMachineId, so the tx only takes the advisory lock and upserts.
  $transaction: async (arg: unknown, _opts?: unknown) => {
    if (typeof arg === "function") {
      const tx = {
        $executeRawUnsafe: async (sql: string) => { rec("$", "executeRawUnsafe", sql); return 0; },
        // registeredSlugsForUpdateInTx: a NEW identity on a named server reads
        // the registry row under lock (created inactive when the server is gone).
        $queryRaw: async (sql: { values?: unknown[] }) => {
          const value = settings.get(String(sql.values?.[0]));
          return value !== undefined ? [{ value }] : [];
        },
        user: { findUnique: async () => null },
        mediaServerUser: {
          findUnique: async () => null,
          upsert: async (a: { create: { source: string; sourceUserId: string } }) => {
            rec("mediaServerUser", "upsert", a);
            return { id: `msu:${a.create.source}:${a.create.sourceUserId}` };
          },
        },
      };
      return (arg as (t: typeof tx) => Promise<unknown>)(tx);
    }
    return Promise.all(arg as Promise<unknown>[]);
  },
};
(globalThis as unknown as { prisma: unknown }).prisma = fakePrisma;

// ── scripted fetch: /status/sessions, /Sessions, plex.tv owner, markers ─────
const PLEX_URL = "http://10.66.0.1:32400"; // RFC1918 literal: admin SSRF, no DNS
const JF_URL = "http://10.66.0.2:8096";
// A second, independently-configured Jellyfin server (multi-server support —
// the guardrail-20-style session-id-collision test uses this). Unconfigured
// (no registry/connection Settings seeded) by default, so every existing
// single-instance test is unaffected — getSyncableMediaInstances resolves to
// just the default instance unless a test explicitly seeds jellyfinInstances.
const JF_REMOTE_URL = "http://10.66.0.3:8096";
// Second Plex server, same deal: dormant until a test seeds `plexInstances` +
// the plexRemoteServerUrl/plexRemoteAdminToken connection keys.
const PLEX_REMOTE_URL = "http://10.66.0.4:32400";
type FetchRecord = { url: string; method: string };
const fetchLog: FetchRecord[] = [];
let plexSnapshot: Array<Record<string, unknown>> = [];
let plexRemoteSnapshot: Array<Record<string, unknown>> = [];
let jfSnapshot: Array<Record<string, unknown>> = [];
let jfRemoteSnapshot: Array<Record<string, unknown>> = [];
// JellyfinLibraryItem rows the poller's tmdbId fallback sees. Default [] keeps
// every pre-existing test's "no library row" behaviour.
let jfLibRows: Array<Record<string, unknown>> = [];
// PlexLibraryItem rows, same idea. Default [] keeps every Guid-carrying fixture
// on the in-payload tmdb id.
let plexLibRows: Array<Record<string, unknown>> = [];
let plexSessionsStatus = 200;
let plexRemoteSessionsStatus = 200;
let jfSessionsStatus = 200;
// A slow sibling server: the Jellyfin /Sessions answer is held this long.
let jfSessionsDelayMs = 0;

const okJson = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// A plex.tv outage: the owner lookup fails (and, uncached, keeps failing).
let plexTvDown = false;

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  fetchLog.push({ url: String(input), method: init?.method ?? "GET" });
  if (url.hostname === "plex.tv" && url.pathname === "/api/v2/user") {
    if (plexTvDown) return new Response("unavailable", { status: 503 });
    return okJson({ id: 9, email: "owner@plex.tv", username: "owner", thumb: "" });
  }
  if (url.pathname === "/status/sessions") {
    if (url.origin === PLEX_REMOTE_URL) {
      return okJson({ MediaContainer: { Metadata: plexRemoteSnapshot } }, plexRemoteSessionsStatus);
    }
    return okJson({ MediaContainer: { Metadata: plexSnapshot } }, plexSessionsStatus);
  }
  if (url.pathname.startsWith("/library/metadata/")) {
    return okJson({ MediaContainer: { Metadata: [{}] } }); // no markers → no marker updateMany
  }
  if (url.pathname === "/Sessions") {
    if (jfSessionsDelayMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, jfSessionsDelayMs));
    if (url.origin === JF_REMOTE_URL) return okJson(jfRemoteSnapshot, jfSessionsStatus);
    return okJson(jfSnapshot, jfSessionsStatus);
  }
  throw new Error(`unexpected fetch in test: ${String(input)}`);
}) as typeof fetch;

// ── dynamic imports (stubs above genuinely precede the module graph) ────────
const { NextRequest } = await import("next/server");
const { POST } = await import("../src/app/api/sync/play-history/route.ts");
const { PLEX_STALL_THRESHOLD_MS, isPlexSessionRecentlyFinalized, markPlexSessionFinalized, pruneRecentlyFinalized } =
  await import("../src/lib/plex-events.ts");
const { SESSION_ABSENCE_GRACE_MS } = await import("../src/lib/play-history.ts");
const { signSessionJwt } = await import("../src/lib/session-jwt.ts");
const { getSessionCookieName } = await import("../src/lib/session-cookie.ts");

type Req = InstanceType<typeof NextRequest>;
const COOKIE = getSessionCookieName();

// ── request + assertion helpers ─────────────────────────────────────────────
function phReq(opts: { headers?: Record<string, string> } = {}): Req {
  return new NextRequest("http://localhost:3000/api/sync/play-history", {
    method: "POST",
    headers: opts.headers,
  });
}
const AS_CRON = { authorization: `Bearer ${CRON_SECRET}` };

async function bodyOf(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}

// Let the route's fire-and-forget tails (reconcile, getPlexMarkers, setPlexReachable)
// settle before assertions — the route deliberately does not await them.
async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

function activeUpdatesFor(id: string): UpdateManyArgs[] {
  return dbCalls
    .filter((c) => c.model === "activeSession" && c.op === "updateMany" && (c.args as UpdateManyArgs).where?.id === id)
    .map((c) => c.args as UpdateManyArgs);
}
function activeCreatesFor(id: string): Array<Record<string, unknown>> {
  return dbCalls
    .filter((c) => c.model === "activeSession" && c.op === "createMany")
    .flatMap((c) => (c.args as CreateManyArgs).data)
    .filter((d) => d.id === id);
}
function historyRows(): Array<Record<string, unknown>> {
  return dbCalls
    .filter((c) => c.model === "playHistory" && c.op === "createMany")
    .flatMap((c) => (c.args as CreateManyArgs).data);
}
// The where-less lastSeenAt updateMany that reanchorActiveSessionsOnBoot issues.
function reanchorCalls(): DbCall[] {
  return dbCalls.filter(
    (c) => c.model === "activeSession" && c.op === "updateMany" && !(c.args as UpdateManyArgs).where,
  );
}

// ── ActiveSession row factory (every generated scalar; a Plex movie base) ────
function makeRow(sessionKey: string, over: Partial<ActiveRow> = {}): ActiveRow {
  return {
    id: `plex:${sessionKey}`,
    source: "plex",
    serverInstance: "", // default instance; named-instance rows override id + serverInstance together
    sessionKey,
    startedAt: agoReal(2_000_000),
    lastSeenAt: agoReal(30_000),
    state: "playing",
    mediaServerUserId: "msu-1",
    serverUsername: "alice",
    tmdbId: null, // null skips the tmdbCache poster read in recordCompletedSession
    mediaType: null,
    title: "Test Movie",
    year: "2020",
    seasonNumber: null,
    episodeNumber: null,
    episodeTitle: null,
    sourceItemId: null, // null skips the ratingKey-change branch + resume findFirst
    posterPath: null,
    progressPercent: 0,
    progressMs: 100_000n,
    progressUpdatedAt: agoReal(30_000),
    playtimeMs: 600_000n, // >> MIN_PLAY_DURATION_S (90s) so a finalize writes a row
    durationMs: 1_260_000n,
    platform: "Roku",
    player: "Plex for Roku",
    device: "Roku",
    ipAddress: "10.0.0.9",
    playMethod: "DirectPlay",
    videoCodec: "h264",
    audioCodec: "aac",
    resolution: "1080",
    bitrate: 8000,
    videoDecision: "directplay",
    audioDecision: "directplay",
    container: "mkv",
    transcodeReason: null,
    location: "lan",
    bandwidth: 9000,
    secure: true,
    relayed: false,
    introStartMs: null,
    introEndMs: null,
    creditsStartMs: null,
    creditsEndMs: null,
    ...over,
  };
}
function seed(row: ActiveRow): ActiveRow {
  activeStore.set(row.id, row);
  return row;
}

// A raw Plex /status/sessions Metadata entry that getPlexSessions parses into a
// PlexSessionData with the given sessionKey/state/viewOffset. Movie type with a
// tmdb Guid so no episode/library fallback lookups fire.
function plexSnap(
  sessionKey: string,
  opts: { state?: string; viewOffset: number; duration?: number; ratingKey?: string; platform?: string; guids?: Array<{ id: string }> },
): Record<string, unknown> {
  return {
    sessionKey,
    User: { id: `acct-${sessionKey}`, title: "alice", thumb: "" },
    Player: { state: opts.state ?? "playing", platform: opts.platform ?? "Roku", title: "Plex for Roku" },
    type: "movie",
    ratingKey: opts.ratingKey ?? `rk-${sessionKey}`,
    title: "Test Movie",
    year: 2020,
    duration: opts.duration ?? 1_260_000,
    viewOffset: opts.viewOffset,
    Guid: opts.guids ?? [{ id: "tmdb://550" }],
  };
}

// A raw Jellyfin /Sessions entry parsed into a JellyfinSessionData.
function jfSnap(
  playSessionId: string,
  opts: { itemId?: string; positionTicks: number; durationTicks?: number },
): Record<string, unknown> {
  return {
    Id: playSessionId,
    PlaySessionId: playSessionId,
    UserId: `jf-acct-${playSessionId}`,
    UserName: "bob",
    Client: "Jellyfin Web",
    DeviceName: "Firefox",
    PlayState: { IsPaused: false, PositionTicks: opts.positionTicks, PlayMethod: "DirectPlay" },
    NowPlayingItem: {
      Id: opts.itemId ?? `jf-item-${playSessionId}`,
      Name: "JF Movie",
      Type: "Movie",
      ProductionYear: 2021,
      RunTimeTicks: opts.durationTicks ?? 72_000_000_000,
      ProviderIds: { Tmdb: "551" },
    },
  };
}

// ── config: play history + both sources enabled for the whole file ──────────
// Constant across tests (one loadSettings populates the 15s cache) except the
// disabled test, which flips playHistoryEnabled and busts the cache.
settings.set("playHistoryEnabled", "true");
settings.set("playHistoryPlexEnabled", "true");
settings.set("playHistoryJellyfinEnabled", "true");
syncSettings.set("plexServerUrl", PLEX_URL);
syncSettings.set("plexAdminToken", "plex-admin-token-1");
syncSettings.set("jellyfinUrl", JF_URL);
syncSettings.set("jellyfinApiKey", "jf-api-key-1");

function bustSettingsCache(): void {
  clockOffsetMs += 16_000; // SETTINGS_CACHE_TTL is 15s — expire the cached config
}

let userSeq = 0;
async function mintSession(role: string): Promise<{ userId: string; token: string }> {
  userSeq++;
  const userId = `ph-user-${userSeq}`;
  const sessionId = `ph-sess-${userSeq}`;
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

beforeEach(() => {
  dbCalls.length = 0;
  warns.length = 0;
  // NOTE: `errors` is deliberately never reset — the final test pins the route
  // stays console.error-silent across the whole file (guardrail 7).
  fetchLog.length = 0;
  settingUpserts.length = 0;
  activeStore.clear();
  plexSnapshot = [];
  plexRemoteSnapshot = [];
  jfSnapshot = [];
  jfLibRows = [];
  plexLibRows = [];
  plexSessionsStatus = 200;
  plexRemoteSessionsStatus = 200;
  jfSessionsStatus = 200;
  jfSessionsDelayMs = 0;
  playHistoryCreateError = null;
  activeCreateErrorFor.clear();
  activeCreateRaceFor.clear();
  activeUpdateRaceFor.clear();
  snapshotReadError = null;
  retentionClaim = 0;
  playHistoryDeleteError = null;
  // Clear the process-global recently-finalized ledger so a mark from a prior
  // test can't filter this test's session out of the poll (plex-events pattern).
  pruneRecentlyFinalized(Number.MAX_SAFE_INTEGER);
});

// ═══ Auth gating (guardrail 6 — the route funnels through isCronAuthorized) ══

test("unauthenticated POST → 403 before any fetch, DB write, reanchor, or cron-ledger record", async () => {
  const res = await POST(phReq());
  assert.equal(res.status, 403);
  assert.deepEqual(await bodyOf(res), { error: "Forbidden" });
  await settle();
  assert.equal(fetchLog.length, 0, "the auth gate must run before any upstream fetch");
  assert.equal(dbCalls.length, 0, "no DB call may run for an unauthorized caller");
  assert.equal(reanchorCalls().length, 0, "the boot re-anchor stays unspent — POST 403s before withCronRunRecording");
  assert.equal(settingUpserts.length, 0, "withCronRunRecording is not entered pre-auth (no cron ledger row)");
});

test("a wrong bearer secret → 403 with zero fetches (route wiring; compare internals owned by cron-auth tests)", async () => {
  const res = await POST(phReq({ headers: { authorization: "Bearer not-the-cron-secret-000000000000" } }));
  assert.equal(res.status, 403);
  await settle();
  assert.equal(fetchLog.length, 0);
  assert.equal(dbCalls.length, 0);
});

test("play history disabled → 200 message, no source fetch, and the boot re-anchor is NOT yet spent", async () => {
  settings.set("playHistoryEnabled", "false");
  bustSettingsCache();
  const res = await POST(phReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  assert.deepEqual(await bodyOf(res), { message: "Play history tracking is disabled" });
  await settle();
  // The disabled short-circuit returns BEFORE reanchorActiveSessionsOnBoot and
  // before any /status/sessions or /Sessions fetch.
  assert.equal(reanchorCalls().length, 0, "the disabled early-return must not reach the boot re-anchor");
  assert.ok(!fetchLog.some((f) => f.url.includes("/status/sessions") || f.url.includes("/Sessions")),
    "a disabled route must fetch neither media server");
  // Restore for every subsequent test (constant enabled config).
  settings.set("playHistoryEnabled", "true");
  bustSettingsCache();
});

// ═══ Guardrail 21 — reanchor-before-stale-sweep, on the FIRST full run ══════
// MUST be the first test that reaches a full sync: reanchorActiveSessionsOnBoot
// is once-guarded per process, so it fires exactly once and this is where.

test("GUARDRAIL 21: Bearer authorizes and the boot re-anchor runs (where-less updateMany) BEFORE the source:plex stale-sweep read", async () => {
  seed(makeRow("g21", { lastSeenAt: agoReal(120_000) }));
  plexSnapshot = [plexSnap("g21", { viewOffset: 100_000 })]; // playing, moved → plain update
  const res = await POST(phReq({ headers: AS_CRON }));
  assert.equal(res.status, 200, "Bearer CRON_SECRET must authorize the poller");
  await settle();

  // The re-anchor first reads every row's pre-boot lastSeenAt (where-less,
  // select-only) so an absence finalize can record the real stop time; that
  // read feeds no grace check. Everything else must come after the write.
  const isPreBootRead = (c: DbCall) =>
    c.model === "activeSession" && c.op === "findMany"
    && !(c.args as { where?: unknown } | undefined)?.where
    && Boolean((c.args as { select?: { lastSeenAt?: boolean } } | undefined)?.select?.lastSeenAt);
  const preBootIdx = dbCalls.findIndex(isPreBootRead);
  const firstActiveIdx = dbCalls.findIndex((c) => c.model === "activeSession" && !isPreBootRead(c));
  assert.ok(preBootIdx !== -1 && preBootIdx < firstActiveIdx, "the pre-boot lastSeenAt read happens before the re-anchor write");
  assert.notEqual(firstActiveIdx, -1, "a full run must touch ActiveSession");
  const first = dbCalls[firstActiveIdx];
  assert.equal(
    first.op,
    "updateMany",
    "guardrail 21: the FIRST ActiveSession operation of the process must be the boot re-anchor updateMany — a stale-sweep read before it measures the absence grace off a pre-restart lastSeenAt and finalizes still-playing sessions",
  );
  assert.equal((first.args as UpdateManyArgs).where, undefined, "guardrail 21: the re-anchor covers EVERY row (no where clause)");
  assert.ok((first.args as UpdateManyArgs).data.lastSeenAt instanceof Date, "guardrail 21: the re-anchor stamps lastSeenAt to a fresh Date");

  const plexReadIdx = dbCalls.findIndex(
    (c) => c.model === "activeSession" && c.op === "findMany" && (c.args as FindManyArgs).where?.source === "plex",
  );
  assert.notEqual(plexReadIdx, -1, "syncPlexSessions must read the plex ActiveSession rows for its stale sweep");
  assert.ok(
    firstActiveIdx < plexReadIdx,
    "guardrail 21: reanchorActiveSessionsOnBoot() must complete BEFORE the source:plex stale-sweep read — reordering re-exposes the restart finalize-and-ledger-lock bug",
  );
  assert.equal(reanchorCalls().length, 1, "exactly one boot re-anchor on the first full run");
});

test("an ADMIN cookie session (DB-checked, same-origin) authorizes; a USER session is 403; the boot re-anchor does NOT run again", async () => {
  const admin = await mintSession("ADMIN");
  const res = await POST(phReq({ headers: { cookie: `${COOKIE}=${admin.token}`, origin: "http://localhost:3000" } }));
  assert.equal(res.status, 200, "an active admin session must authorize the poller");
  await settle();
  assert.equal(
    reanchorCalls().length,
    0,
    "guardrail 21: reanchorActiveSessionsOnBoot is once-guarded PER PROCESS — a later run must not re-run it (that would blind the absence grace to real downtime)",
  );

  const user = await mintSession("USER");
  const denied = await POST(phReq({ headers: { cookie: `${COOKIE}=${user.token}`, origin: "http://localhost:3000" } }));
  assert.equal(denied.status, 403, "a plain USER session cannot drive the poller");
});

// ═══ Guardrail 20 — the poller stall detector (playhead MOVEMENT, not advance) ═

test("GUARDRAIL 20: a FROZEN playhead past PLEX_STALL_THRESHOLD_MS stall-finalizes, a MOVING one in the SAME snapshot does NOT", async () => {
  assert.equal(PLEX_STALL_THRESHOLD_MS, 60_000, "the poller imports the 60s stall contract");
  const past = PLEX_STALL_THRESHOLD_MS + 1_000; // 61s: the anchor has aged past the threshold
  // Frozen ghost: viewOffset === stored progressMs, anchor 61s old, playing.
  const frozen = seed(makeRow("g20-frozen", {
    state: "playing", progressMs: 500_000n, progressUpdatedAt: agoReal(past), lastSeenAt: agoReal(past),
  }));
  // Live stream: viewOffset advanced, anchor equally 61s old, playing.
  seed(makeRow("g20-move", {
    state: "playing", progressMs: 500_000n, progressUpdatedAt: agoReal(past), lastSeenAt: agoReal(past),
  }));
  plexSnapshot = [
    plexSnap("g20-frozen", { viewOffset: 500_000 }), // identical → frozen
    plexSnap("g20-move", { viewOffset: 560_000 }), // advanced → moved
  ];

  const res = await POST(phReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  await settle();

  // Only the frozen ghost writes a PlayHistory row (guardrail 19 dedup key too).
  const rows = historyRows();
  assert.equal(rows.length, 1, "guardrail 20: exactly ONE finalize — the frozen ghost, never the moving stream");
  assert.equal(
    rows[0].sourceSessionId,
    `g20-frozen:${frozen.startedAt.toISOString()}`,
    "guardrail 19: the finalize reaches recordCompletedSession with the sessionKey:startedAt dedup key",
  );
  assert.equal(isPlexSessionRecentlyFinalized("plex:g20-frozen"), true, "the stall-finalized ghost is ledgered against re-create");
  assert.equal(activeStore.has("plex:g20-frozen"), false, "the ghost's ActiveSession row is CAS-deleted by the finalize");

  // The moving stream is updated in place — NOT finalized, NOT ledgered — and
  // its stall anchor is refreshed because the playhead moved.
  assert.equal(isPlexSessionRecentlyFinalized("plex:g20-move"), false, "guardrail 20: a moving stream must NOT be ledger-locked");
  assert.ok(activeStore.has("plex:g20-move"), "the moving stream's row survives the poll");
  const moveUpd = activeUpdatesFor("plex:g20-move");
  assert.equal(moveUpd.length, 1, "the moving stream takes the update path");
  assert.equal(moveUpd[0].data.progressMs, 560_000n, "the moved playhead is written through");
  assert.ok(
    moveUpd[0].data.progressUpdatedAt instanceof Date,
    "guardrail 20: a moving stream refreshes the stall anchor (progressUpdatedAt) and is spared — the sharper `!==`-vs-`>` distinction is pinned by the backward-seek test below",
  );
});

test("GUARDRAIL 20: a BACKWARD seek is movement — the anchor refreshes and the session is NOT stall-finalized", async () => {
  const past = PLEX_STALL_THRESHOLD_MS + 5_000;
  seed(makeRow("g20-rewind", {
    state: "playing", progressMs: 800_000n, progressUpdatedAt: agoReal(past), lastSeenAt: agoReal(past),
  }));
  // 800000 → 300000 is a 500s rewind (well past the 10s jitter tolerance) so it
  // both counts as movement AND writes through.
  plexSnapshot = [plexSnap("g20-rewind", { viewOffset: 300_000 })];

  await POST(phReq({ headers: AS_CRON }));
  await settle();

  assert.equal(historyRows().length, 0, "guardrail 20: a rewinding stream is live, not a ghost — no finalize");
  assert.equal(isPlexSessionRecentlyFinalized("plex:g20-rewind"), false, "no ledger lock for a rewind");
  const upd = activeUpdatesFor("plex:g20-rewind");
  assert.equal(upd.length, 1);
  assert.equal(upd[0].data.progressMs, 300_000n, "a genuine seek-back is written through");
  assert.ok(
    upd[0].data.progressUpdatedAt instanceof Date,
    "guardrail 20: viewOffset(300000) !== progressMs(800000) is MOVEMENT — a strict `>` advance check would read !moved and stall-finalize this live stream at 60s",
  );
});

test("GUARDRAIL 20: a sub-tolerance BACKSTEP is clamped, so it is NOT movement and a 61s-old anchor still stall-finalizes", async () => {
  const past = PLEX_STALL_THRESHOLD_MS + 1_000;
  const ghost = seed(makeRow("g20-jitter", {
    state: "playing", progressMs: 100_000n, progressUpdatedAt: agoReal(past), lastSeenAt: agoReal(past),
  }));
  // 100000 → 95000 is a 5s backstep, INSIDE the 10s jitter tolerance, so
  // nextProgressMs clamps back to the stored 100000 and the snapshot can never
  // converge. Counting that as movement would refresh progressUpdatedAt on
  // every 5s tick forever and the stall detector could never fire.
  plexSnapshot = [plexSnap("g20-jitter", { viewOffset: 95_000 })];

  await POST(phReq({ headers: AS_CRON }));
  await settle();

  const rows = historyRows();
  assert.equal(rows.length, 1, "guardrail 20: a clamped backstep is not movement — the frozen ghost is finalized at 60s");
  assert.equal(
    rows[0].sourceSessionId,
    `g20-jitter:${ghost.startedAt.toISOString()}`,
    "guardrail 19: the stall finalize carries the sessionKey:startedAt dedup key",
  );
  assert.equal(isPlexSessionRecentlyFinalized("plex:g20-jitter"), true, "the stall-finalized ghost is ledgered against re-create");
  assert.equal(activeStore.has("plex:g20-jitter"), false, "the ghost's ActiveSession row is CAS-deleted by the finalize");
  assert.equal(activeUpdatesFor("plex:g20-jitter").length, 0, "the stall path returns before the in-place update");
});

test("GUARDRAIL 20: a frozen playhead still WITHIN the 60s threshold updates in place (no stall, no anchor refresh)", async () => {
  seed(makeRow("g20-young", {
    state: "playing", progressMs: 400_000n, progressUpdatedAt: agoReal(30_000), lastSeenAt: agoReal(30_000),
  }));
  plexSnapshot = [plexSnap("g20-young", { viewOffset: 400_000 })]; // frozen, but only 30s old

  await POST(phReq({ headers: AS_CRON }));
  await settle();

  assert.equal(historyRows().length, 0, "a 30s-frozen playhead is under the 60s stall threshold — not a ghost yet");
  assert.ok(activeStore.has("plex:g20-young"), "the row survives");
  const upd = activeUpdatesFor("plex:g20-young");
  assert.equal(upd.length, 1);
  assert.ok(
    !("progressUpdatedAt" in upd[0].data),
    "guardrail 20: an unmoved playhead with no state transition must NOT refresh the anchor — else a genuine ghost never ages to 60s",
  );
});

test("GUARDRAIL 20: a resume (prior paused → now playing) with an unchanged offset skips the stall even with a stale anchor", async () => {
  const past = PLEX_STALL_THRESHOLD_MS + 10_000;
  // Paused for >60s, playhead parked; the first poll after resume sees playing
  // with the SAME viewOffset. The stall check must be suppressed (existing.state
  // was not "playing") and the anchor refreshed off the resume.
  seed(makeRow("g20-resume", {
    state: "paused", progressMs: 250_000n, progressUpdatedAt: agoReal(past), lastSeenAt: agoReal(past),
  }));
  plexSnapshot = [plexSnap("g20-resume", { state: "playing", viewOffset: 250_000 })];

  await POST(phReq({ headers: AS_CRON }));
  await settle();

  assert.equal(historyRows().length, 0, "guardrail 20: a resume after a long pause is not a stall — the pause parked the playhead legitimately");
  assert.equal(isPlexSessionRecentlyFinalized("plex:g20-resume"), false);
  const upd = activeUpdatesFor("plex:g20-resume");
  assert.equal(upd.length, 1);
  assert.equal(upd[0].data.state, "playing");
  assert.ok(
    upd[0].data.progressUpdatedAt instanceof Date,
    "guardrail 20: transitionedToPlaying refreshes the anchor so the next poll measures from the resume, not the pre-pause freeze",
  );
});

// ═══ SESSION_ABSENCE_GRACE_MS — the absence finalize sweep ══════════════════

test("SESSION_ABSENCE_GRACE_MS: a plex row absent past the 60s grace is finalized; one absent within grace is spared", async () => {
  assert.equal(SESSION_ABSENCE_GRACE_MS, 60_000);
  const stale = seed(makeRow("abs-stale", { lastSeenAt: agoReal(SESSION_ABSENCE_GRACE_MS + 5_000) }));
  seed(makeRow("abs-fresh", { lastSeenAt: agoReal(20_000) }));
  plexSnapshot = []; // BOTH absent from the snapshot

  const res = await POST(phReq({ headers: AS_CRON }));
  assert.deepEqual((await bodyOf(res)).plex, { started: 0, updated: 0, ended: 1 });
  await settle();

  const rows = historyRows();
  assert.equal(rows.length, 1, "only the row absent past the grace finalizes");
  assert.equal(
    rows[0].sourceSessionId,
    `abs-stale:${stale.startedAt.toISOString()}`,
    "guardrail 19: the absence finalize keys the PlayHistory row on sessionKey:startedAt",
  );
  assert.equal(isPlexSessionRecentlyFinalized("plex:abs-stale"), true, "the finalized absent row is ledgered");
  assert.equal(activeStore.has("plex:abs-stale"), false, "the finalized row is CAS-deleted");
  assert.equal(isPlexSessionRecentlyFinalized("plex:abs-fresh"), false, "a <60s-absent row must NOT be finalized (one dropped poll is survivable)");
  assert.ok(activeStore.has("plex:abs-fresh"), "the within-grace row is left in place for the next poll");
});

test("absence finalize credits NO phantom tail: playDuration stays at the accumulated playtime and stoppedAt is lastSeenAt, not now", async () => {
  const lastSeen = agoReal(SESSION_ABSENCE_GRACE_MS + 5_000);
  seed(makeRow("abs-tail", {
    state: "playing", lastSeenAt: lastSeen, progressMs: 10_000n, playtimeMs: 300_000n,
  }));
  plexSnapshot = []; // gone from /status/sessions

  await POST(phReq({ headers: AS_CRON }));
  await settle();

  const rows = historyRows();
  assert.equal(rows.length, 1);
  // Old behavior: applyFinalTick(session, now) added the ~65s since lastSeenAt as playtime.
  assert.equal(rows[0].playDuration, 300, "the interval the session was absent is not watch time");
  assert.equal((rows[0].stoppedAt as Date).getTime(), lastSeen.getTime(), "stoppedAt is the last observation");
});

// ═══ Guardrail 27 — ledger mark AFTER the DB write, never before ═════════════

test("GUARDRAIL 27: a failed finalize write leaves the session UN-ledgered (no phantom lock) so a later poll can retry", async () => {
  const past = PLEX_STALL_THRESHOLD_MS + 2_000;
  seed(makeRow("gr27", {
    state: "playing", progressMs: 700_000n, progressUpdatedAt: agoReal(past), lastSeenAt: agoReal(past),
  }));
  plexSnapshot = [plexSnap("gr27", { viewOffset: 700_000 })]; // frozen → would stall-finalize
  playHistoryCreateError = new Error("db down"); // …but the PlayHistory write throws

  const res = await POST(phReq({ headers: AS_CRON }));
  assert.equal(res.status, 200, "a finalize failure must not fail the 5s poll (it warns and moves on)");
  await settle();

  assert.equal(historyRows().length, 0, "no PlayHistory row landed");
  assert.equal(
    isPlexSessionRecentlyFinalized("plex:gr27"),
    false,
    "guardrail 27: the recentlyFinalized mark goes AFTER the recordCompletedSession write — a failed write must not ledger-lock the sessionKey for an hour with no history row",
  );
  assert.ok(activeStore.has("plex:gr27"), "the ActiveSession row survives a failed finalize so the next poll retries");
  assert.ok(
    warns.some((w) => w.includes("[play-history] stall-finalize failed for plex:gr27")),
    "the finalize failure warns with the [play-history] scope",
  );
});

// ═══ New + continuing session wiring ════════════════════════════════════════

test("a brand-new session (no existing row, non-DLNA) is created via createMany({skipDuplicates}) with the mapped fields", async () => {
  plexSnapshot = [plexSnap("new-1", { viewOffset: 42_000, duration: 1_800_000, ratingKey: "rk-new-1" })];
  // activeStore is empty → the create branch.

  const res = await POST(phReq({ headers: AS_CRON }));
  assert.deepEqual((await bodyOf(res)).plex, { started: 1, updated: 0, ended: 0 });
  await settle();

  const created = activeCreatesFor("plex:new-1");
  assert.equal(created.length, 1, "the new session is inserted exactly once");
  const row = created[0];
  assert.equal(row.source, "plex");
  assert.equal(row.sessionKey, "new-1");
  assert.equal(row.state, "playing");
  assert.equal(row.tmdbId, 550, "the tmdb Guid resolves the movie id");
  assert.equal(row.mediaType, "MOVIE");
  assert.equal(row.progressMs, 42_000n, "the create stamps the snapshot viewOffset as progressMs");
  assert.equal(row.durationMs, 1_800_000n);
  assert.equal(row.sourceItemId, "rk-new-1");
  // skipDuplicates on the single-row createMany → INSERT ... ON CONFLICT DO NOTHING.
  const createCall = dbCalls.find(
    (c) => c.model === "activeSession" && c.op === "createMany" && (c.args as CreateManyArgs).data[0].id === "plex:new-1",
  );
  assert.equal((createCall!.args as CreateManyArgs).skipDuplicates, true, "overlapping poll ticks must not reject each other on a duplicate insert");
  assert.equal(historyRows().length, 0, "a fresh session writes no PlayHistory row");
});

// The prefetch tests below poll several times each; their own client IP keeps
// them out of the shared 30/min poller bucket the rest of the file spends.
const AS_CRON_PREFETCH = { ...AS_CRON, "x-forwarded-for": "10.77.0.9" };

test("a movie with no tmdb Guid resolves through the library prefetch by ANY of its ratingKeys (guardrail 37c) — the 4K copy's key included", async () => {
  // The title sits in "Movies" (rk-hd, the stored plexRatingKey) and "4K
  // Movies" (rk-4k, only in plexRatingKeys). A play of the 4K copy used to
  // record tmdbId null forever.
  plexSnapshot = [plexSnap("lib-4k", { viewOffset: 42_000, ratingKey: "rk-4k", guids: [] })];
  plexLibRows = [{ plexRatingKey: "rk-hd", plexRatingKeys: ["rk-hd", "rk-4k"], tmdbId: 603, mediaType: "MOVIE" }];
  await POST(phReq({ headers: AS_CRON_PREFETCH }));
  await settle();
  const row = activeCreatesFor("plex:lib-4k")[0];
  assert.equal(row.tmdbId, 603, "the 4K copy's key must find the row through plexRatingKeys");
  const lookup = dbCalls.find((c) => c.model === "plexLibraryItem" && c.op === "findMany");
  assert.deepEqual(
    (lookup!.args as { where: unknown }).where,
    { serverInstance: "", OR: [{ plexRatingKey: { in: ["rk-4k"] } }, { plexRatingKeys: { hasSome: ["rk-4k"] } }] },
    "both ratingKey columns, instance-scoped (guardrail 35)",
  );
});

test("the prefetch resolves a key held by two rows to its CANONICAL holder, whichever row findMany returns first", async () => {
  // rk-4k rides 603's array (a duplicate copy key) AND is 604's canonical key:
  // 604 owns it. An arrival-order map would follow Postgres row order.
  for (const rows of [
    [{ plexRatingKey: "rk-hd", plexRatingKeys: ["rk-hd", "rk-4k"], tmdbId: 603, mediaType: "MOVIE" },
     { plexRatingKey: "rk-4k", plexRatingKeys: ["rk-4k"], tmdbId: 604, mediaType: "MOVIE" }],
    [{ plexRatingKey: "rk-4k", plexRatingKeys: ["rk-4k"], tmdbId: 604, mediaType: "MOVIE" },
     { plexRatingKey: "rk-hd", plexRatingKeys: ["rk-hd", "rk-4k"], tmdbId: 603, mediaType: "MOVIE" }],
  ]) {
    activeStore.clear();
    dbCalls.length = 0;
    plexSnapshot = [plexSnap("lib-own", { viewOffset: 42_000, ratingKey: "rk-4k", guids: [] })];
    plexLibRows = rows;
    await POST(phReq({ headers: AS_CRON_PREFETCH }));
    await settle();
    assert.equal(activeCreatesFor("plex:lib-own")[0].tmdbId, 604, "the canonical holder owns the key");
  }
  // Array-only holders: the lowest tmdbId, in either order.
  for (const rows of [
    [{ plexRatingKey: "rk-a", plexRatingKeys: ["rk-a", "rk-x"], tmdbId: 900, mediaType: "MOVIE" },
     { plexRatingKey: "rk-b", plexRatingKeys: ["rk-b", "rk-x"], tmdbId: 700, mediaType: "MOVIE" }],
    [{ plexRatingKey: "rk-b", plexRatingKeys: ["rk-b", "rk-x"], tmdbId: 700, mediaType: "MOVIE" },
     { plexRatingKey: "rk-a", plexRatingKeys: ["rk-a", "rk-x"], tmdbId: 900, mediaType: "MOVIE" }],
  ]) {
    activeStore.clear();
    dbCalls.length = 0;
    plexSnapshot = [plexSnap("lib-arr", { viewOffset: 42_000, ratingKey: "rk-x", guids: [] })];
    plexLibRows = rows;
    await POST(phReq({ headers: AS_CRON_PREFETCH }));
    await settle();
    assert.equal(activeCreatesFor("plex:lib-arr")[0].tmdbId, 700);
  }
});

test("a movie WITH a tmdb Guid never reads the library prefetch", async () => {
  plexSnapshot = [plexSnap("lib-guid", { viewOffset: 42_000 })];
  plexLibRows = [{ plexRatingKey: "rk-lib-guid", plexRatingKeys: ["rk-lib-guid"], tmdbId: 9999, mediaType: "MOVIE" }];
  await POST(phReq({ headers: AS_CRON_PREFETCH }));
  await settle();
  assert.equal(activeCreatesFor("plex:lib-guid")[0].tmdbId, 550, "the payload's own tmdb guid wins");
  assert.equal(dbCalls.filter((c) => c.model === "plexLibraryItem").length, 0, "no fallback read when the guid answers");
});

test("the server OWNER's local account id \"1\" is rewritten to the plex.tv admin id and flagged isServerAdmin", async () => {
  // PMS reports owner sessions with the LOCAL id "1" while User.plexUserId and
  // every MediaServerUser row carry plex.tv GLOBAL ids — unrewritten, the
  // owner's history never auto-attributes and no Plex row earns isServerAdmin
  // (Tautulli special-cases id "1" for the same reason). The plex.tv stub
  // above answers /api/v2/user with id 9.
  const snap = plexSnap("own-1", { viewOffset: 60_000 });
  (snap.User as { id: string }).id = "1";
  plexSnapshot = [snap];

  const res = await POST(phReq({ headers: AS_CRON }));
  assert.deepEqual((await bodyOf(res)).plex, { started: 1, updated: 0, ended: 0 });
  await settle();

  const created = activeCreatesFor("plex:own-1");
  assert.equal(created.length, 1);
  assert.equal(
    created[0].mediaServerUserId,
    "msu:plex:9",
    'the "1" session must resolve under the plex.tv admin id, not the unmatchable local id',
  );
  const upsert = dbCalls.find(
    (c) => c.model === "mediaServerUser" && c.op === "upsert" &&
      (c.args as { create: { sourceUserId: string } }).create.sourceUserId === "9",
  );
  assert.ok(upsert, "the resolve upsert must carry the rewritten global id");
  assert.equal(
    (upsert!.args as { create: { isServerAdmin?: boolean } }).create.isServerAdmin,
    true,
    "an owner session must mark the row isServerAdmin",
  );
});

test("a continuing playing session accrues a playtimeMs increment and takes the CAS updateMany on (id, lastSeenAt)", async () => {
  // Playing for the last ~40s (lastSeenAt 40s ago) → computePlaytimeIncrement
  // credits ~40s of wall clock; the write is a CAS on the prefetched lastSeenAt.
  const existing = seed(makeRow("cont-1", {
    state: "playing", progressMs: 300_000n, progressUpdatedAt: agoReal(40_000), lastSeenAt: agoReal(40_000),
  }));
  plexSnapshot = [plexSnap("cont-1", { viewOffset: 340_000 })]; // moved → update, not stall

  const res = await POST(phReq({ headers: AS_CRON }));
  assert.deepEqual((await bodyOf(res)).plex, { started: 0, updated: 1, ended: 0 });
  await settle();

  const upd = activeUpdatesFor("plex:cont-1");
  assert.equal(upd.length, 1);
  assert.equal(upd[0].where?.lastSeenAt, existing.lastSeenAt, "the update is a CAS against the lastSeenAt the prefetch read — a racing writer makes it a no-op, not a P2025");
  const inc = (upd[0].data.playtimeMs as { increment?: bigint } | undefined)?.increment;
  assert.ok(typeof inc === "bigint" && inc > 0n, "a playing interval accrues a positive playtimeMs increment");
  assert.ok(inc! >= 39_000n && inc! <= 41_000n, `~40s of playing wall-clock should be credited, got ${inc}`);
  assert.equal(historyRows().length, 0);
});

// ═══ Jellyfin source coverage (the poller drives both) ══════════════════════

test("an absent session too short to record is removed and ledgered but NOT counted as ended, and fires no history refresh", async () => {
  const { sseEmitter } = await import("../src/lib/sse-emitter.ts");
  const events: string[] = [];
  const onEvent = (e: { type: string }) => { events.push(e.type); };
  sseEmitter.on("event", onEvent);
  try {
    const short = { playtimeMs: 1_000n, progressMs: 2_000n, lastSeenAt: agoReal(SESSION_ABSENCE_GRACE_MS + 5_000) };
    seed(makeRow("abs-short", short));
    seed(makeRow("jf-abs-short", { ...short, id: "jellyfin:jf-abs-short", source: "jellyfin", sessionKey: "jf-abs-short" }));
    plexSnapshot = [];
    jfSnapshot = [];

    const body = await bodyOf(await POST(phReq({ headers: { ...AS_CRON, "x-forwarded-for": "10.77.0.32" } })));
    await settle();
    assert.equal(historyRows().length, 0, "nothing long enough to record");
    assert.deepEqual(body.plex, { started: 0, updated: 0, ended: 0 });
    assert.deepEqual(body.jellyfin, { started: 0, updated: 0, ended: 0 });
    assert.equal(activeStore.has("plex:abs-short"), false, "the short row is still removed");
    assert.equal(activeStore.has("jellyfin:jf-abs-short"), false);
    assert.equal(isPlexSessionRecentlyFinalized("plex:abs-short"), true, "and still ledgered against re-create");
    assert.ok(!events.includes("activity:history-updated"), `no refresh for a history row that doesn't exist: ${JSON.stringify(events)}`);
  } finally {
    sseEmitter.off("event", onEvent);
  }
});

test("the jellyfin path also finalizes a session absent past the grace, keyed on its own source", async () => {
  const jfLastSeen = agoReal(SESSION_ABSENCE_GRACE_MS + 8_000);
  const stale = seed(makeRow("jf-abs", {
    id: "jellyfin:jf-abs", source: "jellyfin", sessionKey: "jf-abs",
    lastSeenAt: jfLastSeen, state: "playing", progressMs: 10_000n, playtimeMs: 300_000n,
  }));
  // Also seed a plex row present in the plex snapshot so the two source passes
  // don't interfere: the plex row is "seen" and untouched.
  seed(makeRow("jf-guard-plex", { progressMs: 111_000n, progressUpdatedAt: agoReal(10_000), lastSeenAt: agoReal(10_000) }));
  plexSnapshot = [plexSnap("jf-guard-plex", { viewOffset: 120_000 })];
  jfSnapshot = []; // the jellyfin session is absent

  const res = await POST(phReq({ headers: AS_CRON }));
  const body = await bodyOf(res);
  assert.deepEqual(body.jellyfin, { started: 0, updated: 0, ended: 1 }, "the absent jellyfin session finalizes");
  assert.deepEqual(body.plex, { started: 0, updated: 1, ended: 0 }, "the seen plex session just updates");
  await settle();

  assert.ok(
    historyRows().some((r) => r.source === "jellyfin" && r.sourceSessionId === `jf-abs:${stale.startedAt.toISOString()}`),
    "guardrail 19: the jellyfin finalize keys on its own sessionKey:startedAt",
  );
  assert.equal(activeStore.has("jellyfin:jf-abs"), false, "the finalized jellyfin row is deleted");
  const jfRow = historyRows().find((r) => r.source === "jellyfin" && r.sourceSessionId === `jf-abs:${stale.startedAt.toISOString()}`)!;
  assert.equal(jfRow.playDuration, 300, "no phantom tail: the interval the session was absent is not watch time");
  assert.equal((jfRow.stoppedAt as Date).getTime(), jfLastSeen.getTime(), "stoppedAt is the last observation, not now");
});

test("a brand-new jellyfin session is created from the /Sessions snapshot", async () => {
  jfSnapshot = [jfSnap("jf-new", { positionTicks: 300_000_000, durationTicks: 72_000_000_000 })]; // 30s of 7200s
  const res = await POST(phReq({ headers: AS_CRON }));
  assert.deepEqual((await bodyOf(res)).jellyfin, { started: 1, updated: 0, ended: 0 });
  await settle();
  const created = activeCreatesFor("jellyfin:jf-new");
  assert.equal(created.length, 1);
  assert.equal(created[0].source, "jellyfin");
  assert.equal(created[0].sessionKey, "jf-new");
  assert.equal(created[0].tmdbId, 551, "the ProviderIds.Tmdb resolves the movie id");
  assert.equal(created[0].progressMs, 30_000n, "positionTicks (100ns) convert to ms");
});

// guardrail 37. A title in two Jellyfin libraries (Anime vs TV, HD vs 4K, a
// double-import) has one item id per copy, but JellyfinLibraryItem allows one
// row — so only one id could be stored and a watch of the OTHER copy resolved to
// no tmdbId at all. The watch then landed unattributed: no poster, no title
// link, and nothing tying it to the requested media. jellyfinItemIds closes it.
test("a jellyfin watch of a duplicated title's OTHER copy still resolves its tmdbId", async () => {
  jfLibRows = [{
    // The stored id is copy A; the session below is playing copy B.
    jellyfinItemId: "jf-copy-a",
    jellyfinItemIds: ["jf-copy-a", "jf-copy-b"],
    tmdbId: 603,
    mediaType: "MOVIE",
  }];
  jfSnapshot = [{
    Id: "jf-dup", PlaySessionId: "jf-dup",
    UserId: "jf-acct-dup", UserName: "bob", Client: "Jellyfin Web", DeviceName: "Firefox",
    PlayState: { IsPaused: false, PositionTicks: 300_000_000, PlayMethod: "DirectPlay" },
    NowPlayingItem: {
      Id: "jf-copy-b", // the copy that did NOT win the row
      Name: "JF Movie", Type: "Movie", ProductionYear: 2021, RunTimeTicks: 72_000_000_000,
      // No ProviderIds at all, so the tmdbId can only come from the library lookup.
    },
  }];

  const res = await POST(phReq({ headers: AS_CRON }));
  assert.deepEqual((await bodyOf(res)).jellyfin, { started: 1, updated: 0, ended: 0 });
  await settle();

  const created = activeCreatesFor("jellyfin:jf-dup");
  assert.equal(created.length, 1);
  assert.equal(
    created[0].tmdbId,
    603,
    "the losing copy's item id must still resolve — keying the lookup map on jellyfinItemId alone drops this watch to tmdbId null",
  );

  const lookup = dbCalls
    .filter((c) => c.model === "jellyfinLibraryItem" && c.op === "findMany")
    .at(-1)?.args as { where?: { OR?: unknown[] }; select?: Record<string, boolean> } | undefined;
  assert.ok(
    lookup?.where?.OR?.length === 2,
    "the prefetch ORs jellyfinItemId against jellyfinItemIds — rows predating the column carry [] and would otherwise stop matching",
  );
  assert.equal(lookup?.select?.jellyfinItemIds, true, "the array has to be selected or the map can't be keyed by it");
});

test("multi-server: two Jellyfin instances reporting the SAME raw playSessionId in one tick create TWO distinct ActiveSession rows, not a collision", async () => {
  // Register a second, independently-configured Jellyfin server (media-
  // instance-registry.ts's JSON registry + its own connection Settings —
  // jellyfinRemoteUrl/jellyfinRemoteApiKey, see media-instances.ts). getSyncableMediaInstances
  // then resolves BOTH the default and "remote" as syncable.
  settings.set("jellyfinInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  syncSettings.set("jellyfinRemoteUrl", JF_REMOTE_URL);
  syncSettings.set("jellyfinRemoteApiKey", "jf-api-key-remote");
  try {
    // Two unrelated, independently-administered Jellyfin servers can each
    // mint the same low-cardinality PlaySessionId — there's nothing coordinating
    // them. Before activeSessionId's instance-qualified id format (guardrail
    // 35: two servers reusing the same small sessionKey would collide on both
    // the primary key and the unique index), the second instance's
    // createMany({skipDuplicates}) would silently no-op onto the first
    // instance's already-created row and that session would never get its own
    // ActiveSession at all.
    jfSnapshot = [jfSnap("collide-123", { positionTicks: 100_000_000, durationTicks: 72_000_000_000 })];
    jfRemoteSnapshot = [jfSnap("collide-123", { positionTicks: 200_000_000, durationTicks: 72_000_000_000 })];

    const res = await POST(phReq({ headers: AS_CRON }));
    const body = await bodyOf(res);
    assert.deepEqual(body.jellyfin, { started: 1, updated: 0, ended: 0 }, "the default instance's session was created");
    assert.deepEqual(body["jellyfin:remote"], { started: 1, updated: 0, ended: 0 }, "the named instance's session was ALSO created, independently");
    await settle();

    assert.equal(activeStore.has("jellyfin:collide-123"), true, "default-instance session keeps the legacy 2-segment id");
    assert.equal(activeStore.has("jellyfin:remote:collide-123"), true, "named-instance session gets its own 3-segment id — no collision");
    assert.equal(activeStore.size, 2, "both rows coexist; neither create silently no-op'd onto the other via skipDuplicates");

    const defaultRow = activeStore.get("jellyfin:collide-123")!;
    const remoteRow = activeStore.get("jellyfin:remote:collide-123")!;
    assert.equal(defaultRow.sessionKey, "collide-123");
    assert.equal(remoteRow.sessionKey, "collide-123", "the raw sessionKey column is identical on both rows — only the composite id disambiguates them");
    assert.equal(defaultRow.progressMs, 10_000n);
    assert.equal(remoteRow.progressMs, 20_000n, "the two servers' independent playheads were not merged into one row");
  } finally {
    // Restore single-instance-only state for every later test in this file.
    settings.delete("jellyfinInstances");
    syncSettings.delete("jellyfinRemoteUrl");
    syncSettings.delete("jellyfinRemoteApiKey");
    jfRemoteSnapshot = [];
  }
});

// ═══ Multi-server Plex (Phase 2 activation) ═════════════════════════════════
// Same fixture discipline as the Jellyfin multi-instance test above: register
// the second server inside the test, restore single-instance state in finally.

// Register/unregister the second Plex server. The registry Setting also
// reaches plex-events' map reconcile (it shares the served `plexInstances`
// findUnique), which then holds a "remote" manager too — harmless, because
// every manager's doReconcile connection findMany is starved (see the stub).
function seedRemotePlex(): void {
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  syncSettings.set("plexRemoteServerUrl", PLEX_REMOTE_URL);
  syncSettings.set("plexRemoteAdminToken", "plex-admin-token-remote");
}
function unseedRemotePlex(): void {
  settings.delete("plexInstances");
  syncSettings.delete("plexRemoteServerUrl");
  syncSettings.delete("plexRemoteAdminToken");
}

test("multi-server: two Plex instances reporting the SAME raw sessionKey in one tick create TWO distinct ActiveSession rows, not a collision", async () => {
  seedRemotePlex();
  try {
    // Two unrelated, independently-administered Plex servers each mint
    // sessionKeys from their own small-integer counter — identical keys are
    // routine, not exotic. Before the instance-qualified id format (and the
    // serverInstance column in the create), the second instance's
    // createMany({skipDuplicates}) would silently no-op onto the first
    // instance's row (same [source, serverInstance, sessionKey] unique key),
    // so that watch never got an ActiveSession — and with the poller among
    // the finalize writers, its history was silently wrong or lost.
    plexSnapshot = [plexSnap("collide-7", { viewOffset: 100_000 })];
    plexRemoteSnapshot = [plexSnap("collide-7", { viewOffset: 200_000 })];

    const res = await POST(phReq({ headers: AS_CRON }));
    const body = await bodyOf(res);
    // Result labels: the default instance keeps the legacy `plex` key
    // (response-shape compatibility), a named instance reports as `plex:<slug>`.
    assert.deepEqual(body.plex, { started: 1, updated: 0, ended: 0 }, "the default instance's session was created");
    assert.deepEqual(body["plex:remote"], { started: 1, updated: 0, ended: 0 }, "the named instance's session was ALSO created, independently, under its own result label");
    await settle();

    assert.equal(activeStore.has("plex:collide-7"), true, "default-instance session keeps the legacy 2-segment id");
    assert.equal(activeStore.has("plex:remote:collide-7"), true, "named-instance session gets its own 3-segment id — no collision");
    assert.equal(activeStore.size, 2, "both rows coexist; neither create silently no-op'd onto the other via skipDuplicates");

    const defaultRow = activeStore.get("plex:collide-7")!;
    const remoteRow = activeStore.get("plex:remote:collide-7")!;
    assert.equal(defaultRow.serverInstance, "", "the create stamps the default instance's serverInstance");
    assert.equal(remoteRow.serverInstance, "remote", "the create stamps the named instance's serverInstance — the unique-key collision fix");
    assert.equal(defaultRow.sessionKey, "collide-7");
    assert.equal(remoteRow.sessionKey, "collide-7", "the raw sessionKey column is identical on both rows — only id + serverInstance disambiguate them");
    assert.equal(defaultRow.progressMs, 100_000n);
    assert.equal(remoteRow.progressMs, 200_000n, "the two servers' independent playheads were not merged into one row");
  } finally {
    unseedRemotePlex();
    plexRemoteSnapshot = [];
  }
});

test("multi-server: the default instance's absence sweep must NOT finalize a live named-instance row", async () => {
  seedRemotePlex();
  try {
    // Same raw sessionKey on both instances, both rows past the 60s grace by
    // lastSeenAt. The default server's snapshot is EMPTY (its session really
    // ended); the remote server still reports its session. An UNSCOPED
    // source:"plex" sweep in the default pass would read the remote row too,
    // see its key absent from the DEFAULT snapshot, and finalize + ledger-lock
    // a stream that is live and healthy on the other server.
    const gone = seed(makeRow("iso-1", { lastSeenAt: agoReal(SESSION_ABSENCE_GRACE_MS + 10_000) }));
    seed(makeRow("iso-1", {
      id: "plex:remote:iso-1",
      serverInstance: "remote",
      progressMs: 400_000n,
      lastSeenAt: agoReal(SESSION_ABSENCE_GRACE_MS + 10_000),
      progressUpdatedAt: agoReal(SESSION_ABSENCE_GRACE_MS + 10_000),
    }));
    plexSnapshot = [];
    plexRemoteSnapshot = [plexSnap("iso-1", { viewOffset: 460_000 })]; // moved → plain update on remote

    const res = await POST(phReq({ headers: AS_CRON }));
    const body = await bodyOf(res);
    assert.deepEqual(body.plex, { started: 0, updated: 0, ended: 1 }, "the default instance finalizes ITS OWN absent session");
    assert.deepEqual(body["plex:remote"], { started: 0, updated: 1, ended: 0 }, "the named instance just updates its live session");
    await settle();

    const rows = historyRows();
    assert.equal(rows.length, 1, "exactly ONE finalize — the default instance's own row, never the other server's");
    assert.equal(rows[0].sourceSessionId, `iso-1:${gone.startedAt.toISOString()}`);
    assert.equal(rows[0].serverInstance, "", "the history row is stamped with the instance the watch happened on");
    assert.equal(isPlexSessionRecentlyFinalized("plex:iso-1"), true, "the finalized default row is ledgered");
    assert.equal(activeStore.has("plex:iso-1"), false);

    assert.equal(isPlexSessionRecentlyFinalized("plex:remote:iso-1"), false, "the live named-instance row must NOT be ledger-locked by the default pass");
    assert.ok(activeStore.has("plex:remote:iso-1"), "the live named-instance row survives the poll");
    assert.equal(activeUpdatesFor("plex:remote:iso-1").length, 1, "the named instance's pass took the update path for it");
  } finally {
    unseedRemotePlex();
    plexRemoteSnapshot = [];
  }
});

// ORDER-SENSITIVE: this test must run AFTER a successful default-instance poll
// (the first full run persisted plexServerReachable=true, so the manager's
// dedup state going in is `true`) and BEFORE the Plex-outage degraded test
// below (which flips it to false). With lastReachable=true, a regression that
// calls setPlexReachable from a named instance's failing pass MUST surface as
// a `"reachable":false` write here — it can't hide behind the dedup.
test("multi-server: a NAMED-instance outage never flips the default server's reachability, and degrades only its own result label", async () => {
  seedRemotePlex();
  try {
    plexSnapshot = []; // default healthy but idle
    plexRemoteSessionsStatus = 500; // remote's getPlexSessions throws

    const res = await POST(phReq({ headers: AS_CRON }));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("X-Cron-Degraded"), "plex:remote", "only the failing instance's label is flagged");
    const body = await bodyOf(res);
    assert.deepEqual(body.plex, { started: 0, updated: 0, ended: 0 }, "the default instance stays healthy");
    assert.ok((body["plex:remote"] as { error?: string }).error, "the failing instance records its error under its own label");
    await settle();

    // Reachability is now reported PER INSTANCE — each manager writes its own
    // plexSettingKey(instance, "ServerReachable"). This assertion is unchanged
    // in intent: whatever the named instance does, it must never write through
    // the DEFAULT server's key. The default's own healthy probe re-reports
    // true, which dedups to no write.
    const reachabilityWrites = settingUpserts.filter((u) => u.key === "plexServerReachable");
    assert.ok(
      !reachabilityWrites.some((u) => u.value.includes('"reachable":false')),
      "a named-instance outage must never mark the DEFAULT Plex server unreachable",
    );
    assert.ok(
      warns.some((w) => w.includes('[play-history] Plex session sync failed for instance "remote":')),
      "the per-instance failure warns with the [play-history] scope and names the instance",
    );
  } finally {
    unseedRemotePlex();
  }
});

// ═══ Degraded run — a single-source outage stays 200 but flags the ledger ═══

test("a Plex outage sets results.plex.error, stamps X-Cron-Degraded, and stays 200 (the 5s poller must not spam non-2xx)", async () => {
  plexSessionsStatus = 500; // getPlexSessions throws on the non-2xx
  jfSnapshot = []; // jellyfin healthy but idle

  const res = await POST(phReq({ headers: AS_CRON }));
  assert.equal(res.status, 200, "a media-server outage keeps the poll 200 so the entrypoint doesn't reschedule at the 300s retry cadence");
  assert.equal(res.headers.get("X-Cron-Degraded"), "plex", "the degraded source is surfaced to withCronRunRecording (ledger ok:false)");
  const body = await bodyOf(res);
  assert.ok((body.plex as { error?: string }).error, "the failed source records its error");
  assert.ok(body.jellyfin, "the healthy source still reports its counts");
  await settle();
  assert.ok(
    warns.some((w) => w.includes('[play-history] Plex session sync failed for instance "":')),
    "the source failure warns with the [play-history] scope (the default instance's slug is the empty string)",
  );
  // setPlexReachable(false) persists the reachability flip.
  assert.ok(settingUpserts.some((u) => u.key === "plexServerReachable"), "a failed getPlexSessions marks the server unreachable");
});

test("the poller threads the probed INSTANCE into both reachability reports", () => {
  // Source-pinned rather than behavioural, and deliberately so. The runtime
  // effect of setPlexReachable is invisible here: it addresses that instance's
  // manager, and this harness starves plex-events' reconcile (guardrail 35) so
  // a named instance has no manager to receive it — the call is a silent no-op.
  // The test above covers the named-instance FAILURE path; a mutation that
  // dropped the argument from the SUCCESS call survived the entire suite,
  // because no test exercises a named instance polling successfully. That
  // regression would silently report every server's health onto the DEFAULT
  // server's badge — the exact clobbering the per-instance keys exist to stop.
  // The Plex pass lives in session-poll-plex.ts (the route only orchestrates).
  const source = readFileSync(new URL("../src/lib/session-poll-plex.ts", import.meta.url), "utf8");
  const calls = source.match(/setPlexReachable\([^)]*\)/g) ?? [];
  assert.equal(calls.length, 2, "expected exactly the success and failure reports");
  for (const call of calls) {
    assert.match(call, /,\s*instance\)/, `${call} must report against the instance it probed, not the default`);
  }
});

// ═══ guardrail-7 silence ════════════════════════════════════════════════════
// `errors` is never reset in beforeEach: every path above must have completed
// without a single console.error (the route only console.errors from the 500
// catch, which no test triggers; warns are the sanctioned diagnostics).

// ═══ Identity re-bind, Jellyfin bitrate refresh, absence-sweep warn ══════════

test("GUARDRAIL 34: a continuing session whose owner RE-RESOLVED to a different MediaServerUser is re-bound in the CAS update", async () => {
  // A server-owner session that STARTS while plex.tv is unreachable is created
  // on a phantom sourceUserId="1" row (plexAdminId null → no rewrite). Every
  // later tick resolves the owner to the global-id row (plex.tv stub: id 9), so
  // the update must carry the re-resolved id or finalize copies the phantom into
  // PlayHistory, where the subject resolver can never link it to the owner.
  seed(makeRow("own-upd", {
    mediaServerUserId: "msu:plex:1", // the phantom local-id row
    state: "playing", progressMs: 60_000n, progressUpdatedAt: agoReal(10_000), lastSeenAt: agoReal(10_000),
  }));
  const snap = plexSnap("own-upd", { viewOffset: 70_000 });
  (snap.User as { id: string }).id = "1";
  plexSnapshot = [snap];

  const res = await POST(phReq({ headers: AS_CRON }));
  assert.deepEqual((await bodyOf(res)).plex, { started: 0, updated: 1, ended: 0 });
  await settle();

  const upd = activeUpdatesFor("plex:own-upd");
  assert.equal(upd.length, 1);
  assert.equal(
    upd[0].data.mediaServerUserId,
    "msu:plex:9",
    "the update must re-bind the row to the identity THIS tick resolved (the plex.tv global id), not leave the create-time phantom",
  );
});

test("GUARDRAIL 34: during a plex.tv outage (no owner id this tick) a correctly bound owner session is NOT re-bound onto the phantom \"1\" row", async () => {
  // The re-bind heals a phantom; it must never point the other way. With
  // plexAdminId null the "1" rewrite can't fire, so this tick resolves the owner
  // to the phantom (plex, "", "1") row — re-binding there would file the watch
  // under an identity guardrail 34 can never link, and drop the owner's
  // isServerAdmin exemption for the whole outage.
  // A fresh admin token has no owner id cached yet, so the lookup really runs
  // and fails and there is no last-known id to fall back on.
  syncSettings.set("plexAdminToken", "plex-admin-token-outage");
  plexTvDown = true;
  try {
    seed(makeRow("own-out", {
      mediaServerUserId: "msu:plex:9", // bound to the owner's global-id row while plex.tv was up
      state: "playing", progressMs: 60_000n, progressUpdatedAt: agoReal(10_000), lastSeenAt: agoReal(10_000),
    }));
    const snap = plexSnap("own-out", { viewOffset: 70_000 });
    (snap.User as { id: string }).id = "1";
    plexSnapshot = [snap];

    const res = await POST(phReq({ headers: AS_CRON }));
    assert.deepEqual((await bodyOf(res)).plex, { started: 0, updated: 1, ended: 0 });
    await settle();

    assert.ok(
      dbCalls.some((c) => c.model === "mediaServerUser" && c.op === "upsert" &&
        (c.args as { create: { sourceUserId: string } }).create.sourceUserId === "1"),
      "precondition: with plex.tv down this tick resolved the owner to the phantom \"1\" row",
    );
    const upd = activeUpdatesFor("plex:own-out");
    assert.equal(upd.length, 1);
    assert.equal("mediaServerUserId" in upd[0].data, false, "no re-bind while the owner id is unknown");
  } finally {
    plexTvDown = false;
    syncSettings.set("plexAdminToken", "plex-admin-token-1");
  }
});

test("a continuing session whose owner resolved to the SAME MediaServerUser does not carry mediaServerUserId in the CAS data", async () => {
  // The re-bind is written only on a mismatch, so the common case keeps the
  // update payload minimal.
  seed(makeRow("same-1", {
    mediaServerUserId: "msu:plex:acct-same-1", // == what the resolve stub returns for User.id acct-same-1
    state: "playing", progressMs: 60_000n, progressUpdatedAt: agoReal(10_000), lastSeenAt: agoReal(10_000),
  }));
  plexSnapshot = [plexSnap("same-1", { viewOffset: 70_000 })];

  const res = await POST(phReq({ headers: AS_CRON }));
  assert.deepEqual((await bodyOf(res)).plex, { started: 0, updated: 1, ended: 0 });
  await settle();

  const upd = activeUpdatesFor("plex:same-1");
  assert.equal(upd.length, 1);
  assert.equal("mediaServerUserId" in upd[0].data, false, "no identity change → no mediaServerUserId in the update");
});

test("GUARDRAIL 19a: a continuing Jellyfin session refreshes `bitrate` with `playMethod` (a mid-stream DirectPlay→Transcode switch is billed at the OUTPUT rate)", async () => {
  // DELIVERED_KBPS_SQL reads the stored bitrate for every Jellyfin row. The
  // create wrote the 40 Mbps source total; once the client falls back to a 4 Mbps
  // transcode the update must rewrite it, or finalize bills 10x the bytes sent.
  seed(makeRow("jf-upd", {
    id: "jellyfin:jf-upd", source: "jellyfin", sessionKey: "jf-upd",
    playMethod: "DirectPlay", bitrate: 40_000_000,
    state: "playing", progressMs: 30_000n, progressUpdatedAt: agoReal(10_000), lastSeenAt: agoReal(10_000),
  }));
  const snap = jfSnap("jf-upd", { positionTicks: 400_000_000 });
  snap.TranscodingInfo = { Bitrate: 4_000_000, IsVideoDirect: false, IsAudioDirect: true, VideoCodec: "h264", AudioCodec: "aac" };
  jfSnapshot = [snap];

  const res = await POST(phReq({ headers: AS_CRON }));
  assert.deepEqual((await bodyOf(res)).jellyfin, { started: 0, updated: 1, ended: 0 }, "the seeded row is found by id and UPDATED, not re-created");
  await settle();

  const upd = activeUpdatesFor("jellyfin:jf-upd");
  assert.equal(upd.length, 1);
  assert.equal(upd[0].data.playMethod, "Transcode", "TranscodingInfo is authoritative for the play method");
  assert.equal(upd[0].data.bitrate, 4_000_000, "the update must carry TranscodingInfo.Bitrate (bps) alongside the play method it belongs to");
  assert.equal(activeCreatesFor("jellyfin:jf-upd").length, 0);
});

test("a failed Plex ABSENCE-sweep finalize warns with the [play-history] scope, like the Jellyfin sweep and the stall path", async () => {
  seed(makeRow("abs-fail", { lastSeenAt: agoReal(SESSION_ABSENCE_GRACE_MS + 5_000) }));
  plexSnapshot = []; // absent past the grace → the sweep finalizes…
  playHistoryCreateError = new Error("db down"); // …and the PlayHistory write throws

  const res = await POST(phReq({ headers: AS_CRON }));
  assert.deepEqual((await bodyOf(res)).plex, { started: 0, updated: 0, ended: 0 }, "a failed finalize is not counted as ended");
  await settle();

  assert.equal(historyRows().length, 0);
  assert.equal(isPlexSessionRecentlyFinalized("plex:abs-fail"), false, "guardrail 27: no ledger mark without a row");
  assert.ok(activeStore.has("plex:abs-fail"), "the row survives for the next tick's retry");
  assert.ok(
    warns.some((w) => w.includes("[play-history] Failed to finalize plex session plex:abs-fail")),
    `a silently swallowed sweep failure leaves the operator nothing to correlate a late finalize with; warns=${JSON.stringify(warns)}`,
  );
});

// ═══ Concurrent-stream alert (guardrail 19f): the tick's start is the cut ═══
// The poller passes the time its tick began; only sessions a server reported
// THIS tick (stamped at or after it) count. An ended session lingering in its
// 60s absence grace is not re-stamped, so a fast device switch is one stream.

function streamAlerts(): Array<Record<string, unknown>> {
  return dbCalls
    .filter((c) => c.model === "notification" && c.op === "create")
    .map((c) => (c.args as { data: Record<string, unknown> }).data)
    .filter((d) => d.type === "STREAM_LIMIT");
}

test("GUARDRAIL 19f: a device switch is one stream — the old row, absent this tick and inside its grace, is not counted", async () => {
  settings.set("concurrentStreamLimit", "1");
  try {
    // Stopped on the TV 10s ago (still inside the 60s absence grace, so not
    // finalized), now playing on the phone. Same identity: the phone session
    // resolves to msu:plex:acct-phone.
    seed(makeRow("tv", { mediaServerUserId: "msu:plex:acct-phone", lastSeenAt: agoReal(10_000) }));
    plexSnapshot = [plexSnap("phone", { viewOffset: 60_000 })];

    const res = await POST(phReq({ headers: AS_CRON }));
    assert.deepEqual((await bodyOf(res)).plex, { started: 1, updated: 0, ended: 0 });
    await settle();
    assert.ok(activeStore.has("plex:tv"), "precondition: the old row is still in its grace");
    assert.equal(streamAlerts().length, 0, "no false accusation on a device switch");
  } finally {
    settings.delete("concurrentStreamLimit");
  }
});

test("GUARDRAIL 19f: two sessions of one identity both reported this tick ARE two streams — even while a slow sibling server holds the evaluation back", async () => {
  settings.set("concurrentStreamLimit", "1");
  // The Jellyfin server answers late, so the evaluation runs well after the Plex
  // rows were stamped. They were still seen THIS tick and must count.
  jfSessionsDelayMs = 60;
  try {
    // Two players started on one account: both rows are written this tick.
    const a = plexSnap("two-a", { viewOffset: 60_000 });
    const b = plexSnap("two-b", { viewOffset: 60_000 });
    (a.User as { id: string }).id = "acct-two";
    (b.User as { id: string }).id = "acct-two";
    plexSnapshot = [a, b];

    const res = await POST(phReq({ headers: AS_CRON }));
    assert.deepEqual((await bodyOf(res)).plex, { started: 2, updated: 0, ended: 0 });
    await settle();
    const alerts = streamAlerts();
    assert.equal(alerts.length, 1, "both rows were stamped during this tick, so both count");
    assert.equal(alerts[0].userId, "stream-admin");
  } finally {
    settings.delete("concurrentStreamLimit");
  }
});

// ═══ A finalized key whose playhead moves again has resumed ═════════════════
// The ledger holds back a key Plex keeps listing after a finalize (a ghost: its
// playhead is frozen). A play that resumes under the same sessionKey moves its
// playhead, and must get a new row instead of going untracked for the 1h TTL.

const AS_CRON_RESUME = { ...AS_CRON, "x-forwarded-for": "10.77.0.10" };

test("GUARDRAIL 20: after a stall finalize a frozen key stays suppressed, and a resumed play on the same key gets a new row", async () => {
  const past = PLEX_STALL_THRESHOLD_MS + 1_000;
  seed(makeRow("resume-1", {
    state: "playing", progressMs: 500_000n, progressUpdatedAt: agoReal(past), lastSeenAt: agoReal(past),
  }));
  plexSnapshot = [plexSnap("resume-1", { viewOffset: 500_000 })];
  await POST(phReq({ headers: AS_CRON_RESUME }));
  await settle();
  assert.equal(historyRows().length, 1, "precondition: the frozen playhead stall-finalized");
  assert.equal(isPlexSessionRecentlyFinalized("plex:resume-1"), true);

  // Still listed, playhead unchanged: a ghost — nothing is re-created.
  const ghost = await POST(phReq({ headers: AS_CRON_RESUME }));
  assert.deepEqual((await bodyOf(ghost)).plex, { started: 0, updated: 0, ended: 0 });
  await settle();
  assert.equal(activeCreatesFor("plex:resume-1").length, 0, "a ghost must not be re-created");
  assert.equal(isPlexSessionRecentlyFinalized("plex:resume-1"), true);

  // The playhead moved: the play resumed under the same key.
  plexSnapshot = [plexSnap("resume-1", { viewOffset: 530_000 })];
  const resumed = await POST(phReq({ headers: AS_CRON_RESUME }));
  assert.deepEqual((await bodyOf(resumed)).plex, { started: 1, updated: 0, ended: 0 });
  await settle();
  const created = activeCreatesFor("plex:resume-1");
  assert.equal(created.length, 1, "the resumed play gets a new ActiveSession row");
  assert.equal(created[0].startProgressMs, 530_000n, "the new row starts where the resumed play is");
  assert.equal(isPlexSessionRecentlyFinalized("plex:resume-1"), false, "the ledger entry is released");
});

test("a stall finalize records the frozen playhead, so a play moving again on the very next tick gets its row at once", async () => {
  const past = PLEX_STALL_THRESHOLD_MS + 1_000;
  seed(makeRow("resume-3", {
    state: "playing", progressMs: 200_000n, progressUpdatedAt: agoReal(past), lastSeenAt: agoReal(past),
  }));
  plexSnapshot = [plexSnap("resume-3", { viewOffset: 200_000 })];
  await POST(phReq({ headers: AS_CRON_RESUME }));
  await settle();
  assert.equal(isPlexSessionRecentlyFinalized("plex:resume-3"), true, "precondition: stall-finalized");

  plexSnapshot = [plexSnap("resume-3", { viewOffset: 215_000 })];
  await POST(phReq({ headers: AS_CRON_RESUME }));
  await settle();
  assert.equal(activeCreatesFor("plex:resume-3").length, 1, "the stall's own observation is the baseline — no extra tick of blindness");
});

test("a key ledgered by another writer (no poller baseline) is held on first sight, then released once its playhead moves", async () => {
  // An SSE stop's offset runs ahead of /status/sessions, so the poller's first
  // sighting only records where the ghost sits; movement is judged from there.
  markPlexSessionFinalized("plex:resume-2");
  plexSnapshot = [plexSnap("resume-2", { viewOffset: 100_000 })];
  await POST(phReq({ headers: AS_CRON_RESUME }));
  await settle();
  assert.equal(activeCreatesFor("plex:resume-2").length, 0, "the first sighting never releases");
  assert.equal(isPlexSessionRecentlyFinalized("plex:resume-2"), true);

  await POST(phReq({ headers: AS_CRON_RESUME }));
  await settle();
  assert.equal(activeCreatesFor("plex:resume-2").length, 0, "an unchanged playhead stays suppressed");

  plexSnapshot = [plexSnap("resume-2", { viewOffset: 104_000 })];
  await POST(phReq({ headers: AS_CRON_RESUME }));
  await settle();
  assert.equal(activeCreatesFor("plex:resume-2").length, 1, "a moved playhead releases the key");
  assert.equal(isPlexSessionRecentlyFinalized("plex:resume-2"), false);
});

// ═══ One failed write never takes the tick down ═════════════════════════════

const AS_CRON_WRITES = { ...AS_CRON, "x-forwarded-for": "10.77.0.11" };

test("one session's failed insert is skipped with a warn: the other sessions, the absence sweep and both sources still run", async () => {
  // A rejected write used to reject the whole instance tick: every result was
  // lost and the absence sweep after the writes never ran, so ended sessions
  // stayed "playing" for as long as the bad session kept failing.
  const gone = seed(makeRow("wf-gone", { lastSeenAt: agoReal(SESSION_ABSENCE_GRACE_MS + 5_000) }));
  seed(makeRow("wf-live", { progressMs: 100_000n, progressUpdatedAt: agoReal(10_000), lastSeenAt: agoReal(10_000) }));
  plexSnapshot = [plexSnap("wf-new", { viewOffset: 10_000 }), plexSnap("wf-live", { viewOffset: 110_000 })];
  const jfGone = seed(makeRow("wf-jf-gone", {
    id: "jellyfin:wf-jf-gone", source: "jellyfin", sessionKey: "wf-jf-gone",
    lastSeenAt: agoReal(SESSION_ABSENCE_GRACE_MS + 5_000),
  }));
  jfSnapshot = [jfSnap("wf-jf-new", { positionTicks: 100_000_000 })];
  // One failing insert per source.
  activeCreateErrorFor.add("plex:wf-new");
  activeCreateErrorFor.add("jellyfin:wf-jf-new");

  const res = await POST(phReq({ headers: AS_CRON_WRITES }));
  assert.equal(res.headers.get("X-Cron-Degraded"), null, "one bad session must not degrade its source");
  const body = await bodyOf(res);
  assert.deepEqual(body.plex, { started: 0, updated: 1, ended: 1 }, "the live session updates and the absent one is finalized");
  assert.deepEqual(body.jellyfin, { started: 0, updated: 0, ended: 1 }, "the jellyfin sweep still ran");
  await settle();
  assert.ok(
    historyRows().some((r) => r.sourceSessionId === `wf-gone:${gone.startedAt.toISOString()}`),
    "the plex absence sweep ran despite the failing write",
  );
  assert.ok(historyRows().some((r) => r.sourceSessionId === `wf-jf-gone:${jfGone.startedAt.toISOString()}`));
  for (const failing of activeCreateErrorFor) {
    assert.ok(
      warns.some((w) => w.includes(`[play-history] session write failed for ${failing}`)),
      `the failure is warned with the session id; warns=${JSON.stringify(warns)}`,
    );
  }
});

test("a failed ratingKey-change finalize is skipped, not counted as started — no insert and no marker fetch for the new item", async () => {
  seed(makeRow("rk-chg", {
    sourceItemId: "rk-old", progressMs: 100_000n, progressUpdatedAt: agoReal(10_000), lastSeenAt: agoReal(10_000),
  }));
  plexSnapshot = [plexSnap("rk-chg", { viewOffset: 5_000, ratingKey: "rk-next" })];
  playHistoryCreateError = new Error("db down"); // the old item's finalize fails

  const res = await POST(phReq({ headers: AS_CRON_WRITES }));
  assert.deepEqual((await bodyOf(res)).plex, { started: 0, updated: 0, ended: 0 });
  await settle();
  assert.equal(activeCreatesFor("plex:rk-chg").length, 0, "no insert onto the surviving old row's id");
  assert.ok(!fetchLog.some((f) => f.url.includes("/library/metadata/rk-next")), "the next item's markers must not be stamped on the old row");
  assert.ok(activeStore.has("plex:rk-chg"), "the old row survives for the next tick's retry");
  assert.ok(warns.some((w) => w.includes("[play-history] ratingKey-change finalize failed for plex:rk-chg")));
});

test("a failed jellyfin itemId-change finalize is skipped, not counted as started — no insert", async () => {
  seed(makeRow("jf-chg", {
    id: "jellyfin:jf-chg", source: "jellyfin", sessionKey: "jf-chg", sourceItemId: "jf-item-old",
    progressMs: 100_000n, progressUpdatedAt: agoReal(10_000), lastSeenAt: agoReal(10_000),
  }));
  jfSnapshot = [jfSnap("jf-chg", { itemId: "jf-item-next", positionTicks: 50_000_000 })];
  playHistoryCreateError = new Error("db down");

  const res = await POST(phReq({ headers: AS_CRON_WRITES }));
  assert.deepEqual((await bodyOf(res)).jellyfin, { started: 0, updated: 0, ended: 0 });
  await settle();
  assert.equal(activeCreatesFor("jellyfin:jf-chg").length, 0);
  assert.ok(activeStore.has("jellyfin:jf-chg"), "the old row survives for the next tick's retry");
  assert.ok(warns.some((w) => w.includes("[play-history] itemId-change finalize failed for jellyfin:jf-chg")));
});

test("an item change under one key counts the previous item as ENDED (and the new one started), so history-updated fires", async () => {
  const { sseEmitter } = await import("../src/lib/sse-emitter.ts");
  const events: string[] = [];
  const onEvent = (e: { type: string }) => { events.push(e.type); };
  sseEmitter.on("event", onEvent);
  try {
    seed(makeRow("rk-next-ok", {
      sourceItemId: "rk-prev", progressMs: 100_000n, progressUpdatedAt: agoReal(10_000), lastSeenAt: agoReal(10_000),
    }));
    seed(makeRow("jf-next-ok", {
      id: "jellyfin:jf-next-ok", source: "jellyfin", sessionKey: "jf-next-ok", sourceItemId: "jf-item-prev",
      progressMs: 100_000n, progressUpdatedAt: agoReal(10_000), lastSeenAt: agoReal(10_000),
    }));
    plexSnapshot = [plexSnap("rk-next-ok", { viewOffset: 5_000, ratingKey: "rk-following" })];
    jfSnapshot = [jfSnap("jf-next-ok", { itemId: "jf-item-following", positionTicks: 50_000_000 })];

    const res = await POST(phReq({ headers: AS_CRON_WRITES }));
    const body = await bodyOf(res);
    await settle();
    assert.deepEqual(body.plex, { started: 1, updated: 0, ended: 1 });
    assert.deepEqual(body.jellyfin, { started: 1, updated: 0, ended: 1 });
    assert.equal(historyRows().length, 2, "both previous items were recorded");
    assert.ok(events.includes("activity:history-updated"), `the history table is told to refresh: ${JSON.stringify(events)}`);
  } finally {
    sseEmitter.off("event", onEvent);
  }
});

test("a previous item too short to record is NOT an end: an item change or a stall of it counts nothing ended and fires no history-updated", async () => {
  const { sseEmitter } = await import("../src/lib/sse-emitter.ts");
  const events: string[] = [];
  const onEvent = (e: { type: string }) => { events.push(e.type); };
  sseEmitter.on("event", onEvent);
  try {
    // A few seconds of play: recordCompletedSession drops it below MIN_PLAY_DURATION_S.
    const short = { playtimeMs: 1_000n, progressMs: 5_000n };
    seed(makeRow("rk-short", {
      ...short, sourceItemId: "rk-short-prev", progressUpdatedAt: agoReal(10_000), lastSeenAt: agoReal(10_000),
    }));
    seed(makeRow("jf-short", {
      ...short, id: "jellyfin:jf-short", source: "jellyfin", sessionKey: "jf-short", sourceItemId: "jf-short-prev",
      progressUpdatedAt: agoReal(10_000), lastSeenAt: agoReal(10_000),
    }));
    const stallAge = PLEX_STALL_THRESHOLD_MS + 1_000;
    seed(makeRow("stall-short", {
      ...short, state: "playing", progressUpdatedAt: agoReal(stallAge), lastSeenAt: agoReal(5_000),
    }));
    plexSnapshot = [
      plexSnap("rk-short", { viewOffset: 2_000, ratingKey: "rk-short-next" }),
      plexSnap("stall-short", { viewOffset: 5_000 }),
    ];
    jfSnapshot = [jfSnap("jf-short", { itemId: "jf-short-next", positionTicks: 50_000_000 })];

    const res = await POST(phReq({ headers: { ...AS_CRON_WRITES, "x-forwarded-for": "10.77.0.31" } }));
    const body = await bodyOf(res);
    await settle();
    assert.equal(historyRows().length, 0, "nothing was long enough to record");
    assert.deepEqual(body.plex, { started: 1, updated: 0, ended: 0 }, "the next item started; neither the short item nor the short ghost ended");
    assert.deepEqual(body.jellyfin, { started: 1, updated: 0, ended: 0 });
    assert.equal(activeStore.has("plex:stall-short"), false, "the short ghost's row is still removed");
    assert.equal(isPlexSessionRecentlyFinalized("plex:stall-short"), true, "and still ledgered against re-create");
    assert.ok(!events.includes("activity:history-updated"), `no refresh for a history row that doesn't exist: ${JSON.stringify(events)}`);
  } finally {
    sseEmitter.off("event", onEvent);
  }
});

// ═══ Post-sync housekeeping failures degrade, never 500 ═════════════════════

// ═══ Write outcomes: a write another tick won is counted nowhere ═══════════

// Its own client address, so these ticks draw on a fresh per-IP bucket.
const AS_CRON_OUTCOMES = { ...AS_CRON, "x-forwarded-for": "10.77.0.12" };

test("a create another tick already made is not counted as started, and fetches no markers for it", async () => {
  activeCreateRaceFor.add("plex:raced-new");
  plexSnapshot = [plexSnap("raced-new", { viewOffset: 5_000 })];
  const res = await POST(phReq({ headers: AS_CRON_OUTCOMES }));
  assert.deepEqual((await bodyOf(res)).plex, { started: 0, updated: 0, ended: 0 });
  await settle();
  assert.equal(fetchLog.filter((f) => f.url.includes("/library/metadata/")).length, 0, "the winning tick fetched its own markers");
});

test("an update whose CAS lost to another writer is not counted as updated", async () => {
  seed(makeRow("raced-upd", { progressMs: 60_000n, progressUpdatedAt: agoReal(10_000), lastSeenAt: agoReal(10_000) }));
  activeUpdateRaceFor.add("plex:raced-upd");
  plexSnapshot = [plexSnap("raced-upd", { viewOffset: 70_000 })];
  const res = await POST(phReq({ headers: AS_CRON_OUTCOMES }));
  assert.deepEqual((await bodyOf(res)).plex, { started: 0, updated: 0, ended: 0 });
});

test("GUARDRAIL 19: a jellyfin row matched to a live session under its OLD key is not absence-finalized when its update is lost", async () => {
  // The row was created under the session's Id; this tick reports a new
  // PlaySessionId and finds the row by that Id. Its CAS update loses, so the
  // row keeps the old sessionKey — which the tick's PlaySessionIds don't hold —
  // while its lastSeenAt is past the grace. Finalizing it would end a stream
  // that is still playing, and the poller is Jellyfin's only writer.
  seed(makeRow("old-psid", {
    id: "jellyfin:old-psid", source: "jellyfin", sessionKey: "old-psid", sourceItemId: "jf-item-shared",
    lastSeenAt: agoReal(SESSION_ABSENCE_GRACE_MS + 8_000), state: "playing",
  }));
  activeUpdateRaceFor.add("jellyfin:old-psid");
  jfSnapshot = [{ ...jfSnap("new-psid", { itemId: "jf-item-shared", positionTicks: 600_000_000 }), Id: "old-psid" }];
  const res = await POST(phReq({ headers: AS_CRON_OUTCOMES }));
  assert.deepEqual((await bodyOf(res)).jellyfin, { started: 0, updated: 0, ended: 0 });
  await settle();
  assert.ok(activeStore.has("jellyfin:old-psid"), "the live session's row survives the sweep");
  assert.equal(historyRows().filter((r) => r.source === "jellyfin").length, 0);
});

test("a tick refused by the per-IP rate limit is a 429 that records no cron run — overlapping ticks are not failed syncs", async () => {
  const headers = { ...AS_CRON, "x-forwarded-for": "10.77.0.13" };
  // The entrypoint's poller at its fastest supported interval (1s) sends at
  // most 60 ticks a minute; the limit is twice that, so none is ever refused.
  for (let i = 0; i < 120; i++) assert.equal((await POST(phReq({ headers }))).status, 200, `tick ${i + 1}`);
  await settle();
  settingUpserts.length = 0;
  const limited = await POST(phReq({ headers }));
  assert.equal(limited.status, 429);
  await settle();
  assert.equal(settingUpserts.filter((u) => u.key.startsWith("cron:lastRun:")).length, 0, "no run ledger row for a refused tick");
});

test("a failing now-playing snapshot degrades the run but keeps the 200 and every source's result", async () => {
  snapshotReadError = new Error("snapshot read failed");
  plexSnapshot = [plexSnap("post-1", { viewOffset: 10_000 })];
  const res = await POST(phReq({ headers: AS_CRON_WRITES }));
  assert.equal(res.status, 200, "the sessions were already written; a housekeeping failure must not 500 the tick");
  assert.equal(res.headers.get("X-Cron-Degraded"), "post-sync:snapshot");
  const body = await bodyOf(res);
  assert.deepEqual(body.plex, { started: 1, updated: 0, ended: 0 }, "the source results survive");
  assert.ok(body.jellyfin, "the other source's result survives too");
  await settle();
  assert.ok(warns.some((w) => w.includes("[play-history] post-sync snapshot failed")));
});

test("a failing retention purge degrades the run but keeps the 200 and every source's result", async () => {
  settings.set("playHistoryRetentionDays", "30");
  bustSettingsCache();
  retentionClaim = 1;
  playHistoryDeleteError = new Error("purge failed");
  try {
    plexSnapshot = [plexSnap("post-2", { viewOffset: 10_000 })];
    const res = await POST(phReq({ headers: AS_CRON_WRITES }));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("X-Cron-Degraded"), "post-sync:retention");
    assert.deepEqual((await bodyOf(res)).plex, { started: 1, updated: 0, ended: 0 });
    await settle();
    assert.ok(dbCalls.some((c) => c.model === "playHistory" && c.op === "deleteMany"), "precondition: the claimed purge ran");
  } finally {
    settings.delete("playHistoryRetentionDays");
    bustSettingsCache();
  }
});

// ═══ The owner's plex.tv id survives a plex.tv outage ═══════════════════════

test("GUARDRAIL 34: past its TTL, a plex.tv outage keeps serving the owner's last-known id — owner plays are never filed under the phantom \"1\"", async () => {
  const ownerSnap = (key: string): Record<string, unknown> => {
    const snap = plexSnap(key, { viewOffset: 60_000 });
    (snap.User as { id: string }).id = "1";
    return snap;
  };
  syncSettings.set("plexAdminToken", "plex-admin-token-stale");
  try {
    plexSnapshot = [ownerSnap("own-st-1")];
    await POST(phReq({ headers: AS_CRON_WRITES }));
    await settle();
    assert.ok(fetchLog.some((f) => f.url.includes("plex.tv")), "precondition: the owner id was learned from plex.tv");

    // An hour on, the id is due a refresh and plex.tv is down.
    clockOffsetMs += 60 * 60 * 1000 + 1_000;
    plexTvDown = true;
    activeStore.clear();
    dbCalls.length = 0;
    fetchLog.length = 0;
    plexSnapshot = [ownerSnap("own-st-2")];
    await POST(phReq({ headers: AS_CRON_WRITES }));
    await settle();
    assert.ok(fetchLog.some((f) => f.url.includes("plex.tv")), "the expired id is refreshed");
    assert.equal(activeCreatesFor("plex:own-st-2")[0]?.mediaServerUserId, "msu:plex:9", "the owner's play stays on the owner's global id");
    assert.ok(
      !dbCalls.some((c) => c.model === "mediaServerUser" && c.op === "upsert" &&
        (c.args as { create: { sourceUserId: string } }).create.sourceUserId === "1"),
      "nothing resolves to the phantom local-id row",
    );

    // The failure is held for a minute: the next tick doesn't wait on plex.tv again.
    fetchLog.length = 0;
    await POST(phReq({ headers: AS_CRON_WRITES }));
    await settle();
    assert.equal(fetchLog.filter((f) => f.url.includes("plex.tv")).length, 0, "a failed refresh is not retried on every 5s tick");
  } finally {
    plexTvDown = false;
    syncSettings.set("plexAdminToken", "plex-admin-token-1");
  }
});

// A raw Plex /status/sessions episode entry: no Guid, so its title comes from
// the show (grandparent) lookup.
function plexEpisodeSnap(sessionKey: string, viewOffset: number): Record<string, unknown> {
  return {
    sessionKey,
    User: { id: `acct-${sessionKey}`, title: "alice", thumb: "" },
    Player: { state: "playing", platform: "Roku", title: "Plex for Roku" },
    type: "episode",
    ratingKey: "ep-9",
    grandparentRatingKey: "show-9",
    grandparentTitle: "A Show",
    title: "An Episode",
    parentIndex: 1,
    index: 2,
    duration: 1_260_000,
    viewOffset,
  };
}
const showLookups = () => dbCalls.filter((c) => c.model === "plexLibraryItem" && c.op === "findMany").length;
// The poller's own poster read is the (tmdbId, mediaType) OR; the now-playing
// snapshot resolves its art through another read.
const posterLookups = () => dbCalls.filter(
  (c) => c.model === "tmdbMediaCore" && c.op === "findMany" && Array.isArray((c.args as { where?: { OR?: unknown } }).where?.OR),
).length;

test("a continuing episode whose row already holds the show's id and poster is not looked up again on the tick", async () => {
  seed({
    ...makeRow("ep-cont", {
      state: "playing", progressMs: 300_000n, progressUpdatedAt: agoReal(5_000), lastSeenAt: agoReal(5_000),
      sourceItemId: "ep-9", tmdbId: 1399, mediaType: "TV", posterPath: "/stored.jpg",
    }),
    sourceShowId: "show-9",
  } as ActiveRow);
  plexSnapshot = [plexEpisodeSnap("ep-cont", 305_000)];

  const res = await POST(phReq({ headers: AS_CRON }));
  assert.deepEqual((await bodyOf(res)).plex, { started: 0, updated: 1, ended: 0 });
  await settle();

  assert.equal(showLookups(), 0, "the stored show id is reused: no library read per tick");
  assert.equal(posterLookups(), 0, "the stored poster is reused: no TmdbMediaCore read per tick");
  const upd = activeUpdatesFor("plex:ep-cont");
  assert.equal(upd.length, 1);
  assert.equal(upd[0].data.tmdbId, 1399, "the row keeps its title");
  assert.equal(upd[0].data.mediaType, "TV");
});

test("a continuing episode whose row is still unresolved, or now plays another item, is looked up", async () => {
  seed({
    ...makeRow("ep-null", {
      state: "playing", progressMs: 300_000n, progressUpdatedAt: agoReal(5_000), lastSeenAt: agoReal(5_000),
      sourceItemId: "ep-9", tmdbId: null, mediaType: "TV",
    }),
    sourceShowId: "show-9",
  } as ActiveRow);
  plexSnapshot = [plexEpisodeSnap("ep-null", 305_000)];
  await POST(phReq({ headers: AS_CRON }));
  await settle();
  assert.equal(showLookups(), 1, "an unresolved row keeps asking, so it heals once the library knows the show");
  assert.equal(posterLookups(), 0, "nothing resolved, nothing to look a poster up for");

  dbCalls.length = 0;
  activeStore.clear();
  seed({
    ...makeRow("ep-next", {
      state: "playing", progressMs: 300_000n, progressUpdatedAt: agoReal(5_000), lastSeenAt: agoReal(5_000),
      sourceItemId: "ep-8", tmdbId: 1399, mediaType: "TV", posterPath: "/stored.jpg",
    }),
    sourceShowId: "show-9",
  } as ActiveRow);
  plexSnapshot = [plexEpisodeSnap("ep-next", 1_000)];
  await POST(phReq({ headers: AS_CRON }));
  await settle();
  assert.equal(showLookups(), 1, "the next item under the key is resolved for its own row");
});

test("a continuing jellyfin episode reuses its row's show id and poster; an unresolved row is looked up", async () => {
  const jfEpisodeSnap = (psid: string): Record<string, unknown> => {
    const snap = jfSnap(psid, { itemId: "jf-ep-9", positionTicks: 3_050_000_000 });
    snap.NowPlayingItem = {
      Id: "jf-ep-9", Name: "An Episode", Type: "Episode", SeriesId: "jf-show-9", SeriesName: "A Show",
      ParentIndexNumber: 1, IndexNumber: 2, RunTimeTicks: 12_600_000_000,
    };
    return snap;
  };
  const jfLibraryReads = () => dbCalls.filter((c) => c.model === "jellyfinLibraryItem").length;
  const jfRow = (psid: string, over: Partial<ActiveRow>): ActiveRow => ({
    ...makeRow(psid, {
      id: `jellyfin:${psid}`, source: "jellyfin", sessionKey: psid,
      state: "playing", progressMs: 300_000n, progressUpdatedAt: agoReal(5_000), lastSeenAt: agoReal(5_000),
      sourceItemId: "jf-ep-9", mediaType: "TV", ...over,
    }),
    sourceShowId: "jf-show-9",
  } as ActiveRow);

  seed(jfRow("jf-ep-cont", { tmdbId: 1399, posterPath: "/stored.jpg" }));
  jfSnapshot = [jfEpisodeSnap("jf-ep-cont")];
  const res = await POST(phReq({ headers: AS_CRON }));
  assert.deepEqual((await bodyOf(res)).jellyfin, { started: 0, updated: 1, ended: 0 });
  await settle();
  assert.equal(jfLibraryReads(), 0, "the stored show id is reused: no library read per tick");
  assert.equal(posterLookups(), 0, "the stored poster is reused: no TmdbMediaCore read per tick");
  assert.equal(activeUpdatesFor("jellyfin:jf-ep-cont")[0]?.data.tmdbId, 1399, "the row keeps its title");

  dbCalls.length = 0;
  activeStore.clear();
  seed(jfRow("jf-ep-null", { tmdbId: null }));
  jfSnapshot = [jfEpisodeSnap("jf-ep-null")];
  await POST(phReq({ headers: AS_CRON }));
  await settle();
  assert.ok(jfLibraryReads() >= 1, "an unresolved row keeps asking, so it heals once the library knows the show");
});

test("back-to-back ticks with the same outcome write the run ledger once, not once per tick", async () => {
  const { _resetCronLedgerThrottleForTests } = await import("../src/lib/cron-history.ts");
  _resetCronLedgerThrottleForTests();
  for (let i = 0; i < 5; i++) assert.equal((await POST(phReq({ headers: AS_CRON }))).status, 200);
  await settle();
  assert.equal(settingUpserts.filter((u) => u.key === "cron:lastRun:play-history-sync").length, 1);
});

// ═══ A server reporting more sessions than the poller processes (guardrail 31) ═

// cleanupStaleSessions(30) reads Date.now, which earlier tests' settings-cache
// busts have pushed ahead; these two run on the real clock so only the absence
// sweep can finalize anything (the settings cache stays as it was).
async function onRealClock(fn: () => Promise<void>): Promise<void> {
  const saved = clockOffsetMs;
  clockOffsetMs = 0;
  try { await fn(); } finally { clockOffsetMs = saved; }
}

test("a plex list past MAX_POLLED_SESSIONS is cut: only the cap is resolved and written, and NO absent session is finalized on that tick", () => onRealClock(async () => {
  const { MAX_POLLED_SESSIONS } = await import("../src/lib/session-poll-shared.ts");
  const { resetLogDedup } = await import("../src/lib/log-dedup.ts");
  resetLogDedup();
  // Absent past the grace — and maybe only cut off the list, so it must stay.
  seed(makeRow("cap-absent", { lastSeenAt: agoReal(SESSION_ABSENCE_GRACE_MS + 5_000) }));
  plexSnapshot = Array.from({ length: MAX_POLLED_SESSIONS + 50 }, (_, i) => plexSnap(`cap-${i}`, { viewOffset: 1_000 }));

  const res = await POST(phReq({ headers: AS_CRON }));
  assert.deepEqual((await bodyOf(res)).plex, { started: MAX_POLLED_SESSIONS, updated: 0, ended: 0 });
  await settle();

  const idReads = dbCalls
    .filter((c) => c.model === "activeSession" && c.op === "findMany")
    .map((c) => (c.args as { where?: { id?: { in?: unknown[] } } }).where?.id?.in)
    .filter((ids): ids is unknown[] => Array.isArray(ids));
  assert.ok(idReads.length >= 1 && idReads.every((ids) => ids.length <= MAX_POLLED_SESSIONS), "the existing-row read never names more than the cap");
  assert.equal(activeCreatesFor(`plex:cap-${MAX_POLLED_SESSIONS}`).length, 0, "a session past the cap is not written");
  assert.equal(historyRows().length, 0, "a truncated tick finalizes nothing");
  assert.ok(activeStore.has("plex:cap-absent"), "the absent row waits for a complete snapshot");
  assert.equal(warns.filter((w) => w.includes(`more than ${MAX_POLLED_SESSIONS} sessions`)).length, 1);

  // The next complete snapshot sweeps it as usual.
  plexSnapshot = [];
  await POST(phReq({ headers: AS_CRON }));
  await settle();
  assert.equal(activeStore.has("plex:cap-absent"), false, "a complete snapshot finalizes the absent row");
  resetLogDedup();
}));

test("a jellyfin list past MAX_POLLED_SESSIONS is cut the same way: no absence sweep on that tick", () => onRealClock(async () => {
  const { MAX_POLLED_SESSIONS } = await import("../src/lib/session-poll-shared.ts");
  const { resetLogDedup } = await import("../src/lib/log-dedup.ts");
  resetLogDedup();
  seed(makeRow("jf-cap-absent", {
    id: "jellyfin:jf-cap-absent", source: "jellyfin", sessionKey: "jf-cap-absent",
    lastSeenAt: agoReal(SESSION_ABSENCE_GRACE_MS + 5_000),
  }));
  jfSnapshot = Array.from({ length: MAX_POLLED_SESSIONS + 10 }, (_, i) => jfSnap(`jf-cap-${i}`, { positionTicks: 300_000_000 }));

  const res = await POST(phReq({ headers: AS_CRON }));
  assert.deepEqual((await bodyOf(res)).jellyfin, { started: MAX_POLLED_SESSIONS, updated: 0, ended: 0 });
  await settle();
  assert.equal(activeCreatesFor(`jellyfin:jf-cap-${MAX_POLLED_SESSIONS}`).length, 0, "a session past the cap is not written");
  assert.ok(activeStore.has("jellyfin:jf-cap-absent"), "the absent row waits for a complete snapshot");
  assert.equal(historyRows().length, 0);
  resetLogDedup();
}));

test("the route never console.errors across every path exercised in this file (guardrail 7)", () => {
  assert.deepEqual(errors, []);
});
