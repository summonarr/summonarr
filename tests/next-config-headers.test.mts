// The fixed security headers (next.config.ts) on every page, matched by Next's
// own route code — with and without a sub-path build (BASE_PATH).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

type Header = { key: string; value: string };
type HeaderRoute = { source: string; headers: Header[] };
type Config = { basePath?: string; headers(): Promise<HeaderRoute[]> };

const require = createRequire(import.meta.url);
const loadCustomRoutes = (require("next/dist/lib/load-custom-routes") as {
  default(config: Config): Promise<{ headers: HeaderRoute[] }>;
}).default;
const { buildCustomRoute } = require("next/dist/server/lib/router-utils/filesystem") as {
  buildCustomRoute(type: "header", route: HeaderRoute, basePath?: string): HeaderRoute & { match(path: string): unknown };
};

/** Every header the config sets on `path`, later routes winning as Next applies them. */
async function headersFor(basePath: string): Promise<(path: string) => Map<string, string>> {
  const before = process.env.BASE_PATH;
  if (basePath) process.env.BASE_PATH = basePath;
  else delete process.env.BASE_PATH;
  try {
    const { default: config } = (await import(`../next.config.ts?base=${encodeURIComponent(basePath)}`)) as { default: Config };
    const { headers } = await loadCustomRoutes(config);
    const routes = headers.map((h) => buildCustomRoute("header", h, basePath || undefined));
    return (path) => new Map(routes.filter((r) => r.match(path)).flatMap((r) => r.headers.map((h) => [h.key, h.value] as const)));
  } finally {
    if (before === undefined) delete process.env.BASE_PATH;
    else process.env.BASE_PATH = before;
  }
}

const FIXED = ["X-Frame-Options", "X-Content-Type-Options", "Referrer-Policy", "Permissions-Policy", "X-Robots-Tag", "Strict-Transport-Security"];

for (const base of ["", "/request"]) {
  test(`every page carries the fixed security headers, the home page included (base "${base}")`, async () => {
    const on = await headersFor(base);
    for (const path of [base || "/", `${base}/movies`, `${base}/api/health`]) {
      const got = on(path);
      for (const key of FIXED) assert.ok(got.has(key), `${path} has no ${key}`);
    }
    assert.equal(on(`${base}/api/health`).get("Cache-Control"), "private, no-store");
    assert.equal(on(base || "/").has("Cache-Control"), false, "a page is not marked like the API");
  });
}
