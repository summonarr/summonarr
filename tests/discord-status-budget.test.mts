// /status spends the read commands' shared per-user budget (discord-read:<id>),
// like /recent, /watchlist and /issue: past it the caller is told to slow down
// and no request is read. No DB, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
process.env.NEXTAUTH_SECRET = "discord-status-budget-secret-0123456789abcdef";
process.env.AUTH_URL = "http://localhost:3000";
process.env.TRUST_PROXY = "true";
(process.env as Record<string, string | undefined>).NODE_ENV = "test";

const fakeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;

const edits: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.hostname === "discord.com" && url.pathname.endsWith("/messages/@original")) {
    edits.push((JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { content?: string }).content ?? "");
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }
  throw new Error(`unexpected fetch ${url}`);
}) as typeof fetch;

let requestReads = 0;
(globalThis as unknown as { prisma: unknown }).prisma = {
  user: { findUnique: async () => ({ id: "u1", email: "u1@example.com", deactivatedAt: null }) },
  mediaRequest: { findMany: async () => { requestReads++; return []; } },
  radarrWantedItem: { findMany: async () => [] },
  sonarrWantedItem: { findMany: async () => [] },
};

const { handleStatusCommand } = await import("../src/lib/discord-interactions/commands/status.ts");

const ctx = (discordUserId: string, n: number) => ({
  interaction: {} as never,
  t: ((key: string) => key) as never,
  locale: "en" as const,
  appId: "app",
  token: `tok-${discordUserId}-${n}`,
  interactionId: "i",
  discordUserId,
  discordUsername: undefined,
  data: { name: "status" },
  requireLinked: false,
  isExemptByRole: false,
});

test("the 21st /status in a minute is refused without reading requests; another user is unaffected", async () => {
  const user = "222222222222222222";
  for (let i = 0; i < 20; i++) await handleStatusCommand(ctx(user, i));
  assert.equal(requestReads, 20);
  assert.ok(edits.every((e) => e === "notify.bot.status.none"));
  await handleStatusCommand(ctx(user, 20));
  assert.equal(edits[edits.length - 1], "notify.bot.tooFast");
  assert.equal(requestReads, 20, "a refused call reads nothing");
  await handleStatusCommand(ctx("333333333333333333", 0));
  assert.equal(requestReads, 21);
});
