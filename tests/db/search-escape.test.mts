// Search terms holding LIKE metacharacters, against a REAL Postgres: Prisma's
// `contains` emits no ESCAPE clause, so only the database can say whether the
// escaped term is read back literally.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { prisma, resetDb, makeUser, closeDb } from "./_harness.mts";
import { buildAuditLogWhere } from "@/lib/audit-log-filter.ts";
import { countVotedTitles } from "@/lib/votes-list-data.ts";

before(resetDb);
after(closeDb);

test("the audit filter finds a name with an underscore, a percent or a backslash — and only that name", async () => {
  const names = ["esc_john_doe", "esc_johnXdoe", "esc_50%", "esc_50x", "esc_a\\b", "esc_ab"];
  await prisma.auditLog.createMany({ data: names.map((userName) => ({ action: "AUTH_LOGIN" as const, userName, target: "t" })) });
  const find = async (user: string) => {
    const built = buildAuditLogWhere(new URLSearchParams({ user }));
    assert.ok(!built.error);
    return (await prisma.auditLog.findMany({ where: built.where, select: { userName: true } })).map((r) => r.userName);
  };
  try {
    assert.deepEqual(await find("JOHN_DOE"), ["esc_john_doe"]);
    assert.deepEqual(await find("esc_50%"), ["esc_50%"]);
    assert.deepEqual(await find("esc_a\\b"), ["esc_a\\b"]);
  } finally {
    await prisma.auditLog.deleteMany({ where: { userName: { in: names } } });
  }
});

test("the voted-titles count reads the search literally", async () => {
  const u = await makeUser();
  await prisma.deletionVote.createMany({
    data: ["Face_Off", "FaceXOff"].map((title, i) => ({ userId: u.id, tmdbId: 9001 + i, mediaType: "MOVIE" as const, title })),
  });
  assert.equal(await countVotedTitles(null, "face_off"), 1);
});
