// The TVEpisodeCache whole-source rewrite: a staged swap that skips an
// unchanged set by comparing digests (guardrails 4, 13 and 35).
import { createHash, randomUUID } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { Prisma } from "@/generated/prisma";
import { warnOnChange, forgetWarnOnChange } from "@/lib/log-dedup";
import { BATCH_TX_TIMEOUT, CREATE_MANY_BATCH, batchCreateMany, type LibraryTxClient } from "@/lib/batch-write";

/**
 * One episode row as the sync arms build it — the source column is added here.
 * The sync knows only WHICH episodes a server holds and when each arrived; the
 * descriptive columns (EPISODE_METADATA_COLUMNS) are written only by the season
 * view's TMDB warm (tv-season-warm.ts), so they are not part of a sync row and a
 * rewrite carries them over from the stored row instead of wiping them.
 */
export interface EpisodeCacheRow {
  tmdbId: number;
  seasonNumber: number;
  episodeNumber: number;
  addedAt?: Date | null;
}

/**
 * The TVEpisodeCache columns the sync never writes: the season view's TMDB warm
 * fills them. Every sync write keeps the stored values for an episode it
 * re-writes, so a warmed season stays warm across syncs.
 */
export const EPISODE_METADATA_COLUMNS = ["episodeName", "airDate", "stillPath", "runtime", "overview"] as const;

/** Only the columns a sync owns, whatever else the caller's objects carry. */
function syncColumns(r: EpisodeCacheRow): Required<EpisodeCacheRow> {
  return { tmdbId: r.tmdbId, seasonNumber: r.seasonNumber, episodeNumber: r.episodeNumber, addedAt: r.addedAt ?? null };
}

/**
 * Several servers of one source can hold the same episode. The staging insert
 * skips duplicates (first row wins), which would keep whichever server's
 * `addedAt` happened to come first; the never-watched report dates a season by
 * the EARLIEST arrival, so carry that onto the surviving row. Every other field
 * keeps the first row's value, exactly as before.
 */
export function earliestAddedPerEpisode<T extends EpisodeCacheRow>(rows: T[]): T[] {
  const byKey = new Map<string, T>();
  for (const r of rows) {
    const key = `${r.tmdbId}:${r.seasonNumber}:${r.episodeNumber}`;
    const prev = byKey.get(key);
    if (!prev) byKey.set(key, r);
    else if (r.addedAt && (!prev.addedAt || r.addedAt < prev.addedAt)) byKey.set(key, { ...prev, addedAt: r.addedAt });
  }
  return byKey.size === rows.length ? rows : [...byKey.values()];
}

/** Staged rows older than this belong to a run that died before its finally block. */
const EPISODE_STAGING_SWEEP_MS = 60 * 60_000;

/**
 * One episode row as text, field by field, for the unchanged-set check below.
 * MUST produce, character for character, what EPISODE_ROW_TEXT_SQL produces for
 * the same row once stored — tests/db/episode-cache-digest.test.mts proves the
 * two agree on a real Postgres. Only the columns a sync writes: the metadata
 * columns belong to the TMDB warm, and digesting them made every warmed set
 * read as changed, so the skip never fired and each rewrite wiped the warm.
 * `-` stands for null. A disagreement here can only cost the skip, never
 * correctness: a mismatch means "rewrite", which is the old behaviour.
 */
function episodeRowText(r: EpisodeCacheRow): string {
  const added = r.addedAt == null ? "-" : String(new Date(r.addedAt).getTime());
  return [
    String(r.tmdbId),
    String(r.seasonNumber),
    String(r.episodeNumber),
    added,
  ].join("|");
}

/**
 * The SQL twin of episodeRowText, over a stored TVEpisodeCache row. Covers every
 * column a sync row carries (EpisodeCacheRow) — never `source`, which the WHERE
 * fixes, and never EPISODE_METADATA_COLUMNS, which the swap carries over from
 * the stored rows. A column added to EpisodeCacheRow must be added here and to
 * episodeRowText, or a change in it alone would read as "unchanged" —
 * tests/episode-cache-swap.test.mts fails when the lists drift.
 * `addedAt` is timestamp(3), so epoch × 1000 is the exact JS getTime().
 */
const EPISODE_ROW_TEXT_SQL = Prisma.sql`
  "tmdbId"::text || '|' || "seasonNumber"::text || '|' || "episodeNumber"::text
  || '|' || coalesce(round(extract(epoch from "addedAt") * 1000)::bigint::text, '-')
`;

/** Row count plus an order-independent digest of an episode set (null when empty). */
export interface EpisodeCacheDigest {
  rows: number;
  digest: string | null;
}

/**
 * Digest of the rows a rewrite would store: md5 of each row's text, sorted, then
 * md5 of the concatenation. Sorting makes it independent of row order; the hex
 * digests sort the same in JS and under `COLLATE "C"`. Pass rows AFTER
 * earliestAddedPerEpisode — that is the set the swap writes.
 */
export function episodeCacheDigest(rows: readonly EpisodeCacheRow[]): EpisodeCacheDigest {
  if (rows.length === 0) return { rows: 0, digest: null };
  const hashes = rows.map((r) => createHash("md5").update(episodeRowText(r), "utf8").digest("hex"));
  hashes.sort();
  return { rows: rows.length, digest: createHash("md5").update(hashes.join(""), "utf8").digest("hex") };
}

/**
 * The same digest, computed by Postgres over what the table holds for `source`
 * now. Read-only: one pass over the source's rows, no writes.
 */
async function storedEpisodeCacheDigest(source: "plex" | "jellyfin"): Promise<EpisodeCacheDigest | null> {
  const result = await prisma.$queryRaw<Array<{ rows: unknown; digest: unknown }>>(Prisma.sql`
    SELECT count(*)::int AS "rows",
           md5(string_agg(h, '' ORDER BY h COLLATE "C")) AS "digest"
    FROM (
      SELECT md5(${EPISODE_ROW_TEXT_SQL}) AS h
      FROM "TVEpisodeCache"
      WHERE "source" = ${source}
    ) t
  `);
  const row = Array.isArray(result) ? result[0] : undefined;
  if (!row || typeof row.rows !== "number") return null;
  if (row.digest !== null && typeof row.digest !== "string") return null;
  return { rows: row.rows, digest: row.digest };
}

/**
 * True only when the table already holds exactly `rows` for `source`, so the
 * rewrite would change nothing. Every doubt answers false — the caller then
 * rewrites, as it always did. A failed comparison is warned once per change of
 * error (guardrail 7b): it would otherwise recur on every sync and silently
 * turn the skip off.
 */
async function episodeCacheUnchanged(source: "plex" | "jellyfin", rows: readonly EpisodeCacheRow[]): Promise<boolean> {
  const key = `episode-cache-digest:${source}`;
  let stored: EpisodeCacheDigest | null;
  try {
    stored = await storedEpisodeCacheDigest(source);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    warnOnChange(key, msg, `[episode-cache] could not compare the stored ${source} episodes, rewriting them: ${msg}`);
    return false;
  }
  forgetWarnOnChange(key);
  if (!stored) return false;
  const fresh = episodeCacheDigest(rows);
  return stored.rows === fresh.rows && stored.digest === fresh.digest;
}

/**
 * Advisory lock 2002,1 (plex) / 2002,2 (jellyfin): every write to one source's
 * TVEpisodeCache rows serializes on it — the whole-namespace swap below, the
 * Jellyfin Resync's recent-only scoped rewrite and fix-match. Named here so no
 * writer re-types the pair. Literals: pg_advisory_xact_lock has no
 * (int, bigint) overload, so a parameterised objId fails to resolve the
 * function.
 */
export async function lockEpisodeCacheInTx(tx: Pick<LibraryTxClient, "$executeRaw">, source: "plex" | "jellyfin"): Promise<void> {
  if (source === "plex") await tx.$executeRaw`SELECT pg_advisory_xact_lock(2002, 1)`;
  else await tx.$executeRaw`SELECT pg_advisory_xact_lock(2002, 2)`;
}

/**
 * An empty episode set from a source whose TV library still holds rows is not
 * proof that the episodes are gone (a scan in progress, a recreated library), so
 * the replace is held. The library rows decide, never the cache's own: once the
 * source's last TV library is removed its rows go, and the episodes must go too —
 * nothing else would ever clear them.
 */
export async function emptyEpisodeReplaceHeld(source: "plex" | "jellyfin"): Promise<boolean> {
  const tvRows = source === "plex"
    ? await prisma.plexLibraryItem.count({ where: { mediaType: "TV" } })
    : await prisma.jellyfinLibraryItem.count({ where: { mediaType: "TV" } });
  if (tvRows === 0) return false;
  console.warn(`[episode-cache] ${source} returned no episodes while its TV library holds titles — left untouched.`);
  return true;
}

// The visible swap: one short transaction under the source's lock, deleting the
// source's rows and copying this run's staged rows in, all server-side. Under
// the lock, and before the delete, each staged episode takes the metadata its
// stored row holds (the season view's TMDB warm wrote it; the sync has none), so
// an episode that survives the rewrite keeps it. Staged rows start with every
// metadata column null, so the UPDATE only ever copies stored values in.
async function swapStagedEpisodes(source: "plex" | "jellyfin", runId: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await lockEpisodeCacheInTx(tx, source);
    await tx.$executeRaw`
      UPDATE "TVEpisodeCacheStaging" AS s
      SET "episodeName" = c."episodeName", "airDate" = c."airDate", "stillPath" = c."stillPath",
          "runtime" = c."runtime", "overview" = c."overview"
      FROM "TVEpisodeCache" AS c
      WHERE s."runId" = ${runId} AND c."source" = s."source" AND c."tmdbId" = s."tmdbId"
        AND c."seasonNumber" = s."seasonNumber" AND c."episodeNumber" = s."episodeNumber"
    `;
    // Prisma, not raw SQL: the delete is server-side either way, and keeping it
    // as a model call leaves the whole-namespace replace visible to the suites
    // that pin "exactly one delete, scoped to this source".
    await tx.tVEpisodeCache.deleteMany({ where: { source } });
    await tx.$executeRaw`
      INSERT INTO "TVEpisodeCache" ("source", "tmdbId", "seasonNumber", "episodeNumber", "episodeName", "airDate", "stillPath", "runtime", "overview", "addedAt")
      SELECT "source", "tmdbId", "seasonNumber", "episodeNumber", "episodeName", "airDate", "stillPath", "runtime", "overview", "addedAt"
      FROM "TVEpisodeCacheStaging" WHERE "runId" = ${runId}
    `;
  }, { timeout: BATCH_TX_TIMEOUT });
}

/**
 * Replace every TVEpisodeCache row for one source, atomically, WITHOUT holding a
 * transaction open for the data transfer.
 *
 * The shape this replaces was `deleteMany` + chunked `createMany` inside ONE
 * interactive transaction. That pushes the entire episode set over the wire with
 * the transaction open, so its cost grows with the library: on a large one it
 * exceeded the 30s budget (observed 35,689ms → Prisma P2028), the transaction
 * rolled back, and the episode cache silently stopped updating — permanently,
 * because every later run failed at the same size. It also pinned one of the
 * pool's 5 connections for those 35s, which is what produced "Unable to start a
 * transaction in the given time" in the 5s play-history poller (guardrail 19's
 * sole writer of Jellyfin history).
 *
 * Now the expensive half runs OUTSIDE any transaction, one statement per chunk,
 * so a pooled connection is handed back between chunks. The transaction holds
 * only a DELETE and an INSERT ... SELECT, both server-side, moving no rows over
 * the wire — so its duration tracks the database's own work, not the network.
 *
 * Atomicity is unchanged, which guardrail 35 requires: readers still see either
 * the whole previous set or the whole new one, never a partial union, because
 * the visible swap is one transaction under the same advisory lock as before.
 *
 * `runId` scopes the staged rows to THIS call. Concurrent whole-table rewrites
 * of one source are reachable (the hourly orchestrator holds lock 2000, but the
 * admin "Resync" routes do not take it), and without the scope they would mix
 * their rows in staging and swap across a blend of both.
 *
 * An UNCHANGED set is not rewritten (returns "unchanged"). A Plex timeline event
 * starts a full sync, so on a busy server this ran several times an hour, each
 * time staging, swapping and un-staging every episode of the source (~75k rows
 * per source on a large library, observed 2026-11) to land the same contents.
 * The check compares this call's rows with what the table holds now, computed
 * by Postgres, so it holds no matter who wrote the table last (fix-match, the
 * Jellyfin recent-only path, a restore): it skips only when the swap would leave
 * every row byte-identical. The metadata the season page's TMDB warm writes is
 * not compared and is carried over by the swap, so it never forces a rewrite.
 * It runs before the swap's lock, as the fetch that produced `rows` always did; a write that
 * lands in between is ordered as if it came after this sync.
 */
export async function replaceEpisodeCacheForSource(
  source: "plex" | "jellyfin",
  rows: EpisodeCacheRow[],
): Promise<"replaced" | "unchanged"> {
  const runId = randomUUID();

  // A run killed mid-flight (container restart, lock timeout) leaves its staged
  // rows behind; nothing else would ever collect them. Best-effort so a sweep
  // failure can never block the rewrite it precedes.
  await prisma.tVEpisodeCacheStaging
    .deleteMany({ where: { createdAt: { lt: new Date(Date.now() - EPISODE_STAGING_SWEEP_MS) } } })
    .catch((err) => warnOnChange("episode-cache:staging-sweep", String(err), `[episode-cache] staging sweep failed: ${String(err)}`));

  const toWrite = earliestAddedPerEpisode(rows);
  // An empty successful fetch is not proof the library holds no episodes (a
  // scan in progress, a recreated library): see emptyEpisodeReplaceHeld.
  if (toWrite.length === 0 && (await emptyEpisodeReplaceHeld(source))) return "unchanged";
  if (await episodeCacheUnchanged(source, toWrite)) return "unchanged";

  try {
    await batchCreateMany(
      prisma.tVEpisodeCacheStaging,
      toWrite.map((r) => ({ ...syncColumns(r), runId, source })),
    );

    await swapStagedEpisodes(source, runId);
  } finally {
    // Drop this run's staged rows even when the swap threw, so a failed rewrite
    // does not leave a full copy of the library sitting in staging until the sweep.
    await prisma.tVEpisodeCacheStaging.deleteMany({ where: { runId } }).catch((err) =>
      warnOnChange("episode-cache:staging-cleanup", String(err), `[episode-cache] staging cleanup failed: ${String(err)}`));
  }
  return "replaced";
}

/** One season's slice of a recent-only delete: exact episodes, never the whole show. */
export interface RecentEpisodeScope {
  tmdbId: number;
  seasonNumber: number;
  episodeNumber: { in: number[] };
}

/**
 * The recent-only delete as statements of at most `maxParams` bind parameters
 * each (two per season scope plus one per episode number; the caller's `source`
 * is one more). A season too long for what is left of a statement continues in
 * the next. Every (tmdbId, season, episode) appears in exactly one statement.
 */
export function recentEpisodeDeleteBatches(
  episodes: readonly EpisodeCacheRow[],
  maxParams: number = CREATE_MANY_BATCH,
): RecentEpisodeScope[][] {
  const bySeason = new Map<string, { tmdbId: number; seasonNumber: number; episodeNumbers: number[] }>();
  for (const e of episodes) {
    const key = `${e.tmdbId}:${e.seasonNumber}`;
    const group = bySeason.get(key);
    if (group) group.episodeNumbers.push(e.episodeNumber);
    else bySeason.set(key, { tmdbId: e.tmdbId, seasonNumber: e.seasonNumber, episodeNumbers: [e.episodeNumber] });
  }
  // A scope costs its two keys plus at least one episode number.
  const budget = Math.max(3, maxParams);
  const batches: RecentEpisodeScope[][] = [];
  let current: RecentEpisodeScope[] = [];
  let used = 0;
  for (const g of bySeason.values()) {
    let from = 0;
    while (from < g.episodeNumbers.length) {
      if (budget - used < 3) {
        batches.push(current);
        current = [];
        used = 0;
      }
      const take = Math.min(g.episodeNumbers.length - from, budget - used - 2);
      current.push({ tmdbId: g.tmdbId, seasonNumber: g.seasonNumber, episodeNumber: { in: g.episodeNumbers.slice(from, from + take) } });
      used += 2 + take;
      from += take;
    }
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/**
 * The recent-only episode write (guardrail 13): insert-only within the window,
 * so an empty list writes nothing. Otherwise the delete is scoped to the exact
 * (tmdbId, season, episode) tuples about to be re-inserted, NOT to the whole
 * tmdbId: a recent window returns only the copies of a show added lately, so a
 * copy in another library or section (guardrails 37 / 37c) contributes no
 * episodes here, and a tmdbId-wide delete would wipe its seasons until the next
 * full rebuild. Removed episodes are the full path's job. One transaction, under
 * the source's episode-cache lock. The window can still be a whole library (a
 * metadata refresh re-saves every series), so the read and the delete run as
 * several statements, one after another (guardrail 23c), each well under
 * Postgres's bind-parameter limit.
 *
 * A re-inserted episode keeps what its stored row knew: the EARLIEST addedAt of
 * the two (a recent window sees only the newest copy, and the never-watched
 * report dates a season by the first arrival — the full path's rule), and the
 * metadata the season view's TMDB warm wrote (the sync has none).
 */
export async function mergeRecentEpisodesForSource(
  source: "plex" | "jellyfin",
  episodes: readonly EpisodeCacheRow[],
): Promise<void> {
  if (episodes.length === 0) return;
  // One row per episode with the earliest addedAt, like the replace path, so the
  // same episode gets the same addedAt whichever sync wrote it.
  const fresh = earliestAddedPerEpisode([...episodes]).map(syncColumns);
  const deleteBatches = recentEpisodeDeleteBatches(fresh);
  const runId = randomUUID();

  await prisma.tVEpisodeCacheStaging
    .deleteMany({ where: { createdAt: { lt: new Date(Date.now() - EPISODE_STAGING_SWEEP_MS) } } })
    .catch((err) => warnOnChange("episode-cache:staging-sweep", String(err), `[episode-cache] staging sweep failed: ${String(err)}`));

  try {
    // Stage OUTSIDE the transaction, like the whole-source replace: a window
    // the size of a library used to push every row over the wire with the 30s
    // transaction open.
    await batchCreateMany(
      prisma.tVEpisodeCacheStaging,
      fresh.map((r) => ({ ...r, runId, source })),
    );

    await prisma.$transaction(async (tx) => {
      await lockEpisodeCacheInTx(tx, source);
      // Carry metadata and the earliest addedAt from the stored row, under the
      // lock and before the scoped delete — the replace path's rule.
      await tx.$executeRaw`
        UPDATE "TVEpisodeCacheStaging" AS s
        SET "episodeName" = c."episodeName", "airDate" = c."airDate", "stillPath" = c."stillPath",
            "runtime" = c."runtime", "overview" = c."overview",
            "addedAt" = CASE
              WHEN c."addedAt" IS NULL THEN s."addedAt"
              WHEN s."addedAt" IS NULL THEN c."addedAt"
              WHEN c."addedAt" < s."addedAt" THEN c."addedAt"
              ELSE s."addedAt"
            END
        FROM "TVEpisodeCache" AS c
        WHERE s."runId" = ${runId} AND c."source" = s."source" AND c."tmdbId" = s."tmdbId"
          AND c."seasonNumber" = s."seasonNumber" AND c."episodeNumber" = s."episodeNumber"
      `;
      for (const scopes of deleteBatches) {
        await tx.tVEpisodeCache.deleteMany({ where: { source, OR: scopes } });
      }
      await tx.$executeRaw`
        INSERT INTO "TVEpisodeCache" ("source", "tmdbId", "seasonNumber", "episodeNumber", "episodeName", "airDate", "stillPath", "runtime", "overview", "addedAt")
        SELECT "source", "tmdbId", "seasonNumber", "episodeNumber", "episodeName", "airDate", "stillPath", "runtime", "overview", "addedAt"
        FROM "TVEpisodeCacheStaging" WHERE "runId" = ${runId}
      `;
    }, { timeout: BATCH_TX_TIMEOUT });
  } finally {
    await prisma.tVEpisodeCacheStaging.deleteMany({ where: { runId } }).catch((err) =>
      warnOnChange("episode-cache:staging-cleanup", String(err), `[episode-cache] staging cleanup failed: ${String(err)}`));
  }
}

