// A cold-lookup budget (ratings-cold-budget.ts) is charged only for a lookup
// that would actually go upstream. On an instance where neither MDBList nor
// OMDb would be asked (no key stored — the same holds for a refused key or a
// lockout), a title with nothing cached sends nothing, so it must cost the
// user nothing: src/lib/omdb-availability.ts, both the list path
// (attachRatingsUnified's admitMiss) and the single-title path
// (fetchUnifiedRatings' admitCold). The charged case — OMDb configured — is
// pinned in tests/ratings-refresh.test.mts.
//
// No DB or network: prisma is shadowed in-memory, fetch is scripted to record
// any call, and dns/promises.lookup is stubbed.
import { test } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";
import type { TmdbMedia } from "../src/lib/tmdb-types.ts";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
process.env.TMDB_READ_TOKEN = "test-tmdb-token";

const fakeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;
if ((dns as { lookup: unknown }).lookup !== fakeLookup) throw new Error("could not stub dns.lookup");

console.warn = () => {};
console.error = () => {};

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel } = await import("./_helpers.mts");
const { attachRatingsUnified, fetchUnifiedRatings } = await import("../src/lib/omdb-availability.ts");

// Neither provider has a key.
shadowPrismaModel(prisma, "setting", { findUnique: async () => null });
shadowPrismaModel(prisma, "tmdbCache", {
  findUnique: async () => null,
  findMany: async () => [],
  upsert: async (args: { create: unknown }) => args.create,
});

const fetched: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL) => {
  fetched.push(new URL(String(input)).hostname);
  return new Response("unexpected", { status: 500 });
}) as typeof fetch;

function movie(id: number): TmdbMedia {
  return {
    id, mediaType: "movie", title: "", overview: "", posterPath: null, backdropPath: null,
    releaseDate: null, releaseYear: "", voteAverage: 0,
  };
}

test("a list's cold titles are not charged when no ratings provider would be asked", async () => {
  let asked = 0;
  const out = await attachRatingsUnified([movie(101), movie(102)], {
    blocking: true,
    deferToAfter: false,
    admitMiss: () => { asked++; return true; },
  });
  assert.equal(asked, 0, "nothing goes upstream for these titles, so nothing is charged");
  assert.equal(fetched.length, 0);
  assert.equal(out.length, 2);
});

test("a single cold title is not charged when no ratings provider would be asked", async () => {
  let asked = 0;
  const r = await fetchUnifiedRatings(103, "movie", null, null, { admitCold: () => { asked++; return true; } });
  assert.equal(asked, 0, "nothing goes upstream for this title, so nothing is charged");
  assert.equal(fetched.length, 0);
  assert.equal(r.found, false);
});
