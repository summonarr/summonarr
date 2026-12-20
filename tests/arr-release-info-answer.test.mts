// getMovieReleaseInfo (src/lib/arr.ts) caches TMDB's release dates for 7 days.
// The request appends release_dates, so a 200 whose body carries no
// `release_dates.results` list (`{}`, a bare array, an error body) is a FAILED
// fetch: nothing is cached and the caller gets null — never a cached "no
// digital/physical date" that gates download checks for a week.
//
// No DB, no network: tmdbCache is shadowed in memory, dns.lookup is stubbed and
// globalThis.fetch is scripted per test.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";

process.env.NEXTAUTH_SECRET ??= "unit-test-session-secret-0123456789abcdef";
process.env.TOKEN_ENCRYPTION_KEY ??= "ab".repeat(32);
process.env.DATABASE_URL ??= "postgresql://unit:unit@127.0.0.1:9/never_connects";
process.env.TMDB_READ_TOKEN = "t";

const fakeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;
if ((dns as { lookup: unknown }).lookup !== fakeLookup) throw new Error("could not stub dns.lookup");

console.warn = () => {};
console.error = () => {};

let answer: () => Response = () => json({});
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = new URL(String(input));
  if (url.hostname === "api.themoviedb.org") return answer();
  throw new Error(`unexpected fetch ${url}`);
}) as unknown as typeof fetch;

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel } = await import("./_helpers.mts");
const cacheWrites: string[] = [];
shadowPrismaModel(prisma, "tmdbCache", {
  findUnique: async () => null,
  upsert: async (args: { where: { key: string } }) => { cacheWrites.push(args.where.key); return {}; },
  deleteMany: async () => ({ count: 0 }),
});

const { getMovieReleaseInfo } = await import("../src/lib/arr.ts");
const { resetReleaseInfoWarnings } = await import("../src/lib/arr-release-info-log.ts");

beforeEach(() => { cacheWrites.length = 0; resetReleaseInfoWarnings(); });

test("a 200 without the release_dates list is a failed fetch: null, nothing cached", async () => {
  for (const body of [{}, { release_date: "2020-01-01" }, { release_date: "2020-01-01", release_dates: {} }, { release_dates: null }, ["not", "an", "object"]]) {
    answer = () => json(body);
    assert.equal(await getMovieReleaseInfo(603), null, JSON.stringify(body));
  }
  assert.deepEqual(cacheWrites, []);
});

test("a real answer — including an empty results list — is used and cached", async () => {
  answer = () => json({ release_date: "1999-03-31", release_dates: { results: [{ release_dates: [{ type: 4, release_date: "1999-09-21T00:00:00.000Z" }] }] } });
  assert.deepEqual(await getMovieReleaseInfo(603), { digitalRelease: "1999-09-21T00:00:00.000Z", physicalRelease: null });
  answer = () => json({ release_date: null, release_dates: { results: [] } });
  assert.deepEqual(await getMovieReleaseInfo(604), { digitalRelease: null, physicalRelease: null });
  assert.equal(cacheWrites.length, 2);
});
