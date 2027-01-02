// Unit tests for the OMDB quota-lockout logic (src/lib/omdb.ts). The free tier
// is 1,000 requests/day and OMDB signals exhaustion as a Response="False" +
// Error-string JSON body — carried on HTTP 200 in some paths but demonstrably
// on HTTP 401 by its key-validation layer (the one that owns the daily
// counter) — or as a plain HTTP 429. The module keeps an in-process lockout
// that suspends ALL OMDB calls for 1 hour once a quota condition is seen.
// The contracts pinned here:
//   - the lockout trips on HTTP 429 and on quota-error bodies ("limit"/
//     "quota") on BOTH transports — HTTP 200 and non-2xx (the 401 walk at the
//     bottom of the file),
//   - it does NOT trip on "Invalid API key" (an operator fixing their key needs
//     immediate feedback, not a 1h suspension) or on a genuine not-found,
//   - while locked, cold-cache lookups short-circuit WITHOUT touching the
//     network (getOmdbRatings throws — its transient semantics — and
//     fetchAndCacheOmdbForTmdb returns { quotaExhausted, transient }),
//   - cached values are still served while locked (the cache read precedes the
//     lockout check),
//   - the lockout expires after exactly QUOTA_LOCKOUT_MS (strict <, so the
//     boundary instant is already unlocked) and calls flow again.
//
// Tests in this file are ORDER-DEPENDENT: the lockout is module-global state
// with no reset export, so the sequence below walks it through
// unlocked → tripped → expired → re-tripped → expired deliberately, using
// node:test mock timers (Date only) to control the clock.
//
// No DB or network is touched: prisma.setting / prisma.tmdbCache are shadowed
// in-memory (tests/_helpers.mts), globalThis.fetch is a scripted mock, and
// dns/promises.lookup is stubbed so the safe-fetch SSRF resolver never issues
// a real lookup for www.omdbapi.com.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32); // prisma.ts pulls in token-crypto

// Freeze the clock BEFORE the module graph loads (imports below are DYNAMIC —
// static imports would hoist above this): every Date.now() in the tests —
// lockout arithmetic, cache TTLs, the API-key memo — reads the mocked time.
const T0 = Date.UTC(2026, 0, 15, 12, 0, 0);
mock.timers.enable({ apis: ["Date"], now: T0 });
const HOUR_MS = 60 * 60 * 1000; // QUOTA_LOCKOUT_MS in src/lib/omdb.ts

// ── DNS stub ────────────────────────────────────────────────────────────────
// safeFetchTrusted resolves the hostname (twice: policy check + the TOCTOU
// re-check) via dns/promises `lookup` on the default-imported object; stub it
// with a fixed public address so no query leaves the process. Guarded like the
// prisma shadow — a non-writable core module would otherwise hang on real DNS.
const fakeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;
if ((dns as { lookup: unknown }).lookup !== fakeLookup) {
  throw new Error("could not stub dns.lookup — aborting before a real DNS query can leave the process");
}

// ── console capture ─────────────────────────────────────────────────────────
// Every path here is warn/error-noisy by design (lockout trip warns, transient
// throws are logged). Capture instead of printing; the warn text is asserted.
const warns: string[] = [];
const errors: string[] = [];
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel } = await import("./_helpers.mts");
const { fetchAndCacheOmdbForTmdb, getOmdbRatings, getOmdbRatingsForTmdb, isOmdbQuotaLocked, reloadOmdbApiKey, testOmdbConnection } =
  await import("../src/lib/omdb.ts");
type OmdbRatings = import("../src/lib/omdb.ts").OmdbRatings;

// ── prisma stubs ────────────────────────────────────────────────────────────
// getApiKey reads the omdbApiKey Setting; getCache/setCache (tmdb-cache.ts)
// read/upsert TmdbCache rows. Both shadowed in-memory.
// Only the walks at the bottom change it.
let omdbKey = "test-omdb-key";
shadowPrismaModel(prisma, "setting", {
  findUnique: async (args: { where: { key: string } }) =>
    args.where.key === "omdbApiKey" ? { key: "omdbApiKey", value: omdbKey } : null,
});

type CacheRow = { key: string; data: string; cachedAt: Date; expiresAt: Date };
const cacheRows = new Map<string, CacheRow>();
shadowPrismaModel(prisma, "tmdbCache", {
  findUnique: async (args: { where: { key: string } }) => cacheRows.get(args.where.key) ?? null,
  upsert: async (args: { where: { key: string }; create: CacheRow }) => {
    cacheRows.set(args.where.key, args.create);
    return args.create;
  },
  deleteMany: async (args: { where: { key: string } }) => {
    cacheRows.delete(args.where.key);
    return { count: 1 };
  },
});

// ── scripted fetch ──────────────────────────────────────────────────────────
type FetchCall = { url: string };
const fetchCalls: FetchCall[] = [];
let nextResponse: (() => Response) | null = null; // null ⇒ any fetch is a test failure

globalThis.fetch = (async (input: RequestInfo | URL) => {
  fetchCalls.push({ url: String(input) });
  if (!nextResponse) throw new Error("unexpected fetch — this test must not reach the network path");
  return nextResponse();
}) as typeof fetch;

function omdbBody(body: unknown): () => Response {
  return () =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
}

function script(responder: (() => Response) | null): void {
  fetchCalls.length = 0;
  nextResponse = responder;
}

// ── the ordered walk ────────────────────────────────────────────────────────

test("baseline: process starts unlocked", () => {
  assert.equal(isOmdbQuotaLocked(), false);
});

test("'Invalid API key' is transient (throws) but does NOT trip the lockout or cache a sentinel", async () => {
  script(omdbBody({ Response: "False", Error: "Invalid API key!" }));
  await assert.rejects(() => getOmdbRatings("tt0000001"), /transient/i);
  assert.equal(fetchCalls.length, 1);
  assert.equal(isOmdbQuotaLocked(), false); // an admin fixing their key gets immediate feedback
  assert.equal(cacheRows.has("omdb:tt0000001"), false); // never negative-cached as not-found
});

test("a genuine not-found returns null, does not lock, and writes NOTHING (getOmdbRatings is cache-free)", async () => {
  // The imdb-keyed cache layer was removed: fetchAndCacheOmdbForTmdb's
  // tmdb-keyed rows are the app's one OMDB cache; this function is the raw
  // lookup underneath it.
  script(omdbBody({ Response: "False", Error: "Incorrect IMDb ID." }));
  assert.equal(await getOmdbRatings("tt0000002"), null);
  assert.equal(isOmdbQuotaLocked(), false);
  assert.equal(cacheRows.has("omdb:tt0000002"), false, "no imdb-keyed sentinel may be written");
});

test("a Response=False quota body ('Request limit reached!') throws AND trips the lockout", async () => {
  script(omdbBody({ Response: "False", Error: "Request limit reached!" }));
  await assert.rejects(() => getOmdbRatings("tt0000003"), /transient/i);
  assert.equal(isOmdbQuotaLocked(), true);
  assert.ok(
    warns.some((w) => w.includes("[omdb] Quota lockout tripped")),
    "lockout trip must warn with the [omdb] scope",
  );
  assert.equal(cacheRows.has("omdb:tt0000003"), false); // quota miss never negative-cached
});

test("while locked, a cold-cache getOmdbRatings throws WITHOUT touching the network", async () => {
  script(null); // any fetch fails the test
  await assert.rejects(() => getOmdbRatings("tt0000004"), /quota locked/i);
  assert.equal(fetchCalls.length, 0);
});

test("while locked, a cached tmdb-keyed value is still served (cache read precedes the lockout check)", async () => {
  // The serve-while-locked contract lives at the tmdb-keyed layer now
  // (getOmdbRatingsForTmdb) — getOmdbRatings itself is cache-free.
  const cached: OmdbRatings = {
    imdbId: "tt0000005",
    imdbRating: "8.1",
    imdbVotes: "120,000",
    rottenTomatoes: "92%",
    metacritic: "78/100",
  };
  cacheRows.set("omdb:tmdb:movie:505", {
    key: "omdb:tmdb:movie:505",
    data: JSON.stringify(cached),
    cachedAt: new Date(),
    expiresAt: new Date(Date.now() + 60_000),
  });
  script(null);
  assert.deepEqual(await getOmdbRatingsForTmdb(505, "movie"), { found: true, data: cached });
  assert.equal(fetchCalls.length, 0);
});

test("while locked, fetchAndCacheOmdbForTmdb short-circuits with quotaExhausted+transient", async () => {
  script(null);
  assert.deepEqual(await fetchAndCacheOmdbForTmdb(550, "movie"), {
    found: false,
    keyConfigured: true,
    quotaExhausted: true,
    transient: true,
  });
  assert.equal(fetchCalls.length, 0); // skips the TMDB external_ids resolve too
});

test("the lockout holds up to (but not at) the 1h boundary — strict-< expiry", async () => {
  mock.timers.setTime(T0 + HOUR_MS - 1);
  assert.equal(isOmdbQuotaLocked(), true);
  mock.timers.setTime(T0 + HOUR_MS);
  assert.equal(isOmdbQuotaLocked(), false);
});

test("after expiry, calls flow again — a Response=True body parses to ratings", async () => {
  script(omdbBody({
    Response: "True",
    imdbID: "tt0000006",
    imdbRating: "7.5",
    imdbVotes: "50,000",
    Ratings: [{ Source: "Rotten Tomatoes", Value: "88%" }],
    Metascore: "70",
  }));
  assert.deepEqual(await getOmdbRatings("tt0000006"), {
    imdbId: "tt0000006",
    imdbRating: "7.5",
    imdbVotes: "50,000",
    rottenTomatoes: "88%",
    metacritic: "70/100",
  });
  assert.equal(fetchCalls.length, 1);
  assert.equal(isOmdbQuotaLocked(), false);
});

test("an HTTP 429 throws AND re-trips the lockout", async () => {
  script(() => new Response("rate limited", { status: 429 }));
  await assert.rejects(() => getOmdbRatings("tt0000007"), /429/);
  assert.equal(isOmdbQuotaLocked(), true);
});

test("the 429 lockout also expires after exactly 1h from the trip", () => {
  // The 429 tripped at T0+1h (time was not advanced since), so it holds until T0+2h.
  mock.timers.setTime(T0 + 2 * HOUR_MS - 1);
  assert.equal(isOmdbQuotaLocked(), true);
  mock.timers.setTime(T0 + 2 * HOUR_MS);
  assert.equal(isOmdbQuotaLocked(), false);
});

// ── the HTTP-401 transport (appended to the walk: currently UNLOCKED at T0+2h) ──
// OMDB's key-validation layer — the same layer that owns the daily request
// counter — answers HTTP 401 with the identical JSON error body the 200-path
// carries. Before the non-2xx body parse landed, a 401 threw before res.json(),
// so real daily exhaustion NEVER tripped the lockout and every quota defense
// keyed off isOmdbQuotaLocked() (prewarm aborts, blocking-path short-circuits)
// stayed inert. These pin the 401 discrimination: quota message trips,
// invalid-key still deliberately doesn't.

test("an HTTP 401 with an invalid-key body throws but does NOT trip the lockout", async () => {
  script(() => new Response(JSON.stringify({ Response: "False", Error: "Invalid API key!" }), {
    status: 401,
    headers: { "content-type": "application/json" },
  }));
  await assert.rejects(() => getOmdbRatings("tt0000008"), /401/);
  assert.equal(isOmdbQuotaLocked(), false, "an operator fixing their key must not be suspended for 1h");
});

test("an HTTP 401 with a quota body ('Request limit reached!') throws AND trips the lockout", async () => {
  script(() => new Response(JSON.stringify({ Response: "False", Error: "Request limit reached!" }), {
    status: 401,
    headers: { "content-type": "application/json" },
  }));
  await assert.rejects(() => getOmdbRatings("tt0000009"), /401/);
  assert.equal(isOmdbQuotaLocked(), true);
  assert.ok(warns.some((w) => w.includes("Request limit reached!")), "the trip warn names the quota message");
});

test("an HTTP 401 with a NON-JSON body still throws cleanly (no trip, no crash on the body parse)", async () => {
  // Expire the 401-quota lockout first (tripped at T0+2h → holds until T0+3h).
  mock.timers.setTime(T0 + 3 * HOUR_MS);
  assert.equal(isOmdbQuotaLocked(), false);
  script(() => new Response("<html>gateway error</html>", { status: 502 }));
  await assert.rejects(() => getOmdbRatings("tt0000010"), /502/);
  assert.equal(isOmdbQuotaLocked(), false);
});

// ── transport circuit breaker ───────────────────────────────────────────────
// Every trip site above needs a RESPONSE. A request that never gets one — a
// blackholed host, a container with broken IPv6 — tripped nothing, so
// isOmdbQuotaLocked() stayed false however comprehensively OMDB was
// unreachable, and each attempt burned a full 10s timeout to learn nothing.
// Observed live at 100% failure while MDBList calls through the same
// safeFetchTrusted succeeded.
function omdbTimeout(): () => Response {
  return () => {
    // The shape safe-fetch discriminates on to raise SafeFetchError("timeout").
    const err = new Error("The operation was aborted due to timeout");
    err.name = "TimeoutError";
    throw err;
  };
}

test("a RUN of timeouts trips the lockout, but a single one does not", async () => {
  mock.timers.setTime(T0 + 4 * HOUR_MS); // past every lockout above
  assert.equal(isOmdbQuotaLocked(), false);
  script(omdbTimeout());

  // Threshold, not one-strike: a quota body is authoritative immediately, but a
  // lone timeout is a blip and must not suspend ratings for an hour. Each
  // sequential timeout takes OMDB_FETCH_TIMEOUT_MS (10s) in real life.
  for (let i = 0; i < 4; i++) {
    await assert.rejects(() => getOmdbRatings(`tt000010${i}`), /timed out/);
    assert.equal(isOmdbQuotaLocked(), false, `${i + 1} timeout(s) is a blip, not a verdict`);
    mock.timers.tick(10_000);
  }

  await assert.rejects(() => getOmdbRatings("tt0000105"), /timed out/);
  assert.equal(isOmdbQuotaLocked(), true, "the 5th consecutive transport failure, 40s into the run, IS a reachability verdict");
  assert.ok(warns.some((w) => w.includes("consecutive transport failures")), "the trip warn names the cause");
});

test("any response clears the transport count — failures must be CONSECUTIVE to trip", async () => {
  mock.timers.setTime(T0 + 6 * HOUR_MS); // past the lockout the test above tripped
  assert.equal(isOmdbQuotaLocked(), false);

  script(omdbTimeout());
  for (let i = 0; i < 4; i++) {
    await assert.rejects(() => getOmdbRatings(`tt000020${i}`), /timed out/);
    mock.timers.tick(10_000);
  }

  // One real response proves the host is up. Note it is a 502 — the point is
  // that ANY response clears the count, not that the call succeeded.
  script(() => new Response("<html>bad gateway</html>", { status: 502 }));
  await assert.rejects(() => getOmdbRatings("tt0000210"), /502/);

  script(omdbTimeout());
  for (let i = 0; i < 4; i++) {
    await assert.rejects(() => getOmdbRatings(`tt000022${i}`), /timed out/);
    mock.timers.tick(10_000);
  }
  assert.equal(isOmdbQuotaLocked(), false, "the count restarted at the response — 4 + 4 is not 5 in a row");
});

test("a BURST of parallel timeouts (one batch hitting one blip) is not a run — it trips nothing", async () => {
  // After the test above, and early enough that the lockout this trips (an
  // hour) has lapsed by the rejected-key walk below (T0+8h).
  mock.timers.setTime(T0 + 6 * HOUR_MS + 10 * 60_000);
  script(() => new Response("<html>ok</html>", { status: 502 }));
  await assert.rejects(() => getOmdbRatings("tt0000230"), /502/); // clears any count left above
  script(omdbTimeout());
  // Six lookups at once — the prewarm's batch of five plus one — all timing out
  // at the same instant: past the count, but spanning no time at all.
  const burst = Array.from({ length: 6 }, (_, i) => assert.rejects(() => getOmdbRatings(`tt000024${i}`), /timed out/));
  await Promise.all(burst);
  assert.equal(isOmdbQuotaLocked(), false, "one blip must not suspend OMDb for an hour");
  // The run continuing 30s later is a reachability verdict.
  mock.timers.tick(30_000);
  await assert.rejects(() => getOmdbRatings("tt0000250"), /timed out/);
  assert.equal(isOmdbQuotaLocked(), true);
});

// ── the rejected key (appended to the walk: unlocked from T0+8h) ────────────
// "Invalid API key!" must not trip the hour-long lockout (above), but without
// anything every cold title re-asked OMDb and logged two error lines. The KEY
// is latched instead: while it is the stored key, fetchAndCacheOmdbForTmdb asks
// nobody; a changed key, a passing Settings → Test, or an hour clear it.
const API_KEY_MEMO_MS = 30_000; // omdb.ts's getApiKey memo
const REFUSED = { found: false, keyConfigured: true, transient: true, keyRejected: true };
const unauthorized = () => () =>
  new Response(JSON.stringify({ Response: "False", Error: "Invalid API key!" }), {
    status: 401,
    headers: { "content-type": "application/json" },
  });
const rated = omdbBody({ Response: "True", Title: "The Matrix", imdbRating: "8.7" });

test("an invalid key is latched: the next cold titles ask nobody, the lockout stays off, and it is said once", async () => {
  mock.timers.setTime(T0 + 8 * HOUR_MS); // past every lockout, and the key memo
  omdbKey = "key-omdb-refuses";
  warns.length = 0;
  errors.length = 0;

  script(unauthorized());
  assert.deepEqual(await fetchAndCacheOmdbForTmdb(901, "movie", null, "tt0000901"), REFUSED);
  assert.equal(fetchCalls.length, 1);

  script(null); // any fetch fails the test
  assert.deepEqual(await fetchAndCacheOmdbForTmdb(902, "movie", null, "tt0000902"), REFUSED);
  assert.deepEqual(await getOmdbRatingsForTmdb(903, "movie"), REFUSED, "a page's cold read goes through the same gate");
  assert.equal(fetchCalls.length, 0);
  assert.equal(isOmdbQuotaLocked(), false, "never the hour-long lockout");
  assert.equal(warns.filter((w) => w.includes("[omdb] OMDb refused the API key")).length, 1);
  assert.equal(errors.length, 0, "no per-title error lines");
  assert.equal(cacheRows.has("omdb:tmdb:movie:902"), false, "never negative-cached");
});

test("a changed key is asked at once", async () => {
  omdbKey = "replacement-key";
  mock.timers.setTime(T0 + 8 * HOUR_MS + API_KEY_MEMO_MS + 1_000);
  script(rated);
  assert.equal((await fetchAndCacheOmdbForTmdb(904, "movie", null, "tt0000904")).found, true);
  assert.equal(fetchCalls.length, 1);
});

test("switching back to the refused key keeps it refused, and a passing Settings → Test clears it", async () => {
  omdbKey = "key-omdb-refuses";
  mock.timers.setTime(T0 + 8 * HOUR_MS + 2 * (API_KEY_MEMO_MS + 1_000));
  script(null);
  assert.deepEqual(await fetchAndCacheOmdbForTmdb(905, "movie", null, "tt0000905"), REFUSED);

  script(rated);
  assert.equal(await testOmdbConnection(), "The Matrix", "the Test ignores the latch");
  assert.equal(fetchCalls.length, 1);
  assert.equal((await fetchAndCacheOmdbForTmdb(906, "movie", null, "tt0000906")).found, true);
  assert.equal(fetchCalls.length, 2, "the cleared key is asked again");
});

test("a key refused on the 200 transport is latched too, and asked again after an hour (an OMDb key works once activated)", async () => {
  const start = T0 + 9 * HOUR_MS;
  mock.timers.setTime(start);
  script(omdbBody({ Response: "False", Error: "Invalid API key!" }));
  assert.deepEqual(await fetchAndCacheOmdbForTmdb(907, "movie", null, "tt0000907"), REFUSED);

  script(null);
  mock.timers.setTime(start + HOUR_MS - 1);
  assert.deepEqual(await fetchAndCacheOmdbForTmdb(908, "movie", null, "tt0000908"), REFUSED);

  mock.timers.setTime(start + HOUR_MS);
  script(rated);
  assert.equal((await fetchAndCacheOmdbForTmdb(909, "movie", null, "tt0000909")).found, true);
  assert.equal(fetchCalls.length, 1);
});

// ── a quota belongs to its key ──────────────────────────────────────────────

const settle = () => new Promise((r) => setImmediate(r));

test("replacing the key lifts the lockout the old key's quota earned; the same key keeps it", async () => {
  mock.timers.setTime(T0 + 12 * HOUR_MS);
  omdbKey = "spent-key";
  script(omdbBody({ Response: "False", Error: "Request limit reached!" }));
  await fetchAndCacheOmdbForTmdb(910, "movie", null, "tt0000910");
  assert.equal(isOmdbQuotaLocked(), true);

  reloadOmdbApiKey();
  await settle();
  assert.equal(isOmdbQuotaLocked(), true, "saving the same key again changes nothing");

  omdbKey = "fresh-key";
  reloadOmdbApiKey();
  await settle();
  assert.equal(isOmdbQuotaLocked(), false);
  script(rated);
  assert.equal((await fetchAndCacheOmdbForTmdb(911, "movie", null, "tt0000911")).found, true);
});

test("a late quota answer to the replaced key does not lock the new one", async () => {
  const scripted = globalThis.fetch;
  let release: () => void = () => {};
  const held = new Promise<void>((r) => { release = r; });
  globalThis.fetch = (async () => {
    await held;
    return new Response("slow down", { status: 429 });
  }) as typeof fetch;
  try {
    const late = fetchAndCacheOmdbForTmdb(912, "movie", null, "tt0000912");
    await settle();
    omdbKey = "fresher-key";
    reloadOmdbApiKey();
    await settle();
    release();
    await late;
  } finally {
    globalThis.fetch = scripted;
  }
  assert.equal(isOmdbQuotaLocked(), false);
});
