// The "now available" vote wipe (clearDeletionVotesForTmdbs,
// src/lib/notify-available.ts) and the re-arm of a pre-upgrade threshold
// marker (rearmLockedVoteAlerts, src/lib/deletion-vote-threshold.ts).
//
// A flip to AVAILABLE spends the votes cast against a copy that left the
// library and came back — not the votes on a title that was in the library
// the whole time (a series finishing its episodes, an HD copy beside a 4K
// request). The title's arrival is the earliest `addedAt` among its library
// rows; no row ⇒ arriving now ⇒ every vote goes.
//
// No DB: prisma's models and $transaction are shadowed in memory.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.TOKEN_ENCRYPTION_KEY ??= "ab".repeat(32);
process.env.DATABASE_URL ??= "postgresql://unit:unit@127.0.0.1:9/never_connects";

const errors: string[] = [];
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaClientMethod, shadowPrismaModel } = await import("./_helpers.mts");
const { clearDeletionVotesForTmdbs } = await import("../src/lib/notify-available.ts");
const { rearmLockedVoteAlerts } = await import("../src/lib/deletion-vote-threshold.ts");
const { DELETION_VOTE_THRESHOLD_KEY, deletionVoteMarkerKey } = await import("../src/lib/deletion-vote-keys.ts");

type MT = "MOVIE" | "TV";
type Vote = { userId: string; tmdbId: number; mediaType: MT; createdAt: Date };
type LibRow = { tmdbId: number; mediaType: MT; serverInstance: string; addedAt: Date | null };
type VoteWhere = { tmdbId?: number; mediaType?: string; createdAt?: { lt: Date } };

let votes: Vote[] = [];
let plexRows: LibRow[] = [];
let jellyfinRows: LibRow[] = [];
const settings = new Map<string, string>();
const ops: string[] = [];

const matches = (v: Vote, w: VoteWhere) =>
  (w.tmdbId === undefined || v.tmdbId === w.tmdbId) &&
  (w.mediaType === undefined || v.mediaType === w.mediaType) &&
  (!w.createdAt || v.createdAt < w.createdAt.lt);

const deletionVote = {
  deleteMany: async ({ where }: { where: VoteWhere }) => {
    ops.push(`deleteVotes ${where.tmdbId}`);
    const before = votes.length;
    votes = votes.filter((v) => !matches(v, where));
    return { count: before - votes.length };
  },
  count: async ({ where }: { where: VoteWhere }) => {
    ops.push(`count ${where.tmdbId}`);
    return votes.filter((v) => matches(v, where)).length;
  },
};
const setting = {
  findUnique: async ({ where }: { where: { key: string } }) => {
    const value = settings.get(where.key);
    return value === undefined ? null : { key: where.key, value };
  },
  deleteMany: async ({ where }: { where: { key: string } }) => {
    ops.push(`deleteMarker ${where.key}`);
    return { count: settings.delete(where.key) ? 1 : 0 };
  },
};
const libraryStub = (rows: () => LibRow[]) => ({
  findMany: async ({ where }: { where: { mediaType: MT; tmdbId: { in: number[] } } }) =>
    rows()
      .filter((r) => r.mediaType === where.mediaType && where.tmdbId.in.includes(r.tmdbId))
      .map((r) => ({ tmdbId: r.tmdbId, addedAt: r.addedAt })),
});
shadowPrismaModel(prisma, "deletionVote", deletionVote);
shadowPrismaModel(prisma, "setting", setting);
shadowPrismaModel(prisma, "plexLibraryItem", libraryStub(() => plexRows));
shadowPrismaModel(prisma, "jellyfinLibraryItem", libraryStub(() => jellyfinRows));
const tx = {
  deletionVote,
  setting,
  $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
    ops.push(`lock ${strings.join("?").includes("4650") ? values[0] : "?"}`);
    return 0;
  },
};
// The re-arm's own parameter type, for calling it directly with the stub.
type RearmTx = Parameters<typeof rearmLockedVoteAlerts>[0];
shadowPrismaClientMethod(prisma, "$transaction", async (arg: unknown) => {
  if (typeof arg !== "function") throw new Error("array transaction not expected");
  return (arg as (t: typeof tx) => Promise<unknown>)(tx);
});

const day = (d: string) => new Date(`${d}T00:00:00.000Z`);
const vote = (userId: string, tmdbId: number, createdAt: string, mediaType: MT = "MOVIE"): Vote =>
  ({ userId, tmdbId, mediaType, createdAt: day(createdAt) });

beforeEach(() => {
  votes = [];
  plexRows = [];
  jellyfinRows = [];
  settings.clear();
  ops.length = 0;
  errors.length = 0;
  settings.set(DELETION_VOTE_THRESHOLD_KEY, "2");
});

test("a title with no library row is arriving now: every vote is spent and its marker re-armed", async () => {
  votes = [vote("a", 10, "2026-01-01"), vote("b", 10, "2026-02-01")];
  settings.set(deletionVoteMarkerKey(10, "MOVIE"), "at:2");
  await clearDeletionVotesForTmdbs([{ tmdbId: 10, mediaType: "MOVIE" }]);
  assert.deepEqual(votes, []);
  assert.equal(settings.has(deletionVoteMarkerKey(10, "MOVIE")), false);
  assert.deepEqual(errors, []);
});

test("a re-added title: votes cast before the copy now in the library go, votes cast on it stay", async () => {
  // Voted, deleted, re-added 2026-03-01 (the stored row's addedAt), voted again.
  votes = [vote("a", 11, "2026-01-01"), vote("b", 11, "2026-02-01"), vote("c", 11, "2026-03-05")];
  settings.set(deletionVoteMarkerKey(11, "MOVIE"), "at:2");
  plexRows = [{ tmdbId: 11, mediaType: "MOVIE", serverInstance: "", addedAt: day("2026-03-01") }];
  await clearDeletionVotesForTmdbs([{ tmdbId: 11, mediaType: "MOVIE" }]);
  assert.deepEqual(votes.map((v) => v.userId), ["c"]);
  assert.equal(settings.has(deletionVoteMarkerKey(11, "MOVIE")), false, "one vote left is below the threshold: re-armed");
});

test("a title in the library the whole time keeps its votes and its marker", async () => {
  // A series voted on while Sonarr finished its episodes: the show was added
  // long before any vote, on Plex; a newer Jellyfin copy doesn't move that.
  votes = [vote("a", 12, "2026-02-01", "TV"), vote("b", 12, "2026-02-02", "TV")];
  settings.set(deletionVoteMarkerKey(12, "TV"), "at:2");
  plexRows = [{ tmdbId: 12, mediaType: "TV", serverInstance: "", addedAt: day("2025-06-01") }];
  jellyfinRows = [{ tmdbId: 12, mediaType: "TV", serverInstance: "", addedAt: day("2026-03-01") }];
  await clearDeletionVotesForTmdbs([{ tmdbId: 12, mediaType: "TV" }]);
  assert.equal(votes.length, 2);
  assert.equal(settings.get(deletionVoteMarkerKey(12, "TV")), "at:2");
});

test("library rows with no recorded arrival keep every vote", async () => {
  votes = [vote("a", 13, "2026-01-01")];
  plexRows = [{ tmdbId: 13, mediaType: "MOVIE", serverInstance: "", addedAt: null }];
  await clearDeletionVotesForTmdbs([{ tmdbId: 13, mediaType: "MOVIE" }]);
  assert.equal(votes.length, 1);
  assert.equal(ops.filter((o) => o.startsWith("deleteVotes")).length, 0);
});

test("{ all: true } (library cleanup) spends every vote even while a stale library row remains", async () => {
  votes = [vote("a", 14, "2026-02-01")];
  plexRows = [{ tmdbId: 14, mediaType: "MOVIE", serverInstance: "", addedAt: day("2025-01-01") }];
  await clearDeletionVotesForTmdbs([{ tmdbId: 14, mediaType: "MOVIE" }], { all: true });
  assert.deepEqual(votes, []);
});

test("the vote lock is taken after every delete and before any count (guardrail 6, lock 4650)", async () => {
  votes = [vote("a", 21, "2026-01-01"), vote("b", 20, "2026-01-01")];
  settings.set(deletionVoteMarkerKey(20, "MOVIE"), "at:2");
  settings.set(deletionVoteMarkerKey(21, "MOVIE"), "at:2");
  await clearDeletionVotesForTmdbs([{ tmdbId: 21, mediaType: "MOVIE" }, { tmdbId: 20, mediaType: "MOVIE" }]);
  assert.deepEqual(ops, [
    "deleteVotes 20",
    "deleteVotes 21",
    "lock 20:MOVIE",
    "lock 21:MOVIE",
    "count 20",
    "deleteMarker deletionVoteNotified:20:MOVIE",
    "count 21",
    "deleteMarker deletionVoteNotified:21:MOVIE",
  ]);
});

test("re-arm: with the threshold off, a pre-upgrade marker is dropped once votes are removed", async () => {
  settings.set(DELETION_VOTE_THRESHOLD_KEY, "0");
  settings.set(deletionVoteMarkerKey(30, "MOVIE"), "1"); // the old plain value: fired at an unknown threshold
  votes = [vote("a", 30, "2026-01-01")];
  await rearmLockedVoteAlerts(tx as unknown as RearmTx, [{ tmdbId: 30, mediaType: "MOVIE" }]);
  assert.equal(settings.has(deletionVoteMarkerKey(30, "MOVIE")), false);
});

test("re-arm: with the threshold on, a pre-upgrade marker stands for the current threshold", async () => {
  settings.set(DELETION_VOTE_THRESHOLD_KEY, "2");
  settings.set(deletionVoteMarkerKey(31, "MOVIE"), "1");
  votes = [vote("a", 31, "2026-01-01"), vote("b", 31, "2026-01-02")];
  await rearmLockedVoteAlerts(tx as unknown as RearmTx, [{ tmdbId: 31, mediaType: "MOVIE" }]);
  assert.equal(settings.get(deletionVoteMarkerKey(31, "MOVIE")), "1", "still at the threshold: kept");
  votes.pop();
  await rearmLockedVoteAlerts(tx as unknown as RearmTx, [{ tmdbId: 31, mediaType: "MOVIE" }]);
  assert.equal(settings.has(deletionVoteMarkerKey(31, "MOVIE")), false, "below it: dropped");
});
