import { prisma } from "@/lib/prisma";
import { escapeIlike, SEARCH_TERM_MAX_LEN } from "@/lib/sanitize";
import { resolvePosterMap, posterPathKey } from "@/lib/poster-cache";
import {
  currentActivityGeneration,
  getPlayStatsForServerUsers,
  getPlayYearsForServerUsers,
  getWrappedForServerUsers,
} from "@/lib/play-history";
import { processSingleton } from "@/lib/process-singleton";
import { coalesce } from "@/lib/concurrency";
import { getStatsTimeZone } from "@/lib/stats-time-zone-data";
import { Prisma } from "@/generated/prisma";

// Self-service watch history — the ONE scoping chokepoint for a user reading
// their OWN PlayHistory. Every query below is filtered by the MediaServerUser
// rows linked to the calling Summonarr account, so a caller can page and
// filter but can never select another user's history. Consumed by
// GET /api/play-history/mine (client refetch + native clients) and the
// /watch-history server page; both must stay on this shared shape so the
// select/serialization can't drift between them.
//
// Entries are CONSOLIDATED: repeat plays of the same title collapse into one
// entry — the latest play is the representative row, with play-count and
// total-watch-time aggregates over the whole group. The group key is an
// identity ladder (strongest available wins):
//   tmdbId + mediaType + season/episode  → the same episode or movie, however
//                                          many times and on whatever device
//   source + sourceItemId                → unmatched rows replayed from the
//                                          same library item
//   the row itself                       → nothing to safely merge on; NEVER
//                                          collapse distinct unmatched titles
//                                          just because their ids are null

export const MY_HISTORY_PAGE_SIZE = 30;

// A Plex/Jellyfin sign-in IS a media-server identity, so an empty personal view
// means "nothing recorded yet", never "get your account linked" — only a local
// or OIDC account can genuinely need linking. One list for every personal page.
export function isMediaServerProvider(provider: string | null | undefined): boolean {
  return provider === "plex" || provider === "jellyfin" || provider === "jellyfin-quickconnect";
}

export interface MyWatchHistoryItem {
  id: string;
  source: string;
  startedAt: string;
  stoppedAt: string;
  duration: number;
  playDuration: number;
  watched: boolean;
  completed: boolean;
  tmdbId: number | null;
  mediaType: "MOVIE" | "TV" | null;
  title: string;
  year: string | null;
  posterPath: string | null;
  seasonNumber: number | null;
  episodeNumber: number | null;
  episodeTitle: string | null;
  platform: string | null;
  player: string | null;
  device: string | null;
  playMethod: string | null;
  posterUrl: string | null;
  // Consolidation aggregates: how many plays this entry collapses and their
  // combined play time. playDuration above stays the LATEST session's seconds;
  // watched/completed are group-wide (any qualifying play marks the entry).
  playCount: number;
  totalPlaySeconds: number;
}

export interface MyWatchHistoryPage {
  // false ⇒ the account has no linked MediaServerUser rows yet (linkage happens
  // automatically at ingest — by provider id, then email — or by the caller's
  // own Plex/Jellyfin sign-in identity, or manually by an admin). The UI uses this to explain
  // WHY history is empty instead of showing a bare list.
  linked: boolean;
  items: MyWatchHistoryItem[];
  // Consolidated-entry count matching the current filters (drives "Load more (N)").
  total: number;
  // Keyset cursor `<startedAt-iso>|<id>` over the representative rows'
  // (startedAt desc, id desc) — the /api/notifications idiom. Offset paging
  // would skip/duplicate entries as the 5s poller inserts new history between
  // page fetches. null ⇒ exhausted.
  nextCursor: string | null;
  pageSize: number;
  // All-time RAW totals for the caller (every play, unaffected by filters and
  // consolidation), for the summary line.
  stats: { plays: number; playSeconds: number };
}

// Raw row shape returned by the grouped page query: the representative
// (latest) play's lean columns plus the window aggregates. Dates arrive as
// Date objects from the pg driver; the ::int casts below keep the SUM/COUNT
// window values out of BigInt territory.
interface RawGroupedRow {
  id: string;
  source: string;
  startedAt: Date;
  stoppedAt: Date;
  duration: number;
  playDuration: number;
  tmdbId: number | null;
  mediaType: "MOVIE" | "TV" | null;
  title: string;
  year: string | null;
  posterPath: string | null;
  seasonNumber: number | null;
  episodeNumber: number | null;
  episodeTitle: string | null;
  platform: string | null;
  player: string | null;
  device: string | null;
  playMethod: string | null;
  play_count: number;
  total_play_duration: number;
  group_watched: boolean;
  group_completed: boolean;
}

// Scope resolution: which media-server identities belong to the caller.
// Two sources of truth, unioned:
//   1. The explicit MediaServerUser.userId FK (set automatically at ingest by
//      provider id or email — guardrail 34 — or linked manually by an admin).
//   2. The caller's OWN provider identity (User.plexUserId/jellyfinUserId,
//      bound at Plex/Jellyfin sign-in) matched against the MediaServerUser
//      (source, sourceUserId) key. Jellyfin accounts frequently have no
//      email, so a Jellyfin-signin user would otherwise never email-match —
//      but their provider subject IS the media-server identity they signed
//      in with, which is a stronger claim than an email match.
// Inactive (soft-deleted) server users stay INCLUDED — history outlives a
// user's removal from the media server (guardrail 28), and it is still the
// caller's own history.
export async function resolveLinkedMediaServerUserIds(summonarrUserId: string): Promise<string[]> {
  const me = await prisma.user.findUnique({
    where: { id: summonarrUserId },
    select: { plexUserId: true, jellyfinUserId: true },
  });
  const identityOr: Prisma.MediaServerUserWhereInput[] = linkedIdentityBranches({
    id: summonarrUserId,
    plexUserId: me?.plexUserId ?? null,
    jellyfinUserId: me?.jellyfinUserId ?? null,
  });
  const linked = await prisma.mediaServerUser.findMany({
    where: { OR: identityOr },
    select: { id: true },
  });
  return linked.map((r) => r.id);
}

// One equality-only branch of the linkage rule. Plain data rather than an opaque
// Prisma filter so the batch resolver below can evaluate the SAME branches in
// memory — there is exactly one definition of which media-server identities an
// account owns.
export type LinkedIdentityBranch =
  | { userId: string }
  | { source: "plex" | "jellyfin"; sourceUserId: string; manualUserLink: false };

export function linkedIdentityBranches(user: {
  id: string;
  plexUserId: string | null;
  jellyfinUserId: string | null;
}): LinkedIdentityBranch[] {
  // The FK branch is unconditional — a MANUAL LINK an admin pinned to this user must
  // still be honored, which is the whole point of pinning.
  //
  // The provider-subject branches, however, are AUTOMATIC resolution, and guardrail 34
  // requires those to skip a pinned row entirely (`manualUserLink: false`). Without
  // that, an admin's manual unlink — or a re-assignment to a different account —
  // would be undone here, because the subject id still matches the row.
  const branches: LinkedIdentityBranch[] = [{ userId: user.id }];
  if (user.plexUserId) {
    branches.push({ source: "plex", sourceUserId: user.plexUserId, manualUserLink: false });
  }
  if (user.jellyfinUserId) {
    branches.push({ source: "jellyfin", sourceUserId: user.jellyfinUserId, manualUserLink: false });
  }
  return branches;
}

// A branch and a row meet on one lookup key: a row matches a branch exactly
// when one of the row's keys is the branch's key. Lets the batch resolvers
// index by key instead of testing every (row, branch) pair.
type IdentityRow = { userId: string | null; source: string; sourceUserId: string; manualUserLink: boolean };

const subjectKey = (source: string, manualUserLink: boolean, sourceUserId: string) => `s:${source}:${manualUserLink}:${sourceUserId}`;

function branchKey(branch: LinkedIdentityBranch): string {
  return "userId" in branch ? `u:${branch.userId}` : subjectKey(branch.source, branch.manualUserLink, branch.sourceUserId);
}

function rowKeys(row: IdentityRow): string[] {
  const subject = subjectKey(row.source, row.manualUserLink, row.sourceUserId);
  return row.userId ? [`u:${row.userId}`, subject] : [subject];
}

function indexBy<T>(items: readonly T[], keysOf: (item: T) => string[]): Map<string, number[]> {
  const out = new Map<string, number[]>();
  items.forEach((item, i) => {
    for (const k of keysOf(item)) {
      const list = out.get(k);
      if (list) list.push(i);
      else out.set(k, [i]);
    }
  });
  return out;
}

export interface AccountMediaIdentity {
  // Every MediaServerUser row the account owns under linkedIdentityBranches —
  // exactly the set resolveLinkedMediaServerUserIds returns, plus each row's
  // source and the server instance it belongs to (guardrail 35).
  linked: { id: string; source: string; serverInstance: string }[];
  // Media servers the account holds a provider SUBJECT for (User.plexUserId /
  // jellyfinUserId) that an admin has not pinned to a different account. A
  // subject makes the account's watches observable before any MediaServerUser row
  // exists: the Plex row is only created at the first recorded play, so an account
  // that has never played anything has no row at all — and that account is not
  // "unlinked", it is someone who has watched nothing.
  subjects: ("plex" | "jellyfin")[];
}

// Batch form of the linkage rule for surfaces that read OTHER users' history
// (the admin watch grade). Two queries for any number of accounts; rows are
// attributed by evaluating linkedIdentityBranches in memory, so a batch answer
// can never drift from the per-user resolver above.
export async function resolveAccountMediaIdentities(
  userIds: string[],
): Promise<Map<string, AccountMediaIdentity>> {
  const out = new Map<string, AccountMediaIdentity>();
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return out;

  const users = await prisma.user.findMany({
    where: { id: { in: ids } },
    select: { id: true, plexUserId: true, jellyfinUserId: true },
  });
  if (users.length === 0) return out;

  const branchesByUser = new Map(users.map((u) => [u.id, linkedIdentityBranches(u)]));
  // Every linkage branch, plus a probe for subject rows an admin PINNED elsewhere
  // (manualUserLink: true) — the linkage branches exclude those by design, but the
  // pinned-away check below has to see them.
  const where: Prisma.MediaServerUserWhereInput[] = [];
  for (const u of users) {
    where.push(...branchesByUser.get(u.id)!);
    if (u.plexUserId) where.push({ source: "plex", sourceUserId: u.plexUserId, manualUserLink: true });
    if (u.jellyfinUserId) where.push({ source: "jellyfin", sourceUserId: u.jellyfinUserId, manualUserLink: true });
  }
  const rows = await prisma.mediaServerUser.findMany({
    where: { OR: where },
    select: { id: true, source: true, serverInstance: true, sourceUserId: true, userId: true, manualUserLink: true },
  });

  const rowsByKey = indexBy(rows, rowKeys);
  for (const u of users) {
    // Rows in their read order, each once (a row can meet two of one account's branches).
    const matched = new Set<number>();
    for (const b of branchesByUser.get(u.id)!) for (const i of rowsByKey.get(branchKey(b)) ?? []) matched.add(i);
    const linked = [...matched].sort((a, b) => a - b).map((i) => ({
      id: rows[i].id,
      source: rows[i].source,
      serverInstance: rows[i].serverInstance,
    }));
    const subjects: ("plex" | "jellyfin")[] = [];
    const subjectPairs: ["plex" | "jellyfin", string | null][] = [
      ["plex", u.plexUserId],
      ["jellyfin", u.jellyfinUserId],
    ];
    for (const [source, subject] of subjectPairs) {
      if (!subject) continue;
      const pinned = rowsByKey.get(subjectKey(source, true, subject)) ?? [];
      const pinnedAway = pinned.some((i) => rows[i].userId !== u.id);
      if (!pinnedAway) subjects.push(source);
    }
    out.set(u.id, { linked, subjects });
  }
  return out;
}

export interface MediaServerUserOwner {
  // The account the identity belongs to; null when none does.
  userId: string | null;
  // The provider ids ride along so an unowned identity can still be keyed as a
  // PERSON: one Plex account seen on two servers is two rows with one sourceUserId.
  source: string;
  sourceUserId: string;
}

// The reverse lookup: which account owns each media-server identity, by the same
// linkedIdentityBranches — for surfaces that count PEOPLE in someone else's
// audience (the watch grade's other viewers), where an account's Plex and
// Jellyfin logins must count once.
//
// When two accounts' branches match one row (an FK link to one, an unpinned
// subject match to another), the FK owner wins: the link on the row is what the
// poller or an admin last decided.
export async function resolveMediaServerUserOwners(msuIds: string[]): Promise<Map<string, MediaServerUserOwner>> {
  const out = new Map<string, MediaServerUserOwner>();
  const ids = [...new Set(msuIds)];
  if (ids.length === 0) return out;

  const rows = await prisma.mediaServerUser.findMany({
    where: { id: { in: ids } },
    select: { id: true, source: true, sourceUserId: true, userId: true, manualUserLink: true },
  });
  if (rows.length === 0) return out;

  const users = await prisma.user.findMany({
    where: {
      OR: [
        { id: { in: rows.flatMap((r) => (r.userId ? [r.userId] : [])) } },
        { plexUserId: { in: rows.filter((r) => r.source === "plex").map((r) => r.sourceUserId) } },
        { jellyfinUserId: { in: rows.filter((r) => r.source === "jellyfin").map((r) => r.sourceUserId) } },
      ],
    },
    select: { id: true, plexUserId: true, jellyfinUserId: true },
  });

  // Each account's branches indexed once; a row then looks its candidates up.
  const usersByKey = indexBy(users, (u) => linkedIdentityBranches(u).map(branchKey));
  for (const row of rows) {
    const candidates = new Set<number>();
    for (const k of rowKeys(row)) for (const i of usersByKey.get(k) ?? []) candidates.add(i);
    // In the users' read order, as before; the FK owner first if it is one.
    const owners = [...candidates].sort((a, b) => a - b).map((i) => users[i]);
    const owner = owners.find((u) => u.id === row.userId) ?? owners[0];
    out.set(row.id, { userId: owner?.id ?? null, source: row.source, sourceUserId: row.sourceUserId });
  }
  return out;
}

// The identity ladder. tmdbId alone is NOT enough for TV — every episode of
// a show shares the show's tmdbId, so season/episode are part of the key. The
// entry detail reads the same ladder through groupIdentity(): change both.
const HISTORY_GROUP_KEY_SQL = Prisma.sql`
    CASE
      WHEN h."tmdbId" IS NOT NULL THEN
        'tmdb:' || h."tmdbId"::text || ':' || COALESCE(h."mediaType"::text, '')
          || ':' || COALESCE(h."seasonNumber", -1)::text
          || ':' || COALESCE(h."episodeNumber", -1)::text
      -- serverInstance is part of the key. A sourceItemId is SERVER-LOCAL (a Plex
      -- ratingKey is a small integer; Jellyfin derives its Guid from type+path, so two
      -- servers mounting the same library produce the same id), and a user linked to
      -- two servers resolves to one MediaServerUser row per instance. Without it, two
      -- different unmatched titles — one per server — collapse into a single history
      -- entry whose aggregates sum both. The tmdb: branch above deliberately does NOT
      -- scope: a tmdbId is global, so the same film watched on either server IS one title.
      WHEN h."sourceItemId" IS NOT NULL THEN 'item:' || h."source" || ':' || h."serverInstance" || ':' || h."sourceItemId"
      ELSE 'row:' || h."id"
    END`;

// The filters a page and its count share. `scope` is what a GROUP is built
// from: the caller's ids and the media type (part of every group's identity, so
// it never splits one). `search` SELECTS groups, it doesn't shape them: a group
// is listed when any of its plays matches, and its count, play time, flags and
// representative still span every play — exactly what the entry detail shows.
// A group's plays can be titled differently (an early "Episode 5" placeholder,
// Plex vs Jellyfin naming), so filtering rows first would list a smaller entry.
interface HistoryFilter {
  scope: Prisma.Sql;
  search: Prisma.Sql | null;
}

function historyFilter(ids: string[], mediaType: "MOVIE" | "TV" | null, search: string): HistoryFilter {
  const byType = mediaType ? Prisma.sql` AND h."mediaType" = CAST(${mediaType} AS "MediaType")` : Prisma.empty;
  const scope = Prisma.sql`h."mediaServerUserId" IN (${Prisma.join(ids)})${byType}`;
  if (!search) return { scope, search: null };
  // Escaped bind + `ESCAPE '\'` on every ILIKE — see escapeIlike in
  // src/lib/sanitize.ts for why the pair is mandatory (the escape alone
  // matches nothing; the clause alone leaves a wildcard-scan DoS open).
  const pattern = `%${escapeIlike(search)}%`;
  return {
    scope,
    search: Prisma.sql`(h."title" ILIKE ${pattern} ESCAPE '\\' OR h."episodeTitle" ILIKE ${pattern} ESCAPE '\\')`,
  };
}

// The opaque `<startedAt-iso>|<id>` cursor; an absent or malformed one fails
// soft to the first page.
function parseHistoryCursor(raw: string | null | undefined): { at: Date; id: string } | null {
  if (!raw) return null;
  const sep = raw.indexOf("|");
  if (sep <= 0) return null;
  const at = new Date(raw.slice(0, sep));
  const id = raw.slice(sep + 1);
  return id && !Number.isNaN(at.getTime()) ? { at, id } : null;
}

// One entry per group: ROW_NUMBER picks the latest play as the representative;
// COUNT/SUM/bool_or aggregate the whole group. The group key is computed once
// per row (the `keyed` CTE) and every window partitions on it. The keyset
// predicate applies to the REPRESENTATIVE rows, outside the windows, so a
// group's aggregates always span every play in the filter scope, whichever page
// it renders on. The lean column list is deliberate — no ipAddress, codecs,
// bitrate, or network forensics ever leave this query (the admin surface keeps
// those). `limit` is one more than a page, so the caller can tell whether
// another page exists.
function historyPageQuery(f: HistoryFilter, cursor: { at: Date; id: string } | null, limit: number): Prisma.Sql {
  const matches = f.search ? Prisma.sql`,
        bool_or(k.matches) OVER (PARTITION BY k.gk) AS group_matches` : Prisma.empty;
  const matchesColumn = f.search ? Prisma.sql`, ${f.search} AS matches` : Prisma.empty;
  const keyset = cursor
    ? Prisma.sql` AND (r."startedAt" < ${cursor.at} OR (r."startedAt" = ${cursor.at} AND r."id" < ${cursor.id}))`
    : Prisma.empty;
  return Prisma.sql`
    WITH keyed AS (
      SELECT
        h."id", h."source", h."startedAt", h."stoppedAt", h."duration",
        h."playDuration", h."tmdbId", h."mediaType", h."title", h."year",
        h."posterPath", h."seasonNumber", h."episodeNumber", h."episodeTitle",
        h."platform", h."player", h."device", h."playMethod", h."watched", h."completed",
        ${HISTORY_GROUP_KEY_SQL} AS gk${matchesColumn}
      FROM "PlayHistory" h
      WHERE ${f.scope}
    ),
    ranked AS (
      SELECT
        k."id", k."source", k."startedAt", k."stoppedAt", k."duration",
        k."playDuration", k."tmdbId", k."mediaType", k."title", k."year",
        k."posterPath", k."seasonNumber", k."episodeNumber", k."episodeTitle",
        k."platform", k."player", k."device", k."playMethod",
        ROW_NUMBER() OVER (PARTITION BY k.gk ORDER BY k."startedAt" DESC, k."id" DESC)::int AS rn,
        COUNT(*) OVER (PARTITION BY k.gk)::int AS play_count,
        SUM(k."playDuration") OVER (PARTITION BY k.gk)::int AS total_play_duration,
        bool_or(k."watched") OVER (PARTITION BY k.gk) AS group_watched,
        bool_or(k."completed") OVER (PARTITION BY k.gk) AS group_completed${matches}
      FROM keyed k
    )
    SELECT r."id", r."source", r."startedAt", r."stoppedAt", r."duration",
      r."playDuration", r."tmdbId", r."mediaType", r."title", r."year",
      r."posterPath", r."seasonNumber", r."episodeNumber", r."episodeTitle",
      r."platform", r."player", r."device", r."playMethod",
      r.play_count, r.total_play_duration, r.group_watched, r.group_completed
    FROM ranked r
    WHERE r.rn = 1${f.search ? Prisma.sql` AND r.group_matches` : Prisma.empty}${keyset}
    ORDER BY r."startedAt" DESC, r."id" DESC
    LIMIT ${limit}
  `;
}

// Consolidated-entry count for the filter scope: the distinct groups holding at
// least one matching play — the same groups the page query lists.
function historyCountQuery(f: HistoryFilter): Prisma.Sql {
  return Prisma.sql`
    SELECT COUNT(DISTINCT ${HISTORY_GROUP_KEY_SQL})::int AS total
    FROM "PlayHistory" h
    WHERE ${f.scope}${f.search ? Prisma.sql` AND ${f.search}` : Prisma.empty}
  `;
}

export async function getMyWatchHistory(
  summonarrUserId: string,
  opts: { cursor?: string | null; mediaType?: string | null; search?: string | null } = {},
): Promise<MyWatchHistoryPage> {
  const ids = await resolveLinkedMediaServerUserIds(summonarrUserId);
  if (ids.length === 0) {
    return {
      linked: false,
      items: [],
      total: 0,
      nextCursor: null,
      pageSize: MY_HISTORY_PAGE_SIZE,
      stats: { plays: 0, playSeconds: 0 },
    };
  }

  // Every input rides a bound parameter (Prisma.sql): the mediaType is
  // whitelisted to the two enum literals, the search term is ILIKE-escaped and
  // length-bounded, the cursor is parsed into a Date + string, and the
  // linked-id list comes from the scope resolution above, never the request.
  const mediaType = opts.mediaType === "MOVIE" || opts.mediaType === "TV" ? opts.mediaType : null;
  const search = (opts.search?.trim() ?? "").slice(0, SEARCH_TERM_MAX_LEN);
  const filter = historyFilter(ids, mediaType, search);
  const cursor = parseHistoryCursor(opts.cursor);

  // Two aggregates, two deliberately different populations — do NOT collapse
  // them into one `aggregate()` call.
  //
  // `plays` counts WATCHED sessions only, matching getPlayStatsForServerUsers, so
  // this page and My Stats report the same "plays" number for the same account.
  // (Raw session counts are only used for technical/resource analytics.)
  //
  // `playSeconds` stays UNFILTERED, which is why the two pages already agreed
  // on watch time. A session that stopped below the watched threshold is still
  // time the person spent watching; excluding it would under-report the hours.
  //
  // The total and the stats describe the whole scope, not a page, so a cursor
  // page reuses what page one computed (historyScopeCached). Page one always
  // recomputes, so a fresh load is exact.
  const scopeKey = [...ids].sort().join(",");
  const cursorPage = cursor !== null;
  // At most TWO pooled connections per request: the page query beside the
  // scope figures, which run one after another. All four statements used to
  // start together, so two overlapping first-page loads wanted eight of the
  // pool's five connections.
  const scopeFigures = async () => {
    const total = await historyScopeCached(`total:${scopeKey}|${mediaType ?? ""}|${search}`, cursorPage, async () => {
      const totalRows = await prisma.$queryRaw<{ total: number }[]>(historyCountQuery(filter));
      return totalRows[0]?.total ?? 0;
    });
    const stats = await historyScopeCached(`stats:${scopeKey}`, cursorPage, async () => {
      const plays = await prisma.playHistory.count({
        where: { mediaServerUserId: { in: ids }, watched: true },
      });
      const timeAgg = await prisma.playHistory.aggregate({
        where: { mediaServerUserId: { in: ids } },
        _sum: { playDuration: true },
      });
      return { plays, playSeconds: timeAgg._sum.playDuration ?? 0 };
    });
    return { total, stats };
  };
  const [fetched, { total, stats }] = await Promise.all([
    prisma.$queryRaw<RawGroupedRow[]>(historyPageQuery(filter, cursor, MY_HISTORY_PAGE_SIZE + 1)),
    scopeFigures(),
  ]);

  // A cursor only when a further entry exists, so a last page that is exactly
  // full doesn't send the client after an empty one.
  const hasMore = fetched.length > MY_HISTORY_PAGE_SIZE;
  const rows = hasMore ? fetched.slice(0, MY_HISTORY_PAGE_SIZE) : fetched;
  const posters = await resolvePosterMap(rows);
  const items: MyWatchHistoryItem[] = rows.map((r) =>
    toHistoryItem(r, r, {
      playCount: r.play_count,
      totalPlaySeconds: r.total_play_duration,
      watched: r.group_watched,
      completed: r.group_completed,
    }, posters),
  );

  const last = hasMore ? rows[rows.length - 1] : null;
  return {
    linked: true,
    items,
    total,
    nextCursor: last ? `${last.startedAt.toISOString()}|${last.id}` : null,
    pageSize: MY_HISTORY_PAGE_SIZE,
    stats,
  };
}

// The list's scope-wide figures (the filtered entry total, the all-time stats)
// keyed by the linked id set + filters, so a link change is a new key. Valid
// within one activity-cache generation: a finalize, delete or restore bumps it
// (guardrail 19b) — the generation is read BEFORE computing and the value kept
// only if no bump landed meanwhile. The short TTL covers writes that don't bump
// it (a fix-match moving plays between groups). Process-wide (guardrail 27a).
const HISTORY_SCOPE_TTL_MS = 2 * 60 * 1000;
const HISTORY_SCOPE_MAX = 200;
const historyScopeCache = processSingleton(
  "my-watch-history:scopeCache",
  () => new Map<string, { generation: number; expiresAt: number; value: unknown }>(),
);

async function historyScopeCached<T>(key: string, reuse: boolean, compute: () => Promise<T>): Promise<T> {
  const generation = currentActivityGeneration();
  if (reuse) {
    const hit = historyScopeCache.get(key);
    if (hit && hit.generation === generation && hit.expiresAt > Date.now()) return hit.value as T;
    // Concurrent misses for one scope share a single computation (a load after
    // a cache clear carries a new generation, so it never joins an older one).
    return coalesce(`my-watch-history:scope:${generation}:${key}`, () => computeAndStore(key, generation, compute));
  }
  // A first page never reads the cache, but first pages that OVERLAP share the
  // computation already in flight: it is as fresh as their own would be, and a
  // burst of reloads costs one set of full-history statements, not one each.
  return coalesce(`my-watch-history:scope-fresh:${generation}:${key}`, () => computeAndStore(key, generation, compute));
}

async function computeAndStore<T>(key: string, generation: number, compute: () => Promise<T>): Promise<T> {
  const value = await compute();
  if (currentActivityGeneration() === generation) {
    historyScopeCache.delete(key);
    while (historyScopeCache.size >= HISTORY_SCOPE_MAX) {
      const oldest = historyScopeCache.keys().next().value;
      if (oldest === undefined) break;
      historyScopeCache.delete(oldest);
    }
    historyScopeCache.set(key, { generation, expiresAt: Date.now() + HISTORY_SCOPE_TTL_MS, value });
  }
  return value;
}

// One list/detail item from a play's identity columns (the representative row
// in the list, the group's anchor in the detail), the play that represents it
// (the newest) and the group's aggregates. The one mapper both paths use, so
// the two views of an entry can't drift.
function toHistoryItem(
  identity: Pick<
    RawGroupedRow,
    "tmdbId" | "mediaType" | "title" | "year" | "posterPath" | "seasonNumber" | "episodeNumber" | "episodeTitle"
  >,
  play: Pick<
    RawGroupedRow,
    "id" | "source" | "startedAt" | "stoppedAt" | "duration" | "playDuration" | "platform" | "player" | "device" | "playMethod"
  >,
  group: { playCount: number; totalPlaySeconds: number; watched: boolean; completed: boolean },
  posters: Record<string, string>,
): MyWatchHistoryItem {
  return {
    id: play.id,
    source: play.source,
    startedAt: play.startedAt.toISOString(),
    stoppedAt: play.stoppedAt.toISOString(),
    duration: play.duration,
    playDuration: play.playDuration,
    watched: group.watched,
    completed: group.completed,
    tmdbId: identity.tmdbId,
    mediaType: identity.mediaType,
    title: identity.title,
    year: identity.year,
    posterPath: identity.posterPath,
    seasonNumber: identity.seasonNumber,
    episodeNumber: identity.episodeNumber,
    episodeTitle: identity.episodeTitle,
    platform: play.platform,
    player: play.player,
    device: play.device,
    playMethod: play.playMethod,
    posterUrl: identity.tmdbId != null ? posters[posterPathKey(identity.tmdbId, identity.mediaType)] ?? null : null,
    playCount: group.playCount,
    totalPlaySeconds: group.totalPlaySeconds,
  };
}

// ── Entry detail (per-consolidated-entry play breakdown) ─────────────────────

// One session inside a consolidated entry — the per-play subset of the lean
// field set (the shared title/episode identity lives on the entry, not here).
export interface MyWatchHistoryPlay {
  id: string;
  source: string;
  startedAt: string;
  stoppedAt: string;
  duration: number;
  playDuration: number;
  watched: boolean;
  completed: boolean;
  platform: string | null;
  player: string | null;
  device: string | null;
  playMethod: string | null;
}

export interface MyWatchHistoryEntryDetail {
  // The consolidated entry (same shape as the list items — latest play as the
  // representative, group aggregates included).
  item: MyWatchHistoryItem;
  // Every play in the group, newest first, capped at MY_ENTRY_PLAYS_CAP. The
  // aggregates on `item` are exact even when this list is truncated.
  plays: MyWatchHistoryPlay[];
  firstStartedAt: string;
  lastStartedAt: string;
}

export const MY_ENTRY_PLAYS_CAP = 100;

// Fields needed to (a) rebuild the group key and (b) serve as the
// representative row. sourceItemId is key-input only — it never serializes.
const ANCHOR_SELECT = {
  id: true,
  source: true,
  startedAt: true,
  stoppedAt: true,
  duration: true,
  playDuration: true,
  watched: true,
  completed: true,
  tmdbId: true,
  mediaType: true,
  title: true,
  year: true,
  posterPath: true,
  seasonNumber: true,
  episodeNumber: true,
  episodeTitle: true,
  sourceItemId: true,
  serverInstance: true,
  platform: true,
  player: true,
  device: true,
  playMethod: true,
} as const;

// The identity ladder as data: which group a play belongs to. The list query
// writes the same ladder in SQL (HISTORY_GROUP_KEY_SQL) — a change to
// one rung there is a change here, or the list's count stops matching the detail.
type GroupIdentity =
  | { kind: "tmdb"; tmdbId: number; mediaType: "MOVIE" | "TV" | null; seasonNumber: number | null; episodeNumber: number | null }
  | { kind: "item"; source: string; serverInstance: string; sourceItemId: string }
  | { kind: "row"; id: string };

function groupIdentity(row: {
  id: string;
  source: string;
  serverInstance: string;
  tmdbId: number | null;
  mediaType: "MOVIE" | "TV" | null;
  seasonNumber: number | null;
  episodeNumber: number | null;
  sourceItemId: string | null;
}): GroupIdentity {
  if (row.tmdbId != null) {
    return { kind: "tmdb", tmdbId: row.tmdbId, mediaType: row.mediaType, seasonNumber: row.seasonNumber, episodeNumber: row.episodeNumber };
  }
  if (row.sourceItemId != null) {
    return { kind: "item", source: row.source, serverInstance: row.serverInstance, sourceItemId: row.sourceItemId };
  }
  return { kind: "row", id: row.id };
}

// The group's member rows (null-safe equality: Prisma turns a null into IS NULL,
// as COALESCE does in the SQL key).
function groupWhereFor(g: GroupIdentity): Prisma.PlayHistoryWhereInput {
  switch (g.kind) {
    case "tmdb":
      // Source-agnostic: a tmdbId is global, so the same film on either server
      // is one title.
      return { tmdbId: g.tmdbId, mediaType: g.mediaType, seasonNumber: g.seasonNumber, episodeNumber: g.episodeNumber };
    case "item":
      // serverInstance is part of the identity: a sourceItemId is only unique
      // within one server (two Plex servers reuse the same small ratingKeys), so
      // without it two unrelated titles would merge here.
      return { tmdbId: null, source: g.source, serverInstance: g.serverInstance, sourceItemId: g.sourceItemId };
    case "row":
      return { id: g.id };
  }
}

/**
 * Expand one consolidated entry into its full play-by-play breakdown. `rowId`
 * is any play id from the entry (clients pass the representative row's id).
 * Returns null — surfaced as 404 — when the row doesn't exist OR belongs to a
 * media-server user outside the caller's linked set, so foreign row ids are
 * indistinguishable from missing ones.
 *
 * The group membership mirrors the list query's identity ladder exactly:
 * tmdb identity (null-safe season/episode/mediaType equality, source-agnostic),
 * else same library item (source + serverInstance + sourceItemId), else the row
 * alone.
 */
export async function getMyWatchHistoryEntry(
  summonarrUserId: string,
  rowId: string,
): Promise<MyWatchHistoryEntryDetail | null> {
  const ids = await resolveLinkedMediaServerUserIds(summonarrUserId);
  if (ids.length === 0) return null;

  const anchor = await prisma.playHistory.findFirst({
    where: { id: rowId, mediaServerUserId: { in: ids } },
    select: ANCHOR_SELECT,
  });
  if (!anchor) return null;

  const scopedGroup: Prisma.PlayHistoryWhereInput = {
    AND: [{ mediaServerUserId: { in: ids } }, groupWhereFor(groupIdentity(anchor))],
  };

  const [playRows, agg, anyWatched, anyCompleted] = await Promise.all([
    prisma.playHistory.findMany({
      where: scopedGroup,
      select: {
        id: true,
        source: true,
        startedAt: true,
        stoppedAt: true,
        duration: true,
        playDuration: true,
        watched: true,
        completed: true,
        platform: true,
        player: true,
        device: true,
        playMethod: true,
      },
      orderBy: [{ startedAt: "desc" }, { id: "desc" }],
      take: MY_ENTRY_PLAYS_CAP,
    }),
    // Exact aggregates even when the play list is capped.
    prisma.playHistory.aggregate({
      where: scopedGroup,
      _count: { _all: true },
      _sum: { playDuration: true },
      _min: { startedAt: true },
      _max: { startedAt: true },
    }),
    // watched/completed are GROUP-wide flags, so they must be computed over the
    // whole group — not over `playRows`, which is capped at MY_ENTRY_PLAYS_CAP.
    // A group with more than that many plays whose only qualifying play sorts
    // outside the newest 100 would render as unwatched here while the list view
    // (bool_or over every row) shows it watched. Existence probes, not counts —
    // we only need the boolean, and they ride the same round trip.
    prisma.playHistory.findFirst({
      where: { AND: [scopedGroup, { watched: true }] },
      select: { id: true },
    }),
    prisma.playHistory.findFirst({
      where: { AND: [scopedGroup, { completed: true }] },
      select: { id: true },
    }),
  ]);

  const newest = playRows[0];
  if (!newest) return null;

  const posters: Record<string, string> =
    anchor.tmdbId != null ? await resolvePosterMap([anchor]) : {};
  const item = toHistoryItem(anchor, newest, {
    playCount: agg._count._all,
    totalPlaySeconds: agg._sum.playDuration ?? 0,
    watched: anyWatched !== null,
    completed: anyCompleted !== null,
  }, posters);

  return {
    item,
    plays: playRows.map((p) => ({
      id: p.id,
      source: p.source,
      startedAt: p.startedAt.toISOString(),
      stoppedAt: p.stoppedAt.toISOString(),
      duration: p.duration,
      playDuration: p.playDuration,
      watched: p.watched,
      completed: p.completed,
      platform: p.platform,
      player: p.player,
      device: p.device,
      playMethod: p.playMethod,
    })),
    firstStartedAt: (agg._min.startedAt ?? newest.startedAt).toISOString(),
    lastStartedAt: (agg._max.startedAt ?? newest.startedAt).toISOString(),
  };
}

// ── Personal play stats ──────────────────────────────────────────────────────

// The caller's OWN aggregate stats bundle, scoped through the SAME linked-
// identity resolution as getMyWatchHistory (the one chokepoint) — so a user's
// Plex + Jellyfin + email-matched history is unioned, and no request input can
// widen the scope (there is deliberately no userId param, exactly like
// GET /api/play-history/mine). Returns `linked: false` when the account has no
// linked media-server users yet, so the page can explain WHY it's empty instead
// of rendering a bare dashboard. When linked, `stats` is the full
// getPlayStatsForServerUsers bundle (totals, top media, 90-day series,
// platform/device mixes, day×hour heatmap, 365-day calendar).
export async function getMyPlayStats(
  summonarrUserId: string,
): Promise<{
  linked: boolean;
  stats: Awaited<ReturnType<typeof getPlayStatsForServerUsers>> | null;
}> {
  const ids = await resolveLinkedMediaServerUserIds(summonarrUserId);
  if (ids.length === 0) return { linked: false, stats: null };
  return { linked: true, stats: await getPlayStatsForServerUsers(ids) };
}

// The caller's OWN "Wrapped" year-in-review, scoped through the same linked-
// identity chokepoint. Returns the list of years that have data (for the year
// picker) alongside the chosen year's bundle. `linked: false` when the account
// has no linked media-server users; `year: null` (with data: null) when it's
// linked but has no watched plays in any year yet. The requested year is honored
// only if it appears in `years`, so a hand-typed `?year=` can't scope to a year
// with no data — it falls back to the most recent year on record.
export async function getMyWrapped(
  summonarrUserId: string,
  requestedYear?: number,
): Promise<{
  linked: boolean;
  years: number[];
  year: number | null;
  data: Awaited<ReturnType<typeof getWrappedForServerUsers>> | null;
}> {
  const ids = await resolveLinkedMediaServerUserIds(summonarrUserId);
  if (ids.length === 0) return { linked: false, years: [], year: null, data: null };
  // One zone for the year list and the year's bundle, so a zone change between
  // the two reads can't offer a year the bundle then counts differently.
  const timeZone = await getStatsTimeZone();
  const years = await getPlayYearsForServerUsers(ids, timeZone);
  if (years.length === 0) return { linked: true, years: [], year: null, data: null };
  const year = requestedYear && years.includes(requestedYear) ? requestedYear : years[0];
  return { linked: true, years, year, data: await getWrappedForServerUsers(ids, year, timeZone) };
}
