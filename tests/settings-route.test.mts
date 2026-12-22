// Route-level unit tests for the admin settings API (src/app/api/settings/route.ts):
// GET (masked read) and PATCH (validated write). This file invokes the exported
// route handlers directly with constructed NextRequests + a REAL signed admin
// session, and pins the exact security contracts the route owns.
//
// ── THE HEADLINE: GUARDRAIL 7a (the bc81802 double-encryption bug) ────────────
// This route is EXACTLY where the `bc81802` regression shipped: a route-level
// pre-encryption of `Setting.value` before the write. The Prisma extension in
// src/lib/prisma.ts is the SOLE encryptor — it encrypts sensitive keys on write
// and decrypts on read, so callers always work in plaintext. A route that
// pre-encrypts produces double-wrapped `enc:v1:<enc:v1:…>` rows: on read the
// extension decrypts once and hands the inner ciphertext to upstream services as
// the API key, which then fails auth. So the load-bearing pin here is: the value
// handed to `tx.setting.upsert` is the RAW PLAINTEXT the admin submitted, NOT an
// `enc:v1:…` string — for a sensitive key (radarrApiKey / jellyfinApiKey / a
// webhook secret) AND a non-sensitive key (both pass through untouched).
//
// With prisma STUBBED (below), the real extension is bypassed entirely, so the
// value reaching the upsert stub IS what the route produced. If the route ever
// pre-encrypts, that value starts with `enc:v1:` and these assertions fail —
// that is the whole point of asserting on the raw upsert arg.
//
// ── Division of labour (owned elsewhere; NOT re-pinned here) ──────────────────
//   - tests/settings-sensitive-keys.test.mts OWNS the SETTINGS_SENSITIVE_KEYS
//     list and tests/setting-key-encryption.test.mts OWNS isSensitiveSettingKey
//     (together: which keys are classified sensitive). Here we
//     pin only the ROUTE's *use* of that classification: sensitive values are
//     masked on GET and pass through as raw plaintext on PATCH.
//   - tests/token-crypto.test.mts OWNS encryptToken/decryptToken (incl. the
//     idempotency guard). We never call them — we assert the route does NOT.
//   - tests/api-auth.test.mts OWNS the withAuth/withAdmin wrapper matrix. Here we
//     spot-check that withAdmin fronts both handlers (401 anon, 403 non-admin).
//   - tests/body-size.test.mts OWNS the readJsonCapped cap logic; we pin only
//     that PATCH routes its body through it (413 over-cap, 400 malformed).
//
// No DB, no network, no DNS: globalThis.prisma is a recording fake seeded BEFORE
// the module graph loads (the admin-routes.test.mts idiom), fetch is scripted per
// test, and the connection-test Radarr/Sonarr URLs are RFC1918 IP literals so
// safeFetchAdminConfigured's SSRF stack short-circuits on isIP with no lookup.
// Admin sessions are REAL jose JWTs over in-memory AuthSession/User rows; claims
// mirror the rows so the privilege-rotation path never fires. Bearer transport
// skips the UA-fingerprint check and the refreshed-token Set-Cookie, keeping responses clean.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32); // prisma.ts pulls in token-crypto at load
process.env.NEXTAUTH_SECRET = "settings-route-test-secret-0123456789abcdef";
process.env.AUTH_URL = "http://localhost:3000"; // unprefixed cookie name + trusted origin
process.env.TRUST_PROXY = "true"; // silence rate-limit's module-load warning

// ── console capture (guardrail 7: warn/error only; no console.log in tests) ───
const warns: string[] = [];
const errors: string[] = [];
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

// ── scripted fetch (connection-test paths only) ──────────────────────────────
type FetchCall = { url: URL; method: string };
const fetchCalls: FetchCall[] = [];
let respond: (url: URL) => Response | Promise<Response> = (url) => {
  throw new Error(`unexpected fetch ${url} — script a responder for this test`);
};
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  fetchCalls.push({ url, method: init?.method ?? "GET" });
  return respond(url);
}) as typeof fetch;

const okJson = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// ── recording fake prisma (seeded on globalThis before the module graph) ─────
// One shared in-memory Setting store: top-level reads (findMany/findUnique) and
// in-tx writes (upsert/deleteMany) all go through it, so a connection-test read
// AFTER the write observes the freshly-written value — exactly like the real DB.
const settings = new Map<string, string>();

// Every tx.setting.upsert arg, in order — THE guardrail-7a surface. `create.value`
// / `update.value` here are whatever the route produced; the assertions demand
// they equal the submitted plaintext (never `enc:v1:…`).
type UpsertArgs = { where: { key: string }; update: { value: string }; create: { key: string; value: string } };
const upsertCalls: UpsertArgs[] = [];
const deleteManyCalls: Array<{ where: { key: string } }> = [];
const upstreamStatusDeletes: string[] = [];
const upstreamEvidenceDeletes: Array<{ source: string; serverInstance: string }> = [];
const auditAttempts: Array<Record<string, unknown>> = [];
const auditRows: Array<Record<string, unknown>> = [];
let auditThrows = false;
const AUDIT_DETAILS_COLUMN = 8000;
// Every top-level setting.findMany key filter, in order. The Discord slash-command
// re-registration task's FIRST step is a findMany over exactly the three
// registration keys, so its presence/absence here pins whether the (fire-and-
// forget) task was launched at all — without seeding a bot token, so it returns
// before safeFetchTrusted would touch DNS.
const findManyKeys: Array<string[] | null> = [];
const DISCORD_REG_KEYS = ["discordBotToken", "discordClientId", "discordGuildId"];
const discordRegistrationReads = () =>
  findManyKeys.filter((k) => k !== null && k.length === 3 && DISCORD_REG_KEYS.every((x) => k.includes(x)));

type DbUser = {
  id: string; role: string; permissions: bigint; name: string | null; email: string | null;
  mediaServer: string | null; notificationEmail: string | null;
  sessionsRevokedAt: Date | null; passwordChangedAt: Date | null; deactivatedAt: Date | null;
};
const usersById = new Map<string, DbUser>();
// Setting rows locked with FOR UPDATE (lockJellyfinUrlInTx), and a hook run at
// the lock — a test commits a "concurrent" save there.
const lockedRows: string[] = [];
let onRowLock: ((key: string) => void) | null = null;
const authSessionsById = new Map<string, { userId: string }>();

function makeTx() {
  return {
    setting: {
      findUnique: async (args: { where: { key: string } }) => {
        const value = settings.get(args.where.key);
        return value === undefined ? null : { key: args.where.key, value };
      },
      upsert: async (args: UpsertArgs) => {
        upsertCalls.push(args);
        // create.value === update.value in this route; store either so a later
        // connection-test findMany sees the written value.
        settings.set(args.where.key, args.create.value);
        return { key: args.where.key, value: args.create.value };
      },
      deleteMany: async (args: { where: { key: string } }) => {
        // A coverage reset drops the slug's upstream watch status; recorded on
        // its own so the stamp-row assertions below count only those.
        if (args.where.key.startsWith("upstreamWatch:status:")) upstreamStatusDeletes.push(args.where.key);
        else deleteManyCalls.push(args);
        settings.delete(args.where.key);
        return { count: 1 };
      },
    },
    upstreamWatchEvidence: {
      deleteMany: async (args: { where: { source: string; serverInstance: string } }) => {
        upstreamEvidenceDeletes.push(args.where);
        return { count: 0 };
      },
    },
    // lockJellyfinUrlInTx: `SELECT "value" … WHERE "key" = $1 FOR UPDATE`.
    $queryRaw: async (query: { sql?: string; values?: unknown[] }) => {
      const key = String(query.values?.[0]);
      lockedRows.push(key);
      onRowLock?.(key);
      const value = settings.get(key);
      return value === undefined ? [] : [{ value }];
    },
    auditLog: {
      create: async (args: { data: Record<string, unknown> }) => {
        auditAttempts.push(args.data);
        if (auditThrows) throw new Error("audit insert exploded (unit test)");
        // AuditLog.details is VarChar(8000): Postgres refuses a longer value
        // (counted in characters), and the insert fails the save's transaction.
        const details = args.data.details;
        if (typeof details === "string" && [...details].length > AUDIT_DETAILS_COLUMN) {
          throw Object.assign(new Error("value too long for type character varying(8000)"), {
            name: "PrismaClientKnownRequestError", code: "P2000",
          });
        }
        auditRows.push(args.data);
        return args.data;
      },
    },
  };
}

const fakePrisma = {
  user: {
    findUnique: async (args: { where: { id: string } }) => {
      const u = usersById.get(args.where.id);
      return u ? { ...u } : null;
    },
    update: async () => ({}),
  },
  authSession: {
    findUnique: async (args: { where: { sessionId: string } }) =>
      authSessionsById.has(args.where.sessionId)
        ? { id: `row-${args.where.sessionId}`, sessionId: args.where.sessionId }
        : null,
    update: async () => ({}), // lastSeenAt fire-and-forget touch
  },
  setting: {
    findMany: async (args?: { where?: { key?: { in?: string[] } } }) => {
      const only = args?.where?.key?.in;
      findManyKeys.push(only ?? null);
      const rows = [...settings.entries()].map(([key, value]) => ({ key, value }));
      return only ? rows.filter((r) => only.includes(r.key)) : rows;
    },
    findUnique: async (args: { where: { key: string } }) => {
      const value = settings.get(args.where.key);
      return value === undefined ? null : { key: args.where.key, value };
    },
    // The post-commit server Id stamp (media-server-identity.ts) writes on the
    // top-level client.
    upsert: async (args: UpsertArgs) => {
      settings.set(args.where.key, args.create.value);
      return { key: args.where.key, value: args.create.value };
    },
  },
  $transaction: async (arg: unknown, _opts?: { timeout?: number }) => {
    if (typeof arg === "function") return (arg as (t: ReturnType<typeof makeTx>) => Promise<unknown>)(makeTx());
    return Promise.all(arg as Promise<unknown>[]);
  },
  // The statistics time zone's database check (databaseKnowsTimeZone): Postgres
  // knows every zone except the ones a test lists here.
  $queryRaw: async (_strings: TemplateStringsArray, ...values: unknown[]) => [
    { known: !zonesUnknownToDb.has(String(values[0]).toLowerCase()) },
  ],
};
const zonesUnknownToDb = new Set<string>();
(globalThis as unknown as { prisma: unknown }).prisma = fakePrisma;

// ── dynamic imports (env + globalThis stubs must precede the module graph) ───
const { NextRequest } = await import("next/server");
const { signSessionJwt } = await import("../src/lib/session-jwt.ts");
const { GET, PATCH } = await import("../src/app/api/settings/route.ts");

type Req = InstanceType<typeof NextRequest>;
const MASK = "••••••••";

// ── fixtures ────────────────────────────────────────────────────────────────
let seq = 0;

// Mint a real signed session JWT backed by an in-memory User + AuthSession row.
// Bearer transport (returned header): skips UA-fingerprint + refreshed-token Set-Cookie,
// while the DB-checked auth still runs in full. Claims mirror the row (role +
// perms "0"), so verifyAndRefreshSession never rotates.
async function mintSession(role: string, email?: string): Promise<{ userId: string; header: Record<string, string> }> {
  seq++;
  const userId = `actor-${seq}`;
  const sessionId = `actor-sess-${seq}`;
  usersById.set(userId, {
    id: userId, role, permissions: 0n, name: `Actor ${seq}`, email: "admin@example.com",
    mediaServer: null, notificationEmail: null,
    sessionsRevokedAt: null, passwordChangedAt: null, deactivatedAt: null,
  });
  authSessionsById.set(sessionId, { userId });
  const token = await signSessionJwt(
    // `email` (claim only) is who the email probe sends its test message to.
    { id: userId, role, permissions: "0", provider: "credentials", sessionId, expiresAt: Math.floor(Date.now() / 1000) + 86_400, ...(email ? { email } : {}) },
    { expiresInSeconds: 7_200 },
  );
  return { userId, header: { authorization: `Bearer ${token}` } };
}

const ENDPOINT = "http://localhost:3000/api/settings";

function getReq(headers: Record<string, string> = {}): Req {
  return new NextRequest(ENDPOINT, { method: "GET", headers });
}
function patchReq(body: string, headers: Record<string, string> = {}): Req {
  return new NextRequest(ENDPOINT, { method: "PATCH", headers: { "content-type": "application/json", ...headers }, body });
}
const upsertFor = (key: string) => upsertCalls.filter((c) => c.where.key === key);

beforeEach(() => {
  auditThrows = false;
  upsertCalls.length = 0;
  deleteManyCalls.length = 0;
  upstreamStatusDeletes.length = 0;
  upstreamEvidenceDeletes.length = 0;
  auditAttempts.length = 0;
  auditRows.length = 0;
  fetchCalls.length = 0;
  findManyKeys.length = 0;
  lockedRows.length = 0;
  onRowLock = null;
  warns.length = 0;
  errors.length = 0;
  respond = (url) => { throw new Error(`unexpected fetch ${url}`); };
  settings.clear(); // reset DB state; the route's per-key write cooldown is module-private (see notes on key reuse)
});

// ════════════════════════════════════════════════════════════════════════════
// GET — authorization + the masked/redacted read (no cleartext secret ever ships)
// ════════════════════════════════════════════════════════════════════════════

test("GET: no session → 401 (withAdmin fronts the read)", async () => {
  const res = await GET(getReq(), undefined);
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: "Unauthorized" });
});

test("GET: a plain USER → 403 Forbidden", async () => {
  const user = await mintSession("USER");
  const res = await GET(getReq(user.header), undefined);
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: "Forbidden" });
});

test("GET: every sensitive value is masked, URL userinfo is stripped, non-sensitive passes through — NO cleartext secret ships", async () => {
  const admin = await mintSession("ADMIN");
  // Seed real-looking secrets across several sensitive keys, one non-sensitive
  // key, and a URL key carrying embedded credentials.
  const secrets: Record<string, string> = {
    radarrApiKey: "RADARR-SECRET-aaaa",
    sonarrApiKey: "SONARR-SECRET-bbbb",
    jellyfinApiKey: "JELLYFIN-SECRET-cccc",
    plexAdminToken: "PLEX-SECRET-dddd",
    webhookSecret: "WEBHOOK-SECRET-eeee",
    smtpPassword: "SMTP-SECRET-ffff",
  };
  for (const [k, v] of Object.entries(secrets)) settings.set(k, v);
  settings.set("radarrUrl", "http://admin:hunter2@10.10.0.5:7878");
  settings.set("siteTitle", "My Media Server");

  const res = await GET(getReq(admin.header), undefined);
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, string>;

  // Every sensitive key is returned as the mask (non-empty ⇒ "••••••••"), never cleartext.
  for (const key of Object.keys(secrets)) {
    assert.equal(body[key], MASK, `${key} must be masked, not returned in cleartext`);
  }
  // The URL key ships with embedded credentials stripped.
  assert.ok(!body.radarrUrl.includes("hunter2"), "URL userinfo password must be stripped on read");
  assert.ok(!body.radarrUrl.includes("admin@"), "URL userinfo username must be stripped on read");
  assert.ok(body.radarrUrl.includes("10.10.0.5"), "the host itself must survive userinfo stripping");
  // Non-sensitive values pass through verbatim.
  assert.equal(body.siteTitle, "My Media Server");

  // Belt-and-suspenders: not one raw secret appears anywhere in the serialized response.
  const wire = JSON.stringify(body);
  for (const v of Object.values(secrets)) {
    assert.ok(!wire.includes(v), `raw secret ${v} leaked into the GET response body`);
  }
});

test("GET: a sensitive key stored empty is returned as an empty string, not the mask", async () => {
  const admin = await mintSession("ADMIN");
  settings.set("radarrApiKey", ""); // cleared credential
  const res = await GET(getReq(admin.header), undefined);
  assert.equal(res.status, 200);
  assert.equal((await res.json() as Record<string, string>).radarrApiKey, "");
});

// ════════════════════════════════════════════════════════════════════════════
// PATCH — authorization fronting
// ════════════════════════════════════════════════════════════════════════════

test("PATCH: no session → 401, no upsert, no audit", async () => {
  const res = await PATCH(patchReq(JSON.stringify({ siteTitle: "x" })), undefined);
  assert.equal(res.status, 401);
  assert.equal(upsertCalls.length, 0, "the handler body must not run for an unauthenticated caller");
  assert.equal(auditAttempts.length, 0);
});

test("PATCH: a plain USER → 403, no upsert", async () => {
  const user = await mintSession("USER");
  const res = await PATCH(patchReq(JSON.stringify({ siteTitle: "x" }), user.header), undefined);
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: "Forbidden" });
  assert.equal(upsertCalls.length, 0);
});

// ════════════════════════════════════════════════════════════════════════════
// GUARDRAIL 7a — the route stores RAW PLAINTEXT; it must NEVER pre-encrypt.
// (Each write test below uses a DISTINCT Setting key: the route enforces a 10s
// per-key write cooldown via a module-private Map that outlives beforeEach, so
// reusing a key across tests within one fast run would 429.)
// ════════════════════════════════════════════════════════════════════════════

test("GUARDRAIL 7a (headline): a sensitive key reaches setting.upsert as PLAINTEXT, never enc:v1:… (the bc81802 double-encryption bug)", async () => {
  const admin = await mintSession("ADMIN");
  const PLAINTEXT = "radarr-api-key-PLAINTEXT-123";
  const res = await PATCH(patchReq(JSON.stringify({ radarrApiKey: PLAINTEXT }), admin.header), undefined);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });

  const calls = upsertFor("radarrApiKey");
  assert.equal(calls.length, 1, "the sensitive key must be written exactly once");
  const { create, update } = calls[0];
  // THE pin: the value the route handed the DB layer is the admin's plaintext.
  // The Prisma extension (bypassed here) is the sole encryptor; a route that
  // pre-encrypts would produce enc:v1:<enc:v1:…> — the bc81802 regression.
  assert.equal(create.value, PLAINTEXT, "create.value must be the raw submitted plaintext");
  assert.equal(update.value, PLAINTEXT, "update.value must be the raw submitted plaintext");
  assert.ok(
    !create.value.startsWith("enc:v1:"),
    "bc81802 double-encryption regression: the route pre-encrypted a Setting.value at the call site — the Prisma extension MUST be the sole encryptor",
  );

  // Gated side effect: with radarrApiKey written but radarrUrl absent, the Radarr
  // connection test must NOT fire (guard requires both URL and key).
  assert.equal(fetchCalls.length, 0, "no connection test may fire when only the API key (no URL) is present");
});

test("GUARDRAIL 7a: two more sensitive keys AND a non-sensitive key all pass through setting.upsert verbatim", async () => {
  const admin = await mintSession("ADMIN");
  const body = {
    jellyfinApiKey: "jellyfin-key-PLAINTEXT-xyz", // sensitive (…ApiKey)
    sonarrWebhookSecret: "sonarr-webhook-PLAINTEXT-77", // sensitive (…Secret) — a webhook secret
    radarrRootFolder: "/data/media/movies", // non-sensitive
  };
  const res = await PATCH(patchReq(JSON.stringify(body), admin.header), undefined);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });

  for (const [key, expected] of Object.entries(body)) {
    const calls = upsertFor(key);
    assert.equal(calls.length, 1, `${key} must be written once`);
    assert.equal(calls[0].create.value, expected, `${key}: create.value must be the raw plaintext`);
    assert.equal(calls[0].update.value, expected, `${key}: update.value must be the raw plaintext`);
    assert.ok(
      !calls[0].create.value.startsWith("enc:v1:"),
      `${key}: the route must not pre-encrypt (bc81802) — sensitive AND non-sensitive keys both store plaintext`,
    );
  }
  assert.equal(fetchCalls.length, 0, "none of these keys trigger a connection test");
});

// ════════════════════════════════════════════════════════════════════════════
// PATCH — body caps (guardrail 30) + malformed-body handling
// ════════════════════════════════════════════════════════════════════════════

test("GUARDRAIL 30: an over-cap Content-Length → 413 before any write (readJsonCapped, not a bare req.json())", async () => {
  const admin = await mintSession("ADMIN");
  const res = await PATCH(
    patchReq(JSON.stringify({ siteTitle: "x" }), { ...admin.header, "content-length": String(65536 + 1) }),
    undefined,
  );
  assert.equal(res.status, 413, "the 64 KB PATCH cap must reject an over-cap body up front");
  assert.equal(upsertCalls.length, 0, "no Setting write may happen once the body is rejected");
});

test("PATCH: malformed JSON → 400 Invalid request body, no write", async () => {
  const admin = await mintSession("ADMIN");
  const res = await PATCH(patchReq("{not valid json", admin.header), undefined);
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: "Invalid request body" });
  assert.equal(upsertCalls.length, 0);
});

// ════════════════════════════════════════════════════════════════════════════
// PATCH — key allowlisting + per-key validation
// ════════════════════════════════════════════════════════════════════════════

test("PATCH: an unknown key is silently ignored; only the allowlisted key is written", async () => {
  const admin = await mintSession("ADMIN");
  const res = await PATCH(
    patchReq(JSON.stringify({ notARealSetting: "attacker-controlled", siteTitle: "Renamed Server" }), admin.header),
    undefined,
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(upsertFor("siteTitle").length, 1, "the allowlisted key is written");
  assert.equal(upsertFor("siteTitle")[0].create.value, "Renamed Server");
  assert.equal(upsertFor("notARealSetting").length, 0, "an unknown key must never reach the DB");
  assert.equal(settings.has("notARealSetting"), false);
});

test("PATCH: a URL key with embedded credentials → 400, no write", async () => {
  const admin = await mintSession("ADMIN");
  const res = await PATCH(
    patchReq(JSON.stringify({ radarrUrl: "http://user:pass@10.0.0.9:7878" }), admin.header),
    undefined,
  );
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'Setting "radarrUrl" must not contain embedded credentials' });
  assert.equal(upsertCalls.length, 0, "a rejected value must not be persisted");
});

test("PATCH: a malformed validated value (discordClientId not a snowflake) → 400, no write", async () => {
  const admin = await mintSession("ADMIN");
  const res = await PATCH(
    patchReq(JSON.stringify({ discordClientId: "not-a-snowflake" }), admin.header),
    undefined,
  );
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'Setting "discordClientId" must be a numeric Discord snowflake' });
  assert.equal(upsertCalls.length, 0);
});

test("PATCH: the Plex watchlist server-source switches accept only \"true\"/\"false\" (read as === \"true\")", async () => {
  const admin = await mintSession("ADMIN");
  for (const key of ["plexWatchlistServerSource", "plexWatchlistServerAutoEnroll"]) {
    const bad = await PATCH(patchReq(JSON.stringify({ [key]: "yes" }), admin.header), undefined);
    assert.equal(bad.status, 400);
    assert.deepEqual(await bad.json(), { error: `Setting "${key}" must be "true" or "false"` });
  }
  assert.equal(upsertCalls.length, 0);
  // BOTH literals must write, and "false" is the one that matters: a guard
  // "tightened" to `value !== "true"` lets an admin switch the server-token
  // source ON but 400s every attempt to switch it OFF. Both keys are
  // cooldown-exempt, so the on→off pair lands within one test.
  let written = 0;
  for (const key of ["plexWatchlistServerSource", "plexWatchlistServerAutoEnroll"]) {
    const on = await PATCH(patchReq(JSON.stringify({ [key]: "true" }), admin.header), undefined);
    assert.equal(on.status, 200, `"true" must be accepted for ${key}`);
    assert.equal(upsertCalls.length, ++written);
    assert.equal(upsertFor(key).at(-1)?.create.value, "true");
    const off = await PATCH(patchReq(JSON.stringify({ [key]: "false" }), admin.header), undefined);
    assert.equal(off.status, 200, `"false" must be accepted for ${key} — it is the OFF direction`);
    assert.equal(upsertCalls.length, ++written, `"false" must reach the DB for ${key}`);
    assert.equal(upsertFor(key).at(-1)?.create.value, "false");
  }
});

test("PATCH: switching a play-history tracking flag ON stamps when it came on (guardrail 14d); re-saving ON does not", async () => {
  const admin = await mintSession("ADMIN");
  settings.set("playHistoryPlexEnabled", "false");
  settings.set("playHistoryJellyfinEnabled", "true");
  const res = await PATCH(
    patchReq(JSON.stringify({ playHistoryPlexEnabled: "true", playHistoryJellyfinEnabled: "true" }), admin.header),
    undefined,
  );
  assert.equal(res.status, 200);
  const stamp = upsertFor("playHistoryPlexTrackedSince");
  assert.equal(stamp.length, 1, "off → on must record when recording resumed — a play while it was off was never seen");
  assert.ok(Number.isFinite(new Date(stamp[0].create.value).getTime()), "the stamp is an ISO date");
  assert.equal(upsertFor("playHistoryJellyfinTrackedSince").length, 0, "already on → no new stamp (it would shrink the window for nothing)");
});

// ════════════════════════════════════════════════════════════════════════════
// PATCH — rate limit + per-key write cooldown
// ════════════════════════════════════════════════════════════════════════════

test("PATCH: the admin-settings rate limit (10/min per admin) returns 429 on the 11th request", async () => {
  const admin = await mintSession("ADMIN"); // one admin ⇒ one rate-limit bucket
  for (let i = 0; i < 10; i++) {
    const res = await PATCH(patchReq("{}", admin.header), undefined); // empty body writes nothing (no cooldown consumed)
    assert.equal(res.status, 200, `request ${i + 1} must be under the limit`);
  }
  const limited = await PATCH(patchReq("{}", admin.header), undefined);
  assert.equal(limited.status, 429);
  assert.deepEqual(await limited.json(), { error: "Too many requests — try again later" });
});

test("PATCH: writing the same key twice in quick succession → 429 per-key write cooldown with retryAfterMs", async () => {
  const admin = await mintSession("ADMIN");
  const first = await PATCH(patchReq(JSON.stringify({ donationPatreon: "https://patreon.com/alice" }), admin.header), undefined);
  assert.equal(first.status, 200, "the first write of the key succeeds");
  assert.equal(upsertFor("donationPatreon").length, 1);

  const second = await PATCH(patchReq(JSON.stringify({ donationPatreon: "https://patreon.com/bob" }), admin.header), undefined);
  assert.equal(second.status, 429, "a second write within the 10s cooldown is throttled");
  const body = (await second.json()) as { error: string; retryAfterMs: number };
  assert.match(body.error, /modified too recently/);
  assert.equal(typeof body.retryAfterMs, "number");
  assert.equal(upsertFor("donationPatreon").length, 1, "the throttled second write never reached the DB");
});

// ════════════════════════════════════════════════════════════════════════════
// PATCH — donation URL https-only rule, and the grandfather exemption for it
// ════════════════════════════════════════════════════════════════════════════

test("PATCH: a NEW http:// donation value is rejected — https-only", async () => {
  const admin = await mintSession("ADMIN");
  const res = await PATCH(
    patchReq(JSON.stringify({ donationAmazon: "http://amazon.com/hz/wishlist/ls/X" }), admin.header),
    undefined,
  );
  assert.equal(res.status, 400);
  // Same { error: <translated reason> } shape as every other 400 in the route, so
  // the Donations form can show WHY; `code` keeps a machine-readable discriminator.
  assert.deepEqual(await res.json(), { error: "Donation URL must be https://", code: "invalid-url" });
  assert.equal(upsertFor("donationAmazon").length, 0, "a rejected value must not be persisted");
});

test("PATCH: resubmitting an unchanged legacy http:// donation value doesn't block saving a different field in the same request", async () => {
  // The Donations form always resubmits all six fields together, not just the
  // one being edited. Seed donationVenmo as a pre-existing http:// value (as if
  // saved before the https-only rule above existed) directly into the store —
  // bypassing PATCH, which would reject writing it fresh today.
  settings.set("donationVenmo", "http://venmo.com/legacy-handle");
  const admin = await mintSession("ADMIN");
  const res = await PATCH(
    patchReq(
      JSON.stringify({ donationVenmo: "http://venmo.com/legacy-handle", donationZelle: "new@zelle.example" }),
      admin.header,
    ),
    undefined,
  );
  assert.equal(res.status, 200, "an untouched legacy http:// field must not block saving an unrelated field");
  assert.equal(upsertFor("donationZelle").length, 1);
  assert.equal(upsertFor("donationVenmo").length, 0, "the unchanged value is not rewritten");
  assert.equal(settings.get("donationVenmo"), "http://venmo.com/legacy-handle");
});

// ════════════════════════════════════════════════════════════════════════════
// PATCH — connection-test side effect (reached when URL+key present; gated otherwise)
// RFC1918 IP literals ⇒ admin SSRF mode, isIP short-circuit, no DNS.
// ════════════════════════════════════════════════════════════════════════════

test("PATCH: writing a Radarr URL + key REACHES the connection test; a failure writes nothing and answers 422", async () => {
  const admin = await mintSession("ADMIN");
  // Default respond() throws ⇒ the Radarr status fetch fails ⇒ testRadarrConnection
  // throws ⇒ the route records the error and returns 422 before any write.
  const res = await PATCH(
    patchReq(JSON.stringify({ radarr4kUrl: "http://10.0.0.1:7878", radarr4kApiKey: "k4-plaintext" }), admin.header),
    undefined,
  );
  assert.equal(res.status, 422, "a failed connectivity test must surface as 422");
  const body = (await res.json()) as { ok: boolean; radarr4kError?: string };
  assert.equal(body.ok, false);
  assert.equal(body.radarr4kError, "Radarr 4K connection failed", "the connection test was reached and reported failure");

  // Proof it was reached: a fetch to the Radarr status endpoint was attempted.
  assert.ok(
    fetchCalls.some((c) => c.url.hostname === "10.0.0.1" && c.url.pathname === "/api/v3/system/status"),
    "the Radarr status probe must have been issued",
  );
  // The probe ran BEFORE the write: nothing was written, so nothing needed
  // rolling back, and approvals/crons never saw the unverified URL and key.
  assert.equal(upsertCalls.length, 0, "a failed test writes nothing");
  assert.equal(deleteManyCalls.length, 0);
  assert.equal(auditAttempts.length, 0, "and audits nothing — the save was refused");
  assert.equal(settings.has("radarr4kApiKey"), false);
  assert.equal(settings.has("radarr4kUrl"), false);
});

// A tracking switch flipped ON in the same request as a failing connection test
// must not move the never-watched window either: the switch and its "tracked
// since" stamp are written together, after the probe passed, or not at all.
// Both PATCHes reuse the same keys: a refused save releases their cooldown, so
// the admin's corrected re-save isn't 429'd.
test("PATCH: a failing connection test writes neither the switch nor its tracking stamp, and releases the cooldown", async () => {
  const admin = await mintSession("ADMIN");
  const body = JSON.stringify({ sonarr4kUrl: "http://10.0.0.5:8989", sonarr4kApiKey: "k", playHistoryEnabled: "true" });

  settings.set("playHistoryEnabled", "false");
  const first = await PATCH(patchReq(body, admin.header), undefined);
  assert.equal(first.status, 422);
  assert.equal(upsertCalls.length, 0, "nothing is written when a probe fails");
  assert.equal(settings.has("playHistoryTrackedSince"), false, "no stamp for a flip that never happened");
  assert.equal(settings.get("playHistoryEnabled"), "false");

  settings.set("playHistoryTrackedSince", "2020-01-01T00:00:00.000Z");
  const second = await PATCH(patchReq(body, admin.header), undefined);
  assert.equal(second.status, 422, "the immediate retry reaches the probe again — no cooldown left behind");
  assert.equal(settings.get("playHistoryTrackedSince"), "2020-01-01T00:00:00.000Z", "the prior stamp is untouched");
  assert.equal(settings.get("playHistoryEnabled"), "false");
});

test("PATCH: a write another request makes while the connection test runs survives a failing test (nothing is rolled back)", async () => {
  const admin = await mintSession("ADMIN");
  settings.set("playHistoryEnabled", "false");
  respond = (url) => {
    // A second writer lands while the probe is in flight.
    settings.set("playHistoryTrackedSince", "2099-01-01T00:00:00.000Z");
    throw new Error(`unreachable ${url}`);
  };
  const res = await PATCH(
    patchReq(JSON.stringify({ sonarr4kUrl: "http://10.0.0.6:8989", sonarr4kApiKey: "k2", playHistoryEnabled: "true" }), admin.header),
    undefined,
  );
  assert.equal(res.status, 422);
  assert.equal(settings.get("playHistoryTrackedSince"), "2099-01-01T00:00:00.000Z", "the other write must survive");
  assert.equal(deleteManyCalls.length, 0);
});

test("PATCH: writing a Sonarr URL + key with a healthy server → 200 with the reported version, values persist", async () => {
  const admin = await mintSession("ADMIN");
  respond = (url) => {
    if (url.hostname === "10.0.0.2" && url.pathname === "/api/v3/system/status") return okJson({ version: "4.0.0.999" });
    throw new Error(`unexpected fetch ${url}`);
  };
  const res = await PATCH(
    patchReq(JSON.stringify({ sonarrUrl: "http://10.0.0.2:8989", sonarrApiKey: "sonarr-plaintext" }), admin.header),
    undefined,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as { ok: boolean; sonarrVersion?: string };
  assert.equal(body.ok, true);
  assert.equal(body.sonarrVersion, "4.0.0.999", "a passing test surfaces the upstream version");
  assert.equal(deleteManyCalls.length, 0, "a passing test never rolls back");
  assert.equal(settings.get("sonarrUrl"), "http://10.0.0.2:8989", "the value persists after a passing test");
  // And the sensitive key still stored plaintext (guardrail 7a holds on the success path too).
  assert.equal(upsertFor("sonarrApiKey")[0].create.value, "sonarr-plaintext");
});


// The cleanup's Radarr/Sonarr library listing's invalidation counter (a
// processSingleton, so it is read through the process-wide registry).
const arrIndexGen = () =>
  ((globalThis as unknown as Record<symbol, Map<string, { gen: number }> | undefined>)[Symbol.for("summonarr.processSingletons")]?.get("library-cleanup:arr-index")?.gen ?? 0);

test("PATCH: an arr connection change drops the cleanup's cached Radarr/Sonarr library listing", async () => {
  const admin = await mintSession("ADMIN");
  respond = (url) => {
    if (url.hostname === "10.0.0.2" && url.pathname === "/api/v3/system/status") return okJson({ version: "4.0.0.999" });
    throw new Error(`unexpected fetch ${url}`);
  };
  const { processSingleton } = await import("../src/lib/process-singleton.ts");
  const cooldowns = processSingleton("settings:lastKeyWriteAt", () => new Map<string, number>());
  cooldowns.delete("sonarrUrl");
  cooldowns.delete("sonarrApiKey");
  const before = arrIndexGen();
  const res = await PATCH(patchReq(JSON.stringify({ sonarrUrl: "http://10.0.0.2:8989", sonarrApiKey: "sonarr-other" }), admin.header), undefined);
  assert.equal(res.status, 200);
  assert.ok(arrIndexGen() > before, "the listing was read from the old connection");
  cooldowns.delete("sonarrUrl");
  cooldowns.delete("sonarrApiKey");
});

// ── clearing a webhook secret ───────────────────────────────────────────────

test("PATCH: an empty webhook secret is WRITTEN, not skipped — the admin form's clear must actually clear", async () => {
  // Non-clearable keys skip empty writes so the client can echo back masked
  // values without wiping them. A webhook secret caught that blanket rule: the
  // form offers a blank field to remove the secret, the write was skipped, and
  // the UI still said Saved while the OLD secret stayed valid — an operator who
  // believed they had rotated or revoked webhook auth had done neither.
  settings.set("radarrWebhookSecret", "old-secret");
  const admin = await mintSession("ADMIN");
  const res = await PATCH(patchReq(JSON.stringify({ radarrWebhookSecret: "" }), admin.header), undefined);
  assert.equal(res.status, 200);
  const write = upsertCalls.find((u) => u.where.key === "radarrWebhookSecret");
  assert.ok(write, "clearing a webhook secret must reach the database");
  assert.equal(write.create.value, "", "it must be stored empty, not left at the previous secret");
});

test("PATCH: an emptied library selection is WRITTEN for BOTH media servers", async () => {
  // Unticking every box posts "" (join over an empty set), and both pickers
  // render that state as "No libraries selected — all libraries will be synced".
  // Every consumer already agrees: sync/route.ts and the two per-source routes
  // read an empty value as undefined = sync all. Skipping the write left the OLD
  // restriction active behind a "Saved", so a newly added library never synced.
  // Both keys are asserted together because they are one bug: jellyfinLibraries
  // was made clearable while plexLibraries was left behind, so the Jellyfin
  // picker worked and the Plex one silently kept lying.
  const admin = await mintSession("ADMIN");
  settings.set("plexLibraries", "1,2");
  settings.set("jellyfinLibraries", "lib-a");
  const res = await PATCH(
    patchReq(JSON.stringify({ plexLibraries: "", jellyfinLibraries: "" }), admin.header),
    undefined,
  );
  assert.equal(res.status, 200);
  for (const key of ["plexLibraries", "jellyfinLibraries"]) {
    const write = upsertFor(key)[0];
    assert.ok(write, `clearing ${key} must reach the database`);
    assert.equal(write.create.value, "", `${key} must be stored empty, not left at the previous selection`);
  }
});

// ── watch-grade settings: cross-field checks against the stored values ──────

test("PATCH: the watch-grade window and grace are validated as a PAIR, against the merged stored values", async () => {
  const { header } = await mintSession("ADMIN");
  // Window alone, no longer than the STORED grace → refused before any write.
  settings.set("watchGradeGraceDays", "60");
  let res = await PATCH(patchReq(JSON.stringify({ watchGradeWindowDays: "60" }), header), undefined);
  assert.equal(res.status, 400);
  assert.match(((await res.json()) as { error: string }).error, /\(60 days\) must be longer than the grace period \(60 days\)/);
  assert.equal(upsertFor("watchGradeWindowDays").length, 0);
  // Grace alone, reaching the STORED window → refused too.
  settings.set("watchGradeWindowDays", "90");
  res = await PATCH(patchReq(JSON.stringify({ watchGradeGraceDays: "90" }), header), undefined);
  assert.equal(res.status, 400);
  assert.equal(upsertFor("watchGradeGraceDays").length, 0);
  // A consistent pair in one PATCH is written; 0 is "no limit" and always fine.
  res = await PATCH(patchReq(JSON.stringify({ watchGradeGraceDays: "120", watchGradeWindowDays: "0" }), header), undefined);
  assert.equal(res.status, 200);
  assert.equal(upsertFor("watchGradeGraceDays").length, 1);
  assert.equal(upsertFor("watchGradeWindowDays").length, 1);
});

test("PATCH: letter cutoffs must stay strictly descending against the STORED values, and a refused save writes nothing", async () => {
  const { header } = await mintSession("ADMIN");
  settings.set("watchGradeBandA", "70");
  // B alone, at the stored A: refused, nothing written.
  let res = await PATCH(patchReq(JSON.stringify({ watchGradeBandB: "70" }), header), undefined);
  assert.equal(res.status, 400);
  assert.equal(((await res.json()) as { error: string }).error, "The A cutoff (70%) must be higher than the B cutoff (70%)");
  assert.equal(upsertFor("watchGradeBandB").length, 0);
  // Out of bounds is caught per key, before the merge.
  res = await PATCH(patchReq(JSON.stringify({ watchGradeMinRequests: "0" }), header), undefined);
  assert.equal(res.status, 400);
  // A consistent set in one PATCH is written.
  res = await PATCH(patchReq(JSON.stringify({ watchGradeBandA: "90", watchGradeBandB: "70", watchGradeBandC: "50", watchGradeBandD: "30", watchGradeMinRequests: "5" }), header), undefined);
  assert.equal(res.status, 200);
  for (const key of ["watchGradeBandA", "watchGradeBandB", "watchGradeBandC", "watchGradeBandD", "watchGradeMinRequests"]) {
    assert.equal(upsertFor(key).length, 1, key);
  }
});

// The machine-session guard. POST /api/auth/machine-session mints a fully
// privileged ADMIN session for any caller holding CRON_SECRET, and its own IP
// check only applies when the allowlist is non-empty — so "feature on + empty
// allowlist" means any IP can mint an admin session. This guard exists to make
// that state unreachable.

test("machine-session: enabling with an empty allowlist is refused", async () => {
  const admin = await mintSession("ADMIN");
  const res = await PATCH(
    patchReq(JSON.stringify({ enableMachineSession: "true" }), admin.header),
    undefined,
  );
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /empty IP allowlist/);
});

test("machine-session: clearing the allowlist while the feature stays on is refused", async () => {
  const admin = await mintSession("ADMIN");
  settings.set("enableMachineSession", "true");
  settings.set("machineSessionAllowedIps", "10.0.0.5");
  const res = await PATCH(
    patchReq(JSON.stringify({ machineSessionAllowedIps: "" }), admin.header),
    undefined,
  );
  assert.equal(res.status, 400, "the effective post-PATCH state is what matters, not which field moved");
  assert.equal(settings.get("machineSessionAllowedIps"), "10.0.0.5", "the allowlist must survive the refusal");
});

test("PIN: an EMPTY enableMachineSession cannot smuggle an allowlist clear past the guard", async () => {
  // enableMachineSession is not clearable, so an empty value is dropped by the
  // write filter and the persisted "true" survives — but the guard read
  // `"" === "true"` as false and concluded the feature was off. The allowlist IS
  // clearable, so the PATCH went through and left exactly the unreachable state:
  // enabled, with no IP restriction. Empty must read as "unchanged", not "off".
  const admin = await mintSession("ADMIN");
  settings.set("enableMachineSession", "true");
  settings.set("machineSessionAllowedIps", "10.0.0.5");
  const res = await PATCH(
    patchReq(
      JSON.stringify({ enableMachineSession: "", machineSessionAllowedIps: "" }),
      admin.header,
    ),
    undefined,
  );
  assert.equal(res.status, 400);
  assert.equal(settings.get("enableMachineSession"), "true", "the feature is still on…");
  assert.equal(settings.get("machineSessionAllowedIps"), "10.0.0.5", "…so the allowlist must not have been cleared");
});

test("machine-session: enabling alongside a non-empty allowlist in the SAME patch is allowed", async () => {
  const admin = await mintSession("ADMIN");
  const res = await PATCH(
    patchReq(
      JSON.stringify({ enableMachineSession: "true", machineSessionAllowedIps: "10.0.0.5" }),
      admin.header,
    ),
    undefined,
  );
  assert.equal(res.status, 200);
  assert.equal(settings.get("enableMachineSession"), "true");
});

// ════════════════════════════════════════════════════════════════════════════
// PATCH — the default Jellyfin server re-addressed (guardrail 34e). Whether the
// address now reaches ANOTHER server is decided by the server Ids read before
// the save, never by the address string: a different Id retires the old one
// and stamps the new one in the save's transaction; the same Id retires
// nothing; an unknown old Id retires nothing (fail open); an unreadable new
// address keeps the old stamp, and the re-read after the commit decides.
// ════════════════════════════════════════════════════════════════════════════

const NEW_JELLYFIN_SERVER_ID = "0123456789abcdef0123456789abcdef";
const OLD_JELLYFIN_SERVER_ID = "fedcba9876543210fedcba9876543210";

// `ids`: each host's /System/Info/Public answer (null = no usable answer). Every
// host answers the connection test's library read.
async function patchDefaultJellyfinUrl(url: string, ids: Record<string, string | null> = { [new URL(url).hostname]: NEW_JELLYFIN_SERVER_ID }) {
  // Each case writes the same key; the cooldown it arms is released after, so
  // the Jellyfin probe tests below still reach their probe.
  const { processSingleton } = await import("../src/lib/process-singleton.ts");
  const cooldowns = processSingleton("settings:lastKeyWriteAt", () => new Map<string, number>());
  cooldowns.delete("jellyfinUrl");
  respond = (u) => {
    if (u.pathname === "/Library/MediaFolders") return okJson({ Items: [{ Id: "lib-1", Name: "Movies", CollectionType: "movies" }] });
    if (u.pathname === "/System/Info/Public") {
      const id = ids[u.hostname];
      return id ? okJson({ Id: id }) : new Response("unavailable", { status: 503 });
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  const admin = await mintSession("ADMIN");
  try {
    return await PATCH(patchReq(JSON.stringify({ jellyfinUrl: url, jellyfinApiKey: "working-key" }), admin.header), undefined);
  } finally {
    cooldowns.delete("jellyfinUrl");
  }
}

const retiredIds = () =>
  (JSON.parse(settings.get("jellyfinRetiredServers:") ?? "[]") as Array<{ serverId: string | null }>).map((r) => r.serverId);
const idReads = (host: string) => fetchCalls.filter((c) => c.url.hostname === host && c.url.pathname === "/System/Info/Public").length;

test("PATCH: moving the default Jellyfin URL to another server retires the old server Id and stamps the new one, in the save's transaction", async () => {
  settings.set("jellyfinUrl", "http://10.0.0.9:8096");
  settings.set("jellyfinApiKey", "working-key");
  settings.set("jellyfinServerId", OLD_JELLYFIN_SERVER_ID);
  const res = await patchDefaultJellyfinUrl("http://10.0.0.5:8096");
  assert.equal(res.status, 200);
  assert.deepEqual(retiredIds(), [OLD_JELLYFIN_SERVER_ID], "the old server's Id is on the default slug's retired list");
  assert.ok(upsertFor("jellyfinRetiredServers:").length === 1, "recorded inside the save's transaction");
  assert.ok(upsertFor("jellyfinServerId").length === 1, "the new Id is stamped inside the save's transaction");
  assert.ok(lockedRows.includes("jellyfinUrl"), "the address row is locked first");
  assert.equal(deleteManyCalls.length, 0, "the stamp is replaced, never deleted");
  assert.equal(idReads("10.0.0.9"), 0, "a stamped old Id needs no read of the old address");
  assert.equal(settings.get("jellyfinServerId"), NEW_JELLYFIN_SERVER_ID, "the new server's Id is stamped");
  assert.equal(settings.get("jellyfinUrl"), "http://10.0.0.5:8096");
});

test("PATCH: a new address that reaches the SAME server (another IP, http→https) retires nothing and keeps the stamp", async () => {
  settings.set("jellyfinUrl", "http://10.0.0.9:8096");
  settings.set("jellyfinApiKey", "working-key");
  settings.set("jellyfinServerId", OLD_JELLYFIN_SERVER_ID);
  const res = await patchDefaultJellyfinUrl("http://10.0.0.19:8096", { "10.0.0.19": OLD_JELLYFIN_SERVER_ID });
  assert.equal(res.status, 200);
  assert.equal(settings.get("jellyfinUrl"), "http://10.0.0.19:8096");
  assert.equal(settings.get("jellyfinRetiredServers:"), undefined, "no retirement: the Ids match");
  assert.equal(settings.get("jellyfinServerId"), OLD_JELLYFIN_SERVER_ID);
  assert.equal(deleteManyCalls.length, 0);
});

test("PATCH: an old server whose Id was never stamped is read live; when it can't be read either, nothing is retired (fail open, never a lockout)", async () => {
  settings.set("jellyfinUrl", "http://10.0.0.9:8096");
  settings.set("jellyfinApiKey", "working-key");
  const res = await patchDefaultJellyfinUrl("http://10.0.0.5:8096", { "10.0.0.9": OLD_JELLYFIN_SERVER_ID, "10.0.0.5": NEW_JELLYFIN_SERVER_ID });
  assert.equal(res.status, 200);
  assert.equal(idReads("10.0.0.9"), 1, "the old address is read for its Id");
  assert.deepEqual(retiredIds(), [OLD_JELLYFIN_SERVER_ID]);
  assert.equal(settings.get("jellyfinServerId"), NEW_JELLYFIN_SERVER_ID);

  settings.clear();
  settings.set("jellyfinUrl", "http://10.0.0.9:8096");
  settings.set("jellyfinApiKey", "working-key");
  const unknown = await patchDefaultJellyfinUrl("http://10.0.0.5:8096", { "10.0.0.9": null, "10.0.0.5": NEW_JELLYFIN_SERVER_ID });
  assert.equal(unknown.status, 200);
  assert.equal(settings.get("jellyfinRetiredServers:"), undefined, "no Id-less retirement is ever written");
  assert.equal(settings.get("jellyfinServerId"), NEW_JELLYFIN_SERVER_ID);
});

test("PATCH: a new address that can't be read retires the old server and drops its stamp (fail closed); the re-read stamps what it finds", async () => {
  settings.set("jellyfinUrl", "http://10.0.0.9:8096");
  settings.set("jellyfinApiKey", "working-key");
  settings.set("jellyfinServerId", OLD_JELLYFIN_SERVER_ID);
  const res = await patchDefaultJellyfinUrl("http://10.0.0.5:8096", { "10.0.0.5": null });
  assert.equal(res.status, 200);
  assert.equal(settings.get("jellyfinUrl"), "http://10.0.0.5:8096");
  assert.deepEqual(retiredIds(), [OLD_JELLYFIN_SERVER_ID], "the old server is retired in the save's transaction");
  assert.equal(settings.get("jellyfinServerId"), undefined, "no stamp until a read of the new address names its server");
  assert.ok(deleteManyCalls.some((c) => c.where.key === "jellyfinServerId"), "the stamp is deleted, not left to vouch for the new address");
  assert.equal(idReads("10.0.0.5"), 2, "read before the save, and again after the commit");

  // The next stamp (library sync) reads the new address: the SAME server after
  // all. It is stamped; nothing more is retired, and the retirement now names
  // the current server, so its identities sign in again.
  const { stampMediaServerIdentities } = await import("../src/lib/media-server-identity.ts");
  respond = (u) => (u.hostname === "10.0.0.5" && u.pathname === "/System/Info/Public" ? okJson({ Id: OLD_JELLYFIN_SERVER_ID }) : new Response("no", { status: 503 }));
  await stampMediaServerIdentities({ plexInstances: [], jellyfinInstances: [{ slug: "" }] });
  assert.equal(settings.get("jellyfinServerId"), OLD_JELLYFIN_SERVER_ID);
  assert.deepEqual(retiredIds(), [OLD_JELLYFIN_SERVER_ID]);

  // A later read finding another server retires the stamped one then.
  respond = (u) => (u.hostname === "10.0.0.5" && u.pathname === "/System/Info/Public" ? okJson({ Id: NEW_JELLYFIN_SERVER_ID }) : new Response("no", { status: 503 }));
  await stampMediaServerIdentities({ plexInstances: [], jellyfinInstances: [{ slug: "" }] });
  assert.deepEqual(retiredIds(), [OLD_JELLYFIN_SERVER_ID, OLD_JELLYFIN_SERVER_ID]);
  assert.equal(settings.get("jellyfinServerId"), NEW_JELLYFIN_SERVER_ID);
});

test("PATCH: a new address that can't be read, from an old server whose Id is unknown too, retires nothing (no Id-less entry)", async () => {
  settings.set("jellyfinUrl", "http://10.0.0.9:8096");
  settings.set("jellyfinApiKey", "working-key");
  const res = await patchDefaultJellyfinUrl("http://10.0.0.5:8096", { "10.0.0.9": null, "10.0.0.5": null });
  assert.equal(res.status, 200);
  assert.equal(settings.get("jellyfinRetiredServers:"), undefined);
  assert.equal(settings.get("jellyfinServerId"), undefined);
});

test("stamp: an Id read from an address a save moved away from meanwhile is never written", async () => {
  settings.set("jellyfinUrl", "http://10.0.0.9:8096");
  settings.set("jellyfinServerId", NEW_JELLYFIN_SERVER_ID);
  const { stampMediaServerIdentities } = await import("../src/lib/media-server-identity.ts");
  respond = (u) => {
    if (u.hostname === "10.0.0.9" && u.pathname === "/System/Info/Public") {
      // A save commits while the read is in flight: the slug now points at the
      // new server, whose Id it stamped.
      settings.set("jellyfinUrl", "http://10.0.0.5:8096");
      return okJson({ Id: OLD_JELLYFIN_SERVER_ID });
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  await stampMediaServerIdentities({ plexInstances: [], jellyfinInstances: [{ slug: "" }] });
  assert.ok(lockedRows.includes("jellyfinUrl"), "the address is re-read under its row lock");
  assert.equal(settings.get("jellyfinServerId"), NEW_JELLYFIN_SERVER_ID, "the old server's Id is not written back");
  assert.equal(settings.get("jellyfinRetiredServers:"), undefined);

  // A first stamp (nothing stored yet) compares the address the same way.
  settings.set("jellyfinUrl", "http://10.0.0.9:8096");
  settings.delete("jellyfinServerId");
  await stampMediaServerIdentities({ plexInstances: [], jellyfinInstances: [{ slug: "" }] });
  assert.equal(settings.get("jellyfinServerId"), undefined, "no Id from the address the slug left");
});

test("PATCH: an edit of the default Jellyfin URL to the same address retires nothing, keeps the stamp and reads nothing", async () => {
  settings.set("jellyfinUrl", "http://10.0.0.6:8096");
  settings.set("jellyfinApiKey", "working-key");
  settings.set("jellyfinServerId", "same-server-id");
  const res = await patchDefaultJellyfinUrl("http://10.0.0.6:8096/");
  assert.equal(res.status, 200);
  assert.equal(upsertFor("jellyfinUrl").length, 1, "the edit itself is saved");
  assert.equal(settings.get("jellyfinRetiredServers:"), undefined, "no retirement recorded");
  assert.equal(deleteManyCalls.length, 0, "the stamp is kept");
  assert.equal(settings.get("jellyfinServerId"), "same-server-id");
  assert.ok(!fetchCalls.some((c) => c.url.pathname === "/System/Info/Public"), "no re-stamp");
});

test("PATCH: a first default Jellyfin URL retires nothing and stamps the server", async () => {
  settings.set("jellyfinApiKey", "working-key");
  const res = await patchDefaultJellyfinUrl("http://10.0.0.7:8096");
  assert.equal(res.status, 200);
  assert.equal(settings.get("jellyfinRetiredServers:"), undefined, "nothing was retired");
  assert.equal(deleteManyCalls.length, 0);
  assert.equal(settings.get("jellyfinServerId"), NEW_JELLYFIN_SERVER_ID);
});

// ════════════════════════════════════════════════════════════════════════════
// PATCH — Jellyfin gets the same pre-write probe as Radarr/Sonarr.
// "Save & Test" used to persist a mistyped URL durably and only then fail to load
// libraries — the previous working config was already gone, and the orchestrator,
// the 5s poller (guardrail 19) and Jellyfin sign-in all read the new row at once.
// Order matters within this pair: the failure runs first and releases the
// jellyfinUrl cooldown it claimed, which the success case then reuses. Only
// jellyfinUrl is posted — jellyfinApiKey was written by the guardrail-7a test
// above and is still inside its 10s cooldown.
// ════════════════════════════════════════════════════════════════════════════

test("PATCH: a Jellyfin URL that fails the connectivity probe is never written — the previous WORKING config stays (422)", async () => {
  settings.set("jellyfinUrl", "http://10.0.0.9:8096");
  settings.set("jellyfinApiKey", "working-key");
  const admin = await mintSession("ADMIN");
  // Default respond() throws ⇒ getJellyfinMediaFolders throws ⇒ 422, no write.
  const res = await PATCH(patchReq(JSON.stringify({ jellyfinUrl: "http://10.0.0.3:8096", jellyfinApiKey: "working-key" }), admin.header), undefined);
  assert.equal(res.status, 422, "a failed Jellyfin probe must surface as 422, like Radarr/Sonarr/Plex");
  const body = (await res.json()) as { ok: boolean; jellyfinError?: string };
  assert.equal(body.ok, false);
  assert.equal(body.jellyfinError, "Jellyfin connection failed");
  // Proof the probe hit the NEW url with the stored key's endpoint.
  assert.ok(
    fetchCalls.some((c) => c.url.hostname === "10.0.0.3" && c.url.pathname === "/Library/MediaFolders"),
    "the Jellyfin MediaFolders probe must have been issued against the freshly-written URL",
  );
  // The probe tested the candidate (new URL, stored key) before any write.
  assert.equal(settings.get("jellyfinUrl"), "http://10.0.0.9:8096", "the previous working URL stays");
  assert.equal(settings.get("jellyfinApiKey"), "working-key", "the untouched key stays");
  assert.equal(upsertCalls.length, 0, "the failing URL was never written, not even briefly");
  assert.equal(deleteManyCalls.length, 0);
});

test("PATCH: a Jellyfin URL that passes the probe persists → 200 + jellyfinTested", async () => {
  settings.set("jellyfinApiKey", "working-key");
  const admin = await mintSession("ADMIN");
  respond = (url) => {
    if (url.hostname === "10.0.0.4" && url.pathname === "/Library/MediaFolders") {
      return okJson({ Items: [{ Id: "lib-1", Name: "Movies", CollectionType: "movies" }] });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const res = await PATCH(patchReq(JSON.stringify({ jellyfinUrl: "http://10.0.0.4:8096", jellyfinApiKey: "working-key" }), admin.header), undefined);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { ok: boolean; jellyfinTested?: boolean };
  assert.equal(body.ok, true);
  assert.equal(body.jellyfinTested, true);
  assert.equal(settings.get("jellyfinUrl"), "http://10.0.0.4:8096", "the value persists after a passing probe");
  assert.equal(deleteManyCalls.length, 0, "a passing probe never rolls back");
});

// ════════════════════════════════════════════════════════════════════════════
// PATCH — Discord slash-command re-registration fires on a CHANGE to the
// registration inputs, not on their mere presence. The Discord form used to post
// every field on every save, and discordClientId/discordGuildId are plaintext
// (never masked), so a Channels/Roles-tab save re-PUT the whole command set.
// Distinct keys per test: discordClientId is written (unchanged) in the first,
// discordGuildId in the second — the 10s cooldown keys on submitted body keys.
// ════════════════════════════════════════════════════════════════════════════

test("PATCH: re-posting UNCHANGED Discord ids alongside a channel edit does NOT launch command re-registration", async () => {
  settings.set("discordClientId", "111111111111111111");
  settings.set("discordGuildId", "222222222222222222");
  const admin = await mintSession("ADMIN");
  const res = await PATCH(
    patchReq(
      JSON.stringify({ discordClientId: "111111111111111111", discordNotifyChannelId: "333333333333333333" }),
      admin.header,
    ),
    undefined,
  );
  assert.equal(res.status, 200);
  assert.equal(upsertFor("discordNotifyChannelId")[0]?.create.value, "333333333333333333", "the channel edit itself is written");
  await new Promise((r) => setImmediate(r)); // let a (wrongly) launched fire-and-forget task reach its first read
  assert.equal(discordRegistrationReads().length, 0, "no re-registration task may be launched when the ids did not change");
  assert.equal(fetchCalls.length, 0, "and nothing was PUT to Discord");
});

test("PATCH: a CHANGED discordGuildId launches command re-registration exactly once", async () => {
  // No bot token seeded: the task reads the three registration keys and returns
  // before putDiscordCommands, so the launch is observable with zero network.
  settings.set("discordClientId", "111111111111111111");
  settings.set("discordGuildId", "222222222222222222");
  const admin = await mintSession("ADMIN");
  const res = await PATCH(
    patchReq(
      JSON.stringify({ discordGuildId: "444444444444444444", discordAdminRequestChannelId: "555555555555555555" }),
      admin.header,
    ),
    undefined,
  );
  assert.equal(res.status, 200);
  await new Promise((r) => setImmediate(r));
  assert.equal(discordRegistrationReads().length, 1, "a changed guild id must still trigger the re-registration task, once");
  assert.equal(fetchCalls.length, 0, "with no bot token stored the task stops before any Discord call");
});

// ════════════════════════════════════════════════════════════════════════════
// PATCH — per-key shape validation that used to be missing: a value the reader
// would silently replace (or that would silently break a downstream consumer)
// must be REFUSED, never stored behind a 200. Every test here asserts "no write"
// on the bad value, then writes a good one so the accept side is pinned too.
// Distinct keys per test (10s per-key write cooldown, see above).
// ════════════════════════════════════════════════════════════════════════════

test("PATCH: discordPublicKey must be 64 hex chars after trim — a pasted trailing newline is trimmed, a short/non-hex key is refused", async () => {
  // /api/interactions decodes the key with Buffer.from(hex) inside a try/catch
  // that returns "signature invalid": a bad key saved fine and then every
  // Discord interaction answered 401 while command registration (which never
  // reads the key) kept succeeding.
  const admin = await mintSession("ADMIN");
  for (const bad of ["abc", "g".repeat(64), "0123456789abcdef".repeat(4) + "0", "not hex at all but sixty-four characters long, honest, really it is!!"]) {
    const res = await PATCH(patchReq(JSON.stringify({ discordPublicKey: bad }), admin.header), undefined);
    assert.equal(res.status, 400, `"${bad.slice(0, 16)}…" must be refused`);
    assert.deepEqual(await res.json(), { error: 'Setting "discordPublicKey" must be a 64-character hexadecimal Ed25519 public key' });
  }
  assert.equal(upsertFor("discordPublicKey").length, 0, "no malformed key may be persisted");

  const hex = "0123456789abcdef".repeat(4).toUpperCase().slice(0, 32) + "0123456789abcdef".repeat(2);
  const res = await PATCH(patchReq(JSON.stringify({ discordPublicKey: `  ${hex}\n` }), admin.header), undefined);
  assert.equal(res.status, 200, "a valid key with pasted whitespace is accepted");
  assert.equal(upsertFor("discordPublicKey").length, 1);
  assert.equal(upsertFor("discordPublicKey")[0].create.value, hex, "the TRIMMED key is what reaches the DB (a leading space breaks Buffer.from(hex))");
});

test("PATCH: NUMERIC_BOUNDS — a non-digit or out-of-range integer setting → 400 (never stored for the reader to silently replace)", async () => {
  const admin = await mintSession("ADMIN");
  // "9O" (letter O) used to be Saved and read by the retention purge as 0 = OFF.
  let res = await PATCH(patchReq(JSON.stringify({ playHistoryRetentionDays: "9O" }), admin.header), undefined);
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: '"playHistoryRetentionDays" must be an integer between 0 and 3650' });
  // "150" was Saved (and audited) while play-history.ts read it back as the 80 default.
  res = await PATCH(patchReq(JSON.stringify({ playHistoryWatchedThreshold: "150" }), admin.header), undefined);
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: '"playHistoryWatchedThreshold" must be an integer between 0 and 100' });
  // Negative / exponent / zero-below-floor shapes, across three more bounded keys.
  res = await PATCH(patchReq(JSON.stringify({ quotaLimit: "-5" }), admin.header), undefined);
  assert.equal(res.status, 400);
  res = await PATCH(patchReq(JSON.stringify({ maxPushSubscriptions: "0" }), admin.header), undefined);
  assert.equal(res.status, 400);
  res = await PATCH(patchReq(JSON.stringify({ deletionVoteThreshold: "1e3" }), admin.header), undefined);
  assert.equal(res.status, 400);
  assert.equal(upsertCalls.length, 0, "no out-of-range value may reach the DB");
  // In-range values are stored verbatim (both edges of the retention range).
  res = await PATCH(
    patchReq(JSON.stringify({ playHistoryRetentionDays: "0", playHistoryWatchedThreshold: "100", quotaLimit: "25" }), admin.header),
    undefined,
  );
  assert.equal(res.status, 200);
  assert.equal(upsertFor("playHistoryRetentionDays")[0]?.create.value, "0", "0 (= keep forever) is inside the range");
  assert.equal(upsertFor("playHistoryWatchedThreshold")[0]?.create.value, "100");
  assert.equal(upsertFor("quotaLimit")[0]?.create.value, "25");
});

test("PATCH: a session duration outside 60..7776000 → 400 — it is REFUSED, not silently rewritten to 3600 / the cap", async () => {
  // The old loop stored "3600" for "30"/"abc" and 7776000 for anything larger
  // while answering 200 {ok:true}: the form said Saved, the audit `after`
  // recorded the rewritten number, and the typed value was never saved.
  const admin = await mintSession("ADMIN");
  for (const [key, bad] of [["sessionDefaultDuration", "30"], ["sessionMobileDuration", "abc"], ["sessionMaxDuration", "7776001"]] as const) {
    const res = await PATCH(patchReq(JSON.stringify({ [key]: bad }), admin.header), undefined);
    assert.equal(res.status, 400, `${key}=${bad} must be refused`);
    assert.deepEqual(await res.json(), { error: `"${key}" must be an integer between 60 and 7776000` });
  }
  assert.equal(upsertCalls.length, 0, "a rewritten substitute must never be written in place of the refused value");
  assert.equal(auditAttempts.length, 0, "and nothing is audited for a refused save");
  // Both edges are accepted VERBATIM — no clamp on the write side.
  const res = await PATCH(
    patchReq(JSON.stringify({ sessionDefaultDuration: "60", sessionMaxDuration: "7776000" }), admin.header),
    undefined,
  );
  assert.equal(res.status, 200);
  assert.equal(upsertFor("sessionDefaultDuration")[0]?.create.value, "60");
  assert.equal(upsertFor("sessionMaxDuration")[0]?.create.value, "7776000");
});

test("PATCH: BOOLEAN_KEYS — every boolean switch stores only \"true\"/\"false\"; \"yes\" on maintenanceEnabled is refused and NOT audited as a toggle", async () => {
  // The audit action keyed on the KEY's presence, so `maintenanceEnabled: "yes"`
  // wrote a MAINTENANCE_TOGGLE row while maintenance.ts (=== "true") stayed off.
  const admin = await mintSession("ADMIN");
  for (const [key, bad] of [["maintenanceEnabled", "yes"], ["enableUserEmails", "1"], ["feature.page.top", "on"], ["trashSyncNaming", "TRUE"]] as const) {
    const res = await PATCH(patchReq(JSON.stringify({ [key]: bad }), admin.header), undefined);
    assert.equal(res.status, 400, `${key}=${bad} must be refused`);
    assert.deepEqual(await res.json(), { error: `Setting "${key}" must be "true" or "false"` });
  }
  assert.equal(upsertCalls.length, 0);
  assert.equal(auditAttempts.filter((a) => a.action === "MAINTENANCE_TOGGLE").length, 0, "a refused value must not be audited as a toggle");
  // Both literals write, and "false" is the OFF direction that matters.
  let res = await PATCH(patchReq(JSON.stringify({ maintenanceEnabled: "true", enableUserEmails: "false" }), admin.header), undefined);
  assert.equal(res.status, 200);
  assert.equal(upsertFor("maintenanceEnabled")[0]?.create.value, "true");
  assert.equal(upsertFor("enableUserEmails")[0]?.create.value, "false");
  assert.equal(auditRows.at(-1)?.action, "MAINTENANCE_TOGGLE", "a real toggle is audited as one");
  // A rate-limit cap is digits-only too: parseInt("1e3") is 1, which passed the range.
  res = await PATCH(patchReq(JSON.stringify({ rateLimitIssues: "1e3" }), admin.header), undefined);
  assert.equal(res.status, 400);
  assert.equal(upsertFor("rateLimitIssues").length, 0);
});

test("PATCH: requireMfaForAdmins is a cooldown-exempt switch — flipping on then off within 10s both land", async () => {
  // Every other standalone toggle is exempt; this one 429'd on the undo click,
  // so the switch snapped back to the state the admin had just tried to leave.
  const admin = await mintSession("ADMIN");
  const on = await PATCH(patchReq(JSON.stringify({ requireMfaForAdmins: "true" }), admin.header), undefined);
  assert.equal(on.status, 200);
  const off = await PATCH(patchReq(JSON.stringify({ requireMfaForAdmins: "false" }), admin.header), undefined);
  assert.equal(off.status, 200, "the undo click must not hit the per-key cooldown");
  assert.deepEqual(upsertFor("requireMfaForAdmins").map((u) => u.create.value), ["true", "false"]);
});

test("PATCH: an empty siteTitle is WRITTEN — clearing the site name restores the default instead of lying Saved", async () => {
  // siteUrl was made clearable; its twin form was left behind, so emptying the
  // name answered ok with zero upserts. Every reader falls back with || "Summonarr".
  // siteTitle was written by an earlier test; step past the 10s per-key cooldown.
  settings.set("siteTitle", "Old Custom Name");
  const admin = await mintSession("ADMIN");
  const realNow = Date.now;
  Date.now = () => realNow() + 60_000;
  let res: Response;
  try {
    res = await PATCH(patchReq(JSON.stringify({ siteTitle: "" }), admin.header), undefined);
  } finally {
    Date.now = realNow;
  }
  assert.equal(res.status, 200);
  assert.equal(upsertFor("siteTitle")[0]?.create.value, "", "the clear must reach the database");
  assert.equal(settings.get("siteTitle"), "");
});

test("PATCH: vapidPrivateKey and the trash refresh bookkeeping rows are not admin-writable (silently ignored like any unknown key)", async () => {
  // vapidPrivateKey is generated by push.ts as half of a pair — a lone admin-typed
  // private half mismatched the stored public key and every web-push send failed.
  // trashLastRefreshAt is written by trash.ts; an admin value there read as NaN.
  const admin = await mintSession("ADMIN");
  const res = await PATCH(
    patchReq(JSON.stringify({ vapidPrivateKey: "attacker-private-half", trashLastRefreshAt: "yesterday", trashLastRefreshTruncatedAt: "x" }), admin.header),
    undefined,
  );
  assert.equal(res.status, 200);
  assert.equal(upsertCalls.length, 0, "none of the three may reach the DB");
});

// ── clearing the Discord app ids and the public site URL ────────────────────

test("PATCH: an empty discordGuildId / discordClientId / discordPublicKey / siteUrl is WRITTEN, not skipped", async () => {
  // Each has a real meaning when blank — a blank guild id is the documented
  // switch to GLOBAL command registration, a blank client id / public key turns
  // the bot off, and a blank siteUrl falls back to the request origin / AUTH_URL.
  // They used to be dropped by the empty-value filter while the route still
  // answered ok, so the form said "Saved", the old value stayed live, and the
  // form's own saved-state then made the change impossible to retry.
  // discordGuildId was submitted by the re-registration test above; step the
  // clock past the route's 10s per-key cooldown instead of depending on order.
  settings.set("discordGuildId", "222222222222222222");
  settings.set("discordClientId", "111111111111111111");
  settings.set("discordPublicKey", "abcdef0123456789");
  settings.set("siteUrl", "https://old.example.com");
  const admin = await mintSession("ADMIN");
  const realNow = Date.now;
  const offset = 60_000;
  Date.now = () => realNow() + offset;
  let res: Response;
  try {
    res = await PATCH(
      patchReq(
        JSON.stringify({ discordGuildId: "", discordClientId: "", discordPublicKey: "", siteUrl: "" }),
        admin.header,
      ),
      undefined,
    );
  } finally {
    Date.now = realNow;
  }
  assert.equal(res.status, 200);
  for (const key of ["discordGuildId", "discordClientId", "discordPublicKey", "siteUrl"]) {
    const write = upsertFor(key)[0];
    assert.ok(write, `clearing ${key} must reach the database`);
    assert.equal(write.create.value, "", `${key} must be stored empty, not left at its previous value`);
  }
});

test("PATCH: a blank discordBotToken (the form's explicit Remove) is written, while the bare mask is never stored", async () => {
  const { MASKED_VALUE } = await import("../src/lib/settings-registry.ts");
  settings.set("discordBotToken", "live-bot-token-to-remove");
  const admin = await mintSession("ADMIN");
  const realNow = Date.now;
  Date.now = () => realNow() + 120_000;
  try {
    const mask = await PATCH(patchReq(JSON.stringify({ discordBotToken: MASKED_VALUE }), admin.header), undefined);
    assert.equal(mask.status, 200);
    assert.equal(upsertFor("discordBotToken").length, 0, "an echoed mask must never overwrite the token");
    Date.now = () => realNow() + 240_000;
    const res = await PATCH(patchReq(JSON.stringify({ discordBotToken: "" }), admin.header), undefined);
    assert.equal(res.status, 200);
  } finally {
    Date.now = realNow;
  }
  const write = upsertFor("discordBotToken")[0];
  assert.ok(write, "removing the bot token must reach the database");
  assert.equal(write.create.value, "");
});

// ════════════════════════════════════════════════════════════════════════════
// PATCH — the MDBList plan (mdblist-plan.ts)
// ════════════════════════════════════════════════════════════════════════════

test("PATCH: mdblistPlan accepts only auto or a known plan, and a save applies at once (no 30s stale memo)", async () => {
  const { getMdblistUsageSnapshot } = await import("../src/lib/mdblist.ts");
  const admin = await mintSession("ADMIN");

  const bad = await PATCH(patchReq(JSON.stringify({ mdblistPlan: "gold" }), admin.header), undefined);
  assert.equal(bad.status, 400);
  assert.deepEqual(await bad.json(), { error: "\"mdblistPlan\" must be auto or one of MDBList's plans" });
  assert.equal(upsertFor("mdblistPlan").length, 0, "an unknown plan is never stored (it would read back as auto)");

  // Prime the memo with the current choice (nothing stored ⇒ auto).
  assert.equal((await getMdblistUsageSnapshot()).plan, "auto");

  const ok = await PATCH(patchReq(JSON.stringify({ mdblistPlan: "plus" }), admin.header), undefined);
  assert.equal(ok.status, 200);
  assert.equal(upsertFor("mdblistPlan").at(-1)?.create.value, "plus");
  assert.equal(
    (await getMdblistUsageSnapshot()).plan,
    "plus",
    "the route drops the plan memo, so the budget follows the save immediately",
  );
});

test("PATCH: saving a new OMDb or MDBList key ends a quota stop the old key earned, at once", async () => {
  const mdblist = await import("../src/lib/mdblist.ts");
  const omdb = await import("../src/lib/omdb.ts");
  const dns = (await import("node:dns/promises")).default as { lookup: unknown };
  const realLookup = dns.lookup;
  dns.lookup = async () => [{ address: "93.184.216.34", family: 4 }];
  settings.set("mdblistApiKey", "spent-mdblist-key");
  settings.set("omdbApiKey", "spent-omdb-key");
  respond = () => okJson({ error: "Daily API limit exceeded!" }, 429);
  try {
    mdblist.reloadMdblistApiKey();
    omdb.reloadOmdbApiKey();
    await new Promise((r) => setImmediate(r));
    await mdblist.fetchAndCacheMdblistForTmdb(603, "movie", "mdblist:tmdb:movie:603");
    await omdb.getOmdbRatings("tt0133093").catch(() => {});
  } finally {
    dns.lookup = realLookup;
  }
  assert.equal(mdblist.isMdblistQuotaLocked(), true, "precondition");
  assert.equal(omdb.isOmdbQuotaLocked(), true, "precondition");

  const admin = await mintSession("ADMIN");
  const res = await PATCH(
    patchReq(JSON.stringify({ mdblistApiKey: "new-mdblist-key", omdbApiKey: "new-omdb-key" }), admin.header),
    undefined,
  );
  assert.equal(res.status, 200);
  await new Promise((r) => setImmediate(r));
  assert.equal(mdblist.isMdblistQuotaLocked(), false);
  assert.equal(omdb.isOmdbQuotaLocked(), false);
});

// ════════════════════════════════════════════════════════════════════════════
// PATCH — the Trakt Client ID Remove, and audit details that always fit
// ════════════════════════════════════════════════════════════════════════════

// Steps past the route's 10s per-key cooldown left by any earlier test,
// including an earlier patchLater (each call lands further ahead).
let laterOffsetMs = 0;
async function patchLater(body: Record<string, string>, header: Record<string, string>): Promise<Response> {
  const realNow = Date.now;
  laterOffsetMs += 10 * 60_000;
  const offset = laterOffsetMs;
  Date.now = () => realNow() + offset;
  try {
    return await PATCH(patchReq(JSON.stringify(body), header), undefined);
  } finally {
    Date.now = realNow;
  }
}

test("PATCH: an empty traktClientId is WRITTEN — the Trakt form's Remove must clear the id, like the secret", async () => {
  // ApiKeySettingForm's Remove sends "" and shows "Removed" on any 2xx. The id
  // was missing from CLEARABLE_KEYS, so the blank was dropped, the route said
  // ok with no write, and the old app id kept driving Trakt.
  settings.set("traktClientId", "live-client-id");
  settings.set("traktClientSecret", "live-client-secret");
  const admin = await mintSession("ADMIN");
  const res = await patchLater({ traktClientId: "", traktClientSecret: "" }, admin.header);
  assert.equal(res.status, 200);
  for (const key of ["traktClientId", "traktClientSecret"]) {
    assert.equal(upsertFor(key)[0]?.create.value, "", `clearing ${key} must reach the database`);
    assert.equal(settings.get(key), "");
  }
  const details = JSON.parse(auditRows[0].details as string);
  assert.deepEqual(details.keys, ["traktClientId", "traktClientSecret"]);
  assert.equal(details.before.traktClientId, "[redacted]", "a secret never reaches the audit row");
});

test("PATCH: an empty trashGithubToken is WRITTEN — the TRaSH token card's Remove must clear the stored token", async () => {
  // The card had no way to remove a token, and a blank for this key was
  // dropped as a non-clearable empty, so a stored token could never go.
  settings.set("trashGithubToken", "ghp_live_token");
  const admin = await mintSession("ADMIN");
  const res = await patchLater({ trashGithubToken: "" }, admin.header);
  assert.equal(res.status, 200);
  const body = await res.json() as { ignored?: string[] };
  assert.equal(body.ignored, undefined, "the blank is not reported as ignored");
  assert.equal(upsertFor("trashGithubToken")[0]?.create.value, "", "clearing the token must reach the database");
  assert.equal(settings.get("trashGithubToken"), "");
  const details = JSON.parse(auditRows[0].details as string);
  assert.deepEqual(details.keys, ["trashGithubToken"]);
  assert.equal(details.before.trashGithubToken, "[redacted]", "the token never reaches the audit row");
  assert.ok(!JSON.stringify(details).includes("ghp_live_token"));
});

test("PATCH: a long MOTD body saves — each audited value is cut with a length marker so details fits VarChar(8000)", async () => {
  // A stored 4,200-char body plus the new one made details ~8.8k characters:
  // the in-transaction audit insert failed and every MOTD save answered 500.
  const oldBody = "b".repeat(4200);
  const newBody = "c".repeat(4300);
  settings.set("motdBody", oldBody);
  settings.set("motdTitle", "Notice");
  const admin = await mintSession("ADMIN");
  const res = await patchLater({ motdEnabled: "true", motdTitle: "Notice!", motdBody: newBody }, admin.header);
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(upsertFor("motdBody")[0]?.create.value, newBody, "the setting itself is saved whole");
  assert.equal(auditRows.length, 1);
  const raw = auditRows[0].details as string;
  assert.ok(raw.length <= AUDIT_DETAILS_COLUMN);
  const details = JSON.parse(raw);
  assert.deepEqual(details.keys, ["motdEnabled", "motdTitle", "motdBody"]);
  assert.equal(details.before.motdBody, `${"b".repeat(1000)}… [4200 chars]`);
  assert.equal(details.after.motdBody, `${"c".repeat(1000)}… [4300 chars]`);
  assert.equal(details.before.motdTitle, "Notice", "a short value is kept as it is");
  assert.equal(details.after.motdTitle, "Notice!");
});

// The save's audit row is written inside its transaction, and it used to be
// built by hand there, skipping the control-character strip every other audit row
// gets on the attacker-controlled User-Agent.
test("PATCH: the settings audit row strips control characters from the User-Agent like every audit row", async () => {
  const admin = await mintSession("ADMIN");
  // A header value is a byte string, so this is what a client can send: C0/C1
  // controls (ESC starts an ANSI sequence in an operator's terminal) and DEL.
  const ua = "Mozilla/5.0 \u001b[31mred\u0007\u009b\u007f";
  const res = await patchLater({ motdTitle: "UA check" }, { ...admin.header, "user-agent": ua });
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(auditRows.length, 1);
  const stored = String(auditRows[0].userAgent);
  assert.ok(stored.startsWith("Mozilla/5.0"), `fixture sanity: the header reached the row (${JSON.stringify(stored)})`);
  assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(stored), `unsanitized User-Agent stored: ${JSON.stringify(stored)}`);
});

test("PATCH: many long values at once still fit — values are cut harder, and secrets stay [redacted]", async () => {
  const long: Record<string, string> = {
    motdBody: "d".repeat(4800),
    motdTitle: "e".repeat(1900),
    maintenanceMessage: "f".repeat(1900),
    plexMoviePathStripPrefix: `/${"g".repeat(1899)}`,
  };
  for (const [k, v] of Object.entries(long)) settings.set(k, v.toUpperCase());
  settings.set("omdbApiKey", "old-omdb-key");
  const admin = await mintSession("ADMIN");
  const res = await patchLater({ ...long, omdbApiKey: "new-omdb-key" }, admin.header);
  assert.equal(res.status, 200, await res.clone().text());
  const raw = auditRows[0].details as string;
  assert.ok(raw.length <= AUDIT_DETAILS_COLUMN);
  const details = JSON.parse(raw);
  assert.deepEqual(details.keys, [...Object.keys(long), "omdbApiKey"]);
  for (const [k, v] of Object.entries(long)) {
    assert.equal(details.after[k], `${v.slice(0, 100)}… [${v.length} chars]`, k);
    assert.equal(details.before[k], `${v.toUpperCase().slice(0, 100)}… [${v.length} chars]`, k);
  }
  assert.equal(details.before.omdbApiKey, "[redacted]");
  assert.equal(details.after.omdbApiKey, "[redacted]");
  assert.ok(!raw.includes("omdb-key"), "no secret value in the audit row");
});

// ════════════════════════════════════════════════════════════════════════════
// disableLocalLogin — never without another way in
// ════════════════════════════════════════════════════════════════════════════

test("PATCH disableLocalLogin: refused (400, no write) with no Plex, Jellyfin or SSO sign-in configured; allowed once one is; switching it back is always allowed", async () => {
  const { processSingleton } = await import("../src/lib/process-singleton.ts");
  const cooldowns = processSingleton("settings:lastKeyWriteAt", () => new Map<string, number>());
  const saved = { issuer: process.env.OIDC_ISSUER, id: process.env.OIDC_CLIENT_ID, secret: process.env.OIDC_CLIENT_SECRET };
  delete process.env.OIDC_ISSUER;
  delete process.env.OIDC_CLIENT_ID;
  delete process.env.OIDC_CLIENT_SECRET;
  const write = async (value: string) => {
    cooldowns.delete("disableLocalLogin"); // each case writes the same key
    const admin = await mintSession("ADMIN");
    return PATCH(patchReq(JSON.stringify({ disableLocalLogin: value }), admin.header), undefined);
  };
  try {
    const refused = await write("true");
    assert.equal(refused.status, 400);
    assert.match((await refused.json()).error, /before disabling local login/);
    assert.equal(upsertFor("disableLocalLogin").length, 0, "nothing written");
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(auditAttempts.length, 0);

    // Turning local login back ON never needs a provider.
    assert.equal((await write("false")).status, 200);
    assert.equal(upsertFor("disableLocalLogin")[0]?.create.value, "false");

    // A configured Jellyfin server (URL + key) is a way in.
    settings.set("jellyfinUrl", "http://10.0.0.9:8096");
    settings.set("jellyfinApiKey", "jf-key");
    assert.equal((await write("true")).status, 200);

    // So is SSO, on its own.
    settings.clear();
    process.env.OIDC_ISSUER = "https://idp.example.com";
    process.env.OIDC_CLIENT_ID = "summonarr";
    process.env.OIDC_CLIENT_SECRET = "oidc-secret";
    assert.equal((await write("true")).status, 200);
  } finally {
    for (const [k, v] of [["OIDC_ISSUER", saved.issuer], ["OIDC_CLIENT_ID", saved.id], ["OIDC_CLIENT_SECRET", saved.secret]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

// ════════════════════════════════════════════════════════════════════════════
// PATCH — a resent value is not a change; a save with nothing to do does nothing
// ════════════════════════════════════════════════════════════════════════════

test("PATCH: Save & Test again right after a save resends the URL — it re-tests and returns the version, with no second write, audit row or 429", async () => {
  // arr-form's Save & Test always posts the URL. Treated as a change, the
  // re-test was audited with identical before/after, flushed the arr snapshots
  // and hit the 10s cooldown the first save had just armed: a 429 instead of a
  // test result.
  settings.set("radarrUrl", "http://10.0.0.8:7878");
  settings.set("radarrApiKey", "stored-radarr-key");
  respond = (url) => {
    if (url.hostname === "10.0.0.7" && url.pathname === "/api/v3/system/status") return okJson({ version: "5.9.0", appName: "Radarr" });
    throw new Error(`unexpected fetch ${url}`);
  };
  const admin = await mintSession("ADMIN");
  const body = JSON.stringify({ radarrUrl: "http://10.0.0.7:7878", radarrApiKey: "stored-radarr-key" });
  for (const attempt of ["the save", "the immediate re-test"]) {
    const res = await PATCH(patchReq(body, admin.header), undefined);
    assert.equal(res.status, 200, `${attempt} is not throttled`);
    assert.deepEqual(await res.json(), { ok: true, radarrVersion: "5.9.0" }, `${attempt} tests the new URL with the stored key`);
  }
  assert.equal(fetchCalls.length, 2, "one probe per press");
  assert.deepEqual(upsertCalls.map((u) => u.create.value), ["http://10.0.0.7:7878"], "written once — the re-test changed nothing");
  assert.equal(auditAttempts.length, 1, "and audited once, not again with identical before/after");
});

test("PATCH: a new server address with the key left masked is refused (400) — the stored key is never sent to the new address", async () => {
  settings.set("radarrUrl", "http://10.0.0.8:7878");
  settings.set("radarrApiKey", "stored-radarr-key");
  respond = (url) => {
    throw new Error(`unexpected fetch ${url}`);
  };
  const admin = await mintSession("ADMIN");
  const res = await PATCH(patchReq(JSON.stringify({ radarrUrl: "http://10.0.0.66:7878", radarrApiKey: MASK }), admin.header), undefined);
  assert.equal(res.status, 400);
  assert.equal(fetchCalls.length, 0, "nothing was sent to the new address");
  assert.equal(upsertCalls.length, 0, "nothing was written");
  assert.equal(settings.get("radarrUrl"), "http://10.0.0.8:7878");
});

test("PATCH: an empty body, an all-masked body and an all-unchanged body answer {ok:true} with no write and no audit row", async () => {
  settings.set("omdbApiKey", "stored-omdb");
  settings.set("motdTitle", "Hello");
  const admin = await mintSession("ADMIN");
  for (const body of [{}, { omdbApiKey: MASK, smtpPassword: MASK }, { motdTitle: "Hello" }]) {
    const res = await PATCH(patchReq(JSON.stringify(body), admin.header), undefined);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true }, JSON.stringify(body));
  }
  assert.equal(upsertCalls.length, 0);
  assert.equal(auditAttempts.length, 0, "an empty SETTINGS_CHANGE row (keys: []) used to be written");
  assert.equal(settings.get("omdbApiKey"), "stored-omdb");
});

test("PATCH: a blank for a key that can't be cleared is reported in `ignored` (when it would have replaced a stored value) and writes nothing", async () => {
  // The SMTP password is masked on GET and edited through the mask echo, so a
  // blank submit can't be told from an echo; it must never wipe the secret —
  // but the answer must not pretend it was saved either.
  settings.set("smtpPassword", "live-smtp-password");
  settings.set("smtpPort", "587");
  const admin = await mintSession("ADMIN");
  const res = await patchLater({ smtpPort: "", smtpPassword: "", siteTitle: "Blanks" }, admin.header);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, ignored: ["smtpPort", "smtpPassword"] });
  assert.equal(settings.get("smtpPassword"), "live-smtp-password");
  assert.equal(settings.get("smtpPort"), "587", "email.ts reads a blank port as invalid, so it stays non-clearable");
  assert.deepEqual(upsertCalls.map((u) => u.where.key), ["siteTitle"]);
});

// ════════════════════════════════════════════════════════════════════════════
// PATCH — blanks that mean something are written
// ════════════════════════════════════════════════════════════════════════════

test("PATCH: blanking the quota, vote threshold, rate limits, push cap, session lengths or Resend sender is WRITTEN (blank = off / the default)", async () => {
  // Each used to answer {ok:true} with no write: the form said Saved, a reload
  // showed the old number, and the old limit stayed in force.
  const seeded: Record<string, string> = {
    quotaLimit: "5",
    deletionVoteThreshold: "3",
    rateLimitRegister: "9",
    rateLimitRequests: "30",
    rateLimitIssues: "12",
    maxPushSubscriptions: "8",
    sessionDefaultDuration: "7200",
    sessionMobileDuration: "86400",
    sessionMaxDuration: "604800",
    resendFrom: "Media <media@example.com>",
  };
  for (const [k, v] of Object.entries(seeded)) settings.set(k, v);
  const admin = await mintSession("ADMIN");
  const res = await patchLater(Object.fromEntries(Object.keys(seeded).map((k) => [k, ""])), admin.header);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  for (const key of Object.keys(seeded)) {
    assert.equal(upsertFor(key)[0]?.create.value, "", `clearing ${key} must reach the database`);
  }
});

// ════════════════════════════════════════════════════════════════════════════
// PATCH — values that were stored unchecked
// ════════════════════════════════════════════════════════════════════════════

test("PATCH: the Plex admin token and account email are written only by Connect Plex — a PATCH of either is refused", async () => {
  // savePlexAdminToken validates against plex.tv, writes both rows together
  // and clears PlexTokenCache. Through this route a stale admin email stayed on
  // the sign-in allow list.
  settings.set("plexAdminEmail", "owner@example.com");
  const admin = await mintSession("ADMIN");
  for (const body of [{ plexAdminToken: "new-plex-token" }, { plexAdminEmail: "someone@example.com" }]) {
    const res = await PATCH(patchReq(JSON.stringify(body), admin.header), undefined);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match((await res.json()).error, /Connect Plex/);
  }
  assert.equal(upsertCalls.length, 0);
  // The masked token and the unchanged email (what a GET echo carries) are fine.
  const echo = await PATCH(patchReq(JSON.stringify({ plexAdminToken: MASK, plexAdminEmail: "owner@example.com" }), admin.header), undefined);
  assert.equal(echo.status, 200);
  assert.equal(upsertCalls.length, 0);
});

test("PATCH: SMTP port, polling interval, profile ids, quota period, email backend and library lists are validated — a bad value is refused with no write", async () => {
  const admin = await mintSession("ADMIN");
  const cases: Array<[Record<string, string>, RegExp]> = [
    [{ smtpPort: "abc" }, /"smtpPort" must be an integer between 1 and 65535/],
    [{ smtpPort: "70000" }, /"smtpPort" must be an integer between 1 and 65535/],
    [{ playHistoryPollingInterval: "1" }, /"playHistoryPollingInterval" must be an integer between 5 and 600/],
    [{ radarrQualityProfileId: "HD-1080p" }, /"radarrQualityProfileId" must be a positive integer/],
    [{ sonarr4kQualityProfileId: "0" }, /"sonarr4kQualityProfileId" must be a positive integer/],
    [{ quotaPeriod: "year" }, /"quotaPeriod" must be one of: day, week, month/],
    [{ emailBackend: "foo" }, /"emailBackend" must be one of: smtp, resend/],
    [{ jellyfinLibraries: "abc123&IncludeItemTypes=Person" }, /"jellyfinLibraries" must be a comma-separated list of library ids/],
    [{ plexLibraries: "1,2/../3" }, /"plexLibraries" must be a comma-separated list of library ids/],
  ];
  for (const [body, error] of cases) {
    const res = await PATCH(patchReq(JSON.stringify(body), admin.header), undefined);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match((await res.json()).error, error);
  }
  assert.equal(upsertCalls.length, 0, "no bad value may reach the DB");

  const ok = await patchLater({
    smtpPort: "465",
    playHistoryPollingInterval: "30",
    sonarrQualityProfileId: "4",
    quotaPeriod: "month",
    jellyfinLibraries: "f137a2dd21bbc1b99aa5c0f6bf02a805, 9d7ad6afe9afa2dab1a2f6e00ad28fa6",
    plexLibraries: "1,2",
  }, admin.header);
  assert.equal(ok.status, 200, await ok.clone().text());
  assert.equal(upsertCalls.length, 6, "each valid value is stored");
});

test("PATCH: a secret that still carries the mask's bullets is refused — only the exact mask means \"keep\"", async () => {
  // The API-key form held the mask as the field's value, so a key pasted with
  // the caret at the end was saved as "••••••••<key>".
  settings.set("omdbApiKey", "stored-omdb-key");
  const admin = await mintSession("ADMIN");
  const bad = await PATCH(patchReq(JSON.stringify({ omdbApiKey: `${MASK}abc123` }), admin.header), undefined);
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /masked placeholder/);
  const keep = await PATCH(patchReq(JSON.stringify({ omdbApiKey: MASK }), admin.header), undefined);
  assert.equal(keep.status, 200);
  assert.equal(upsertCalls.length, 0);
  assert.equal(settings.get("omdbApiKey"), "stored-omdb-key");
});

// ════════════════════════════════════════════════════════════════════════════
// PATCH — the email probe tests the submitted config and caps the upstream text
// ════════════════════════════════════════════════════════════════════════════

test("PATCH: a failing email test answers 422 with the upstream text cut to a few hundred characters, and writes nothing", async () => {
  // An SMTP reply can be up to 1 MB; it is passed through to the admin as is,
  // so it is capped. The stored port below makes email.ts throw before any
  // socket, with the whole value in its message.
  settings.set("smtpPort", "9".repeat(20_000));
  const admin = await mintSession("ADMIN", "admin@example.com");
  const res = await patchLater({ emailBackend: "smtp", smtpHost: "192.0.2.10" }, admin.header);
  assert.equal(res.status, 422);
  const body = (await res.json()) as { ok: boolean; smtpError: string };
  assert.equal(body.ok, false);
  assert.match(body.smtpError, /^Invalid SMTP port: 9+… \[20019 chars\]$/);
  assert.ok(body.smtpError.length < 600, `smtpError is ${body.smtpError.length} chars`);
  assert.equal(upsertCalls.length, 0, "the email settings are not written when the test fails");
  assert.equal(auditAttempts.length, 0);
});

test("PATCH: the email test runs against the SUBMITTED settings, not the stored ones", async () => {
  // Both hosts are refused by email.ts's SMTP host policy (link-local) before
  // any socket; the error names the host that was tested.
  settings.set("smtpHost", "169.254.1.1");
  settings.set("smtpPort", "587");
  const admin = await mintSession("ADMIN", "admin@example.com");
  const res = await patchLater({ emailBackend: "smtp", smtpHost: "169.254.169.254" }, admin.header);
  assert.equal(res.status, 422);
  assert.match(((await res.json()) as { smtpError: string }).smtpError, /169\.254\.169\.254/, "the submitted host was tested");
  assert.equal(settings.get("smtpHost"), "169.254.1.1", "the stored host is untouched");
  assert.equal(upsertCalls.length, 0);
});

test("PATCH: a stored SMTP password never follows the host to another server", async () => {
  settings.set("smtpHost", "smtp.old.example");
  settings.set("smtpUser", "mailer");
  settings.set("smtpPassword", "stored-smtp-password");
  settings.set("smtpPort", "587");
  const admin = await mintSession("ADMIN", "admin@example.com");

  // A new host alone is refused before any test email or write.
  const moved = await patchLater({ emailBackend: "smtp", smtpHost: "169.254.169.254" }, admin.header);
  assert.equal(moved.status, 400);
  const body = (await moved.json()) as { error: string; smtpError: string };
  assert.equal(body.error, "Enter the API key again when you change the server address.");
  assert.equal(body.smtpError, body.error, "the email form reads smtpError");
  assert.equal(settings.get("smtpHost"), "smtp.old.example");
  assert.equal(upsertCalls.length, 0);

  // The same host resent is no move: the request reaches the email test
  // (refused by email.ts's link-local policy, so 422, never 400).
  settings.set("smtpHost", "169.254.1.1");
  const same = await patchLater({ emailBackend: "smtp", smtpHost: "169.254.1.1" }, admin.header);
  assert.equal(same.status, 422);

  // A new host WITH a new password goes on to the test email.
  const withPassword = await patchLater(
    { emailBackend: "smtp", smtpHost: "169.254.169.254", smtpPassword: "new-password" },
    admin.header,
  );
  assert.equal(withPassword.status, 422);
  assert.match(((await withPassword.json()) as { smtpError: string }).smtpError, /169\.254\.169\.254/);

  // No stored password: a host change has nothing to carry.
  settings.delete("smtpPassword");
  const noSecret = await patchLater({ emailBackend: "smtp", smtpHost: "169.254.169.254" }, admin.header);
  assert.equal(noSecret.status, 422);
  assert.equal(upsertCalls.length, 0);
});

test("storedSecretWouldMoveHosts: host names compare without case or a root dot", async () => {
  const { storedSecretWouldMoveHosts } = await import("../src/lib/settings-key-rebind.ts");
  assert.equal(storedSecretWouldMoveHosts("smtp.example.com", "SMTP.Example.com.", "pw", undefined), false);
  assert.equal(storedSecretWouldMoveHosts("smtp.example.com", "smtp.other.com", "pw", undefined), true);
  assert.equal(storedSecretWouldMoveHosts("smtp.example.com", "smtp.other.com", "pw", "new"), false);
  assert.equal(storedSecretWouldMoveHosts("smtp.example.com", "smtp.other.com", undefined, undefined), false);
  assert.equal(storedSecretWouldMoveHosts(undefined, "smtp.other.com", "pw", undefined), true);
  assert.equal(storedSecretWouldMoveHosts("smtp.example.com", undefined, "pw", undefined), false);
});

// ════════════════════════════════════════════════════════════════════════════
// PATCH — the statistics time zone (stats-time-zone.ts)
// ════════════════════════════════════════════════════════════════════════════

test("PATCH: statsTimeZone stores only a named zone Intl AND Postgres know, canonicalized; anything else is a 400", async () => {
  const admin = await mintSession("ADMIN");
  const refused = { error: "\"statsTimeZone\" must be a time zone name such as America/New_York or UTC" };
  // Not a zone; a bare offset (Postgres would read "+05:00" with the sign
  // flipped); a zone this Postgres doesn't carry.
  zonesUnknownToDb.add("antarctica/troll");
  try {
    for (const value of ["Mars/Olympus_Mons", "+05:00", "-0500", "Antarctica/Troll"]) {
      const res = await patchLater({ statsTimeZone: value }, admin.header);
      assert.equal(res.status, 400, value);
      assert.deepEqual(await res.json(), refused, value);
    }
  } finally {
    zonesUnknownToDb.clear();
  }
  assert.equal(upsertFor("statsTimeZone").length, 0, "a refused zone is never stored");
  assert.equal(auditAttempts.length, 0);

  const ok = await patchLater({ statsTimeZone: "america/new_york" }, admin.header);
  assert.equal(ok.status, 200);
  assert.equal(upsertFor("statsTimeZone").at(-1)?.create.value, "America/New_York", "stored in Intl's canonical spelling");
});

test("PATCH: a blank statsTimeZone clears it, and a save applies to the statistics at once", async () => {
  const { getStatsTimeZone, invalidateStatsTimeZone } = await import("../src/lib/stats-time-zone-data.ts");
  const { processTimeZone } = await import("../src/lib/stats-time-zone.ts");
  invalidateStatsTimeZone();
  const admin = await mintSession("ADMIN");
  assert.equal(await getStatsTimeZone(), processTimeZone(), "unset: the server process's own zone");

  const set = await patchLater({ statsTimeZone: "Asia/Tokyo" }, admin.header);
  assert.equal(set.status, 200);
  assert.equal(await getStatsTimeZone(), "Asia/Tokyo", "the route drops the 15s zone memo on a change");

  const cleared = await patchLater({ statsTimeZone: "" }, admin.header);
  assert.equal(cleared.status, 200);
  assert.equal(upsertFor("statsTimeZone").at(-1)?.create.value, "", "blank is WRITTEN, not skipped");
  assert.equal(await getStatsTimeZone(), processTimeZone(), "and the statistics fall back to the process zone");
});

// ════════════════════════════════════════════════════════════════════════════
// PATCH — play-history settings, probe diagnostics, the stored Discord ids
// ════════════════════════════════════════════════════════════════════════════

test("PATCH: a play-history setting save applies at once (no 15s stale settings memo)", async () => {
  const { getWatchedThreshold, getArcGapDays, invalidatePlayHistorySettings } = await import("../src/lib/play-history.ts");
  invalidatePlayHistorySettings();
  const admin = await mintSession("ADMIN");
  assert.equal(await getWatchedThreshold(), 80, "unset: the default, now memoized");

  const res = await patchLater({ playHistoryWatchedThreshold: "55" }, admin.header);
  assert.equal(res.status, 200);
  assert.equal(await getWatchedThreshold(), 55, "the route drops play-history's settings memo on a change");

  // A save that touches no playHistory* key leaves the memo alone.
  assert.equal(await getArcGapDays(), 14);
  settings.set("playHistoryArcGapDays", "30"); // written behind the memo's back
  assert.equal((await patchLater({ siteTitle: "Elsewhere" }, admin.header)).status, 200);
  assert.equal(await getArcGapDays(), 14, "an unrelated save keeps the memo");
});

test("PATCH: a play-history setting save drops the memoized statistics and /popular rankings (guardrail 19b)", async () => {
  const { currentActivityGeneration, popularCache } = await import("../src/lib/play-history-cache.ts");
  const admin = await mintSession("ADMIN");
  // A ranking computed under the old threshold, still inside its 5-minute TTL.
  popularCache.set("movie:plays", { data: [] as never, expiresAt: Date.now() + 5 * 60_000 });
  const before = currentActivityGeneration();

  assert.equal((await patchLater({ playHistoryWatchedThreshold: "65" }, admin.header)).status, 200);
  assert.ok(currentActivityGeneration() > before, "the generation moves, so in-flight aggregates are not stored");
  assert.equal(popularCache.size, 0, "/popular's ranking under the old threshold is gone");

  // An unrelated save leaves the aggregates alone.
  popularCache.set("movie:plays", { data: [] as never, expiresAt: Date.now() + 5 * 60_000 });
  const after = currentActivityGeneration();
  assert.equal((await patchLater({ siteTitle: "Unrelated" }, admin.header)).status, 200);
  assert.equal(currentActivityGeneration(), after);
  assert.equal(popularCache.size, 1);
  popularCache.clear();
});

test("PATCH: a failed connection test is logged with its cause; the answer keeps the fixed message", async () => {
  const admin = await mintSession("ADMIN");
  respond = () => new Response("nope", { status: 401 });
  const res = await PATCH(
    patchReq(JSON.stringify({ sonarr4kUrl: "http://10.0.0.6:8989", sonarr4kApiKey: "k6" }), admin.header),
    undefined,
  );
  assert.equal(res.status, 422);
  assert.equal(((await res.json()) as { sonarr4kError?: string }).sonarr4kError, "Sonarr 4K connection failed");
  assert.ok(
    warns.some((w) => w.startsWith("[settings] Sonarr 4K connection failed: ") && w.includes("401")),
    `the server log names the cause: ${JSON.stringify(warns)}`,
  );
  assert.ok(!warns.some((w) => w.includes("k6")), "the API key never reaches the log");
});

test("PATCH: the Discord re-registration refuses a stored client id the PATCH itself would refuse", async () => {
  // A row written some other way (an old release, a restore): five digits is a
  // snowflake to no one. The task must stop before calling Discord.
  const dns = (await import("node:dns/promises")).default as { lookup: unknown };
  const realLookup = dns.lookup;
  dns.lookup = async () => { throw new Error("no DNS in unit tests"); };
  try {
    settings.set("discordBotToken", "bot-token");
    settings.set("discordClientId", "12345");
    settings.set("discordGuildId", "666666666666666666");
    const admin = await mintSession("ADMIN");
    const res = await patchLater({ discordGuildId: "777777777777777777" }, admin.header);
    assert.equal(res.status, 200);
    for (let i = 0; i < 50 && !errors.some((e) => e.startsWith("[discord]")); i++) {
      await new Promise((r) => setTimeout(r, 0));
    }
    assert.deepEqual(errors.filter((e) => e.startsWith("[discord]")), ["[discord] Invalid discordClientId — must be a numeric snowflake"]);
    assert.equal(fetchCalls.length, 0, "nothing was sent to Discord");
  } finally {
    dns.lookup = realLookup;
  }
});

// ════════════════════════════════════════════════════════════════════════════
// PATCH — the stored Plex owner token and APNs relay key never follow an address
// ════════════════════════════════════════════════════════════════════════════

// plex.tv is reached through safeFetchTrusted, which resolves the host first;
// a public answer keeps the check off the network.
async function withPublicDns<T>(fn: () => Promise<T>): Promise<T> {
  const dns = (await import("node:dns/promises")).default as { lookup: unknown };
  const realLookup = dns.lookup;
  dns.lookup = async () => [{ address: "93.184.216.34", family: 4 }];
  try {
    return await fn();
  } finally {
    dns.lookup = realLookup;
  }
}

// Every request's X-Plex-Token header, by host and path.
function recordPlexTokens(): Array<{ where: string; token: string | null }> {
  const seen: Array<{ where: string; token: string | null }> = [];
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    seen.push({ where: `${url.hostname}${url.pathname}`, token: new Headers(init?.headers).get("x-plex-token") });
    return inner(input, init);
  }) as typeof fetch;
  restorePlexFetch = () => { globalThis.fetch = inner; };
  return seen;
}
let restorePlexFetch: () => void = () => {};

const OWNED_SERVER = (machineId: string, uri: string) => ({
  name: "Home", provides: "server", owned: true, clientIdentifier: machineId, connections: [{ uri, local: true }],
});

function plexRespond(identities: Record<string, string | null>, owned: unknown[]): (url: URL) => Response {
  return (url) => {
    if (url.pathname === "/identity") {
      const id = identities[url.hostname];
      return id ? okJson({ MediaContainer: { machineIdentifier: id } }) : new Response("bad gateway", { status: 502 });
    }
    if (url.hostname === "plex.tv" && url.pathname === "/api/v2/resources") return okJson(owned);
    throw new Error(`unexpected fetch ${url}`);
  };
}

test("PATCH: a new Plex address is saved only when it is one of the owner token's own servers — identified WITHOUT the token", async () => {
  const admin = await mintSession("ADMIN");
  settings.set("plexAdminToken", "owner-plex-token");
  settings.set("plexServerUrl", "http://192.168.1.10:32400");
  const tokens = recordPlexTokens();
  try {
    await withPublicDns(async () => {
      // Another machine answering at the new address: refused, nothing written,
      // and the owner token never went to it.
      respond = plexRespond({ "192.168.1.66": "someone-elses-server" }, [OWNED_SERVER("machine-home", "http://192.168.1.10:32400")]);
      const foreign = await patchLater({ plexServerUrl: "http://192.168.1.66:32400" }, admin.header);
      assert.equal(foreign.status, 400);
      assert.match(((await foreign.json()) as { error: string }).error, /Connect Plex/);
      assert.equal(settings.get("plexServerUrl"), "http://192.168.1.10:32400");
      assert.equal(upsertCalls.length, 0);
      const toNewHost = tokens.filter((t) => t.where.startsWith("192.168.1.66"));
      assert.ok(toNewHost.length > 0, "the new address was identified");
      assert.ok(toNewHost.every((t) => t.token === null), "no X-Plex-Token header at all — not the owner token, not an empty one");

      // An address that doesn't answer is NOT "another account's server": it is
      // refused as unreachable (502), and plex.tv is never asked.
      respond = plexRespond({}, [OWNED_SERVER("machine-home", "http://192.168.1.10:32400")]);
      const resourcesBefore = fetchCalls.filter((c) => c.url.hostname === "plex.tv").length;
      const dead = await patchLater({ plexServerUrl: "http://192.168.1.77:32400" }, admin.header);
      assert.equal(dead.status, 502);
      assert.match(((await dead.json()) as { error: string }).error, /didn't answer/);
      assert.equal(fetchCalls.filter((c) => c.url.hostname === "plex.tv").length, resourcesBefore);
      assert.equal(upsertCalls.length, 0);

      // The account's own (other) server: saved.
      respond = plexRespond({ "192.168.1.20": "machine-new" }, [
        OWNED_SERVER("machine-home", "http://192.168.1.10:32400"),
        OWNED_SERVER("machine-new", "http://192.168.1.20:32400"),
      ]);
      const own = await patchLater({ plexServerUrl: "http://192.168.1.20:32400" }, admin.header);
      assert.equal(own.status, 200);
      assert.equal(settings.get("plexServerUrl"), "http://192.168.1.20:32400");
      assert.ok(tokens.filter((t) => t.where.startsWith("192.168.1.20")).every((t) => !t.token));
    });
  } finally {
    restorePlexFetch();
  }
});

test("PATCH: a same-origin Plex address edit, or one with no stored token, needs no check", async () => {
  const admin = await mintSession("ADMIN");
  settings.set("plexAdminToken", "owner-plex-token");
  settings.set("plexServerUrl", "http://192.168.1.10:32400");
  const sameOrigin = await patchLater({ plexServerUrl: "http://192.168.1.10:32400/" }, admin.header);
  assert.equal(sameOrigin.status, 200);
  assert.equal(fetchCalls.length, 0);

  settings.delete("plexAdminToken");
  const noToken = await patchLater({ plexServerUrl: "http://192.168.1.99:32400" }, admin.header);
  assert.equal(noToken.status, 200);
  // Only the token-less identity reads for the never-watched coverage reset —
  // the account check never asks plex.tv.
  assert.equal(fetchCalls.filter((c) => c.url.hostname === "plex.tv").length, 0);
  assert.ok(fetchCalls.every((c) => c.url.pathname === "/identity"));
  assert.equal(settings.get("plexServerUrl"), "http://192.168.1.99:32400");
});

test("PATCH: moving the default Plex URL to ANOTHER machine (or an unread one) resets the default slug's coverage and drops the cached report; the same machine does neither", async () => {
  const { processSingleton } = await import("../src/lib/process-singleton.ts");
  const reportCache = processSingleton("never-watched:report", () => ({ value: null as unknown, at: 0, generation: -1, version: 0 }));
  const KEY = "playHistoryTrackedSince:plex:";
  const admin = await mintSession("ADMIN");
  settings.delete("plexAdminToken");
  settings.set("plexServerUrl", "http://192.168.1.10:32400");
  settings.set("plexMachineId", "machine-home");
  try {
    await withPublicDns(async () => {
      // The same machine at another address: its plays are still its own.
      respond = plexRespond({ "192.168.1.11": "machine-home" }, []);
      reportCache.value = { cached: true };
      assert.equal((await patchLater({ plexServerUrl: "http://192.168.1.11:32400" }, admin.header)).status, 200);
      assert.equal(settings.has(KEY), false);
      assert.deepEqual(reportCache.value, { cached: true });

      // Another machine.
      respond = plexRespond({ "192.168.1.12": "machine-other" }, []);
      const before = Date.now();
      assert.equal((await patchLater({ plexServerUrl: "http://192.168.1.12:32400" }, admin.header)).status, 200);
      const stamp = settings.get(KEY);
      assert.ok(stamp && Date.parse(stamp) >= before, "plays recorded so far were the old machine's");
      assert.equal(reportCache.value, null, "the cached report is dropped");
      assert.equal(settings.get("plexMachineId"), "machine-other", "the stamp names the new machine");

      // A new address that can't be identified may be another machine.
      settings.delete(KEY);
      respond = plexRespond({}, []);
      assert.equal((await patchLater({ plexServerUrl: "http://192.168.1.13:32400" }, admin.header)).status, 200);
      assert.ok(settings.has(KEY), "an unread machine resets too");
      assert.equal(settings.has("plexMachineId"), false, "an unread new machine leaves no stamp, so the stamper's first write resets nothing");
    });
  } finally {
    restorePlexFetch();
    settings.delete("plexMachineId");
    settings.delete(KEY);
  }
});

test("PATCH: the default Plex URL moved A→B→A before the next sync resets coverage on both moves — the old address is read live, the stale stamp is only the fallback", async () => {
  const KEY = "playHistoryTrackedSince:plex:";
  const admin = await mintSession("ADMIN");
  settings.delete("plexAdminToken");
  settings.set("plexServerUrl", "http://192.168.1.10:32400");
  // Stamped by the last sync, at A; nothing syncs between the moves.
  settings.set("plexMachineId", "machine-x");
  try {
    await withPublicDns(async () => {
      respond = plexRespond({ "192.168.1.10": "machine-x", "192.168.1.20": "machine-y" }, []);
      assert.equal((await patchLater({ plexServerUrl: "http://192.168.1.20:32400" }, admin.header)).status, 200);
      assert.ok(settings.has(KEY), "A→B: another machine");
      assert.equal(settings.get("plexMachineId"), "machine-y", "the reset re-points the stamp, so the next sync's stamper sees no change");
      assert.deepEqual(upstreamEvidenceDeletes, [{ source: "plex", serverInstance: "" }], "the old machine's upstream evidence goes with its coverage");
      assert.deepEqual(upstreamStatusDeletes, ["upstreamWatch:status:plex:"]);
      settings.delete(KEY);
      assert.equal((await patchLater({ plexServerUrl: "http://192.168.1.10:32400" }, admin.header)).status, 200);
      assert.ok(settings.has(KEY), "B→A: the slug left machine-y");
      assert.equal(settings.get("plexMachineId"), "machine-x", "B→A re-points the stamp back");

      // An unreadable old address falls back to the stamp.
      settings.delete(KEY);
      respond = plexRespond({ "192.168.1.30": "machine-x" }, []);
      assert.equal((await patchLater({ plexServerUrl: "http://192.168.1.30:32400" }, admin.header)).status, 200);
      assert.equal(settings.has(KEY), false, "the stamped id decides when the old address can't be read");
    });
  } finally {
    restorePlexFetch();
    settings.delete("plexMachineId");
    settings.delete(KEY);
  }
});

test("PATCH: plex.tv unreadable while checking a new Plex address is a 502, nothing written", async () => {
  const admin = await mintSession("ADMIN");
  settings.set("plexAdminToken", "owner-plex-token");
  settings.set("plexServerUrl", "http://192.168.1.10:32400");
  await withPublicDns(async () => {
    respond = (url) => {
      if (url.pathname === "/identity") return okJson({ MediaContainer: { machineIdentifier: "machine-new" } });
      return new Response("down", { status: 503 });
    };
    const res = await patchLater({ plexServerUrl: "http://192.168.1.20:32400" }, admin.header);
    assert.equal(res.status, 502);
    assert.equal(upsertCalls.length, 0);
  });
});

test("PATCH: a saved Plex address change expires the shared-user cache so the next check reads the new server", async () => {
  const { getCachedPlexAllowlist } = await import("../src/lib/plex-membership.ts");
  const admin = await mintSession("ADMIN");
  settings.set("plexAdminToken", "owner-plex-token");
  settings.set("plexServerUrl", "http://192.168.1.10:32400");
  const usersXml = (email: string, machine: string) =>
    new Response(
      `<?xml version="1.0"?><MediaContainer size="1"><User id="7" email="${email}"><Server id="1" machineIdentifier="${machine}"/></User></MediaContainer>`,
      { status: 200, headers: { "content-type": "application/xml" } },
    );
  await withPublicDns(async () => {
    respond = (url) => {
      if (url.pathname === "/identity") {
        return okJson({ MediaContainer: { machineIdentifier: url.hostname === "192.168.1.20" ? "machine-new" : "machine-home" } });
      }
      if (url.hostname === "plex.tv" && url.pathname === "/api/v2/resources") {
        return okJson([OWNED_SERVER("machine-home", "http://192.168.1.10:32400"), OWNED_SERVER("machine-new", "http://192.168.1.20:32400")]);
      }
      if (url.hostname === "plex.tv" && url.pathname === "/api/users") return usersXml("old@example.com", "machine-home");
      throw new Error(`unexpected fetch ${url}`);
    };
    const before = await getCachedPlexAllowlist();
    assert.ok(before?.emails.has("old@example.com"), "the old server's members are cached");
    const userReads = () => fetchCalls.filter((c) => c.url.pathname === "/api/users").length;
    const readsBefore = userReads();

    const res = await patchLater({ plexServerUrl: "http://192.168.1.20:32400" }, admin.header);
    assert.equal(res.status, 200);
    await getCachedPlexAllowlist();
    for (let i = 0; i < 50 && userReads() === readsBefore; i++) await new Promise((r) => setTimeout(r, 0));
    assert.equal(userReads(), readsBefore + 1, "the cached set was expired and refetched at once");
  });
});

test("PATCH: a stored APNs relay key never follows the relay address to another host", async () => {
  const admin = await mintSession("ADMIN");
  settings.set("apnsRelayUrl", "https://relay.example.com/push");
  settings.set("apnsRelayKey", "stored-relay-key");

  const moved = await patchLater({ apnsRelayUrl: "https://evil.example.net/push" }, admin.header);
  assert.equal(moved.status, 400);
  assert.match(((await moved.json()) as { error: string }).error, /relay key/);
  assert.equal(settings.get("apnsRelayUrl"), "https://relay.example.com/push");

  // Back to the default relay is another host too.
  const cleared = await patchLater({ apnsRelayUrl: "" }, admin.header);
  assert.equal(cleared.status, 400);

  // Same origin, a new key, or removing the key: saved.
  assert.equal((await patchLater({ apnsRelayUrl: "https://relay.example.com/v2/push" }, admin.header)).status, 200);
  assert.equal((await patchLater({ apnsRelayUrl: "https://new.example.org/push", apnsRelayKey: "new-relay-key-1" }, admin.header)).status, 200);
  assert.equal((await patchLater({ apnsRelayUrl: "", apnsRelayKey: "" }, admin.header)).status, 200);
  assert.ok(!settings.get("apnsRelayKey"), "the key was removed");
});

test("storedRelayKeyWouldMoveServers: a blank address is the default relay", async () => {
  const { storedRelayKeyWouldMoveServers } = await import("../src/lib/settings-key-rebind.ts");
  assert.equal(storedRelayKeyWouldMoveServers(undefined, "", "k", undefined), false);
  assert.equal(storedRelayKeyWouldMoveServers(undefined, "https://r.example/push", "k", undefined), true);
  assert.equal(storedRelayKeyWouldMoveServers("https://r.example/a", "https://r.example/b", "k", undefined), false);
  assert.equal(storedRelayKeyWouldMoveServers("https://r.example/a", "https://s.example/a", "k", undefined), true);
  assert.equal(storedRelayKeyWouldMoveServers("https://r.example/a", "https://s.example/a", "k", ""), false);
  assert.equal(storedRelayKeyWouldMoveServers("https://r.example/a", "https://s.example/a", undefined, undefined), false);
  assert.equal(storedRelayKeyWouldMoveServers("https://r.example/a", undefined, "k", undefined), false);
});

// ════════════════════════════════════════════════════════════════════════════
// The default Jellyfin address and the never-watched coverage (guardrail 14d)
// ════════════════════════════════════════════════════════════════════════════

test("PATCH: moving the default Jellyfin URL to ANOTHER server (or an unread one) resets the default slug's coverage and drops the cached report; the same server does neither", async () => {
  const { processSingleton } = await import("../src/lib/process-singleton.ts");
  const reportCache = processSingleton("never-watched:report", () => ({ value: null as unknown, at: 0, generation: -1, version: 0 }));
  const KEY = "playHistoryTrackedSince:jellyfin:";
  settings.set("jellyfinUrl", "http://10.0.0.9:8096");
  settings.set("jellyfinApiKey", "working-key");
  settings.set("jellyfinServerId", OLD_JELLYFIN_SERVER_ID);

  settings.set("upstreamWatch:status:jellyfin:", JSON.stringify({ health: "ok" }));
  // The same server at another address: its plays are still its own.
  reportCache.value = { cached: true };
  assert.equal((await patchDefaultJellyfinUrl("http://10.0.0.19:8096", { "10.0.0.19": OLD_JELLYFIN_SERVER_ID })).status, 200);
  assert.equal(settings.has(KEY), false);
  assert.deepEqual(reportCache.value, { cached: true }, "nothing the report reads changed");
  assert.ok(settings.has("upstreamWatch:status:jellyfin:"), "the same server keeps its upstream snapshot");
  assert.deepEqual(upstreamEvidenceDeletes, []);

  // Another server.
  const before = Date.now();
  assert.equal((await patchDefaultJellyfinUrl("http://10.0.0.5:8096")).status, 200);
  const stamp = settings.get(KEY);
  assert.ok(stamp && Date.parse(stamp) >= before, "plays recorded so far were the old server's");
  assert.ok(upsertFor(KEY).length === 1, "stamped inside the save's transaction");
  // The old server's upstream watch records go with its coverage: a status
  // left "ok" would lift the upstreamUnchecked hold on evidence the new server
  // never produced (guardrail 14d).
  assert.equal(settings.has("upstreamWatch:status:jellyfin:"), false, "the old server's upstream status is dropped");
  assert.deepEqual(upstreamEvidenceDeletes, [{ source: "jellyfin", serverInstance: "" }], "and its evidence rows");
  assert.equal(reportCache.value, null, "the cached report is dropped");

  // A new address whose server can't be read may be another server.
  settings.delete(KEY);
  assert.equal((await patchDefaultJellyfinUrl("http://10.0.0.77:8096", {})).status, 200);
  assert.ok(settings.has(KEY), "an unread server resets too");
});

// ════════════════════════════════════════════════════════════════════════════
// The email probe and the email integration switch
// ════════════════════════════════════════════════════════════════════════════

test("PATCH: with the email integration switched off, the email settings save WITHOUT a test email (nothing to send it through); with it on, the probe still runs", async () => {
  const { invalidateFeatureFlagCache } = await import("../src/lib/features.ts");
  settings.set("feature.integration.email", "false");
  invalidateFeatureFlagCache();
  const admin = await mintSession("ADMIN", "admin@example.com");
  try {
    const res = await patchLater({ emailBackend: "smtp", smtpHost: "169.254.169.254" }, admin.header);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.smtpError, undefined, "no test was attempted");
    assert.equal(body.smtpTested, undefined);
    assert.equal(settings.get("smtpHost"), "169.254.169.254", "the settings are saved");
  } finally {
    settings.delete("feature.integration.email");
    invalidateFeatureFlagCache();
  }
  settings.delete("smtpHost");
  const on = await patchLater({ emailBackend: "smtp", smtpHost: "169.254.169.254" }, admin.header);
  assert.equal(on.status, 422, "the integration on: the probe tests the submitted host");
});
