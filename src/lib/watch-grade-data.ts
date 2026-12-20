import { createHash } from "node:crypto";
import { Prisma } from "@/generated/prisma";
import { prisma } from "@/lib/prisma";
import { isFeatureEnabled } from "@/lib/features";
import { coalesce } from "@/lib/concurrency";
import { processSingleton } from "@/lib/process-singleton";
import {
  currentActivityGeneration,
  getWatchedThreshold,
  isPlayHistoryEnabled,
  isSourceEnabled,
} from "@/lib/play-history";
import {
  resolveAccountMediaIdentities,
  resolveMediaServerUserOwners,
  type AccountMediaIdentity,
} from "@/lib/my-watch-history";
import { TRACKING_STAMP_KEYS, latestDate, parseStampDate } from "@/lib/never-watched";
import { instanceCoverageStampKey } from "@/lib/never-watched-data";
import {
  emptyWatchGradeSummary,
  gradeUser,
  parseWatchGradeFields,
  parseWatchGradeSettings,
  watchGradeSpread,
  WATCH_GRADE_SETTING_KEYS,
  type GradableRequest,
  type OtherViewerWatch,
  type RequestPlayUnit,
  type UserWatchGrade,
  type WatchGradeDetail,
  type WatchGradeIdentity,
  type WatchGradePreview,
  type WatchGradeSettings,
  type WatchGradeSummary,
} from "@/lib/watch-grade";

// Data half of the request watch grade (the rules are in watch-grade.ts). Admin
// surfaces only — every caller sits behind MANAGE_USERS or MANAGE_REQUESTS, and
// this module deliberately takes arbitrary user ids, unlike the self-service
// my-watch-history.ts, whose readers can only ever name themselves.
//
// Per call, independent of how many users are graded:
//   settings + feature flag (both memoized upstream)
//   1 MediaRequest read (the fulfilled requests in the window) + 1 approval
//   lookup per APPROVAL_TITLE_CHUNK titles among them with no approval of their own
//   2 identity reads (resolveAccountMediaIdentities — the shared linkage rule)
//   1 grouped read for when each tracked server's history begins + 1 grouped
//   read per REQUEST_CHUNK linked identities for which of them have any play
//   1 play aggregate + 1 episode-count aggregate per REQUEST_CHUNK requests
//   other viewers (unless turned off): 1 audience aggregate per REQUEST_CHUNK
//   requests that are scored and short of full credit + 2 owner reads
//   (resolveMediaServerUserOwners)

export const WATCH_GRADE_FEATURE_KEY = "feature.behavior.watchGrades";

// Caps how many request ids go into one query, keeping the number of bound
// parameters (request ids + two per identity link) well under Postgres'
// 65,535-parameter limit.
const REQUEST_CHUNK = 5_000;

// The detail endpoint's row cap. The summary is computed over EVERY request —
// only the listing is trimmed.
export const MAX_VERDICT_ROWS = 500;

// Only APPROVED requests that became AVAILABLE are graded. AVAILABLE alone isn't
// enough: a library sync marks a PENDING request AVAILABLE when its title
// arrives, and nobody approved that request.
//
// Approval is a decision about a TITLE on an instance, so a request counts when
// it, or ANY request for the same title on the same instance, carries an
// approval (MediaRequest.approvedAt). The web queue approves every pending
// duplicate together, but Discord only offers the earliest one, the iOS app
// approves one request at a time, an auto-approved request leaves other people's
// pending duplicates alone, and a request made while its title is already
// approved copies that status without a decision of its own. All of those become
// AVAILABLE through the approved request, and its approval covers them. A
// declined request carries no approval, so it covers nothing.
//
// The grade and the preview's requester list both go through here, so they
// can't disagree about who has anything to grade.
type RequestTitle = { tmdbId: number; mediaType: "MOVIE" | "TV"; arrInstance: string };

// Bounds the OR list of one approval lookup.
const APPROVAL_TITLE_CHUNK = 1_000;

function titleKey(t: RequestTitle): string {
  return `${t.mediaType}:${t.tmdbId}:${t.arrInstance}`;
}

async function keepApprovedRequests<T extends RequestTitle & { approvedAt: Date | null }>(rows: T[]): Promise<T[]> {
  const lacking = new Map<string, RequestTitle>();
  for (const r of rows) {
    if (r.approvedAt === null) lacking.set(titleKey(r), { tmdbId: r.tmdbId, mediaType: r.mediaType, arrInstance: r.arrInstance });
  }
  if (lacking.size === 0) return rows;
  const titles = [...lacking.values()];
  const approved = new Set<string>();
  for (let i = 0; i < titles.length; i += APPROVAL_TITLE_CHUNK) {
    const found = await prisma.mediaRequest.findMany({
      where: { approvedAt: { not: null }, OR: titles.slice(i, i + APPROVAL_TITLE_CHUNK) },
      select: { tmdbId: true, mediaType: true, arrInstance: true },
      distinct: ["tmdbId", "mediaType", "arrInstance"],
    });
    for (const f of found) approved.add(titleKey(f));
  }
  return rows.filter((r) => r.approvedAt !== null || approved.has(titleKey(r)));
}

type MediaSource = "plex" | "jellyfin";
const MEDIA_SOURCES: MediaSource[] = ["plex", "jellyfin"];

export type WatchGradeAvailability =
  | {
      enabled: true;
      settings: WatchGradeSettings;
      trackedSources: MediaSource[];
      watchedThresholdPercent: number;
    }
  | { enabled: false; reason: "feature-off" | "tracking-off" };

export async function getWatchGradeAvailability(): Promise<WatchGradeAvailability> {
  if (!(await isFeatureEnabled(WATCH_GRADE_FEATURE_KEY))) return { enabled: false, reason: "feature-off" };
  // A grade computed while tracking is off decays with every request fulfilled
  // after tracking stopped — hide it rather than show a number going stale.
  if (!(await isPlayHistoryEnabled())) return { enabled: false, reason: "tracking-off" };
  const enabled = await Promise.all(MEDIA_SOURCES.map((source) => isSourceEnabled(source)));
  const trackedSources = MEDIA_SOURCES.filter((_, i) => enabled[i]);
  if (trackedSources.length === 0) return { enabled: false, reason: "tracking-off" };

  const [settings, watchedThresholdPercent] = await Promise.all([readWatchGradeSettings(), getWatchedThreshold()]);
  return { enabled: true, settings, trackedSources, watchedThresholdPercent };
}

// The stored grade settings, held briefly: every list surface (admin dashboard,
// Users page, request queue) reads availability before its summary cache. The
// feature flag, the tracking switches and the threshold are memoized where they
// live; this is the one read that wasn't. A save or a restore drops it
// (invalidateWatchGradeSettings), so the summary cache, which keys on these
// settings, never serves grades from before a save. Process-wide (27a): the
// settings route invalidates in its chunk, the pages read in theirs.
const SETTINGS_TTL_MS = 15_000;
const settingsMemo = processSingleton("watch-grade:settings", () => ({
  cached: null as { value: WatchGradeSettings; expiresAt: number } | null,
  // Bumped by invalidateWatchGradeSettings(): a read that began before it is not stored.
  generation: 0,
}));

async function readWatchGradeSettings(): Promise<WatchGradeSettings> {
  const cached = settingsMemo.cached;
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const generation = settingsMemo.generation;
  const rows = await prisma.setting.findMany({
    where: { key: { in: Object.values(WATCH_GRADE_SETTING_KEYS) } },
    select: { key: true, value: true },
  });
  const value = parseWatchGradeSettings(Object.fromEntries(rows.map((r) => [r.key, r.value])));
  if (generation === settingsMemo.generation) settingsMemo.cached = { value, expiresAt: Date.now() + SETTINGS_TTL_MS };
  return value;
}

/** After a save of a grade setting, or a restore: the next read is fresh. */
export function invalidateWatchGradeSettings(): void {
  settingsMemo.generation++;
  settingsMemo.cached = null;
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

// Which identity the grader sees for an account. Sources come from the linked
// rows AND the provider subjects; only currently-tracked sources count.
//
// Coverage starts, per source, when the FIRST of the user's places to watch on
// it was being recorded (loadHistoryStart: a server's first play by anyone, or a
// later tracking switch-on), and across sources at the LATEST of those — a
// request fulfilled before the user had a recorded place on every source they
// use may have been watched where nothing was looking, so it stays unscored.
//
// Within a source, the user's places are, in order of preference:
//   1. their linked servers on which they have at least one recorded play;
//   2. else every linked server of theirs with any history;
//   3. else (known only by a provider subject — the Plex row is created at the
//      first recorded play — or none of their servers has history) the source's
//      earliest server start.
// The EARLIEST of the chosen servers, not the latest: once any of them was
// recording, the user had a recorded place to watch. Taking the latest meant a
// newly added server reset coverage for everyone who later played there (or was
// email-linked there), turning a year of graded requests into "unscored".
//
// The trade-off: with plays on an old and a new server of one source, a request
// fulfilled before the new server was recorded and watched only on it (before it
// was registered here) reads as unwatched. Preferring servers they actually play
// on keeps a login they never use from stretching coverage back, and a login
// only on a recently registered server never borrows another server's year-old
// first play. A source with no history anywhere doesn't hold coverage back:
// nobody has watched anything there yet.
function identityFor(
  identity: AccountMediaIdentity | undefined,
  trackedSources: MediaSource[],
  historyStart: HistoryStart,
  playedIdentities: Set<string>,
): WatchGradeIdentity {
  if (!identity || (identity.linked.length === 0 && identity.subjects.length === 0)) {
    return { kind: "unlinked" };
  }
  const sources = new Set<string>([...identity.linked.map((l) => l.source), ...identity.subjects]);
  const inUse = trackedSources.filter((s) => sources.has(s));
  if (inUse.length === 0) return { kind: "untracked" };
  const starts: (Date | null)[] = [];
  for (const source of inUse) {
    const linked = identity.linked.filter((l) => l.source === source);
    const startsOf = (rows: typeof linked) =>
      rows
        .map((l) => historyStart.byServer.get(serverKey(source, l.serverInstance)) ?? null)
        .filter((d): d is Date => d !== null);
    const played = startsOf(linked.filter((l) => playedIdentities.has(l.id)));
    const any = played.length > 0 ? played : startsOf(linked);
    starts.push(any.length > 0 ? earliestDate(any) : (historyStart.bySource.get(source) ?? null));
  }
  return { kind: "tracked", coverageStart: latestDate(...starts) };
}

function earliestDate(dates: Date[]): Date {
  let out = dates[0];
  for (const d of dates) if (d < out) out = d;
  return out;
}

// Which of these identities have at least one recorded play, on any server.
// Served by the (mediaServerUserId, startedAt) index; chunked to keep the bound
// parameters well under Postgres' limit (23c).
async function loadPlayedIdentities(msuIds: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const ids of chunk([...new Set(msuIds)], REQUEST_CHUNK)) {
    const rows = await prisma.playHistory.groupBy({
      by: ["mediaServerUserId"],
      where: { mediaServerUserId: { in: ids } },
    });
    for (const r of rows) if (r.mediaServerUserId) out.add(r.mediaServerUserId);
  }
  return out;
}

interface PlayUnitRow {
  requestId: string;
  seasonNumber: number | null;
  episodeNumber: number | null;
  anyWatched: boolean;
  playSeconds: number;
  durationSeconds: number;
}

// The requester's plays of each requested title since the request, per episode.
// Joined against MediaRequest in SQL so the "since the request" bound is applied
// per row rather than per title. Identity comes in as explicit (user, identity)
// pairs from resolveAccountMediaIdentities — the linkage rule is never restated
// in SQL.
async function loadPlayUnits(
  requestIds: string[],
  links: { userId: string; msuId: string }[],
): Promise<RequestPlayUnit[]> {
  if (requestIds.length === 0 || links.length === 0) return [];
  const linkValues = Prisma.join(links.map((l) => Prisma.sql`(${l.userId}::text, ${l.msuId}::text)`));
  const units: RequestPlayUnit[] = [];
  for (const ids of chunk(requestIds, REQUEST_CHUNK)) {
    const rows = await prisma.$queryRaw<PlayUnitRow[]>(Prisma.sql`
      SELECT r."id" AS "requestId",
             h."seasonNumber" AS "seasonNumber",
             h."episodeNumber" AS "episodeNumber",
             bool_or(h."watched" OR h."completed") AS "anyWatched",
             COALESCE(SUM(h."playDuration"), 0)::int AS "playSeconds",
             COALESCE(MAX(h."duration"), 0)::int AS "durationSeconds"
      FROM "MediaRequest" r
      JOIN (VALUES ${linkValues}) AS link("userId", "msuId") ON link."userId" = r."requestedBy"
      JOIN "PlayHistory" h
        ON h."mediaServerUserId" = link."msuId"
       AND h."tmdbId" = r."tmdbId"
       AND h."mediaType" = r."mediaType"
       AND h."startedAt" >= r."createdAt"
      WHERE r."id" IN (${Prisma.join(ids)})
      GROUP BY r."id", h."seasonNumber", h."episodeNumber"
    `);
    for (const row of rows) {
      units.push({
        requestId: row.requestId,
        seasonNumber: row.seasonNumber,
        episodeNumber: row.episodeNumber,
        anyWatched: row.anyWatched === true,
        playSeconds: Number(row.playSeconds) || 0,
        durationSeconds: Number(row.durationSeconds) || 0,
      });
    }
  }
  return units;
}

interface AudienceRow {
  requestId: string;
  msuId: string;
  seasonNumber: number | null;
  watched: number;
}

// EVERYONE's watches of each requested title since the request, per identity and
// season, as play history recorded them: for a movie, whether any play was
// flagged watched/completed; for a show, how many distinct episodes of the
// season were. One row per (request, identity, season) — never per episode, so
// a popular show's audience costs its viewers, not its viewers × episodes.
// Identities are mapped to people by the caller, so the linkage rule stays out
// of SQL here as well.
async function loadAudienceWatches(requestIds: string[]): Promise<AudienceRow[]> {
  const rows: AudienceRow[] = [];
  for (const ids of chunk(requestIds, REQUEST_CHUNK)) {
    const page = await prisma.$queryRaw<AudienceRow[]>(Prisma.sql`
      SELECT r."id" AS "requestId",
             h."mediaServerUserId" AS "msuId",
             h."seasonNumber" AS "seasonNumber",
             (CASE WHEN r."mediaType" = 'MOVIE'
                   THEN (CASE WHEN bool_or(h."watched" OR h."completed") THEN 1 ELSE 0 END)
                   ELSE COUNT(DISTINCT h."episodeNumber") FILTER (WHERE (h."watched" OR h."completed") AND h."episodeNumber" IS NOT NULL)
              END)::int AS "watched"
      FROM "MediaRequest" r
      JOIN "PlayHistory" h
        ON h."tmdbId" = r."tmdbId"
       AND h."mediaType" = r."mediaType"
       AND h."startedAt" >= r."createdAt"
      WHERE r."id" IN (${Prisma.join(ids)})
      GROUP BY r."id", r."mediaType", h."mediaServerUserId", h."seasonNumber"
    `);
    for (const row of page) {
      const watched = Number(row.watched) || 0;
      // Specials, plays with no season, and rows with nothing watched can't count.
      if (watched <= 0) continue;
      if (row.seasonNumber != null && row.seasonNumber <= 0) continue;
      rows.push({ requestId: row.requestId, msuId: row.msuId, seasonNumber: row.seasonNumber, watched });
    }
  }
  return rows;
}

// Other viewers per requester: the audience, each identity keyed by the PERSON
// it belongs to. One person's logins are merged per season by max — the same
// episode on two logins is one episode; different episodes on two logins are
// under-counted, never over. An identity with no account is keyed by its
// provider id, so one Plex account seen on two servers is still one person.
//
// The requester's own logins need no filtering here, by construction: a login
// whose plays were flagged watched gave the requester full credit through
// loadPlayUnits, and the audience is only ever read for requests short of full
// credit. (A row of theirs that reaches here has nothing flagged, or too few
// episodes for the share — so it never makes a viewer.)
async function loadOtherViewerWatches(
  requestIds: string[],
  ownerOfRequest: Map<string, string>,
): Promise<Map<string, OtherViewerWatch[]>> {
  const others = (await loadAudienceWatches(requestIds)).filter((row) => ownerOfRequest.has(row.requestId));
  const people = await resolveMediaServerUserOwners(others.map((r) => r.msuId));

  const merged = new Map<string, OtherViewerWatch>();
  for (const row of others) {
    const who = people.get(row.msuId);
    const viewer = who?.userId ? `user:${who.userId}` : who ? `identity:${who.source}:${who.sourceUserId}` : `identity:${row.msuId}`;
    const key = `${row.requestId}|${viewer}|${row.seasonNumber ?? ""}`;
    const existing = merged.get(key);
    if (existing) existing.watched = Math.max(existing.watched, row.watched);
    else merged.set(key, { requestId: row.requestId, viewer, seasonNumber: row.seasonNumber, watched: row.watched });
  }
  const out = new Map<string, OtherViewerWatch[]>();
  for (const w of merged.values()) {
    const requester = ownerOfRequest.get(w.requestId)!;
    const list = out.get(requester) ?? [];
    list.push(w);
    out.set(requester, list);
  }
  return out;
}

// Regular-season episodes held in the library per show and season, deduplicated
// across sources and servers (TVEpisodeCache accumulates every server's episodes
// into one namespace per source).
async function loadLibraryEpisodes(tmdbIds: number[]): Promise<Map<number, Map<number, number>>> {
  const out = new Map<number, Map<number, number>>();
  for (const ids of chunk([...new Set(tmdbIds)], REQUEST_CHUNK)) {
    const rows = await prisma.$queryRaw<{ tmdbId: number; seasonNumber: number; episodes: number }[]>(Prisma.sql`
      SELECT "tmdbId", "seasonNumber", COUNT(DISTINCT "episodeNumber")::int AS "episodes"
      FROM "TVEpisodeCache"
      WHERE "tmdbId" IN (${Prisma.join(ids)}) AND "seasonNumber" > 0
      GROUP BY "tmdbId", "seasonNumber"
    `);
    for (const row of rows) {
      const seasons = out.get(row.tmdbId) ?? new Map<number, number>();
      seasons.set(Number(row.seasonNumber), Number(row.episodes) || 0);
      out.set(row.tmdbId, seasons);
    }
  }
  return out;
}

interface HistoryStart {
  // Per (source, server instance), keyed by serverKey.
  byServer: Map<string, Date>;
  // Per source: its earliest server's start.
  bySource: Map<MediaSource, Date | null>;
}

function serverKey(source: string, serverInstance: string): string {
  return `${source}\u0000${serverInstance}`;
}

// When recording of each server can be trusted from: the later of its earliest
// recorded play, the last time tracking (globally, or for that source) was
// switched back on, and the last time its slug was pointed at a different
// server (the instance coverage stamp — a re-address, a re-registration, a
// changed MachineId/ServerId, a restore) — the same clamp never-watched's
// per-server coverage applies (14d). A play while a switch was off was never
// recorded, so a request fulfilled in a tracking gap must stay unscored rather
// than read as unwatched; plays before a slug's stamp were another server's.
// A server with no recorded play has no entry, and neither does a slug re-pointed
// with no play recorded since its stamp (the server now under it has recorded
// nothing yet). A source with none stays null (nobody has watched anything
// there yet). One grouped read for every server, then one settings read.
async function loadHistoryStart(sources: MediaSource[]): Promise<HistoryStart> {
  const out: HistoryStart = { byServer: new Map(), bySource: new Map() };
  if (sources.length === 0) return out;
  const starts = await prisma.playHistory.groupBy({
    by: ["source", "serverInstance"],
    where: { source: { in: sources } },
    _min: { startedAt: true },
    _max: { startedAt: true },
  });
  const instanceKey = (source: string, serverInstance: string) =>
    instanceCoverageStampKey(source as MediaSource, serverInstance);
  const stampRows = await prisma.setting.findMany({
    where: {
      key: {
        in: [...new Set([...Object.values(TRACKING_STAMP_KEYS), ...starts.map((r) => instanceKey(r.source, r.serverInstance))])],
      },
    },
    select: { key: true, value: true },
  });
  const stamps = new Map(stampRows.map((r) => [r.key, r.value]));
  const stamp = (key: string) => parseStampDate(stamps.get(key));
  const globalSince = stamp(TRACKING_STAMP_KEYS.playHistoryEnabled);
  const sourceSince: Record<MediaSource, Date | null> = {
    plex: stamp(TRACKING_STAMP_KEYS.playHistoryPlexEnabled),
    jellyfin: stamp(TRACKING_STAMP_KEYS.playHistoryJellyfinEnabled),
  };
  for (const source of sources) out.bySource.set(source, null);
  for (const row of starts) {
    const source = row.source as MediaSource;
    const first = row._min.startedAt ?? null;
    if (!first || !out.bySource.has(source)) continue;
    const instanceSince = stamp(instanceKey(source, row.serverInstance));
    const last = row._max.startedAt ?? null;
    if (instanceSince && (!last || last.getTime() < instanceSince.getTime())) continue;
    const start = latestDate(first, globalSince, sourceSince[source], instanceSince)!;
    out.byServer.set(serverKey(source, row.serverInstance), start);
    const prior = out.bySource.get(source) ?? null;
    if (!prior || start < prior) out.bySource.set(source, start);
  }
  return out;
}

export interface WatchGradeComputation {
  availability: WatchGradeAvailability;
  // Every requested user id that exists, whether or not it has fulfilled requests.
  grades: Map<string, UserWatchGrade>;
}

type ComputeOptions = { resolveIdentityForAll?: boolean; now?: Date; settings?: WatchGradeSettings };

// Grades `userIds` in one batch. `resolveIdentityForAll` also resolves identity
// for accounts with nothing fulfilled in the window — the detail view wants
// "not linked" vs "nothing to grade yet"; list surfaces skip that work, since an
// account with no fulfilled requests shows no chip either way.
// `settings` grades with values other than the stored ones — the settings
// preview. Availability (feature flag, tracking, watched threshold) still comes
// from what is in force.
export async function computeWatchGrades(userIds: string[], opts: ComputeOptions = {}): Promise<WatchGradeComputation> {
  return computeWatchGradesWith(await getWatchGradeAvailability(), userIds, opts);
}

type FulfilledRow = Awaited<ReturnType<typeof loadFulfilledRequests>>[number];

// The approved requests fulfilled in the window, for every user in `ids`.
async function loadFulfilledRequests(ids: string[], windowStart: Date | null) {
  const fulfilled = await prisma.mediaRequest.findMany({
    where: {
      requestedBy: { in: ids },
      status: "AVAILABLE",
      // Same fulfilment instant gradeUser reads: availableAt, else updatedAt.
      ...(windowStart
        ? { OR: [{ availableAt: { gte: windowStart } }, { availableAt: null, updatedAt: { gte: windowStart } }] }
        : {}),
    },
    select: {
      id: true,
      requestedBy: true,
      tmdbId: true,
      mediaType: true,
      arrInstance: true,
      title: true,
      releaseYear: true,
      posterPath: true,
      createdAt: true,
      approvedAt: true,
      availableAt: true,
      updatedAt: true,
    },
  });
  return keepApprovedRequests(fulfilled);
}

function groupRequestsByUser(rows: FulfilledRow[]): Map<string, GradableRequest[]> {
  const byUser = new Map<string, GradableRequest[]>();
  for (const r of rows) {
    const list = byUser.get(r.requestedBy) ?? [];
    list.push({
      id: r.id,
      tmdbId: r.tmdbId,
      mediaType: r.mediaType,
      title: r.title,
      releaseYear: r.releaseYear,
      posterPath: r.posterPath,
      createdAt: r.createdAt,
      fulfilledAt: r.availableAt ?? r.updatedAt,
    });
    byUser.set(r.requestedBy, list);
  }
  return byUser;
}

// Who each account is to the grader, and the (account, identity) pairs its
// plays are read through.
async function resolveGradingIdentities(
  userIds: string[],
  trackedSources: MediaSource[],
): Promise<{ identityByUser: Map<string, WatchGradeIdentity>; links: { userId: string; msuId: string }[] }> {
  const identities = await resolveAccountMediaIdentities(userIds);
  const sourcesInUse = new Set<MediaSource>();
  for (const identity of identities.values()) {
    for (const source of trackedSources) {
      if (identity.subjects.includes(source) || identity.linked.some((l) => l.source === source)) {
        sourcesInUse.add(source);
      }
    }
  }
  const trackedIds: string[] = [];
  for (const identity of identities.values()) {
    for (const l of identity.linked) if (sourcesInUse.has(l.source as MediaSource)) trackedIds.push(l.id);
  }
  const [historyStart, playedIdentities] = await Promise.all([
    loadHistoryStart([...sourcesInUse]),
    loadPlayedIdentities(trackedIds),
  ]);

  // Plays are read through EVERY linked identity, tracked source or not: an old
  // watch on a server that is no longer tracked still happened.
  const links: { userId: string; msuId: string }[] = [];
  const identityByUser = new Map<string, WatchGradeIdentity>();
  for (const userId of userIds) {
    const identity = identityFor(identities.get(userId), trackedSources, historyStart, playedIdentities);
    identityByUser.set(userId, identity);
    if (identity.kind !== "tracked") continue;
    for (const l of identities.get(userId)?.linked ?? []) links.push({ userId, msuId: l.id });
  }
  return { identityByUser, links };
}

function groupUnitsByOwner(units: RequestPlayUnit[], ownerOfRequest: Map<string, string>): Map<string, RequestPlayUnit[]> {
  const byUser = new Map<string, RequestPlayUnit[]>();
  for (const u of units) {
    const owner = ownerOfRequest.get(u.requestId);
    if (!owner) continue;
    const list = byUser.get(owner) ?? [];
    list.push(u);
    byUser.set(owner, list);
  }
  return byUser;
}

// The requests the other-viewers rule can still change: scored, and short of
// full credit. A grace or untracked request is never scored, and a watched one
// has nothing to gain.
function requestsNeedingAudience(grades: Map<string, UserWatchGrade>): string[] {
  const out: string[] = [];
  for (const grade of grades.values()) {
    // `watch`, not `credit`: the verdict's credit is rounded to two decimals, so
    // an own credit of 0.996 would read as 1 and skip a request gradeUser still
    // wants the audience for.
    for (const v of grade.verdicts) if (v.scoring === "scored" && v.watch !== "watched") out.push(v.requestId);
  }
  return out;
}

// The same, against an availability the caller already read.
async function computeWatchGradesWith(
  availability: WatchGradeAvailability,
  userIds: string[],
  opts: ComputeOptions,
): Promise<WatchGradeComputation> {
  const grades = new Map<string, UserWatchGrade>();
  const ids = [...new Set(userIds)];
  if (!availability.enabled || ids.length === 0) return { availability, grades };

  const { trackedSources, watchedThresholdPercent } = availability;
  const settings = opts.settings ?? availability.settings;
  const now = opts.now ?? new Date();
  const windowStart = settings.windowDays > 0 ? new Date(now.getTime() - settings.windowDays * 86_400_000) : null;

  const requestRows = await loadFulfilledRequests(ids, windowStart);
  const requestsByUser = groupRequestsByUser(requestRows);
  const identityUserIds = opts.resolveIdentityForAll ? ids : [...requestsByUser.keys()];
  const { identityByUser, links } = await resolveGradingIdentities(identityUserIds, trackedSources);

  const observableRequests = requestRows.filter((r) => identityByUser.get(r.requestedBy)?.kind === "tracked");
  const [units, libraryEpisodes] = await Promise.all([
    loadPlayUnits(observableRequests.map((r) => r.id), links),
    loadLibraryEpisodes(observableRequests.filter((r) => r.mediaType === "TV").map((r) => r.tmdbId)),
  ]);
  const ownerOfRequest = new Map(requestRows.map((r) => [r.id, r.requestedBy]));
  const unitsByUser = groupUnitsByOwner(units, ownerOfRequest);

  const gradeWith = (userId: string, identity: WatchGradeIdentity, otherWatches: OtherViewerWatch[]) =>
    gradeUser({
      requests: requestsByUser.get(userId) ?? [],
      units: unitsByUser.get(userId) ?? [],
      otherWatches,
      libraryEpisodes,
      identity,
      watchedThresholdPercent,
      settings,
      now,
    });

  // First pass: the requester's own watches. It also decides which requests the
  // other-viewers rule can still change, so the audience is read for exactly those.
  for (const userId of ids) {
    const identity = identityByUser.get(userId);
    // List mode, nothing fulfilled in the window: nothing to grade, and the
    // linkage answer couldn't change an empty summary.
    grades.set(
      userId,
      identity ? gradeWith(userId, identity, []) : { summary: emptyWatchGradeSummary("insufficient", settings.minGradedRequests), verdicts: [] },
    );
  }
  if (settings.otherViewers <= 0) return { availability, grades };

  const needOthers = requestsNeedingAudience(grades);
  if (needOthers.length === 0) return { availability, grades };

  // Second pass: regrade the requesters whose requests other people watched.
  const otherWatches = await loadOtherViewerWatches(needOthers, ownerOfRequest);
  for (const [userId, watches] of otherWatches) {
    const identity = identityByUser.get(userId);
    if (identity) grades.set(userId, gradeWith(userId, identity, watches));
  }
  return { availability, grades };
}

// The list surfaces (/admin, /admin/users, /admin/stats) re-read the same
// summaries on every render, and each computation is the whole query budget
// above — play-history aggregates included. So they share one result per (user
// set, settings in force) for a short while, held to guardrail 19b like the
// play-history aggregates themselves: an entry is good only for the activity
// generation it was computed under (every finalize or history delete bumps it),
// and a computation that spans a clear is returned but never stored.
//   - Settings, tracked sources and the watched threshold are in the key, so a
//     save is never served the old grades.
//   - A request changing status bumps nothing; the TTL bounds that staleness
//     (and a newly fulfilled request sits in its grace period anyway).
// The detail view and the settings preview stay uncached.
const SUMMARY_TTL_MS = 2 * 60 * 1000;
const SUMMARY_CACHE_MAX = 32;
type SummaryEntry = { generation: number; at: number; value: Map<string, WatchGradeSummary> };
const summaryCache = processSingleton("watch-grade:summaries", () => new Map<string, SummaryEntry>());

function storeSummaries(key: string, entry: SummaryEntry): void {
  if (summaryCache.size >= SUMMARY_CACHE_MAX && !summaryCache.has(key)) {
    for (const [k, v] of summaryCache) {
      if (v.generation !== entry.generation || Date.now() - v.at >= SUMMARY_TTL_MS) summaryCache.delete(k);
    }
    while (summaryCache.size >= SUMMARY_CACHE_MAX) {
      const oldest = summaryCache.keys().next().value;
      if (oldest === undefined) break;
      summaryCache.delete(oldest);
    }
  }
  summaryCache.set(key, entry);
}

// Summary per user for list surfaces (Users page, request queue). null when the
// feature is off or tracking is disabled — callers render no grade at all.
//
// A failure here also yields null rather than throwing: the grade is secondary
// information on pages whose real job is managing users and approving requests,
// and a broken aggregate must not take either page down with it. The detail
// endpoint calls computeWatchGrades directly and does surface the error.
export async function getWatchGradeSummaries(
  userIds: string[],
): Promise<Map<string, WatchGradeSummary> | null> {
  try {
    const availability = await getWatchGradeAvailability();
    if (!availability.enabled) return null;
    const ids = [...new Set(userIds)].sort();
    if (ids.length === 0) return new Map();
    const key = createHash("sha256")
      .update(JSON.stringify([availability.settings, availability.trackedSources, availability.watchedThresholdPercent, ids]))
      .digest("hex");
    // Read BEFORE computing (19b): a clear after this point means the result
    // may predate the plays the clear was meant to surface.
    const generation = currentActivityGeneration();
    const hit = summaryCache.get(key);
    if (hit && hit.generation === generation && Date.now() - hit.at < SUMMARY_TTL_MS) return new Map(hit.value);
    const value = await coalesce(`watch-grade:summaries:${generation}:${key}`, async () => {
      const { grades } = await computeWatchGradesWith(availability, ids, {});
      const summaries = new Map([...grades].map(([id, g]) => [id, g.summary]));
      if (currentActivityGeneration() === generation) storeSummaries(key, { generation, at: Date.now(), value: summaries });
      return summaries;
    });
    // A copy per caller: the stored map is shared.
    return new Map(value);
  } catch (err) {
    console.error("[watch-grade] summary load failed:", err instanceof Error ? err.message : err);
    return null;
  }
}

export async function getUserWatchGradeDetail(userId: string): Promise<WatchGradeDetail> {
  const { availability, grades } = await computeWatchGrades([userId], { resolveIdentityForAll: true });
  if (!availability.enabled) {
    return { enabled: false, reason: availability.reason, settings: null, grade: null, requests: [], truncated: false };
  }
  const grade = grades.get(userId);
  const verdicts = grade?.verdicts ?? [];
  return {
    enabled: true,
    reason: null,
    settings: { ...availability.settings, watchedThresholdPercent: availability.watchedThresholdPercent },
    grade: grade?.summary ?? null,
    requests: verdicts.slice(0, MAX_VERDICT_ROWS),
    truncated: verdicts.length > MAX_VERDICT_ROWS,
  };
}

// The settings a write of `incoming` would leave in force: each watch-grade key
// the body carries (blank = back to the default, as the form promises), the
// stored value for every key it doesn't. Per-field bounds only — callers run
// watchGradeCrossFieldError on the result, and the read-side repair in
// parseWatchGradeSettings would otherwise hide an out-of-order set of cutoffs.
// Shared by the settings save and the preview so both judge the same values.
export async function mergedWatchGradeSettings(incoming: Record<string, unknown>): Promise<WatchGradeSettings> {
  const keys = Object.values(WATCH_GRADE_SETTING_KEYS);
  const stored = await prisma.setting.findMany({ where: { key: { in: keys } }, select: { key: true, value: true } });
  const raw: Record<string, string | undefined> = Object.fromEntries(stored.map((r) => [r.key, r.value]));
  for (const key of keys) {
    const value = incoming[key];
    if (typeof value === "string") raw[key] = value.trim() === "" ? undefined : value.trim();
  }
  return parseWatchGradeFields(raw);
}

// How many users land on each letter today, and how many would with `proposed`.
// Everyone who has ever had an approved request fulfilled is graded, so a wider
// proposed window is judged against the same people as the current one.
export async function previewWatchGradeSpread(proposed: WatchGradeSettings): Promise<WatchGradePreview> {
  const availability = await getWatchGradeAvailability();
  if (!availability.enabled) {
    return { enabled: false, reason: availability.reason, requesters: 0, current: null, proposed: null };
  }
  // Requesters with an approved request of their own, then those whose only
  // fulfilled requests are covered by another request's approval of the title.
  // groupBy, not findMany + distinct: Prisma applies `distinct` in memory.
  const approvedOwn = await prisma.mediaRequest.groupBy({
    by: ["requestedBy"],
    where: { status: "AVAILABLE", approvedAt: { not: null } },
  });
  const unapproved = await prisma.mediaRequest.findMany({
    where: { status: "AVAILABLE", approvedAt: null },
    select: { requestedBy: true, tmdbId: true, mediaType: true, arrInstance: true, approvedAt: true },
  });
  const covered = await keepApprovedRequests(unapproved);
  const ids = [...new Set([...approvedOwn, ...covered].map((r) => r.requestedBy))];
  const now = new Date();
  // Sequential on purpose: two full grade runs at once would double the load on
  // the five-connection pool, for an answer nobody is waiting on mid-render.
  // Both runs grade against the availability read above.
  const current = await computeWatchGradesWith(availability, ids, { now });
  const next = await computeWatchGradesWith(availability, ids, { now, settings: proposed });
  return {
    enabled: true,
    reason: null,
    requesters: ids.length,
    current: watchGradeSpread([...current.grades.values()].map((g) => g.summary)),
    proposed: watchGradeSpread([...next.grades.values()].map((g) => g.summary)),
  };
}
