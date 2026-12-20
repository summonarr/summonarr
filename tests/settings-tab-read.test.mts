// The admin settings tabs read their Setting rows through readSettings, and the
// values go straight into client form props. They must be presented exactly as
// GET /api/settings presents them: a stored URL never carries its userinfo to
// the browser.
import assert from "node:assert/strict";
import { test } from "node:test";

const rows = new Map<string, string>([
  ["radarrUrl", "http://user:pass@radarr.lan:7878"],
  ["siteUrl", "https://admin:secret@request.example.com/"],
  ["jellyfinWebAddress", "http://jf.example.com"],
  ["radarrApiKey", "the-real-key"],
  ["siteTitle", "Summonarr"],
]);
(globalThis as unknown as { prisma: unknown }).prisma = {
  setting: {
    findMany: async (args: { where: { key: { in: string[] } } }) =>
      [...rows.entries()].filter(([k]) => args.where.key.in.includes(k)).map(([key, value]) => ({ key, value })),
  },
};

const { readSettings } = await import("../src/app/(app)/settings/_tabs/settings-data.ts");

test("a stored URL reaches a settings tab without its embedded credentials", async () => {
  const cfg = await readSettings(["radarrUrl", "siteUrl", "jellyfinWebAddress"] as const);
  assert.equal(cfg.radarrUrl, "http://radarr.lan:7878/");
  assert.equal(cfg.siteUrl, "https://request.example.com/");
  assert.doesNotMatch(JSON.stringify(cfg), /pass|secret/);
  assert.equal(cfg.jellyfinWebAddress, "http://jf.example.com");
});

test("other values are unchanged, and a secret is still readable for its set/unset badge", async () => {
  const cfg = await readSettings(["radarrApiKey", "siteTitle", "radarr4kUrl"] as const);
  assert.equal(cfg.siteTitle, "Summonarr");
  assert.equal(cfg.radarrApiKey, "the-real-key");
  assert.equal(cfg.radarr4kUrl, undefined);
});
