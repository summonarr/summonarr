// The re-push of stranded APPROVED requests (repushStranded,
// src/lib/sync-orchestrator-arr.ts) reads "the arr doesn't hold this title"
// off the wanted/available cache. On a Sonarr instance whose wanted read was
// PARTIAL this run, a series Sonarr holds may have no cache row (guardrail
// 14a), so absence there must not trigger a re-push — that would re-run the
// existing-series remediation every day and re-monitor seasons an admin
// unmonitored. A TV approval on a complete instance is still re-pushed.
//
// No DB / network: globalThis.prisma is a recording fake seeded before import.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
process.env.TRUST_PROXY = "true";

const errors: string[] = [];
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
console.warn = () => {};

type Row = { id: string; tmdbId: number; mediaType: string; arrInstance: string; qualityProfileId: number | null; requestedBy: string; createdAt: Date; approvedAt: Date | null };
let rows: Row[] = [];
const statusWrites: unknown[] = [];
const pushStamps: string[] = [];

(globalThis as unknown as { prisma: unknown }).prisma = {
  mediaRequest: {
    findMany: async () => rows,
    findUnique: async (args: { where: { id: string } }) => {
      const row = rows.find((r) => r.id === args.where.id);
      return row ? { status: "APPROVED" } : null;
    },
    update: async (args: { where: { id: string } }) => { pushStamps.push(args.where.id); return {}; },
    updateMany: async (args: unknown) => { statusWrites.push(args); return { count: 0 }; },
    updateManyAndReturn: async (args: unknown) => { statusWrites.push(args); return []; },
  },
  radarrAvailableItem: { findMany: async () => [] },
  radarrWantedItem: { findMany: async () => [] },
  sonarrAvailableItem: { findMany: async () => [] },
  sonarrWantedItem: { findMany: async () => [] },
  setting: { findUnique: async () => null, findMany: async () => [], findFirst: async () => null },
};

const { repushStranded } = await import("../src/lib/sync-orchestrator-arr.ts");
type ArrRefresh = Parameters<typeof repushStranded>[2];

const flags = { plexEnabled: false, jellyfinEnabled: false, radarrEnabled: true, sonarrEnabled: true };
function arrRefresh(partial: string[]): ArrRefresh {
  return {
    radarrWanted: 0, radarrSyncSucceeded: true, radarrSyncedSlugs: new Set([""]), radarrFailedSlugs: [],
    sonarrWanted: 0, sonarrSyncSucceeded: true, sonarrSyncedSlugs: new Set(["", "anime"]),
    sonarrPartialSlugs: new Set(partial), sonarrConfiguredSlugs: new Set(["", "anime"]), sonarrFailedSlugs: [],
  };
}
const row = (id: string, tmdbId: number, mediaType: string, arrInstance: string): Row => ({
  id, tmdbId, mediaType, arrInstance, qualityProfileId: null, requestedBy: "u1",
  createdAt: new Date("2026-01-01"), approvedAt: new Date("2026-01-02"),
});
const approved = (r: Row[]) => r as unknown as Parameters<typeof repushStranded>[0];

beforeEach(() => { rows = []; statusWrites.length = 0; pushStamps.length = 0; errors.length = 0; });

test("a TV approval absent from a PARTIAL Sonarr instance's cache is not re-pushed", async () => {
  rows = [row("tv-partial", 1399, "TV", "")];
  await repushStranded(approved(rows), flags, arrRefresh([""]));
  assert.deepEqual(pushStamps, [], "absence from a partial wanted read proves nothing; no push attempt this run");
});

test("only the partial instance waits: TV on a complete instance and movies are still re-pushed", async () => {
  rows = [row("tv-partial", 1399, "TV", ""), row("tv-complete", 1400, "TV", "anime"), row("movie", 550, "MOVIE", "")];
  await repushStranded(approved(rows), flags, arrRefresh([""]));
  assert.deepEqual([...pushStamps].sort(), ["movie", "tv-complete"]);
});

// The revert reads the same absence off the same cache (revertAvailable,
// src/lib/sync-orchestrator-marking.ts), so it waits for a complete read too.
const { revertAvailable } = await import("../src/lib/sync-orchestrator-marking.ts");
type RevertArgs = Parameters<typeof revertAvailable>;
const revertTv = async (partial: string[]) => {
  rows = [row("tv", 1399, "TV", ""), row("tv-anime", 1400, "TV", "anime"), row("movie", 550, "MOVIE", "")];
  statusWrites.length = 0;
  await revertAvailable(rows as unknown as RevertArgs[0], {
    flags,
    arr: arrRefresh(partial),
    coverage: { plexConfiguredEnabled: false, jellyfinConfiguredEnabled: false, plexUnionIncomplete: false, jellyfinUnionIncomplete: false },
    plex: { succeeded: false },
    jellyfin: { succeeded: false },
    arrPresence: { inRadarrSet: new Set<string>(), inSonarrSet: new Set<string>() },
    vis: { visibilityEnforced: false, presentForRequester: () => false },
  } as unknown as RevertArgs[1]);
  const text = JSON.stringify(statusWrites);
  return rows.map((r) => r.id).filter((id) => text.includes(`"${id}"`)).sort();
};

test("an AVAILABLE show absent from a PARTIAL Sonarr instance's cache is not demoted; complete instances and movies still are", async () => {
  assert.deepEqual(await revertTv([]), ["movie", "tv", "tv-anime"], "control: absence from complete reads demotes");
  assert.deepEqual(await revertTv([""]), ["movie", "tv-anime"]);
});
