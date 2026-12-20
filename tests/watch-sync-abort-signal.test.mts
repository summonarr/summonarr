// Watch sync's per-series episode walks and per-item state reads observe the
// run's AbortSignal (guardrail 41). They took none: once the run's budget or
// its lock ended, up to four multi-page walks paged on to the end and each
// chunked state read sent every remaining chunk, holding the lock meanwhile.
//   - An episode walk REJECTS at its next page: a cut listing must never read
//     as the whole show (the caller would mark too little, for good).
//   - A chunked state read and the in-progress list STOP and return what they
//     read: the caller checks the signal and uses none of it.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
process.env.NEXTAUTH_SECRET = "watch-sync-abort-test-secret-0123456789abcdef";
console.warn = () => {};
console.error = () => {};

const PLEX = "http://10.83.0.1:32400";
const JF = "http://10.84.0.1:8096";
let calls: URL[] = [];
let respond: (url: URL) => Response = (url) => { throw new Error(`unexpected fetch ${url}`); };
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = new URL(String(input));
  calls.push(url);
  return respond(url);
}) as typeof fetch;
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

const { getJellyfinEpisodeIds, getJellyfinUserStates, getJellyfinInProgress } = await import("../src/lib/jellyfin.ts");
const { getPlexEpisodeKeys, getPlexUserStates, getPlexViewCounts } = await import("../src/lib/plex.ts");

beforeEach(() => {
  calls = [];
});

// A server that always has another full page.
const jellyfinEpisodePage = (url: URL) => {
  const start = Number(url.searchParams.get("StartIndex"));
  const limit = Number(url.searchParams.get("Limit"));
  return json({
    Items: Array.from({ length: limit }, (_, i) => ({ Id: `e${start + i}`, ParentIndexNumber: 1, IndexNumber: start + i + 1 })),
    TotalRecordCount: limit * 40,
  });
};
const plexEpisodePage = (url: URL) => {
  const start = Number(url.searchParams.get("X-Plex-Container-Start"));
  const size = Number(url.searchParams.get("X-Plex-Container-Size"));
  return json({
    MediaContainer: {
      totalSize: size * 40,
      size,
      Metadata: Array.from({ length: size }, (_, i) => ({ ratingKey: String(1000 + start + i), parentIndex: 1, index: start + i + 1 })),
    },
  });
};

test("a Jellyfin episode walk rejects at its next page once the signal aborts, instead of paging to the end", async () => {
  const ac = new AbortController();
  respond = (url) => {
    if (calls.length === 2) ac.abort();
    return jellyfinEpisodePage(url);
  };
  await assert.rejects(getJellyfinEpisodeIds(JF, "k", "series-1", ac.signal));
  assert.ok(calls.length <= 3, `${calls.length} pages were read after the abort`);
});

test("a Plex episode walk rejects at its next page once the signal aborts", async () => {
  const ac = new AbortController();
  respond = (url) => {
    if (calls.length === 2) ac.abort();
    return plexEpisodePage(url);
  };
  await assert.rejects(getPlexEpisodeKeys(PLEX, "t", "77", ac.signal));
  assert.ok(calls.length <= 3, `${calls.length} pages were read after the abort`);
});

test("without a signal both walks still read every page", async () => {
  respond = (url) => {
    const start = Number(url.searchParams.get("StartIndex"));
    const limit = Number(url.searchParams.get("Limit"));
    // The completeness walk asks for one item past the kept page (boundary
    // check). The listing itself is two full kept pages plus one.
    const kept = 1000;
    const last = start >= kept * 2;
    const n = last ? 1 : Math.min(limit, kept + (limit > kept ? 1 : 0));
    return json({ Items: Array.from({ length: n }, (_, i) => ({ Id: `e${start + i}`, ParentIndexNumber: 1, IndexNumber: start + i + 1 })), TotalRecordCount: kept * 2 + 1 });
  };
  const eps = await getJellyfinEpisodeIds(JF, "k", "series-1");
  assert.equal(calls.length, 3);
  assert.equal(eps.length, 2001);
});

test("a Jellyfin state read stops before its next chunk and returns what it read", async () => {
  const ids = Array.from({ length: 250 }, (_, i) => `item-${i}`);
  const answer = (url: URL) => json({ Items: url.searchParams.get("Ids")!.split(",").map((Id) => ({ Id, Type: "Movie", UserData: { Played: true } })) });
  respond = answer;
  const all = await getJellyfinUserStates(JF, "k", "u", ids);
  assert.equal(calls.length, 3, "three chunks without a signal");
  assert.equal(all.size, 250);

  calls = [];
  const ac = new AbortController();
  respond = (url) => {
    ac.abort();
    return answer(url);
  };
  const partial = await getJellyfinUserStates(JF, "k", "u", ids, ac.signal);
  assert.equal(calls.length, 1, "no chunk is sent after the abort");
  assert.ok(partial.size > 0 && partial.size < 250);
});

test("a Plex state read stops before its next chunk; the view-count read passes the signal on", async () => {
  const keys = Array.from({ length: 120 }, (_, i) => String(5000 + i));
  const answer = (url: URL) => json({
    MediaContainer: { Metadata: url.pathname.split("/").pop()!.split(",").map((ratingKey) => ({ ratingKey, viewCount: 1 })) },
  });
  respond = answer;
  assert.equal((await getPlexUserStates(PLEX, "t", keys)).size, 120);
  assert.equal(calls.length, 3);

  for (const read of [getPlexUserStates, getPlexViewCounts]) {
    calls = [];
    const ac = new AbortController();
    respond = (url) => {
      ac.abort();
      return answer(url);
    };
    const partial = await read(PLEX, "t", keys, ac.signal);
    assert.equal(calls.length, 1);
    assert.ok(partial.size > 0 && partial.size < 120);
  }
});

test("the Jellyfin in-progress list ends at the page the abort landed on, and an aborted signal reads nothing", async () => {
  const ac = new AbortController();
  respond = (url) => {
    ac.abort();
    const start = Number(url.searchParams.get("StartIndex"));
    const limit = Number(url.searchParams.get("Limit"));
    return json({
      Items: Array.from({ length: limit }, (_, i) => ({ Id: `m${start + i}`, Type: "Movie", RunTimeTicks: 72_000_000_000, UserData: { PlaybackPositionTicks: 6_000_000_000 } })),
      TotalRecordCount: limit * 40,
    });
  };
  await getJellyfinInProgress(JF, "k", "u", { full: true, signal: ac.signal });
  assert.equal(calls.length, 1);
  calls = [];
  assert.deepEqual(await getJellyfinInProgress(JF, "k", "u", { signal: ac.signal }), []);
  assert.equal(calls.length, 0);
});

test("the watch-sync run hands its signal to every one of those reads", () => {
  const src = readFileSync(new URL("../src/lib/watch-sync-data.ts", import.meta.url), "utf8");
  assert.match(src, /getPlexEpisodeKeys\(c\.url, c\.token, showKey, this\.signal\)/);
  assert.match(src, /getJellyfinEpisodeIds\(c\.url, c\.apiKey, seriesId, this\.signal\)/);
  for (const name of ["getJellyfinUserStates", "getPlexUserStates", "getPlexViewCounts"]) {
    const uses = src.split("\n").filter((line) => line.includes(`${name}(`));
    assert.ok(uses.length > 0, name);
    for (const use of uses) assert.ok(use.includes(", signal)"), use);
  }
  assert.match(src, /getJellyfinInProgress\(jfCfg\.url, jfCfg\.apiKey, jfUser, \{ full, signal \}\)/);
});
