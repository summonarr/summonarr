// Lists for a Prisma `in` filter whose length follows a library, not a page.
// Past Postgres's 32,766 bind parameters Prisma splits one read into several
// statements run in parallel on one connection, or throws P2029 (guardrail
// 23c), so such a list is sent in chunks, one awaited statement at a time.

/** Values per `in` list: well under the bind-parameter limit, with room for the other filters. */
export const IN_LIST_CHUNK = 10_000;

/** Each distinct value once, in order of first appearance, in lists of at most `size`. */
export function inListChunks<T>(values: Iterable<T>, size: number = IN_LIST_CHUNK): T[][] {
  const step = Math.max(1, Math.floor(size));
  const distinct = [...new Set(values)];
  const chunks: T[][] = [];
  for (let i = 0; i < distinct.length; i += step) chunks.push(distinct.slice(i, i + step));
  return chunks;
}
