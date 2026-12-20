// The database half of the activity pages' title-only tmdbId fallback. The
// keying rules are activity-title-resolve.ts (pure); this module runs the reads
// both admin activity pages share, so the overview and the per-user page can't
// answer the same unmapped title differently.
import { Prisma } from "@/generated/prisma";
import { prisma } from "./prisma";
import {
  addUnambiguousTitleResolutions,
  titleResolveKey,
  titleWhereDisjuncts,
  toActivityMediaType,
  unresolvedPairs,
  type TitleResolveMap,
  type UnmappedTitlePair,
} from "./activity-title-resolve";

// The newest resolved play each PAIR admits, per media type. Every pair is its
// own branch of a UNION ALL tagged with the pair's index, and DISTINCT ON runs
// over (pair, mediaType): a pair's year narrowing therefore only ever chooses
// that pair's answer. One DISTINCT ON over (title, mediaType) across an OR of
// the pairs let a row one pair's year admitted answer another pair of the same
// title (a type-less 2021 "Dune" play resolving the typed 1984 ones). DISTINCT
// ON keeps one row per group in Postgres: Prisma's `distinct` fetched EVERY
// matching play and de-duplicated in memory. One Prisma.sql value, never a
// tagged template with a fragment (guardrail 23a).
export async function latestResolvedByPair(
  pairs: readonly UnmappedTitlePair[],
): Promise<{ pair: number; title: string; tmdbId: number; mediaType: string | null }[]> {
  if (pairs.length === 0) return [];
  // The pair scoping comes from titleWhereDisjuncts, so this query and the map
  // keying (activity-title-resolve) can't drift apart.
  // A pair with a known year skips plays recorded under another year (a remake
  // resolved on someone's play); plays with no year still count.
  const branches = titleWhereDisjuncts(pairs).map((d, i) => {
    const year = pairs[i].year;
    const byYear = year ? Prisma.sql` AND ("year" IS NULL OR "year" = ${year})` : Prisma.empty;
    const where = d.mediaType
      ? Prisma.sql`("title" = ${d.title} AND "mediaType" = CAST(${d.mediaType} AS "MediaType")${byYear})`
      : Prisma.sql`("title" = ${d.title}${byYear})`;
    return Prisma.sql`SELECT ${i}::int AS "pair", "title", "tmdbId", "mediaType", "startedAt"
      FROM "PlayHistory" WHERE "tmdbId" IS NOT NULL AND ${where}`;
  });
  return prisma.$queryRaw<{ pair: number; title: string; tmdbId: number; mediaType: string | null }[]>(Prisma.sql`
    SELECT DISTINCT ON ("pair", "mediaType") "pair", "title", "tmdbId", "mediaType"::text AS "mediaType"
    FROM (${Prisma.join(branches, " UNION ALL ")}) AS "matched"
    ORDER BY "pair", "mediaType", "startedAt" DESC
  `);
}

// Files each pair's answer under the pair's OWN key, never the row's: a typed
// pair's under its type, a type-less pair's under `:<title>`, where a
// type-less lookup reads first. Among a type-less pair's rows a type-less play
// wins, then MOVIE, then TV — the order lookupTitleResolution falls back in.
const TYPELESS_PREFERENCE = [null, "MOVIE", "TV"] as const;
function addPairResolutions(
  map: TitleResolveMap,
  pairs: readonly UnmappedTitlePair[],
  rows: readonly { pair: number; tmdbId: number | null; mediaType: string | null }[],
): void {
  const byPair = new Map<number, { tmdbId: number | null; mediaType: string | null }[]>();
  for (const r of rows) {
    const list = byPair.get(r.pair) ?? [];
    list.push(r);
    byPair.set(r.pair, list);
  }
  pairs.forEach((p, i) => {
    const list = byPair.get(i);
    if (!list) return;
    const key = titleResolveKey(p.title, p.mediaType);
    if (key in map) return;
    const pick = p.mediaType
      ? list.find((r) => toActivityMediaType(r.mediaType) === p.mediaType)
      : TYPELESS_PREFERENCE.map((t) => list.find((r) => toActivityMediaType(r.mediaType) === t)).find((r) => r);
    if (pick && pick.tmdbId != null) map[key] = { tmdbId: pick.tmdbId, mediaType: toActivityMediaType(pick.mediaType) };
  });
}

// Every library row carrying one of the still-unresolved titles, on either
// server. Ordered so the read is deterministic; the ambiguity rule below never
// depends on which row came first.
async function libraryRowsByTitle(
  pairs: readonly UnmappedTitlePair[],
): Promise<{ title: string | null; tmdbId: number; mediaType: string | null; year: string | null }[]> {
  const where = { OR: titleWhereDisjuncts(pairs) };
  const select = { title: true, tmdbId: true, mediaType: true, year: true } as const;
  const orderBy = [{ tmdbId: "asc" as const }, { mediaType: "asc" as const }];
  const [plex, jellyfin] = await Promise.all([
    prisma.plexLibraryItem.findMany({ where, select, orderBy }),
    prisma.jellyfinLibraryItem.findMany({ where, select, orderBy }),
  ]);
  return [...plex, ...jellyfin];
}

/**
 * tmdbIds for unmapped (title, mediaType) pairs: the newest resolved play of
 * each pair first, then, with `libraryFallback`, the library tables for what
 * play history couldn't answer. A library title held under two different
 * tmdbIds (a remake, two shows sharing a name) is narrowed by the play's year
 * when it has one, and otherwise left unresolved rather than linked to
 * whichever row the read returned first.
 */
export async function resolveTitlesToTmdb(
  pairs: readonly UnmappedTitlePair[],
  opts: { libraryFallback: boolean },
): Promise<TitleResolveMap> {
  const map: TitleResolveMap = {};
  if (pairs.length === 0) return map;
  addPairResolutions(map, pairs, await latestResolvedByPair(pairs));
  if (!opts.libraryFallback) return map;
  const stillUnmapped = unresolvedPairs(map, pairs);
  if (stillUnmapped.length > 0) addUnambiguousTitleResolutions(map, await libraryRowsByTitle(stillUnmapped), stillUnmapped);
  return map;
}
