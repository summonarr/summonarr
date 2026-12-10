// The notification-email confirm route is PUBLIC (the mailed token is the
// credential), so anonymous callers must not be able to spend a database
// lookup per request: a token of the wrong shape is answered without one, and
// each address has a per-minute budget. No DB, no network.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
process.env.NEXTAUTH_SECRET = "notif-email-confirm-throttle-secret-0123456789";
process.env.AUTH_URL = "http://localhost:3000";
process.env.TRUST_PROXY = "true";
(process.env as Record<string, string | undefined>).NODE_ENV = "test";

const { generateVerifyToken, buildVerifyIdentifier } = await import("../src/lib/notification-email-verify.ts");

type Row = { token: string; identifier: string; expires: Date };
let rows: Row[] = [];
let lookups = 0;
(globalThis as unknown as { prisma: unknown }).prisma = {
  verificationToken: {
    findUnique: async (args: { where: { token: string } }) => {
      lookups++;
      return rows.find((r) => r.token === args.where.token) ?? null;
    },
  },
};

const route = await import("../src/app/api/profile/notification-email/confirm/route.ts");

let ipSeq = 0;
const freshIp = () => `203.0.113.${++ipSeq}`;
const get = (token: string, ip: string) =>
  route.GET(new Request(`http://localhost:3000/api/profile/notification-email/confirm?token=${encodeURIComponent(token)}`, {
    headers: { "x-forwarded-for": ip },
  }));

beforeEach(() => { rows = []; lookups = 0; });

test("a real token still renders the confirmation form", async () => {
  const { raw, hash } = generateVerifyToken();
  rows.push({ token: hash, identifier: buildVerifyIdentifier("user1", "me@example.com"), expires: new Date(Date.now() + 60_000) });
  const res = await get(raw, freshIp());
  assert.equal(res.status, 200);
  assert.match(await res.text(), /me@example\.com/);
  assert.equal(lookups, 1);
});

test("a token of the wrong shape is refused as unknown with no database read", async () => {
  const ip = freshIp();
  for (const bad of ["x", "zz".repeat(32), "ab".repeat(31), "ab".repeat(33), "AB".repeat(32)]) {
    const res = await get(bad, ip);
    assert.equal(res.status, 400);
  }
  assert.equal(lookups, 0);
});

test("one address gets 30 lookups a minute, then a 429 page and no read; another address is unaffected", async () => {
  const ip = freshIp();
  const unknown = "ab".repeat(32);
  for (let i = 0; i < 30; i++) assert.equal((await get(unknown, ip)).status, 400);
  assert.equal(lookups, 30);
  const refused = await get(unknown, ip);
  assert.equal(refused.status, 429);
  assert.match(refused.headers.get("content-type") ?? "", /text\/html/);
  assert.equal(lookups, 30);
  assert.equal((await get(unknown, freshIp())).status, 400);
  assert.equal(lookups, 31);
});
