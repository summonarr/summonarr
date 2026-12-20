// The sync orchestrator's de-registered sweep (sweepDeregistered) and the
// demote guard it feeds (libraryCoverage), when an instance registry Setting
// is present but UNREADABLE (not a JSON array). The registry readers list no
// named instance in that case; the sweep must read that as "unknown", never
// "empty", or every named server's cached rows are deleted on every run until
// an admin re-saves the list. A MISSING Setting is a real empty list and is
// still swept.
//
// prisma models are in-memory stubs (shadowPrismaModel); no DB or network.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { prisma } from "../src/lib/prisma.ts";
import { shadowPrismaModel } from "./_helpers.mts";
import { resetLogDedup } from "../src/lib/log-dedup.ts";
import { sweepDeregistered, libraryCoverage } from "../src/lib/sync-orchestrator-marking.ts";
import { getMediaInstances } from "../src/lib/media-instance-registry.ts";
import { getArrInstances } from "../src/lib/arr-instance-registry.ts";

const warns: string[] = [];
const errors: string[] = [];
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

const settings = new Map<string, string>();
shadowPrismaModel(prisma, "setting", {
  findUnique: async (args: { where: { key: string } }) => {
    const v = settings.get(args.where.key);
    return v === undefined ? null : { key: args.where.key, value: v };
  },
  findMany: async (args: { where: { key: { in: string[] } } }) =>
    args.where.key.in.filter((k) => settings.has(k)).map((k) => ({ key: k, value: settings.get(k) as string })),
});

type Where = { serverInstance?: { in?: string[]; notIn?: string[] }; arrInstance?: { notIn?: string[] } };
const deletes: Array<{ model: string; where: Where }> = [];
const probes: Array<{ model: string; where: Where }> = [];
// Slugs that hold rows, per model, for the coverage probe.
const rowSlugs: Record<string, Set<string>> = { plexLibraryItem: new Set(), jellyfinLibraryItem: new Set() };

function matches(slug: string, f: { in?: string[]; notIn?: string[] } | undefined): boolean {
  if (!f) return true;
  if (f.in && !f.in.includes(slug)) return false;
  if (f.notIn && f.notIn.includes(slug)) return false;
  return true;
}

for (const model of ["plexLibraryItem", "jellyfinLibraryItem", "radarrWantedItem", "radarrAvailableItem", "sonarrWantedItem", "sonarrAvailableItem"]) {
  shadowPrismaModel(prisma, model, {
    deleteMany: async (args: { where: Where }) => {
      deletes.push({ model, where: args.where });
      return { count: 0 };
    },
    findFirst: async (args: { where: Where }) => {
      probes.push({ model, where: args.where });
      const hit = [...(rowSlugs[model] ?? [])].some((s) => matches(s, args.where.serverInstance));
      return hit ? { tmdbId: 1 } : null;
    },
  });
}

beforeEach(() => {
  settings.clear();
  deletes.length = 0;
  probes.length = 0;
  warns.length = 0;
  errors.length = 0;
  rowSlugs.plexLibraryItem.clear();
  rowSlugs.jellyfinLibraryItem.clear();
  resetLogDedup();
});

const models = () => deletes.map((d) => d.model).sort();

test("an unreadable Plex registry sweeps nothing of Plex; Jellyfin and the arrs are still swept", async () => {
  settings.set("plexInstances", "{\"slug\":\"remote\"}"); // an object, not an array
  settings.set("jellyfinInstances", JSON.stringify([{ slug: "den", name: "Den" }]));
  const out = await sweepDeregistered();
  assert.ok(!models().includes("plexLibraryItem"), "an unreadable Plex registry must not delete Plex rows");
  assert.deepEqual(models(), ["jellyfinLibraryItem", "radarrAvailableItem", "radarrWantedItem", "sonarrAvailableItem", "sonarrWantedItem"]);
  assert.deepEqual(deletes.find((d) => d.model === "jellyfinLibraryItem")?.where, { serverInstance: { notIn: ["", "den"] } });
  assert.equal(out.plexRegistryReadable, false);
  assert.equal(out.jellyfinRegistryReadable, true);
  assert.ok(warns.some((w) => w.includes("not sweeping") && w.includes("plex")), "the skip is logged");
});

test("unparseable JSON in the Jellyfin registry sweeps nothing of Jellyfin", async () => {
  settings.set("jellyfinInstances", "[{not json");
  await sweepDeregistered();
  assert.ok(!models().includes("jellyfinLibraryItem"));
  assert.ok(models().includes("plexLibraryItem"));
});

test("an unreadable Radarr registry spares Radarr's tables; Sonarr is still swept", async () => {
  settings.set("arrRadarrInstances", "\"anime\"");
  settings.set("arrSonarrInstances", JSON.stringify([{ slug: "anime", name: "Anime" }]));
  await sweepDeregistered();
  assert.ok(!models().includes("radarrWantedItem") && !models().includes("radarrAvailableItem"), "Radarr rows must survive an unreadable registry");
  assert.deepEqual(deletes.find((d) => d.model === "sonarrWantedItem")?.where, { arrInstance: { notIn: ["", "anime", "4k"] } });
  assert.ok(warns.some((w) => w.includes("not sweeping") && w.includes("radarr")));
});

test("a MISSING registry Setting is an empty list and is swept as before", async () => {
  const out = await sweepDeregistered();
  assert.deepEqual(models(), ["jellyfinLibraryItem", "plexLibraryItem", "radarrAvailableItem", "radarrWantedItem", "sonarrAvailableItem", "sonarrWantedItem"]);
  assert.deepEqual(deletes.find((d) => d.model === "plexLibraryItem")?.where, { serverInstance: { notIn: [""] } });
  assert.equal(out.plexRegistryReadable, true);
  assert.ok(!warns.some((w) => w.includes("not sweeping")));
});

test("other readers still see an unreadable registry as no named instances", async () => {
  settings.set("plexInstances", "{}");
  settings.set("arrSonarrInstances", "{}");
  assert.deepEqual((await getMediaInstances("plex")).map((i) => i.slug), [""]);
  assert.deepEqual((await getArrInstances("sonarr")).map((i) => i.slug), [""]);
});

test("demote guard: an unreadable registry with named rows vetoes demotes, even with nothing syncable", async () => {
  settings.set("plexInstances", "{}");
  rowSlugs.plexLibraryItem.add("remote");
  const registered = await sweepDeregistered();
  const flags = { plexEnabled: true, jellyfinEnabled: true } as Parameters<typeof libraryCoverage>[0];
  const cov = await libraryCoverage(flags, { plexInstances: [], jellyfinInstances: [] } as unknown as Parameters<typeof libraryCoverage>[1], registered);
  assert.equal(cov.plexUnionIncomplete, true, "named rows the run never synced are not proof of absence");
  assert.equal(cov.jellyfinUnionIncomplete, false);
  assert.deepEqual(probes.find((p) => p.model === "plexLibraryItem")?.where, { serverInstance: { notIn: [""] } });
});

test("demote guard: an unreadable registry with no named rows does not veto", async () => {
  settings.set("plexInstances", "{}");
  rowSlugs.plexLibraryItem.add(""); // the default's rows never count
  const registered = await sweepDeregistered();
  const flags = { plexEnabled: true, jellyfinEnabled: true } as Parameters<typeof libraryCoverage>[0];
  const cov = await libraryCoverage(flags, { plexInstances: [{ slug: "", name: "Default", restricted: false }], jellyfinInstances: [] } as unknown as Parameters<typeof libraryCoverage>[1], registered);
  assert.equal(cov.plexUnionIncomplete, false);
});

// A server removed while the arms walked its library still contributes presence
// to them after the sweep deleted its rows: marking off that presence would
// claim and announce titles no registered server holds.
function armWith(entries: Array<[number, string[]]>) {
  const movieIds = new Map<number, unknown>();
  const movieSlugs = new Map<number, Set<string>>();
  for (const [tmdbId, slugs] of entries) {
    movieIds.set(tmdbId, {});
    movieSlugs.set(tmdbId, new Set(slugs));
  }
  return { movieIds, tvIds: new Map<number, unknown>(), movieSlugs, tvSlugs: new Map<number, Set<string>>(), succeeded: true };
}

test("the sweep drops a de-registered server's presence from the run's arms and names it", async () => {
  settings.set("plexInstances", JSON.stringify([{ slug: "kept", name: "Kept" }]));
  const plex = armWith([[1, ["gone"]], [2, ["", "gone"]], [3, ["kept"]]]);
  const out = await sweepDeregistered({ plex });
  assert.deepEqual(out.removedPlex, ["gone"]);
  assert.deepEqual(out.removedJellyfin, []);
  assert.deepEqual([...plex.movieIds.keys()].sort(), [2, 3], "a title only the removed server held is gone");
  assert.deepEqual([...(plex.movieSlugs.get(2) ?? [])], [""], "a title another server holds keeps that server only");
});

test("an unreadable registry leaves the arms untouched", async () => {
  settings.set("plexInstances", "{}");
  const plex = armWith([[1, ["named"]]]);
  const out = await sweepDeregistered({ plex });
  assert.deepEqual(out.removedPlex, []);
  assert.deepEqual([...plex.movieIds.keys()], [1]);
});
