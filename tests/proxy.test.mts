// Unit tests for proxy() (src/proxy.ts) — THE security chokepoint every
// non-prefetch request crosses before any route handler or page runs. This file
// pins the proxy's own gates, in their coded order, with exact statuses,
// bodies, redirect targets, and headers:
//
//   1. the TRUST_PROXY / local-only Host gate (403 + fail-closed on no Host);
//   2. the 426 force-upgrade gate (guardrail 24: ONLY a positively-identified
//      stale build, ONLY mutating /api/* — fail-soft everywhere else, never an
//      authz input, fires pre-auth/pre-CSRF with zero DB reads);
//   3. the CSRF Origin check on mutating protected /api/* (cross-origin 403
//      BEFORE session resolution; Referer fallback; missing-origin 403; the
//      guardrail-6b skip — `Authorization: Bearer` or X-Summonarr-Client
//      PRESENCE, not validity, is the CORS-sound skip signal, and auth is
//      still enforced after the skip);
//   4. session gating (public paths pass anonymously; protected pages 302 to
//      /login with callbackUrl, clearing a missing/junk cookie but never a
//      well-signed one, which may be a pre-rotation copy; protected APIs get a
//      machine-readable 401; verifyAndRefreshSession is DB-checked so a
//      revoked AuthSession row rejects a still-valid JWT — the guardrail-29
//      "never JWT-only" principle at the proxy layer);
//   5. bearer-FIRST resolution (guardrail 6b: an invalid bearer never falls
//      back to a valid cookie; when both are valid the bearer identity wins),
//      the sliding-refresh Set-Cookie that rides cookie responses but is
//      NEVER appended for bearer clients, and the server-internal rewrite that
//      hands the re-signed token to the DOWNSTREAM verifier on the forwarded
//      request — cookie header for browsers, Authorization for bearer — so the
//      second verify rides the dbCheckedAt fast path instead of repeating the
//      whole DB-checked slow path;
//   6. the transport binding (guardrail 6h: a cookie-bound token is no
//      session as a bearer, a bearer-bound one none as a cookie), the absence
//      of any UA-fingerprint check, and `private, no-store` on a response that
//      carries a refreshed session cookie;
//   7. the /api/admin/* defense-in-depth backstop (403 only for principals
//      with NO admin-surface access; ISSUE_ADMIN and granular MANAGE_* bits
//      pass — the per-route wrapper stays the fine-grained authority), the
//      stricter /api/settings backstop (role ADMIN exactly, mirroring
//      withAdmin: every management bit, and the ADMIN bit alone, is refused)
//      and the /admin page-gate redirects;
//   8. header stamping: the coarse-integer X-Summonarr-Api (guardrail 25) and
//      the per-request CSP nonce (response + propagated request header).
//
// Division of labour — the pure helpers are owned elsewhere and NOT re-tested:
// tests/api-version.test.mts owns parseNativeClient/isClientBelowMinimum
// internals (this file pins only the proxy's USE of them); tests/
// mobile-auth.test.mts owns parseBearerToken; tests/local-only.test.mts owns
// the isLocalHost classifier; tests/session-refresh(-rotation).test.mts own
// verifyAndRefreshSession's internals; tests/ua-fingerprint.test.mts owns the
// UA classifier; tests/session-cookie.test.mts owns cookie serialization.
//
// Module-instance mechanics: trustProxy and the env-origin allowlist are
// captured at MODULE LOAD, so besides the main instance (TRUST_PROXY=true)
// this file imports two query-busted instances — "?local-only" (TRUST_PROXY
// unset → the Host gate is live) and "?self-origin" (no AUTH_URL /
// AUTH_TRUSTED_ORIGIN → the request's own origin is the CSRF fallback). The
// shared dependency graph stays cached, so the in-memory prisma stubs hold
// across all three instances.
//
// The matcher is Next-applied config, pinned in tests/proxy-matcher.test.mts
// through Next's own matcher: page prefetches skip the proxy — the reason
// page/layout auth must be DB-checked per guardrail 29 — and /api never does.
// NOT covered: BASE_PATH stripping of nextUrl.pathname (tests hand the proxy an
// already-stripped pathname; the BASE_PATH test pins only the redirect-URL
// prefixing the proxy itself performs).
//
// No DB or network: prisma delegates are shadowed in-memory (tests/
// _helpers.mts), fetch throws, and the JWTs are REAL jose tokens whose claims
// mirror the stubbed DB row — except in the bearer-rotation pin at the bottom,
// which promotes the user on purpose.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32); // prisma.ts pulls in token-crypto
process.env.NEXTAUTH_SECRET = "proxy-test-secret-0123456789abcdef-0123456789";
process.env.AUTH_URL = "http://localhost:3000"; // insecure context → unprefixed cookie name
process.env.AUTH_TRUSTED_ORIGIN = "https://alt.example.com"; // extra CSRF-trusted origin
process.env.TRUST_PROXY = "true"; // main instance: Host gate off
delete process.env.BASE_PATH; // pinned per-test; must not leak in from the shell
delete process.env.OIDC_ISSUER; // keeps the CSP connect-src deterministic

// No network, ever.
globalThis.fetch = (() => {
  throw new Error("unexpected network call from proxy tests");
}) as unknown as typeof fetch;

const warns: string[] = [];
const errors: string[] = [];
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

// Dynamic imports so the env/global stubs above genuinely precede the
// module-graph load (static imports would hoist — the plex.test pattern).
const { NextRequest, NextResponse } = await import("next/server");
const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel, shadowPrismaClientMethod } = await import("./_helpers.mts");
const { signSessionJwt, verifySessionJwt } = await import("../src/lib/session-jwt.ts");
// The DOWNSTREAM verifier — the second of the two session checks every /api/*
// request pays. Imported so the forwarded-credential tests can measure the
// whole two-pass cost, not just the proxy's half.
const { withAuth, withAdmin, withIssueAdmin } = await import("../src/lib/api-auth.ts");
const { getSessionCookieName } = await import("../src/lib/session-cookie.ts");
const { Permission } = await import("../src/lib/permissions.ts");
const { API_VERSION, MIN_CLIENT } = await import("../src/lib/api-version.ts");

type Req = InstanceType<typeof NextRequest>;

// ── in-memory DB state (the api-auth.test fixture shape) ────────────────────
type DbUser = {
  role: string;
  permissions: bigint;
  mediaServer: string | null;
  sessionsRevokedAt: Date | null;
  passwordChangedAt: Date | null;
  deactivatedAt: Date | null;
  email: string | null;
  notificationEmail: string | null;
};

const usersById = new Map<string, DbUser>();
const sessionRows = new Set<string>(); // sessionIds with a live AuthSession row
let dbReads = 0;
// Simulates the database being unreachable: every session read throws.
let dbDown = false;
const DB_DOWN_ERROR = "Can't reach database server at `db:5432`";

shadowPrismaModel(prisma, "authSession", {
  findUnique: async (args: { where: { sessionId: string } }) => {
    dbReads++;
    if (dbDown) throw new Error(DB_DOWN_ERROR);
    return sessionRows.has(args.where.sessionId)
      ? { id: `row-${args.where.sessionId}`, sessionId: args.where.sessionId }
      : null;
  },
  // lastSeenAt fire-and-forget touch — no-op.
  update: async () => ({}),
});

shadowPrismaModel(prisma, "user", {
  findUnique: async (args: { where: { id: string } }) => {
    dbReads++;
    if (dbDown) throw new Error(DB_DOWN_ERROR);
    const u = usersById.get(args.where.id);
    return u ? { ...u } : null;
  },
  update: async () => ({}),
});

// A functional $transaction stub for the privilege-change rotation (only the
// bearer-rotation pin at the bottom triggers it). Mirrors api-auth.test.mts.
const txStub = {
  authSession: {
    findUnique: async (args: { where: { sessionId: string } }) =>
      sessionRows.has(args.where.sessionId) ? { id: `row-${args.where.sessionId}` } : null,
    update: async (args: { where: { sessionId: string }; data: { sessionId: string } }) => {
      sessionRows.delete(args.where.sessionId);
      sessionRows.add(args.data.sessionId);
      return {};
    },
  },
  user: {
    findUnique: async (args: { where: { id: string } }) => {
      const u = usersById.get(args.where.id);
      return u ? { sessionsRevokedAt: u.sessionsRevokedAt } : null;
    },
    update: async (args: { where: { id: string }; data: { sessionsRevokedAt: Date } }) => {
      const u = usersById.get(args.where.id);
      if (u) u.sessionsRevokedAt = args.data.sessionsRevokedAt;
      return {};
    },
  },
};
shadowPrismaClientMethod(prisma, "$transaction", async (fn: (tx: typeof txStub) => Promise<unknown>) =>
  fn(txStub),
);

// ── the three proxy instances ───────────────────────────────────────────────
// Env is read at module load, so each instance is a query-busted fresh
// evaluation of proxy.ts under different env; the import graph below it stays
// cached (same prisma stubs, same session machinery).
const { proxy } = await import("../src/proxy.ts");

const bustedProxyHref = (tag: string): string =>
  new URL(`../src/proxy.ts?${tag}`, import.meta.url).href;

process.env.TRUST_PROXY = ""; // NOT "true" → the local-only Host gate is live
const { proxy: proxyLocalOnly } = (await import(
  bustedProxyHref("local-only")
)) as typeof import("../src/proxy.ts");
process.env.TRUST_PROXY = "true";

const savedAuthUrl = process.env.AUTH_URL;
const savedAltOrigin = process.env.AUTH_TRUSTED_ORIGIN;
delete process.env.AUTH_URL;
delete process.env.AUTH_TRUSTED_ORIGIN;
const { proxy: proxySelfOrigin } = (await import(
  bustedProxyHref("self-origin")
)) as typeof import("../src/proxy.ts");
process.env.AUTH_URL = savedAuthUrl;
process.env.AUTH_TRUSTED_ORIGIN = savedAltOrigin;

// A fourth instance with the docker-README-shaped mistake in the allowlist: a
// bare `host:port` entry beside a real origin. `new URL("summonarr.local:3001")`
// does not throw — it parses as scheme `summonarr.local:` with origin "null".
process.env.AUTH_TRUSTED_ORIGIN = "summonarr.local:3001,https://alt.example.com";
const { proxy: proxyBareOrigin } = (await import(
  bustedProxyHref("bare-origin")
)) as typeof import("../src/proxy.ts");
process.env.AUTH_TRUSTED_ORIGIN = savedAltOrigin;

// Two more for the CSP's connect-src, which reads OIDC_ISSUER at module load: a
// real issuer, and a scheme-less one (`new URL()` parses it with origin "null").
process.env.OIDC_ISSUER = "https://idp.example.com/realms/summonarr";
const { proxy: proxyWithOidc } = (await import(
  bustedProxyHref("oidc")
)) as typeof import("../src/proxy.ts");
process.env.OIDC_ISSUER = "idp.example.com:8443";
const { proxy: proxyBadOidc } = (await import(
  bustedProxyHref("bad-oidc")
)) as typeof import("../src/proxy.ts");
delete process.env.OIDC_ISSUER;

// ── fixtures ────────────────────────────────────────────────────────────────
const SELF = "http://localhost:3000";
const EVIL = "https://evil.example";
const COOKIE = getSessionCookieName(); // "summonarr-session" under the http AUTH_URL above
const STALE_BUILD = MIN_CLIENT.ios - 1; // positively below the iOS floor

// A User-Agent of a different browser family from the fingerprint some tests
// mint with ("chrome:windows:desktop"); nothing may reject on it (guardrail 6h).
const FIREFOX_MAC_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:120.0) Gecko/20100101 Firefox/120.0";

let seq = 0;

// Mint a REAL signed session JWT with a backing user + AuthSession row. Claim
// role/permissions and the DB row always agree, so every verify takes the
// plain slow path (DB-checked, no rotation).
async function mintSession(opts: {
  role?: string;
  permissions?: string; // decimal mask, mirrored into the DB row
  uaFingerprint?: string;
  iatOffset?: number;
  expiresInSeconds?: number;
  transport?: "cookie" | "bearer"; // omitted ⇒ a pre-claim token (either transport)
} = {}): Promise<{ userId: string; sessionId: string; token: string }> {
  seq++;
  const userId = `user-${seq}`;
  const sessionId = `sess-${seq}`;
  const permissions = opts.permissions ?? "0";
  usersById.set(userId, {
    role: opts.role ?? "USER",
    permissions: BigInt(permissions),
    mediaServer: null,
    sessionsRevokedAt: null,
    passwordChangedAt: null,
    deactivatedAt: null,
    email: "u@example.com",
    notificationEmail: null,
  });
  sessionRows.add(sessionId);
  const iat = Math.floor(Date.now() / 1000) + (opts.iatOffset ?? 0);
  const token = await signSessionJwt(
    {
      id: userId,
      role: opts.role ?? "USER",
      permissions,
      provider: "credentials",
      sessionId,
      expiresAt: iat + 86_400,
      ...(opts.uaFingerprint ? { uaFingerprint: opts.uaFingerprint } : {}),
      ...(opts.transport ? { transport: opts.transport } : {}),
    },
    { expiresInSeconds: opts.expiresInSeconds ?? 7_200, iat },
  );
  return { userId, sessionId, token };
}

function req(
  path: string,
  opts: { method?: string; headers?: Record<string, string> } = {},
): Req {
  return new NextRequest(`${SELF}${path}`, {
    method: opts.method ?? "GET",
    headers: opts.headers ?? {},
  });
}

function asCookie(token: string): Record<string, string> {
  return { cookie: `${COOKIE}=${token}` };
}

function asBearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

// A pass-through is NextResponse.next(): 200 + the x-middleware-next marker.
// Distinguishes "the proxy let the request reach the app" from any JSON 200.
function assertPassedThrough(res: Response, msg?: string): void {
  const label = msg ?? "expected the proxy to pass the request through to the app";
  assert.equal(res.status, 200, label);
  assert.equal(res.headers.get("x-middleware-next"), "1", label);
}

async function bodyOf(res: Response): Promise<unknown> {
  return res.json();
}

// Rebuild the request the APP sees. NextResponse.next({ request: { headers } })
// encodes every forwarded header as `x-middleware-request-<key>` plus an
// `x-middleware-override-headers` index (node_modules/next/dist/esm/server/web/
// spec-extension/response.js), which is how a proxy header rewrite reaches the
// route handler. Reconstructing it here lets a test run the downstream verifier
// against the same credential the handler would receive.
function forwardedRequest(res: Response, path: string, method = "GET"): Req {
  const headers = new Headers();
  for (const key of (res.headers.get("x-middleware-override-headers") ?? "")
    .split(",")
    .filter(Boolean)) {
    const value = res.headers.get(`x-middleware-request-${key}`);
    if (value !== null) headers.set(key, value);
  }
  return new NextRequest(`${SELF}${path}`, { method, headers });
}

const okHandler = async (): Promise<Response> => NextResponse.json({ ok: true });

function setCookies(res: Response): string[] {
  return res.headers.getSetCookie();
}

beforeEach(() => {
  dbReads = 0;
  dbDown = false;
});

// ── the TRUST_PROXY / local-only Host gate ──────────────────────────────────

test("local-only mode fails closed: a missing or public Host header → 403 before any session/DB work", async () => {
  // NextRequest carries no implicit Host header, so the bare request IS the
  // no-Host case — isLocalHost(null) must deny, not crash or allow.
  const noHost = await proxyLocalOnly(req("/login"));
  assert.equal(noHost.status, 403);
  assert.match(
    (await bodyOf(noHost) as { error: string }).error,
    /TRUST_PROXY/,
    "the refusal must tell the operator which knob to set",
  );

  const publicHost = await proxyLocalOnly(
    req("/login", { headers: { host: "summonarr.example.com" } }),
  );
  assert.equal(publicHost.status, 403);
  assert.equal(dbReads, 0, "the Host gate must reject before any session resolution");
});

test("local-only mode serves loopback and RFC1918 Hosts — the pipeline continues past the gate", async () => {
  for (const host of ["localhost:3000", "192.168.1.50:3001"]) {
    const res = await proxyLocalOnly(req("/login", { headers: { host } }));
    assertPassedThrough(res, `Host ${host} must pass the local-only gate`);
  }
});

test("TRUST_PROXY=true disables the Host gate entirely (reverse-proxy deployments serve public Hosts)", async () => {
  const res = await proxy(req("/login", { headers: { host: "summonarr.example.com" } }));
  assertPassedThrough(res);
});

test("the Host gate is NOT an internet-facing access control — any client can spoof its way past it", async () => {
  // THE reason production local-only mode now demands an explicit opt-in
  // (evaluateLocalOnlyStartup; tests/local-only.test.mts owns that policy).
  // Host is chosen by the CALLER, so an internet-exposed local-only instance is
  // reachable by anyone who simply claims a private Host — no proximity to the
  // LAN required, and nothing here can tell the difference.
  for (const spoofed of ["127.0.0.1", "localhost", "10.0.0.1", "192.168.1.1", "[::1]"]) {
    const res = await proxyLocalOnly(
      req("/login", {
        // Deliberately hostile shape: a public origin, forwarded headers naming
        // a public client IP, and a Host the attacker picked.
        headers: {
          host: spoofed,
          origin: EVIL,
          "x-forwarded-for": "203.0.113.9",
          "x-forwarded-host": "summonarr.example.com",
        },
      }),
    );
    assertPassedThrough(res, `a spoofed Host of ${spoofed} passes the gate — it is not a boundary`);
  }
});

test("local-only mode reads the real Host only — X-Forwarded-Host cannot open OR close the gate", async () => {
  // The gate must key off the connection's own Host header, never a forwarded
  // one: trusting X-Forwarded-Host would let an untrusted client rewrite the
  // gate's input (and, behind a proxy, is exactly the header a proxy sets).
  const publicHostForwardedPrivate = await proxyLocalOnly(
    req("/login", { headers: { host: "summonarr.example.com", "x-forwarded-host": "127.0.0.1" } }),
  );
  assert.equal(publicHostForwardedPrivate.status, 403, "a forwarded private host must not unlock the gate");

  const privateHostForwardedPublic = await proxyLocalOnly(
    req("/login", { headers: { host: "127.0.0.1", "x-forwarded-host": "summonarr.example.com" } }),
  );
  assertPassedThrough(privateHostForwardedPublic, "the real Host decides, not the forwarded one");
});

// ── the 426 force-upgrade gate (guardrail 24) ───────────────────────────────

test("a positively-stale native build is refused with 426 on mutating /api — even with a VALID bearer session, pre-auth, zero DB reads", async () => {
  // The gate is not an authz input in either direction: a perfectly
  // authenticated stale build is still refused (it fires before session
  // resolution), and — pinned in the tests below — no version value ever
  // relaxes auth or CSRF.
  const { token } = await mintSession();
  dbReads = 0;
  const res = await proxy(
    req("/api/requests", {
      method: "POST",
      headers: {
        ...asBearer(token),
        "x-summonarr-client": `ios; build=${STALE_BUILD}; api=${API_VERSION}`,
      },
    }),
  );
  assert.equal(res.status, 426);
  assert.match((await bodyOf(res) as { error: string }).error, /no longer supported/);
  assert.equal(dbReads, 0, "the 426 gate must fire before any session/DB work");
});

test("reads are NEVER 426-blocked: a stale build still GETs data, and the anonymous compat probe serves", async () => {
  // A blocked read would leave the stale app unable to fetch the data it needs
  // to render a graceful "update" screen (guardrail 24).
  const { token } = await mintSession();
  const read = await proxy(
    req("/api/requests", {
      headers: { ...asBearer(token), "x-summonarr-client": `ios; build=${STALE_BUILD}` },
    }),
  );
  assertPassedThrough(read, "an authenticated stale-build GET must pass");

  // The pre-sign-in probe surface (guardrail 25): public, no auth, no gate.
  const probe = await proxy(
    req("/api/config/compat", {
      headers: { "x-summonarr-client": `ios; build=${STALE_BUILD}` },
    }),
  );
  assertPassedThrough(probe, "GET /api/config/compat must serve a stale anonymous client");
});

test("fail-soft: legacy bare 'ios', an unparseable build, and ungated platforms are never 426ed — auth still gates them", async () => {
  // Guardrail 24: only a POSITIVELY-identified stale build is gated. Every
  // uncertain shape falls through to normal auth, which (with no session)
  // is a 401 — proving the version gate neither blocked nor authenticated.
  for (const header of ["ios", "ios; build=abc", `android; build=${STALE_BUILD}`]) {
    const res = await proxy(
      req("/api/requests", { method: "POST", headers: { "x-summonarr-client": header } }),
    );
    assert.equal(res.status, 401, `header "${header}" must fail soft into the auth gate`);
    assert.deepEqual(await bodyOf(res), { error: "Unauthorized" });
  }
});

test("the gate arms only strictly below the floor, and only for /api/* mutations", async () => {
  // build == MIN_CLIENT floor is accepted (the range is [floor, ∞), not a pin).
  const { token } = await mintSession();
  const atFloor = await proxy(
    req("/api/requests", {
      method: "POST",
      headers: { ...asBearer(token), "x-summonarr-client": `ios; build=${MIN_CLIENT.ios}` },
    }),
  );
  assertPassedThrough(atFloor, "a build exactly at the floor must not be gated");

  // A stale-build mutation OUTSIDE /api/* is not the gate's business.
  const pagePost = await proxy(
    req("/login", {
      method: "POST",
      headers: { "x-summonarr-client": `ios; build=${STALE_BUILD}` },
    }),
  );
  assertPassedThrough(pagePost, "non-API paths are never 426ed");
});

// ── the CSRF Origin check ───────────────────────────────────────────────────

test("a cross-site Origin on mutating /api → 403 for every mutating method, BEFORE auth: a valid session cookie is ignored and the DB never touched", async () => {
  const { token } = await mintSession();
  dbReads = 0;
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    const res = await proxy(
      req("/api/requests", { method, headers: { origin: EVIL, ...asCookie(token) } }),
    );
    assert.equal(res.status, 403, `${method} with a cross-site Origin must be blocked`);
    assert.deepEqual(await bodyOf(res), { error: "Forbidden" });
  }
  assert.equal(dbReads, 0, "a CSRF rejection must never resolve the session");
});

test("same-origin mutations pass CSRF, and AUTH_TRUSTED_ORIGIN extends the allowlist", async () => {
  const { token } = await mintSession();
  const sameOrigin = await proxy(
    req("/api/requests", { method: "POST", headers: { origin: SELF, ...asCookie(token) } }),
  );
  assertPassedThrough(sameOrigin, "the AUTH_URL origin must be trusted");

  // The extra env origin passes CSRF; with no session the request then hits
  // the auth gate — 401 (not 403) proves the Origin check accepted it.
  const altOrigin = await proxy(
    req("/api/requests", { method: "POST", headers: { origin: "https://alt.example.com" } }),
  );
  assert.equal(altOrigin.status, 401);
  assert.deepEqual(await bodyOf(altOrigin), { error: "Unauthorized" });
});

test("a mutation with NO Origin and NO Referer → 403 'missing origin', even with a valid session", async () => {
  const { token } = await mintSession();
  const res = await proxy(
    req("/api/requests", { method: "POST", headers: asCookie(token) }),
  );
  assert.equal(res.status, 403);
  assert.deepEqual(await bodyOf(res), { error: "Forbidden — missing origin" });
});

test("Referer is the Origin fallback: trusted referer passes, cross-site referer 403s, malformed referer counts as missing", async () => {
  const { token } = await mintSession();
  const trusted = await proxy(
    req("/api/requests", {
      method: "POST",
      headers: { referer: `${SELF}/requests`, ...asCookie(token) },
    }),
  );
  assertPassedThrough(trusted, "a same-origin Referer must satisfy the check");

  const evil = await proxy(
    req("/api/requests", {
      method: "POST",
      headers: { referer: `${EVIL}/attack.html`, ...asCookie(token) },
    }),
  );
  assert.equal(evil.status, 403);
  assert.deepEqual(await bodyOf(evil), { error: "Forbidden" });

  const malformed = await proxy(
    req("/api/requests", {
      method: "POST",
      headers: { referer: "not a url", ...asCookie(token) },
    }),
  );
  assert.equal(malformed.status, 403);
  assert.deepEqual(await bodyOf(malformed), { error: "Forbidden — missing origin" });
});

test("GET is never CSRF-checked: a cross-site Origin on a read passes straight through", async () => {
  const { token } = await mintSession();
  const res = await proxy(
    req("/api/requests", { headers: { origin: EVIL, ...asCookie(token) } }),
  );
  assertPassedThrough(res);
});

test("bearer PRESENCE skips CSRF but never auth: a garbage bearer + cross-site Origin → 401, not 403; a valid bearer → 200", async () => {
  // Guardrail 6b: the skip signal is the CORS-soundness of the custom header
  // (a cross-origin page can't attach Authorization to a credentialed
  // request), NOT the token's validity — so a garbage bearer skips the Origin
  // check and then fails authentication.
  const garbage = await proxy(
    req("/api/requests", {
      method: "POST",
      headers: { origin: EVIL, authorization: "Bearer definitely-not-a-jwt" },
    }),
  );
  assert.equal(garbage.status, 401, "the CSRF skip must not become an auth bypass");
  assert.deepEqual(await bodyOf(garbage), { error: "Unauthorized" });

  const { token } = await mintSession();
  const valid = await proxy(
    req("/api/requests", { method: "POST", headers: { origin: EVIL, ...asBearer(token) } }),
  );
  assertPassedThrough(valid, "a valid bearer mutation needs no acceptable Origin");
});

test("X-Summonarr-Client presence skips CSRF for a cookie session, and the native no-Origin sign-in POST passes", async () => {
  // A native webview/hybrid request rides the cookie but tags itself with the
  // custom header — CORS-preflight-protected, so no forged-cookie CSRF risk.
  const { token } = await mintSession();
  const tagged = await proxy(
    req("/api/requests", {
      method: "POST",
      headers: { origin: EVIL, "x-summonarr-client": "ios; build=42; api=1", ...asCookie(token) },
    }),
  );
  assertPassedThrough(tagged, "the native tag must skip the Origin check; the cookie still authenticates");

  // The native sign-in flow: no Origin header at all, no session yet — the
  // native tag is what lets the POST reach the (public) sign-in route.
  const signIn = await proxy(
    req("/api/auth/sign-in", {
      method: "POST",
      headers: { "x-summonarr-client": "ios; build=42; api=1" },
    }),
  );
  assertPassedThrough(signIn, "the tagged anonymous sign-in POST must pass");
});

test("browser sign-in is Origin-checked even though the path is public (login-CSRF defense)", async () => {
  const res = await proxy(
    req("/api/auth/sign-in", { method: "POST", headers: { origin: EVIL } }),
  );
  assert.equal(res.status, 403);
  assert.deepEqual(await bodyOf(res), { error: "Forbidden" });
});

test("own-auth routes are CSRF-exempt: webhooks, sync, cron, oidc-callback, and interactions accept cross-origin POSTs", async () => {
  // These callers (Radarr/Sonarr, external cron, the IdP redirect, Discord)
  // are not browsers and authenticate inside their handlers (webhook secret,
  // CRON_SECRET, OIDC state, Ed25519) — the proxy must not demand an Origin.
  for (const path of [
    "/api/webhooks/radarr",
    "/api/sync",
    "/api/sync/plex",
    "/api/cron/warm-activity",
    "/api/auth/oidc/callback",
    "/api/interactions",
  ]) {
    const res = await proxy(req(path, { method: "POST", headers: { origin: EVIL } }));
    assertPassedThrough(res, `${path} must be exempt from the Origin check`);
  }
});

// ── public paths and unauthenticated gating ─────────────────────────────────

test("public paths serve anonymously, stamped with the coarse-integer X-Summonarr-Api (guardrail 25)", async () => {
  // /.well-known/ carries RFC 9116 security.txt (public/.well-known/) — its only
  // audience is anonymous, so a login redirect made it unreachable everywhere
  // it was meant to be read.
  for (const path of ["/login", "/register", "/api/config/compat", "/api/health", "/.well-known/security.txt"]) {
    const res = await proxy(req(path));
    assertPassedThrough(res, `${path} must be public`);
    assert.equal(
      res.headers.get("x-summonarr-api"),
      String(API_VERSION),
      "clients learn the contract version passively from any pass-through",
    );
  }
  assert.equal(dbReads, 0, "anonymous public requests must not touch the DB");
});

test("an unauthenticated protected PAGE → 302 to /login with callbackUrl, session cookies cleared", async () => {
  const res = await proxy(req("/movies"));
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), `${SELF}/login?callbackUrl=%2Fmovies`);
  const cleared = setCookies(res);
  assert.ok(
    cleared.some((c) => c.startsWith(`${COOKIE}=;`) && c.includes("Max-Age=0")),
    "the (possibly garbage) session cookie must be cleared on the way to login",
  );
  assert.ok(
    cleared.some((c) => c.startsWith("__Host-summonarr-session=;")),
    "the secure-context cookie variant is cleared too (AUTH_URL flips between deploys)",
  );

  // The full request path rides along so login can bounce back.
  const deep = await proxy(req("/requests/123"));
  assert.equal(deep.headers.get("location"), `${SELF}/login?callbackUrl=%2Frequests%2F123`);

  // …and so does the QUERY: a shared `/movies?genre=28&sort=rating` link must
  // land on the filtered page after sign-in, not on bare /movies. The login form
  // validates the value with safeInternalPath, which keeps a query it is given.
  const filtered = await proxy(req("/movies?genre=28&sort=rating"));
  assert.equal(
    filtered.headers.get("location"),
    `${SELF}/login?callbackUrl=${encodeURIComponent("/movies?genre=28&sort=rating")}`,
  );
});

test("a bare host:port AUTH_TRUSTED_ORIGIN entry is SKIPPED — it never trusts `Origin: null`, and the intended host is not trusted either", async () => {
  // `new URL("summonarr.local:3001").origin === "null"`; the old try/catch
  // reader added that literal to the allowlist, so a sandboxed-iframe /
  // cross-origin-redirected POST (Origin: null) passed CSRF while the operator's
  // LAN host still 403'd with no boot warning.
  const { token } = await mintSession();
  const nullOrigin = await proxyBareOrigin(
    req("/api/requests", { method: "POST", headers: { origin: "null", ...asCookie(token) } }),
  );
  assert.equal(nullOrigin.status, 403, "Origin: null must never be trusted");
  assert.deepEqual(await bodyOf(nullOrigin), { error: "Forbidden" });

  const intendedHost = await proxyBareOrigin(
    req("/api/requests", { method: "POST", headers: { origin: "http://summonarr.local:3001", ...asCookie(token) } }),
  );
  assert.equal(intendedHost.status, 403, "the scheme-less entry is skipped, not guessed at — instrumentation warns at boot");

  // The well-formed sibling entry on the same list still works.
  const alt = await proxyBareOrigin(
    req("/api/requests", { method: "POST", headers: { origin: "https://alt.example.com" } }),
  );
  assert.equal(alt.status, 401, "a real origin on the same list passes CSRF and reaches the auth gate");
});

test("an unauthenticated protected API → machine-readable 401 JSON, never an HTML login redirect", async () => {
  const res = await proxy(req("/api/requests"));
  assert.equal(res.status, 401);
  assert.deepEqual(await bodyOf(res), { error: "Unauthorized" });
});

test("the iCal feed is public (calendar apps send no cookie) — and ONLY the feed subtree is", async () => {
  const feed = await proxy(req("/api/calendar/feed/abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG.ics"));
  assertPassedThrough(feed, "GET /api/calendar/feed/<token>.ics must reach its token-authed handler anonymously");
  // Its management route stays session-gated.
  const manage = await proxy(req("/api/profile/calendar"));
  assert.equal(manage.status, 401);
  const sibling = await proxy(req("/api/calendar/other"));
  assert.equal(sibling.status, 401, "only /api/calendar/feed/ is exempt, not the whole /api/calendar tree");
  assert.equal(dbReads, 0, "the anonymous feed pass-through does not touch the DB in the proxy");
});

// ── session validation and the sliding refresh (guardrail 6b) ───────────────

test("a valid cookie session passes and the slid session JWT rides back on Set-Cookie", async () => {
  const { userId, token } = await mintSession();
  const res = await proxy(req("/movies", { headers: asCookie(token) }));
  assertPassedThrough(res);

  const setCookie = res.headers.get("set-cookie");
  assert.ok(setCookie, "the DB-checked verify re-signs; the fresh JWT must ride back");
  assert.ok(setCookie.startsWith(`${COOKIE}=`));
  assert.ok(setCookie.includes("HttpOnly"), "the refreshed cookie must stay HttpOnly");
  const refreshed = setCookie.slice(COOKIE.length + 1).split(";")[0];
  assert.notEqual(refreshed, token, "the threaded token must be the re-signed one");
  const claims = await verifySessionJwt(refreshed);
  assert.ok(claims, "the threaded token must be a genuine signed session JWT");
  assert.equal(claims.id, userId);
});

test("a valid bearer session passes with NO Set-Cookie — native clients ride their fixed-lifetime token", async () => {
  const { token } = await mintSession();
  const res = await proxy(req("/movies", { headers: asBearer(token) }));
  assertPassedThrough(res);
  assert.equal(
    res.headers.get("set-cookie"),
    null,
    "a bearer client can't read Set-Cookie — the slid token must be withheld (guardrail 6b)",
  );
});

test("the refreshed JWT is forwarded to the app on the Authorization header — server-internal only, still no Set-Cookie", async () => {
  // The cookie transport has always been rewritten on the forwarded request
  // (so the downstream verifier sees the token THIS pass just re-signed);
  // bearer was not, which is what made a native request pay the full
  // DB-checked verify twice. The rewrite is on the request the ROUTE sees —
  // the client is handed nothing, so guardrail 6b's "no refresh for bearer
  // clients" is intact: it keeps presenting the token it got at sign-in.
  const { userId, sessionId, token } = await mintSession();
  const res = await proxy(req("/api/requests", { headers: asBearer(token) }));
  assertPassedThrough(res);

  const forwarded = res.headers.get("x-middleware-request-authorization");
  assert.ok(forwarded, "a bearer request must forward an Authorization header to the app");
  assert.ok(
    forwarded.startsWith("Bearer "),
    "the forwarded credential must stay a well-formed Bearer header",
  );
  const rewritten = forwarded.slice("Bearer ".length);
  assert.notEqual(rewritten, token, "the forwarded token must be the re-signed one");

  const claims = await verifySessionJwt(rewritten);
  assert.ok(claims, "the forwarded token must be a genuine signed session JWT");
  assert.equal(claims.id, userId, "same principal — this is a re-sign, not a new identity");
  assert.equal(claims.sessionId, sessionId);
  const dbCheckedAt = (claims as { dbCheckedAt?: number }).dbCheckedAt;
  assert.ok(
    typeof dbCheckedAt === "number",
    "the whole point: the forwarded token carries the dbCheckedAt this pass stamped",
  );
  assert.ok(
    Math.abs(dbCheckedAt - Math.floor(Date.now() / 1000)) <= 2,
    "dbCheckedAt must be 'now', not a stale value carried over",
  );

  assert.equal(
    res.headers.get("set-cookie"),
    null,
    "the rewrite must never become a client-visible token handoff (guardrail 6b)",
  );
  // Nothing else about the request may be disturbed by the rewrite — the CSP
  // nonce the app reads off the same forwarded headers still propagates.
  assert.ok(
    res.headers.get("x-middleware-request-x-nonce"),
    "the nonce header must survive the authorization rewrite",
  );
});

test("forwarding the refreshed bearer token HALVES the per-request session DB cost — the downstream verify takes the fast path", async () => {
  // An /api/* request is session-verified twice: proxy(), then
  // authenticateRequest inside the route wrapper. Both read the credential off
  // the forwarded request, so whichever token is on it decides whether the
  // second pass repeats the whole DB-checked slow path.
  const { token } = await mintSession();

  dbReads = 0;
  const res = await proxy(req("/api/requests", { headers: asBearer(token) }));
  assertPassedThrough(res);
  const proxyReads = dbReads;
  assert.ok(proxyReads > 0, "the proxy pass must be the DB-checked one");

  dbReads = 0;
  const downstream = await withAuth(okHandler)(
    forwardedRequest(res, "/api/requests"),
    undefined,
  );
  assert.equal(downstream.status, 200);
  assert.equal(
    dbReads,
    0,
    "the forwarded token's dbCheckedAt must carry the second verify onto the fast path",
  );

  // The control that makes the pin mean something: the token the CLIENT sent
  // carries no dbCheckedAt (it is stamped only by a re-sign, and a bearer
  // client is never handed one), so without the rewrite the route re-runs the
  // full slow path — the doubled cost this forwarding removes.
  dbReads = 0;
  const unforwarded = await withAuth(okHandler)(
    req("/api/requests", { headers: asBearer(token) }),
    undefined,
  );
  assert.equal(unforwarded.status, 200);
  assert.equal(
    dbReads,
    proxyReads,
    "the client's own token can never take the fast path — that is the cost being halved",
  );
});

test("the cookie transport keeps its own rewrite: the forwarded cookie carries the refreshed token, and its downstream verify is free too", async () => {
  // The bearer branch must not have displaced the cookie branch — both
  // transports hand the downstream verifier the re-signed token, each on the
  // header that transport actually uses.
  const { userId, token } = await mintSession();
  const res = await proxy(req("/api/requests", { headers: asCookie(token) }));
  assertPassedThrough(res);

  const forwardedCookie = res.headers.get("x-middleware-request-cookie");
  assert.ok(forwardedCookie, "a cookie request must forward a Cookie header to the app");
  assert.ok(forwardedCookie.startsWith(`${COOKIE}=`));
  const rewritten = forwardedCookie.slice(COOKIE.length + 1).split(";")[0];
  assert.notEqual(rewritten, token);
  assert.equal((await verifySessionJwt(rewritten))?.id, userId);
  assert.equal(
    res.headers.get("x-middleware-request-authorization"),
    null,
    "a cookie request must not grow an Authorization header",
  );

  dbReads = 0;
  const downstream = await withAuth(okHandler)(
    forwardedRequest(res, "/api/requests"),
    undefined,
  );
  assert.equal(downstream.status, 200);
  assert.equal(dbReads, 0, "the refreshed cookie must ride the fast path downstream");
});

test("the slide happens on public paths too: /login with a live cookie still refreshes", async () => {
  // The session is resolved (and re-signed) before the public-path check, so a
  // signed-in user browsing a public page still gets a fresh cookie. The re-sign
  // keeps the original sign-in deadline (guardrail 6c) — it never extends it.
  const { token } = await mintSession();
  const res = await proxy(req("/login", { headers: asCookie(token) }));
  assertPassedThrough(res);
  const setCookie = res.headers.get("set-cookie");
  assert.ok(setCookie?.startsWith(`${COOKIE}=`));
});

test("an expired session token → 401 on APIs and a login redirect on pages, with zero DB reads", async () => {
  // iat two hours ago with a one-hour lifetime: exp is an hour in the past.
  const { token } = await mintSession({ iatOffset: -7_200, expiresInSeconds: 3_600 });
  dbReads = 0;
  const api = await proxy(req("/api/requests", { headers: asCookie(token) }));
  assert.equal(api.status, 401);
  const page = await proxy(req("/movies", { headers: asCookie(token) }));
  assert.equal(page.status, 302);
  assert.equal(dbReads, 0, "signature/exp rejection must fail closed without touching the DB");
});

test("a revoked session (AuthSession row deleted) is rejected even though the JWT still verifies — DB-checked, never JWT-only", async () => {
  const { sessionId, token } = await mintSession();
  sessionRows.delete(sessionId); // "log out this device" on any replica
  dbReads = 0;
  const res = await proxy(req("/api/requests", { headers: asCookie(token) }));
  assert.equal(res.status, 401);
  assert.ok(dbReads > 0, "the revocation must have been read from the DB");
});

test("bearer-first: an INVALID bearer + a VALID cookie → 401; the cookie is never consulted", async () => {
  // Guardrail 6b's load-bearing ordering: once an Authorization header parses
  // as Bearer, a forged cookie must not ride the request that the bearer made
  // CSRF-exempt.
  const { token } = await mintSession();
  const res = await proxy(
    req("/api/requests", {
      headers: { authorization: "Bearer not-a-real-jwt", ...asCookie(token) },
    }),
  );
  assert.equal(res.status, 401);
});

// ── the /api/admin/* defense-in-depth backstop ──────────────────────────────

test("a plain USER hitting /api/admin/* gets the JSON 403 backstop; ADMIN passes", async () => {
  const user = await mintSession({ role: "USER" });
  const denied = await proxy(req("/api/admin/users", { headers: asCookie(user.token) }));
  assert.equal(denied.status, 403);
  assert.deepEqual(await bodyOf(denied), { error: "Forbidden" });

  const admin = await mintSession({ role: "ADMIN" });
  const allowed = await proxy(req("/api/admin/users", { headers: asCookie(admin.token) }));
  assertPassedThrough(allowed);
});

test("ISSUE_ADMIN passes the backstop — the per-route wrapper stays the fine-grained ADMIN-vs-ISSUE_ADMIN authority", async () => {
  // The backstop denies only principals with NO admin-surface access at all;
  // it must never wrongly deny a privileged caller (guardrail 6a).
  const { token } = await mintSession({ role: "ISSUE_ADMIN" });
  const res = await proxy(req("/api/admin/users", { headers: asCookie(token) }));
  assertPassedThrough(res);
});

test("a USER granted a MANAGE_* bit passes the backstop (management bits honored, not just role labels)", async () => {
  const { token } = await mintSession({
    role: "USER",
    permissions: String(Permission.MANAGE_ISSUES),
  });
  const res = await proxy(req("/api/admin/fix-match/search", { headers: asCookie(token) }));
  assertPassedThrough(res, "a granular grant must reach its per-route guard, not die at the backstop");
});

test("when bearer and cookie are BOTH valid, the bearer identity drives the backstop decision", async () => {
  // bearer = plain USER, cookie = ADMIN. If the cookie could win, this would
  // pass — the 403 proves bearer-first resolution feeds the role checks.
  const bearerUser = await mintSession({ role: "USER" });
  const cookieAdmin = await mintSession({ role: "ADMIN" });
  const res = await proxy(
    req("/api/admin/users", {
      headers: { ...asBearer(bearerUser.token), ...asCookie(cookieAdmin.token) },
    }),
  );
  assert.equal(res.status, 403);
  assert.deepEqual(await bodyOf(res), { error: "Forbidden" });
});

// ── the /api/settings backstop: role ADMIN exactly, mirroring withAdmin ──────

test("PIN: /api/settings and /api/settings/* answer the JSON 403 to every non-ADMIN role — a plain USER, ISSUE_ADMIN, a USER with EVERY management bit, a USER with the ADMIN bit; the ADMIN role passes", async () => {
  // Every settings route is withAdmin, which is hasRole on the role LABEL, so
  // this backstop can be exact where the /api/admin/* one cannot. The ADMIN BIT
  // alone is refused on purpose: withAdmin does not honour it either, and the
  // two layers must agree about who may reach a settings route (guardrail 6a).
  const refused: Array<[string, { token: string }]> = [
    ["a plain USER", await mintSession({ role: "USER" })],
    ["ISSUE_ADMIN", await mintSession({ role: "ISSUE_ADMIN" })],
    [
      "a USER holding every MANAGE_* bit",
      await mintSession({
        role: "USER",
        permissions: String(Permission.MANAGE_USERS | Permission.MANAGE_REQUESTS | Permission.MANAGE_ISSUES),
      }),
    ],
    ["a USER holding the ADMIN bit but not the role", await mintSession({ role: "USER", permissions: String(Permission.ADMIN) })],
  ];
  for (const [who, { token }] of refused) {
    for (const path of ["/api/settings", "/api/settings/plex", "/api/settings/webhook-urls"]) {
      const res = await proxy(req(path, { headers: asCookie(token) }));
      assert.equal(res.status, 403, `${who} on ${path} must be refused by the backstop`);
      assert.deepEqual(await bodyOf(res), { error: "Forbidden" });
    }
  }

  const admin = await mintSession({ role: "ADMIN" });
  for (const path of ["/api/settings", "/api/settings/plex"]) {
    assertPassedThrough(await proxy(req(path, { headers: asCookie(admin.token) })), `the ADMIN role must reach ${path}`);
  }
});

test("the settings backstop covers mutations, after CSRF: a same-origin PATCH from a MANAGE_* delegate is 403, from an ADMIN it passes", async () => {
  const delegate = await mintSession({ role: "USER", permissions: String(Permission.MANAGE_REQUESTS) });
  const denied = await proxy(
    req("/api/settings", { method: "PATCH", headers: { origin: SELF, ...asCookie(delegate.token) } }),
  );
  assert.equal(denied.status, 403);
  assert.deepEqual(await bodyOf(denied), { error: "Forbidden" });

  const admin = await mintSession({ role: "ADMIN" });
  assertPassedThrough(
    await proxy(req("/api/settings", { method: "PATCH", headers: { origin: SELF, ...asCookie(admin.token) } })),
  );
});

test("the settings backstop is anchored: the same delegate still passes the delegate-admitting /api/admin/* backstop, and a sibling prefix is not caught", async () => {
  const delegate = await mintSession({ role: "USER", permissions: String(Permission.MANAGE_REQUESTS) });
  assertPassedThrough(
    await proxy(req("/api/admin/requests", { headers: asCookie(delegate.token) })),
    "stricter on /api/settings must not leak into /api/admin/*, whose per-route guards admit delegates",
  );
  assertPassedThrough(
    await proxy(req("/api/settingsx/anything", { headers: asCookie(delegate.token) })),
    "the match is the bare route or its subtree, never a prefix of the letters",
  );
});

// ── the /admin page gate ────────────────────────────────────────────────────

test("a USER on /admin pages is 307-redirected to the app root; the path match is case-insensitive", async () => {
  const { token } = await mintSession({ role: "USER" });
  const res = await proxy(req("/admin", { headers: asCookie(token) }));
  assert.equal(res.status, 307);
  assert.equal(res.headers.get("location"), `${SELF}/`);

  // /Admin must not slip past a case-sensitive prefix match.
  const mixedCase = await proxy(req("/Admin/users", { headers: asCookie(token) }));
  assert.equal(mixedCase.status, 307);
  assert.equal(mixedCase.headers.get("location"), `${SELF}/`);
});

test("the /admin page matrix honors granular bits: ISSUE_ADMIN reaches /admin/issues but not /admin/users; ADMIN reaches everything", async () => {
  const issueAdmin = await mintSession({ role: "ISSUE_ADMIN" });
  const issues = await proxy(req("/admin/issues", { headers: asCookie(issueAdmin.token) }));
  assertPassedThrough(issues, "the MANAGE_ISSUES preset must open /admin/issues");

  const users = await proxy(req("/admin/users", { headers: asCookie(issueAdmin.token) }));
  assert.equal(users.status, 307, "no MANAGE_USERS bit ⇒ /admin/users redirects");
  assert.equal(users.headers.get("location"), `${SELF}/`);

  const admin = await mintSession({ role: "ADMIN" });
  const full = await proxy(req("/admin/users", { headers: asCookie(admin.token) }));
  assertPassedThrough(full);
});

// ── no UA fingerprint; the transport binding (guardrail 6h) ─────────────────

test("the UA fingerprint is NOT enforced (guardrail 6h): a fingerprinted cookie session passes from a different browser family", async () => {
  // The client writes the User-Agent, so the old comparison stopped no replay —
  // it only bounced real users whose browser changed its UA.
  const bound = await mintSession({ uaFingerprint: "chrome:windows:desktop" });
  assertPassedThrough(
    await proxy(req("/movies", { headers: { ...asCookie(bound.token), "user-agent": FIREFOX_MAC_UA } })),
    "a page render must not be bounced over the User-Agent",
  );
  assertPassedThrough(
    await proxy(req("/api/requests", { headers: { ...asCookie(bound.token), "user-agent": FIREFOX_MAC_UA } })),
    "nor an API call",
  );
});

test("a COOKIE-bound token replayed as a bearer is no session (guardrail 6h): 401, and it can't skip the CSRF Origin check either", async () => {
  const browser = await mintSession({ transport: "cookie" });
  assertPassedThrough(await proxy(req("/api/requests", { headers: asCookie(browser.token) })));
  dbReads = 0;
  const replayed = await proxy(req("/api/requests", { headers: { ...asBearer(browser.token), "user-agent": FIREFOX_MAC_UA } }));
  assert.equal(replayed.status, 401);
  assert.equal(dbReads, 0, "the binding is a claim check — refused before any DB read");
  // A mutation that would have ridden the bearer CSRF skip: still 401, never 200.
  const mutation = await proxy(req("/api/requests", { method: "POST", headers: asBearer(browser.token) }));
  assert.equal(mutation.status, 401);
});

test("a BEARER-bound (native) token planted as a cookie is no session (guardrail 6h): login redirect, cookies cleared", async () => {
  const native = await mintSession({ transport: "bearer" });
  assertPassedThrough(await proxy(req("/movies", { headers: asBearer(native.token) })));
  const planted = await proxy(req("/movies", { headers: asCookie(native.token) }));
  assert.equal(planted.status, 302);
  assert.ok(planted.headers.get("location")?.startsWith(`${SELF}/login`));
  assert.ok(setCookies(planted).some((c) => c.startsWith(`${COOKIE}=;`)), "the planted cookie is cleared");
  assert.equal((await proxy(req("/api/requests", { headers: asCookie(native.token) }))).status, 401);
});

test("a pass-through carrying a refreshed session Set-Cookie is private, no-store; a bearer pass-through gets no such stamp", async () => {
  // Page renders included — next.config.ts's /api/* header rule doesn't reach
  // them, and Next keeps a Cache-Control the proxy already set.
  const { token } = await mintSession();
  const page = await proxy(req("/movies", { headers: asCookie(token) }));
  assertPassedThrough(page);
  assert.ok(setCookies(page).some((c) => c.startsWith(`${COOKIE}=`) && !c.startsWith(`${COOKIE}=;`)));
  assert.equal(page.headers.get("cache-control"), "private, no-store");
  const bearer = await proxy(req("/movies", { headers: asBearer(token) }));
  assertPassedThrough(bearer);
  assert.equal(bearer.headers.get("cache-control"), null);
});

// ── CSP nonce stamping ──────────────────────────────────────────────────────

test("the CSP nonce is stamped on the response AND propagated to the request the app sees, and is unique per request", async () => {
  const res = await proxy(req("/login"));
  assertPassedThrough(res);
  const csp = res.headers.get("content-security-policy");
  assert.ok(csp, "every pass-through must carry the CSP");
  assert.ok(csp.includes("default-src 'self'"));
  assert.ok(csp.includes("frame-ancestors 'none'"));
  assert.ok(csp.includes("object-src 'none'"));

  const nonceMatch = /'nonce-([A-Za-z0-9+/=]+)'/.exec(csp);
  assert.ok(nonceMatch, "script-src must carry a per-request nonce");
  const nonce = nonceMatch[1];
  assert.ok(
    csp.includes(`script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`),
    "the nonce must gate script-src alongside strict-dynamic",
  );
  // The nonce is base64(randomUUID()) — decode and check the UUID shape so a
  // regression to a static/predictable nonce can't slip through as "present".
  const decoded = Buffer.from(nonce, "base64").toString("utf8");
  assert.match(decoded, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

  // Server components read the nonce (and CSP) off the REQUEST headers, which
  // NextResponse.next() encodes as x-middleware-request-*.
  assert.equal(res.headers.get("x-middleware-request-x-nonce"), nonce);
  assert.equal(res.headers.get("x-middleware-request-content-security-policy"), csp);

  const res2 = await proxy(req("/login"));
  const nonce2 = /'nonce-([A-Za-z0-9+/=]+)'/.exec(
    res2.headers.get("content-security-policy") ?? "",
  )?.[1];
  assert.ok(nonce2);
  assert.notEqual(nonce2, nonce, "the nonce must be fresh per request, never static");
});

test("'unsafe-eval' is granted ONLY under NODE_ENV=development", async () => {
  // React's dev build evals to reconstruct server-side error stacks, so
  // `next dev` needs the carve-out (Next's CSP guide documents it). Production
  // must NEVER get it: 'unsafe-eval' makes any string reaching eval()/new
  // Function() executable, which is most of what nonce + 'strict-dynamic'
  // buys. proxy() reads NODE_ENV per request, so both directions are pinnable
  // in-process. Both assertions matter — dropping either turns this into a
  // one-sided pin that a hardcoded constant would satisfy.
  const env = process.env as Record<string, string | undefined>;
  const original = env.NODE_ENV;
  const cspFor = async (value: string | undefined) => {
    if (value === undefined) delete env.NODE_ENV;
    else env.NODE_ENV = value;
    const res = await proxy(req("/login"));
    assertPassedThrough(res);
    return res.headers.get("content-security-policy") ?? "";
  };
  try {
    assert.match(
      await cspFor("development"),
      /script-src 'self' 'nonce-[^']+' 'strict-dynamic' 'unsafe-eval'/,
      "next dev must carry 'unsafe-eval', appended after 'strict-dynamic'",
    );
    for (const value of ["production", "test", undefined]) {
      const csp = await cspFor(value);
      assert.ok(
        !csp.includes("unsafe-eval"),
        `NODE_ENV=${String(value)} must never grant 'unsafe-eval' (got: ${csp})`,
      );
      assert.ok(
        /script-src 'self' 'nonce-[^']+' 'strict-dynamic'/.test(csp),
        "the nonce + strict-dynamic policy stays intact outside development",
      );
    }
  } finally {
    if (original === undefined) delete env.NODE_ENV;
    else env.NODE_ENV = original;
  }
});

// ── BASE_PATH interplay ─────────────────────────────────────────────────────

test("BASE_PATH prefixes both the login redirect and the admin-denial redirect", async () => {
  process.env.BASE_PATH = "/summonarr";
  try {
    const unauth = await proxy(req("/movies"));
    assert.equal(unauth.status, 302);
    assert.equal(
      unauth.headers.get("location"),
      `${SELF}/summonarr/login?callbackUrl=%2Fmovies`,
    );

    const { token } = await mintSession({ role: "USER" });
    const denied = await proxy(req("/admin", { headers: asCookie(token) }));
    assert.equal(denied.status, 307);
    assert.equal(denied.headers.get("location"), `${SELF}/summonarr/`);
  } finally {
    delete process.env.BASE_PATH;
  }
});

// ── CSRF trusted-origin fallback when no env origins are configured ─────────

test("with no configured origins, the request's own origin is the only CSRF-trusted one; configured env origins stay authoritative", async () => {
  // The ?self-origin instance loaded with AUTH_URL/AUTH_TRUSTED_ORIGIN unset:
  // buildTrustedOrigins falls back to the request's own origin, so a
  // misconfigured deployment still rejects cross-site mutations. A LAN origin
  // outside the main instance's env allowlist keeps this DISTINGUISHING: the
  // fallback trusts it, the env-configured instance must not.
  const LAN = "http://192.168.1.9:3000";
  const lanPost = (): Req =>
    new NextRequest(`${LAN}/api/requests`, {
      method: "POST",
      headers: { origin: LAN },
    });

  const fallback = await proxySelfOrigin(lanPost());
  assert.equal(fallback.status, 401, "own-origin passes the fallback CSRF check, then hits the auth gate");
  assert.deepEqual(await bodyOf(fallback), { error: "Unauthorized" });

  const crossOrigin = await proxySelfOrigin(
    new NextRequest(`${LAN}/api/requests`, { method: "POST", headers: { origin: EVIL } }),
  );
  assert.equal(crossOrigin.status, 403);
  assert.deepEqual(await bodyOf(crossOrigin), { error: "Forbidden" });

  // With env origins CONFIGURED (the main instance), the self-origin fallback
  // never applies — the same own-origin LAN mutation is refused.
  const envAuthoritative = await proxy(lanPost());
  assert.equal(envAuthoritative.status, 403, "configured AUTH_URL origins are the whole allowlist");
  assert.deepEqual(await bodyOf(envAuthoritative), { error: "Forbidden" });
});

// ── privilege change on a BEARER session: no rotation ───────────────────────
//
// The proxy can hand a COOKIE client its rotated replacement (Set-Cookie), but a
// bearer client is never given a new token (guardrail 6b). Rotating its session
// renamed the AuthSession row, so the iOS app's NEXT request was a 401 — every
// device, after any role or permission edit.
test("a bearer request after a role change passes WITHOUT rotating, and the app's token works on its next request", async () => {
  const { userId, sessionId, token } = await mintSession({ role: "USER" });
  const u = usersById.get(userId);
  assert.ok(u);
  u.role = "ISSUE_ADMIN";
  const first = await proxy(req("/api/requests", { headers: asBearer(token) }));
  assertPassedThrough(first);
  assert.ok(sessionRows.has(sessionId), "the native session's row must not be renamed");
  const second = await proxy(req("/api/requests", { headers: asBearer(token) }));
  assertPassedThrough(second, "the app's original token must still pass the proxy");
});

// ── privilege change on a COOKIE session whose same request is refused ──────
//
// Losing a permission both rotates the session and makes the admin gate refuse.
// The refusal has to carry the replacement cookie, or the browser is left with
// a dead one: signed out instead of demoted.
test("a refusal in the pass that rotated a cookie session still delivers the rotated cookie (403 and redirect-home), never to a bearer", async () => {
  const cases = [
    { path: "/api/admin/users", status: 403 },
    { path: "/admin/users", status: 307 },
  ];
  for (const { path, status } of cases) {
    const { userId, sessionId, token } = await mintSession({ role: "ADMIN", transport: "cookie" });
    const u = usersById.get(userId);
    assert.ok(u);
    u.role = "USER"; // demoted since the cookie was signed
    const refused = await proxy(req(path, { headers: asCookie(token) }));
    assert.equal(refused.status, status, path);
    assert.ok(!sessionRows.has(sessionId), "precondition: the session was rotated");
    const cookie = setCookies(refused).find((c) => c.startsWith(`${COOKIE}=`) && !c.includes("Max-Age=0"));
    assert.ok(cookie, `${path}: the refusal must carry the rotated cookie`);
    assert.equal(refused.headers.get("cache-control"), "private, no-store", path);
    // The browser's next request, with the cookie it was just handed, is still signed in.
    const rotated = cookie.slice(COOKIE.length + 1).split(";")[0];
    assertPassedThrough(await proxy(req("/api/requests", { headers: asCookie(rotated) })), path);
  }

  const native = await mintSession({ role: "ADMIN", transport: "bearer" });
  const nu = usersById.get(native.userId);
  assert.ok(nu);
  nu.role = "USER";
  const bearer = await proxy(req("/api/admin/users", { headers: asBearer(native.token) }));
  assert.equal(bearer.status, 403);
  assert.deepEqual(setCookies(bearer), [], "a bearer client is never handed a token (guardrail 6b)");
  assert.equal(bearer.headers.get("cache-control"), null);
});

// ── AUTH_URL that doesn't parse ─────────────────────────────────────────────

test("a blank or scheme-less AUTH_URL never 500s a redirect: the login and admin-denial redirects fall back to the request's origin", async () => {
  const saved = process.env.AUTH_URL;
  try {
    for (const bad of ["", "   ", "summonarr.example.com:3001"]) {
      process.env.AUTH_URL = bad;
      const unauth = await proxy(req("/movies"));
      assert.equal(unauth.status, 302, `AUTH_URL=${JSON.stringify(bad)}`);
      assert.equal(unauth.headers.get("location"), `${SELF}/login?callbackUrl=%2Fmovies`);

      const { token } = await mintSession({ role: "USER" }); // no MANAGE_* bits
      const denied = await proxy(req("/admin", { headers: asBearer(token) }));
      assert.equal(denied.status, 307);
      assert.equal(denied.headers.get("location"), `${SELF}/`);
    }
    // A usable AUTH_URL still wins over the request's own origin.
    process.env.AUTH_URL = "https://requests.example.com";
    const viaAuthUrl = await proxy(req("/movies"));
    assert.equal(viaAuthUrl.headers.get("location"), "https://requests.example.com/login?callbackUrl=%2Fmovies");
  } finally {
    process.env.AUTH_URL = saved;
  }
});

// ── the login redirect never deletes a cookie it can't prove is junk ────────

test("a page request carrying the PRE-rotation cookie after a privilege change → login redirect WITHOUT clearing the (rotated) cookie", async () => {
  const { userId, sessionId, token } = await mintSession({ role: "USER", transport: "cookie" });
  usersById.get(userId)!.role = "ISSUE_ADMIN"; // promoted in another tab
  // This pass rotates the session (renames the row) and hands back a new cookie.
  const rotating = await proxy(req("/movies", { headers: asCookie(token) }));
  assertPassedThrough(rotating);
  assert.ok(!sessionRows.has(sessionId), "precondition: the session was rotated");
  assert.ok(setCookies(rotating).some((c) => c.startsWith(`${COOKIE}=`) && !c.includes("Max-Age=0")));

  // A prefetch or second tab that sent the OLD cookie lands after the rotation.
  const stale = await proxy(req("/movies", { headers: asCookie(token) }));
  assert.equal(stale.status, 302);
  assert.equal(stale.headers.get("location"), `${SELF}/login?callbackUrl=%2Fmovies`);
  assert.deepEqual(
    setCookies(stale).filter((c) => c.includes("Max-Age=0")),
    [],
    "Max-Age=0 here would delete the rotated cookie the browser now holds",
  );

  // A forged token is still cleared (the junk case the redirect exists for).
  const forged = await proxy(req("/movies", { headers: asCookie(`${token.slice(0, -4)}AAAA`) }));
  assert.ok(setCookies(forged).some((c) => c.startsWith(`${COOKIE}=;`) && c.includes("Max-Age=0")));
});

// ── a database outage during the session check ─────────────────────────────

test("an unreachable database answers 503 on a protected API or page — no 500, no login redirect, no cookie cleared", async () => {
  const { token } = await mintSession();
  dbDown = true;

  const api = await proxy(req("/api/requests", { headers: asCookie(token) }));
  assert.equal(api.status, 503);
  assert.match((await bodyOf(api) as { error: string }).error, /try again/i);
  assert.equal(api.headers.get("retry-after"), "5");
  assert.equal(api.headers.get("x-summonarr-session-unavailable"), "1", "a job poller tells this from its job's own 503");

  const page = await proxy(req("/movies", { headers: asCookie(token) }));
  assert.equal(page.status, 503, "not a redirect to /login: the session may be fine");
  assert.equal(page.headers.get("location"), null);
  assert.deepEqual(setCookies(page), [], "a database blip must never sign anyone out");

  const bearer = await proxy(req("/api/requests", { headers: asBearer(token) }));
  assert.equal(bearer.status, 503);
});

test("an unreachable database still serves public paths, anonymously", async () => {
  const { token } = await mintSession();
  dbDown = true;
  for (const path of ["/login", "/api/health", "/robots.txt"]) {
    const res = await proxy(req(path, { headers: asCookie(token) }));
    assertPassedThrough(res, `${path} must stay reachable during a database outage`);
    assert.deepEqual(setCookies(res), [], "no session was resolved, so none is re-signed");
  }
});

test("the outage is logged once while it lasts, and again once it recurs after the database answered", async () => {
  const warnsAbout = () => warns.filter((w) => w.startsWith("[proxy] the session check failed")).length;
  const { token } = await mintSession();
  // Start from a database that answers (the tests above left an outage logged).
  assertPassedThrough(await proxy(req("/api/requests", { headers: asCookie(token) })));
  const before = warnsAbout();
  dbDown = true;
  for (let i = 0; i < 5; i++) await proxy(req("/api/requests", { headers: asCookie(token) }));
  assert.equal(warnsAbout() - before, 1, "one line per outage, not one per request (guardrail 7b)");
  assert.ok(warns.some((w) => w.includes(DB_DOWN_ERROR)), "the line says what failed");

  dbDown = false;
  assertPassedThrough(await proxy(req("/api/requests", { headers: asCookie(token) })));
  dbDown = true;
  await proxy(req("/api/requests", { headers: asCookie(token) }));
  assert.equal(warnsAbout() - before, 2, "a new outage after recovery is reported again");
});

// ── public pages match whole path segments ──────────────────────────────────

test("a public page covers its own path and subtree only — a look-alike name is NOT public", async () => {
  for (const path of ["/login", "/login/", "/register", "/setup", "/auth/plex/done"]) {
    assertPassedThrough(await proxy(req(path)), `${path} is public`);
  }
  for (const path of ["/login-history", "/registered-devices", "/setup-wizard", "/auth/plexus"]) {
    const res = await proxy(req(path));
    assert.equal(res.status, 302, `${path} merely starts with a public name — it must be gated`);
    assert.ok(res.headers.get("location")?.startsWith(`${SELF}/login?`));
  }
});

// ── the admin rules: permission-based, case-folded ──────────────────────────

test("an ISSUE_ADMIN whose management bits were all cleared is refused at /api/admin/* — exactly as every per-route guard refuses them", async () => {
  // The backstop used to admit the ISSUE_ADMIN role by its LABEL. No route does:
  // they are withAdmin, withIssueAdmin or withPermission, all of which read the
  // role ADMIN or the bits, so the label let a cleared delegate through to
  // nothing but a 403 one layer down.
  const cleared = await mintSession({ role: "ISSUE_ADMIN", permissions: String(Permission.REQUEST) });
  const res = await proxy(req("/api/admin/fix-match/search", { headers: asCookie(cleared.token) }));
  assert.equal(res.status, 403);
  assert.deepEqual(await bodyOf(res), { error: "Forbidden" });

  // The route-level guards agree, so the backstop refuses no one a route admits.
  for (const guard of [withIssueAdmin, withAdmin]) {
    const routed = await guard(okHandler)(req("/api/admin/fix-match/search", { headers: asCookie(cleared.token) }), undefined);
    assert.equal(routed.status, 403);
  }

  // The preset ISSUE_ADMIN (MANAGE_ISSUES from the role) still passes.
  const preset = await mintSession({ role: "ISSUE_ADMIN" });
  assertPassedThrough(await proxy(req("/api/admin/fix-match/search", { headers: asCookie(preset.token) })));
});

test("every admin rule folds case: /API/Settings and /API/Admin/… are refused like their lowercase forms", async () => {
  const delegate = await mintSession({ role: "USER", permissions: String(Permission.MANAGE_REQUESTS) });
  const settings = await proxy(req("/API/Settings", { headers: asCookie(delegate.token) }));
  assert.equal(settings.status, 403, "the settings backstop is not dodged by case");

  const user = await mintSession({ role: "USER" });
  const admin = await proxy(req("/API/Admin/users", { headers: asCookie(user.token) }));
  assert.equal(admin.status, 403, "nor the /api/admin backstop");
  assert.deepEqual(await bodyOf(admin), { error: "Forbidden" });
});

// ── the CSP's connect-src ───────────────────────────────────────────────────

test("connect-src names the OIDC issuer's origin, and an issuer that isn't an http(s) URL is left out — never `null`", async () => {
  const csp = async (p: typeof proxy) => (await p(req("/login"))).headers.get("content-security-policy") ?? "";
  assert.match(await csp(proxyWithOidc), /connect-src 'self' https:\/\/plex\.tv https:\/\/idp\.example\.com;/);
  const bad = await csp(proxyBadOidc);
  assert.match(bad, /connect-src 'self' https:\/\/plex\.tv;/);
  assert.ok(!bad.includes("null"), "a scheme-less issuer must not add the `null` source");
  assert.match(await csp(proxy), /connect-src 'self' https:\/\/plex\.tv;/, "no issuer, no extra source");
});
