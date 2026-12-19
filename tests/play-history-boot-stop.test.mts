// The stop time recorded for a session that was live when the server went down.
//
// The boot re-anchor (guardrail 21) stamps every ActiveSession.lastSeenAt with
// boot time so the absence grace is measured from boot. An absence finalize
// records the stop at lastSeenAt, so without the remembered pre-boot value a
// stream that was playing when the container went down for hours was recorded
// as stopping at boot: the whole outage as pause, and live across it.
//
// Pinned here: a row re-anchored and then finalized absent (the poller's sweep,
// cleanupStaleSessions, a direct finalize) records its PRE-BOOT lastSeenAt; a
// row seen live after boot (lastSeenAt re-stamped), or a new playback under the
// same id, keeps normal timing; the grace itself still runs off the re-anchor.
// Own file: the re-anchor is once per process.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { ActiveSession } from "@/generated/prisma";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);

const warns: string[] = [];
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel } = await import("./_helpers.mts");
const {
  reanchorActiveSessionsOnBoot,
  recordCompletedSession,
  cleanupStaleSessions,
  preBootLastSeenAt,
} = await import("../src/lib/play-history-record.ts");
const { finalizeAbsentSessions, forceFinalizeSession } = await import("../src/lib/session-poll-shared.ts");
const { SESSION_ABSENCE_GRACE_MS } = await import("../src/lib/play-history.ts");

const HOUR = 3_600_000;
const NOW = Date.now();
const STARTED_AT = new Date(NOW - 8 * HOUR);
// The last poll before the outage: two hours into the watch, six hours ago.
const PRE_BOOT_SEEN = new Date(NOW - 6 * HOUR);

function makeSession(overrides: Partial<ActiveSession> = {}): ActiveSession {
  return {
    id: "plex:key-1",
    source: "plex",
    serverInstance: "",
    sessionKey: "key-1",
    startedAt: STARTED_AT,
    lastSeenAt: PRE_BOOT_SEEN,
    state: "playing",
    mediaServerUserId: "msu-1",
    serverUsername: "alice",
    tmdbId: null,
    mediaType: "MOVIE",
    title: "Fight Club",
    year: "1999",
    seasonNumber: null,
    episodeNumber: null,
    episodeTitle: null,
    sourceItemId: null,
    sourceShowId: null,
    posterPath: null,
    progressPercent: 50,
    progressMs: BigInt(2 * HOUR),
    startProgressMs: 0n,
    progressUpdatedAt: PRE_BOOT_SEEN,
    playtimeMs: BigInt(2 * HOUR),
    durationMs: BigInt(4 * HOUR),
    platform: "Roku",
    player: "Plex for Roku",
    device: "Roku Ultra",
    ipAddress: "192.168.1.50",
    playMethod: "directplay",
    videoCodec: null,
    audioCodec: null,
    resolution: null,
    bitrate: null,
    videoDecision: null,
    audioDecision: null,
    container: null,
    transcodeReason: null,
    location: null,
    bandwidth: null,
    secure: null,
    relayed: null,
    introStartMs: null,
    introEndMs: null,
    creditsStartMs: null,
    creditsEndMs: null,
    ...overrides,
  } as ActiveSession;
}

// The rows as they stood before the restart.
const preBootRows = [
  makeSession({ id: "plex:gone", sessionKey: "gone" }),
  makeSession({ id: "plex:back", sessionKey: "back" }),
  makeSession({ id: "plex:stale", sessionKey: "stale" }),
  makeSession({ id: "plex:reused", sessionKey: "reused" }),
  makeSession({ id: "plex:itemchg", sessionKey: "itemchg" }),
  makeSession({ id: "plex:itemlive", sessionKey: "itemlive" }),
];

let anchor: Date | null = null;
let sweepRows: ActiveSession[] = [];
let cleanupRows: ActiveSession[] = [];
shadowPrismaModel(prisma, "activeSession", {
  findMany: async (args?: { where?: { source?: string; lastSeenAt?: unknown }; select?: unknown }) => {
    if (!args?.where) return preBootRows.map((r) => ({ id: r.id, startedAt: r.startedAt, lastSeenAt: r.lastSeenAt }));
    if (args.where.lastSeenAt) return cleanupRows;
    if (args.where.source) return sweepRows;
    return [];
  },
  updateMany: async (args: { where?: unknown; data: { lastSeenAt: Date } }) => {
    if (!args.where) anchor = args.data.lastSeenAt;
    return { count: preBootRows.length };
  },
  deleteMany: async () => ({ count: 1 }),
});

const historyCreates: Array<Record<string, unknown>> = [];
shadowPrismaModel(prisma, "playHistory", {
  createMany: async (args: { data: Array<Record<string, unknown>> }) => {
    historyCreates.push(...args.data);
    return { count: args.data.length };
  },
  findFirst: async () => null,
  updateMany: async () => ({ count: 0 }),
});
shadowPrismaModel(prisma, "setting", { findMany: async () => [] });
shadowPrismaModel(prisma, "tmdbCache", { findUnique: async () => null, findMany: async () => [] });

function reanchored(row: ActiveSession, overrides: Partial<ActiveSession> = {}): ActiveSession {
  assert.ok(anchor, "the re-anchor ran");
  return { ...row, lastSeenAt: anchor, ...overrides };
}

function recorded(id: string): Record<string, unknown> {
  const row = historyCreates.find((h) => h.sourceSessionId !== undefined && String(h.sourceSessionId).includes(id.split(":")[1]));
  assert.ok(row, `a history row for ${id}`);
  return row;
}

beforeEach(() => {
  historyCreates.length = 0;
});

test("the boot re-anchor stamps every row with one fresh time (the grace still runs off it)", async () => {
  assert.equal(await reanchorActiveSessionsOnBoot(), true);
  assert.ok(anchor && anchor.getTime() >= NOW, "lastSeenAt moved to boot time");
});

test("the poller's absence sweep records a row never seen since boot as stopping at its PRE-BOOT lastSeenAt", async () => {
  const row = reanchored(preBootRows[0]);
  sweepRows = [row];
  // Inside the grace measured from the re-anchor: nothing finalizes yet.
  const early = await finalizeAbsentSessions({
    source: "plex", instance: "", seen: new Set(), reanchored: true, complete: true, nowMs: anchor!.getTime() + SESSION_ABSENCE_GRACE_MS - 1,
  });
  assert.equal(early, 0, "the grace runs from the re-anchor, not from the pre-boot time");

  const n = await finalizeAbsentSessions({
    source: "plex", instance: "", seen: new Set(), reanchored: true, complete: true, nowMs: anchor!.getTime() + SESSION_ABSENCE_GRACE_MS,
  });
  assert.equal(n, 1);
  const h = recorded(row.id);
  assert.equal((h.stoppedAt as Date).getTime(), PRE_BOOT_SEEN.getTime(), "stopped when last seen before the outage, not at boot");
  assert.equal(h.pausedDuration, 0, "the outage is not counted as pause");
});

test("a row seen live after boot (lastSeenAt re-stamped) keeps normal timing, and its entry is forgotten", async () => {
  const seenAt = new Date(anchor!.getTime() + 30_000);
  const row = reanchored(preBootRows[1], { lastSeenAt: seenAt });
  await recordCompletedSession(row, { skipSSE: true });
  const h = recorded(row.id);
  assert.equal((h.stoppedAt as Date).getTime(), seenAt.getTime(), "the post-boot sighting is the stop");
  // Even if a later read handed back the anchored value, the entry is gone.
  assert.equal(preBootLastSeenAt(reanchored(preBootRows[1])), undefined);
});

test("cleanupStaleSessions also records the pre-boot stop for a row never seen since boot", async () => {
  const row = reanchored(preBootRows[2]);
  cleanupRows = [row];
  await cleanupStaleSessions(30);
  const h = recorded(row.id);
  assert.equal((h.stoppedAt as Date).getTime(), PRE_BOOT_SEEN.getTime());
});

test("a NEW playback under a remembered id (another startedAt) is never given the old stop time", () => {
  const fresh = reanchored(preBootRows[3], { startedAt: new Date(anchor!.getTime() - 1_000) });
  assert.equal(preBootLastSeenAt(fresh), undefined);
});

test("a force finalize (item change, stall) of a row never seen since boot records the PRE-BOOT stop, with no final tick", async () => {
  // One hour played over the two-hour span, so a final tick would show.
  const row = reanchored(preBootRows[4], { playtimeMs: BigInt(HOUR), progressMs: BigInt(HOUR) });
  const now = new Date(anchor!.getTime() + 5_000);
  assert.equal(await forceFinalizeSession(row, now, "ratingKey-change finalize", row.id), "recorded");
  const h = recorded(row.id);
  assert.equal((h.stoppedAt as Date).getTime(), PRE_BOOT_SEEN.getTime(), "the previous item ended during the outage, not now");
  assert.equal(h.playDuration, 3600, "the gap since the re-anchor is not playtime");
});

test("a force finalize of a row seen live after boot still stops now, with its final tick", async () => {
  const seenAt = new Date(anchor!.getTime() + 30_000);
  const row = reanchored(preBootRows[5], { lastSeenAt: seenAt });
  const now = new Date(seenAt.getTime() + 5_000);
  assert.equal(await forceFinalizeSession(row, now, "ratingKey-change finalize", row.id), "recorded");
  const h = recorded(row.id);
  assert.equal((h.stoppedAt as Date).getTime(), now.getTime());
  assert.equal(h.playDuration, 2 * 3600 + 5, "the 5 s since the last sighting is playtime");
});

test("an explicit stop time (SSE stop) still wins", async () => {
  const stop = new Date(NOW - 7 * HOUR);
  const row = reanchored(makeSession({ id: "plex:gone", sessionKey: "gone" }));
  await recordCompletedSession(row, { skipSSE: true, stoppedAt: stop });
  assert.equal((recorded(row.id).stoppedAt as Date).getTime(), stop.getTime());
});

test("nothing warned on these paths", () => {
  assert.deepEqual(warns, []);
});
