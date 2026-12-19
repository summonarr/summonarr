// Unit tests for the pure/stubable surface of src/lib/play-history.ts — the
// live-session finalize pipeline and its helpers. The live poller/SSE finalize
// is the SOLE writer of Jellyfin play history (CLAUDE.md guardrail 19), so the
// contracts pinned here are load-bearing for the whole activity feature:
//
//  - calculateWatched: the watched decision is `>=` on the percent ratio (the
//    exact-threshold session counts), and a zero/negative total duration is
//    never watched — the denominator guard against bad upstream metadata.
//  - computePlaytimeIncrement: only the "playing" prior state accumulates,
//    zero/backward deltas contribute nothing, and any single delta clamps at
//    MAX_PLAYTIME_DELTA_MS — the per-event guard against missed events,
//    machine sleep, or clock skew inflating playtime.
//  - applyFinalTick: folds the final increment into playtimeMs WITHOUT
//    touching lastSeenAt. recordCompletedSession's ActiveSession deleteMany is
//    a CAS on lastSeenAt against the value the caller read — mutating it here
//    would make the CAS never match and strand finalized sessions for 30 min
//    (the do-NOT-overwrite contract documented on the function).
//  - appendPlayHistoryFilter: the single source of truth for the dynamic
//    source/mediaType SQL suffix. Placeholders MUST start at
//    $(baseParams.length+1) and stay contiguous with the params array — the
//    803cd11 $1-offset bug class (CLAUDE.md: "the dynamic SQL builder starts
//    parameters at $1, not $2") is pinned dead across every filter combo,
//    including the zero-base-params case that shipped broken once.
//  - Setting-backed getters: exact-string "true" gating, per-source key
//    routing, range-validated integers with documented defaults (watched 80,
//    completion 90, arc gap 14), and the 15s TTL + in-flight coalescing (one
//    Setting.findMany serves every getter).
//  - resolveShowTmdbId: source-native show key → tmdbId via the cached
//    library tables, TV-scoped AND serverInstance-scoped (Plex ratingKeys are
//    small server-local integers, so two instances legitimately reuse the
//    same key for different shows), null for empty/unmapped keys, and no
//    cross-source table bleed.
//  - resolveMediaServerUser: advisory-lock serialization (namespace 2020,
//    31-bit-masked FNV-1a key — Postgres has no (int, bigint) overload),
//    User linking by provider subject id first and normalized email second
//    (a disabled account still links; purged and other-server accounts never
//    do; an admin's manual link is never overwritten — guardrails 33/34),
//    the dormant serverMachineId binding check
//    (MediaServerMismatchError), and set-only isServerAdmin — an update may
//    promote false→true but NEVER demote.
//  - recordCompletedSession: the `${sessionKey}:${startedAt.toISOString()}`
//    dedup key + createMany({ skipDuplicates: true }) — with the backfill
//    crons gone this is the WHOLE dedup story (guardrail 19; uniqueness is
//    [source, serverInstance, sourceSessionId], with serverInstance stamped
//    through from the ActiveSession row) — plus the
//    lastSeenAt CAS delete, the sub-90s drop, the wall-clock cap on the
//    progressMs fallback (a seek-to-credits-and-quit can't mint watch time),
//    the Tautulli-style 10s end-of-file clamp, credits-aware
//    watched/completed, resume-group chaining, poster resolution from
//    TmdbCache (never the session's own posterPath), lookup-failure
//    degradation, and the SSE emission contract (skipSSE for batch callers).
//  - reanchorActiveSessionsOnBoot (guardrail 21): once-per-process promise
//    memo — concurrent boot callers share ONE updateMany — and a failed write
//    releases the memo so the next caller retries instead of leaving rows
//    exposed to the stale-anchor finalize.
//
// No DB or network: the shared extended client's model delegates and
// $transaction are shadowed in-memory (tests/_helpers.mts patterns). Date.now
// is wrapped with a forward-only offset purely to expire the module's 15s
// settings cache between configs; `new Date()` — the module's wall-clock
// source — intentionally stays on the real clock. console.warn/error are
// captured: warns are asserted where the module documents them, and a final
// test pins that nothing here ever console.errors (guardrail 7 silence).
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { ActiveSession } from "@/generated/prisma";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32); // prisma.ts pulls in token-crypto

// ── console capture ─────────────────────────────────────────────────────────
const warns: string[] = [];
const errors: string[] = [];
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

// ── forward-only clock offset (settings-cache TTL control) ──────────────────
const realDateNow = Date.now.bind(Date);
let clockOffsetMs = 0;
Date.now = () => realDateNow() + clockOffsetMs;

// ── module graph (dynamic imports so the stubs above precede it) ────────────
const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel, shadowPrismaClientMethod } = await import("./_helpers.mts");
const { sseEmitter } = await import("../src/lib/sse-emitter.ts");
const {
  MAX_PLAYTIME_DELTA_MS,
  MediaServerMismatchError,
  STALE_FINALIZE_CONCURRENCY,
  appendPlayHistoryFilter,
  applyFinalTick,
  calculateWatched,
  cleanupStaleSessions,
  computePlaytimeIncrement,
  getArcGapDays,
  getCompletionThreshold,
  getRetentionCutoff,
  getWatchedThreshold,
  isPlayHistoryEnabled,
  isSourceEnabled,
  purgeOldHistory,
  reanchorActiveSessionsOnBoot,
  recordCompletedSession,
  resolveMediaServerUser,
  resolveShowTmdbId,
  invalidatePlayHistorySettings,
  currentActivityGeneration,
} = await import("../src/lib/play-history.ts");
const { PURGE_BATCH_SIZE, PURGE_MAX_BATCHES } = await import("../src/lib/play-history-record.ts");

// ── prisma stubs ────────────────────────────────────────────────────────────

// Setting.findMany (loadSettings). setSettings swaps the config AND advances
// the stubbed clock past the module's 15s TTL so the next getter re-fetches.
let settingsRows: Record<string, string> = {};
let settingFindManyCalls = 0;
shadowPrismaModel(prisma, "setting", {
  findMany: async () => {
    settingFindManyCalls++;
    return Object.entries(settingsRows).map(([key, value]) => ({ key, value }));
  },
});
function setSettings(rows: Record<string, string>): void {
  settingsRows = rows;
  clockOffsetMs += 16_000; // SETTINGS_CACHE_TTL is 15s — expire the cached config
}

type LibArgs = { where: Record<string, unknown>; select?: Record<string, unknown> };
const plexLibCalls: LibArgs[] = [];
let plexLibRow: { tmdbId: number | null } | null = null;
// The Plex branch reads findMany (several rows can hold one key —); a test
// that only needs one answer sets plexLibRow, a multi-row case sets plexLibRows.
let plexLibRows: Array<{ tmdbId: number; plexRatingKey: string | null }> | null = null;
shadowPrismaModel(prisma, "plexLibraryItem", {
  findMany: async (args: LibArgs) => {
    plexLibCalls.push(args);
    if (plexLibRows) return plexLibRows;
    return plexLibRow && plexLibRow.tmdbId != null ? [{ tmdbId: plexLibRow.tmdbId, plexRatingKey: null }] : [];
  },
});
const jellyfinLibCalls: LibArgs[] = [];
let jellyfinLibRow: { tmdbId: number | null } | null = null;
// The Jellyfin branch reads findMany too (two rows can hold one item id).
let jellyfinLibRows: Array<{ tmdbId: number; jellyfinItemId: string | null }> | null = null;
shadowPrismaModel(prisma, "jellyfinLibraryItem", {
  findMany: async (args: LibArgs) => {
    jellyfinLibCalls.push(args);
    if (jellyfinLibRows) return jellyfinLibRows;
    return jellyfinLibRow && jellyfinLibRow.tmdbId != null ? [{ tmdbId: jellyfinLibRow.tmdbId, jellyfinItemId: null }] : [];
  },
});

const activeSessionDeletes: Array<{ where: Record<string, unknown> }> = [];
let activeSessionDeleteError: Error | null = null;
const activeSessionUpdateManyCalls: Array<{ data: { lastSeenAt: Date } }> = [];
let staleSessionRows: ActiveSession[] = [];
let activeSessionUpdateManyError: Error | null = null;
let snapshotReadError: Error | null = null;
shadowPrismaModel(prisma, "activeSession", {
  deleteMany: async (args: { where: Record<string, unknown> }) => {
    activeSessionDeletes.push(args);
    if (activeSessionDeleteError) throw activeSessionDeleteError;
    return { count: 1 };
  },
  updateMany: async (args: { data: { lastSeenAt: Date } }) => {
    activeSessionUpdateManyCalls.push(args);
    if (activeSessionUpdateManyError) throw activeSessionUpdateManyError;
    return { count: 3 };
  },
  // cleanupStaleSessions' lastSeenAt-filtered read gets staleSessionRows; the
  // snapshot read on the non-skipSSE path gets nothing (or snapshotReadError).
  findMany: async (args?: { where?: { lastSeenAt?: unknown } }) => {
    if (args?.where?.lastSeenAt) return staleSessionRows;
    if (snapshotReadError) throw snapshotReadError;
    return [];
  },
});

type HistoryCreateArgs = { data: Array<Record<string, unknown>>; skipDuplicates?: boolean };
const historyCreates: HistoryCreateArgs[] = [];
const historyFindFirstCalls: Array<Record<string, unknown>> = [];
let priorPlayRow: { id: string; referenceId: string | null; watched: boolean } | null = null;
let historyFindFirstError = false;
const historyDeleteManyCalls: Array<{ where: { startedAt: { lt: Date }; id?: { in: string[] } } }> = [];
let historyDeleteCount = 0;
// The retention purge reads ids in batches before each delete. Each read takes
// the next queued batch; with none queued it answers one old row.
const historyPurgeReads: Array<{ where: { startedAt: { lt: Date } }; take: number }> = [];
let historyPurgeBatches: Array<Array<{ id: string }>> | null = null;
// A finalize whose row already exists (createMany skipped it) refines it.
let historyCreateInserts: number | null = null;
const historyUpdateManyCalls: Array<{ where: Record<string, unknown>; data: Record<string, unknown> }> = [];
// When set, each history write yields a macrotask while counted in flight, so a
// test can see how many finalizes run at once.
let historyCreateYield = false;
let historyCreateInFlight = 0;
let historyCreateMaxInFlight = 0;
shadowPrismaModel(prisma, "playHistory", {
  createMany: async (args: HistoryCreateArgs) => {
    historyCreates.push(args);
    if (historyCreateYield) {
      historyCreateInFlight++;
      historyCreateMaxInFlight = Math.max(historyCreateMaxInFlight, historyCreateInFlight);
      await new Promise<void>((resolve) => setImmediate(resolve));
      historyCreateInFlight--;
    }
    return { count: historyCreateInserts ?? args.data.length };
  },
  updateMany: async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
    historyUpdateManyCalls.push(args);
    return { count: 1 };
  },
  findMany: async (args: { where: { startedAt: { lt: Date } }; take: number }) => {
    historyPurgeReads.push(args);
    if (historyPurgeBatches) return historyPurgeBatches.shift() ?? [];
    return [{ id: "old-1" }];
  },
  findFirst: async (args: Record<string, unknown>) => {
    historyFindFirstCalls.push(args);
    if (historyFindFirstError) throw new Error("history lookup down");
    return priorPlayRow;
  },
  deleteMany: async (args: { where: { startedAt: { lt: Date }; id?: { in: string[] } } }) => {
    historyDeleteManyCalls.push(args);
    // The rows a batch names, unless a test sets the count outright.
    return { count: historyDeleteCount || (args.where.id?.in.length ?? 0) };
  },
});

const tmdbCacheFindCalls: Array<{ where: { key: string } }> = [];
let tmdbCacheRow: { data: string } | null = null;
let tmdbCacheError = false;
shadowPrismaModel(prisma, "tmdbCache", {
  findUnique: async (args: { where: { key: string } }) => {
    tmdbCacheFindCalls.push(args);
    if (tmdbCacheError) throw new Error("cache down");
    return tmdbCacheRow;
  },
  findMany: async () => [], // snapshot poster batch (unused: no sessions)
});

// $transaction: run the callback against an in-memory tx facade.
type UserRow = { id: string; mediaServer: string | null; deactivatedAt: Date | null; createdByDelegate?: boolean };
type MsuUpsertArgs = {
  where: { source_serverInstance_sourceUserId: { source: string; serverInstance: string; sourceUserId: string } };
  create: Record<string, unknown>;
  update: Record<string, unknown>;
};
const lockSqls: string[] = [];
// Every user lookup the resolver issues, in order — the email fallback AND the
// provider-subject lookup that now precedes it.
const userFindCalls: Array<{ where: { email?: string; plexUserId?: string; jellyfinUserId?: string } }> = [];
// Row returned for the EMAIL lookup. `userBySub` is the (authoritative)
// provider-subject match; null means no account is bound to that subject id.
let userRow: UserRow | null = null;
let userBySub: { id: string } | null = null;
const msuFindCalls: Array<Record<string, unknown>> = [];
let msuExisting: { id: string; serverMachineId: string | null; manualUserLink?: boolean } | null = null;
const msuUpserts: MsuUpsertArgs[] = [];
let txOptions: unknown;
const txStub = {
  $executeRawUnsafe: async (sql: string) => {
    lockSqls.push(sql);
    return 0;
  },
  user: {
    findUnique: async (args: { where: { email?: string; plexUserId?: string; jellyfinUserId?: string } }) => {
      userFindCalls.push(args);
      if (args.where.plexUserId !== undefined || args.where.jellyfinUserId !== undefined) return userBySub;
      return userRow;
    },
  },
  mediaServerUser: {
    findUnique: async (args: Record<string, unknown>) => {
      msuFindCalls.push(args);
      return msuExisting;
    },
    upsert: async (args: MsuUpsertArgs) => {
      msuUpserts.push(args);
      return { id: "msu-row-1" };
    },
  },
};
shadowPrismaClientMethod(
  prisma,
  "$transaction",
  async (fn: (tx: typeof txStub) => Promise<unknown>, opts?: unknown) => {
    txOptions = opts;
    return fn(txStub);
  },
);

// SSE capture — one listener for the whole file.
const sseEvents: Array<{ type: string; sessions?: unknown[] }> = [];
sseEmitter.on("event", (e: { type: string; sessions?: unknown[] }) => sseEvents.push(e));

beforeEach(() => {
  plexLibCalls.length = 0;
  jellyfinLibCalls.length = 0;
  plexLibRow = null;
  plexLibRows = null;
  jellyfinLibRow = null;
  jellyfinLibRows = null;
  activeSessionDeletes.length = 0;
  activeSessionDeleteError = null;
  activeSessionUpdateManyCalls.length = 0;
  activeSessionUpdateManyError = null;
  snapshotReadError = null;
  historyCreates.length = 0;
  historyFindFirstCalls.length = 0;
  priorPlayRow = null;
  historyFindFirstError = false;
  historyDeleteManyCalls.length = 0;
  historyDeleteCount = 0;
  historyPurgeReads.length = 0;
  historyPurgeBatches = null;
  historyCreateInserts = null;
  historyUpdateManyCalls.length = 0;
  historyCreateMaxInFlight = 0;
  staleSessionRows = [];
  tmdbCacheFindCalls.length = 0;
  tmdbCacheRow = null;
  tmdbCacheError = false;
  lockSqls.length = 0;
  userFindCalls.length = 0;
  userRow = null;
  userBySub = null;
  msuFindCalls.length = 0;
  msuExisting = null;
  msuUpserts.length = 0;
  txOptions = undefined;
  sseEvents.length = 0;
  warns.length = 0;
  // NOTE: `errors` is deliberately never reset — the last test pins that the
  // module stays console.error-silent across the entire file (guardrail 7).
});

// ActiveSession factory — every scalar the generated model carries, with a
// representative Plex movie session as the base.
const BASE_STARTED_AT = new Date("2026-07-01T20:00:00.000Z");
function makeSession(overrides: Partial<ActiveSession> = {}): ActiveSession {
  return {
    id: "plex:key-1",
    source: "plex",
    serverInstance: "",
    sessionKey: "key-1",
    startedAt: BASE_STARTED_AT,
    lastSeenAt: new Date(BASE_STARTED_AT.getTime() + 40 * 60_000),
    state: "playing",
    mediaServerUserId: "msu-1",
    serverUsername: "alice",
    tmdbId: 550,
    mediaType: "MOVIE",
    title: "Fight Club",
    year: "1999",
    seasonNumber: null,
    episodeNumber: null,
    episodeTitle: null,
    sourceItemId: "item-1",
    sourceShowId: null,
    posterPath: null,
    progressPercent: 83,
    progressMs: 2_000_000n,
    startProgressMs: 0n, // start-of-file default — resume-offset math pinned in its own test
    progressUpdatedAt: BASE_STARTED_AT,
    playtimeMs: 2_000_000n,
    durationMs: 2_400_000n,
    platform: "Roku",
    player: "Plex for Roku",
    device: "Roku Ultra",
    ipAddress: "192.168.1.50",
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
    ...overrides,
  };
}

// ═══ calculateWatched ═══════════════════════════════════════════════════════

test("calculateWatched: the threshold boundary is >= — exact hit counts, one ms below does not", () => {
  assert.equal(calculateWatched(800_000, 1_000_000, 80), true); // exactly 80%
  assert.equal(calculateWatched(799_999, 1_000_000, 80), false); // 79.9999%
  assert.equal(calculateWatched(800_001, 1_000_000, 80), true);
  // Threshold 100 demands the full duration to the millisecond.
  assert.equal(calculateWatched(1_000_000, 1_000_000, 100), true);
  assert.equal(calculateWatched(999_999, 1_000_000, 100), false);
});

test("calculateWatched: zero or negative total duration is never watched, at any threshold", () => {
  assert.equal(calculateWatched(500_000, 0, 80), false);
  assert.equal(calculateWatched(500_000, 0, 0), false); // even a 0% threshold
  assert.equal(calculateWatched(500_000, -5_000, 0), false);
});

test("calculateWatched: threshold 0 marks any non-negative playback; overshoot past 100% counts; negative play does not", () => {
  assert.equal(calculateWatched(0, 1_000_000, 0), true); // 0 >= 0
  assert.equal(calculateWatched(1_200_000, 1_000_000, 80), true); // 120% (looped credits etc.)
  assert.equal(calculateWatched(-1, 1_000_000, 0), false); // negative ratio < 0
});

// ═══ computePlaytimeIncrement ═══════════════════════════════════════════════

test("computePlaytimeIncrement: a playing session accumulates the exact wall-clock delta as bigint", () => {
  const lastSeenAt = new Date("2026-07-01T20:00:00.000Z");
  const inc = computePlaytimeIncrement(
    { state: "playing", lastSeenAt },
    new Date(lastSeenAt.getTime() + 5_000),
  );
  assert.equal(typeof inc, "bigint");
  assert.equal(inc, 5_000n);
  assert.equal(
    computePlaytimeIncrement({ state: "playing", lastSeenAt }, new Date(lastSeenAt.getTime() + 1)),
    1n,
  );
});

test("computePlaytimeIncrement: pause/buffer/other prior states contribute nothing regardless of elapsed time", () => {
  const lastSeenAt = new Date("2026-07-01T20:00:00.000Z");
  const later = new Date(lastSeenAt.getTime() + 60_000);
  assert.equal(computePlaytimeIncrement({ state: "paused", lastSeenAt }, later), 0n);
  assert.equal(computePlaytimeIncrement({ state: "buffering", lastSeenAt }, later), 0n);
  assert.equal(computePlaytimeIncrement({ state: "stopped", lastSeenAt }, later), 0n);
});

test("computePlaytimeIncrement: zero and backward deltas contribute nothing (clock skew safety)", () => {
  const lastSeenAt = new Date("2026-07-01T20:00:00.000Z");
  assert.equal(computePlaytimeIncrement({ state: "playing", lastSeenAt }, lastSeenAt), 0n);
  assert.equal(
    computePlaytimeIncrement({ state: "playing", lastSeenAt }, new Date(lastSeenAt.getTime() - 1)),
    0n,
  );
});

test("computePlaytimeIncrement: a single delta clamps at MAX_PLAYTIME_DELTA_MS (5 min) — the sleep/skew guard", () => {
  assert.equal(MAX_PLAYTIME_DELTA_MS, 5 * 60 * 1000); // the guard's advertised size
  const lastSeenAt = new Date("2026-07-01T20:00:00.000Z");
  const at = (deltaMs: number) =>
    computePlaytimeIncrement({ state: "playing", lastSeenAt }, new Date(lastSeenAt.getTime() + deltaMs));
  assert.equal(at(MAX_PLAYTIME_DELTA_MS - 1), BigInt(MAX_PLAYTIME_DELTA_MS - 1));
  assert.equal(at(MAX_PLAYTIME_DELTA_MS), BigInt(MAX_PLAYTIME_DELTA_MS));
  assert.equal(at(MAX_PLAYTIME_DELTA_MS + 1), BigInt(MAX_PLAYTIME_DELTA_MS)); // clamped
  assert.equal(at(8 * 60 * 60 * 1000), BigInt(MAX_PLAYTIME_DELTA_MS)); // laptop slept overnight
});

// ═══ applyFinalTick ═════════════════════════════════════════════════════════

test("applyFinalTick: folds the increment into playtimeMs, preserves lastSeenAt (the CAS reference), and never mutates the input", () => {
  const session = makeSession({ state: "playing", playtimeMs: 10_000n });
  const now = new Date(session.lastSeenAt.getTime() + 5_000);
  const result = applyFinalTick(session, now);
  assert.equal(result.playtimeMs, 15_000n);
  // The CAS contract: recordCompletedSession deletes with the lastSeenAt the
  // caller READ. A fabricated "now" here would make the CAS never match.
  assert.equal(result.lastSeenAt, session.lastSeenAt);
  assert.equal(result.progressMs, session.progressMs); // untouched without an override
  assert.notEqual(result, session); // a new object…
  assert.equal(session.playtimeMs, 10_000n); // …and the input is unchanged
});

test("applyFinalTick: a paused session and a zero delta both leave playtimeMs unchanged", () => {
  const paused = makeSession({ state: "paused", playtimeMs: 10_000n });
  assert.equal(
    applyFinalTick(paused, new Date(paused.lastSeenAt.getTime() + 90_000)).playtimeMs,
    10_000n,
  );
  const playing = makeSession({ state: "playing", playtimeMs: 10_000n });
  assert.equal(applyFinalTick(playing, playing.lastSeenAt).playtimeMs, 10_000n);
});

test("applyFinalTick: progressMs override applies when provided (including 0n), stays untouched when absent, and the increment clamps", () => {
  const session = makeSession({ state: "playing", playtimeMs: 1_000n, progressMs: 2_000_000n });
  const now = new Date(session.lastSeenAt.getTime() + 30 * 60_000); // 30 min gap → clamp
  const overridden = applyFinalTick(session, now, { progressMs: 2_345_678n });
  assert.equal(overridden.progressMs, 2_345_678n);
  assert.equal(overridden.playtimeMs, 1_000n + BigInt(MAX_PLAYTIME_DELTA_MS)); // clamped fold
  // 0n is a real override — the guard is `!== undefined`, not truthiness.
  assert.equal(applyFinalTick(session, now, { progressMs: 0n }).progressMs, 0n);
  assert.equal(applyFinalTick(session, now, {}).progressMs, 2_000_000n);
  assert.equal(applyFinalTick(session, now, { progressMs: undefined }).progressMs, 2_000_000n);
});

// ═══ appendPlayHistoryFilter ════════════════════════════════════════════════

function placeholderIndices(sql: string): number[] {
  return [...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]));
}

test("appendPlayHistoryFilter: no recognized filters → empty suffix and a fresh copy of baseParams", () => {
  const base = [new Date("2026-01-01T00:00:00.000Z")];
  const { sql, params } = appendPlayHistoryFilter(base, {});
  assert.equal(sql, "");
  assert.deepEqual(params, base);
  assert.notEqual(params, base); // callers push onto the result — must not alias the input
  assert.equal(base.length, 1); // and the input is never mutated
});

test("appendPlayHistoryFilter: with ZERO base params the placeholders start at $1 — the 803cd11 offset bug pinned dead", () => {
  // getActivityCalendarUncached binds no params before this suffix; the shipped
  // bug was this exact path starting at $2.
  const src = appendPlayHistoryFilter([], { source: "plex" });
  assert.equal(src.sql, ` AND "source" = $1`);
  assert.deepEqual(src.params, ["plex"]);

  const mt = appendPlayHistoryFilter([], { mediaType: "TV" });
  assert.equal(mt.sql, ` AND "mediaType"::text = $1`);
  assert.deepEqual(mt.params, ["TV"]);
});

test("appendPlayHistoryFilter: source then mediaType bind contiguous $1,$2 in clause order", () => {
  const { sql, params } = appendPlayHistoryFilter([], { source: "jellyfin", mediaType: "MOVIE" });
  assert.equal(sql, ` AND "source" = $1 AND "mediaType"::text = $2`);
  assert.deepEqual(params, ["jellyfin", "MOVIE"]);
});

test("appendPlayHistoryFilter: existing base params shift the indices — SQL and params stay in lockstep", () => {
  const cutoff = new Date("2026-06-01T00:00:00.000Z");
  const { sql, params } = appendPlayHistoryFilter([cutoff, "already-bound"], {
    source: "plex",
    mediaType: "TV",
  });
  assert.equal(sql, ` AND "source" = $3 AND "mediaType"::text = $4`);
  assert.deepEqual(params, [cutoff, "already-bound", "plex", "TV"]);
});

test("appendPlayHistoryFilter: values outside the whitelist are ignored, never interpolated", () => {
  for (const opts of [
    { source: "emby" },
    { source: "Plex" }, // case-sensitive whitelist
    { source: "" },
    { mediaType: "movie" }, // enum casing matters
    { mediaType: "MUSIC" },
    { source: "plex'; DROP TABLE", mediaType: "TV'; --" },
  ]) {
    const { sql, params } = appendPlayHistoryFilter(["base"], opts);
    assert.equal(sql, "", `expected ${JSON.stringify(opts)} to be ignored`);
    assert.deepEqual(params, ["base"]);
  }
});

test("appendPlayHistoryFilter: tableAlias namespaces the columns for JOIN queries; placeholder audit across combos", () => {
  const aliased = appendPlayHistoryFilter([], { source: "plex", mediaType: "MOVIE", tableAlias: "p" });
  assert.equal(aliased.sql, ` AND p."source" = $1 AND p."mediaType"::text = $2`);

  // Property sweep: for every combination, placeholder indices are exactly
  // baseParams.length+1 … params.length (contiguous, ascending), and the base
  // params ride through untouched at the front.
  const combos: Array<{ base: unknown[]; opts: Parameters<typeof appendPlayHistoryFilter>[1] }> = [
    { base: [], opts: {} },
    { base: [], opts: { source: "plex" } },
    { base: [], opts: { mediaType: "TV" } },
    { base: [], opts: { source: "jellyfin", mediaType: "MOVIE" } },
    { base: [new Date()], opts: { source: "plex", mediaType: "TV" } },
    { base: ["a", "b", "c"], opts: { source: "jellyfin" } },
    { base: ["a", "b", "c"], opts: { source: "plex", mediaType: "MOVIE", tableAlias: "p" } },
  ];
  for (const { base, opts } of combos) {
    const { sql, params } = appendPlayHistoryFilter(base, opts);
    const appended = params.length - base.length;
    const indices = placeholderIndices(sql);
    assert.deepEqual(
      indices,
      Array.from({ length: appended }, (_, i) => base.length + 1 + i),
      `placeholders out of lockstep for base=${base.length} opts=${JSON.stringify(opts)}`,
    );
    assert.deepEqual(params.slice(0, base.length), base);
  }
});

// ═══ Setting-backed getters ═════════════════════════════════════════════════

test("settings getters: everything unset → documented defaults, served by ONE Setting.findMany (15s TTL cache)", async () => {
  setSettings({});
  const before = settingFindManyCalls;
  assert.equal(await isPlayHistoryEnabled(), false);
  assert.equal(await isSourceEnabled("plex"), false);
  assert.equal(await isSourceEnabled("jellyfin"), false);
  assert.equal(await getWatchedThreshold(), 80);
  assert.equal(await getCompletionThreshold(), 90);
  assert.equal(await getArcGapDays(), 14);
  assert.equal(settingFindManyCalls - before, 1); // six getters, one round-trip
});

test("settings getters: the exact string 'true' enables, and each source reads its OWN key", async () => {
  setSettings({ playHistoryEnabled: "true", playHistoryPlexEnabled: "true" });
  assert.equal(await isPlayHistoryEnabled(), true);
  assert.equal(await isSourceEnabled("plex"), true);
  assert.equal(await isSourceEnabled("jellyfin"), false); // its key is unset

  setSettings({ playHistoryJellyfinEnabled: "true" });
  assert.equal(await isSourceEnabled("jellyfin"), true);
  assert.equal(await isSourceEnabled("plex"), false);
});

test("settings getters: non-canonical truthy spellings do not enable ('TRUE', '1', ' true')", async () => {
  setSettings({
    playHistoryEnabled: "TRUE",
    playHistoryPlexEnabled: "1",
    playHistoryJellyfinEnabled: " true",
  });
  assert.equal(await isPlayHistoryEnabled(), false);
  assert.equal(await isSourceEnabled("plex"), false);
  assert.equal(await isSourceEnabled("jellyfin"), false);
});

test("threshold getters: range floors and ceilings are accepted verbatim (watched/completion 0–100, arc gap 1–365)", async () => {
  setSettings({
    playHistoryWatchedThreshold: "0",
    playHistoryCompletionThreshold: "100",
    playHistoryArcGapDays: "1",
  });
  assert.equal(await getWatchedThreshold(), 0);
  assert.equal(await getCompletionThreshold(), 100);
  assert.equal(await getArcGapDays(), 1);

  setSettings({
    playHistoryWatchedThreshold: "100",
    playHistoryCompletionThreshold: "0",
    playHistoryArcGapDays: "365",
  });
  assert.equal(await getWatchedThreshold(), 100);
  assert.equal(await getCompletionThreshold(), 0);
  assert.equal(await getArcGapDays(), 365);
});

test("threshold getters: out-of-range and junk values fall back to the defaults (80/90/14)", async () => {
  setSettings({
    playHistoryWatchedThreshold: "101",
    playHistoryCompletionThreshold: "-1",
    playHistoryArcGapDays: "0", // arc gap floor is 1, not 0
  });
  assert.equal(await getWatchedThreshold(), 80);
  assert.equal(await getCompletionThreshold(), 90);
  assert.equal(await getArcGapDays(), 14);

  setSettings({
    playHistoryWatchedThreshold: "abc",
    playHistoryCompletionThreshold: "", // empty string reads as unset
    playHistoryArcGapDays: "366",
  });
  assert.equal(await getWatchedThreshold(), 80);
  assert.equal(await getCompletionThreshold(), 90);
  assert.equal(await getArcGapDays(), 14);

  // parseInt truncation is CURRENT behavior: "55.9" → 55, "90px" → 90.
  setSettings({ playHistoryWatchedThreshold: "55.9", playHistoryCompletionThreshold: "90px" });
  assert.equal(await getWatchedThreshold(), 55);
  assert.equal(await getCompletionThreshold(), 90);
});

test("settings getters: concurrent callers after a cache expiry coalesce onto one in-flight findMany", async () => {
  setSettings({ playHistoryWatchedThreshold: "42" });
  const before = settingFindManyCalls;
  const [watched, completion, enabled] = await Promise.all([
    getWatchedThreshold(),
    getCompletionThreshold(),
    isPlayHistoryEnabled(),
  ]);
  assert.equal(watched, 42);
  assert.equal(completion, 90);
  assert.equal(enabled, false);
  assert.equal(settingFindManyCalls - before, 1);
});

// ═══ resolveShowTmdbId ══════════════════════════════════════════════════════

test("resolveShowTmdbId: empty show keys resolve to null without touching either library table", async () => {
  assert.equal(await resolveShowTmdbId("plex", null, ""), null);
  assert.equal(await resolveShowTmdbId("plex", undefined, ""), null);
  assert.equal(await resolveShowTmdbId("jellyfin", "", ""), null);
  assert.equal(plexLibCalls.length, 0);
  assert.equal(jellyfinLibCalls.length, 0);
});

test("resolveShowTmdbId: plex keys map via PlexLibraryItem, TV- and serverInstance-scoped, and never touch the Jellyfin table", async () => {
  plexLibRow = { tmdbId: 1399 };
  assert.equal(await resolveShowTmdbId("plex", "rk-1399", ""), 1399);
  assert.equal(plexLibCalls.length, 1);
  // guardrail 37c: matched against BOTH ratingKey columns — a show in two
  // sections has a ratingKey per copy and only one is the stored plexRatingKey.
  assert.deepEqual(plexLibCalls[0].where, {
    mediaType: "TV",
    serverInstance: "",
    OR: [{ plexRatingKey: "rk-1399" }, { plexRatingKeys: { has: "rk-1399" } }],
  });
  assert.equal(jellyfinLibCalls.length, 0);

  // Unmapped: a row without a tmdbId and no row at all both read as null.
  plexLibRow = { tmdbId: null };
  assert.equal(await resolveShowTmdbId("plex", "rk-unmapped", ""), null);
  plexLibRow = null;
  assert.equal(await resolveShowTmdbId("plex", "rk-missing", ""), null);
});

test("resolveShowTmdbId: two rows holding one key (a conflated item's key on a second title's array) resolve to the CANONICAL holder, whatever order Postgres returns them in", async () => {
  // Row 100 lists k2 as a duplicate copy key; row 200's canonical key IS k2.
  // An unordered findFirst followed physical row order, which a full-sync
  // delete-and-reinsert changes — and the poller persists the answer.
  for (const order of [
    [{ tmdbId: 100, plexRatingKey: "k1" }, { tmdbId: 200, plexRatingKey: "k2" }],
    [{ tmdbId: 200, plexRatingKey: "k2" }, { tmdbId: 100, plexRatingKey: "k1" }],
  ]) {
    plexLibRows = order;
    assert.equal(await resolveShowTmdbId("plex", "k2", ""), 200, "the canonical holder owns the key");
  }
  // No canonical holder: the lowest tmdbId, in either order.
  for (const order of [
    [{ tmdbId: 300, plexRatingKey: "k3" }, { tmdbId: 50, plexRatingKey: "k4" }],
    [{ tmdbId: 50, plexRatingKey: "k4" }, { tmdbId: 300, plexRatingKey: "k3" }],
  ]) {
    plexLibRows = order;
    assert.equal(await resolveShowTmdbId("plex", "k9", ""), 50);
  }
  assert.deepEqual(plexLibCalls[0].select, { tmdbId: true, plexRatingKey: true }, "the pick needs the canonical column");
});

test("resolveShowTmdbId: a named instance's lookup carries ITS serverInstance in the where — ratingKeys are server-local integers, so an unscoped lookup can hit another server's show", async () => {
  plexLibRow = { tmdbId: 4589 };
  assert.equal(await resolveShowTmdbId("plex", "42", "remote"), 4589);
  assert.deepEqual(
    plexLibCalls[0].where,
    { mediaType: "TV", serverInstance: "remote", OR: [{ plexRatingKey: "42" }, { plexRatingKeys: { has: "42" } }] },
    "dropping the serverInstance term would attribute the remote server's episode watches to whichever instance's show holds ratingKey 42 in the cache",
  );
});

test("resolveShowTmdbId: jellyfin keys map via JellyfinLibraryItem, serverInstance-scoped for consistency, and never touch the Plex table", async () => {
  jellyfinLibRow = { tmdbId: 66732 };
  assert.equal(await resolveShowTmdbId("jellyfin", "jf-item-1", ""), 66732);
  assert.equal(jellyfinLibCalls.length, 1);
  // guardrail 37: the key is matched against BOTH id columns. A show in two
  // libraries has an item id per copy and only one can be the stored
  // `jellyfinItemId`, so a watch filed under the other copy resolved to nobody
  // and its history attributed to no account. The legacy `jellyfinItemId` branch
  // has to stay alongside `jellyfinItemIds` — rows written before that column
  // existed carry `[]` until a full sync rewrites them.
  assert.deepEqual(jellyfinLibCalls[0].where, {
    mediaType: "TV",
    serverInstance: "",
    OR: [{ jellyfinItemId: "jf-item-1" }, { jellyfinItemIds: { has: "jf-item-1" } }],
  });
  assert.equal(plexLibCalls.length, 0);
});

test("resolveShowTmdbId: two Jellyfin rows holding one item id resolve to the CANONICAL holder, else the lowest tmdbId, whatever order they arrive in", async () => {
  // A recentOnly sync is insert-only and keyed by tmdbId, so a show re-identified
  // on the server gets a second row carrying the same item id until the next full
  // sync. Following arrival order persisted whichever row Postgres returned first.
  for (const order of [
    [{ tmdbId: 100, jellyfinItemId: "jf-a" }, { tmdbId: 200, jellyfinItemId: "jf-b" }],
    [{ tmdbId: 200, jellyfinItemId: "jf-b" }, { tmdbId: 100, jellyfinItemId: "jf-a" }],
  ]) {
    jellyfinLibRows = order;
    assert.equal(await resolveShowTmdbId("jellyfin", "jf-b", ""), 200, "the canonical holder owns the id");
  }
  for (const order of [
    [{ tmdbId: 300, jellyfinItemId: "jf-c" }, { tmdbId: 50, jellyfinItemId: "jf-d" }],
    [{ tmdbId: 50, jellyfinItemId: "jf-d" }, { tmdbId: 300, jellyfinItemId: "jf-c" }],
  ]) {
    jellyfinLibRows = order;
    assert.equal(await resolveShowTmdbId("jellyfin", "jf-z", ""), 50, "no canonical holder: the lowest tmdbId");
  }
  assert.deepEqual(jellyfinLibCalls[0].select, { tmdbId: true, jellyfinItemId: true }, "the pick needs the canonical column");
});

// ═══ resolveMediaServerUser ═════════════════════════════════════════════════

test("MediaServerMismatchError: a real Error subclass carrying the (source, sourceUserId) identity", () => {
  const err = new MediaServerMismatchError("plex", "u-9");
  assert.ok(err instanceof Error);
  assert.equal(err.name, "MediaServerMismatchError");
  assert.equal(err.source, "plex");
  assert.equal(err.sourceUserId, "u-9");
  assert.match(err.message, /plex:u-9 bound to a different server/);
});

test("resolveMediaServerUser: minimal upsert — advisory lock in namespace 2020 with a 31-bit key, subject lookup only (no email), row read carries the manual-link pin", async () => {
  const id = await resolveMediaServerUser({ source: "plex", serverInstance: "", sourceUserId: "u-1", username: "alice" });
  assert.equal(id, "msu-row-1");
  // maxWait is explicit and load-bearing: the default (2s) is short against a
  // pool of 5, so while a library-sized write held a connection this resolve
  // failed outright with "Unable to start a transaction in the given time" and
  // the 5s poller dropped that tick — and the poller is the sole writer of
  // Jellyfin play history (guardrail 19), so a session ENDING inside such a
  // window was lost. Waiting is safe: the poll loop is serial.
  assert.deepEqual(txOptions, { timeout: 15_000, maxWait: 10_000 });

  // Advisory lock: pg_advisory_xact_lock(int, int) — the key MUST be masked
  // into the signed-int32 positive range or Postgres rejects the overload.
  assert.equal(lockSqls.length, 1);
  const m = lockSqls[0].match(/^SELECT pg_advisory_xact_lock\(2020, (\d+)\)$/);
  assert.ok(m, `unexpected lock statement: ${lockSqls[0]}`);
  const key = Number(m![1]);
  assert.ok(Number.isInteger(key) && key >= 0 && key <= 0x7fffffff, `lock key out of int32 range: ${key}`);

  // Deterministic per (source, sourceUserId); distinct identities get distinct keys.
  await resolveMediaServerUser({ source: "plex", serverInstance: "", sourceUserId: "u-1", username: "alice" });
  await resolveMediaServerUser({ source: "plex", serverInstance: "", sourceUserId: "u-2", username: "bob" });
  const keys = lockSqls.map((s) => Number(s.match(/\((\d+), (\d+)\)/)![2]));
  assert.equal(keys[0], keys[1]);
  assert.notEqual(keys[0], keys[2]);

  // Three calls for the three resolves above: the subject lookup ALWAYS runs (it
  // is the authoritative link), the email fallback only when an email exists.
  assert.equal(userFindCalls.length, 3);
  assert.ok(userFindCalls.every((c) => "plexUserId" in c.where), "no email → subject lookup only");
  // The existing-row read is UNCONDITIONAL (once per resolve): it carries
  // `manualUserLink`, which every upsert needs so an admin's hand-set binding
  // survives. The server-binding CHECK inside it is what stays gated on a
  // supplied machineId — with none offered here, nothing is refused.
  assert.equal(msuFindCalls.length, 3);
  assert.deepEqual(msuFindCalls[0], {
    where: { source_serverInstance_sourceUserId: { source: "plex", serverInstance: "", sourceUserId: "u-1" } },
    select: { id: true, serverMachineId: true, manualUserLink: true },
  });
  assert.deepEqual(msuUpserts[0].where, { source_serverInstance_sourceUserId: { source: "plex", serverInstance: "", sourceUserId: "u-1" } });
  // Exact create/update shapes: deepEqual pins key ABSENCE too — no
  // isServerAdmin key may appear when the caller didn't send one.
  assert.deepEqual(msuUpserts[0].create, {
    source: "plex",
    serverInstance: "",
    sourceUserId: "u-1",
    username: "alice",
    email: null,
    thumbUrl: null,
    userId: null,
    serverMachineId: null,
  });
  assert.deepEqual(msuUpserts[0].update, { username: "alice" });
});

test("resolveMediaServerUser: emails are normalized once and used for BOTH the User lookup and the stored column; an active same-server user links", async () => {
  userRow = { id: "user-7", mediaServer: "PLEX", deactivatedAt: null }; // case-insensitive server match
  await resolveMediaServerUser({
    source: "plex",
    serverInstance: "",
    sourceUserId: "u-2",
    username: "Bob",
    email: "  Bob@Example.COM ",
    thumbUrl: "https://plex.tv/thumb.png",
  });
  // Subject lookup first (no account bound to "u-2"), then the email fallback.
  assert.equal(userFindCalls.length, 2);
  assert.deepEqual(userFindCalls[0].where, { plexUserId: "u-2" });
  assert.deepEqual(userFindCalls[1].where, { email: "bob@example.com" }); // NFKC+lowercase+trim
  assert.deepEqual(msuUpserts[0].create, {
    source: "plex",
    serverInstance: "",
    sourceUserId: "u-2",
    username: "Bob",
    email: "bob@example.com", // normalized copy is what round-trips later lookups
    thumbUrl: "https://plex.tv/thumb.png",
    userId: "user-7",
    serverMachineId: null,
  });
  // The binding is never in the upsert's update: an existing row is bound by
  // a conditional update that re-checks manualUserLink at write time.
  assert.deepEqual(msuUpserts[0].update, {
    username: "Bob",
    email: "bob@example.com",
    thumbUrl: "https://plex.tv/thumb.png",
  });
});

test("resolveMediaServerUser: a DISABLED account still gets linked — its watch history keeps flowing", async () => {
  // Account removal disables rather than scrubs (src/lib/account-lifecycle.ts),
  // and the person behind a disabled account usually keeps watching on the media
  // server. Refusing the link here orphaned their MediaServerUser row, so every
  // watch from that moment on stopped being attributed to them — blanking both
  // the admin per-user views and getMyWatchHistory, permanently, even after an
  // admin re-enabled the account. A PURGED account is excluded by construction
  // instead: its email becomes deleted-<id>@deleted.invalid, which no media
  // server will ever report.
  userRow = { id: "user-8", mediaServer: null, deactivatedAt: new Date("2026-01-01T00:00:00.000Z") };
  await resolveMediaServerUser({ source: "plex", serverInstance: "", sourceUserId: "u-3", username: "carol", email: "carol@example.com" });
  assert.equal(msuUpserts[0].create.userId, "user-8");
});

// A MANAGE_USERS delegate chooses the email and password of an account it
// creates, so an email match would hand it the watch history of whoever later
// joins the media server under that address (guardrail 34d).
test("resolveMediaServerUser: an account a delegate created is NEVER linked by email — on a new identity or an existing one", async () => {
  userRow = { id: "user-puppet", mediaServer: null, deactivatedAt: null, createdByDelegate: true };
  await resolveMediaServerUser({ source: "plex", serverInstance: "", sourceUserId: "u-new", username: "friend", email: "future-friend@example.com" });
  // The email lookup asks for the marker, and the identity stays unlinked.
  assert.deepEqual(userFindCalls[1].where, { email: "future-friend@example.com" });
  assert.deepEqual((userFindCalls[1] as { select?: unknown }).select, { id: true, mediaServer: true, createdByDelegate: true });
  assert.equal(msuUpserts[0].create.userId, null);
  assert.equal("userId" in msuUpserts[0].update, false, "an existing row is not re-bound either");

  // Jellyfin, with the account pinned to that provider: still refused.
  userRow = { id: "user-puppet", mediaServer: "jellyfin", deactivatedAt: null, createdByDelegate: true };
  await resolveMediaServerUser({ source: "jellyfin", serverInstance: "", sourceUserId: "jf-new", username: "friend", email: "future-friend@example.com" });
  assert.equal(msuUpserts[1].create.userId, null);

  // The same account created by an ADMIN (no marker) links as before.
  userRow = { id: "user-real", mediaServer: null, deactivatedAt: null, createdByDelegate: false };
  await resolveMediaServerUser({ source: "plex", serverInstance: "", sourceUserId: "u-new-2", username: "friend", email: "future-friend@example.com" });
  assert.equal(msuUpserts[2].create.userId, "user-real");
});

test("resolveMediaServerUser: the provider subject still links a delegate-created account — only the email match is closed", async () => {
  userBySub = { id: "user-puppet" };
  userRow = { id: "user-puppet", mediaServer: null, deactivatedAt: null, createdByDelegate: true };
  await resolveMediaServerUser({ source: "plex", serverInstance: "", sourceUserId: "u-own", username: "owner", email: "owner@example.com" });
  assert.equal(msuUpserts[0].create.userId, "user-puppet");
});

test("resolveMediaServerUser: the provider SUBJECT id links a user with no email on either side", async () => {
  // The linkage hole email-only matching left open: a Jellyfin account needs no
  // email at all, and a Jellyfin-provisioned Summonarr row carries the synthetic
  // jellyfin-<id>@jellyfin.local login address that no media server will ever
  // report. Both sides null ⇒ the old code skipped the lookup entirely and the
  // user's watches were never attributed to anyone. sourceUserId IS the value
  // sign-in pinned to User.jellyfinUserId, so it links them exactly.
  userBySub = { id: "user-sub" };
  await resolveMediaServerUser({ source: "jellyfin", serverInstance: "", sourceUserId: "jf-uuid-1", username: "erin" });
  assert.deepEqual(userFindCalls[0].where, { jellyfinUserId: "jf-uuid-1" });
  assert.equal(userFindCalls.length, 1, "a subject hit must short-circuit the email fallback");
  assert.equal(msuUpserts[0].create.userId, "user-sub");
});

test("resolveMediaServerUser: the subject id WINS over a conflicting email match", async () => {
  // Email is user-changeable on both sides and can collide; the provider subject
  // is unique and written only by that provider's sign-in. When they disagree,
  // the subject is the identity.
  userBySub = { id: "user-correct" };
  userRow = { id: "user-stale-email-owner", mediaServer: null, deactivatedAt: null };
  await resolveMediaServerUser({
    source: "plex",
    serverInstance: "",
    sourceUserId: "plex-acct-9",
    username: "frank",
    email: "shared@example.com",
  });
  assert.equal(msuUpserts[0].create.userId, "user-correct");
});

test("resolveMediaServerUser: a PURGED account can't be relinked by either key", async () => {
  // Purge nulls plexUserId/jellyfinUserId AND rewrites the email to
  // deleted-<id>@deleted.invalid, so both branches miss by construction — the
  // new subject path must not reopen the door a purge is meant to close.
  userBySub = null; // the subject columns were nulled
  userRow = null; // and no media server reports a .invalid address
  await resolveMediaServerUser({
    source: "plex",
    serverInstance: "",
    sourceUserId: "plex-acct-purged",
    username: "gone",
    email: "real@example.com",
  });
  assert.equal(msuUpserts[0].create.userId, null);
  assert.ok(!("userId" in msuUpserts[0].update));
});

test("resolveMediaServerUser: an admin's MANUAL link is never overwritten by automatic resolution", async () => {
  // The pin is what makes the manual link/unlink admin action usable at all:
  // this resolver runs every 5s, so an unpinned correction would be undone
  // within seconds of the admin making it.
  msuExisting = { id: "row-manual", serverMachineId: null, manualUserLink: true };
  userBySub = { id: "user-auto-would-pick" };
  await resolveMediaServerUser({
    source: "plex",
    serverInstance: "",
    sourceUserId: "plex-acct-manual",
    username: "hank",
    email: "hank@example.com",
  });
  assert.ok(!("userId" in msuUpserts[0].update), "a pinned row's binding must not be rewritten");
});

test("resolveMediaServerUser: other-server accounts are NEVER linked", async () => {
  // A user pinned to jellyfin must not be linked by a plex identity with the same email.
  userRow = { id: "user-9", mediaServer: "jellyfin", deactivatedAt: null };
  await resolveMediaServerUser({ source: "plex", serverInstance: "", sourceUserId: "u-4", username: "dave", email: "dave@example.com" });
  assert.equal(msuUpserts[0].create.userId, null);
  assert.ok(!("userId" in msuUpserts[0].update));
});

test("resolveMediaServerUser: a serverMachineId mismatch throws MediaServerMismatchError before any upsert; first-seen and matching machineIds proceed", async () => {
  msuExisting = { id: "row-1", serverMachineId: "machine-A" };
  await assert.rejects(
    resolveMediaServerUser({
      source: "plex",
      serverInstance: "",
      sourceUserId: "u-5",
      username: "eve",
      serverMachineId: "machine-B",
    }),
    (err: unknown) => {
      assert.ok(err instanceof MediaServerMismatchError);
      assert.equal(err.source, "plex");
      assert.equal(err.sourceUserId, "u-5");
      return true;
    },
  );
  assert.equal(msuUpserts.length, 0); // the hijack attempt never reaches the write
  assert.ok(
    warns.some((w) => w.includes("[play-history] refusing MediaServerUser upsert")),
    "the refusal must warn with the [play-history] scope",
  );

  // A row that never recorded a machineId accepts the first one offered…
  msuExisting = { id: "row-1", serverMachineId: null };
  await resolveMediaServerUser({ source: "plex", serverInstance: "", sourceUserId: "u-5", username: "eve", serverMachineId: "machine-B" });
  assert.equal(msuUpserts[0].create.serverMachineId, "machine-B");
  assert.equal(msuUpserts[0].update.serverMachineId, "machine-B");
  // …and the same machineId keeps working.
  msuExisting = { id: "row-1", serverMachineId: "machine-B" };
  await resolveMediaServerUser({ source: "plex", serverInstance: "", sourceUserId: "u-5", username: "eve", serverMachineId: "machine-B" });
  assert.equal(msuUpserts.length, 2);
});

test("resolveMediaServerUser: isServerAdmin is set-only — create records false, but an update may only ever promote to true", async () => {
  await resolveMediaServerUser({ source: "plex", serverInstance: "", sourceUserId: "u-6", username: "frank", isServerAdmin: false });
  assert.equal(msuUpserts[0].create.isServerAdmin, false);
  assert.ok(
    !("isServerAdmin" in msuUpserts[0].update),
    "false must NEVER demote an existing admin row (token rotation / fresh-client transients)",
  );

  await resolveMediaServerUser({ source: "plex", serverInstance: "", sourceUserId: "u-6", username: "frank", isServerAdmin: true });
  assert.equal(msuUpserts[1].create.isServerAdmin, true);
  assert.equal(msuUpserts[1].update.isServerAdmin, true);
});

// ═══ recordCompletedSession ═════════════════════════════════════════════════

test("recordCompletedSession: writes the full PlayHistory row via createMany({skipDuplicates}) keyed sessionKey:startedAt, then CAS-deletes the ActiveSession (guardrail 19)", async () => {
  setSettings({}); // watched threshold default 80
  tmdbCacheRow = { data: JSON.stringify({ posterPath: "/fc.jpg" }) };
  const session = makeSession(); // 2 000 000 ms played of 2 400 000 ms → 83.3%
  await recordCompletedSession(session, { skipSSE: true });

  assert.equal(historyCreates.length, 1);
  assert.equal(historyCreates[0].skipDuplicates, true); // INSERT … ON CONFLICT DO NOTHING — the whole dedup story
  assert.equal(historyCreates[0].data.length, 1);
  assert.deepEqual(historyCreates[0].data[0], {
    source: "plex",
    serverInstance: "", // stamped from the ActiveSession row (multi-server attribution)
    startedAt: session.startedAt,
    stoppedAt: session.lastSeenAt, // lastSeenAt > startedAt → it is the stop anchor
    duration: 2400,
    playDuration: 2000,
    pausedDuration: 400, // 40 min wall − 33:20 played
    watched: true, // 83.3% ≥ 80
    completed: false, // 83.3% < 95
    mediaServerUserId: "msu-1",
    tmdbId: 550,
    mediaType: "MOVIE",
    title: "Fight Club",
    year: "1999",
    posterPath: "/fc.jpg", // resolved from TmdbCache, raw path
    seasonNumber: null,
    episodeNumber: null,
    episodeTitle: null,
    sourceSessionId: "key-1:2026-07-01T20:00:00.000Z", // sessionKey + startedAt — unique per watch instance
    sourceItemId: "item-1",
    sourceShowId: null,
    platform: "Roku",
    player: "Plex for Roku",
    device: "Roku Ultra",
    ipAddress: "192.168.1.50",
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
    referenceId: null,
  });
  assert.equal(tmdbCacheFindCalls[0].where.key, "movie:550:details");

  // The delete is a CAS on the lastSeenAt the caller read — never a blind id delete.
  assert.equal(activeSessionDeletes.length, 1);
  assert.deepEqual(activeSessionDeletes[0].where, { id: "plex:key-1", lastSeenAt: session.lastSeenAt });
});

test("recordCompletedSession: a named-instance session's watch lands with ITS serverInstance stamped — multi-server history attribution", async () => {
  setSettings({});
  // The ActiveSession row carries serverInstance from create (both pollers and
  // the SSE writer stamp it); the finalize must copy it through, or every
  // named-instance watch collapses onto serverInstance:"" — mis-attributed to
  // the default server AND sharing its dedup namespace, where the unique key
  // [source, serverInstance, sourceSessionId] would let an identical raw
  // sessionKey:startedAt pair from another server silently swallow this row.
  const session = makeSession({ id: "plex:remote:key-1", serverInstance: "remote" });
  await recordCompletedSession(session, { skipSSE: true });
  assert.equal(historyCreates.length, 1);
  assert.equal(historyCreates[0].data[0].serverInstance, "remote", "the history row records which server the watch happened on");
  // The dedup key itself stays the bare sessionKey:startedAt — the instance
  // lives in its own column, not smuggled into the key.
  assert.equal(historyCreates[0].data[0].sourceSessionId, "key-1:2026-07-01T20:00:00.000Z");
  assert.deepEqual(activeSessionDeletes[0].where, { id: "plex:remote:key-1", lastSeenAt: session.lastSeenAt });
});

test("recordCompletedSession: a session mediaType outside MOVIE/TV is stored as null, never cast onto the history enum", async () => {
  setSettings({});
  for (const raw of ["music", "movie", "PHOTO"]) {
    historyCreates.length = 0;
    await recordCompletedSession(makeSession({ mediaType: raw }), { skipSSE: true });
    assert.equal(historyCreates.length, 1);
    assert.equal(historyCreates[0].data[0].mediaType, null, `${raw} is not a MediaType`);
  }
  historyCreates.length = 0;
  await recordCompletedSession(makeSession({ mediaType: "TV" }), { skipSSE: true });
  assert.equal(historyCreates[0].data[0].mediaType, "TV");
});

test("recordCompletedSession: sub-90s watches are dropped with no history row — but STILL CAS-delete the ActiveSession; 90s exactly is kept", async () => {
  setSettings({});
  const short = makeSession({
    playtimeMs: 89_999n, // floors to 89s < MIN_PLAY_DURATION_S
    progressMs: 0n,
    lastSeenAt: new Date(BASE_STARTED_AT.getTime() + 89_999),
  });
  await recordCompletedSession(short, { skipSSE: true });
  assert.equal(historyCreates.length, 0);
  assert.equal(historyFindFirstCalls.length, 0); // dropped before any downstream lookup
  assert.equal(tmdbCacheFindCalls.length, 0);
  assert.deepEqual(activeSessionDeletes[0].where, { id: short.id, lastSeenAt: short.lastSeenAt });

  const exact = makeSession({
    playtimeMs: 90_000n,
    progressMs: 0n,
    lastSeenAt: new Date(BASE_STARTED_AT.getTime() + 90_000),
  });
  await recordCompletedSession(exact, { skipSSE: true });
  assert.equal(historyCreates.length, 1);
  assert.equal(historyCreates[0].data[0].playDuration, 90);
  assert.equal(historyCreates[0].data[0].watched, false); // 90s of a 40-min file
});

test("recordCompletedSession: a seek-to-credits quit is completed (playhead) but NOT watched (wall-clock-capped play time)", async () => {
  setSettings({});
  // 5 minutes of wall time, then a seek to 4s-from-end and quit. progressMs is a
  // POSITION, not elapsed time — the fallback must not credit 2h of watching.
  const session = makeSession({
    durationMs: 7_200_000n,
    progressMs: 7_195_000n, // within the 10s end-of-file window → clamps to full duration
    playtimeMs: 0n,
    lastSeenAt: new Date(BASE_STARTED_AT.getTime() + 300_000),
  });
  await recordCompletedSession(session, { skipSSE: true });
  const row = historyCreates[0].data[0];
  assert.equal(row.duration, 7200);
  assert.equal(row.playDuration, 300); // capped at the 5-min wall window
  assert.equal(row.pausedDuration, 0);
  assert.equal(row.watched, false); // 300s / 7200s ≪ 80%
  assert.equal(row.completed, true); // playhead reached the end (clamped ratio 1.0 ≥ 0.95)
});

test("recordCompletedSession: a RESUMED session's fallback counts playhead ADVANCE (progress − startProgressMs), not the absolute position", async () => {
  setSettings({});
  // Resume a 60-min file at 40:00, play 2 min, pause 8 min, quit. The absolute
  // playhead (42:00) capped only by the 10-min wall window used to book 10 min
  // of playDuration and ZERO pause — inflating watch time 5× and feeding the
  // inflated value into watched. The resume offset stamped at create makes the
  // fallback see the 2-min advance, so the accumulated playtimeMs governs.
  const session = makeSession({
    durationMs: 3_600_000n,
    startProgressMs: 2_400_000n, // resumed at 40:00
    progressMs: 2_520_000n, // quit at 42:00
    playtimeMs: 120_000n, // 2 min genuinely playing
    lastSeenAt: new Date(BASE_STARTED_AT.getTime() + 600_000), // 10 min of wall time
  });
  await recordCompletedSession(session, { skipSSE: true });
  const row = historyCreates[0].data[0];
  assert.equal(row.playDuration, 120, "play time is the 2-min advance, not the wall-capped absolute position");
  assert.equal(row.pausedDuration, 480, "the 8 paused minutes must not be erased by an inflated playDuration");
  assert.equal(row.watched, false);

  // Backward seek below the resume point: the delta clamps to 0 and playtimeMs
  // governs — never a negative contribution.
  const backward = makeSession({
    durationMs: 3_600_000n,
    startProgressMs: 2_400_000n,
    progressMs: 600_000n, // sought back to 10:00
    playtimeMs: 120_000n,
    lastSeenAt: new Date(BASE_STARTED_AT.getTime() + 600_000),
  });
  await recordCompletedSession(backward, { skipSSE: true });
  assert.equal(historyCreates[1].data[0].playDuration, 120);
});

test("recordCompletedSession: the 10s end-of-file clamp boundary — duration−10s snaps to a full watch, one ms further out does not", async () => {
  setSettings({ playHistoryWatchedThreshold: "100" }); // makes the clamp observable in `watched`
  const clamped = makeSession({
    durationMs: 3_600_000n,
    progressMs: 3_590_000n, // exactly duration − 10 000 → >= boundary → clamped
    playtimeMs: 0n,
    lastSeenAt: new Date(BASE_STARTED_AT.getTime() + 3_600_000),
  });
  await recordCompletedSession(clamped, { skipSSE: true });
  assert.equal(historyCreates[0].data[0].playDuration, 3600);
  assert.equal(historyCreates[0].data[0].watched, true); // clamped to 100% of the file
  assert.equal(historyCreates[0].data[0].completed, true);

  const unclamped = makeSession({
    durationMs: 3_600_000n,
    progressMs: 3_589_999n, // 10 001 ms from the end → NOT clamped
    playtimeMs: 0n,
    lastSeenAt: new Date(BASE_STARTED_AT.getTime() + 3_600_000),
  });
  await recordCompletedSession(unclamped, { skipSSE: true });
  assert.equal(historyCreates[1].data[0].playDuration, 3589); // floor of the raw playhead
  assert.equal(historyCreates[1].data[0].watched, false); // 99.72% < 100
  assert.equal(historyCreates[1].data[0].completed, true); // 0.997 ≥ 0.95 either way
});

test("recordCompletedSession: a credits marker moves the watched/completed goalposts to the content end; invalid markers fall back to file duration", async () => {
  setSettings({}); // threshold 80
  // 50 min of content + 5 min of credits: 40:50 played is 81.7% of the CONTENT
  // (watched) but only 74.2% of the credit-inclusive file (would not be).
  const creditsAware = makeSession({
    durationMs: 3_300_000n,
    creditsStartMs: 3_000_000,
    playtimeMs: 2_450_000n,
    progressMs: 2_450_000n,
    lastSeenAt: new Date(BASE_STARTED_AT.getTime() + 3_000_000),
  });
  await recordCompletedSession(creditsAware, { skipSSE: true });
  assert.equal(historyCreates[0].data[0].watched, true);
  assert.equal(historyCreates[0].data[0].completed, false); // 0.817 < 0.95
  assert.equal(historyCreates[0].data[0].creditsStartMs, 3_000_000); // marker stamped through

  // A marker beyond the file duration is bogus → the file duration governs.
  const bogusMarker = makeSession({
    durationMs: 3_300_000n,
    creditsStartMs: 3_400_000,
    playtimeMs: 2_450_000n,
    progressMs: 2_450_000n,
    lastSeenAt: new Date(BASE_STARTED_AT.getTime() + 3_000_000),
  });
  await recordCompletedSession(bogusMarker, { skipSSE: true });
  assert.equal(historyCreates[1].data[0].watched, false); // 74.2% < 80

  // Reaching the credits IS completion: playhead at creditsStart → ratio 1.0.
  const reachedCredits = makeSession({
    durationMs: 3_300_000n,
    creditsStartMs: 3_000_000,
    playtimeMs: 2_450_000n,
    progressMs: 3_000_000n,
    lastSeenAt: new Date(BASE_STARTED_AT.getTime() + 3_100_000),
  });
  await recordCompletedSession(reachedCredits, { skipSSE: true });
  assert.equal(historyCreates[2].data[0].completed, true);
  assert.equal(historyCreates[2].data[0].watched, true);
});

test("recordCompletedSession: opts.stoppedAt wins over lastSeenAt; a degenerate lastSeenAt<=startedAt falls back to now", async () => {
  setSettings({});
  const explicitStop = new Date(BASE_STARTED_AT.getTime() + 3_600_000);
  const session = makeSession({
    playtimeMs: 1_800_000n,
    progressMs: 0n,
    lastSeenAt: new Date(BASE_STARTED_AT.getTime() + 600_000),
  });
  await recordCompletedSession(session, { skipSSE: true, stoppedAt: explicitStop });
  assert.deepEqual(historyCreates[0].data[0].stoppedAt, explicitStop);
  assert.equal(historyCreates[0].data[0].pausedDuration, 3600 - 1800); // elapsed measured to the explicit stop

  // lastSeenAt === startedAt (a first-tick finalize): stoppedAt falls back to
  // the real wall clock. `new Date()` is NOT offset by this file's Date.now
  // stub, so bound it with real Dates.
  const degenerate = makeSession({
    playtimeMs: 120_000n,
    progressMs: 0n,
    lastSeenAt: BASE_STARTED_AT,
  });
  const before = new Date();
  await recordCompletedSession(degenerate, { skipSSE: true });
  const after = new Date();
  const stoppedAt = historyCreates[1].data[0].stoppedAt as Date;
  assert.ok(
    stoppedAt.getTime() >= before.getTime() && stoppedAt.getTime() <= after.getTime(),
    "fallback stoppedAt must be the moment of finalize",
  );
});

test("recordCompletedSession: resume-grouping chains onto the prior unwatched watch — root id first, then the shared referenceId; exact 7-day lookback query", async () => {
  setSettings({});
  const session = makeSession();
  priorPlayRow = { id: "prior-1", referenceId: null, watched: false }; // the prior row IS the chain root
  await recordCompletedSession(session, { skipSSE: true });
  assert.equal(historyCreates[0].data[0].referenceId, "prior-1");
  // `watched` is NOT a WHERE term: the rule is "chain only if the MOST RECENT
  // prior play was unwatched". Filtering it in SQL instead skips over a completed
  // watch to reach an older unwatched one, which merged a rewatch into a finished
  // chain. Fetch the latest row and decide in JS — hence watched in the select.
  assert.deepEqual(historyFindFirstCalls[0], {
    where: {
      source: "plex",
      sourceItemId: "item-1",
      mediaServerUserId: "msu-1",
      startedAt: {
        gte: new Date(session.lastSeenAt.getTime() - 7 * 24 * 60 * 60 * 1000), // stoppedAt − 7d
        lt: session.startedAt,
      },
    },
    orderBy: { startedAt: "desc" },
    select: { id: true, referenceId: true, watched: true },
  });

  // A prior row already inside a chain shares its root, not its own id.
  priorPlayRow = { id: "prior-2", referenceId: "chain-root", watched: false };
  await recordCompletedSession(makeSession(), { skipSSE: true });
  assert.equal(historyCreates[1].data[0].referenceId, "chain-root");

  // No sourceItemId → no lookup at all, root-less row.
  const lookupsSoFar = historyFindFirstCalls.length;
  await recordCompletedSession(makeSession({ sourceItemId: null }), { skipSSE: true });
  assert.equal(historyFindFirstCalls.length, lookupsSoFar);
  assert.equal(historyCreates[2].data[0].referenceId, null);
});

test("recordCompletedSession: a REWATCH starts its own chain — the most recent prior play being watched terminates the chain", async () => {
  setSettings({});
  // Mon: paused at 30min (unwatched) → Tue: finished (watched, chained to Mon) →
  // Sat: full rewatch. Saturday's most recent prior play is Tuesday's COMPLETED
  // row, so it must root its own chain rather than joining {Mon, Tue}. Otherwise
  // the grouped history view (which partitions on COALESCE(referenceId, id))
  // renders all three as one 3-segment viewing and the rewatch vanishes.
  priorPlayRow = { id: "tuesday-finish", referenceId: "monday-start", watched: true };
  await recordCompletedSession(makeSession(), { skipSSE: true });
  assert.equal(
    historyCreates[0].data[0].referenceId,
    null,
    "a rewatch after a completed watch must not inherit the finished chain's referenceId",
  );
});

test("recordCompletedSession: poster comes from the TmdbCache details blob (tv: key for TV), never the session's own posterPath; miss and malformed JSON degrade to null", async () => {
  setSettings({});
  tmdbCacheRow = { data: JSON.stringify({ posterPath: "/got.jpg" }) };
  const tv = makeSession({
    tmdbId: 1399,
    mediaType: "TV",
    seasonNumber: 1,
    episodeNumber: 1,
    episodeTitle: "Winter Is Coming",
    posterPath: "/stale-session-copy.jpg", // must be ignored for the history row
  });
  await recordCompletedSession(tv, { skipSSE: true });
  assert.equal(tmdbCacheFindCalls[0].where.key, "tv:1399:details");
  assert.equal(historyCreates[0].data[0].posterPath, "/got.jpg");

  tmdbCacheRow = { data: "{not json" };
  await recordCompletedSession(makeSession({ posterPath: "/stale.jpg" }), { skipSSE: true });
  assert.equal(historyCreates[1].data[0].posterPath, null); // parse failure swallowed

  const cacheCallsSoFar = tmdbCacheFindCalls.length;
  await recordCompletedSession(makeSession({ tmdbId: null }), { skipSSE: true });
  assert.equal(tmdbCacheFindCalls.length, cacheCallsSoFar); // no id → no lookup
  assert.equal(historyCreates[2].data[0].posterPath, null);
});

test("recordCompletedSession: poster/resume-lookup/cleanup failures all degrade — the history row still lands and the call resolves", async () => {
  setSettings({});
  tmdbCacheError = true;
  historyFindFirstError = true;
  activeSessionDeleteError = new Error("deleteMany down");
  await recordCompletedSession(makeSession(), { skipSSE: true }); // must not reject
  assert.equal(historyCreates.length, 1);
  assert.equal(historyCreates[0].data[0].posterPath, null);
  assert.equal(historyCreates[0].data[0].referenceId, null);
  assert.equal(activeSessionDeletes.length, 1); // attempted, failure swallowed
});

test("recordCompletedSession: skipSSE keeps batch callers silent; the default path emits history-updated then a fresh sessions snapshot", async () => {
  setSettings({});
  await recordCompletedSession(makeSession(), { skipSSE: true });
  assert.equal(sseEvents.length, 0);

  await recordCompletedSession(makeSession());
  assert.deepEqual(
    sseEvents.map((e) => e.type),
    ["activity:history-updated", "activity:sessions"],
  );
  // The snapshot reflects the (now empty) ActiveSession table — the instant
  // now-playing clear that motivated the second emit.
  assert.deepEqual(sseEvents[1].sessions, []);
});

test("recordCompletedSession: a watch recorded EARLY (stale cleanup while it still played) is extended by its longer final record, never shortened", async () => {
  setSettings({});
  historyCreateInserts = 0; // the key already holds a row: createMany skipped this one
  const session = makeSession(); // 2000 s played, watched (83% ≥ 80)
  await recordCompletedSession(session, { skipSSE: true });

  assert.equal(historyUpdateManyCalls.length, 1, "the skipped record refines the stored one");
  assert.deepEqual(historyUpdateManyCalls[0].where, {
    source: "plex",
    serverInstance: "",
    sourceSessionId: "key-1:2026-07-01T20:00:00.000Z",
    // A CAS: only a SHORTER stored record is replaced, so a concurrent finalize
    // can never shorten the row the other path wrote.
    playDuration: { lt: 2000 },
  });
  assert.deepEqual(historyUpdateManyCalls[0].data, {
    stoppedAt: session.lastSeenAt,
    duration: 2400,
    playDuration: 2000,
    pausedDuration: 400,
    watched: true,
    completed: false,
  });
  assert.equal(activeSessionDeletes.length, 1, "the ActiveSession CAS delete still runs");

  historyCreateInserts = null; // a fresh insert: nothing to refine
  await recordCompletedSession(makeSession(), { skipSSE: true });
  assert.equal(historyUpdateManyCalls.length, 1);
});

test("recordCompletedSession: lookup and cleanup failures are warned with the [play-history] scope, not swallowed silently", async () => {
  setSettings({});
  tmdbCacheError = true;
  historyFindFirstError = true;
  activeSessionDeleteError = new Error("deleteMany down");
  await recordCompletedSession(makeSession(), { skipSSE: true });
  assert.equal(historyCreates.length, 1, "the play still records");
  assert.ok(warns.some((w) => w.startsWith("[play-history] poster lookup failed for movie:550:details")), warns.join("\n"));
  assert.ok(warns.some((w) => w.startsWith("[play-history] resume-group lookup failed for plex:key-1")));
  assert.ok(warns.some((w) => w.startsWith("[play-history] could not remove finalized session plex:key-1")));

  // The sub-90s drop's delete warns the same way.
  warns.length = 0;
  await recordCompletedSession(makeSession({ playtimeMs: 1_000n, progressMs: 1_000n }), { skipSSE: true });
  assert.ok(warns.some((w) => w.startsWith("[play-history] could not remove finalized session plex:key-1")));
});

test("recordCompletedSession: a failed sessions snapshot after the record resolves anyway — the play is recorded, so the SSE stop path must not read it as a failed finalize", async () => {
  setSettings({});
  snapshotReadError = new Error("snapshot read failed");
  await recordCompletedSession(makeSession()); // must not reject
  assert.equal(historyCreates.length, 1);
  assert.deepEqual(sseEvents.map((e) => e.type), ["activity:history-updated"], "no snapshot could be built");
  assert.ok(warns.some((w) => w.startsWith("[play-history] sessions snapshot after a finalize failed")));
});

test("recordCompletedSession: a mediaType outside the enum records as null instead of failing the insert and losing the watch", async () => {
  setSettings({});
  await recordCompletedSession(makeSession({ mediaType: "music", tmdbId: null }), { skipSSE: true });
  assert.equal(historyCreates[0].data[0].mediaType, null);
  await recordCompletedSession(makeSession({ mediaType: "TV" }), { skipSSE: true });
  assert.equal(historyCreates[1].data[0].mediaType, "TV");
});

test("settings getters: invalidatePlayHistorySettings makes the next getter re-read at once instead of serving the 15s cache", async () => {
  setSettings({ playHistoryEnabled: "false" });
  assert.equal(await isPlayHistoryEnabled(), false);
  const reads = settingFindManyCalls;
  settingsRows = { playHistoryEnabled: "true" }; // saved — the clock has NOT moved
  assert.equal(await isPlayHistoryEnabled(), false, "control: still inside the TTL, the cached value is served");
  invalidatePlayHistorySettings();
  assert.equal(await isPlayHistoryEnabled(), true);
  assert.equal(settingFindManyCalls, reads + 1);
});

test("settings getters: the cache is process-wide — another chunk's getter is served by it, and one invalidation reaches both (guardrail 27a)", async () => {
  setSettings({ playHistoryWatchedThreshold: "70" });
  assert.equal(await getWatchedThreshold(), 70);
  const reads = settingFindManyCalls;
  const specifier = "../src/lib/play-history-settings.ts?chunk=settings";
  const otherChunk: typeof import("../src/lib/play-history-settings.ts") = await import(specifier);
  assert.notEqual(otherChunk.getWatchedThreshold, getWatchedThreshold, "a distinct module instance");
  assert.equal(await otherChunk.getWatchedThreshold(), 70);
  assert.equal(settingFindManyCalls, reads, "served from the one cache, no second read");

  settingsRows = { playHistoryWatchedThreshold: "60" };
  otherChunk.invalidatePlayHistorySettings();
  assert.equal(await getWatchedThreshold(), 60, "the other chunk's invalidation reached this one");
});

// ═══ reanchorActiveSessionsOnBoot (guardrail 21) ════════════════════════════
// ORDER-DEPENDENT PAIR: the once-guard is module-global for the process, so
// the failure case must run FIRST (a failure releases the memo; a success
// pins it for good).

test("reanchorActiveSessionsOnBoot: a failed updateMany resolves anyway, warns with scope, and releases the memo for a retry", async () => {
  activeSessionUpdateManyError = new Error("db unavailable at boot");
  await reanchorActiveSessionsOnBoot(); // must not reject
  assert.equal(activeSessionUpdateManyCalls.length, 1);
  assert.ok(
    warns.some((w) => w.includes("[play-history] boot re-anchor of ActiveSession.lastSeenAt failed")),
    "the failure must warn with the [play-history] scope",
  );
});

test("reanchorActiveSessionsOnBoot: concurrent boot callers share ONE updateMany, and later calls are no-ops for the process lifetime", async () => {
  await Promise.all([reanchorActiveSessionsOnBoot(), reanchorActiveSessionsOnBoot()]);
  assert.equal(activeSessionUpdateManyCalls.length, 1); // the SSE bootstrap / poller race collapses to one write
  assert.ok(activeSessionUpdateManyCalls[0].data.lastSeenAt instanceof Date);

  await reanchorActiveSessionsOnBoot();
  assert.equal(activeSessionUpdateManyCalls.length, 1); // once per process — restart is the reset
  assert.equal(warns.length, 0);
});

// Guardrail 27a: play-history.ts is compiled into the boot chunk (via
// plex-events) and the poller's route chunk. A per-chunk memo let the other
// chunk's first call — an SSE manager first connecting hours after boot —
// re-stamp every row mid-day. A cache-busted second import is the unit-test
// analogue of that second chunk (the session-revocation.test pattern).
test("reanchorActiveSessionsOnBoot: the once-guard is process-wide — another chunk's first call after the re-anchor writes nothing", async () => {
  // The module that holds the memo (play-history.ts only re-exports it).
  const specifier = "../src/lib/play-history-record.ts?chunk=boot";
  const otherChunk: typeof import("../src/lib/play-history-record.ts") = await import(specifier);
  assert.notEqual(otherChunk.reanchorActiveSessionsOnBoot, reanchorActiveSessionsOnBoot, "a distinct module instance");
  assert.equal(await otherChunk.reanchorActiveSessionsOnBoot(), true);
  assert.equal(activeSessionUpdateManyCalls.length, 0, "the process already re-anchored (previous test): no second write from another chunk");
});

// ═══ purgeOldHistory ════════════════════════════════════════════════════════

test("purgeOldHistory: unset, zero, and negative retention are a no-op that never issues a delete", async () => {
  setSettings({});
  assert.equal(await purgeOldHistory(), 0);
  setSettings({ playHistoryRetentionDays: "0" });
  assert.equal(await purgeOldHistory(), 0);
  setSettings({ playHistoryRetentionDays: "-5" });
  assert.equal(await purgeOldHistory(), 0);
  assert.equal(historyDeleteManyCalls.length, 0);
});

test("purgeOldHistory: a configured retention deletes rows older than now−N days and reports the count", async () => {
  setSettings({ playHistoryRetentionDays: "30" });
  historyDeleteCount = 42;
  const callClock = Date.now(); // the same (offset) clock purgeOldHistory reads
  assert.equal(await purgeOldHistory(), 42);
  assert.equal(historyDeleteManyCalls.length, 1);
  const lt = historyDeleteManyCalls[0].where.startedAt.lt;
  assert.ok(lt instanceof Date);
  assert.ok(
    Math.abs(lt.getTime() - (callClock - 30 * 24 * 60 * 60 * 1000)) < 2_000,
    "cutoff must be 30 days before the moment of the call",
  );
});

test("purgeOldHistory: the cutoff is getRetentionCutoff's — the purge and the never-watched window share one definition", async () => {
  setSettings({ playHistoryRetentionDays: "45" });
  const before = await getRetentionCutoff(new Date(Date.now()));
  await purgeOldHistory();
  const after = await getRetentionCutoff(new Date(Date.now()));
  const lt = historyDeleteManyCalls[0].where.startedAt.lt;
  assert.ok(before && after, "a configured retention has a cutoff");
  assert.ok(
    lt.getTime() >= before.getTime() && lt.getTime() <= after.getTime(),
    "the purge must delete before exactly the moment the never-watched window may open from (guardrail 14d)",
  );
});

test("purgeOldHistory: deletes in bounded batches until a short one, each delete re-checking the cutoff", async () => {
  setSettings({ playHistoryRetentionDays: "30" });
  const ids = (n: number, tag: string) => Array.from({ length: n }, (_, i) => ({ id: `${tag}-${i}` }));
  historyPurgeBatches = [ids(PURGE_BATCH_SIZE, "a"), ids(PURGE_BATCH_SIZE, "b"), ids(3, "c")];
  assert.equal(await purgeOldHistory(), PURGE_BATCH_SIZE * 2 + 3);
  assert.equal(historyPurgeReads.length, 3, "a short batch ends the run");
  assert.ok(historyPurgeReads.every((r) => r.take === PURGE_BATCH_SIZE));
  assert.equal(historyDeleteManyCalls.length, 3);
  const cutoff = historyPurgeReads[0].where.startedAt.lt;
  for (const call of historyDeleteManyCalls) {
    assert.equal(call.where.startedAt.lt, cutoff, "a row can only go for being past the cutoff");
    assert.ok(call.where.id && call.where.id.in.length <= PURGE_BATCH_SIZE);
  }
  assert.deepEqual(historyDeleteManyCalls[2].where.id?.in, ["c-0", "c-1", "c-2"]);
});

test("purgeOldHistory: one call stops at its batch budget; the next run finishes the backlog", async () => {
  setSettings({ playHistoryRetentionDays: "30" });
  const full = Array.from({ length: PURGE_BATCH_SIZE }, (_, i) => ({ id: `r-${i}` }));
  historyPurgeBatches = Array.from({ length: PURGE_MAX_BATCHES + 5 }, () => full);
  assert.equal(await purgeOldHistory(), PURGE_BATCH_SIZE * PURGE_MAX_BATCHES);
  assert.equal(historyDeleteManyCalls.length, PURGE_MAX_BATCHES);
});

test("purgeOldHistory: a purge that deleted rows clears the memoized aggregates; one that deleted nothing leaves them", async () => {
  setSettings({ playHistoryRetentionDays: "30" });
  historyPurgeBatches = [[]];
  const before = currentActivityGeneration();
  assert.equal(await purgeOldHistory(), 0);
  assert.equal(currentActivityGeneration(), before, "nothing deleted, nothing to invalidate");

  historyPurgeBatches = [[{ id: "old-1" }, { id: "old-2" }]];
  assert.equal(await purgeOldHistory(), 2);
  assert.ok(currentActivityGeneration() > before, "the stats computed over the deleted rows are dropped");
});

// ═══ cleanupStaleSessions ═══════════════════════════════════════════════════

test("cleanupStaleSessions: every stale row is finalized with at most STALE_FINALIZE_CONCURRENCY in flight, and the batch emits ONE history SSE", async () => {
  // A media-server outage of 30+ minutes ages every active session into one
  // batch; an unbounded fan-out ran all of them against the max:5 pool at once.
  staleSessionRows = Array.from({ length: 10 }, (_, i) =>
    makeSession({ id: `plex:stale-${i}`, sessionKey: `stale-${i}`, tmdbId: null, sourceItemId: null }),
  );
  historyCreateYield = true;
  try {
    await cleanupStaleSessions(30);
  } finally {
    historyCreateYield = false;
  }
  assert.equal(historyCreates.length, 10, "every stale row is still recorded");
  assert.ok(historyCreateMaxInFlight >= 1);
  assert.ok(
    historyCreateMaxInFlight <= STALE_FINALIZE_CONCURRENCY,
    `at most ${STALE_FINALIZE_CONCURRENCY} finalizes may run at once, saw ${historyCreateMaxInFlight}`,
  );
  assert.equal(sseEvents.filter((e) => e.type === "activity:history-updated").length, 1, "one batched SSE, not one per session");
});

test("cleanupStaleSessions: a batch of plays too short to record fires no history refresh", async () => {
  staleSessionRows = Array.from({ length: 3 }, (_, i) =>
    makeSession({
      id: `plex:short-${i}`, sessionKey: `short-${i}`, tmdbId: null, sourceItemId: null,
      playtimeMs: 1_000n, progressMs: 0n, lastSeenAt: new Date(BASE_STARTED_AT.getTime() + 1_000),
    }),
  );
  await cleanupStaleSessions(30);
  assert.equal(historyCreates.length, 0, "nothing long enough to record");
  assert.equal(activeSessionDeletes.length, 3, "every short row is still removed");
  assert.equal(sseEvents.filter((e) => e.type === "activity:history-updated").length, 0, "no history row, no refetch");
});

test("recordCompletedSession: a play too short to record still pushes a sessions snapshot once its row is gone, and no history refresh", async () => {
  setSettings({});
  const short = makeSession({
    playtimeMs: 1_000n,
    progressMs: 0n,
    lastSeenAt: new Date(BASE_STARTED_AT.getTime() + 1_000),
  });
  assert.equal(await recordCompletedSession(short), false);
  assert.equal(historyCreates.length, 0);
  assert.deepEqual(sseEvents.map((e) => e.type), ["activity:sessions"], "the card leaves the grid now, not at the next poll");

  sseEvents.length = 0;
  await recordCompletedSession(short, { skipSSE: true });
  assert.equal(sseEvents.length, 0, "a batching caller still gets no per-session event");
});

// ═══ guardrail-7 silence ════════════════════════════════════════════════════
// `errors` is never reset in beforeEach: every path exercised above must have
// completed without a single console.error (warns are the only sanctioned
// diagnostics, and only on the failure paths asserted individually).

test("the module never console.errors across every path exercised in this file (guardrail 7)", () => {
  assert.deepEqual(errors, []);
});
