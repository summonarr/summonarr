// The whole Radarr/Sonarr list fix-match keeps per instance
// (src/lib/fix-match-shared.ts cachedArrList) is dropped when its minute is
// up — by its own timer when nobody reads that instance again, and by the next
// call for any instance — instead of staying referenced until a restart.
import { test, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";

process.env.TOKEN_ENCRYPTION_KEY ??= "ab".repeat(32);

const { ARR_LIST_TTL_MS, cachedArrList, _arrListCacheSizeForTests, _clearArrListCacheForTests } =
  await import("../src/lib/fix-match-shared.ts");

beforeEach(() => {
  _clearArrListCacheForTests();
});

test("a list nobody reads again is dropped by its own timer once the TTL is up", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  try {
    await cachedArrList("radarr", "", async () => ["big list"]);
    assert.equal(_arrListCacheSizeForTests(), 1);
    mock.timers.tick(ARR_LIST_TTL_MS - 1);
    assert.equal(_arrListCacheSizeForTests(), 1, "kept for the whole TTL");
    mock.timers.tick(1);
    assert.equal(_arrListCacheSizeForTests(), 0);
  } finally {
    mock.timers.reset();
  }
});

test("a newer list under the same key outlives the older entry's timer", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  try {
    await cachedArrList("sonarr", "", async () => { throw new Error("down"); }).catch(() => {});
    assert.equal(_arrListCacheSizeForTests(), 0, "a failed load is dropped at once");
    mock.timers.tick(30_000);
    const rows = await cachedArrList("sonarr", "", async () => ["second"]);
    mock.timers.tick(ARR_LIST_TTL_MS - 30_000);
    assert.equal(_arrListCacheSizeForTests(), 1, "the first entry's timer leaves the second alone");
    assert.equal(await cachedArrList("sonarr", "", async () => ["third"]), rows, "still served inside its own TTL");
  } finally {
    mock.timers.reset();
  }
});

test("a call for one instance sweeps every other instance's expired list, and reuses a live one", async () => {
  let loads = 0;
  const load = async () => [++loads];
  const first = await cachedArrList("radarr", "", load, 0);
  await cachedArrList("radarr", "uhd", load, 10_000);
  assert.equal(await cachedArrList("radarr", "", load, ARR_LIST_TTL_MS - 1), first, "inside the TTL the list is shared");
  assert.equal(loads, 2);
  await cachedArrList("sonarr", "", load, ARR_LIST_TTL_MS + 5_000);
  assert.equal(_arrListCacheSizeForTests(), 2, "the default Radarr list expired and went; the UHD one is still live");
  assert.notEqual(await cachedArrList("radarr", "", load, ARR_LIST_TTL_MS + 5_000), first);
});
