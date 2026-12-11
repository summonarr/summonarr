// Client components that did work nobody saw. The unit suite renders no React
// DOM, so these are structural pins beside the direct tests of the pure halves.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const { parseLiveEvent } = await import("../src/lib/live-event-frames.ts");
const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");

test("blacklist: a blocked row is memoized on its row and busy flag, with one stable remove handler", () => {
  const src = read("src/components/admin/blacklist-manager.tsx");
  // Typing in the search or reason box is state of the same hook as the list
  // (up to 1,000 rows): the rows must not re-render for it.
  assert.match(src, /const BlockedRow = memo\(function BlockedRow\(/);
  assert.match(src, /<BlockedRow key=\{k\} row=\{row\} busy=\{bl\.busy\(k\)\} onRemove=\{onRemove\} \/>/);
  assert.match(src, /const onRemove = useCallback\(\(row: BlacklistKey\) => void removeRef\.current\(row\), \[\]\);/);
  assert.match(src, /const blocked = useMemo\(\(\) => new Set\(items\.map\(/);
});

test("server users: a row's picker lists every account only once it is reached for, and rows are memoized", () => {
  const src = read("src/components/admin/server-user-table.tsx");
  const picker = src.slice(src.indexOf("function LinkPicker("), src.indexOf("function LinkedAccountLabel("));
  assert.ok(picker.length > 0);
  // Rendered up front this was rows x accounts <option>s on every render.
  assert.match(picker, /\{opened && accounts\.map\(\(a\) => \(/);
  assert.doesNotMatch(picker, /\{accounts\.map\(/);
  for (const handler of ["onPointerEnter", "onPointerDown", "onTouchStart", "onFocus"]) {
    assert.match(picker, new RegExp(`${handler}=\\{open\\}`), handler);
  }
  // The pinned account still shows as the selection before the list is filled.
  assert.match(picker, /const pinnedListed = opened && row\.userId !== null && accounts\.some\(/);
  assert.match(picker, /\{row\.userId && row\.user && !pinnedListed && \(/);
  assert.match(src, /const ServerUserRow = memo\(function ServerUserRow\(/);
});

test("Fix file: an unmount that skipped close() supersedes the running release search", () => {
  const src = read("src/components/admin/issue-actions.tsx");
  const dialog = src.slice(src.indexOf("function FixFileDialog("));
  // isAlive is `reqId === releaseReqRef.current`: only a bump ends the poll loop.
  assert.match(dialog, /useEffect\(\(\) => \(\) => \{\s*releaseReqRef\.current\+\+;\s*\}, \[\]\);/);
  assert.match(dialog, /isAlive: \(\) => reqId === releaseReqRef\.current/);
});

test("header search: the 28px result thumbnail asks TMDB for its smallest poster", () => {
  const src = read("src/components/layout/search-bar.tsx");
  assert.match(src, /posterUrl\(media\.posterPath \?\? null, "w92"\)/);
  assert.doesNotMatch(src, /posterUrl\(media\.posterPath \?\? null, "w342"\)/);
});

test("request thread: the comment frame names its comment, and a thread already showing it does not re-read", () => {
  assert.deepEqual(
    parseLiveEvent('{"type":"request:comment","requestId":"r1","commentId":"c9","own":true}'),
    { type: "request:comment", requestId: "r1", commentId: "c9", own: true },
  );
  // An older server's frame (no id) still parses and still reloads.
  assert.deepEqual(parseLiveEvent('{"type":"request:comment","requestId":"r1"}'), { type: "request:comment", requestId: "r1" });
  const route = read("src/app/api/requests/[id]/comments/route.ts");
  assert.match(route, /emitSSE\(\{ type: "request:comment", requestId: id, commentId: comment\.id, userId: request\.requestedBy \}\);/);
  const thread = read("src/components/requests/request-thread.tsx");
  assert.match(thread, /if \(event\.commentId && shownIdsRef\.current\.has\(event\.commentId\)\) return;\s*if \(open\) void load\(undefined, \{ silent: true \}\);/);
  assert.match(thread, /shownIdsRef\.current = new Set\(comments\.map\(\(c\) => c\.id\)\);/);
});
