// The Discord /link command's maintenance gate. Maintenance refuses a link like
// every other bot write, but the ADMIN bit bypasses it — and for a Discord id
// that is not linked yet, the only account that can vouch is the one that minted
// the code (as the web generate-link route lets an ADMIN through). A non-admin's
// code is refused before anything about it is spent or revealed. No DB, no
// network: a fake prisma on globalThis, a scripted discord.com, stubbed DNS.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
process.env.NEXTAUTH_SECRET = "discord-link-test-secret-0123456789abcdef";
process.env.AUTH_URL = "http://localhost:3000";
process.env.TRUST_PROXY = "true";
(process.env as Record<string, string | undefined>).NODE_ENV = "test";

const fakeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;

const edits: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.hostname === "discord.com" && url.pathname.endsWith("/messages/@original")) {
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { content?: string };
    edits.push(body.content ?? "");
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }
  throw new Error(`unexpected fetch ${url}`);
}) as typeof fetch;
console.error = () => {};

type Owner = { name: string | null; email: string; role: string; permissions: bigint; deactivatedAt: Date | null };
let maintenance = false;
let linkedAccount: { role: string; permissions: bigint } | null = null;
let owner: Owner | null = null;
let expiresAt = new Date(Date.now() + 600_000);
let deletes = 0;
let transactions = 0;
(globalThis as unknown as { prisma: unknown }).prisma = {
  setting: {
    findMany: async () => (maintenance ? [{ key: "maintenanceEnabled", value: "true" }] : []),
  },
  user: {
    findFirst: async () => linkedAccount,
    findUnique: async () => null,
  },
  discordLinkToken: {
    findUnique: async () => (owner ? { userId: "owner", discordId: null, expiresAt, user: { ...owner } } : null),
    deleteMany: async () => { deletes++; return { count: 1 }; },
  },
  // The merge itself is out of scope: reaching it is what proves the gate let
  // the link through.
  $transaction: async () => { transactions++; throw new Error("merge reached"); },
};

const { handleLinkCommand } = await import("../src/lib/discord-interactions/commands/link.ts");

const ADMIN_BIT = 1n;
const CODE = "0123456789ABCDEF0123456789ABCDEF";
function ctx(token: string = CODE) {
  return {
    interaction: {} as never,
    t: ((key: string) => key) as never,
    locale: "en" as const,
    appId: "app",
    token: `tok-${Math.random()}`,
    interactionId: "i",
    discordUserId: `${100000000000000000n + BigInt(Math.floor(Math.random() * 1e9))}`,
    discordUsername: undefined,
    data: { name: "link", options: [{ name: "token", type: 3, value: token }] },
    requireLinked: false,
    isExemptByRole: false,
  };
}

beforeEach(() => {
  edits.length = 0; deletes = 0; transactions = 0;
  maintenance = false; linkedAccount = null; owner = null;
  expiresAt = new Date(Date.now() + 600_000);
});

test("during maintenance an unlinked Discord id redeeming an ADMIN's code gets through", async () => {
  maintenance = true;
  owner = { name: "Ada", email: "ada@example.com", role: "ADMIN", permissions: ADMIN_BIT, deactivatedAt: null };
  await handleLinkCommand(ctx() as never);
  assert.equal(transactions, 1, "the merge ran");
  assert.deepEqual(edits, ["notify.bot.link.failed"]);
});

test("during maintenance a non-admin's code is refused, and nothing about it is spent or revealed", async () => {
  maintenance = true;
  owner = { name: "Bob", email: "bob@example.com", role: "USER", permissions: 0n, deactivatedAt: null };
  await handleLinkCommand(ctx() as never);
  assert.deepEqual(edits, ["notify.bot.maintenance"]);
  assert.equal(transactions, 0);

  // An expired code is not deleted, and an unknown or malformed one does not say so.
  edits.length = 0;
  expiresAt = new Date(Date.now() - 1_000);
  await handleLinkCommand(ctx() as never);
  owner = null;
  await handleLinkCommand(ctx() as never);
  await handleLinkCommand(ctx("nope") as never);
  assert.deepEqual(edits, ["notify.bot.maintenance", "notify.bot.maintenance", "notify.bot.maintenance"]);
  assert.equal(deletes, 0);
});

test("during maintenance a deactivated admin's code is refused", async () => {
  maintenance = true;
  owner = { name: "Ada", email: "ada@example.com", role: "ADMIN", permissions: ADMIN_BIT, deactivatedAt: new Date() };
  await handleLinkCommand(ctx() as never);
  assert.deepEqual(edits, ["notify.bot.maintenance"]);
  assert.equal(transactions, 0);
});

test("an already-linked admin still bypasses maintenance; outside maintenance nothing changes", async () => {
  maintenance = true;
  linkedAccount = { role: "ADMIN", permissions: ADMIN_BIT };
  owner = { name: "Bob", email: "bob@example.com", role: "USER", permissions: 0n, deactivatedAt: null };
  await handleLinkCommand(ctx() as never);
  assert.equal(transactions, 1);

  maintenance = false;
  linkedAccount = null;
  edits.length = 0;
  await handleLinkCommand(ctx("nope") as never);
  assert.deepEqual(edits, ["notify.bot.link.invalid"]);
});
