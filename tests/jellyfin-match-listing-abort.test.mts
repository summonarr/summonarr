// The library match check's Jellyfin listing (jellyfin-library.ts
// listJellyfinMatchEntries) observes the caller's AbortSignal, as its Plex
// twin does: once the advisory lock aborts, the walk rejects at its next page
// instead of paging a large server to the end (guardrail 41).
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.TOKEN_ENCRYPTION_KEY ??= "ab".repeat(32);
console.warn = () => {};

const JF = "http://10.77.0.9:8096";
const TOTAL = 30_000;
const starts: number[] = [];
let onPage: ((startIndex: number) => void) | null = null;
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.origin !== JF || url.pathname !== "/Items") throw new Error(`unexpected fetch ${url}`);
  const start = Number(url.searchParams.get("StartIndex") ?? 0);
  const limit = Number(url.searchParams.get("Limit") ?? 0);
  starts.push(start);
  onPage?.(start);
  const Items = Array.from({ length: Math.max(0, Math.min(limit, TOTAL - start)) }, (_, i) => (
    { Id: `m${start + i}`, Type: "Movie", Name: `Movie ${start + i}`, ProviderIds: { Tmdb: String(start + i + 1) } }
  ));
  return new Response(JSON.stringify({ Items, TotalRecordCount: TOTAL }), { status: 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;

const { listJellyfinMatchEntries } = await import("../src/lib/jellyfin-library.ts");

beforeEach(() => {
  starts.length = 0;
  onPage = null;
});

test("without a signal the whole listing is walked", async () => {
  const entries = await listJellyfinMatchEntries(JF, "key", "", "MOVIE");
  assert.equal(entries.length, TOTAL);
  assert.ok(starts.length > 1, "the fixture spans several pages");
});

test("an abort during the first page stops the walk: it rejects and asks for no further page", async () => {
  const controller = new AbortController();
  onPage = () => controller.abort();
  await assert.rejects(listJellyfinMatchEntries(JF, "key", "", "MOVIE", undefined, controller.signal));
  assert.deepEqual(starts, [0]);
});

test("a signal aborted before the walk starts lists nothing", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(listJellyfinMatchEntries(JF, "key", "", "MOVIE", new Set(["lib-a", "lib-b"]), controller.signal));
  assert.ok(starts.length <= 2, `at most the pages already being asked for (${starts.length})`);
});
