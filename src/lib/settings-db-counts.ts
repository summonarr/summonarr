import { prisma } from "@/lib/prisma";
import { Prisma } from "@/generated/prisma";

// The settings System tab's database counts, each named beside its query. They
// run as ONE statement (readDbCounts) — one pooled connection, not ~35 queries
// queued on the pool's five — and the names come back as columns, so adding a
// count can't shift the label of the ones after it. Enum values are literals:
// a text parameter has no equality with a Postgres enum column.

// Tables counted several ways are read in ONE pass each: every figure is a
// FILTER over the same scan (null = every row), where a scalar subquery per
// figure scanned MediaRequest seven times and TmdbCache twice.
export function dbCountTables() {
  return {
    MediaRequest: {
      totalRequests: null,
      pendingRequests: Prisma.sql`"status" = 'PENDING'`,
      approvedRequests: Prisma.sql`"status" = 'APPROVED'`,
      availableRequests: Prisma.sql`"status" = 'AVAILABLE'`,
      declinedRequests: Prisma.sql`"status" = 'DECLINED'`,
      movieRequests: Prisma.sql`"mediaType" = 'MOVIE'`,
      tvRequests: Prisma.sql`"mediaType" = 'TV'`,
    },
    User: {
      totalUsers: null,
      adminUsers: Prisma.sql`"role" = 'ADMIN'`,
      issueAdminUsers: Prisma.sql`"role" = 'ISSUE_ADMIN'`,
      discordLinkedUsers: Prisma.sql`"discordId" IS NOT NULL`,
    },
    Issue: {
      totalIssues: null,
      openIssues: Prisma.sql`"status" = 'OPEN'`,
      inProgressIssues: Prisma.sql`"status" = 'IN_PROGRESS'`,
      resolvedIssues: Prisma.sql`"status" = 'RESOLVED'`,
    },
    TmdbCache: {
      tmdbCacheEntries: Prisma.sql`"key" NOT LIKE 'omdb:%'`,
      omdbCacheEntries: Prisma.sql`"key" LIKE 'omdb:%'`,
    },
    TmdbMediaCore: {
      tmdbCoreEntries: null,
      tmdbCoreMovies: Prisma.sql`"mediaType" = 'MOVIE'`,
      tmdbCoreTv: Prisma.sql`"mediaType" = 'TV'`,
    },
  } satisfies Record<string, Record<string, Prisma.Sql | null>>;
}

// The counts that are one figure per scan.
export function dbCountQueries(now: Date) {
  return {
    plexItems: Prisma.sql`SELECT COUNT(*) FROM "PlexLibraryItem"`,
    jellyfinItems: Prisma.sql`SELECT COUNT(*) FROM "JellyfinLibraryItem"`,

    // TV COVERAGE: both halves must come from the SAME population or the
    // ratio is meaningless — this pair used to read 1,798 / 1,796 because the
    // numerator counted DISTINCT tmdbId in TVEpisodeCache while the
    // denominator was a raw row count on the library table. Two ways they
    // drifted: the library tables are keyed [tmdbId, mediaType,
    // serverInstance] so a title on two servers counted twice, and
    // TVEpisodeCache has no serverInstance column and is only rewritten when
    // every configured instance's fetch succeeds (guardrail 35), so it lags
    // and retains rows for titles the library no longer holds.
    //
    // Denominator: DISTINCT shows in the library. Numerator: those of them
    // that actually have episode rows. The EXISTS makes covered ≤ total by
    // construction, so a stale episode-cache row can never push it over 100%.
    plexTvShows: Prisma.sql`SELECT COUNT(DISTINCT "tmdbId") FROM "PlexLibraryItem" WHERE "mediaType" = 'TV'`,
    jellyfinTvShows: Prisma.sql`SELECT COUNT(DISTINCT "tmdbId") FROM "JellyfinLibraryItem" WHERE "mediaType" = 'TV'`,
    plexShowsWithEps: Prisma.sql`
      SELECT COUNT(DISTINCT p."tmdbId")
      FROM "PlexLibraryItem" p
      WHERE p."mediaType" = 'TV'
        AND EXISTS (SELECT 1 FROM "TVEpisodeCache" e WHERE e."tmdbId" = p."tmdbId" AND e.source = 'plex')
    `,
    jellyfinShowsWithEps: Prisma.sql`
      SELECT COUNT(DISTINCT j."tmdbId")
      FROM "JellyfinLibraryItem" j
      WHERE j."mediaType" = 'TV'
        AND EXISTS (SELECT 1 FROM "TVEpisodeCache" e WHERE e."tmdbId" = j."tmdbId" AND e.source = 'jellyfin')
    `,

    upcomingItems: Prisma.sql`SELECT COUNT(*) FROM "UpcomingCacheItem"`,
    episodeCacheEntries: Prisma.sql`SELECT COUNT(*) FROM "TVEpisodeCache"`,
    radarrWanted: Prisma.sql`SELECT COUNT(*) FROM "RadarrWantedItem"`,
    radarrAvailable: Prisma.sql`SELECT COUNT(*) FROM "RadarrAvailableItem"`,
    sonarrWanted: Prisma.sql`SELECT COUNT(*) FROM "SonarrWantedItem"`,
    sonarrAvailable: Prisma.sql`SELECT COUNT(*) FROM "SonarrAvailableItem"`,
    deletionVotes: Prisma.sql`SELECT COUNT(*) FROM "DeletionVote"`,
    playHistoryEntries: Prisma.sql`SELECT COUNT(*) FROM "PlayHistory"`,
    mediaServerUsers: Prisma.sql`SELECT COUNT(*) FROM "MediaServerUser"`,
    discordCacheEntries: Prisma.sql`SELECT COUNT(*) FROM "DiscordSearchCache" WHERE "expiresAt" > ${now}`,
  };
}

type Tables = ReturnType<typeof dbCountTables>;
type FoldedName = { [T in keyof Tables]: keyof Tables[T] }[keyof Tables];

export type DbCounts = { [K in keyof ReturnType<typeof dbCountQueries> | FoldedName]: number };

export async function readDbCounts(now: Date): Promise<DbCounts> {
  const queries = dbCountQueries(now);
  const scalarNames = Object.keys(queries) as Array<keyof typeof queries>;
  const tables: Record<string, Record<string, Prisma.Sql | null>> = dbCountTables();
  const foldedNames = Object.values(tables).flatMap((counts) => Object.keys(counts));
  // One derived table per folded table; each is an aggregate with no GROUP BY,
  // so exactly one row, and the cross join is one row too.
  const passes = Object.entries(tables).map(([table, counts], i) => {
    const columns = Object.entries(counts).map(([name, filter]) =>
      filter
        ? Prisma.sql`COUNT(*) FILTER (WHERE ${filter}) AS ${Prisma.raw(`"${name}"`)}`
        : Prisma.sql`COUNT(*) AS ${Prisma.raw(`"${name}"`)}`,
    );
    return Prisma.sql`(SELECT ${Prisma.join(columns)} FROM ${Prisma.raw(`"${table}"`)}) ${Prisma.raw(`t${i}`)}`;
  });
  const scalars = scalarNames.map((name) => Prisma.sql`(${queries[name]}) AS ${Prisma.raw(`"${name}"`)}`);
  // One Prisma.sql value (guardrail 23a). The table names and aliases are the
  // constant keys above, never input.
  const rows = await prisma.$queryRaw<Array<Record<string, bigint | number | null>>>(
    Prisma.sql`SELECT ${Prisma.join([Prisma.raw("*"), ...scalars])} FROM ${Prisma.join(passes, " CROSS JOIN ")}`,
  );
  const row = rows[0] ?? {};
  return Object.fromEntries([...foldedNames, ...scalarNames].map((name) => [name, Number(row[name] ?? 0)])) as DbCounts;
}
