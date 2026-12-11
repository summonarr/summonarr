// AuthSession.lastSeenAt is stamped by the DB-checked verify. A bearer (native)
// token takes that path on every request, so the stamp is skipped while the row
// just read is fresh: one write a minute at most, not one per request.
// In-memory prisma stubs, real jose tokens. No DB, no network.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.NEXTAUTH_SECRET = "session-last-seen-throttle-secret-0123456789abc";

const { prisma } = await import("../src/lib/prisma.ts");
const { signSessionJwt } = await import("../src/lib/session-jwt.ts");
const { verifyAndRefreshSession, shouldStampLastSeen, LAST_SEEN_WRITE_INTERVAL_MS } = await import("../src/lib/session-refresh.ts");
const { NEVER_EXPIRES_AT_SEC } = await import("../src/lib/session-lifetime.ts");

const SESSION_ID = "sess-native-1";
let lastSeenAt: Date | undefined;
let stamps = 0;

const authSessionStub = {
  findUnique: async () => ({ id: "row1", sessionId: SESSION_ID, createdAt: new Date(Date.now() - 86_400_000), lastSeenAt }),
  update: async (args: { data: { lastSeenAt?: Date } }) => {
    if (args.data.lastSeenAt) { stamps++; lastSeenAt = args.data.lastSeenAt; }
    return {};
  },
};
const userStub = {
  findUnique: async () => ({
    role: "USER", permissions: 0n, mediaServer: null, sessionsRevokedAt: null, passwordChangedAt: null,
    deactivatedAt: null, email: "u@example.com", notificationEmail: null, plexUserId: null,
  }),
};
(prisma as unknown as { authSession: unknown }).authSession = authSessionStub;
(prisma as unknown as { user: unknown }).user = userStub;
if ((prisma as unknown as { authSession: unknown }).authSession !== authSessionStub) {
  throw new Error("could not shadow prisma with the in-memory stubs");
}

async function bearerToken(): Promise<string> {
  const iat = Math.floor(Date.now() / 1000);
  return signSessionJwt(
    { id: "user-1", role: "USER", permissions: "0", provider: "credentials", sessionId: SESSION_ID, expiresAt: NEVER_EXPIRES_AT_SEC, transport: "bearer" },
    { expiresInSeconds: 7_200, iat },
  );
}
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => { stamps = 0; });

test("the rule: stamp a missing, stale or future value; skip one younger than the interval", () => {
  const now = 1_700_000_000_000;
  assert.equal(shouldStampLastSeen(undefined, now), true);
  assert.equal(shouldStampLastSeen(null, now), true);
  assert.equal(shouldStampLastSeen(new Date(now - LAST_SEEN_WRITE_INTERVAL_MS), now), true);
  assert.equal(shouldStampLastSeen(new Date(now + 5_000), now), true);
  assert.equal(shouldStampLastSeen(new Date(now - LAST_SEEN_WRITE_INTERVAL_MS + 1), now), false);
  assert.equal(shouldStampLastSeen(new Date(now), now), false);
});

test("a burst of bearer requests on a fresh row writes nothing", async () => {
  lastSeenAt = new Date(Date.now() - 5_000);
  const token = await bearerToken();
  for (let i = 0; i < 5; i++) assert.ok(await verifyAndRefreshSession(token, { transport: "bearer", allowRotation: false }));
  await settle();
  assert.equal(stamps, 0);
});

test("a stale row is stamped once, and the requests that follow skip it", async () => {
  lastSeenAt = new Date(Date.now() - 5 * 60_000);
  const token = await bearerToken();
  for (let i = 0; i < 5; i++) {
    assert.ok(await verifyAndRefreshSession(token, { transport: "bearer", allowRotation: false }));
    await settle();
  }
  assert.equal(stamps, 1);
});
