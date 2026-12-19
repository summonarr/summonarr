// Signing in again in the same browser ends the session that browser held
// (src/lib/sign-in-response.ts endReplacedBrowserSession, called by
// buildSignInResponse and the OIDC callback). Pinned here:
//   - a browser (cookie) sign-in whose request carries a cookie-bound session
//     token revokes THAT session's row, after the new one is minted;
//   - a native (bearer) sign-in never revokes anything, whatever cookie rides
//     along, and a bearer-bound token presented as a cookie is not a session
//     here (guardrail 6h);
//   - the new session itself is never revoked;
//   - a failed revoke never fails the sign-in: it is logged with console.warn.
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
const { shadowPrismaClientMethod } = await import("./_helpers.mts");
const { signSessionJwt } = await import("../src/lib/session-jwt.ts");
const { getSessionCookieName } = await import("../src/lib/session-cookie.ts");
const { shouldForceDbCheck } = await import("../src/lib/session-revocation.ts");
const { buildSignInResponse, endReplacedBrowserSession } = await import("../src/lib/sign-in-response.ts");
import type { SignInResult } from "../src/lib/auth.ts";

const rows = new Set<string>();
let deleteThrows = false;
const tx = {
  authSession: {
    findUnique: async (args: { where: { sessionId: string } }) =>
      rows.has(args.where.sessionId) ? { userId: "u1" } : null,
    delete: async (args: { where: { sessionId: string } }) => {
      if (deleteThrows) throw new Error("stubbed delete failure");
      if (!rows.has(args.where.sessionId)) {
        throw Object.assign(new Error("not found"), { name: "PrismaClientKnownRequestError", code: "P2025" });
      }
      rows.delete(args.where.sessionId);
      return { sessionId: args.where.sessionId };
    },
  },
};
shadowPrismaClientMethod(prisma, "$transaction", async (fn: unknown) =>
  (fn as (t: typeof tx) => Promise<unknown>)(tx));

beforeEach(() => {
  rows.clear();
  warns.length = 0;
  deleteThrows = false;
});

const COOKIE = getSessionCookieName();

async function tokenFor(sessionId: string, transport: "cookie" | "bearer"): Promise<string> {
  const iat = Math.floor(Date.now() / 1000);
  return signSessionJwt(
    { id: "u1", role: "USER", permissions: "0", provider: "credentials", sessionId, expiresAt: iat + 86_400, transport },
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

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

test("a browser sign-in ends the session the browser's cookie held, and marks it force-revoked", async () => {
  rows.add("old-browser").add("new-browser");
  const old = await tokenFor("old-browser", "cookie");
  await endReplacedBrowserSession(signInReq({ cookie: `${COOKIE}=${old}` }), result("new-browser", "cookie"));
  assert.equal(rows.has("old-browser"), false, "the replaced session's row is deleted");
  assert.ok(rows.has("new-browser"), "the new session is untouched");
  assert.equal(shouldForceDbCheck("someone", "old-browser"), true);
});

test("buildSignInResponse runs it for a browser sign-in, without waiting on it", async () => {
  rows.add("old-b2").add("new-b2");
  const old = await tokenFor("old-b2", "cookie");
  const res = buildSignInResponse(signInReq({ cookie: `${COOKIE}=${old}` }), result("new-b2", "cookie"));
  assert.equal(res.status, 200);
  await settle();
  assert.equal(rows.has("old-b2"), false);
  assert.ok(rows.has("new-b2"));
});

test("a native (bearer) sign-in never ends a session, even with a browser cookie on the request", async () => {
  rows.add("old-n");
  const old = await tokenFor("old-n", "cookie");
  const req = signInReq({ cookie: `${COOKIE}=${old}`, "x-summonarr-client": "ios" });
  await endReplacedBrowserSession(req, result("new-n", "bearer"));
  buildSignInResponse(req, result("new-n", "bearer"));
  await settle();
  assert.ok(rows.has("old-n"), "nothing is revoked for a native sign-in");
});

test("a bearer-bound token presented as the cookie is not a session here (guardrail 6h)", async () => {
  rows.add("native-dev");
  const nativeToken = await tokenFor("native-dev", "bearer");
  await endReplacedBrowserSession(signInReq({ cookie: `${COOKIE}=${nativeToken}` }), result("new-c", "cookie"));
  assert.ok(rows.has("native-dev"), "a native device is never signed out by a browser sign-in");
});

test("the new session is never revoked, and no cookie means nothing to do", async () => {
  rows.add("same");
  const same = await tokenFor("same", "cookie");
  await endReplacedBrowserSession(signInReq({ cookie: `${COOKIE}=${same}` }), result("same", "cookie"));
  await endReplacedBrowserSession(signInReq({}), result("same", "cookie"));
  assert.ok(rows.has("same"));
});

test("a failed revoke never fails the sign-in: it is logged with console.warn", async () => {
  rows.add("old-f");
  deleteThrows = true;
  const old = await tokenFor("old-f", "cookie");
  await endReplacedBrowserSession(signInReq({ cookie: `${COOKIE}=${old}` }), result("new-f", "cookie"));
  assert.ok(warns.some((w) => w.includes("[auth] ending the replaced browser session failed")));
  const res = buildSignInResponse(signInReq({ cookie: `${COOKIE}=${old}` }), result("new-f", "cookie"));
  assert.equal(res.status, 200);
  await settle();
});
