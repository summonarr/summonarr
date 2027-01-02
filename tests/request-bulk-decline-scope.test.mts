// The bulk route's permanent-decline verdict (classifyItems, src/lib/request-bulk.ts)
// against in-memory prisma stubs: the same scope rule as the single POST
// (permanentDeclineBlocks) — a 4K decline refuses only 4K, a decline on any
// other instance refuses the title everywhere — and the routed instance's own
// live request answers already-requested before any decline elsewhere.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
process.env.NEXTAUTH_SECRET = "request-bulk-decline-scope-0123456789abcdef";
process.env.TRUST_PROXY = "true";

globalThis.fetch = (() => {
  throw new Error("unexpected network call from request-bulk-decline-scope tests");
}) as unknown as typeof fetch;

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel } = await import("./_helpers.mts");
const { classifyItems } = await import("../src/lib/request-bulk.ts");
const { invalidateBlacklistCache } = await import("../src/lib/blacklist.ts");
const { Permission } = await import("../src/lib/permissions.ts");
const { invalidateFeatureFlagCache } = await import("../src/lib/features.ts");
const { permanentDeclineBlocks } = await import("../src/lib/request-availability.ts");

type Row = { id: string; tmdbId: number; mediaType: string; arrInstance: string; status: string; permanentlyDeclined: boolean; cleanedUpAt?: Date | null };
let rows: Row[] = [];
let arrAvailable: Array<{ tmdbId: number }> = [];
let flagRows: Array<{ key: string; value: string }> = [];
let plexRows: Array<{ tmdbId: number; mediaType: string; serverInstance: string }> = [];

beforeEach(() => {
  rows = [];
  arrAvailable = [];
  flagRows = [];
  plexRows = [];
  invalidateBlacklistCache();
  invalidateFeatureFlagCache();
});

const pick = (row: Row, select?: Record<string, boolean>) =>
  select ? Object.fromEntries(Object.keys(select).map((k) => [k, (row as Record<string, unknown>)[k]])) : row;
const pairMatch = (row: Row, alt: Record<string, unknown>) =>
  Object.entries(alt).every(([k, v]) => (row as Record<string, unknown>)[k] === v);

shadowPrismaModel(prisma, "mediaRequest", {
  findMany: async ({ where, select }: { where: { permanentlyDeclined?: boolean; OR: Record<string, unknown>[] }; select?: Record<string, boolean> }) =>
    rows
      .filter((r) => (where.permanentlyDeclined === undefined || r.permanentlyDeclined === where.permanentlyDeclined) && where.OR.some((alt) => pairMatch(r, alt)))
      .map((r) => pick(r, select)),
});
shadowPrismaModel(prisma, "blacklistItem", { findMany: async () => [] });
shadowPrismaModel(prisma, "setting", { findMany: async () => flagRows });
shadowPrismaModel(prisma, "plexLibraryItem", {
  findMany: async ({ where }: { where: { serverInstance: { in: string[] } } }) => plexRows.filter((r) => where.serverInstance.in.includes(r.serverInstance)),
});
shadowPrismaModel(prisma, "jellyfinLibraryItem", { findMany: async () => [] });
for (const model of ["radarrAvailableItem", "sonarrAvailableItem"]) {
  shadowPrismaModel(prisma, model, { findMany: async () => arrAvailable });
}

const ctx = {
  targetUserId: "u_1",
  targetPerms: Permission.REQUEST | Permission.REQUEST_4K,
  grants: {},
  filerMay: () => true,
} as unknown as Parameters<typeof classifyItems>[0];
const routingTo = (slug: string) =>
  ({
    slugOf: () => slug,
    instOf: () => ({ slug, restricted: false, serverAll: false, skipLibraryCheck: slug === "4k" }),
    serverAll4k: false,
  }) as unknown as Parameters<typeof classifyItems>[2];
const ITEM = { tmdbId: 550, mediaType: "MOVIE" as const };
const NO_SERVERS = { plex: [], jellyfin: [] };
const declinedOn = (arrInstance: string, id = `d-${arrInstance}`): Row =>
  ({ id, tmdbId: 550, mediaType: "MOVIE", arrInstance, status: "DECLINED", permanentlyDeclined: true });

async function verdict(slug: string, visible = NO_SERVERS as { plex: string[]; jellyfin: string[] }) {
  const out = await classifyItems(ctx, [ITEM], routingTo(slug), visible);
  return out.skipped[0]?.result ?? (out.staleDeclinedIdByKey.size ? "replacing" : "create");
}

test("the scope rule: a 4K decline refuses only 4K; any other decline refuses every instance", () => {
  assert.equal(permanentDeclineBlocks("4k", ""), false);
  assert.equal(permanentDeclineBlocks("4k", "anime"), false);
  assert.equal(permanentDeclineBlocks("4k", "4k"), true);
  assert.equal(permanentDeclineBlocks("", "4k"), true);
  assert.equal(permanentDeclineBlocks("anime", ""), true);
});

test("bulk: a decline on another non-4K instance skips the title", async () => {
  rows = [declinedOn("anime")];
  assert.equal(await verdict(""), "skipped-declined");
});

test("bulk: a 4K-only decline leaves the title requestable on the default instance", async () => {
  rows = [declinedOn("4k")];
  assert.equal(await verdict(""), "create");
});

test("bulk: a non-4K decline refuses an item routed to 4K", async () => {
  rows = [declinedOn("")];
  assert.equal(await verdict("4k"), "skipped-declined");
});

test("bulk: the routed instance's live request answers already-requested before a decline elsewhere", async () => {
  rows = [declinedOn("anime"), { id: "live", tmdbId: 550, mediaType: "MOVIE", arrInstance: "", status: "PENDING", permanentlyDeclined: false }];
  assert.equal(await verdict(""), "already-requested");
});

test("bulk: an ordinary decline here is replaced unless a decline elsewhere refuses the title", async () => {
  const stale: Row = { id: "stale", tmdbId: 550, mediaType: "MOVIE", arrInstance: "", status: "DECLINED", permanentlyDeclined: false };
  rows = [stale, declinedOn("4k")];
  assert.equal(await verdict(""), "replacing");
  rows = [stale, declinedOn("anime")];
  assert.equal(await verdict(""), "skipped-declined");
});

test("bulk: the target's own request for a title an admin removed is replaced; one still available is not", async () => {
  const mine: Row = { id: "mine", tmdbId: 550, mediaType: "MOVIE", arrInstance: "", status: "AVAILABLE", permanentlyDeclined: false, cleanedUpAt: new Date() };
  rows = [mine];
  assert.equal(await verdict(""), "replacing");
  rows = [{ ...mine, cleanedUpAt: null }];
  assert.equal(await verdict(""), "already-requested");
});

test("bulk: a switched-off Plex integration's leftover rows never answer already-available", async () => {
  plexRows = [{ tmdbId: 550, mediaType: "MOVIE", serverInstance: "" }];
  const visible = { plex: [""], jellyfin: [] };
  assert.equal(await verdict("", visible), "already-available");
  flagRows = [{ key: "feature.integration.plex", value: "false" }];
  invalidateFeatureFlagCache();
  assert.equal(await verdict("", visible), "create");
});

test("bulk: a switched-off Radarr or Sonarr's leftover available row neither answers already-available nor vouches for a peer", async () => {
  arrAvailable = [{ tmdbId: 550 }];
  const auto = { ...ctx, targetPerms: Permission.REQUEST | Permission.AUTO_APPROVE } as typeof ctx;
  for (const [mediaType, service] of [["MOVIE", "radarr"], ["TV", "sonarr"]] as const) {
    const item = { tmdbId: 550, mediaType };
    flagRows = [];
    invalidateFeatureFlagCache();
    assert.equal((await classifyItems(auto, [item], routingTo(""), NO_SERVERS)).skipped[0]?.result, "already-available");
    flagRows = [{ key: `feature.integration.${service}`, value: "false" }];
    invalidateFeatureFlagCache();
    const off = await classifyItems(auto, [item], routingTo(""), NO_SERVERS);
    assert.deepEqual([off.skipped, off.toCreate, [...off.arrAvailSet]], [[], [item], []]);
  }
});
