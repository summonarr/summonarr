// A committed restore must drop every process memo built from the restored
// tables. The module only calls invalidators, so the pin is structural: every
// function it imports is called inside invalidateCachesAfterRestore, and the
// memos that a restore is known to stale are among them.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../src/lib/restore-caches.ts", import.meta.url), "utf8");

function importedNames(src: string): string[] {
  const names: string[] = [];
  for (const m of src.matchAll(/import\s*\{([^}]*)\}\s*from\s*"[^"]+";/g)) {
    for (const raw of m[1].split(",")) {
      const name = raw.trim().split(/\s+as\s+/).pop()?.trim();
      if (name) names.push(name);
    }
  }
  return names;
}

function bodyOf(src: string, fn: string): string {
  const start = src.indexOf(`export function ${fn}(`);
  assert.ok(start >= 0, `${fn} not found`);
  const open = src.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return src.slice(open, i + 1);
  }
  throw new Error("unbalanced body");
}

test("invalidateCachesAfterRestore calls every invalidator it imports", () => {
  const body = bodyOf(source, "invalidateCachesAfterRestore");
  const names = importedNames(source);
  assert.ok(names.length > 5);
  // The registry read and the per-slug expiry run in the Plex helper the body starts.
  const helper = bodyOf(source.replace("async function expireRestoredPlexMembership(", "export function expireRestoredPlexMembership("), "expireRestoredPlexMembership");
  assert.match(body, /\bvoid expireRestoredPlexMembership\(\);/);
  for (const name of names) {
    if (name === "getMediaInstances" || name === "expirePlexMembershipCache") {
      assert.match(helper, new RegExp(`\\b${name}\\(`), `${name} is imported but never called`);
      continue;
    }
    assert.match(body, new RegExp(`\\b${name}\\(\\)`), `${name} is imported but never called`);
  }
});

test("a restore drops the poller's identity memo, the 4K visibility memo and every Plex membership set", () => {
  const body = bodyOf(source, "invalidateCachesAfterRestore");
  for (const name of ["clearMediaServerUserResolveCache", "invalidateShow4kVisibilityCache"]) {
    assert.match(body, new RegExp(`\\b${name}\\(\\);`), `${name} missing`);
  }
  const helper = bodyOf(source.replace("async function expireRestoredPlexMembership(", "export function expireRestoredPlexMembership("), "expireRestoredPlexMembership");
  assert.match(helper, /for \(const instance of await getMediaInstances\("plex"\)\) expirePlexMembershipCache\(instance\.slug\)/);
});

test("a restore drops the play-history settings memo and the activity cache", () => {
  const body = bodyOf(source, "invalidateCachesAfterRestore");
  for (const name of ["invalidatePlayHistorySettings", "clearActivityCache", "invalidateStatsTimeZone", "invalidateSessionDurationsCache", "invalidateFeatureFlagCache"]) {
    assert.match(body, new RegExp(`\\b${name}\\(\\);`), `${name} missing`);
  }
});

test("clearMediaServerUserResolveCache empties the poller's process-wide identity memo", async () => {
  process.env.NEXTAUTH_SECRET ??= "unit-test-secret-0123456789abcdef";
  process.env.TOKEN_ENCRYPTION_KEY ??= "ab".repeat(32);
  process.env.DATABASE_URL ??= "postgresql://unit:unit@127.0.0.1:9/never_connects";
  const { clearMediaServerUserResolveCache } = await import("../src/lib/session-poll-shared.ts");
  const { processSingleton } = await import("../src/lib/process-singleton.ts");
  const memo = processSingleton("session-poll:resolve-cache", () => new Map<string, unknown>());
  memo.set("jellyfin::user-1", { id: "pre-restore-row", inputsKey: "[]", expiresAt: Date.now() + 60_000 });
  clearMediaServerUserResolveCache();
  assert.equal(memo.size, 0);
});
