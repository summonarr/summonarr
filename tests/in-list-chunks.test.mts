// inListChunks (src/lib/in-list-chunks.ts) and its use by the recent-only
// library writers: the window those routes insert from is bounded by time, not
// by count, so every `in` list built from it must go to Prisma in chunks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const { inListChunks, IN_LIST_CHUNK } = await import("../src/lib/in-list-chunks.ts");

test("a list past the chunk size is split, each distinct value sent once", () => {
  const ids = Array.from({ length: IN_LIST_CHUNK * 2 + 5 }, (_, i) => i);
  const chunks = inListChunks([...ids, 0, 1, 2]);
  assert.deepEqual(chunks.map((c) => c.length), [IN_LIST_CHUNK, IN_LIST_CHUNK, 5]);
  assert.deepEqual(chunks.flat(), ids, "order kept, duplicates dropped");
  assert.ok(IN_LIST_CHUNK < 32_766, "a chunk stays under Postgres's bind-parameter limit");
});

test("a short list is one chunk and an empty one is none", () => {
  assert.deepEqual(inListChunks(["a", "b", "a"]), [["a", "b"]]);
  assert.deepEqual(inListChunks([]), []);
  assert.deepEqual(inListChunks(new Set([1, 2, 3]), 2), [[1, 2], [3]]);
  assert.deepEqual(inListChunks([1, 2], 0), [[1], [2]], "a nonsense size never loops forever");
});

// The route files export only handlers, so the writers are pinned by source:
// every `in:` filter in the recent-only insert takes a chunk, never a mapped
// or spread whole list.
for (const [name, fn] of [["plex", "insertRecentPlexRows"], ["jellyfin", "insertRecentJellyfinRows"]] as const) {
  test(`the ${name} recent-only writer sends no whole-window list as one \`in\` filter`, () => {
    const src = readFileSync(new URL(`../src/app/api/sync/${name}/route.ts`, import.meta.url), "utf8");
    const start = src.indexOf(`async function ${fn}(`);
    assert.ok(start >= 0, `${fn} exists`);
    const writer = src.slice(start, src.indexOf("\n}\n", start));
    const stored = src.slice(src.indexOf("async function storedTmdbIds("));
    const storedBody = stored.slice(0, stored.indexOf("\n}\n"));
    for (const body of [writer, storedBody]) {
      for (const m of body.matchAll(/\bin:\s*([^}\n]+)/g)) {
        assert.match(m[1].trim(), /^(ids|keys)\b/, `\`in: ${m[1].trim()}\` must be a chunk from inListChunks`);
      }
    }
    assert.match(writer, /storedTmdbIds\(instance, "MOVIE"/);
    assert.match(writer, /storedTmdbIds\(instance, "TV"/);
    assert.match(writer + storedBody, /for \(const (ids|keys) of inListChunks\(/);
    assert.doesNotMatch(writer, /Promise\.all\([^)]*tx\./s, "queries on the transaction run one at a time");
  });
}
