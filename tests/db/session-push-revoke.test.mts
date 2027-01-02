// Revoking a session and the push rows registered under it, against a REAL
// Postgres (guardrail 6g): the locks that keep a registration in flight from
// outliving the revoke, and two revokes of one account from deadlocking.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { prisma, resetDb, makeUser, closeDb } from "./_harness.mts";
import { revokeAllUserSessions, revokeSessionById } from "@/lib/auth.ts";
import { clearSessionFootholdsInTx } from "@/lib/session-footholds.ts";
import { liveRegisteringSessionInTx, lockUserPushRegistrationsInTx } from "@/lib/push-registration.ts";

before(resetDb);
beforeEach(resetDb);
after(closeDb);

async function makeSession(userId: string) {
  return prisma.authSession.create({
    data: { sessionId: randomUUID(), userId, deviceType: "mobile", expiresAt: new Date(Date.now() + 3_600_000) },
  });
}

// What both registration routes do under lock 4620.
async function register(userId: string, sessionId: string, endpoint: string, beforeInsert?: () => Promise<void>): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await lockUserPushRegistrationsInTx(tx, userId);
    const live = await liveRegisteringSessionInTx(tx, userId, sessionId);
    if (!live) return false;
    await beforeInsert?.();
    await tx.pushSubscription.create({ data: { endpoint, platform: "ios", userId, sessionRowId: live.id } });
    return true;
  });
}

const endpoints = async () => (await prisma.pushSubscription.findMany({ orderBy: { endpoint: "asc" } })).map((r) => r.endpoint);

test("revoking one session deletes the push rows registered under it and no others, even after a rotation renamed it", async () => {
  const user = await makeUser();
  const [phone, tablet] = [await makeSession(user.id), await makeSession(user.id)];
  await register(user.id, phone.sessionId, "phone");
  await register(user.id, tablet.sessionId, "tablet");
  await prisma.pushSubscription.create({ data: { endpoint: "unlinked", userId: user.id } });
  const renamed = randomUUID();
  await prisma.authSession.update({ where: { id: phone.id }, data: { sessionId: renamed } });

  await revokeSessionById(renamed);
  assert.deepEqual(await endpoints(), ["tablet", "unlinked"]);
});

test("a registration in flight when its session is revoked never leaves a row behind", async () => {
  const user = await makeUser();
  const session = await makeSession(user.id);
  let revoke: Promise<void> | undefined;
  // The revoke starts while the registration holds 4620 and has found its session live.
  const stored = await register(user.id, session.sessionId, "late", async () => {
    revoke = revokeSessionById({ rowId: session.id });
    await new Promise((r) => setTimeout(r, 200));
  });
  await revoke;
  assert.equal(stored, true, "the registration won the lock");
  assert.deepEqual(await endpoints(), [], "and the revoke that waited for it removed its row");
  assert.equal(await register(user.id, session.sessionId, "later"), false, "a registration after the revoke is refused");
});

test("single revokes, a revoke-all with the foothold wipe and registrations of one account at once never deadlock", async () => {
  for (let round = 0; round < 15; round++) {
    const user = await makeUser();
    const sessions = [await makeSession(user.id), await makeSession(user.id), await makeSession(user.id)];
    await Promise.all([
      revokeSessionById({ rowId: sessions[0].id }),
      revokeAllUserSessions(user.id, (tx) => clearSessionFootholdsInTx(tx, user.id)),
      register(user.id, sessions[1].sessionId, `r${round}-a`),
      revokeSessionById(sessions[2].sessionId),
    ]);
    assert.equal(await prisma.authSession.count({ where: { userId: user.id } }), 0);
    assert.equal(await prisma.pushSubscription.count({ where: { userId: user.id } }), 0);
  }
});
