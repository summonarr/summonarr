// A kept admin arr read is keyed by the parameters its handler READS, nothing
// else (src/lib/arr-snapshot.ts SNAPSHOT_QUERY_PARAMS). With the whole query
// string in the key, `?x=1`, `?x=2`, … on a handler that ignores `x` each
// answered 200 and were each kept as a separate view: unbounded keys and URLs
// the byte budget never charged, and a day of background re-reads against
// Radarr/Sonarr for views nobody has open.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { NextRequest } from "next/server";

process.env.NEXTAUTH_SECRET ??= "arr-snapshot-query-params-secret-0123456789";
process.env.TOKEN_ENCRYPTION_KEY ??= "ab".repeat(32);

const {
  SNAPSHOT_MAX_ENTRIES,
  SNAPSHOT_MAX_KEY_CHARS,
  SNAPSHOT_QUERY_PARAMS,
  SNAPSHOT_REFRESH_TIERS,
  arrSnapshotStats,
  dueSnapshots,
  readSnapshot,
  rememberSnapshot,
  resetArrSnapshotsForTests,
  snapshotKey,
  snapshotUrl,
  snapshotted,
} = await import("../src/lib/arr-snapshot.ts");

const ORIGIN = "http://localhost:3000";
const session = { user: { id: "admin-1", role: "ADMIN", permissions: BigInt(0) } } as never;
const read = (handler: (req: NextRequest, ctx: unknown, s: never) => Promise<Response>, pathAndQuery: string) =>
  handler(new NextRequest(`${ORIGIN}${pathAndQuery}`, { headers: { "accept-language": "en" } }), {}, session);

beforeEach(() => resetArrSnapshotsForTests());

test("a parameter the handler does not read is not part of the key or the re-read URL; a repeated one counts once", () => {
  const plain = snapshotKey(`${ORIGIN}/api/admin/arr/tasks`, "en");
  assert.equal(snapshotKey(`${ORIGIN}/api/admin/arr/tasks?x=1&pad=${"p".repeat(500)}`, "en"), plain);
  assert.equal(snapshotKey(`${ORIGIN}/api/admin/queue?cached=1&_=123`, "en"), snapshotKey(`${ORIGIN}/api/admin/queue`, "en"));
  assert.equal(snapshotUrl(`${ORIGIN}/api/admin/arr/tasks?x=1&cached=1`), `${ORIGIN}/api/admin/arr/tasks`);
  // The handler reads the first value (searchParams.get), so only that one names the view.
  const history = snapshotKey(`${ORIGIN}/api/admin/arr/history?service=sonarr&page=2`, "en");
  assert.equal(snapshotKey(`${ORIGIN}/api/admin/arr/history?page=2&service=sonarr&service=junk&x=9`, "en"), history);
  assert.notEqual(snapshotKey(`${ORIGIN}/api/admin/arr/history?service=sonarr&page=3`, "en"), history);
  assert.notEqual(snapshotKey(`${ORIGIN}/api/admin/arr/history?service=radarr&page=2`, "en"), history);
  // Below a basePath too.
  assert.equal(snapshotKey(`${ORIGIN}/base/api/admin/arr/storage?x=1`, "en"), snapshotKey(`${ORIGIN}/base/api/admin/arr/storage`, "en"));
  // A path with no entry keeps every parameter, as before.
  assert.notEqual(snapshotKey(`${ORIGIN}/api/admin/other?x=1`, "en"), snapshotKey(`${ORIGIN}/api/admin/other?x=2`, "en"));
  assert.equal(snapshotKey(`${ORIGIN}/api/admin/arr/tasks?job=abc`, "en"), null);
});

test("junk parameters on a kept read mint ONE view, and the background refresh has one thing to re-read", async () => {
  const GET = snapshotted(async () => Response.json({ tasks: [] }));
  for (let i = 0; i < 50; i++) await read(GET, `/api/admin/arr/tasks?x=${i}&pad=${"p".repeat(200)}`);
  assert.equal(arrSnapshotStats().entries, 1);
  const due = dueSnapshots(Date.now() + 60 * 60_000);
  assert.deepEqual(due.map((d) => d.url), [`${ORIGIN}/api/admin/arr/tasks`]);
  const painted = await read(GET, "/api/admin/arr/tasks?cached=1&x=other");
  assert.equal(painted.status, 200, "the one view paints whatever junk rides along");
});

test("a view whose key and URL are too long is not kept, and the number of views is capped with the oldest-used going first", () => {
  rememberSnapshot("en|/p?" + "k".repeat(SNAPSHOT_MAX_KEY_CHARS), "{}", 1000);
  rememberSnapshot("en|/p?a=1", "{}", 1000, { url: `${ORIGIN}/p?a=${"u".repeat(SNAPSHOT_MAX_KEY_CHARS)}` });
  assert.equal(arrSnapshotStats().entries, 0);
  for (let i = 0; i < SNAPSHOT_MAX_ENTRIES + 5; i++) rememberSnapshot(`k${i}`, "{}", 1000);
  assert.equal(arrSnapshotStats().entries, SNAPSHOT_MAX_ENTRIES);
  assert.equal(readSnapshot("k0", 1000), null);
  assert.equal(readSnapshot("k4", 1000), null);
  assert.ok(readSnapshot("k5", 1000));
});

// The list is hand-written: hold it to the handlers, both ways. A parameter a
// handler reads but the list omits would paint one view's answer for another.
test("each kept read's parameter list is exactly what its GET handler reads", () => {
  for (const tier of SNAPSHOT_REFRESH_TIERS) for (const path of tier.paths) assert.ok(path in SNAPSHOT_QUERY_PARAMS, `${path} has a parameter list`);
  for (const [path, listed] of Object.entries(SNAPSHOT_QUERY_PARAMS)) {
    const file = new URL(`../src/app${path}/route.ts`, import.meta.url);
    assert.ok(existsSync(file), `${path} names a route`);
    const src = readFileSync(file, "utf8");
    const start = src.indexOf("export const GET = withAdmin(snapshotted(");
    assert.ok(start >= 0, `${path}: GET is a kept read`);
    const next = src.indexOf("\nexport const ", start + 1);
    const handler = src.slice(start, next < 0 ? undefined : next);
    const readNames = new Set([...handler.matchAll(/\.get\("([A-Za-z]+)"\)/g)].map((m) => m[1]));
    readNames.delete("job");
    assert.deepEqual([...readNames].sort(), [...listed].sort(), path);
    // The whole query is never handed on to something that could read more of it.
    assert.ok(!/\b(searchParams|params|q)\s*[,)]/.test(handler.replace(/req\.nextUrl\.searchParams;/g, "")), `${path}: the query object stays in the handler`);
  }
});
