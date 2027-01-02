// Signing in again in the same browser ends the session that browser held —
// but only once the NEW session is actually in use. The sign-in records the
// cookie it replaces (src/lib/sign-in-response.ts endReplacedBrowserSession,
// called by buildSignInResponse and the OIDC callback, into
// src/lib/session-refresh.ts rememberReplacedBrowserSession), and the old
// session ends on the new session's first successful cookie-transport verify
// (verifyAndRefreshSession). Pinned here:
//   - nothing is revoked at sign-in: a lost sign-in response leaves the
//     browser's old session working;
//   - the new cookie's first verified request revokes the old row, marks it
//     force-revoked and writes ONE SESSION_REVOKE audit row (reason
//     "replaced_by_sign_in"), even for a burst of sibling requests;
//   - a native (bearer) sign-in records nothing, a bearer verify consumes
//     nothing, and a bearer-bound token presented as a cookie is never a
//     session here (guardrail 6h);
//   - the new session itself is never revoked;
//   - a failed revoke never fails a request: it is logged and retried on the
//     next one.
// In-memory prisma stubs only; no DB, no network.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
process.env.NEXTAUTH_SECRET = "replaced-session-test-secret-0123456789abcdef";
process.env.AUTH_URL = "http://localhost:3000";
process.env.TRUST_PROXY = "true";

globalThis.fetch = (() => {
  throw new Error("unexpected network call from session-replaced-on-sign-in tests");
}) as unknown as typeof fetch;

const warns: string[] = [];
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };

const { NextRequest } = await import("next/server");
const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel } = await import("./_helpers.mts");
const { signSessionJwt } = await import("../src/lib/session-jwt.ts");
const { getSessionCookieName } = await import("../src/lib/session-cookie.ts");
const { shouldForceDbCheck } = await import("../src/lib/session-revocation.ts");
const { verifyAndRefreshSession, pendingReplacedSessionCount } = await import("../src/lib/session-refresh.ts");
const { buildSignInResponse, endReplacedBrowserSession } = await import("../src/lib/sign-in-response.ts");
import type { SignInResult } from "../src/lib/auth.ts";

const rows = new Set<string>();
let deleteThrows = false;
let deleteCalls = 0;
const audits: Array<Record<string, unknown>> = [];

shadowPrismaModel(prisma, "authSession", {
  deleteMany: async (args: { where: { sessionId: string } }) => {
    deleteCalls += 1;
    if (deleteThrows) throw new Error("stubbed delete failure");
    const had = rows.delete(args.where.sessionId);
    return { count: had ? 1 : 0 };
  },
  findUnique: async (args: { where: { sessionId: string } }) =>
    rows.has(args.where.sessionId)
      ? { sessionId: args.where.sessionId, userId: "u1", createdAt: new Date(), lastSeenAt: new Date() }
      : null,
  update: async () => ({}),
});
shadowPrismaModel(prisma, "user", {
  findUnique: async () => ({
    role: "USER",
    permissions: 0n,
    mediaServer: null,
    sessionsRevokedAt: null,
    passwordChangedAt: null,
    deactivatedAt: null,
    email: "u@example.com",
    notificationEmail: null,
    plexUserId: null,
  }),
});
shadowPrismaModel(prisma, "auditLog", {
  create: async (args: { data: Record<string, unknown> }) => {
    audits.push(args.data);
    return { id: `a${audits.length}` };
  },
});

beforeEach(() => {
  rows.clear();
  warns.length = 0;
  audits.length = 0;
  deleteThrows = false;
  deleteCalls = 0;
});

const COOKIE = getSessionCookieName();

// `fresh` stamps dbCheckedAt = now, so the verify takes the fast path (no DB
// read); without it the verify runs the DB-checked slow path.
async function tokenFor(sessionId: string, transport: "cookie" | "bearer", opts: { fresh?: boolean } = {}): Promise<string> {
  const iat = Math.floor(Date.now() / 1000);
  return signSessionJwt(
    {
      id: "u1",
      name: "Una",
      role: "USER",
      permissions: "0",
      provider: "credentials",
      sessionId,
      expiresAt: iat + 86_400,
      transport,
      deviceLabel: "Firefox on Linux",
      ...(opts.fresh ? { dbCheckedAt: iat } : {}),
    },
    { expiresInSeconds: 3_600, iat },
  );
}

function signInReq(headers: Record<string, string>): InstanceType<typeof NextRequest> {
  return new NextRequest("http://localhost:3000/api/auth/sign-in/credentials", { method: "POST", headers });
}

function result(sessionId: string, transport: "cookie" | "bearer"): SignInResult {
  return {
    token: "new-token",
    expiresInSeconds: 3_600,
    sessionId,
    transport,
    user: { id: "u1", role: "USER", email: "u@example.com", name: "U", provider: "credentials", mediaServer: null },
  };
}

// For "nothing happened" checks: gives detached work a chance to run.
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

// For an EXPECTED detached effect. The old token's signature check runs off the
// event loop, so a fixed number of turns is not enough on a busy machine.
async function waitFor(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!done()) {
    assert.ok(Date.now() < deadline, `timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

test("a browser sign-in revokes nothing until the new cookie comes back: a lost sign-in response leaves the old session working", async () => {
  rows.add("old-lost").add("new-lost");
  const old = await tokenFor("old-lost", "cookie", { fresh: true });
  const res = buildSignInResponse(signInReq({ cookie: `${COOKIE}=${old}` }), result("new-lost", "cookie"));
  assert.equal(res.status, 200);
  await settle();
  assert.ok(rows.has("old-lost"), "the old session's row survives the sign-in itself");
  assert.equal(deleteCalls, 0);
  // The browser never got the new cookie and keeps using the old one.
  assert.ok(await verifyAndRefreshSession(old, { transport: "cookie" }), "the old cookie still authenticates");
  await settle();
  assert.ok(rows.has("old-lost"), "the old cookie's own requests never end it");
  assert.equal(audits.length, 0);
});

test("the new session's first verified cookie request ends the old one, marks it, and audits it once", async () => {
  rows.add("old-browser").add("new-browser");
  const old = await tokenFor("old-browser", "cookie");
  buildSignInResponse(signInReq({ cookie: `${COOKIE}=${old}` }), result("new-browser", "cookie"));
  const pendingBefore = pendingReplacedSessionCount();
  const fresh = await tokenFor("new-browser", "cookie", { fresh: true });

  // A page's burst of sibling requests on the new cookie.
  const answers = await Promise.all([1, 2, 3].map(() => verifyAndRefreshSession(fresh, { transport: "cookie" })));
  assert.ok(answers.every(Boolean));
  await waitFor(() => audits.length > 0, "the replaced session's audit row");
  await settle();
  assert.equal(rows.has("old-browser"), false, "the replaced session's row is deleted");
  assert.ok(rows.has("new-browser"), "the new session is untouched");
  assert.equal(shouldForceDbCheck("someone", "old-browser"), true);
  assert.equal(deleteCalls, 1, "a burst ends the old session once");
  assert.equal(audits.length, 1, "one audit row");
  const audit = audits[0];
  assert.equal(audit.action, "SESSION_REVOKE");
  assert.equal(audit.target, "user:u1");
  const details = JSON.parse(String(audit.details)) as Record<string, unknown>;
  assert.equal(details.reason, "replaced_by_sign_in");
  assert.equal(details.targetUserId, "u1");
  assert.equal(details.deviceLabel, "Firefox on Linux");
  assert.equal(pendingReplacedSessionCount(), pendingBefore - 1, "the entry is consumed");
});

test("the DB-checked (slow-path) first request ends it too, only after the verify succeeded", async () => {
  rows.add("old-slow").add("new-slow");
  const old = await tokenFor("old-slow", "cookie");
  buildSignInResponse(signInReq({ cookie: `${COOKIE}=${old}` }), result("new-slow", "cookie"));
  const newToken = await tokenFor("new-slow", "cookie");
  const verified = await verifyAndRefreshSession(newToken, { transport: "cookie" });
  assert.ok(verified?.refreshed, "the slow path ran");
  await waitFor(() => !rows.has("old-slow"), "the replaced session's delete");
  assert.equal(rows.has("old-slow"), false);
  assert.ok(rows.has("new-slow"));
});

test("a new session that fails its verify does not end the old one", async () => {
  rows.add("old-dead");
  const old = await tokenFor("old-dead", "cookie");
  buildSignInResponse(signInReq({ cookie: `${COOKIE}=${old}` }), result("new-dead", "cookie"));
  // The new session's row is gone (revoked in between): the slow path refuses.
  const newToken = await tokenFor("new-dead", "cookie");
  assert.equal(await verifyAndRefreshSession(newToken, { transport: "cookie" }), null);
  await settle();
  assert.ok(rows.has("old-dead"), "an unauthenticated request proves nothing");
});

test("a native (bearer) sign-in records nothing, even with a browser cookie on the request", async () => {
  rows.add("old-n");
  const before = pendingReplacedSessionCount();
  const old = await tokenFor("old-n", "cookie");
  const req = signInReq({ cookie: `${COOKIE}=${old}`, "x-summonarr-client": "ios" });
  endReplacedBrowserSession(req, result("new-n", "bearer"));
  buildSignInResponse(req, result("new-n", "bearer"));
  assert.equal(pendingReplacedSessionCount(), before, "nothing is recorded for a native sign-in");
  const bearer = await tokenFor("new-n", "bearer", { fresh: true });
  await verifyAndRefreshSession(bearer, { transport: "bearer" });
  await settle();
  assert.ok(rows.has("old-n"), "nothing is revoked for a native sign-in");
});

test("a bearer-bound token presented as the cookie is not a session here (guardrail 6h)", async () => {
  rows.add("native-dev");
  const nativeToken = await tokenFor("native-dev", "bearer");
  endReplacedBrowserSession(signInReq({ cookie: `${COOKIE}=${nativeToken}` }), result("new-c", "cookie"));
  await verifyAndRefreshSession(await tokenFor("new-c", "cookie", { fresh: true }), { transport: "cookie" });
  await settle();
  assert.ok(rows.has("native-dev"), "a native device is never signed out by a browser sign-in");
  assert.equal(audits.length, 0);
});

test("the new session is never revoked, and no cookie means nothing to do", async () => {
  rows.add("same");
  const same = await tokenFor("same", "cookie", { fresh: true });
  endReplacedBrowserSession(signInReq({ cookie: `${COOKIE}=${same}` }), result("same", "cookie"));
  endReplacedBrowserSession(signInReq({}), result("same", "cookie"));
  await verifyAndRefreshSession(same, { transport: "cookie" });
  await settle();
  assert.ok(rows.has("same"));
  assert.equal(deleteCalls, 0);
});

test("a failed revoke never fails the request: it is logged, and the next request retries it", async () => {
  rows.add("old-f").add("new-f");
  deleteThrows = true;
  const old = await tokenFor("old-f", "cookie");
  buildSignInResponse(signInReq({ cookie: `${COOKIE}=${old}` }), result("new-f", "cookie"));
  const fresh = await tokenFor("new-f", "cookie", { fresh: true });
  assert.ok(await verifyAndRefreshSession(fresh, { transport: "cookie" }), "the request itself is answered");
  await waitFor(
    () => warns.some((w) => w.includes("[auth] ending the replaced browser session failed")),
    "the failed revoke's warning",
  );
  assert.ok(rows.has("old-f"));
  assert.equal(audits.length, 0, "no audit row for a revoke that did not happen");

  deleteThrows = false;
  await verifyAndRefreshSession(fresh, { transport: "cookie" });
  await waitFor(() => audits.length > 0, "the retried revoke's audit row");
  assert.equal(rows.has("old-f"), false, "the next request ends it");
  assert.equal(audits.length, 1);
});
