// GETs that start upstream work for a signed-in manager, and what bounds them:
//
//   - the issue and request release searches (an indexer sweep) and the
//     import "match to" search (the arr's metadata lookup) refuse a navigation
//     the browser marks cross-site BEFORE anything reaches the arr or spends
//     the caller's search budget. The proxy's Origin check covers mutating
//     methods only and the session cookie is SameSite=Lax, so a link on
//     another site would otherwise start the work. An absent Sec-Fetch-Site (a
//     native app, curl) and the app's own fetches pass.
//   - the "match to" search and the fix-match thumbnail proxy are bounded per
//     caller: past the limit they answer 429 with nothing sent upstream.
//
// Harness: tests/arr-release-search-grab.test.mts — real wrapped handlers with
// a signed session JWT in a synthetic request scope, in-memory prisma stubs,
// every upstream scripted behind a fetch stub. No DB, no network.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { createRequire } from "node:module";
import { AsyncLocalStorage } from "node:async_hooks";

(globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage = AsyncLocalStorage;

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
process.env.NEXTAUTH_SECRET = "upstream-get-cost-controls-test-secret-0123456789";
process.env.AUTH_URL = "http://localhost:3000";
process.env.TRUST_PROXY = "true";
delete process.env.TMDB_READ_TOKEN;
(process.env as Record<string, string | undefined>).NODE_ENV = "test";

const fakeLookup = async () => [{ address: "10.0.0.250", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;
if ((dns as { lookup: unknown }).lookup !== fakeLookup) throw new Error("could not stub dns.lookup");

console.warn = () => {};
console.error = () => {};

type Call = { origin: string; path: string };
let calls: Call[] = [];
const lookups = () => calls.filter((c) => c.path === "/api/v3/movie/lookup").length;
let responder: (c: Call) => Response | undefined = () => undefined;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = new URL(String(input));
  const call = { origin: url.origin, path: url.pathname };
  calls.push(call);
  const res = responder(call);
  if (res) return res;
  throw new Error(`unexpected fetch ${url}`);
}) as unknown as typeof fetch;

const cjsRequire = createRequire(import.meta.url);
type RunStore = { run<T>(store: unknown, fn: () => T): T };
const { workAsyncStorage } = cjsRequire("next/dist/server/app-render/work-async-storage.external.js") as { workAsyncStorage: RunStore };
const { workUnitAsyncStorage } = cjsRequire("next/dist/server/app-render/work-unit-async-storage.external.js") as { workUnitAsyncStorage: RunStore };
const { RequestCookies } = cjsRequire("next/dist/server/web/spec-extension/cookies.js") as { RequestCookies: new (h: Headers) => unknown };
const { RequestCookiesAdapter } = cjsRequire("next/dist/server/web/spec-extension/adapters/request-cookies.js") as { RequestCookiesAdapter: { seal(c: unknown): unknown } };
const { HeadersAdapter } = cjsRequire("next/dist/server/web/spec-extension/adapters/headers.js") as { HeadersAdapter: { seal(h: Headers): unknown } };

const { NextRequest } = await import("next/server");
const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel } = await import("./_helpers.mts");
const { signSessionJwt } = await import("../src/lib/session-jwt.ts");
const { getSessionCookieName } = await import("../src/lib/session-cookie.ts");
const { Permission } = await import("../src/lib/permissions.ts");

const usersById = new Map<string, Record<string, unknown>>();
const sessionRows = new Set<string>();
shadowPrismaModel(prisma, "authSession", {
  findUnique: async (args: { where: { sessionId: string } }) =>
    sessionRows.has(args.where.sessionId) ? { id: `row-${args.where.sessionId}`, sessionId: args.where.sessionId } : null,
  update: async () => ({}),
});
shadowPrismaModel(prisma, "user", {
  findUnique: async (args: { where: { id: string } }) => {
    const u = usersById.get(args.where.id);
    return u ? { ...u } : null;
  },
  findMany: async () => [],
  update: async () => ({}),
});
let sessionSeq = 0;
async function mintSession(role = "ADMIN", permissions: bigint = Permission.ADMIN): Promise<string> {
  sessionSeq++;
  const userId = `user-${sessionSeq}`;
  const sessionId = `sess-${sessionSeq}`;
  usersById.set(userId, {
    role, permissions, mediaServer: null, sessionsRevokedAt: null,
    passwordChangedAt: null, deactivatedAt: null, email: `u${sessionSeq}@example.com`, notificationEmail: null,
  });
  sessionRows.add(sessionId);
  const iat = Math.floor(Date.now() / 1000);
  return signSessionJwt(
    { id: userId, role, permissions: permissions.toString(), provider: "credentials", sessionId, expiresAt: iat + 86_400 },
    { expiresInSeconds: 7_200, iat },
  );
}
const COOKIE = getSessionCookieName();

const settings = new Map<string, string>();
shadowPrismaModel(prisma, "setting", {
  findMany: async (args?: { where?: { key?: { in?: string[] } } }) => {
    const keys = args?.where?.key?.in;
    return [...settings.entries()].filter(([k]) => !keys || keys.includes(k)).map(([key, value]) => ({ key, value }));
  },
  findUnique: async (args: { where: { key: string } }) => {
    const v = settings.get(args.where.key);
    return v === undefined ? null : { key: args.where.key, value: v };
  },
});
let issueRow: Record<string, unknown> | null = null;
shadowPrismaModel(prisma, "issue", { findUnique: async () => (issueRow ? { ...issueRow } : null) });
let requestRow: Record<string, unknown> | null = null;
shadowPrismaModel(prisma, "mediaRequest", { findUnique: async () => requestRow });

const issueReleases = await import("../src/app/api/issues/[id]/releases/route.ts");
const requestReleases = await import("../src/app/api/requests/[id]/releases/route.ts");
const importTargets = await import("../src/app/api/admin/queue/import/targets/route.ts");
const thumb = await import("../src/app/api/admin/fix-match/thumb/route.ts");

type Handler = (req: InstanceType<typeof NextRequest>, ctx: { params: Promise<{ id: string }> }) => Promise<Response>;
function get(handler: unknown, token: string, path: string, site: string | null = "same-origin"): Promise<Response> {
  const headers: Record<string, string> = { cookie: `${COOKIE}=${token}`, ...(site !== null ? { "sec-fetch-site": site } : {}) };
  const req = new NextRequest(`http://localhost:3000/api${path}`, { headers });
  const scoped = new Headers(headers);
  const workStore = { route: "/upstream-get-cost-controls.test", forceStatic: false, dynamicShouldError: false, afterContext: { after: () => {} } };
  const requestStore = {
    type: "request", phase: "render",
    headers: HeadersAdapter.seal(scoped),
    cookies: RequestCookiesAdapter.seal(new RequestCookies(scoped)),
    usedDynamic: false,
  };
  return workAsyncStorage.run(workStore, () =>
    workUnitAsyncStorage.run(requestStore, () => (handler as Handler)(req, { params: Promise.resolve({ id: "row-1" }) })));
}

let originSeq = 0;
beforeEach(() => {
  originSeq++;
  settings.clear();
  settings.set("radarrUrl", `http://10.9.${originSeq}.5:7878`);
  settings.set("radarrApiKey", "radarr-key");
  settings.set("sonarrUrl", `http://10.9.${originSeq}.7:8989`);
  settings.set("sonarrApiKey", "sonarr-key");
  settings.set("plexServerUrl", `http://10.9.${originSeq}.9:32400`);
  settings.set("plexAdminToken", "plex-token");
  calls = [];
  issueRow = null;
  requestRow = null;
  responder = (c) => {
    if (c.path === "/api/v3/movie") return json([{ id: 44, tmdbId: 603 }]);
    if (c.path === "/api/v3/release") return json([]);
    if (c.path === "/api/v3/movie/lookup") return json([{ id: 7, title: "The Matrix", year: 1999 }]);
    if (c.path.startsWith("/library/metadata/")) {
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { status: 200, headers: { "content-type": "image/png" } });
    }
    return undefined;
  };
});

const CROSS_SITE_ERROR = "Forbidden — cross-site request";

test("issue release search: a cross-site navigation is refused before the arr is reached, for a delegate too; other origins search", async () => {
  issueRow = { id: "row-1", status: "OPEN", reportedBy: "r", title: "The Matrix", mediaType: "MOVIE", tmdbId: 603, tvdbId: null, scope: "FULL", seasonNumber: null, episodeNumber: null };
  const delegate = await mintSession("ISSUE_ADMIN", Permission.MANAGE_ISSUES);
  for (const path of ["/issues/row-1/releases", "/issues/row-1/releases?async=1"]) {
    const refused = await get(issueReleases.GET, delegate, path, "cross-site");
    assert.equal(refused.status, 403, path);
    assert.equal(((await refused.json()) as { error: string }).error, CROSS_SITE_ERROR);
  }
  assert.deepEqual(calls, [], "nothing reached Radarr");
  // The refusals spent none of the 20-a-minute budget: all 20 searches still run.
  for (const site of ["same-origin", "none", null]) {
    assert.equal((await get(issueReleases.GET, delegate, "/issues/row-1/releases", site)).status, 200, String(site));
  }
  for (let i = 3; i < 20; i++) assert.equal((await get(issueReleases.GET, delegate, "/issues/row-1/releases")).status, 200);
  assert.equal((await get(issueReleases.GET, delegate, "/issues/row-1/releases")).status, 429);
});

test("request release search: a cross-site navigation is refused before the request is read or the arr reached; other origins search", async () => {
  requestRow = { id: "row-1", mediaType: "MOVIE", tmdbId: 603, tvdbId: null, status: "APPROVED", arrInstance: "", title: "The Matrix" };
  const manager = await mintSession("USER", Permission.MANAGE_REQUESTS);
  for (const path of ["/requests/row-1/releases", "/requests/row-1/releases?async=1", "/requests/row-1/releases?season=1"]) {
    const refused = await get(requestReleases.GET, manager, path, "cross-site");
    assert.equal(refused.status, 403, path);
    assert.equal(((await refused.json()) as { error: string }).error, CROSS_SITE_ERROR);
  }
  assert.deepEqual(calls, []);
  for (const site of ["same-origin", "none", null]) {
    const res = await get(requestReleases.GET, manager, "/requests/row-1/releases", site);
    assert.equal(res.status, 200, String(site));
    assert.deepEqual(await res.json(), { releases: [] });
  }
});

test("import match search: a cross-site navigation is refused before the arr's lookup; other origins search", async () => {
  const admin = await mintSession();
  const path = "/admin/queue/import/targets?service=radarr&term=matrix";
  const refused = await get(importTargets.GET, admin, path, "cross-site");
  assert.equal(refused.status, 403);
  assert.equal(((await refused.json()) as { error: string }).error, CROSS_SITE_ERROR);
  assert.deepEqual(calls, []);
  for (const site of ["same-origin", "none", null]) {
    assert.equal((await get(importTargets.GET, admin, path, site)).status, 200, String(site));
  }
  assert.equal(lookups(), 3);
});

test("import match search: 60 lookups a minute per admin, then 429 with Retry-After and no lookup; another admin is unaffected", async () => {
  const admin = await mintSession();
  const path = "/admin/queue/import/targets?service=radarr&term=matrix";
  for (let i = 0; i < 60; i++) assert.equal((await get(importTargets.GET, admin, path)).status, 200);
  calls = [];
  const limited = await get(importTargets.GET, admin, path);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "60");
  assert.deepEqual(calls, []);
  // A request refused for its parameters costs no token and is still a 400.
  assert.equal((await get(importTargets.GET, admin, "/admin/queue/import/targets?service=radarr&term=")).status, 400);
  assert.equal((await get(importTargets.GET, await mintSession(), path)).status, 200);
});

test("thumbnail proxy: 300 a minute per caller, then 429 with nothing fetched; another caller is unaffected", async () => {
  const delegate = await mintSession("USER", Permission.MANAGE_ISSUES);
  const path = "/admin/fix-match/thumb?path=%2Flibrary%2Fmetadata%2F1001%2Fthumb%2F17";
  for (let i = 0; i < 300; i++) {
    const res = await get(thumb.GET, delegate, path);
    if (res.status !== 200) assert.fail(`request ${i + 1} answered ${res.status}`);
  }
  calls = [];
  const limited = await get(thumb.GET, delegate, path);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "60");
  assert.deepEqual(calls, [], "no Plex read past the limit");
  assert.equal((await get(thumb.GET, await mintSession("USER", Permission.MANAGE_ISSUES), path)).status, 200);
});
