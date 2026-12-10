// The Discord public-key read behind the PUBLIC interactions route: an install
// that never configured the bot must not pay a Setting query per anonymous
// request. "No key" is remembered briefly, concurrent reads share one query,
// and an invalidation (a settings save, a restore) is seen at once.
import { test, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";

let stored: string | null = null;
let reads = 0;
let gate: Promise<void> | null = null;
(globalThis as unknown as { prisma: unknown }).prisma = {
  setting: {
    findUnique: async () => {
      reads++;
      if (gate) await gate;
      return stored === null ? null : { key: "discordPublicKey", value: stored };
    },
  },
};

const { getPublicKey, invalidatePublicKeyCache, signatureHeadersWellFormed, MISSING_KEY_MEMO_MS } = await import(
  "../src/lib/discord-interactions/signature.ts"
);

beforeEach(() => {
  mock.timers.reset();
  stored = null;
  reads = 0;
  gate = null;
  invalidatePublicKeyCache();
});

test("an unconfigured key is read once, then answered from memory until the memo lapses", async () => {
  mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  assert.equal(await getPublicKey(), null);
  assert.equal(await getPublicKey(), null);
  assert.equal(await getPublicKey(), null);
  assert.equal(reads, 1);
  mock.timers.tick(MISSING_KEY_MEMO_MS + 1);
  assert.equal(await getPublicKey(), null);
  assert.equal(reads, 2, "read again once the memo lapsed");
});

test("concurrent cold reads share one query", async () => {
  let release = () => {};
  gate = new Promise<void>((r) => { release = r; });
  const all = [getPublicKey(), getPublicKey(), getPublicKey()];
  release();
  assert.deepEqual(await Promise.all(all), [null, null, null]);
  assert.equal(reads, 1);
});

test("saving a key drops the 'no key' memo at once", async () => {
  assert.equal(await getPublicKey(), null);
  stored = "ab".repeat(32);
  invalidatePublicKeyCache();
  assert.equal(await getPublicKey(), "ab".repeat(32));
  assert.equal(await getPublicKey(), "ab".repeat(32));
  assert.equal(reads, 2, "a configured key is kept with no further reads");
});

test("a read in flight across an invalidation neither answers later callers nor is remembered", async () => {
  let release = () => {};
  gate = new Promise<void>((r) => { release = r; });
  const before = getPublicKey();
  stored = "cd".repeat(32);
  invalidatePublicKeyCache();
  gate = null;
  assert.equal(await getPublicKey(), "cd".repeat(32), "a call after the invalidation runs its own read");
  release();
  await before;
  assert.equal(await getPublicKey(), "cd".repeat(32));
});

test("only a 64-byte hex signature and a decimal timestamp are well formed", () => {
  assert.equal(signatureHeadersWellFormed("ab".repeat(64), "1765000000"), true);
  assert.equal(signatureHeadersWellFormed("AB".repeat(64), "1"), true);
  for (const [sig, ts] of [["", "1"], ["ab".repeat(63), "1"], ["ab".repeat(65), "1"], ["zz".repeat(64), "1"], ["ab".repeat(64), ""], ["ab".repeat(64), "1.5"], ["ab".repeat(64), "-1"], ["ab".repeat(64), "1".repeat(17)]]) {
    assert.equal(signatureHeadersWellFormed(sig, ts), false, `${sig.length}/${ts}`);
  }
});
