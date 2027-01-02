// Unit tests for the push-notification orchestrator (src/lib/push.ts) — the
// module every notify*Push helper, the APNs relay path, and the VAPID key
// lifecycle run through. The channel CRYPTO is owned elsewhere and NOT re-pinned
// here: tests/web-push.test.mts owns the VAPID JWT + aes128gcm wire format,
// tests/push-e2e.test.mts owns the ECIES blob byte layout, and
// tests/request-notifications.test.mts owns that the hub REACHES push at all.
// What THIS file pins is push.ts's own orchestration:
//   - getOrCreateVapidPublicKey: an existing pair is returned without touching
//     the generator; an absent pair is generated ONCE under the pg advisory
//     lock (1001,5) and both halves persisted; a lock-race loser adopts the
//     winner's keys instead of overwriting; a PARTIAL pair refuses to
//     regenerate (regeneration invalidates every stored subscription) and
//     returns the surviving public half;
//   - the APNs relay wire: default relay URL, optional Bearer auth from the
//     apnsRelayKey Setting, decrypted deviceToken, collapseId = category, and
//     the privacy contract — the cleartext payload carries ONLY the generic
//     APNS_ALERTS text (never media titles/usernames), while a device with an
//     E2E publicKey gets mutable-content + an encrypted blob holding the rich
//     {t, b} and the deep link u (which may carry a tmdbId and must never
//     reach the relay in cleartext). An encrypt failure falls back to the
//     generic payload; a relay "unregistered" prunes the row; 5xx/401 keep it;
//     a relay 400 (its payload validation) gets its own server-bug log line;
//   - the relay's validation contract: every APNS_ALERTS entry and every
//     cleartext `url` a helper sends passes the relay's rules (a violation
//     makes the relay 400 a whole category, silently, for every iOS device);
//   - the web (VAPID) branch: stored Setting keys are the ones on the wire,
//     p256dh/auth are decrypted via token-crypto, 410 prunes silently while
//     other failures log and keep, and missing VAPID keys skip web WITHOUT
//     blocking a sibling iOS send;
//   - feature.integration.push = "false" short-circuits every notify* helper
//     with zero subscription/user queries and zero network — but the operator
//     diagnostics (sendApnsTestToUser, sendAppUpdateNoticeToAllIos)
//     deliberately bypass the flag;
//   - recipient selection: MANAGE_REQUESTS holders (role presets + raw bits)
//     for admin pushes with the excludeUserId where-shape; notifyOnIssue +
//     MANAGE_ISSUES for issue pushes (restrictToUserId === excludeUserId is a
//     zero-query no-op); per-user pref columns (pushOnApproved/pushOnDeclined)
//     gate before any subscription read;
//   - the available batch: deduped pref query, per-user device grouping (ALL
//     devices get the push), per-request payloads/deep links, empty input is a
//     total no-op (not even the flag read);
//   - counters/outcomes: sendAppUpdateNoticeToAllIos {sent, failed} and
//     notifyAdminGrabCompletedPush's delivered/skipped-no-subs/skipped-no-keys/
//     failed mapping; per-subscription failure isolation throughout.
//
// No DB, network, or DNS: prisma.setting/pushSubscription/user and
// $transaction are shadowed in-memory (tests/_helpers.mts), globalThis.fetch
// is scripted (relay hosts + a TEST-NET-3 web endpoint respond; anything else
// throws), and dns/promises.lookup is stubbed so the safe-fetch SSRF resolver
// never leaves the process. PushSubscription secret fields are built with the
// REAL encryptToken (the same call the push routes make, since the prisma
// extension does not cover that table — guardrail 7a) so the decrypt-at-send
// contract is exercised for real. Dynamic imports keep the stubs ahead of the module graph (the
// plex.test pattern).
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { createDecipheriv, createECDH, hkdfSync, randomBytes } from "node:crypto";

process.env.NEXTAUTH_SECRET ??= "unit-test-session-secret-0123456789abcdef";
process.env.TOKEN_ENCRYPTION_KEY ??= "ab".repeat(32); // prisma.ts pulls in token-crypto
process.env.DATABASE_URL ??= "postgresql://unit:unit@127.0.0.1:9/never_connects";

// ── DNS stub (see tests/plex.test.mts for the rationale) ───────────────────
const fakeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;
if ((dns as { lookup: unknown }).lookup !== fakeLookup) {
  throw new Error("could not stub dns.lookup — aborting before a real DNS query can leave the process");
}

// ── console capture ─────────────────────────────────────────────────────────
const warns: string[] = [];
const errors: string[] = [];
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

// ── scripted fetch: relay hosts + the TEST-NET-3 web endpoint ───────────────
type ApnsAps = {
  alert?: { title?: string; body?: string };
  sound?: string;
  "mutable-content"?: number;
};
type RelayBody = {
  deviceToken: string;
  payload: { aps?: ApnsAps; url?: string; e2e?: string };
  collapseId?: string;
};
type RelayCall = { url: string; auth: string | null; contentType: string | null; body: RelayBody };
type WebCall = { url: string; headers: Headers };

const fetchUrls: string[] = [];
const relayCalls: RelayCall[] = [];
const webCalls: WebCall[] = [];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

let relayRespond: (call: RelayCall) => Response = () => jsonResponse({ ok: true });
let webRespond: (call: WebCall) => Response = () => new Response(null, { status: 201 });

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  fetchUrls.push(url);
  const { hostname } = new URL(url);
  if (hostname === "summonapns.gadgetusaf.com" || hostname === "relay.example.com") {
    const call: RelayCall = {
      url,
      auth: new Headers(init?.headers).get("authorization"),
      contentType: new Headers(init?.headers).get("content-type"),
      body: JSON.parse(String(init?.body)) as RelayBody,
    };
    relayCalls.push(call);
    return relayRespond(call);
  }
  if (hostname === "203.0.113.5") {
    const call: WebCall = { url, headers: new Headers(init?.headers) };
    webCalls.push(call);
    return webRespond(call);
  }
  throw new Error(`unexpected fetch: ${url} — script a responder for this test`);
}) as typeof fetch;

// Dynamic imports so the stubs above genuinely precede the module-graph load.
const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel, shadowPrismaClientMethod } = await import("./_helpers.mts");
const { invalidateFeatureFlagCache } = await import("../src/lib/features.ts");
const { encryptToken } = await import("../src/lib/token-crypto.ts");
const { generateVapidKeys, base64UrlDecode } = await import("../src/lib/web-push.ts");
const {
  getOrCreateVapidPublicKey,
  sendApnsTestToUser,
  sendAppUpdateNoticeToAllIos,
  notifyAdminsNewRequestPush,
  notifyAdminsNewIssuePush,
  notifyAdminsIssueMessagePush,
  notifyAdminsDeletionVoteThresholdPush,
  notifyAdminGrabCompletedPush,
  notifyAdminsManualInteractionRequiredPush,
  notifyUserIssueMessagePush,
  notifyUserIssueResolvedPush,
  notifyUserRequestCommentPush,
  notifyAdminsRequestCommentPush,
  notifyUsersRequestsAvailablePush,
  notifyUsersRequestsApprovedPush,
  notifyUsersRequestsDeclinedPush,
  buildVapidContact,
  invalidateApnsRelayCache,
  __resetVapidBrokenMemoForTests,
  APNS_ALERTS,
  apnsAlertsFor,
} = await import("../src/lib/push.ts");
const { translatorFor } = await import("../src/lib/i18n/server-locale.ts");
const { Permission } = await import("../src/lib/permissions.ts");
const { resetLogDedup } = await import("../src/lib/log-dedup.ts");
const { LOCALES } = await import("../src/lib/i18n/locales.ts");

// A single approve/decline is the batch notifier with one row
// (notifyRequestStatusChange → notifyRequestStatusChanges), so these drive
// exactly what one decision sends.
type DecisionPush = { userId: string; title: string; mediaType: string; tmdbId?: number };
const approvedPushFor = (d: DecisionPush) =>
  notifyUsersRequestsApprovedPush([{ requestedBy: d.userId, title: d.title, mediaType: d.mediaType, tmdbId: d.tmdbId }]);
const declinedPushFor = (d: DecisionPush) =>
  notifyUsersRequestsDeclinedPush([{ requestedBy: d.userId, title: d.title, mediaType: d.mediaType, tmdbId: d.tmdbId }]);

// ── prisma stubs ────────────────────────────────────────────────────────────
// Setting: one map serves the feature-flag read, the VAPID key read, and the
// relay config read (request-notifications.test pattern).
const settings = new Map<string, string>();
const settingFindManyKeys: string[][] = [];
const settingFindUniqueKeys: string[] = [];

type SettingFindManyArgs = { where?: { key?: { in?: string[] } } };
// Optional per-test hook awaited before a findMany answers (holds a read open).
let settingFindManyHook: ((keys: string[]) => Promise<void>) | null = null;
async function settingFindMany(args: SettingFindManyArgs) {
  const keys = args?.where?.key?.in ?? [...settings.keys()];
  settingFindManyKeys.push([...keys]);
  if (settingFindManyHook) await settingFindManyHook(keys);
  return keys.filter((k) => settings.has(k)).map((k) => ({ key: k, value: settings.get(k)! }));
}
shadowPrismaModel(prisma, "setting", {
  findMany: settingFindMany,
  findUnique: async (args: { where: { key: string } }) => {
    settingFindUniqueKeys.push(args.where.key);
    const v = settings.get(args.where.key);
    return v === undefined ? null : { key: args.where.key, value: v };
  },
});

// $transaction: getOrCreateVapidPublicKey's interactive init tx. The fake tx
// shares the settings map so a committed upsert is visible to the post-tx
// re-read; onTxStart lets a test simulate a concurrent winner committing while
// this caller waited on the advisory lock.
const advisoryLockSqls: string[] = [];
const settingUpserts: Array<{ where: { key: string }; create: { key: string; value: string } }> = [];
let txCalls = 0;
let onTxStart: (() => void) | null = null;
const fakeTx = {
  $executeRaw: async (strings: TemplateStringsArray, ..._values: unknown[]) => {
    advisoryLockSqls.push(Array.isArray(strings) ? strings.join("?") : String(strings));
    return 0;
  },
  setting: {
    findMany: settingFindMany,
    upsert: async (args: { where: { key: string }; create: { key: string; value: string }; update: { value: string } }) => {
      settingUpserts.push({ where: args.where, create: args.create });
      settings.set(args.where.key, args.create.value);
      return { key: args.where.key, value: args.create.value };
    },
  },
};
shadowPrismaClientMethod(prisma, "$transaction", async (arg: unknown) => {
  txCalls++;
  onTxStart?.();
  if (typeof arg !== "function") throw new Error("unexpected batch $transaction — push.ts only uses the interactive form");
  return (arg as (tx: typeof fakeTx) => Promise<unknown>)(fakeTx);
});

// PushSubscription: rows are filtered through a matcher covering exactly the
// where-shapes push.ts issues, so recipient assertions are behavior-derived;
// the raw args are captured for exact where-shape pins.
type UserMeta = { role: string; permissions: bigint; notifyOnIssue?: boolean; pushOnComment?: boolean; locale?: string | null };
type SubRow = {
  id: string;
  userId: string;
  endpoint: string;
  platform: string;
  p256dh: string | null;
  auth: string | null;
  deviceToken: string | null;
  publicKey: string | null;
  label: string | null;
  user: UserMeta;
};
type SubWhere = {
  userId?: string | { in?: string[]; not?: string };
  platform?: string;
  user?: { notifyOnIssue?: boolean; pushOnComment?: boolean };
};
type SubFindManyArgs = { where?: SubWhere; include?: unknown };

function subMatches(row: SubRow, where: SubWhere | undefined): boolean {
  if (!where) return true;
  if (typeof where.userId === "string" && row.userId !== where.userId) return false;
  if (where.userId && typeof where.userId === "object") {
    if (where.userId.in && !where.userId.in.includes(row.userId)) return false;
    if (where.userId.not !== undefined && row.userId === where.userId.not) return false;
  }
  if (where.platform !== undefined && row.platform !== where.platform) return false;
  if (where.user?.notifyOnIssue === true && row.user?.notifyOnIssue !== true) return false;
  if (where.user?.pushOnComment === true && row.user?.pushOnComment !== true) return false;
  return true;
}

let subRows: SubRow[] = [];
const subQueries: SubFindManyArgs[] = [];
const subDeletes: Array<{ where: { endpoint: string } }> = [];
let subFindManyImpl = async (args: SubFindManyArgs) => {
  subQueries.push(args);
  return subRows.filter((r) => subMatches(r, args?.where));
};
const defaultSubFindMany = subFindManyImpl;
shadowPrismaModel(prisma, "pushSubscription", {
  findMany: async (args: SubFindManyArgs) => subFindManyImpl(args),
  deleteMany: async (args: { where: { endpoint: string } }) => {
    subDeletes.push(args);
    const before = subRows.length;
    subRows = subRows.filter((r) => r.endpoint !== args.where.endpoint);
    return { count: before - subRows.length };
  },
});

// User: findUnique backs the per-user pref gates; findMany backs the batch
// helpers' pushOnAvailable/pushOnApproved/pushOnDeclined pref query.
type UserRow = {
  id: string;
  pushOnApproved?: boolean;
  pushOnDeclined?: boolean;
  pushOnAvailable?: boolean;
  locale?: string | null;
  deactivatedAt?: Date | null;
};
let userRows: UserRow[] = [];
const userFindUniqueCalls: Array<{ where: { id: string }; select: Record<string, unknown> }> = [];
const userFindManyCalls: Array<{ where: Record<string, unknown>; select: Record<string, unknown> }> = [];
shadowPrismaModel(prisma, "user", {
  findUnique: async (args: { where: { id: string }; select: Record<string, unknown> }) => {
    userFindUniqueCalls.push(args);
    const row = userRows.find((u) => u.id === args.where.id);
    return row ? { ...row } : null;
  },
  findMany: async (args: { where: { id?: string | { in?: string[]; not?: string } } & Record<string, unknown>; select: Record<string, unknown> }) => {
    userFindManyCalls.push(args);
    // The batch request-status helpers' pref query, recognised by its opt-in
    // (it also carries deactivatedAt: null, honoured against the seeded rows).
    const prefKey = ["pushOnAvailable", "pushOnApproved", "pushOnDeclined"].find((k) => args.where[k] === true);
    if (prefKey) {
      const ids = (typeof args.where?.id === "object" ? args.where.id.in : undefined) ?? [];
      return userRows
        .filter((u) => ids.includes(u.id) && u[prefKey as keyof UserRow] === true)
        .filter((u) => args.where.deactivatedAt !== null || !u.deactivatedAt)
        .map((u) => ({ id: u.id, locale: u.locale ?? null }));
    }
    // The admin-recipient read (permissionHolderSubscriptions): every active
    // user, narrowed by the where it carries. Users are the seeded
    // subscriptions' owners, with their role/permission metadata.
    if (args.where?.deactivatedAt === null) {
      const owners = new Map<string, UserMeta>();
      for (const r of subRows) if (!owners.has(r.userId)) owners.set(r.userId, r.user);
      const id = args.where.id;
      return [...owners]
        .filter(([uid, meta]) => {
          if (typeof id === "string" && uid !== id) return false;
          if (id && typeof id === "object" && id.not !== undefined && uid === id.not) return false;
          if (args.where.notifyOnIssue === true && meta.notifyOnIssue !== true) return false;
          if (args.where.pushOnComment === true && meta.pushOnComment !== true) return false;
          return true;
        })
        .map(([uid, meta]) => ({ id: uid, role: meta.role, permissions: meta.permissions }));
    }
    const ids = (typeof args.where?.id === "object" ? args.where.id.in : undefined) ?? [];
    return userRows.filter((u) => ids.includes(u.id)).map((u) => ({ id: u.id, locale: u.locale ?? null }));
  },
});

// TmdbCache: the cached TMDB title translations a non-English recipient's
// title is resolved from (tmdb-localize's titleResolver — guardrail 40a).
// Seeded per test with `<movie|tv>:<id>:i18n:v2` rows (seedTranslation); empty
// ⇒ every title stays English. Reads are recorded so the English no-op (zero
// DB reads) is pinnable. Without this shadow the Spanish-recipient case below
// reached the REAL delegate — a connection attempt against DATABASE_URL that
// titleResolver's catch swallowed, leaving the localized-title path unpinned.
const translationRows = new Map<string, string>();
const translationReads: string[][] = [];
shadowPrismaModel(prisma, "tmdbCache", {
  findMany: async (args: { where: { key: { in: string[] } } }) => {
    translationReads.push([...args.where.key.in]);
    return args.where.key.in
      .filter((k) => translationRows.has(k))
      .map((k) => ({ key: k, data: translationRows.get(k) as string, cachedAt: new Date(), expiresAt: new Date(Date.now() + 86_400_000) }));
  },
  upsert: async () => ({}),
  deleteMany: async () => ({ count: 0 }),
});
function seedTranslation(mediaType: "movie" | "tv", tmdbId: number, titles: Record<string, string>): void {
  const value = Object.fromEntries(Object.entries(titles).map(([locale, title]) => [locale, { title }]));
  translationRows.set(`${mediaType}:${tmdbId}:i18n:v2`, JSON.stringify(value));
}

// ── fixtures ────────────────────────────────────────────────────────────────
// E2E device: P-256 keypair whose public half is stored (plaintext base64) on
// the subscription row. The decryptor mirrors PushCrypto.swift's recipe — the
// byte-format contract itself is owned by tests/push-e2e.test.mts; here it is
// only the window into what the relay payload actually carries.
function makeDevice() {
  const ecdh = createECDH("prime256v1");
  const pub = ecdh.generateKeys();
  return { ecdh, pubB64: Buffer.from(pub).toString("base64") };
}
type Device = ReturnType<typeof makeDevice>;

function decryptE2e(device: Device, wireB64: string): { t: string; b: string; u?: string } {
  const blob = Buffer.from(wireB64, "base64");
  const ephPub = blob.subarray(0, 65);
  const nonce = blob.subarray(65, 77);
  const tag = blob.subarray(blob.length - 16);
  const ciphertext = blob.subarray(77, blob.length - 16);
  const shared = device.ecdh.computeSecret(ephPub);
  const key = Buffer.from(hkdfSync("sha256", shared, Buffer.alloc(0), Buffer.from("summonarr-push-e2e-v1", "utf8"), 32));
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAuthTag(tag);
  const plain = decipher.update(ciphertext).toString("utf8") + decipher.final("utf8");
  return JSON.parse(plain) as { t: string; b: string; u?: string };
}

let subSeq = 0;
const USER_META: UserMeta = { role: "USER", permissions: 0n, notifyOnIssue: false };

// iOS subscription row. deviceToken is stored ENCRYPTED (the route-level
// encryptToken call — guardrail 7a); publicKey (E2E) is plaintext by design.
function iosSub(
  userId: string,
  token: string,
  opts: { e2e?: Device; label?: string | null; user?: UserMeta; endpoint?: string } = {},
): SubRow {
  subSeq++;
  return {
    id: `sub-${subSeq}`,
    userId,
    endpoint: opts.endpoint ?? `apns:device/${token}/${String(subSeq).padStart(4, "0")}-${"x".repeat(24)}`,
    platform: "ios",
    p256dh: null,
    auth: null,
    deviceToken: encryptToken(token),
    publicKey: opts.e2e ? opts.e2e.pubB64 : null,
    label: opts.label ?? null,
    user: opts.user ?? { ...USER_META },
  };
}

// Web subscription row with REAL UA-side crypto material (65-byte point +
// 16-byte auth secret), both stored encrypted — sendPushNotification validates
// the decrypted values before any network call, so a decrypt drift fails loud.
function webSub(userId: string, slug: string, opts: { user?: UserMeta } = {}): SubRow {
  subSeq++;
  const ecdh = createECDH("prime256v1");
  const pub = ecdh.generateKeys();
  return {
    id: `sub-${subSeq}`,
    userId,
    endpoint: `https://203.0.113.5/push/${slug}`,
    platform: "web",
    p256dh: encryptToken(Buffer.from(pub).toString("base64url")),
    auth: encryptToken(randomBytes(16).toString("base64url")),
    deviceToken: null,
    publicKey: null,
    label: null,
    user: opts.user ?? { ...USER_META },
  };
}

const WEB_VAPID = generateVapidKeys();
function seedWebPushKeys(): void {
  settings.set("vapidPublicKey", WEB_VAPID.publicKey);
  settings.set("vapidPrivateKey", WEB_VAPID.privateKey);
  settings.set("smtpFrom", "push@example.com");
}

const ADMIN: UserMeta = { role: "ADMIN", permissions: 0n, notifyOnIssue: false };

beforeEach(() => {
  settings.clear();
  invalidateFeatureFlagCache(); // the 10s flag cache must not leak across tests
  invalidateApnsRelayCache(); // ditto the 30s relay-config cache
  __resetVapidBrokenMemoForTests(); // ditto the remembered broken-keypair answer
  warns.length = 0;
  errors.length = 0;
  fetchUrls.length = 0;
  relayCalls.length = 0;
  webCalls.length = 0;
  relayRespond = () => jsonResponse({ ok: true });
  webRespond = () => new Response(null, { status: 201 });
  settingFindManyKeys.length = 0;
  settingFindManyHook = null;
  settingFindUniqueKeys.length = 0;
  advisoryLockSqls.length = 0;
  settingUpserts.length = 0;
  txCalls = 0;
  onTxStart = null;
  subRows = [];
  subQueries.length = 0;
  subDeletes.length = 0;
  subFindManyImpl = defaultSubFindMany;
  userRows = [];
  userFindUniqueCalls.length = 0;
  userFindManyCalls.length = 0;
  translationRows.clear();
  translationReads.length = 0;
});

// ── getOrCreateVapidPublicKey ───────────────────────────────────────────────

test("an existing keypair is returned as-is: no generation, no transaction, no writes", async () => {
  settings.set("vapidPublicKey", "stored-public-key");
  settings.set("vapidPrivateKey", "stored-private-key");

  assert.equal(await getOrCreateVapidPublicKey(), "stored-public-key");
  assert.equal(txCalls, 0);
  assert.equal(settingUpserts.length, 0);
  // The raw read pulls the keypair plus the contact-address fallbacks in one query.
  assert.deepEqual(settingFindManyKeys[0], ["vapidPublicKey", "vapidPrivateKey", "smtpFrom", "smtpUser"]);
});

test("absent keys: one advisory-locked transaction persists BOTH halves; the second call is a pure read", async () => {
  const key = await getOrCreateVapidPublicKey();

  assert.equal(txCalls, 1);
  assert.equal(advisoryLockSqls.length, 1);
  assert.ok(advisoryLockSqls[0].includes("pg_advisory_xact_lock(1001, 5)"), advisoryLockSqls[0]);
  // Both halves written, public first, values matching what the map now holds.
  assert.deepEqual(settingUpserts.map((u) => u.where.key), ["vapidPublicKey", "vapidPrivateKey"]);
  assert.equal(settings.get("vapidPublicKey"), key);
  assert.ok(settings.get("vapidPrivateKey"));
  assert.notEqual(settings.get("vapidPrivateKey"), key);
  // The returned key is a real uncompressed P-256 point (usable by a browser).
  const point = base64UrlDecode(key);
  assert.equal(point.length, 65);
  assert.equal(point[0], 0x04);

  // Idempotent: the stored key is returned without another generation cycle.
  assert.equal(await getOrCreateVapidPublicKey(), key);
  assert.equal(txCalls, 1);
  assert.equal(settingUpserts.length, 2);
});

test("a lock-race loser adopts the winner's keys instead of overwriting them", async () => {
  // Simulate a concurrent request having generated+committed while this caller
  // waited on pg_advisory_xact_lock: by the time the tx re-checks, both rows exist.
  onTxStart = () => {
    settings.set("vapidPublicKey", "winner-public-key");
    settings.set("vapidPrivateKey", "winner-private-key");
  };

  assert.equal(await getOrCreateVapidPublicKey(), "winner-public-key");
  assert.equal(txCalls, 1);
  assert.equal(settingUpserts.length, 0); // the loser's freshly generated pair is discarded
  assert.equal(settings.get("vapidPublicKey"), "winner-public-key"); // never clobbered
  assert.deepEqual(errors, []);
});

test("a PARTIAL keypair refuses to regenerate: surviving public half returned, missing public half yields ''", async () => {
  // Only the public half survives (e.g. a botched restore). Regenerating would
  // invalidate every stored subscription, so the code must refuse and keep it.
  settings.set("vapidPublicKey", "surviving-public-half");
  assert.equal(await getOrCreateVapidPublicKey(), "surviving-public-half");
  assert.equal(settingUpserts.length, 0);
  assert.equal(settings.get("vapidPublicKey"), "surviving-public-half");
  assert.equal(settings.get("vapidPrivateKey"), undefined); // nothing synthesized
  assert.ok(
    warns.some((e) => e.includes("VAPID keypair is incomplete")),
    "the operator repair hint must be logged",
  );
  assert.equal(settingFindUniqueKeys.at(-1), "vapidPublicKey");

  // Only the private half survives: nothing usable to hand back — empty string,
  // still no regeneration.
  settings.clear();
  settings.set("vapidPrivateKey", "orphaned-private-half");
  assert.equal(await getOrCreateVapidPublicKey(), "");
  assert.equal(settingUpserts.length, 0);
  assert.equal(settings.get("vapidPrivateKey"), "orphaned-private-half");
});

test("rows present but a value unreadable: never hands out a generated key that was never stored", async () => {
  // The Prisma extension reads an undecryptable value as "" (e.g. a backup
  // restored under another TOKEN_ENCRYPTION_KEY). Both rows exist, so the locked
  // init writes nothing — the freshly generated public half must not escape.
  resetLogDedup();
  settings.set("vapidPublicKey", "stored-public-key");
  settings.set("vapidPrivateKey", "");

  assert.equal(await getOrCreateVapidPublicKey(), "");
  assert.equal(settingUpserts.length, 0);
  assert.equal(settings.get("vapidPublicKey"), "stored-public-key");
  // Stable across calls (a random key per call broke every subscription), and
  // logged once, not once per subscribe attempt (guardrail 7b).
  assert.equal(await getOrCreateVapidPublicKey(), "");
  assert.equal(warns.filter((w) => w.includes("[push] VAPID key Settings exist")).length, 1);
});

// ── APNs relay wire ─────────────────────────────────────────────────────────

test("relay wire for a plain iOS device: default relay, decrypted token, generic alert only — rich text never leaves", async () => {
  subRows = [iosSub("u-admin", "apns-token-admin", { user: ADMIN })];

  await notifyAdminsNewRequestPush({ title: "Dune", mediaType: "MOVIE", requestedBy: "alice" });

  assert.equal(relayCalls.length, 1);
  const call = relayCalls[0];
  assert.equal(call.url, "https://summonapns.gadgetusaf.com/push"); // the default publisher relay
  assert.equal(call.auth, null); // no apnsRelayKey configured → no Authorization header
  assert.equal(call.contentType, "application/json");
  // The ENTIRE body is pinned: the deviceToken is the decrypted plaintext (the
  // ciphertext never rides the wire), the alert is the content-free generic,
  // and collapseId groups by category.
  assert.deepEqual(call.body, {
    deviceToken: "apns-token-admin",
    payload: {
      aps: { alert: { title: "New request", body: "A new request needs review" }, sound: "default" },
      url: "/admin",
    },
    collapseId: "new_request",
  });
  // Privacy contract: no media title, no username, no e2e blob, not mutable.
  const raw = JSON.stringify(call.body);
  assert.ok(!raw.includes("Dune") && !raw.includes("alice"), "rich text must never reach the relay in cleartext");
  assert.deepEqual(errors, []);
});

test("E2E device: mutable-content + encrypted blob carrying the rich text and the tmdbId deep link; no u without a tmdbId", async () => {
  const device = makeDevice();
  userRows = [{ id: "u-e2e", pushOnApproved: true, pushOnDeclined: true }];
  subRows = [iosSub("u-e2e", "apns-token-e2e", { e2e: device })];

  await approvedPushFor({ userId: "u-e2e", title: "Dune", mediaType: "MOVIE", tmdbId: 438631 });

  assert.equal(relayCalls.length, 1);
  const approved = relayCalls[0].body;
  // Cleartext stays generic; the rewrite marker tells the NSE to decrypt.
  assert.deepEqual(approved.payload.aps?.alert, { title: "Request approved", body: "Open Summonarr to see details" });
  assert.equal(approved.payload.aps?.["mutable-content"], 1);
  assert.equal(approved.payload.url, "/requests");
  assert.equal(approved.collapseId, "approved");
  // The blob decrypts (device-side recipe) to the rich text + the deep link —
  // the tmdbId-bearing URL rides ONLY inside the ciphertext.
  assert.ok(approved.payload.e2e);
  assert.deepEqual(decryptE2e(device, approved.payload.e2e), {
    t: "Request Approved",
    b: "Your Movie request for Dune has been approved",
    u: "/media/movie/438631",
  });

  // No tmdbId → the encrypted envelope carries no u key at all (and TV maps to
  // the "TV Show" label).
  await declinedPushFor({ userId: "u-e2e", title: "Andor", mediaType: "TV" });
  assert.equal(relayCalls.length, 2);
  assert.deepEqual(decryptE2e(device, relayCalls[1].body.payload.e2e!), {
    t: "Request Declined",
    b: "Your TV Show request for Andor was not approved",
  });
  assert.deepEqual(errors, []);
});

test("the admin new-request deep link points at the REQUEST, not the title; no u without a requestId", async () => {
  const device = makeDevice();
  subRows = [iosSub("u-admin", "apns-token-admin", { e2e: device, user: ADMIN })];

  await notifyAdminsNewRequestPush({
    title: "Dune",
    mediaType: "MOVIE",
    requestedBy: "alice",
    requestId: "req_abc123",
  });

  assert.equal(relayCalls.length, 1);
  // Cleartext is unchanged (generic alert + the tab-level /admin fallback for a
  // device with no E2E key); the request id rides only inside the ciphertext.
  assert.equal(relayCalls[0].body.payload.url, "/admin");
  assert.deepEqual(decryptE2e(device, relayCalls[0].body.payload.e2e!), {
    t: "New Movie Request",
    b: "Dune — requested by alice",
    u: "/requests/req_abc123",
  });

  // No requestId → no u at all, so the tap falls back to the Requests tab
  // rather than deep-linking to the title the admin can't action from.
  relayCalls.length = 0;
  await notifyAdminsNewRequestPush({ title: "Andor", mediaType: "TV", requestedBy: "bob" });
  assert.equal(relayCalls.length, 1);
  assert.deepEqual(decryptE2e(device, relayCalls[0].body.payload.e2e!), {
    t: "New TV Show Request",
    b: "Andor — requested by bob",
  });
  assert.deepEqual(errors, []);
});

test("an E2E encrypt failure falls back to the generic payload — the send still goes out, scoped log emitted", async () => {
  userRows = [{ id: "u-bad", pushOnApproved: true }];
  const bad = iosSub("u-bad", "apns-token-badkey");
  bad.publicKey = "not-base64!!!"; // fails encryptForDevice's key validation
  subRows = [bad];

  await approvedPushFor({ userId: "u-bad", title: "Dune", mediaType: "MOVIE" });

  assert.equal(relayCalls.length, 1);
  const body = relayCalls[0].body;
  assert.equal(body.payload.e2e, undefined);
  assert.equal(body.payload.aps?.["mutable-content"], undefined);
  assert.deepEqual(body.payload.aps?.alert, { title: "Request approved", body: "Open Summonarr to see details" });
  assert.ok(errors.some((e) => e.includes("[push] e2e encrypt failed:")), errors.join("\n"));
});

test("a relay-config load that finished after an invalidation does not drop the newer in-flight load", async () => {
  subRows = [iosSub("u-relay", "token-relay")];
  // The first two relay-config reads are held open until released; any later
  // read answers at once (it is the redundant one this pins against).
  const releases: Array<() => void> = [];
  let relayReads = 0;
  let onRead: (() => void) | null = null;
  settingFindManyHook = async (keys) => {
    if (!keys.includes("apnsRelayUrl")) return;
    relayReads++;
    onRead?.();
    if (relayReads > 2) return;
    await new Promise<void>((resolve) => releases.push(resolve));
  };
  const nextRead = () => new Promise<void>((resolve) => { onRead = resolve; });

  let read = nextRead();
  const first = sendApnsTestToUser("u-relay"); // load A
  await read;
  invalidateApnsRelayCache();
  read = nextRead();
  const second = sendApnsTestToUser("u-relay"); // load B, after the invalidation
  await read;

  releases[0](); // A settles while B is still pending
  await first;
  const queriesBefore = subQueries.length;
  const third = sendApnsTestToUser("u-relay");
  // Let the third send reach the relay-config lookup before B settles.
  while (subQueries.length === queriesBefore) await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  releases[1]();
  await Promise.all([second, third]);

  assert.equal(relayReads, 2, "the third send must share load B, not start another read");
  assert.equal(relayCalls.length, 3);
});

test("a configured apnsRelayUrl/apnsRelayKey routes to the custom relay with Bearer auth", async () => {
  settings.set("apnsRelayUrl", "https://relay.example.com/push");
  settings.set("apnsRelayKey", "relay-secret"); // stub returns the post-extension (decrypted) view
  userRows = [{ id: "u-custom", pushOnApproved: true }];
  subRows = [iosSub("u-custom", "apns-token-custom")];

  await approvedPushFor({ userId: "u-custom", title: "Dune", mediaType: "MOVIE" });

  assert.equal(relayCalls.length, 1);
  assert.equal(relayCalls[0].url, "https://relay.example.com/push");
  assert.equal(relayCalls[0].auth, "Bearer relay-secret");
});

test("relay outcomes: 'unregistered' prunes exactly that row; 500 and 401 keep the row and log why", async () => {
  userRows = [{ id: "u-mix", pushOnApproved: true }];
  const gone = iosSub("u-mix", "token-unregistered");
  const flaky = iosSub("u-mix", "token-500");
  const denied = iosSub("u-mix", "token-401");
  subRows = [gone, flaky, denied];
  relayRespond = (call) => {
    if (call.body.deviceToken === "token-unregistered") return jsonResponse({ ok: false, reason: "unregistered" });
    if (call.body.deviceToken === "token-500") return jsonResponse({ error: "relay exploded" }, 500);
    return jsonResponse({ error: "bad key" }, 401);
  };

  await approvedPushFor({ userId: "u-mix", title: "Dune", mediaType: "MOVIE" });

  assert.equal(relayCalls.length, 3); // one device's failure never blocks the others
  // Only the unregistered device is pruned, keyed by ITS endpoint.
  assert.deepEqual(subDeletes, [{ where: { endpoint: gone.endpoint } }]);
  assert.deepEqual(subRows.map((s) => s.id), [flaky.id, denied.id]);
  // Transient/auth failures are logged with their relay-supplied detail.
  assert.ok(errors.some((e) => e.includes("APNs relay HTTP 500") && e.includes("relay exploded")), errors.join("\n"));
  assert.ok(errors.some((e) => e.includes("401") && e.includes("apnsRelayKey")), errors.join("\n"));
});

test("a relay 400 logs as a payload-validation rejection with the relay's error — a server bug, not transient; the row is kept", async () => {
  userRows = [{ id: "u-400", pushOnApproved: true }];
  const row = iosSub("u-400", "token-400");
  subRows = [row];
  relayRespond = () => jsonResponse({ error: "payload.aps.alert.title contains a forbidden character" }, 400);

  await approvedPushFor({ userId: "u-400", title: "Dune", mediaType: "MOVIE" });

  assert.equal(relayCalls.length, 1);
  assert.deepEqual(subDeletes, []); // a 400 is our fault, never the device's
  assert.equal(errors.length, 1, errors.join("\n"));
  assert.match(errors[0], /^\[push\] APNs relay rejected the payload \(400: payload\.aps\.alert\.title contains a forbidden character\)/);
  assert.ok(errors[0].includes("server bug") && errors[0].includes('"approved"'), errors[0]);
  assert.ok(!errors[0].includes("APNs relay HTTP 400"), "a 400 must not read as the generic transient line");
});

test("a 5xx without the relay's JSON logs as 'relay unreachable' (the proxy answered); the relay's own JSON 502 keeps its APNs reason; rows kept", async () => {
  userRows = [{ id: "u-down", pushOnApproved: true }];
  const htmlProxy = iosSub("u-down", "token-proxy-html");
  const emptyProxy = iosSub("u-down", "token-proxy-empty");
  const apnsRefused = iosSub("u-down", "token-relay-502");
  subRows = [htmlProxy, emptyProxy, apnsRefused];
  relayRespond = (call) => {
    // e.g. NetBird/nginx/Cloudflare error page when the relay is down…
    if (call.body.deviceToken === "token-proxy-html") {
      return new Response("<!doctype html><title>Service Unavailable</title>", {
        status: 502,
        headers: { "content-type": "text/html" },
      });
    }
    // …or a bare gateway status with no body at all (Caddy).
    if (call.body.deviceToken === "token-proxy-empty") return new Response(null, { status: 503 });
    // The relay itself answered: Apple refused the push.
    return jsonResponse({ ok: false, reason: "error", apnsReason: "InvalidProviderToken" }, 502);
  };

  await approvedPushFor({ userId: "u-down", title: "Dune", mediaType: "MOVIE" });

  assert.equal(relayCalls.length, 3);
  assert.deepEqual(subDeletes, []); // an outage is never the device's fault
  assert.equal(errors.length, 3, errors.join("\n"));
  const unreachable = errors.filter((e) => e.startsWith("[push] APNs relay unreachable: summonapns.gadgetusaf.com answered HTTP "));
  assert.equal(unreachable.length, 2, errors.join("\n"));
  assert.ok(unreachable.some((e) => e.includes("HTTP 502")) && unreachable.some((e) => e.includes("HTTP 503")), errors.join("\n"));
  assert.ok(errors.some((e) => e === "[push] APNs relay HTTP 502: error; InvalidProviderToken"), errors.join("\n"));
  assert.ok(!errors.some((e) => e.includes("<!doctype")), "the proxy's HTML must never reach the log");
});

// ── relay validation contract ───────────────────────────────────────────────
// Mirrors the relay's payload rules (summonarr-push-relay). A cleartext alert or
// url that breaks one is answered 400 for the whole category, so that category
// silently stops reaching every iOS device. These pin the static inputs.

const ALERT_TITLE_MAX = 60;
const ALERT_BODY_MAX = 120;
// C0 + DEL + C1 controls, then the bidi / zero-width / separator characters the
// relay refuses. \n is the one exception, and only in a body.
const FORBIDDEN_ALERT_CHAR = /[\u0000-\u001F\u007F-\u009F\u061C\u200B\u200E\u200F\u2028-\u202E\u2060\u2066-\u2069\uFEFF]/u;

function alertViolations(field: "title" | "body", text: string): string[] {
  const out: string[] = [];
  const max = field === "title" ? ALERT_TITLE_MAX : ALERT_BODY_MAX;
  if ([...text].length > max) out.push(`${field} longer than ${max} chars`);
  if (text.length === 0) out.push(`${field} empty`);
  const scanned = field === "body" ? text.replaceAll("\n", "") : text;
  const bad = [...scanned].filter((c) => FORBIDDEN_ALERT_CHAR.test(c));
  if (bad.length) {
    out.push(`${field} has forbidden char(s) ${bad.map((c) => `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`).join(", ")}`);
  }
  return out;
}

function relayUrlViolations(url: string): string[] {
  const out: string[] = [];
  if (url.length > 200) out.push("longer than 200 chars");
  if (!/^[\x21-\x7E]+$/.test(url)) out.push("not all visible ASCII (0x21-0x7E)");
  if (!url.startsWith("/") || url.startsWith("//")) out.push('must start with a single "/"');
  if (url.includes("\\")) out.push("contains a backslash");
  return out;
}

test("the relay-rule checkers themselves reject what the relay rejects (so the pins below can't pass vacuously)", () => {
  assert.deepEqual(alertViolations("title", "New request"), []);
  assert.deepEqual(alertViolations("body", "line one\nline two"), []); // \n allowed in a body
  assert.notDeepEqual(alertViolations("title", "line one\nline two"), []); // …never in a title
  for (const c of ["\u0000", "\u0009", "\u001F", "\u007F", "\u0085", "\u009F", "\u061C", "\u200B", "\u200E", "\u200F", "\u2028", "\u2029", "\u202A", "\u202E", "\u2060", "\u2066", "\u2069", "\uFEFF"]) {
    assert.notDeepEqual(alertViolations("body", `ok${c}ok`), [], `U+${c.codePointAt(0)!.toString(16)} must be refused`);
  }
  assert.deepEqual(alertViolations("title", "x".repeat(60)), []);
  assert.notDeepEqual(alertViolations("title", "x".repeat(61)), []);
  assert.deepEqual(alertViolations("body", "x".repeat(120)), []);
  assert.notDeepEqual(alertViolations("body", "x".repeat(121)), []);
  // "—" and "!" are ordinary characters the relay accepts.
  assert.deepEqual(alertViolations("body", "Test notification — push is working!"), []);

  assert.deepEqual(relayUrlViolations("/issues?selected=abc"), []);
  for (const bad of ["", "issues", "//evil.example", "/a\\b", "/a b", "/caf\u00E9", "/" + "a".repeat(200)]) {
    assert.notDeepEqual(relayUrlViolations(bad), [], JSON.stringify(bad));
  }
});

// ── Request comments (guardrail 14e) ────────────────────────────────────────

test("a request comment reaches the requester's iOS device as the generic request_comment alert — no title, no text, no author", async () => {
  subRows = [
    iosSub("u-req", "apns-token-req", { user: { role: "USER", permissions: 0n, pushOnComment: true } }),
    iosSub("u-other", "apns-token-other", { user: { role: "USER", permissions: 0n, pushOnComment: true } }),
  ];
  await notifyUserRequestCommentPush({ userId: "u-req", title: "Dune", body: "Need the 4K cut?", requestId: "req-9" });
  assert.equal(relayCalls.length, 1);
  assert.deepEqual(relayCalls[0].body, {
    deviceToken: "apns-token-req",
    payload: {
      aps: { alert: { title: "New comment", body: "There's a new comment on a request" }, sound: "default" },
      url: "/requests?comments=req-9",
    },
    collapseId: "request_comment",
  });
  const raw = JSON.stringify(relayCalls[0].body);
  assert.ok(!raw.includes("Dune") && !raw.includes("Need the 4K"), "rich text must never reach the relay in cleartext");
  assert.deepEqual(errors, []);
});

test("a requester who switched pushOnComment off gets no comment push on any platform", async () => {
  subRows = [iosSub("u-req", "apns-token-off", { user: { role: "USER", permissions: 0n, pushOnComment: false } })];
  await notifyUserRequestCommentPush({ userId: "u-req", title: "Dune", body: "hello", requestId: "req-9" });
  assert.equal(relayCalls.length, 0);
});

test("a requester's comment pushes MANAGE_REQUESTS holders with pushOnComment on, never the author or a non-manager", async () => {
  subRows = [
    iosSub("u-mgr", "apns-token-mgr", { user: { role: "ADMIN", permissions: 0n, pushOnComment: true } }),
    iosSub("u-mgr-off", "apns-token-mgr-off", { user: { role: "ADMIN", permissions: 0n, pushOnComment: false } }),
    iosSub("u-author", "apns-token-author", { user: { role: "ADMIN", permissions: 0n, pushOnComment: true } }),
    iosSub("u-plain", "apns-token-plain", { user: { role: "USER", permissions: 0n, pushOnComment: true } }),
  ];
  await notifyAdminsRequestCommentPush({ title: "Dune", userName: "alice", body: "hi", requestId: "req-9", excludeUserId: "u-author" });
  assert.deepEqual(relayCalls.map((c) => (c.body as { deviceToken: string }).deviceToken), ["apns-token-mgr"]);
});

test("every APNS_ALERTS entry satisfies the relay's alert rules", () => {
  const entries = Object.entries(APNS_ALERTS);
  assert.ok(entries.length >= 12, "APNS_ALERTS unexpectedly small — is the export the real table?");
  const problems = entries.flatMap(([category, alert]) =>
    [...alertViolations("title", alert.title), ...alertViolations("body", alert.body)].map((v) => `${category}: ${v}`),
  );
  assert.deepEqual(problems, []);
});

// The generic alert is sent in the recipient's language, so every locale's
// table is cleartext the relay validates — pin them all, not only English.
test("every locale's APNs alert table satisfies the relay's alert rules, and English IS APNS_ALERTS", () => {
  assert.deepEqual(apnsAlertsFor(translatorFor("en")), APNS_ALERTS);
  for (const locale of LOCALES) {
    const table = apnsAlertsFor(translatorFor(locale));
    assert.deepEqual(Object.keys(table).sort(), Object.keys(APNS_ALERTS).sort(), locale);
    const problems = Object.entries(table).flatMap(([category, alert]) =>
      [...alertViolations("title", alert.title), ...alertViolations("body", alert.body)].map((v) => `${locale}/${category}: ${v}`),
    );
    assert.deepEqual(problems, []);
  }
});

test("a Spanish recipient gets Spanish push text (generic alert AND E2E rich text) with the payload shape unchanged", async () => {
  const device = makeDevice();
  userRows = [{ id: "u-es", pushOnApproved: true, locale: "es" }];
  subRows = [
    iosSub("u-es", "apns-token-es", {
      e2e: device,
      user: { role: "USER", permissions: 0n, notifyOnIssue: true, locale: "es" },
    }),
  ];

  // Per-user pref read carries the locale; the title is display-localized
  // from the cached TMDB translation (guardrail 40a), one read per send.
  seedTranslation("movie", 438631, { es: "Duna" });
  await approvedPushFor({ userId: "u-es", title: "Dune", mediaType: "MOVIE", tmdbId: 438631 });
  assert.deepEqual(translationReads, [["movie:438631:i18n:v2"]], "one translation read, keyed by the title's TMDB identity");
  const approved = relayCalls[0].body;
  assert.deepEqual(approved.payload.aps?.alert, { title: "Solicitud aprobada", body: "Abre Summonarr para ver los detalles" });
  assert.equal(approved.collapseId, "approved");
  // The cleartext never carries the title, localized or not.
  assert.ok(!JSON.stringify(approved.payload.aps).includes("Dun"));
  assert.deepEqual(decryptE2e(device, approved.payload.e2e!), {
    t: "Solicitud aprobada",
    b: "Se aprobó tu solicitud de Duna (Película)",
    u: "/media/movie/438631",
  });

  // Subscription-joined locale (the reporter's own row). No tmdbId ⇒ the stored
  // title as-is, and no translation read.
  await notifyUserIssueResolvedPush({ userId: "u-es", title: "Dune", issueId: "iss1" });
  assert.equal(translationReads.length, 1);
  const resolved = relayCalls[1].body;
  assert.deepEqual(resolved.payload.aps?.alert, { title: "Incidencia resuelta", body: "Se resolvió una incidencia que reportaste" });
  assert.deepEqual(decryptE2e(device, resolved.payload.e2e!), {
    t: "Incidencia resuelta: Dune",
    b: "Un administrador marcó como resuelta la incidencia que reportaste",
  });
  // Machine fields are never translated.
  assert.equal(resolved.payload.url, "/issues?selected=iss1");
  assert.equal(resolved.collapseId, "issue_resolved");
  assert.deepEqual(errors, []);
});

test("an English recipient's title costs no translation read even when a translation is cached (guardrail 40a no-op)", async () => {
  const device = makeDevice();
  userRows = [{ id: "u-en", pushOnApproved: true, locale: null }];
  subRows = [iosSub("u-en", "apns-token-en", { e2e: device })];
  seedTranslation("movie", 438631, { es: "Duna" });
  await approvedPushFor({ userId: "u-en", title: "Dune", mediaType: "MOVIE", tmdbId: 438631 });
  assert.deepEqual(translationReads, [], "no DB read for an all-English recipient set");
  assert.equal(relayCalls.length, 1);
  assert.ok(decryptE2e(device, relayCalls[0].body.payload.e2e!).b.includes("Dune"), "the stored English title");
  assert.ok(!fetchUrls.some((u) => u.includes("themoviedb")), "and no TMDB fetch");
  assert.deepEqual(errors, []);
});

test("every cleartext url a helper sends passes the relay's url rules — every category covered", async () => {
  const issueAdmin: UserMeta = { role: "ADMIN", permissions: 0n, notifyOnIssue: true };
  userRows = [{ id: "u-all", pushOnApproved: true, pushOnDeclined: true, pushOnAvailable: true }];
  subRows = [iosSub("u-all", "token-all", { user: { ...issueAdmin, pushOnComment: true } })];
  // A real Issue id is cuid2 (schema.prisma: @default(cuid(2))) — 24 lowercase
  // alphanumerics; it rides the cleartext url verbatim.
  const issueId = "k8x2m9q4r7t1v3w5y6z0a2b4";

  for (const id of [issueId, undefined]) {
    await notifyAdminsNewRequestPush({ title: "Dune", mediaType: "MOVIE", requestedBy: "alice", requestId: "req_1" });
    await notifyUserIssueMessagePush({ userId: "u-all", title: "Dune", body: "hi", issueId: id });
    await notifyUserIssueResolvedPush({ userId: "u-all", title: "Dune", resolution: "fixed", issueId: id });
    await notifyAdminsIssueMessagePush({ title: "Dune", userName: "alice", body: "hi", issueId: id });
    await notifyAdminsNewIssuePush({ title: "Dune", issueType: "PLAYBACK", reportedBy: "alice", issueId: id });
  }
  await notifyUserRequestCommentPush({ userId: "u-all", title: "Dune", body: "hi", requestId: "k8x2m9q4r7t1v3w5y6z0a2b4" });
  await notifyAdminsRequestCommentPush({ title: "Dune", userName: "alice", body: "hi", requestId: "k8x2m9q4r7t1v3w5y6z0a2b4" });
  await notifyAdminGrabCompletedPush({ userId: "u-all", title: "Dune", scope: "MOVIE", issueId });
  await notifyAdminsManualInteractionRequiredPush({ service: "Radarr", title: "Dune" });
  await notifyAdminsDeletionVoteThresholdPush({ title: "Dune", mediaType: "MOVIE", voteCount: 5, tmdbId: 438631 });
  const batch = [{ requestedBy: "u-all", title: "Dune", mediaType: "MOVIE", tmdbId: 438631 }];
  await notifyUsersRequestsAvailablePush(batch);
  await notifyUsersRequestsApprovedPush(batch);
  await notifyUsersRequestsDeclinedPush(batch);
  await sendApnsTestToUser("u-all");
  await sendAppUpdateNoticeToAllIos();

  // Coverage is derived, not asserted by hand: a new category with no sender
  // exercised here fails this line until the test learns to send it.
  assert.deepEqual(
    [...new Set(relayCalls.map((c) => c.body.collapseId))].sort(),
    Object.keys(APNS_ALERTS).sort(),
  );
  const urls = [...new Set(relayCalls.map((c) => c.body.payload.url ?? "<missing>"))];
  assert.ok(urls.includes(`/issues?selected=${issueId}`), urls.join(" "));
  const problems = urls.flatMap((u) => relayUrlViolations(u).map((v) => `${u}: ${v}`));
  assert.deepEqual(problems, []);
  // The cleartext alert on the wire is exactly the table entry, so the table
  // pin above is the whole alert contract.
  for (const c of relayCalls) {
    assert.deepEqual(c.body.payload.aps?.alert, APNS_ALERTS[c.body.collapseId as keyof typeof APNS_ALERTS]);
  }
  assert.deepEqual(errors, []);
});

// ── web (VAPID) branch ──────────────────────────────────────────────────────

test("web send: stored Setting keys reach the wire (k=) and the decrypted subscription material passes validation", async () => {
  seedWebPushKeys();
  userRows = [{ id: "u-web", pushOnApproved: true }];
  subRows = [webSub("u-web", "sub-main")];

  await approvedPushFor({ userId: "u-web", title: "Dune", mediaType: "MOVIE" });

  assert.equal(webCalls.length, 1);
  assert.equal(webCalls[0].url, "https://203.0.113.5/push/sub-main");
  // The payload was really encrypted (aes128gcm) — sendPushNotification rejects
  // malformed p256dh/auth BEFORE any network call, so reaching the endpoint
  // proves the token-crypto decrypt round-tripped the real material.
  assert.equal(webCalls[0].headers.get("content-encoding"), "aes128gcm");
  const auth = webCalls[0].headers.get("authorization") ?? "";
  const k = auth.match(/k=([A-Za-z0-9_-]+)$/)?.[1];
  assert.equal(k, WEB_VAPID.publicKey, "the STORED vapid public key must be the one advertised on the wire");
  assert.deepEqual(errors, []);
});

test("web failures: 410 prunes the subscription silently; other statuses log and keep it; siblings still deliver", async () => {
  seedWebPushKeys();
  userRows = [{ id: "u-web2", pushOnApproved: true }];
  const goneSub = webSub("u-web2", "sub-gone");
  const okSub = webSub("u-web2", "sub-ok");
  subRows = [goneSub, okSub];
  webRespond = (call) =>
    call.url.includes("sub-gone") ? new Response("gone", { status: 410 }) : new Response(null, { status: 201 });

  await approvedPushFor({ userId: "u-web2", title: "Dune", mediaType: "MOVIE" });

  assert.equal(webCalls.length, 2); // the dead subscription didn't stop the healthy one
  assert.deepEqual(subDeletes, [{ where: { endpoint: goneSub.endpoint } }]);
  // Length check, not deepEqual: deepEqual's `asserts actual is T` overload would
  // narrow `errors` to never[] and break the .includes() probe below.
  assert.equal(errors.length, 0); // a revoked-subscription prune is expected housekeeping, not an error

  // A non-410/404 failure is a real error: logged, and the row is KEPT.
  webRespond = () => new Response("upstream sad", { status: 400 });
  await approvedPushFor({ userId: "u-web2", title: "Dune", mediaType: "MOVIE" });
  assert.equal(subDeletes.length, 1); // no new prune
  assert.ok(errors.some((e) => e.includes("[push] Send failed:")), errors.join("\n"));
});

test("missing VAPID keys skip the web device but must NOT block a sibling iOS send (relay needs no VAPID)", async () => {
  // No vapid* Settings at all — pushContext still proceeds with keys: null.
  userRows = [{ id: "u-both", pushOnApproved: true }];
  subRows = [webSub("u-both", "sub-nokeys"), iosSub("u-both", "apns-token-both")];

  await approvedPushFor({ userId: "u-both", title: "Dune", mediaType: "MOVIE" });

  assert.equal(webCalls.length, 0); // web silently skipped — no keys to sign with
  assert.equal(relayCalls.length, 1); // iOS delivered through the relay regardless
  assert.equal(relayCalls[0].body.deviceToken, "apns-token-both");
  assert.deepEqual(errors, []);
});

// ── feature-flag gating + failure isolation ─────────────────────────────────

test("feature.integration.push=false short-circuits every notify helper: zero subscription/user queries, zero network", async () => {
  settings.set("feature.integration.push", "false");
  subRows = [iosSub("u-admin", "apns-token-gated", { user: ADMIN })];
  userRows = [{ id: "u-x", pushOnApproved: true, pushOnAvailable: true }];

  await notifyAdminsNewRequestPush({ title: "Dune", mediaType: "MOVIE", requestedBy: "alice" });
  await approvedPushFor({ userId: "u-x", title: "Dune", mediaType: "MOVIE" });
  await notifyUsersRequestsAvailablePush([{ requestedBy: "u-x", title: "Dune", mediaType: "MOVIE" }]);
  await notifyAdminsNewIssuePush({ title: "Dune", issueType: "VIDEO", reportedBy: "alice" });
  assert.equal(await notifyAdminGrabCompletedPush({ userId: "u-x", title: "Dune", scope: "ALL", issueId: "i1" }), "skipped-disabled", "push switched off is its own outcome, not a key problem");

  assert.equal(subQueries.length, 0);
  assert.equal(userFindUniqueCalls.length, 0);
  assert.equal(userFindManyCalls.length, 0);
  assert.equal(fetchUrls.length, 0);
  assert.deepEqual(errors, []);
});

test("a subscription-query failure is swallowed into the helper's scoped log — the caller never sees a throw", async () => {
  subRows = [iosSub("u-admin", "token-admin", { user: ADMIN })]; // a holder, so the device read runs
  subFindManyImpl = async () => {
    throw new Error("pool exhausted");
  };

  await notifyAdminsNewRequestPush({ title: "Dune", mediaType: "MOVIE", requestedBy: "alice" });

  assert.equal(errors.length, 1);
  assert.ok(errors[0].includes("[push] Failed to notify admins (request):"), errors[0]);
  assert.ok(errors[0].includes("pool exhausted"));
  assert.equal(fetchUrls.length, 0);
});

test("batch request-status pushes skip a DISABLED requester on every notifier, available included (guardrail 33)", async () => {
  userRows = [
    { id: "u-live", pushOnApproved: true, pushOnDeclined: true, pushOnAvailable: true },
    { id: "u-gone", pushOnApproved: true, pushOnDeclined: true, pushOnAvailable: true, deactivatedAt: new Date("2026-07-01T00:00:00.000Z") },
  ];
  subRows = [iosSub("u-live", "token-live"), iosSub("u-gone", "token-gone")];
  const batch = [
    { requestedBy: "u-live", title: "Dune", mediaType: "MOVIE", tmdbId: 438631 },
    { requestedBy: "u-gone", title: "Andor", mediaType: "TV", tmdbId: 83867 },
  ];

  await notifyUsersRequestsAvailablePush(batch);
  await notifyUsersRequestsApprovedPush(batch);
  await notifyUsersRequestsDeclinedPush(batch);

  for (const call of userFindManyCalls) assert.equal(call.where.deactivatedAt, null, "every pref query filters disabled accounts");
  assert.deepEqual(relayCalls.map((c) => c.body.deviceToken), ["token-live", "token-live", "token-live"]);
  assert.deepEqual(errors, []);
});

test("empty batch input is a TOTAL no-op — not even the feature-flag read happens", async () => {
  await notifyUsersRequestsAvailablePush([]);
  await notifyUsersRequestsApprovedPush([]);
  await notifyUsersRequestsDeclinedPush([]);

  assert.equal(settingFindManyKeys.length, 0);
  assert.equal(subQueries.length, 0);
  assert.equal(userFindManyCalls.length, 0);
  assert.equal(fetchUrls.length, 0);
});

// ── recipient selection ─────────────────────────────────────────────────────

test("admin pushes go to MANAGE_REQUESTS holders only: ADMIN superbit and raw grant pass; USER/ISSUE_ADMIN presets don't; requester excluded", async () => {
  subRows = [
    iosSub("u-admin", "token-role-admin", { user: { role: "ADMIN", permissions: 0n } }),
    iosSub("u-operator", "token-raw-grant", { user: { role: "USER", permissions: 4n } }), // MANAGE_REQUESTS = 1n<<2n
    iosSub("u-pleb", "token-plain-user", { user: { role: "USER", permissions: 0n } }), // USER preset: request bits only
    iosSub("u-issues", "token-issue-admin", { user: { role: "ISSUE_ADMIN", permissions: 0n } }), // MANAGE_ISSUES only
    iosSub("u-requester", "token-self", { user: { role: "ADMIN", permissions: 0n } }), // the acting admin
  ];

  await notifyAdminsNewRequestPush({
    title: "Dune",
    mediaType: "MOVIE",
    requestedBy: "alice",
    excludeUserId: "u-requester",
  });

  // Exact query shapes: the users are read first (DB-level exclusion, active
  // only — disabled accounts keep their PushSubscription rows, guardrail 33),
  // the bitmask is checked in JS, and only the holders' devices are read.
  assert.deepEqual(userFindManyCalls[0], {
    where: { deactivatedAt: null, id: { not: "u-requester" } },
    select: { id: true, role: true, permissions: true },
  });
  assert.deepEqual(subQueries[0], {
    where: { userId: { in: ["u-admin", "u-operator"] }, user: { deactivatedAt: null } },
    include: { user: { select: { locale: true } } },
  });
  assert.deepEqual(
    relayCalls.map((c) => c.body.deviceToken).sort(),
    ["token-raw-grant", "token-role-admin"],
  );

  // No excludeUserId (deletion-vote broadcast): unfiltered where, same bitmask
  // — so the previously-excluded admin's device is now included as well.
  relayCalls.length = 0;
  await notifyAdminsDeletionVoteThresholdPush({ title: "Dune", mediaType: "MOVIE", voteCount: 5 });
  assert.deepEqual(userFindManyCalls[1].where, { deactivatedAt: null });
  assert.deepEqual(subQueries[1].where, { userId: { in: ["u-admin", "u-operator", "u-requester"] }, user: { deactivatedAt: null } });
  assert.deepEqual(
    relayCalls.map((c) => c.body.deviceToken).sort(),
    ["token-raw-grant", "token-role-admin", "token-self"],
  );
  assert.equal(relayCalls[0].body.collapseId, "deletion_votes");
  assert.equal(relayCalls[0].body.payload.url, "/votes");
});

test("manual-import push names the Radarr/Sonarr INSTANCE, never the download client; the default instance stays bare", async () => {
  const device = makeDevice();
  subRows = [iosSub("u-admin", "token-manual", { e2e: device, user: { role: "ADMIN", permissions: 0n } })];

  // A named instance: both the title and body carry the *arr instance the admin
  // has to open. The webhook used to pass payload.downloadClient ("SABnzbd") here,
  // which named where the file sat instead of which queue to resolve it in.
  await notifyAdminsManualInteractionRequiredPush({ service: "Sonarr", title: "Frieren S02E03", instanceName: "Anime" });
  assert.equal(relayCalls.length, 1);
  assert.equal(relayCalls[0].body.collapseId, "manual_interaction");
  assert.equal(relayCalls[0].body.payload.url, "/admin");
  assert.deepEqual(decryptE2e(device, relayCalls[0].body.payload.e2e!), {
    t: "Sonarr (Anime): manual import needed",
    b: "Frieren S02E03 is stuck in the Sonarr (Anime) queue and needs a manual import",
  });
  for (const field of ["t", "b"] as const) {
    assert.doesNotMatch(decryptE2e(device, relayCalls[0].body.payload.e2e!)[field], /sab|nzb|torrent|qbit/i);
  }

  // The synthesized default instance ("Default") and an absent name both read as
  // the bare service — a single-instance deployment must not see "(Default)".
  await notifyAdminsManualInteractionRequiredPush({ service: "Radarr", title: "Dune", instanceName: "Default" });
  await notifyAdminsManualInteractionRequiredPush({ service: "Radarr", title: "Dune" });
  assert.equal(relayCalls.length, 3);
  for (const call of relayCalls.slice(1)) {
    assert.deepEqual(decryptE2e(device, call.body.payload.e2e!), {
      t: "Radarr: manual import needed",
      b: "Dune is stuck in the Radarr queue and needs a manual import",
    });
  }
  assert.deepEqual(errors, []);
});

test("issue pushes: notifyOnIssue rides the where clause, MANAGE_ISSUES the bitmask; restrict==exclude is a zero-query no-op", async () => {
  subRows = [
    iosSub("u-ia", "token-issue-admin-on", { user: { role: "ISSUE_ADMIN", permissions: 0n, notifyOnIssue: true } }),
    iosSub("u-adm", "token-admin-on", { user: { role: "ADMIN", permissions: 0n, notifyOnIssue: true } }),
    iosSub("u-muted", "token-issue-admin-muted", { user: { role: "ISSUE_ADMIN", permissions: 0n, notifyOnIssue: false } }),
    iosSub("u-user", "token-user-on", { user: { role: "USER", permissions: 0n, notifyOnIssue: true } }),
  ];

  await notifyAdminsNewIssuePush({ title: "Dune", issueType: "VIDEO", reportedBy: "alice", excludeUserId: "u-rep" });

  assert.deepEqual(userFindManyCalls[0], {
    where: { deactivatedAt: null, notifyOnIssue: true, id: { not: "u-rep" } },
    select: { id: true, role: true, permissions: true },
  });
  assert.deepEqual(subQueries[0], {
    where: { userId: { in: ["u-ia", "u-adm"] }, user: { deactivatedAt: null } },
    include: { user: { select: { locale: true } } },
  });
  assert.deepEqual(
    relayCalls.map((c) => c.body.deviceToken).sort(),
    ["token-admin-on", "token-issue-admin-on"],
  );
  assert.equal(relayCalls[0].body.collapseId, "new_issue");

  // restrictToUserId === excludeUserId (the grab-completion self-notify case):
  // resolved to [] BEFORE any query — nothing hits the subscription table.
  const queriesBefore = subQueries.length;
  relayCalls.length = 0;
  await notifyAdminsIssueMessagePush({
    title: "Dune",
    userName: "alice",
    body: "hi",
    restrictToUserId: "u-ia",
    excludeUserId: "u-ia",
  });
  assert.equal(subQueries.length, queriesBefore);
  assert.equal(relayCalls.length, 0);

  // restrictToUserId alone narrows the where to exactly that user.
  await notifyAdminsIssueMessagePush({ title: "Dune", userName: "alice", body: "hi", restrictToUserId: "u-ia" });
  assert.deepEqual(userFindManyCalls.at(-1)?.where, { deactivatedAt: null, notifyOnIssue: true, id: "u-ia" });
  assert.deepEqual(subQueries.at(-1)?.where, { userId: { in: ["u-ia"] }, user: { deactivatedAt: null } });
  assert.deepEqual(relayCalls.map((c) => c.body.deviceToken), ["token-issue-admin-on"]);
});

test("per-user pref gates read exactly their column and stop BEFORE the subscription query when off", async () => {
  userRows = [{ id: "u-pref", pushOnApproved: false, pushOnDeclined: true }];
  subRows = [iosSub("u-pref", "token-pref")];

  // pushOnApproved=false: the pref read happens, the subscription read doesn't.
  await approvedPushFor({ userId: "u-pref", title: "Dune", mediaType: "MOVIE" });
  assert.deepEqual(userFindManyCalls[0], {
    where: { id: { in: ["u-pref"] }, pushOnApproved: true, deactivatedAt: null },
    select: { id: true, locale: true },
  });
  assert.equal(subQueries.length, 0);
  assert.equal(fetchUrls.length, 0);

  // pushOnDeclined=true: its own column is read and the push goes out.
  await declinedPushFor({ userId: "u-pref", title: "Dune", mediaType: "MOVIE" });
  assert.deepEqual(userFindManyCalls[1].where, { id: { in: ["u-pref"] }, pushOnDeclined: true, deactivatedAt: null });
  assert.equal(userFindUniqueCalls.length, 0, "no per-user findUnique read is left");
  assert.equal(subQueries.length, 1);
  assert.deepEqual(relayCalls.map((c) => c.body.deviceToken), ["token-pref"]);
  assert.equal(relayCalls[0].body.collapseId, "declined");
});

test("issue-reply push to the reporter: notifyOnIssue where-shape, 100-char body truncation, and the issue deep URL", async () => {
  const device = makeDevice();
  subRows = [iosSub("u-rep", "token-reporter", { e2e: device, user: { role: "USER", permissions: 0n, notifyOnIssue: true } })];
  const longBody = "y".repeat(150);

  await notifyUserIssueMessagePush({ userId: "u-rep", title: "Stutter on Dune", body: longBody, issueId: "iss-9" });

  // Recipient query: the user's own subs, gated on their notifyOnIssue pref in
  // the where itself (no include — no role filtering for the reporter).
  assert.deepEqual(subQueries[0], {
    where: { userId: "u-rep", user: { notifyOnIssue: true, deactivatedAt: null } }, // guardrail 33
    include: { user: { select: { locale: true } } }, // the reporter's language
  });
  assert.equal(relayCalls.length, 1);
  assert.equal(relayCalls[0].body.payload.url, "/issues?selected=iss-9");
  assert.equal(relayCalls[0].body.collapseId, "issue_reply");
  const rich = decryptE2e(device, relayCalls[0].body.payload.e2e!);
  assert.equal(rich.t, "Admin replied on: Stutter on Dune");
  assert.equal(rich.b, "y".repeat(97) + "…"); // 100-char cap: 97 + ellipsis
});

test("push text never carries half an emoji: the app drops a whole blob it cannot decode", async () => {
  const device = makeDevice();
  subRows = [iosSub("u-rep", "token-reporter", { e2e: device, user: { role: "USER", permissions: 0n, notifyOnIssue: true } })];
  // The cut at 97 falls inside the pair; the title arrives already broken.
  await notifyUserIssueMessagePush({ userId: "u-rep", title: "Dune \ud83d", body: "y".repeat(96) + "\u{1F600}" + "y".repeat(20), issueId: "iss-9" });

  const rich = decryptE2e(device, relayCalls[0].body.payload.e2e!);
  assert.equal(rich.b, "y".repeat(96) + "…");
  assert.equal(rich.t, "Admin replied on: Dune \ufffd");

  // A body short enough not to be cut is repaired too.
  await notifyUserIssueMessagePush({ userId: "u-rep", title: "Dune", body: "short \ud83d", issueId: "iss-9" });
  assert.equal(decryptE2e(device, relayCalls[1].body.payload.e2e!).b, "short \ufffd");
});

// ── batch fan-out ───────────────────────────────────────────────────────────

test("available batch: deduped pref query, ALL of an eligible user's devices per request, exact rich payloads + deep links", async () => {
  const dev1 = makeDevice();
  const dev2 = makeDevice();
  const deviceByToken = new Map<string, Device>([
    ["avail-dev-1", dev1],
    ["avail-dev-2", dev2],
  ]);
  userRows = [
    { id: "u1", pushOnAvailable: true },
    { id: "u2", pushOnAvailable: false }, // opted out
    { id: "u3", pushOnAvailable: true }, // opted in but has no devices
  ];
  subRows = [
    iosSub("u1", "avail-dev-1", { e2e: dev1 }),
    iosSub("u1", "avail-dev-2", { e2e: dev2 }),
    iosSub("u2", "avail-dev-optout"),
  ];

  await notifyUsersRequestsAvailablePush([
    { requestedBy: "u1", title: "Heat", mediaType: "MOVIE", tmdbId: 949 },
    { requestedBy: "u2", title: "Dune", mediaType: "MOVIE" },
    { requestedBy: "u1", title: "Andor", mediaType: "TV" }, // duplicate user → deduped in the pref query
    { requestedBy: "u3", title: "Alien", mediaType: "MOVIE" },
  ]);

  // One pref query over the UNIQUE requester ids, selecting only ids — disabled
  // accounts filtered like the approved/declined batches (guardrail 33).
  assert.equal(userFindManyCalls.length, 1);
  assert.deepEqual(userFindManyCalls[0], {
    where: { id: { in: ["u1", "u2", "u3"] }, pushOnAvailable: true, deactivatedAt: null },
    select: { id: true, locale: true },
  });
  // One subscription query over the eligible users only.
  assert.deepEqual(subQueries[0]?.where, { userId: { in: ["u1", "u3"] } });

  // u1's TWO devices each get BOTH of u1's requests; the opted-out user's
  // device gets nothing; the device-less user produces no jobs.
  assert.equal(relayCalls.length, 4);
  const delivered = relayCalls
    .map((c) => ({ token: c.body.deviceToken, ...decryptE2e(deviceByToken.get(c.body.deviceToken)!, c.body.payload.e2e!) }))
    .sort((a, b) => (a.token + a.b).localeCompare(b.token + b.b));
  assert.deepEqual(delivered, [
    { token: "avail-dev-1", t: "Now Available", b: "Your Movie Heat is ready to watch", u: "/media/movie/949" },
    { token: "avail-dev-1", t: "Now Available", b: "Your TV Show Andor is ready to watch" },
    { token: "avail-dev-2", t: "Now Available", b: "Your Movie Heat is ready to watch", u: "/media/movie/949" },
    { token: "avail-dev-2", t: "Now Available", b: "Your TV Show Andor is ready to watch" },
  ]);
  for (const c of relayCalls) assert.equal(c.body.collapseId, "available");
  assert.deepEqual(errors, []);
});

// ── operator diagnostics + outcome counters ─────────────────────────────────

test("sendApnsTestToUser: bypasses the disabled flag, selects ONLY the user's iOS rows, reports per-device results", async () => {
  settings.set("feature.integration.push", "false"); // diagnostics ignore the off-switch
  const device = makeDevice();
  subRows = [
    iosSub("u-me", "test-ios-1", { e2e: device, label: "iPhone", endpoint: "apns:device/0123456789abcdefghij" }),
    iosSub("u-me", "test-ios-2", { label: null, endpoint: "apns:device/aaaabbbbccccddddeeee" }),
    webSub("u-me", "test-web"), // web rows are tested separately via VAPID — never selected
    iosSub("u-other", "test-other-user"),
  ];
  relayRespond = (call) =>
    call.body.deviceToken === "test-ios-2" ? jsonResponse({ error: "boom" }, 500) : jsonResponse({ ok: true });

  const results = await sendApnsTestToUser("u-me");

  assert.deepEqual(subQueries[0]?.where, { userId: "u-me", platform: "ios" });
  // Per-device outcome, endpoints truncated to 28 chars for display, one
  // failure isolated (both literals pin the truncation).
  assert.deepEqual(results, [
    { endpoint: "apns:device/0123456789abcdef…", label: "iPhone", ok: true },
    { endpoint: "apns:device/aaaabbbbccccdddd…", label: null, ok: false },
  ]);
  assert.equal(relayCalls.length, 2); // the web row and the other user's row never sent
  // The cleartext alert is the generic test banner (no emoji)…
  assert.deepEqual(relayCalls[0].body.payload.aps?.alert, { title: "Summonarr", body: "Test notification — push is working!" });
  assert.equal(relayCalls[0].body.collapseId, "test");
  // …while the E2E envelope carries the rich text through the same path the
  // real notifications use.
  assert.deepEqual(decryptE2e(device, relayCalls[0].body.payload.e2e!), {
    t: "Summonarr",
    b: "Test notification — push is working! 🎉",
  });
});

test("sendAppUpdateNoticeToAllIos: every iOS device across users, {sent, failed} counters, unregistered rows pruned", async () => {
  settings.set("feature.integration.push", "false"); // operator broadcast ignores the off-switch
  const ok = iosSub("u-a", "upd-ok");
  const goneRow = iosSub("u-b", "upd-unregistered");
  const flaky = iosSub("u-b", "upd-500");
  subRows = [ok, goneRow, flaky, webSub("u-a", "upd-web")]; // web row excluded by the platform filter
  relayRespond = (call) => {
    if (call.body.deviceToken === "upd-unregistered") return jsonResponse({ ok: false, reason: "unregistered" });
    if (call.body.deviceToken === "upd-500") return jsonResponse({ error: "later" }, 500);
    return jsonResponse({ ok: true });
  };

  const counts = await sendAppUpdateNoticeToAllIos();

  // The deactivatedAt filter is the point, not incidental: a disabled account
  // keeps its PushSubscription rows (guardrail 33), so without it a removed user
  // is told to update an app they can no longer sign into. Every sibling fan-out
  // in push.ts carries the same clause; this broadcast used to be the one that
  // did not.
  assert.deepEqual(subQueries[0]?.where, { platform: "ios", user: { deactivatedAt: null } });
  assert.equal(relayCalls.length, 3);
  assert.deepEqual(counts, { sent: 1, failed: 2 }); // unregistered + 500 both count as failed
  assert.deepEqual(subDeletes, [{ where: { endpoint: goneRow.endpoint } }]); // and the dead token is pruned
  assert.deepEqual(relayCalls[0].body.payload.aps?.alert, {
    title: "Update Summonarr",
    body: "A new version of the Summonarr app is available on the App Store",
  });
  assert.equal(relayCalls[0].body.collapseId, "app_update");
});

// The admin who pressed Replace: an issue admin (MANAGE_ISSUES via the role
// preset). notifyOnIssue is deliberately off — the grab push is theirs alone
// and is not an opt-in issue notice.
const GRAB_ADMIN: UserMeta = { role: "ISSUE_ADMIN", permissions: 0n, notifyOnIssue: false };

test("grab-completed reaches only a MANAGE_ISSUES holder: a demoted admin's devices are skipped with an outcome that settles the row", async () => {
  const data = { userId: "u-grab", title: "Dune", scope: "MOVIE", issueId: "iss-9" };
  // Lost MANAGE_ISSUES (now a plain USER) but still has a device.
  subRows = [iosSub("u-grab", "grab-demoted", { user: { role: "USER", permissions: 0n, notifyOnIssue: true } })];
  const before = relayCalls.length;
  assert.equal(await notifyAdminGrabCompletedPush(data), "skipped-no-subs");
  assert.equal(relayCalls.length, before, "nothing is sent to an admin who lost MANAGE_ISSUES");

  // A raw MANAGE_ISSUES grant on a USER role still qualifies.
  subRows = [iosSub("u-grab", "grab-granted", { user: { role: "USER", permissions: Permission.MANAGE_ISSUES, notifyOnIssue: false } })];
  assert.equal(await notifyAdminGrabCompletedPush(data), "delivered");
});

test("grab-completed outcome mapping: skipped-no-subs / delivered / rejected (a token-less iOS row is refused with zero network)", async () => {
  const data = { userId: "u-grab", title: "Dune Part Two", scope: "SEASON", seasonNumber: 2, issueId: "iss-7" };

  // No subscriptions at all → the caller is told to backstop via another channel.
  assert.equal(await notifyAdminGrabCompletedPush(data), "skipped-no-subs");

  // One healthy device → delivered (any success wins), with the season-scoped
  // rich body observable through the E2E envelope.
  const device = makeDevice();
  subRows = [iosSub("u-grab", "grab-ok", { e2e: device, user: GRAB_ADMIN })];
  assert.equal(await notifyAdminGrabCompletedPush(data), "delivered");
  assert.equal(relayCalls.at(-1)?.body.collapseId, "grab_complete");
  // The admin issue view, where the admin who pressed Replace works the issue.
  assert.equal(relayCalls.at(-1)?.body.payload.url, "/admin/issues?selected=iss-7");
  // No u key: grab pushes carry no media deep link — the tap target is the
  // cleartext payload.url (/admin/issues?selected=…) alone.
  assert.deepEqual(decryptE2e(device, relayCalls.at(-1)!.body.payload.e2e!), {
    t: "Download complete",
    b: "Dune Part Two Season 2 has finished downloading",
  });

  // An iOS row with no deviceToken can never deliver: sendApns refuses before
  // any network call, and a refusal is not worth repeating (guardrail 14f).
  const broken = iosSub("u-grab", "grab-broken", { user: GRAB_ADMIN });
  broken.deviceToken = null;
  subRows = [broken];
  const fetchesBefore = fetchUrls.length;
  assert.equal(await notifyAdminGrabCompletedPush(data), "rejected");
  assert.equal(fetchUrls.length, fetchesBefore);
});

test("grab-completed: only a send worth repeating reads as failed — every device refusing (relay 4xx, undecryptable token or web keys) is rejected", async () => {
  const data = { userId: "u-grab", title: "Dune", scope: "MOVIE", issueId: "iss-8" };

  // The relay refuses the payload (400): the verdict repeats forever.
  subRows = [iosSub("u-grab", "grab-400", { user: GRAB_ADMIN })];
  relayRespond = () => jsonResponse({ ok: false, error: "bad payload" }, 400);
  assert.equal(await notifyAdminGrabCompletedPush(data), "rejected");

  // A 5xx and a 429 are worth repeating.
  relayRespond = () => jsonResponse({ ok: false }, 503);
  assert.equal(await notifyAdminGrabCompletedPush(data), "failed");
  relayRespond = () => jsonResponse({ ok: false }, 429);
  assert.equal(await notifyAdminGrabCompletedPush(data), "failed");

  // One refused device beside one that got no answer: still worth repeating.
  let n = 0;
  subRows = [iosSub("u-grab", "grab-a", { user: GRAB_ADMIN }), iosSub("u-grab", "grab-b", { user: GRAB_ADMIN })];
  relayRespond = () => (n++ === 0 ? jsonResponse({ ok: false }, 400) : jsonResponse({ ok: false }, 502));
  assert.equal(await notifyAdminGrabCompletedPush(data), "failed");

  // A device token that will not decrypt fails the same way every time.
  relayRespond = () => jsonResponse({ ok: true });
  const corrupt = iosSub("u-grab", "grab-corrupt", { user: GRAB_ADMIN });
  corrupt.deviceToken = "enc:v1:not-a-real-ciphertext";
  subRows = [corrupt];
  const before = relayCalls.length;
  assert.equal(await notifyAdminGrabCompletedPush(data), "rejected");
  assert.equal(relayCalls.length, before, "nothing is sent for a token that won't decrypt");

  // Likewise a web subscription whose key material won't decrypt.
  seedWebPushKeys();
  const web = webSub("u-grab", "grab-web-corrupt", { user: GRAB_ADMIN });
  web.auth = "enc:v1:not-a-real-ciphertext";
  subRows = [web];
  assert.equal(await notifyAdminGrabCompletedPush(data), "rejected");
  assert.equal(webCalls.length, 0);

  // And web keys that decrypt but are not Web Push keys (a 15-byte auth secret,
  // an off-curve point): every attempt fails the same way, so refused.
  const shortAuth = webSub("u-grab", "grab-web-short-auth", { user: GRAB_ADMIN });
  shortAuth.auth = encryptToken(randomBytes(15).toString("base64url"));
  const offCurve = webSub("u-grab", "grab-web-off-curve", { user: GRAB_ADMIN });
  offCurve.p256dh = encryptToken(Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 1)]).toString("base64url"));
  subRows = [shortAuth, offCurve];
  assert.equal(await notifyAdminGrabCompletedPush(data), "rejected");
  assert.equal(webCalls.length, 0);
});

// ── VAPID contact (RFC 8292 `sub` must be a URI) ────────────────────────────

test("buildVapidContact unwraps an RFC 5322 display-name From into a parseable mailto:", () => {
  // smtpFrom legitimately holds a header value — email.ts consumes it as one — and
  // concatenating it raw into `mailto:` yields an unparseable URI. Push services that
  // validate `sub` reject the signed JWT, so every web push fails with nothing in the
  // log pointing at the From address. /api/push/test built the contact inline and
  // reproduced exactly that, so the admin "send test notification" button failed on any
  // deployment with a display-name From while real notifications worked.
  assert.equal(buildVapidContact("Summonarr <noreply@host.tld>", null), "mailto:noreply@host.tld");
  assert.equal(buildVapidContact('"Summonarr Requests" <a@b.co>', null), "mailto:a@b.co");
  // Every accepted value must survive URL parsing — the property the unwrap exists for.
  for (const from of ["Summonarr <noreply@host.tld>", "plain@host.tld"]) {
    assert.doesNotThrow(() => new URL(buildVapidContact(from, null)));
  }
});

test("buildVapidContact passes a bare address through and falls back sensibly", () => {
  assert.equal(buildVapidContact("noreply@host.tld", null), "mailto:noreply@host.tld");
  assert.equal(buildVapidContact("  spaced@host.tld  ", null), "mailto:spaced@host.tld");
  assert.equal(buildVapidContact(null, "user@host.tld"), "mailto:user@host.tld", "smtpUser is the second choice");
  assert.equal(buildVapidContact(null, null), "mailto:admin@localhost");
  assert.equal(buildVapidContact("", ""), "mailto:admin@localhost");
});

test("process-wide relay cache (guardrail 27a): an invalidation in one chunk's copy reaches the copy a sender reads", async () => {
  subRows = [iosSub("u-chunk", "token-chunk")];
  let relayReads = 0;
  settingFindManyHook = async (keys) => {
    if (keys.includes("apnsRelayUrl")) relayReads++;
  };
  const otherSpecifier = "../src/lib/push.ts?chunk=settings-route";
  const other: typeof import("../src/lib/push.ts") = await import(otherSpecifier);
  assert.notEqual(other.invalidateApnsRelayCache, invalidateApnsRelayCache, "a distinct module instance");
  await sendApnsTestToUser("u-chunk"); // warms the cache
  const warm = relayReads;
  await sendApnsTestToUser("u-chunk");
  assert.equal(relayReads, warm, "the cached config is reused");
  other.invalidateApnsRelayCache(); // the settings route's copy
  await sendApnsTestToUser("u-chunk");
  assert.equal(relayReads, warm + 1, "the sender's copy re-read the config after the other copy invalidated it");
});

test("a relay error body with non-string fields is read as no detail, never printed as [object Object]", async () => {
  subRows = [iosSub("u-odd", "token-odd")];
  relayRespond = () => jsonResponse({ error: { nested: true }, reason: 42 }, 400);
  await sendApnsTestToUser("u-odd");
  assert.ok(errors.some((e) => e.includes("APNs relay rejected the payload (400: no error given)")), errors.join("\n"));
  assert.ok(!errors.some((e) => e.includes("[object Object]")));
});

// ═══ Failure reporting (guardrail 14f) ══════════════════════════════════════
// The batch notifiers answer the indexes of the requests still OWED: no device
// of that requester got the push, and at least one send is worth repeating.

test("batch push answers the requests still owed: every device failed transiently — never one a device received, one the relay refused, or a requester with no device", async () => {
  userRows = [
    { id: "u-ok", pushOnAvailable: true },
    { id: "u-down", pushOnAvailable: true },
    { id: "u-mixed", pushOnAvailable: true },
    { id: "u-refused", pushOnAvailable: true },
    { id: "u-nodevice", pushOnAvailable: true },
  ];
  subRows = [
    iosSub("u-ok", "tok-ok"),
    iosSub("u-down", "tok-down-1"),
    iosSub("u-down", "tok-down-2"),
    iosSub("u-mixed", "tok-mixed-ok"),
    iosSub("u-mixed", "tok-mixed-down"),
    iosSub("u-refused", "tok-refused"),
  ];
  const before = relayRespond;
  relayRespond = (call) => {
    const token = call.body.deviceToken;
    if (token.includes("down")) return new Response(JSON.stringify({ error: "upstream" }), { status: 503, headers: { "content-type": "application/json" } });
    if (token.includes("refused")) return new Response(JSON.stringify({ error: "bad payload" }), { status: 422, headers: { "content-type": "application/json" } });
    return jsonResponse({ ok: true });
  };
  try {
    const failed = await notifyUsersRequestsAvailablePush([
      { requestedBy: "u-ok", title: "A", mediaType: "MOVIE" },
      { requestedBy: "u-down", title: "B", mediaType: "MOVIE" },
      { requestedBy: "u-mixed", title: "C", mediaType: "MOVIE" },
      { requestedBy: "u-refused", title: "D", mediaType: "MOVIE" },
      { requestedBy: "u-nodevice", title: "E", mediaType: "MOVIE" },
    ]);
    assert.deepEqual(failed, [1], "only the requester none of whose devices was reached, by a failure that can pass");
  } finally {
    relayRespond = before;
  }
});

test("batch push: an empty batch and a requester who is not eligible owe nothing", async () => {
  assert.deepEqual(await notifyUsersRequestsAvailablePush([]), []);
  userRows = [];
  assert.deepEqual(await notifyUsersRequestsAvailablePush([{ requestedBy: "u-x", title: "A", mediaType: "MOVIE" }]), []);
});

// A broken stored pair can't be repaired by a request: repeat calls must not
// each generate a keypair, open the advisory-locked transaction and log again.
test("a broken VAPID pair is answered from memory: one locked transaction and one log line, until the stored state changes", async () => {
  resetLogDedup();
  settings.set("vapidPublicKey", "surviving-public-half");
  for (let i = 0; i < 5; i++) assert.equal(await getOrCreateVapidPublicKey(), "surviving-public-half");
  assert.equal(txCalls, 1, "only the first call takes the lock");
  assert.equal(warns.filter((w) => w.includes("VAPID keypair is incomplete")).length, 1);
  assert.deepEqual(errors, []);

  // A different broken state is judged afresh, never served the old answer.
  settings.set("vapidPrivateKey", "");
  assert.equal(await getOrCreateVapidPublicKey(), "");
  assert.equal(await getOrCreateVapidPublicKey(), "");
  assert.equal(txCalls, 2);

  // A repaired pair is returned at once, and a later break is judged and logged again.
  settings.set("vapidPrivateKey", "restored-private-half");
  assert.equal(await getOrCreateVapidPublicKey(), "surviving-public-half");
  assert.equal(txCalls, 2);
  settings.delete("vapidPrivateKey");
  assert.equal(await getOrCreateVapidPublicKey(), "surviving-public-half");
  assert.equal(txCalls, 3);
  assert.equal(warns.filter((w) => w.includes("VAPID keypair is incomplete")).length, 2);
});

test("sendApnsTestToUser sends to a few devices at a time, in order, never all at once", async () => {
  subRows = Array.from({ length: 30 }, (_, i) => iosSub("u-many", `many-${i}`, { label: `d${i}` }));
  let inFlight = 0;
  let peak = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    try {
      await new Promise((resolve) => setTimeout(resolve, 2));
      return await realFetch(...args);
    } finally {
      inFlight--;
    }
  }) as typeof fetch;
  try {
    const results = await sendApnsTestToUser("u-many");
    assert.deepEqual(results.map((r) => r.label), subRows.map((r) => r.label));
    assert.ok(results.every((r) => r.ok));
    assert.equal(relayCalls.length, 30);
    assert.ok(peak > 1 && peak <= 8, `peak concurrent sends ${peak}`);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a web push that failed HERE is not worth repeating — a payload over the record limit — while no answer, or an address refusal (a failed lookup reads as one), still is", async () => {
  const data = { userId: "u-grab", title: "Dune", scope: "MOVIE", issueId: "iss-9" };
  seedWebPushKeys();

  // An address refusal: subscribe already checked the endpoint, so this is most
  // likely an address lookup that came back empty — repeated, within the
  // outbox's bounded attempts.
  const local = webSub("u-grab", "grab-web-local", { user: GRAB_ADMIN });
  local.endpoint = "https://127.0.0.1/push/grab-web-local";
  subRows = [local];
  assert.equal(await notifyAdminGrabCompletedPush(data), "failed");
  assert.equal(webCalls.length, 0);

  // A payload too large for one record is refused before any network call.
  subRows = [webSub("u-grab", "grab-web-big", { user: GRAB_ADMIN })];
  assert.equal(await notifyAdminGrabCompletedPush({ ...data, title: "x".repeat(5_000) }), "rejected");
  assert.equal(webCalls.length, 0);

  // No answer at all (the connection dropped): worth repeating.
  webRespond = () => { throw new TypeError("fetch failed"); };
  subRows = [webSub("u-grab", "grab-web-down", { user: GRAB_ADMIN })];
  assert.equal(await notifyAdminGrabCompletedPush(data), "failed");
});
