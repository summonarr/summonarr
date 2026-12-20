// The whole-source TVEpisodeCache rewrite's hold (src/lib/episode-cache-hold.ts).
// TVEpisodeCache has no serverInstance column, so a rewrite built from the
// servers that were read replaces every other server's episodes too. The hold
// must therefore never answer "nothing else holds rows" from a registry it
// could not read: an unreadable registry lists only the default server.
// In-memory prisma on globalThis; no DB.
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);

let registryValue: string | null = null;
let libraryRows: Array<{ serverInstance: string; tmdbId: number }> = [];
const findFirstWheres: unknown[] = [];

type InstanceWhere = { serverInstance: { in?: string[]; notIn?: string[] } };
function matches(row: { serverInstance: string }, where: InstanceWhere): boolean {
  const c = where.serverInstance;
  if (c.in) return c.in.includes(row.serverInstance);
  if (c.notIn) return !c.notIn.includes(row.serverInstance);
  return true;
}

const findFirst = async (args: { where: InstanceWhere }) => {
  findFirstWheres.push(structuredClone(args.where));
  return libraryRows.find((r) => matches(r, args.where)) ?? null;
};
(globalThis as unknown as { prisma: unknown }).prisma = {
  setting: { findUnique: async () => (registryValue === null ? null : { value: registryValue }) },
  plexLibraryItem: { findFirst },
  jellyfinLibraryItem: { findFirst },
};

const { unconfiguredNamedServerHoldsRows } = await import("../src/lib/episode-cache-hold.ts");

const realWarn = console.warn;
console.warn = () => {};
process.on("exit", () => { console.warn = realWarn; });

function reset(registry: string | null, rows: Array<{ serverInstance: string; tmdbId: number }>): void {
  registryValue = registry;
  libraryRows = rows;
  findFirstWheres.length = 0;
}

for (const source of ["plex", "jellyfin"] as const) {
  test(`${source}: an UNREADABLE registry holds the rewrite while a server other than those read still holds library rows`, async () => {
    reset("{not json", [{ serverInstance: "", tmdbId: 1 }, { serverInstance: "remote", tmdbId: 2 }]);
    assert.equal(
      await unconfiguredNamedServerHoldsRows(source, [""]),
      true,
      "the unreadable registry lists only the default; the named server's rows (kept, guardrail 35) would lose their episodes",
    );
    assert.deepEqual(findFirstWheres, [{ serverInstance: { notIn: [""] } }]);
  });

  test(`${source}: an unreadable registry with no rows outside the servers read does not hold`, async () => {
    reset("{not json", [{ serverInstance: "", tmdbId: 1 }, { serverInstance: "remote", tmdbId: 2 }]);
    assert.equal(await unconfiguredNamedServerHoldsRows(source, ["", "remote"]), false);
  });

  test(`${source}: a readable registry still holds only for a registered server that was not read`, async () => {
    reset(JSON.stringify([{ slug: "remote", name: "Remote" }]), [{ serverInstance: "remote", tmdbId: 2 }]);
    assert.equal(await unconfiguredNamedServerHoldsRows(source, [""]), true);
    reset(JSON.stringify([{ slug: "remote", name: "Remote" }]), [{ serverInstance: "remote", tmdbId: 2 }]);
    assert.equal(await unconfiguredNamedServerHoldsRows(source, ["", "remote"]), false);
    assert.deepEqual(findFirstWheres, [], "every registered server was read: no library read at all");
  });
}
