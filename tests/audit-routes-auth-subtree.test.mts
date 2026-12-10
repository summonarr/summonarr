// scripts/audit-routes.mts: /api/auth/* is public at the proxy, so a route there
// has only its own guard. The audit therefore excepts the pre-auth routes one
// by one instead of skipping the subtree, holds the admin Plex PIN route to
// withAdmin, and reads every file name Next serves as a route handler.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { isAllowlisted, isRouteException, isRouteFile, isStrictAdminRoute } from "../scripts/audit-routes.mts";

const SCRIPT = fileURLToPath(new URL("../scripts/audit-routes.mts", import.meta.url));
const OPENAPI_SCRIPT = fileURLToPath(new URL("../scripts/audit-openapi.mts", import.meta.url));
const AUTH_ROOT = fileURLToPath(new URL("../src/app/api/auth", import.meta.url));

const UNGUARDED = "export async function POST(request) {\n  return NextResponse.json({ ok: true });\n}\n";
const ADMIN = "export const POST = withAdmin(async (req, ctx, session) => {\n  return NextResponse.json({});\n});\n";

// Keys are "<route>/<file name>".
function audit(files: Record<string, string>): { status: number | null; output: string } {
  const root = mkdtempSync(join(tmpdir(), "summonarr-audit-auth-"));
  try {
    for (const [path, source] of Object.entries(files)) {
      const full = join(root, "src", "app", "api", path);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, source);
    }
    const res = spawnSync(process.execPath, [SCRIPT], { cwd: root, encoding: "utf8" });
    return { status: res.status, output: `${res.stdout ?? ""}${res.stderr ?? ""}` };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a new unguarded route under auth/ fails the audit", () => {
  assert.equal(isAllowlisted("auth/plex/owner-token"), false);
  const { status, output } = audit({ "auth/plex/owner-token/route.ts": UNGUARDED });
  assert.equal(status, 1, output);
  assert.match(output, /\/api\/auth\/plex\/owner-token/);
  assert.match(output, /no recognized auth guard/);
});

test("the listed pre-auth sign-in routes still pass with no guard token", () => {
  const { status, output } = audit({
    "auth/sign-in/credentials/route.ts": UNGUARDED,
    "auth/register/route.ts": UNGUARDED,
  });
  assert.equal(status, 0, output);
});

test("the admin Plex PIN route must be withAdmin on every method", () => {
  assert.equal(isStrictAdminRoute("/api/auth/plex/pin"), true);
  assert.equal(isRouteException("/api/auth/plex/pin"), false);
  assert.equal(audit({ "auth/plex/pin/route.ts": ADMIN }).status, 0);

  const bare = audit({ "auth/plex/pin/route.ts": `${ADMIN}export async function DELETE(request) {\n  return NextResponse.json({});\n}\n` });
  assert.equal(bare.status, 1, bare.output);
  assert.match(bare.output, /DELETE: \/api\/auth\/plex\/pin handler must be withAdmin/);
  assert.doesNotMatch(bare.output, /POST: \/api\/auth\/plex\/pin/);

  const weaker = audit({ "auth/plex/pin/route.ts": ADMIN.replace("withAdmin", "withAuth") });
  assert.equal(weaker.status, 1, weaker.output);
  assert.match(weaker.output, /must be withAdmin/);
});

test("every route file under src/app/api/auth is either excepted by exact path or audited", () => {
  const routes: string[] = [];
  const walk = (dir: string, rel: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full, `${rel}/${entry}`);
      else if (isRouteFile(entry)) routes.push(rel);
    }
  };
  walk(AUTH_ROOT, "/api/auth");
  assert.ok(routes.includes("/api/auth/plex/pin"));
  const audited = routes.filter((r) => !isRouteException(r)).sort();
  assert.deepEqual(audited, ["/api/auth/plex/client-id", "/api/auth/plex/pin"], "a new auth route is audited unless it is added to ROUTE_EXCEPTIONS on purpose");
});

test("a route.js or route.jsx handler is audited like a TypeScript one", () => {
  for (const name of ["route.ts", "route.tsx", "route.js", "route.jsx"]) assert.equal(isRouteFile(name), true, name);
  for (const name of ["route.test.ts", "routes.ts", "route.json", "xroute.js"]) assert.equal(isRouteFile(name), false, name);

  for (const name of ["route.js", "route.jsx"]) {
    const { status, output } = audit({ [`gadgets/${name}`]: UNGUARDED });
    assert.equal(status, 1, output);
    assert.match(output, /\/api\/gadgets/);
  }
});

test("the OpenAPI parity audit sees a route.js handler too", () => {
  const root = mkdtempSync(join(tmpdir(), "summonarr-audit-openapi-"));
  try {
    const dir = join(root, "src", "app", "api", "gadgets-undocumented");
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(root, "src", "lib", "openapi", "paths"), { recursive: true });
    writeFileSync(join(dir, "route.js"), "export const GET = withAuth(async () => NextResponse.json({}));\n");
    const res = spawnSync(process.execPath, [OPENAPI_SCRIPT], { cwd: root, encoding: "utf8" });
    const output = `${res.stdout ?? ""}${res.stderr ?? ""}`;
    assert.notEqual(res.status, 0, output);
    assert.match(output, /gadgets-undocumented/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
