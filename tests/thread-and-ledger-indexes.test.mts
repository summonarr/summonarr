// Query shapes and the indexes that serve them. Each of these read every
// matching row and sorted (or fetched whole rows) where an ordered index range
// or one column would do.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
const schema = read("prisma/schema.prisma");
const model = (name: string): string => {
  const m = new RegExp(`^model ${name} \\{[\\s\\S]*?^\\}`, "m").exec(schema);
  assert.ok(m, `model ${name} is missing`);
  return m[0];
};

test("an issue thread's page is an index range in its own order (issueId, newest first, id tiebreak)", () => {
  assert.match(model("IssueMessage"), /@@index\(\[issueId, createdAt\(sort: Desc\), id\(sort: Desc\)\]\)/);
  // The read the index is for: same filter, same order.
  const route = read("src/app/api/issues/[id]/messages/route.ts");
  assert.match(route, /orderBy: \[\{ createdAt: "desc" \}, \{ id: "desc" \}\]/);
});

test("a watch-sync ledger batch is an ordered index range: (pairId, status, createdAt) on both ledgers", () => {
  for (const name of ["WatchSyncMark", "WatchSyncPlexMark"]) {
    assert.match(model(name), /@@index\(\[pairId, status, createdAt\]\)/, name);
  }
  const src = read("src/lib/watch-sync-data.ts");
  assert.equal((src.match(/orderBy: \{ createdAt: "asc" \},\n\s+take: WATCH_SYNC_BATCH/g) ?? []).length, 2);
});

test("a vote's library-presence check reads one column, never the row with its file path", () => {
  const src = read("src/app/api/votes/route.ts");
  const reads = src.match(/prisma\.(?:plex|jellyfin)LibraryItem\.findFirst\(\{[^\n]*\}\)/g) ?? [];
  assert.equal(reads.length, 2);
  for (const r of reads) assert.match(r, /select: \{ tmdbId: true \}/, r);
});

test("the hidden-title scope dedupes voted titles in the database, not in memory", () => {
  const src = read("src/lib/votes-visibility.ts");
  const fn = /export async function hiddenVoteTitles[\s\S]*?\n\}/.exec(src)?.[0] ?? "";
  assert.match(fn, /prisma\.deletionVote\.groupBy\(\{ by: \["tmdbId", "mediaType"\], where \}\)/);
  assert.doesNotMatch(fn, /distinct: \[/);
});
