// Admin → Missing: an arr answer that isn't the list (or paging resource) the
// endpoint documents is that instance's ERROR, never "nothing missing". A 200
// whose JSON is an object (a proxy's error page, a changed resource shape) once
// read as an empty listing: the instance showed as complete, with no entry in
// `errors`, and that answer was snapshotted (guardrail 5h).
//
// Real arrFetch over a scripted fetch (RFC1918 literals, admin SSRF mode, a
// stubbed dns.lookup) and in-memory prisma stubs — no network, no DB.
import { test } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
process.env.NEXTAUTH_SECRET = "missing-unusable-test-secret-0123456789";
process.env.AUTH_URL = "http://localhost:3000";
(process.env as Record<string, string | undefined>).NODE_ENV = "test";

const fakeLookup = async () => [{ address: "10.0.0.250", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;
if ((dns as { lookup: unknown }).lookup !== fakeLookup) throw new Error("could not stub dns.lookup");

const RADARR = "http://10.0.0.5:7878";
const SONARR = "http://10.0.0.7:8989";
const answers = new Map<string, (url: URL) => unknown>();

globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const answer = answers.get(`${url.origin}${url.pathname}`);
  if (!answer) throw new Error(`unscripted ${url.href}`);
  return new Response(JSON.stringify(answer(url)), { status: 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel } = await import("./_helpers.mts");
const settings = new Map<string, string>([
  ["radarrUrl", RADARR], ["radarrApiKey", "radarr-key"],
  ["sonarrUrl", SONARR], ["sonarrApiKey", "sonarr-key"],
]);
shadowPrismaModel(prisma, "setting", {
  findMany: async (args?: { where?: { key?: { in?: string[] } } }) => {
    const keys = args?.where?.key?.in;
    return [...settings.entries()].filter(([k]) => !keys || keys.includes(k)).map(([key, value]) => ({ key, value }));
  },
  findUnique: async (args: { where: { key: string } }) => {
    const v = settings.get(args.where.key);
    return v === undefined ? null : { key: args.where.key, value: v };
  },
});
shadowPrismaModel(prisma, "tmdbMediaCore", { findMany: async () => [] });

const missingData = await import("../src/lib/arr-missing-data.ts");

const NOW = Date.parse("2026-06-01T00:00:00Z");
const notAList = () => ({ message: "upstream returned an error page" });
const missingEp = (id: number) => ({ id, seriesId: 7, seasonNumber: 1, episodeNumber: id, monitored: true, hasFile: false, airDateUtc: "2020-01-01T00:00:00Z" });

test("a library listing that isn't a list is the instance's error, never an empty report", async () => {
  answers.clear();
  answers.set(`${RADARR}/api/v3/movie`, notAList);
  answers.set(`${SONARR}/api/v3/series`, notAList);
  const movies = await missingData.loadMissingMovies(new Date(NOW));
  assert.deepEqual(movies.items, []);
  assert.equal(movies.errors.length, 1);
  assert.equal(movies.errors[0].instance, "");
  const series = await missingData.loadMissingSeries();
  assert.equal(series.errors.length, 1);
});

test("a cutoff page with no records list is unusable, never the end of the list", async () => {
  answers.clear();
  answers.set(`${RADARR}/api/v3/qualityprofile`, () => []);
  answers.set(`${RADARR}/api/v3/wanted/cutoff`, () => ({ page: 1, totalRecords: 3 }));
  await assert.rejects(missingData.readCutoffPages({ url: RADARR, apiKey: "radarr-key" }, "radarr"), /unusable cutoff page/);
  const report = await missingData.loadCutoffMovies();
  assert.equal(report.errors.length, 1, "the instance is reported, not shown as complete");

  // A valid first page then a malformed second: the read fails rather than
  // calling the first page the whole list.
  answers.set(`${RADARR}/api/v3/wanted/cutoff`, (url) => {
    const page = Number(url.searchParams.get("page"));
    return page === 1
      ? { page: 1, totalRecords: missingData.CUTOFF_PAGE_SIZE * 2, records: Array.from({ length: missingData.CUTOFF_PAGE_SIZE }, (_, i) => ({ id: i + 1 })) }
      : null;
  });
  await assert.rejects(missingData.readCutoffPages({ url: RADARR, apiKey: "radarr-key" }, "radarr"), /unusable cutoff page/);

  answers.set(`${SONARR}/api/v3/qualityprofile`, () => []);
  answers.set(`${SONARR}/api/v3/wanted/cutoff`, () => [{ id: 1 }]);
  assert.equal((await missingData.loadCutoffSeries()).errors.length, 1);
});

test("a series' episode list that isn't a list fails the expansion and the searches, never 'nothing missing'", async () => {
  answers.clear();
  answers.set(`${SONARR}/api/v3/episode`, notAList);
  answers.set(`${SONARR}/api/v3/episodefile`, () => []);
  answers.set(`${SONARR}/api/v3/series/7`, () => ({ id: 7 }));
  await assert.rejects(missingData.loadMissingEpisodes("", 7, new Date(NOW)), /unusable episode list/);
  await assert.rejects(missingData.searchMissing("sonarr", "", 7, new Date(NOW)), /unusable episode list/);
  await assert.rejects(missingData.searchCutoff("sonarr", "", 7), /unusable episode list/);

  answers.set(`${SONARR}/api/v3/episode`, () => [missingEp(1)]);
  answers.set(`${SONARR}/api/v3/episodefile`, notAList);
  await assert.rejects(missingData.searchCutoff("sonarr", "", 7), /unusable episode file list/);

  // A real list still reads as before.
  assert.equal((await missingData.loadMissingEpisodes("", 7, new Date(NOW))).length, 1);
});
