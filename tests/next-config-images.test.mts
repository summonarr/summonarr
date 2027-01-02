// The image optimizer's limits (next.config.ts), matched by Next's own matcher.
// /_next/image runs without the proxy, so anyone who can reach the app can call
// it: only the TMDB sizes the pages use are allowed, and its disk cache has a
// fixed cap instead of Next's default (half the free disk).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

type Pattern = { protocol?: "https"; hostname: string; pathname?: string; search?: string };
const { hasRemoteMatch } = createRequire(import.meta.url)("next/dist/shared/lib/match-remote-pattern.js") as {
  hasRemoteMatch: (domains: string[], patterns: Pattern[], url: URL) => boolean;
};
const { default: config } = (await import("../next.config.ts")) as {
  default: { images: { remotePatterns: Pattern[]; maximumDiskCacheSize?: number } };
};
const allowed = (url: string) => hasRemoteMatch([], config.images.remotePatterns, new URL(url));

test("every size a TMDB URL builder can produce is allowed", () => {
  const src = readFileSync(join(process.cwd(), "src/lib/tmdb-types.ts"), "utf8");
  const builders = src.match(/export function \w+Url\(.*size: [^=]+=/g) ?? [];
  assert.equal(builders.length, 5);
  const sizes = new Set(builders.flatMap((b) => [...b.matchAll(/"(\w+)"/g)].map((m) => m[1])));
  for (const size of sizes) assert.ok(allowed(`https://image.tmdb.org/t/p/${size}/abc.jpg`), size);
  assert.equal(sizes.size, config.images.remotePatterns.length, "and no size beyond those");
});

test("anything else is refused", () => {
  for (const url of [
    "https://image.tmdb.org/t/p/w1280/abc.jpg",
    "https://image.tmdb.org/t/p/w342/x/abc.jpg",
    "https://image.tmdb.org/t/p/w342/abc.jpg?n=1",
    "http://image.tmdb.org/t/p/w342/abc.jpg",
    "https://image.tmdb.org.evil.example/t/p/w342/abc.jpg",
  ]) assert.equal(allowed(url), false, url);
});

test("the disk cache has a fixed cap", () => {
  const cap = config.images.maximumDiskCacheSize;
  assert.ok(typeof cap === "number" && cap > 0 && cap <= 1024 ** 3, String(cap));
});
