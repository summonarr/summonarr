// Bounds on the lists INSIDE an upstream Radarr/Sonarr answer (guardrail 5i):
// a series' seasons, a file list's repeated ids, one manualimport row's
// episodes / rejections / languages, the import editor's catalogs, and the
// cutoff search's plan. arrFetch caps an answer only by size, so each of these
// keeps a cap, reads a bounded prefix and dedupes through a Set. Nothing here
// measures time: a Proxy counts element reads and sort calls are counted.
import { test } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";

import * as T from "../src/lib/arr-title.ts";
import * as M from "../src/lib/arr-missing.ts";
import * as I from "../src/lib/arr-queue-import.ts";
import { MAX_MESSAGES } from "../src/lib/arr-queue-types.ts";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
process.env.NEXTAUTH_SECRET = "inner-list-bounds-test-secret-0123456789";
process.env.AUTH_URL = "http://localhost:3000";
(process.env as Record<string, string | undefined>).NODE_ENV = "test";

const fakeLookup = async () => [{ address: "10.0.0.250", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;

const SONARR = "http://10.0.0.7:8989";
const answers = new Map<string, () => unknown>();
let posted: unknown[] = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const answer = answers.get(`${url.origin}${url.pathname}`);
  if (!answer) throw new Error(`unscripted ${url.href}`);
  if (init?.method === "POST" && typeof init.body === "string") posted.push(JSON.parse(init.body));
  return new Response(JSON.stringify(answer()), { status: 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel } = await import("./_helpers.mts");
const settings = new Map<string, string>([["sonarrUrl", SONARR], ["sonarrApiKey", "sonarr-key"]]);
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

const queueData = await import("../src/lib/arr-queue-data.ts");
const missingData = await import("../src/lib/arr-missing-data.ts");

const BIG = 100_000;
const SCAN = T.PROJECTION_SCAN_FACTOR;

/** `arr` behind a Proxy that counts element (index) reads. */
function counted<V>(arr: V[]): { list: V[]; reads: () => number } {
  let n = 0;
  const list = new Proxy(arr, {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) n++;
      return Reflect.get(target, key, receiver);
    },
  });
  return { list, reads: () => n };
}

/** How many elements Array.prototype.sort was asked to order while `fn` ran. */
function sortedElements(fn: () => void): number {
  const proto = Array.prototype as unknown as { sort: (...args: unknown[]) => unknown };
  const original = proto.sort;
  let n = 0;
  proto.sort = function (this: unknown[], ...args: unknown[]) {
    n += this.length;
    return original.apply(this, args);
  };
  try {
    fn();
  } finally {
    proto.sort = original;
  }
  return n;
}

// ── the title manager ────────────────────────────────────────────────────────

test("a series' seasons keep at most MAX_TITLE_SEASONS, read a bounded prefix, and dedupe through a Set", () => {
  const distinct = T.projectTitle("sonarr", "", { id: 1, title: "S", seasons: Array.from({ length: BIG }, (_, i) => ({ seasonNumber: i, monitored: true })) });
  assert.equal(distinct!.seasons.length, T.MAX_TITLE_SEASONS);
  assert.deepEqual([distinct!.seasons[0].seasonNumber, distinct!.seasons.at(-1)!.seasonNumber], [0, T.MAX_TITLE_SEASONS - 1]);

  const dupes = counted(Array.from({ length: BIG }, () => ({ seasonNumber: 3, monitored: false })));
  dupes.list[0] = { seasonNumber: 3, monitored: true };
  const before = dupes.reads();
  const one = T.projectTitle("sonarr", "", { id: 1, title: "S", seasons: dupes.list });
  assert.deepEqual(one!.seasons.map((s) => [s.seasonNumber, s.monitored]), [[3, true]], "first entry wins");
  assert.ok(dupes.reads() - before <= T.MAX_TITLE_SEASONS * SCAN, `read ${dupes.reads() - before} seasons`);

  const honest = T.projectTitle("sonarr", "", { id: 1, title: "S", seasons: [{ seasonNumber: 2 }, { seasonNumber: 0 }, { seasonNumber: 1 }] });
  assert.deepEqual(honest!.seasons.map((s) => s.seasonNumber), [0, 1, 2]);
});

test("projectFiles keeps a repeated file id once, and orders each file's episodes once — not once per row", () => {
  const episodeCount = 5_000;
  const episodes = T.projectEpisodes(Array.from({ length: episodeCount }, (_, i) => ({ id: i + 1, seasonNumber: 1, episodeNumber: episodeCount - i, episodeFileId: 1 })));
  assert.equal(episodes.length, episodeCount);
  const rows = Array.from({ length: 2_000 }, () => ({ id: 1, seasonNumber: 1, relativePath: "pack.mkv", size: 1 }));
  let files: T.TitleFile[] = [];
  const sorted = sortedElements(() => {
    files = T.projectFiles("sonarr", rows, episodes);
  });
  assert.equal(files.length, 1, "one file id is one file");
  assert.equal(files[0].episodes.length, episodeCount);
  assert.deepEqual([files[0].episodes[0].episodeNumber, files[0].episodes.at(-1)!.episodeNumber], [1, episodeCount]);
  assert.ok(sorted <= episodeCount + 1, `sorted ${sorted} elements for ${rows.length} rows`);
});

test("projectFiles keeps at most MAX_TITLE_FILE_IDS files, and reads a bounded prefix of duplicates", () => {
  const distinct = T.projectFiles("radarr", Array.from({ length: T.MAX_TITLE_FILE_IDS + 500 }, (_, i) => ({ id: i + 1, relativePath: `f${i}.mkv`, size: 1 })));
  assert.equal(distinct.length, T.MAX_TITLE_FILE_IDS);
  const dupes = counted(Array.from({ length: T.MAX_TITLE_FILE_IDS * SCAN + BIG }, () => ({ id: 9, relativePath: "f.mkv", size: 1 })));
  assert.equal(T.projectFiles("radarr", dupes.list).length, 1);
  assert.ok(dupes.reads() <= T.MAX_TITLE_FILE_IDS * SCAN, `read ${dupes.reads()} rows`);
});

// ── Admin → Missing ──────────────────────────────────────────────────────────

const missingSeason = (seasonNumber: number) => ({ seasonNumber, statistics: { episodeCount: 2, episodeFileCount: 0 } });

test("a missing series bounds its status and its seasons list", () => {
  const row = { id: 1, title: "S", status: "x".repeat(BIG), seasons: Array.from({ length: BIG }, (_, i) => missingSeason(i + 1)) };
  const series = M.missingSeries(row, "")!;
  assert.ok(series.status !== null && series.status.length <= 40);
  assert.equal(series.seasons.length, M.MAX_MISSING_SEASONS);
  assert.deepEqual([series.seasons[0].seasonNumber, series.seasons.at(-1)!.seasonNumber], [1, M.MAX_MISSING_SEASONS]);

  const dupes = M.missingSeries({ id: 1, title: "S", status: "continuing", seasons: Array.from({ length: 50 }, () => missingSeason(4)) }, "")!;
  assert.equal(dupes.status, "continuing");
  assert.deepEqual(dupes.seasons.map((s) => s.seasonNumber), [4]);
  assert.equal(M.missingSeries({ id: 1, status: "", seasons: [missingSeason(1)] }, "")!.status, null);
});

const upgradable = (id: number, fileId = id) => ({ id, episodeFileId: fileId, hasFile: true, monitored: true });

test("the cutoff search plans at most MAX_TITLE_EPISODES ids, counts an episode once, reads a bounded prefix, and says when it was cut", () => {
  const files = [{ id: 1, qualityCutoffNotMet: true }];
  const many = M.cutoffSearchPlan(Array.from({ length: T.MAX_TITLE_EPISODES + 10 }, (_, i) => upgradable(i + 1, 1)), files);
  assert.equal(many.episodeIds.length, T.MAX_TITLE_EPISODES);
  assert.equal(many.truncated, true);

  const dupes = M.cutoffSearchPlan([upgradable(5, 1), upgradable(5, 1), upgradable(2, 1)], files);
  assert.deepEqual(dupes, { episodeIds: [2, 5] });
  assert.deepEqual(M.planCutoffSearch([upgradable(5, 1), upgradable(2, 1)], files), [2, 5]);

  const junk = counted(Array.from({ length: M.MAX_EPISODE_ROWS_READ + 1_000 }, () => ({ id: "x" })));
  const cut = M.cutoffSearchPlan(junk.list as never, files);
  assert.deepEqual(cut, { episodeIds: [], truncated: true });
  assert.ok(junk.reads() <= M.MAX_EPISODE_ROWS_READ, `read ${junk.reads()} rows`);

  const junkFiles = counted(Array.from({ length: M.MAX_EPISODE_ROWS_READ + 1_000 }, () => ({ id: "x" })));
  assert.equal(M.cutoffSearchPlan([], junkFiles.list as never).truncated, true);
  assert.ok(junkFiles.reads() <= M.MAX_EPISODE_ROWS_READ, `read ${junkFiles.reads()} file rows`);
});

test("searchCutoff sends one capped EpisodeSearch and answers partial when the cap cut it", async () => {
  answers.clear();
  posted = [];
  answers.set(`${SONARR}/api/v3/episode`, () => Array.from({ length: T.MAX_TITLE_EPISODES + 10 }, (_, i) => upgradable(i + 1, 1)));
  answers.set(`${SONARR}/api/v3/episodefile`, () => [{ id: 1, qualityCutoffNotMet: true }]);
  answers.set(`${SONARR}/api/v3/command`, () => ({ id: 77 }));
  const result = await missingData.searchCutoff("sonarr", "", 7);
  assert.deepEqual(result, { commands: 1, seasons: [], episodes: T.MAX_TITLE_EPISODES, partial: true });
  assert.equal((posted[0] as { episodeIds: number[] }).episodeIds.length, T.MAX_TITLE_EPISODES);

  // A series the cap never touched answers without the flag.
  answers.set(`${SONARR}/api/v3/episode`, () => [upgradable(1), upgradable(2, 9)]);
  assert.deepEqual(await missingData.searchCutoff("sonarr", "", 7), { commands: 1, seasons: [], episodes: 1 });
});

test("searchCutoff plans only the series' own episodes and files: another series' rows from an unfiltered answer are dropped", async () => {
  answers.clear();
  posted = [];
  // Episode 3 is this series' but points at another series' below-cutoff file.
  answers.set(`${SONARR}/api/v3/episode`, () => [
    { ...upgradable(1, 10), seriesId: 7 },
    { ...upgradable(2, 20), seriesId: 8 },
    { ...upgradable(3, 20), seriesId: 7 },
  ]);
  answers.set(`${SONARR}/api/v3/episodefile`, () => [{ id: 10, seriesId: 7, qualityCutoffNotMet: true }, { id: 20, seriesId: 8, qualityCutoffNotMet: true }]);
  answers.set(`${SONARR}/api/v3/command`, () => ({ id: 77 }));
  assert.deepEqual(await missingData.searchCutoff("sonarr", "", 7), { commands: 1, seasons: [], episodes: 1 });
  assert.deepEqual((posted[0] as { episodeIds: number[] }).episodeIds, [1]);
});

test("searchMissing answers partial when the episode list is longer than the prefix it read, like the Cutoff search", async () => {
  answers.clear();
  posted = [];
  const aired = "2020-01-01T00:00:00Z";
  const ep = (id: number, hasFile: boolean) => ({ id, seriesId: 7, seasonNumber: 1, episodeNumber: id, hasFile, monitored: true, airDateUtc: aired });
  // Episode 1 is missing; the rest of the read prefix is junk (dropped), and the list runs past it.
  answers.set(`${SONARR}/api/v3/episode`, () => [ep(1, false), ...Array.from({ length: M.MAX_EPISODE_ROWS_READ + 5 }, () => 0)]);
  answers.set(`${SONARR}/api/v3/command`, () => ({ id: 78 }));
  const result = await missingData.searchMissing("sonarr", "", 7, new Date("2026-01-01T00:00:00Z"));
  assert.deepEqual(result, { commands: 1, seasons: [], episodes: 1, partial: true });

  // The same series inside the prefix answers without the flag.
  answers.set(`${SONARR}/api/v3/episode`, () => [ep(1, false), ep(2, true)]);
  assert.deepEqual(await missingData.searchMissing("sonarr", "", 7, new Date("2026-01-01T00:00:00Z")), { commands: 1, seasons: [], episodes: 1 });
});

// ── Manual Import ────────────────────────────────────────────────────────────

test("one manualimport row's rejections stop at MAX_MESSAGES and read a bounded prefix of blanks", () => {
  const rejections = counted(Array.from({ length: BIG }, (_, i) => ({ reason: `reason ${i}` })));
  const [file] = I.importCandidates("radarr", [{ path: "/d/a.mkv", rejections: rejections.list }]);
  assert.equal(file.rejections.length, MAX_MESSAGES);
  assert.equal(file.rejections[0], "reason 0");
  assert.ok(rejections.reads() <= MAX_MESSAGES, `read ${rejections.reads()} rejections`);

  const blanks = counted(Array.from({ length: BIG }, () => ({ reason: "" })));
  assert.deepEqual(I.importCandidates("radarr", [{ path: "/d/a.mkv", rejections: blanks.list }])[0].rejections, []);
  assert.ok(blanks.reads() <= MAX_MESSAGES * SCAN, `read ${blanks.reads()} blank rejections`);
});

test("one manualimport row's episodes, language ids and release type are bounded", () => {
  assert.equal(I.MAX_ROW_EPISODES, I.MAX_OVERRIDE_EPISODES, "a row holds no more episodes than a correction may name");
  const episodes = counted(Array.from({ length: BIG }, (_, i) => ({ id: i + 1, seasonNumber: 1, episodeNumber: i + 1 })));
  const languages = Array.from({ length: BIG }, (_, i) => ({ id: i + 1, name: `L${i}` }));
  const [file] = I.importCandidates("sonarr", [
    { path: "/d/a.mkv", series: { id: 3, title: "S" }, episodes: episodes.list, languages, releaseType: "y".repeat(BIG) },
  ]);
  assert.equal(file.episodes.length, I.MAX_ROW_EPISODES);
  assert.equal(file.episodeIds.length, I.MAX_ROW_EPISODES);
  assert.ok(episodes.reads() <= I.MAX_ROW_EPISODES * SCAN, `read ${episodes.reads()} episodes`);
  assert.equal(file.languageIds.length, I.MAX_ROW_LANGUAGE_IDS);
  assert.equal(file.languages.length, 10);
  assert.ok(file.releaseType !== null && file.releaseType.length <= 40);

  const junk = counted(Array.from({ length: BIG }, () => ({ seasonNumber: "x" })));
  I.importCandidates("sonarr", [{ path: "/d/a.mkv", episodes: junk.list }]);
  assert.ok(junk.reads() <= I.MAX_ROW_EPISODES * SCAN, `read ${junk.reads()} junk episodes`);

  // An honest row is unchanged.
  const [honest] = I.importCandidates("sonarr", [
    { path: "/d/b.mkv", series: { id: 3, title: "S" }, episodes: [{ id: 8, seasonNumber: 1, episodeNumber: 2 }, { id: 7, seasonNumber: 1, episodeNumber: 1 }], languages: [{ id: 1, name: "English" }], releaseType: "multiEpisode", rejections: [{ reason: "Sample" }] },
  ]);
  assert.deepEqual(honest.episodeIds, [7, 8]);
  assert.deepEqual([honest.languages, honest.languageIds, honest.releaseType, honest.rejections, honest.importable], [["English"], [1], "multiEpisode", ["Sample"], true]);
});

test("the import editor's qualities and languages keep a cap, read a bounded prefix, and dedupe through a Set", () => {
  const qualities = queueData.projectImportQualities(Array.from({ length: BIG }, (_, i) => ({ weight: BIG - i, title: `Q${i}`, quality: { id: i + 1 } })));
  assert.equal(qualities.size, queueData.MAX_IMPORT_QUALITIES);
  const junkQ = counted(Array.from({ length: BIG }, () => ({ quality: null })));
  assert.equal(queueData.projectImportQualities(junkQ.list).size, 0);
  assert.ok(junkQ.reads() <= queueData.MAX_IMPORT_QUALITIES * SCAN, `read ${junkQ.reads()} definitions`);
  const dupQ = counted(Array.from({ length: BIG }, () => ({ weight: 1, title: "Same", quality: { id: 4 } })));
  assert.equal(queueData.projectImportQualities(dupQ.list).size, 1);
  assert.ok(dupQ.reads() <= queueData.MAX_IMPORT_QUALITIES * SCAN);
  // The instance's own weight order, first entry of an id winning.
  const ordered = queueData.projectImportQualities([
    { weight: 2, title: "HD", quality: { id: 2, name: "HDTV-720p" } },
    { weight: 1, quality: { id: 1, name: "SDTV" } },
    { weight: 9, title: "HD again", quality: { id: 2 } },
  ]);
  assert.deepEqual([...ordered].map(([id, q]) => [id, q.name]), [[1, "SDTV"], [2, "HD"]]);

  const languages = queueData.projectImportLanguages(Array.from({ length: BIG }, (_, i) => ({ id: i + 1, name: `L${i}` })));
  assert.equal(languages.size, queueData.MAX_IMPORT_LANGUAGES);
  const junkL = counted(Array.from({ length: BIG }, () => ({ id: "x" })));
  assert.equal(queueData.projectImportLanguages(junkL.list).size, 0);
  assert.ok(junkL.reads() <= queueData.MAX_IMPORT_LANGUAGES * SCAN, `read ${junkL.reads()} languages`);
  assert.deepEqual([...queueData.projectImportLanguages([{ id: 1, name: "English" }, { id: 1, name: "Other" }]).values()], [{ id: 1, name: "English" }]);
  assert.equal(queueData.projectImportLanguages({ not: "a list" }).size, 0);
});

test("a correction's episode catalog keeps at most MAX_TITLE_EPISODES and reads a bounded prefix of junk", () => {
  const all = queueData.projectCatalogEpisodes(Array.from({ length: T.MAX_TITLE_EPISODES + 100 }, (_, i) => ({ id: i + 1, seasonNumber: 1, episodeNumber: i + 1 })));
  assert.equal(all.size, T.MAX_TITLE_EPISODES);
  assert.deepEqual(all.get(1), { seasonNumber: 1, episodeNumber: 1 });
  const junk = counted(Array.from({ length: T.MAX_TITLE_EPISODES * SCAN + 1_000 }, () => ({ id: "x" })));
  assert.equal(queueData.projectCatalogEpisodes(junk.list).size, 0);
  assert.ok(junk.reads() <= T.MAX_TITLE_EPISODES * SCAN, `read ${junk.reads()} rows`);
  assert.equal(queueData.projectCatalogEpisodes(null).size, 0);
});
