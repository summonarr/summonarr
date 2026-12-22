// A second decision on one request (decline, reopen, decline again) while the
// first notice is still owed: queueDecisionNotices replaces the unsent row, so
// the requester is never sent the older note. The statement itself runs against
// a real Postgres in tests/db/outbox.test.mts; here its conflict rule is read
// from the SQL handed to the transaction.
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.NEXTAUTH_SECRET ??= "unit-test-session-secret-0123456789abcdef";
process.env.TOKEN_ENCRYPTION_KEY ??= "ab".repeat(32);
process.env.DATABASE_URL ??= "postgresql://unit:unit@127.0.0.1:9/never_connects";

const { queueDecisionNotices, OUTBOX_DECLINED_KIND } = await import("../src/lib/outbox.ts");

test("a decision's notice takes over the row an earlier one left unsent", async () => {
  const sql: string[] = [];
  const tx = { $executeRaw: async (q: { sql: string }) => { sql.push(q.sql); return 1; } };
  await queueDecisionNotices(tx as unknown as Parameters<typeof queueDecisionNotices>[0], OUTBOX_DECLINED_KIND, ["r1"], "admin");
  assert.equal(sql.length, 1);
  const conflict = sql[0].slice(sql[0].indexOf("ON CONFLICT"));
  assert.match(conflict, /^ON CONFLICT \("dedupeKey"\) DO UPDATE/);
  for (const set of ["payload = EXCLUDED.payload", "attempts = 0", '"lockedUntil" = EXCLUDED."lockedUntil"', '"createdAt" = EXCLUDED."createdAt"', '"expiresAt" = EXCLUDED."expiresAt"']) {
    assert.ok(conflict.includes(set), set);
  }
});
