// Route-level unit tests for the Sonarr/Radarr webhook handlers
// (src/app/api/webhooks/{radarr,sonarr}/route.ts) — the two routes share one
// code path (secret resolution → auth → body caps → replay digest → event
// dispatch, src/lib/arr-webhook.ts). The detailed shared-behavior pins run on
// radarr, and the "(shared prologue)" block re-runs the auth, transport,
// legacy/equal-secret, size-cap, JSON, rate-limit and rollback pins against
// BOTH routes; the sonarr tests add its per-service specifics (tvdb/tmdb
// series mapping, the id-type-tagged one-shot marker). What these tests pin:
//
//  - Guardrail 2 (webhook auth): the presented token is compared against every
//    per-instance secret via the SHA-256 + timingSafeEqual compare, and BOTH
//    transports authenticate — `Authorization: Bearer <secret>` AND the
//    `?token=<secret>` query fallback (load-bearing: the Radarr/Sonarr webhook
//    UIs have no header field). A Bearer-shaped header takes precedence and is
//    never rescued by a valid query token; a non-Bearer Authorization value
//    falls through to the query token. Absent/wrong/empty credentials → 401
//    with nothing recorded. The legacy shared `webhookSecret` remains the
//    DEFAULT instance's fallback secret — and only the default's.
//  - Guardrail 32 (secret-as-discriminator): with default + "4k" + a named
//    "anime" instance carrying distinct WebhookSecret settings, the matching
//    secret selects the firing arrInstance, observable through the where/data
//    shapes of every write: MediaRequest flips, wanted-cache eviction, the
//    manual-interaction one-shot key, IssueGrab claiming, and the Download
//    verify call all scope to the matched instance (a "4k" webhook never flips
//    a default-instance request). Equal-secret misconfig resolves to default.
//  - Event handling: Download flips APPROVED→AVAILABLE (one UPDATE covers both
//    availableAt branches, pendingNotifyAt cleared, PENDING/DECLINED untouched) under the
//    per-service advisory lock; the payload's id is verified against the arr's
//    own API first. Radarr is tri-state (false → flip refused, true → flip,
//    null → DEFER: nothing written, re-verified after the scan). Sonarr (guardrail 14a) flips ONLY on a confirmed-COMPLETE series
//    — every aired regular-season episode on disk, specials excluded — answers
//    an in-progress import with {skipped, reason:"incomplete"} while still
//    scheduling the library scan, refuses the forgery shapes (absent /
//    ids-disagree), and DEFERS an unverifiable verdict (no optimistic flip): the
//    after() task re-verifies once the scan settles and flips then.
//    SeriesDelete evicts the cache rows only once Sonarr reports the series
//    ABSENT — by the payload tvdbId when a request on the instance stores
//    both ids, else by Sonarr's tmdb lookup (never a TMDB-sourced mapping);
//    still held or unverifiable → nothing written.
//    Test short-circuits before the replay digest; Grab/unknown events are
//    acknowledged-but-skipped (and still replay-recorded); malformed and
//    non-object JSON → 400; oversized bodies → 413 (header fast-path before
//    auth, post-read cap after); per-IP rate limit → 429.
//  - Replay interplay (digest INTERNALS are owned by tests/
//    webhook-replay.test.mts — here only that the route calls record/clear at
//    the right times): a second identical delivery 409s, a handler failure
//    rolls the digest back so the source-side retry can land, and a success
//    never clears it.
//
// NOT covered here: arrSettingKey derivation (tests/arr-instances.test.mts owns
// it; this file consumes it to seed Setting keys), digest construction (see
// above), the deferred after() notification bodies (captured but not executed
// — scheduleLibraryScan opens a real 15s debounce timer chain, so running a
// Download task would stall the file; the ONE exception is the Sonarr
// deferred-verify test, which runs its task under node:test's mock timers and
// ticks the debounce by hand; the ManualInteraction after() tasks ARE executed,
// they short-circuit safely on empty subscriptions), and
// resolveSingleTvdbToTmdb's deferred wanted eviction (reachable only through a
// findFirst-miss/updateMany-hit DB race a consistent in-memory table cannot
// produce).
//
// Harness notes: Next's after() throws outside a request scope, so every POST
// runs inside workAsyncStorage.run() with a minimal store whose afterContext
// captures the scheduled tasks, nested in workUnitAsyncStorage.run() with a
// type:"request"/phase:"render" store — since Next 16.3 after() requires BOTH
// stores and hands the work-unit store to afterContext.after() so the real
// AfterContext can flip its phase to "after" when the tasks run (the recording
// stub here ignores it). No headers()/cookies() are sealed in: the webhook
// handlers read everything off the NextRequest they are passed and never call
// those (globalThis.AsyncLocalStorage must be installed BEFORE next/server
// loads — createAsyncLocalStorage falls back to a throwing fake otherwise).
// No DB or network: the prisma model delegates are shadowed
// in-memory (tests/_helpers.mts), fetch is scripted (default: refuse), and the
// configured arr URLs use loopback IP literals so safeFetchAdminConfigured
// (allowPrivate=true) never performs a DNS lookup. Math.random is pinned so the
// replay cache's 1-in-100 cleanup lottery stays silent.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32); // prisma.ts pulls in token-crypto
// Silence rate-limit's module-load warning AND make getClientIp trust
// X-Forwarded-For, so each test gets its own rate-limit bucket.
process.env.TRUST_PROXY = "true";
// The tvdb→tmdb resolution (SeriesDelete) must never reach TMDB from here.
delete process.env.TMDB_READ_TOKEN;

// Next's createAsyncLocalStorage() captures globalThis.AsyncLocalStorage at
// module load; without it after() is backed by a throwing FakeAsyncLocalStorage.
(globalThis as { AsyncLocalStorage?: typeof AsyncLocalStorage }).AsyncLocalStorage =
  AsyncLocalStorage;

// Scripted fetch: by default every call fails. The arr verify helpers catch
// that, warn, and return null ("can't tell"). Both Radarr and Sonarr then
// defer the flip (guardrail 14a). Tests that need a real verify
// answer install their own handler.
type FetchCall = { url: string; init: RequestInit | undefined };
const fetchCalls: FetchCall[] = [];
let fetchHandler: (url: string) => Response | Promise<Response> = () => {
  throw new Error("scripted network refusal");
};
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  const url = String(input);
  fetchCalls.push({ url, init });
  return fetchHandler(url);
}) as typeof fetch;

const warns: string[] = [];
const errors: string[] = [];
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

// Pin the replay cache's 1-in-100 cleanup lottery shut (0.5 < 0.01 is false).
Math.random = () => 0.5;

// Dynamic imports so the env/global stubs above genuinely precede the module
// graph (static imports would hoist — the api-auth.test pattern).
const { NextRequest } = await import("next/server");
const { workAsyncStorage } = await import(
  "../node_modules/next/dist/server/app-render/work-async-storage.external.js"
);
const { workUnitAsyncStorage } = await import(
  "../node_modules/next/dist/server/app-render/work-unit-async-storage.external.js"
);
const { Prisma } = await import("@/generated/prisma");
const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel, shadowPrismaClientMethod } = await import("./_helpers.mts");
const { arrSettingKey } = await import("../src/lib/arr-instances.ts");
const { encryptToken } = await import("../src/lib/token-crypto.ts");
const { POST: radarrPOST } = await import("../src/app/api/webhooks/radarr/route.ts");
const { POST: sonarrPOST } = await import("../src/app/api/webhooks/sonarr/route.ts");
const { sseEmitter } = await import("../src/lib/sse-emitter.ts");
// The live request lists' feed: every request:updated a handler emitted.
const requestSse: string[] = [];
sseEmitter.on("event", (e: { type: string; requestId?: string; status?: string; userId?: string }) => {
  if (e.type === "request:updated") requestSse.push(`${e.requestId}:${e.status}:${e.userId}`);
});
const { invalidateAgentCache } = await import("../src/lib/notify-agents.ts");
const { _resetArrHealthDedupeForTests } = await import("../src/lib/arr-health-notify.ts");

type Req = InstanceType<typeof NextRequest>;

// ── in-memory DB state ──────────────────────────────────────────────────────

function p2002(): InstanceType<typeof Prisma.PrismaClientKnownRequestError> {
  return new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
    code: "P2002",
    clientVersion: "0.0.0-test",
    meta: { target: ["digest"] },
  });
}
function p2025(): InstanceType<typeof Prisma.PrismaClientKnownRequestError> {
  return new Prisma.PrismaClientKnownRequestError("Record to delete does not exist.", {
    code: "P2025",
    clientVersion: "0.0.0-test",
  });
}

// Minimal where-matcher for the operator shapes the routes actually use
// (equality, null, { not: null }, { in: [...] }). Unknown operators throw so a
// future route change can't silently mismatch against the stub.
function rowMatches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  for (const [field, cond] of Object.entries(where)) {
    // Prisma's OR: an array of sub-wheres, any of which must match (the Sonarr
    // grab lookup ORs the payload's tmdbId and tvdbId).
    if (field === "OR") {
      if (!(cond as Record<string, unknown>[]).some((sub) => rowMatches(row, sub))) return false;
      continue;
    }
    // IssueGrab → Issue relation filter (the webhooks never claim a grab whose
    // issue is RESOLVED): a seeded grab carries its issue's status as issueStatus.
    if (field === "issue") {
      if (!rowMatches({ status: row.issueStatus ?? "OPEN" }, cond as Record<string, unknown>)) return false;
      continue;
    }
    const v = row[field];
    if (cond !== null && typeof cond === "object" && !(cond instanceof Date)) {
      const c = cond as Record<string, unknown>;
      if ("in" in c) {
        if (!(c.in as unknown[]).includes(v)) return false;
        continue;
      }
      if ("not" in c) {
        if (c.not === null ? v === null : v === c.not) return false;
        continue;
      }
      throw new Error(`unsupported where operator on ${field}: ${JSON.stringify(cond)}`);
    }
    if (v !== cond) return false;
  }
  return true;
}

// Settings table: Map<key, value>. Serves the instance registry, per-instance
// webhook secrets + connection config, the legacy webhookSecret, feature-flag
// reads, and the manual-interaction one-shot markers.
const settings = new Map<string, string>();
type SettingCreateManyArgs = { data: { key: string; value: string }[]; skipDuplicates?: boolean };
type SettingDeleteManyArgs = {
  where: { key?: { in?: string[]; startsWith?: string }; value?: { lt?: string } };
};
const settingCreateManyCalls: SettingCreateManyArgs[] = [];
const settingDeleteManyCalls: SettingDeleteManyArgs[] = [];
// Makes the next setting.createMany throw once (a handler failure on a path
// both routes share: the manual-interaction claim).
let settingCreateManyError: Error | null = null;

// Outbound notification channels (notify-agents.ts): none unless a test seeds
// one with agentRow() — a generic webhook on an RFC1918 literal (admin-mode SSRF,
// no DNS). The shared fetch stub records every call's init, so the agent's POST
// body — the only seam where the emitted event's `request.instance` can be read
// back — is in fetchCalls. The feature flag defaults ON and notify-agents caches
// the agent list for 30s, hence the invalidate in beforeEach.
const AGENT_URL = "http://10.77.0.9:9/hook";
type AgentRow = { id: string; kind: string; name: string; events: string[]; config: unknown; secret: string | null };
const agentRows: AgentRow[] = [];
function agentRow(...events: string[]): AgentRow {
  return { id: "agent-1", kind: "webhook", name: "Hook", events, config: { url: AGENT_URL, template: null, headerName: "Authorization" }, secret: null };
}
shadowPrismaModel(prisma, "notificationAgent", {
  findMany: async () => agentRows.map((a) => ({ ...a })),
  update: async () => ({ id: "agent-1" }), // recordOutcome bookkeeping
});
type AgentPost = { event: string; request: { id: string | null; instance: string } | null };
function agentPosts(): AgentPost[] {
  return fetchCalls
    .filter((c) => c.url === AGENT_URL && typeof c.init?.body === "string")
    .map((c) => JSON.parse(c.init!.body as string) as AgentPost);
}
shadowPrismaModel(prisma, "setting", {
  findUnique: async (args: { where: { key: string } }) =>
    settings.has(args.where.key) ? { key: args.where.key, value: settings.get(args.where.key)! } : null,
  findMany: async (args: { where?: { key?: { in?: string[] } } } = {}) => {
    const keys = args.where?.key?.in;
    const rows: { key: string; value: string }[] = [];
    if (keys) {
      for (const k of keys) if (settings.has(k)) rows.push({ key: k, value: settings.get(k)! });
    } else {
      for (const [key, value] of settings) rows.push({ key, value });
    }
    return rows;
  },
  createMany: async (args: SettingCreateManyArgs) => {
    settingCreateManyCalls.push(args);
    if (settingCreateManyError) {
      const err = settingCreateManyError;
      settingCreateManyError = null;
      throw err;
    }
    let count = 0;
    for (const row of args.data) {
      if (settings.has(row.key)) {
        if (!args.skipDuplicates) throw p2002();
        continue;
      }
      settings.set(row.key, row.value);
      count++;
    }
    return { count };
  },
  deleteMany: async (args: SettingDeleteManyArgs) => {
    settingDeleteManyCalls.push(args);
    let count = 0;
    for (const [key, value] of [...settings]) {
      const w = args.where;
      if (w.key?.in && !w.key.in.includes(key)) continue;
      if (w.key?.startsWith && !key.startsWith(w.key.startsWith)) continue;
      if (w.value?.lt !== undefined && !(value < w.value.lt)) continue;
      settings.delete(key);
      count++;
    }
    return { count };
  },
});

// Webhook replay table (digest internals owned by tests/webhook-replay.test.mts
// — this stub only mirrors the create-P2002/guarded-updateMany/delete contract
// so the ROUTE's record/409/rollback wiring is observable).
const replayRows = new Map<string, Date>();
const replayCreates: string[] = [];
const replayDeletes: string[] = [];

shadowPrismaModel(prisma, "webhookReplay", {
  create: async (args: { data: { digest: string; expiresAt: Date } }) => {
    replayCreates.push(args.data.digest);
    if (replayRows.has(args.data.digest)) throw p2002();
    replayRows.set(args.data.digest, args.data.expiresAt);
    return args.data;
  },
  updateMany: async (args: {
    where: { digest: string; expiresAt: { lte: Date } };
    data: { expiresAt: Date };
  }) => {
    const expiry = replayRows.get(args.where.digest);
    if (expiry !== undefined && expiry.getTime() <= args.where.expiresAt.lte.getTime()) {
      replayRows.set(args.where.digest, args.data.expiresAt);
      return { count: 1 };
    }
    return { count: 0 };
  },
  delete: async (args: { where: { digest: string } }) => {
    replayDeletes.push(args.where.digest);
    if (!replayRows.has(args.where.digest)) throw p2025();
    replayRows.delete(args.where.digest);
    return { digest: args.where.digest };
  },
  deleteMany: async () => ({ count: 0 }),
});

// MediaRequest table.
type RequestRow = {
  id: string;
  tmdbId: number;
  tvdbId: number | null;
  mediaType: "MOVIE" | "TV";
  arrInstance: string;
  status: string;
  availableAt: Date | null;
  pendingNotifyAt: Date | null;
  notifiedAvailable: boolean;
  // Read by the deferred poll's `pending` select (the notify fan-out).
  requestedBy: string;
  title: string;
  posterPath: string | null;
};
const requests: RequestRow[] = [];
type UpdateManyCall = { where: Record<string, unknown>; data: Record<string, unknown> };
const requestUpdateManyCalls: UpdateManyCall[] = [];

// findMany answers [] by default (the handlers' synchronous path never reads it).
// A test that EXECUTES the deferred poll swaps in honourFindManyWhere() so the
// `pending` select sees the rows the webhook just flipped. The `select` is
// HONOURED, not ignored: the poll's winner rows carry exactly the columns the
// route asked for, so a column the route forgets to select (arrInstance was
// one) is genuinely absent downstream — returning whole rows would hide that.
type FindManyArgs = { where?: Record<string, unknown>; select?: Record<string, unknown> };
let mediaRequestFindManyImpl: (args: FindManyArgs) => Promise<unknown[]> = async () => [];
function honourFindManyWhere(): void {
  mediaRequestFindManyImpl = async (args) =>
    requests
      .filter((r) => rowMatches(r as unknown as Record<string, unknown>, args.where ?? {}))
      .map((r) => {
        const full: Record<string, unknown> = { ...r, user: { mediaServer: null } };
        const sel = args.select;
        if (!sel) return full;
        return Object.fromEntries(Object.keys(sel).filter((k) => sel[k]).map((k) => [k, full[k]]));
      });
}

const mediaRequestStub = {
  updateMany: async (args: UpdateManyCall) => {
    requestUpdateManyCalls.push(args);
    let count = 0;
    for (const row of requests) {
      if (!rowMatches(row as unknown as Record<string, unknown>, args.where)) continue;
      Object.assign(row, args.data);
      count++;
    }
    return { count };
  },
  // The Download flips: the same write, answered with the rows that moved so
  // exactly those are announced on the live request lists.
  updateManyAndReturn: async (args: UpdateManyCall) => {
    requestUpdateManyCalls.push(args);
    const moved: Array<{ id: string; requestedBy: string }> = [];
    for (const row of requests) {
      if (!rowMatches(row as unknown as Record<string, unknown>, args.where)) continue;
      Object.assign(row, args.data);
      const r = row as unknown as { id: string; requestedBy: string };
      moved.push({ id: r.id, requestedBy: r.requestedBy });
    }
    return moved;
  },
  findFirst: async (args: { where: Record<string, unknown> }) => {
    const hit = requests.find((r) => rowMatches(r as unknown as Record<string, unknown>, args.where));
    return hit ? { ...hit } : null;
  },
  findMany: async (args: FindManyArgs = {}) => mediaRequestFindManyImpl(args),
};
shadowPrismaModel(prisma, "mediaRequest", mediaRequestStub);

// Wanted caches: only deleteMany is exercised; capture the scoping.
const radarrWantedDeletes: Record<string, unknown>[] = [];
const sonarrWantedDeletes: Record<string, unknown>[] = [];
const radarrWantedStub = {
  deleteMany: async (args: { where: Record<string, unknown> }) => {
    radarrWantedDeletes.push(args.where);
    return { count: 0 };
  },
  // A MovieFileDelete moves the title to wanted (skipDuplicates createMany).
  createMany: async (args: { data: Record<string, unknown>[] }) => ({ count: args.data.length }),
};
// A verified Download marks the title available on its instance in the same tx.
const radarrAvailableStub = {
  deleteMany: async () => ({ count: 0 }),
  createMany: async (args: { data: Record<string, unknown>[] }) => ({ count: args.data.length }),
};
const sonarrWantedStub = {
  deleteMany: async (args: { where: Record<string, unknown> }) => {
    sonarrWantedDeletes.push(args.where);
    return { count: 0 };
  },
};
const sonarrAvailableCreates: Record<string, unknown>[] = [];
const sonarrAvailableDeletes: Record<string, unknown>[] = [];
const sonarrAvailableStub = {
  deleteMany: async (args: { where: Record<string, unknown> }) => {
    sonarrAvailableDeletes.push(args.where);
    return { count: 0 };
  },
  createMany: async (args: { data: Record<string, unknown>[] }) => {
    sonarrAvailableCreates.push(...args.data);
    return { count: args.data.length };
  },
};
// TmdbCache: only the tvdb→tmdb resolution reads it (a tvdbId-only
// SeriesDelete). Keyed by cache key; writes are accepted and dropped.
const tmdbCacheRows = new Map<string, unknown>();
shadowPrismaModel(prisma, "tmdbCache", {
  findMany: async (args: { where: { key: { in: string[] } } }) =>
    args.where.key.in
      .filter((k) => tmdbCacheRows.has(k))
      .map((key) => ({ key, data: JSON.stringify(tmdbCacheRows.get(key)), expiresAt: new Date(Date.now() + 3_600_000) })),
  upsert: async () => ({}),
  deleteMany: async () => ({ count: 0 }),
});
shadowPrismaModel(prisma, "radarrWantedItem", radarrWantedStub);
shadowPrismaModel(prisma, "radarrAvailableItem", radarrAvailableStub);
shadowPrismaModel(prisma, "sonarrWantedItem", sonarrWantedStub);
shadowPrismaModel(prisma, "sonarrAvailableItem", sonarrAvailableStub);

// IssueGrab table.
type GrabRow = {
  id: string;
  createdAt: Date;
  tmdbId: number | null;
  tvdbId: number | null;
  mediaType: "MOVIE" | "TV";
  arrInstance: string;
  notifiedAt: Date | null;
  triggeredById: string;
  title: string;
  scope: string;
  seasonNumber: number | null;
  episodeNumber: number | null;
  issueId: string;
  issueStatus?: "OPEN" | "IN_PROGRESS" | "RESOLVED";
};
const grabs: GrabRow[] = [];
const grabUpdateManyCalls: UpdateManyCall[] = [];
const issueGrabStub = {
  findMany: async (args: { where: Record<string, unknown> }) =>
    grabs.filter((g) => rowMatches(g as unknown as Record<string, unknown>, args.where)).map((g) => ({ ...g })),
  updateMany: async (args: UpdateManyCall) => {
    grabUpdateManyCalls.push(args);
    let count = 0;
    for (const g of grabs) {
      if (!rowMatches(g as unknown as Record<string, unknown>, args.where)) continue;
      Object.assign(g, args.data);
      count++;
    }
    return { count };
  },
  findUnique: async (args: { where: { id: string } }) => {
    const g = grabs.find((x) => x.id === args.where.id);
    return g ? { ...g } : null;
  },
  update: async (args: { where: { id: string }; data: Record<string, unknown> }) => {
    const g = grabs.find((x) => x.id === args.where.id);
    if (!g) throw p2025();
    Object.assign(g, args.data);
    return { ...g };
  },
};
shadowPrismaModel(prisma, "issueGrab", issueGrabStub);

// The notification outbox (outbox.ts): a grab's claim queues its push here, in
// the claim's transaction, and the row goes once the push service answered.
const outboxRows = new Map<string, { kind: string; channel: string; userId: string | null; payload: unknown }>();
const outboxStub = {
  create: async (args: { data: { dedupeKey: string; kind: string; channel: string; userId: string | null; payload: unknown } }) => {
    outboxRows.set(args.data.dedupeKey, args.data);
    return args.data;
  },
  deleteMany: async (args: { where: { dedupeKey: { in: string[] } } }) => {
    let count = 0;
    for (const key of args.where.dedupeKey.in) count += outboxRows.delete(key) ? 1 : 0;
    return { count };
  },
};
shadowPrismaModel(prisma, "outbox", outboxStub);
const grabPushKey = (grabId: string) => `issue.grab:${grabId}:push`;

// Deletion votes (clearDeletionVotesForTmdbs is void-fired post-flip).
const deletionVoteDeletes: Record<string, unknown>[] = [];
shadowPrismaModel(prisma, "deletionVote", {
  deleteMany: async (args: { where: Record<string, unknown> }) => {
    deletionVoteDeletes.push(args.where);
    return { count: 0 };
  },
  count: async () => 0,
});
// The wipe's arrival read: no title holds a library row here, so a flip is
// the title's arrival and every vote on it is spent.
shadowPrismaModel(prisma, "plexLibraryItem", { findMany: async () => [] });
shadowPrismaModel(prisma, "jellyfinLibraryItem", { findMany: async () => [] });

// Push subscriptions: empty by default so grab-completed is "skipped-no-subs"
// (never a network send). A test that needs "failed" seeds an iOS row with no
// deviceToken — sendApns refuses before any network call.
type PushSubRow = {
  userId: string;
  platform: string;
  endpoint: string;
  p256dh: string | null;
  auth: string | null;
  deviceToken: string | null;
  publicKey: string | null;
  user: { locale: string | null };
};
const pushSubRows: PushSubRow[] = [];
// A device whose send gets NO ANSWER (the APNs relay, on a loopback literal so
// there is no DNS, falls to the scripted fetch's refusal): worth repeating.
const PUSH_RELAY_URL = "http://127.0.0.1:9/push";
function seedFailedIosPush(userId = "user-1"): void {
  settings.set("apnsRelayUrl", PUSH_RELAY_URL);
  pushSubRows.push({
    userId,
    platform: "ios",
    endpoint: `apns:device/unreachable-${userId}`,
    p256dh: null,
    auth: null,
    deviceToken: encryptToken(`device-${userId}`),
    publicKey: null,
    user: { locale: null },
  });
}
// A device that can never be reached (no token): a refusal, never repeated.
function seedRefusedIosPush(userId = "user-1"): void {
  pushSubRows.push({
    userId,
    platform: "ios",
    endpoint: `apns:device/broken-${userId}`,
    p256dh: null,
    auth: null,
    deviceToken: null,
    publicKey: null,
    user: { locale: null },
  });
}
shadowPrismaModel(prisma, "pushSubscription", { findMany: async () => pushSubRows.map((s) => ({ ...s, user: { ...s.user } })) });

// The deferred poll's fan-out (notifyAvailablePerServer → fanOutAvailableWinners):
// the disabled-requester read + the channels' recipient reads (nobody disabled,
// nobody linked/opted in — the channels stop before their wires), the in-app
// inbox createMany (recorded: the legacy-channel observable), and the
// notifiedAvailable CAS, replayed against the request store with the same
// predicate the real statement carries (notifiedAvailable=false, and status =
// AVAILABLE when the SQL asks for it) so only a genuine winner comes back.
// The grab push's recipient read (push.ts permissionHolderSubscriptions: one
// active user by id) answers the admin who pressed Replace as an ADMIN while
// they have a seeded device, so a grab push is still sent.
shadowPrismaModel(prisma, "user", {
  findMany: async (args?: { where?: Record<string, unknown> }) => {
    const where = args?.where ?? {};
    const id = where.id;
    if (typeof id === "string" && where.deactivatedAt === null && Object.keys(where).length === 2) {
      return pushSubRows.some((s) => s.userId === id) ? [{ id, role: "ADMIN", permissions: 0n }] : [];
    }
    return [];
  },
  findUnique: async () => null,
});
const notificationRows: Array<{ userId: string; type: string; tmdbId: number | null }> = [];
shadowPrismaModel(prisma, "notification", {
  createMany: async (args: { data: Array<{ userId: string; type: string; tmdbId: number | null }> }) => {
    notificationRows.push(...args.data);
    return { count: args.data.length };
  },
});
shadowPrismaClientMethod(prisma, "$queryRaw", async (q: { sql: string; values: unknown[] }) => {
  const ids = (q.values ?? []).map(String);
  const requireAvailable = q.sql.includes(`AND "status" = 'AVAILABLE'`);
  const winners: { id: string }[] = [];
  for (const row of requests) {
    if (!ids.includes(row.id) || row.notifiedAvailable) continue;
    if (requireAvailable && row.status !== "AVAILABLE") continue;
    row.notifiedAvailable = true;
    winners.push({ id: row.id });
  }
  return winners;
});

// $transaction: callback form (the route's advisory-lock txs) runs against the
// shared in-memory delegates (the spent-votes wipe's too); array form settles
// the already-started promises. txError makes the next callback-form tx throw
// once — the rollback test's handle.
let txError: Error | null = null;
const executeRawCalls: string[] = [];
const txDelegates = {
  $executeRaw: async (strings: TemplateStringsArray, ..._values: unknown[]) => {
    executeRawCalls.push(strings.join("?"));
    return 0;
  },
  mediaRequest: mediaRequestStub,
  issueGrab: issueGrabStub,
  // The claim re-reads its issue's status in the claim's transaction: a seeded
  // grab carries it as issueStatus.
  issue: {
    findUnique: async (args: { where: { id: string } }) => {
      const g = grabs.find((x) => x.issueId === args.where.id);
      return g ? { status: g.issueStatus ?? "OPEN" } : null;
    },
  },
  outbox: outboxStub,
  radarrWantedItem: radarrWantedStub,
  radarrAvailableItem: radarrAvailableStub,
  sonarrWantedItem: sonarrWantedStub,
  sonarrAvailableItem: sonarrAvailableStub,
  deletionVote: (prisma as unknown as Record<string, unknown>).deletionVote,
  setting: (prisma as unknown as Record<string, unknown>).setting,
};
shadowPrismaClientMethod(prisma, "$transaction", async (arg: unknown) => {
  if (typeof arg === "function") {
    if (txError) {
      const err = txError;
      txError = null;
      throw err;
    }
    return (arg as (tx: typeof txDelegates) => Promise<unknown>)(txDelegates);
  }
  return Promise.all(arg as Promise<unknown>[]);
});

// ── fixtures ────────────────────────────────────────────────────────────────

const RADARR_SECRET = "radarr-default-secret";
const RADARR_4K_SECRET = "radarr-fourk-secret";
const RADARR_ANIME_SECRET = "radarr-anime-secret";
const SONARR_SECRET = "sonarr-default-secret";
const SONARR_ANIME_SECRET = "sonarr-anime-secret";

// Radarr: default (secret only — connection unconfigured, so the Download
// verify is indeterminate → deferred, nothing written), a CONFIGURED legacy 4K instance
// (loopback IP literal: admin-mode SSRF allows it with no DNS), and a
// registry-defined named instance "anime" (secret only). Sonarr: default +
// "anime" via the registry, neither connection configured (named registry
// instances exist regardless of connection config; the legacy "4k" is
// synthesized only when radarr4kUrl+ApiKey are set).
function seedBaseSettings(): void {
  settings.clear();
  settings.set(arrSettingKey("radarr", "", "WebhookSecret"), RADARR_SECRET);
  settings.set(arrSettingKey("radarr", "4k", "Url"), "http://127.0.0.1:7878");
  settings.set(arrSettingKey("radarr", "4k", "ApiKey"), "radarr-4k-key");
  settings.set(arrSettingKey("radarr", "4k", "WebhookSecret"), RADARR_4K_SECRET);
  settings.set("arrRadarrInstances", JSON.stringify([{ slug: "anime", name: "Anime" }]));
  settings.set(arrSettingKey("radarr", "anime", "WebhookSecret"), RADARR_ANIME_SECRET);
  settings.set(arrSettingKey("sonarr", "", "WebhookSecret"), SONARR_SECRET);
  settings.set("arrSonarrInstances", JSON.stringify([{ slug: "anime", name: "Anime" }]));
  settings.set(arrSettingKey("sonarr", "anime", "WebhookSecret"), SONARR_ANIME_SECRET);
}

let rowSeq = 0;
function seedRequest(overrides: Partial<RequestRow> & { tmdbId: number; mediaType: "MOVIE" | "TV" }): RequestRow {
  const row: RequestRow = {
    id: `req-${++rowSeq}`,
    tvdbId: null,
    arrInstance: "",
    status: "APPROVED",
    availableAt: null,
    pendingNotifyAt: null,
    notifiedAvailable: false,
    requestedBy: "user-1",
    title: "Some Title",
    posterPath: null,
    ...overrides,
  };
  requests.push(row);
  return row;
}

// A grab is claimed only once the firing instance reports a file in its scope
// added AFTER the grab (arr-grab-confirm.ts). Seeded grabs share one creation
// time; a scripted file is dated on one side of it or the other.
const GRAB_CREATED = new Date("2026-06-01T00:00:00Z");
const FILE_AFTER_GRAB = "2026-06-01T06:00:00Z";
const FILE_BEFORE_GRAB = "2026-05-01T00:00:00Z";

// The default Radarr instance, configured and answering for one movie: the
// library row (hasFile from whether a file is scripted) and its file rows.
const RADARR_DEFAULT_URL = "http://127.0.0.1:7879";
function scriptRadarr(tmdbId: number, fileAdded: string | null, opts: { files?: unknown } = {}): void {
  settings.set(arrSettingKey("radarr", "", "Url"), RADARR_DEFAULT_URL);
  settings.set(arrSettingKey("radarr", "", "ApiKey"), "radarr-default-key");
  fetchHandler = (raw) => {
    const url = new URL(raw);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    if (url.pathname === "/api/v3/movie") return json(url.searchParams.get("tmdbId") === String(tmdbId) ? [{ id: 31, tmdbId, hasFile: fileAdded !== null }] : []);
    if (url.pathname === "/api/v3/moviefile" && url.searchParams.get("movieId") === "31") {
      return json(opts.files ?? (fileAdded === null ? [] : [{ id: 310, movieId: 31, dateAdded: fileAdded }]));
    }
    throw new Error(`unexpected Radarr fetch ${raw}`);
  };
}

function seedGrab(overrides: Partial<GrabRow> & { mediaType: "MOVIE" | "TV" }): GrabRow {
  const row: GrabRow = {
    id: `grab-${++rowSeq}`,
    createdAt: GRAB_CREATED,
    tmdbId: null,
    tvdbId: null,
    arrInstance: "",
    notifiedAt: null,
    triggeredById: "user-1",
    title: "Some Title",
    scope: "ALL",
    seasonNumber: null,
    episodeNumber: null,
    issueId: "issue-1",
    ...overrides,
  };
  grabs.push(row);
  return row;
}

// Unique per-request X-Forwarded-For so tests never share a rate-limit bucket
// (the 429 test passes an explicit shared ip).
let ipSeq = 0;
function webhookReq(
  service: "radarr" | "sonarr",
  opts: {
    token?: string;
    bearer?: string;
    authorization?: string;
    body?: unknown;
    rawBody?: string;
    headers?: Record<string, string>;
    ip?: string;
  } = {},
): Req {
  const url = new URL(`http://localhost:3000/api/webhooks/${service}`);
  if (opts.token !== undefined) url.searchParams.set("token", opts.token);
  const headers: Record<string, string> = {
    "x-forwarded-for": opts.ip ?? `203.0.113.${(ipSeq++ % 200) + 1}`,
    ...opts.headers,
  };
  if (opts.bearer !== undefined) headers.authorization = `Bearer ${opts.bearer}`;
  if (opts.authorization !== undefined) headers.authorization = opts.authorization;
  const body = opts.rawBody !== undefined ? opts.rawBody : JSON.stringify(opts.body ?? {});
  return new NextRequest(url.toString(), { method: "POST", headers, body });
}

type AfterTask = (() => unknown) | Promise<unknown>;

// Run a route POST inside a work store whose afterContext captures (does not
// execute) the after() tasks, nested in a request-typed work-unit store.
// after() outside BOTH scopes throws in Next 16 (the work-unit half since 16.3).
async function post(
  handler: (req: Req) => Promise<Response>,
  req: Req,
): Promise<{ res: Response; body: Record<string, unknown>; tasks: AfterTask[] }> {
  const tasks: AfterTask[] = [];
  const workStore = { afterContext: { after: (t: AfterTask) => { tasks.push(t); } } };
  const requestStore = { type: "request", phase: "render", usedDynamic: false };
  const res = await workAsyncStorage.run(workStore as never, () =>
    workUnitAsyncStorage.run(requestStore as never, () => handler(req)),
  );
  return { res, body: (await res.json()) as Record<string, unknown>, tasks };
}

async function runTasks(tasks: AfterTask[]): Promise<void> {
  for (const t of tasks) await (typeof t === "function" ? t() : t);
}

const drainMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

async function waitForAgentPosts(n: number): Promise<void> {
  for (let i = 0; i < 400 && agentPosts().length < n; i++) await drainMicrotasks();
}

// emitNotificationEvent posts to AGENT_URL through safeFetchAdminConfigured.
// Compose over the current fetchHandler so arr-verify scripts keep working.
function honourAgentUrl(): void {
  const inner = fetchHandler;
  fetchHandler = (raw) => {
    if (raw === AGENT_URL) {
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }
    return inner(raw);
  };
}

beforeEach(() => {
  requestSse.length = 0;
  warns.length = 0;
  errors.length = 0;
  fetchCalls.length = 0;
  fetchHandler = () => {
    throw new Error("scripted network refusal");
  };
  requests.length = 0;
  grabs.length = 0;
  replayRows.clear();
  replayCreates.length = 0;
  replayDeletes.length = 0;
  settingCreateManyCalls.length = 0;
  settingDeleteManyCalls.length = 0;
  requestUpdateManyCalls.length = 0;
  grabUpdateManyCalls.length = 0;
  outboxRows.clear();
  radarrWantedDeletes.length = 0;
  sonarrWantedDeletes.length = 0;
  sonarrAvailableCreates.length = 0;
  sonarrAvailableDeletes.length = 0;
  tmdbCacheRows.clear();
  deletionVoteDeletes.length = 0;
  executeRawCalls.length = 0;
  txError = null;
  settingCreateManyError = null;
  mediaRequestFindManyImpl = async () => [];
  notificationRows.length = 0;
  agentRows.length = 0;
  pushSubRows.length = 0;
  invalidateAgentCache(); // notify-agents' 30s agent-list cache
  seedBaseSettings();
});

// ── auth (guardrail 2) ──────────────────────────────────────────────────────

test("radarr: no webhook secret configured anywhere → 401 even with a token", async () => {
  settings.delete(arrSettingKey("radarr", "", "WebhookSecret"));
  settings.delete(arrSettingKey("radarr", "4k", "WebhookSecret"));
  settings.delete(arrSettingKey("radarr", "anime", "WebhookSecret"));
  const { res, body } = await post(radarrPOST, webhookReq("radarr", { token: "anything", body: { eventType: "Test" } }));
  assert.equal(res.status, 401);
  assert.deepEqual(body, { error: "Unauthorized" });
  assert.ok(warns.some((w) => w.includes("[webhook/radarr] secret not configured")));
});

test("radarr: Authorization: Bearer <secret> authenticates (Test event connects)", async () => {
  const { res, body } = await post(
    radarrPOST,
    webhookReq("radarr", { bearer: RADARR_SECRET, body: { eventType: "Test" } }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(body, { ok: true, message: "Radarr webhook connected" });
});

test("radarr: the ?token= query fallback authenticates — load-bearing, the arr webhook UIs have no header field", async () => {
  const { res, body } = await post(
    radarrPOST,
    webhookReq("radarr", { token: RADARR_SECRET, body: { eventType: "Test" } }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(body, { ok: true, message: "Radarr webhook connected" });
});

test("radarr: absent, wrong, and empty credentials all → 401; nothing is recorded or written", async () => {
  for (const opts of [
    {}, // no credentials at all
    { token: "not-the-secret" }, // wrong query token
    { bearer: "not-the-secret" }, // wrong bearer
    { token: "" }, // empty token can never match (empty secrets are skipped too)
  ]) {
    const { res, body } = await post(
      radarrPOST,
      webhookReq("radarr", { ...opts, body: { eventType: "Download", movie: { tmdbId: 603, title: "T" } } }),
    );
    assert.equal(res.status, 401, `expected 401 for ${JSON.stringify(opts)}`);
    assert.deepEqual(body, { error: "Unauthorized" });
  }
  assert.equal(replayCreates.length, 0, "an unauthorized delivery must never touch the replay cache");
  assert.equal(requestUpdateManyCalls.length, 0);
  assert.ok(warns.some((w) => w.includes("[webhook/radarr] 401 unauthorized")));
});

test("radarr: a non-Bearer Authorization falls through to ?token=, but a wrong Bearer is never rescued by it", async () => {
  // "Basic ..." is not Bearer-shaped → the query token authenticates.
  const basic = await post(
    radarrPOST,
    webhookReq("radarr", {
      authorization: "Basic dXNlcjpwYXNz",
      token: RADARR_SECRET,
      body: { eventType: "Test" },
    }),
  );
  assert.equal(basic.res.status, 200);

  // A Bearer-shaped header takes precedence: its wrong value 401s even though
  // the query string carries the right secret.
  const wrongBearer = await post(
    radarrPOST,
    webhookReq("radarr", { bearer: "wrong", token: RADARR_SECRET, body: { eventType: "Test" } }),
  );
  assert.equal(wrongBearer.res.status, 401);
});

test("radarr: legacy shared webhookSecret authenticates the DEFAULT instance only", async () => {
  settings.delete(arrSettingKey("radarr", "", "WebhookSecret"));
  settings.set("webhookSecret", "legacy-shared-secret");
  const defaultRow = seedRequest({ tmdbId: 603, mediaType: "MOVIE", arrInstance: "" });
  const animeRow = seedRequest({ tmdbId: 603, mediaType: "MOVIE", arrInstance: "anime" });
  scriptRadarr(603, FILE_AFTER_GRAB);

  const { res, body } = await post(
    radarrPOST,
    webhookReq("radarr", {
      token: "legacy-shared-secret",
      body: { eventType: "Download", movie: { tmdbId: 603, title: "The Matrix" } },
    }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(body, { ok: true, marked: 1 });
  assert.equal(defaultRow.status, "AVAILABLE", "legacy secret must resolve to the default instance");
  assert.equal(animeRow.status, "APPROVED", "a named instance must NOT inherit the legacy fallback");
});

test("radarr: equal-secret collision (misconfig) resolves to the default instance", async () => {
  settings.set(arrSettingKey("radarr", "anime", "WebhookSecret"), RADARR_SECRET);
  const defaultRow = seedRequest({ tmdbId: 603, mediaType: "MOVIE", arrInstance: "" });
  const animeRow = seedRequest({ tmdbId: 603, mediaType: "MOVIE", arrInstance: "anime" });
  scriptRadarr(603, FILE_AFTER_GRAB);

  const { body } = await post(
    radarrPOST,
    webhookReq("radarr", {
      token: RADARR_SECRET,
      body: { eventType: "Download", movie: { tmdbId: 603, title: "The Matrix" } },
    }),
  );
  assert.deepEqual(body, { ok: true, marked: 1 });
  assert.equal(defaultRow.status, "AVAILABLE");
  assert.equal(animeRow.status, "APPROVED");
});

// ── instance resolution by secret-as-discriminator (guardrail 32) ───────────

test("radarr 4k Download: flips ONLY the 4k request, verified against the 4k instance's own Radarr", async () => {
  const defaultRow = seedRequest({ tmdbId: 603, mediaType: "MOVIE", arrInstance: "" });
  const fourKRow = seedRequest({ tmdbId: 603, mediaType: "MOVIE", arrInstance: "4k" });
  const animeRow = seedRequest({ tmdbId: 603, mediaType: "MOVIE", arrInstance: "anime" });
  // The 4k connection IS configured, so the route verifies against it.
  fetchHandler = () =>
    new Response(JSON.stringify([{ tmdbId: 603, hasFile: true }]), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  const { res, body } = await post(
    radarrPOST,
    webhookReq("radarr", {
      token: RADARR_4K_SECRET,
      body: { eventType: "Download", movie: { tmdbId: 603, title: "The Matrix" } },
    }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(body, { ok: true, marked: 1 });

  // The firing secret selected arrInstance "4k": siblings untouched.
  assert.equal(fourKRow.status, "AVAILABLE");
  assert.ok(fourKRow.availableAt instanceof Date);
  assert.equal(fourKRow.pendingNotifyAt, null);
  assert.equal(defaultRow.status, "APPROVED", "a 4k webhook must never flip a default-instance request");
  assert.equal(animeRow.status, "APPROVED");

  // Wanted-cache eviction is scoped to the firing instance.
  assert.deepEqual(radarrWantedDeletes, [{ tmdbId: 603, arrInstance: "4k" }]);

  // The authoritative verify hit the 4K instance's URL with its own API key.
  assert.equal(fetchCalls.length, 1);
  assert.ok(fetchCalls[0].url.startsWith("http://127.0.0.1:7878/api/v3/movie?tmdbId=603"));
  assert.equal(new Headers(fetchCalls[0].init?.headers).get("x-api-key"), "radarr-4k-key");
});

test("radarr 4k Download → deferred poll → fan-out: the outbound request.available names the request's OWN instance (\"4k\"), read off the pending row (guardrail 32)", async () => {
  // The poll's `pending` select used to omit arrInstance (the handler held the
  // slug in scope but the winner rows never carried it), so the one event the
  // webhook path emits reported the DEFAULT instance for every 4K/named request.
  const fourKRow = seedRequest({ tmdbId: 603, mediaType: "MOVIE", arrInstance: "4k", requestedBy: "u-4k", title: "The Matrix" });
  const defaultRow = seedRequest({ tmdbId: 603, mediaType: "MOVIE", arrInstance: "" }); // sibling: a 4k webhook never flips it
  honourFindManyWhere();
  agentRows.push(agentRow("request.available"));
  fetchHandler = (raw) => {
    const url = new URL(raw);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (raw === AGENT_URL) return json({});
    // The authoritative verify against the 4k instance's own Radarr …
    if (url.pathname === "/api/v3/movie") return json([{ tmdbId: 603, hasFile: true }]);
    // … and the library scan's queue probe (empty ⇒ scan proceeds; with no media
    // server configured the scan itself is a no-op and the poll notifies at once).
    if (url.pathname === "/api/v3/queue") return json({ records: [], totalRecords: 0 });
    throw new Error(`unexpected fetch ${raw}`);
  };

  const { res, body, tasks } = await post(
    radarrPOST,
    webhookReq("radarr", { token: RADARR_4K_SECRET, body: { eventType: "Download", movie: { tmdbId: 603, title: "The Matrix" } } }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(body, { ok: true, marked: 1 });
  assert.equal(fourKRow.status, "AVAILABLE");
  assert.equal(defaultRow.status, "APPROVED");
  assert.equal(tasks.length, 1, "exactly one deferred task: the scan + poll");

  // Run the deferred task under mock timers (scheduleLibraryScan arms a real 15s
  // debounce — the 14a deferred-verify test's recipe), then let the fire-and-
  // forget emit reach the agent on real turns.
  const { mock } = await import("node:test");
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const running = runTasks(tasks);
    await drainMicrotasks();
    mock.timers.tick(15_000);
    await running;
  } finally {
    mock.timers.reset();
  }
  for (let i = 0; i < 400 && agentPosts().length < 1; i++) await drainMicrotasks();
  for (let i = 0; i < 40; i++) await drainMicrotasks();

  assert.equal(fourKRow.notifiedAvailable, true, "precondition: the poll's CAS claimed the 4k row");
  assert.equal(defaultRow.notifiedAvailable, false, "the default sibling was never a candidate");
  assert.deepEqual(notificationRows.map((r) => [r.userId, r.type]), [["u-4k", "REQUEST_AVAILABLE"]], "the legacy inbox channel saw the same single winner");
  assert.deepEqual(
    agentPosts().map((p) => [p.event, p.request]),
    [["request.available", { id: fourKRow.id, instance: "4k" }]],
    "the outbound event must carry the winner row's OWN arrInstance",
  );
});

test("radarr anime Download (connection unconfigured, secret held): DEFERS — no flip, no wanted delete, no network", async () => {
  // A secret is all an instance needs to accept a delivery, so an instance
  // with no connection settings answers "can't tell" for EVERY tmdbId. Flipping
  // on that let anyone holding its secret mark any APPROVED request available.
  const defaultRow = seedRequest({ tmdbId: 550, mediaType: "MOVIE", arrInstance: "" });
  const animeRow = seedRequest({ tmdbId: 550, mediaType: "MOVIE", arrInstance: "anime" });

  const { res, body, tasks } = await post(
    radarrPOST,
    webhookReq("radarr", {
      token: RADARR_ANIME_SECRET,
      body: { eventType: "Download", movie: { tmdbId: 550, title: "Redline" } },
    }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(body, { ok: true, deferred: true, reason: "unverified" });
  assert.equal(animeRow.status, "APPROVED", "an unverifiable verdict never transitions a request");
  assert.equal(defaultRow.status, "APPROVED");
  assert.equal(requestUpdateManyCalls.length, 0);
  assert.deepEqual(radarrWantedDeletes, [], "the wanted cache is left to the next sync");
  assert.equal(fetchCalls.length, 0, "an unconfigured instance is indeterminate — no live check possible");
  assert.equal(tasks.length, 1, "the library scan + deferred re-check is still scheduled");

  // The deferred re-check is still unverifiable → still nothing written.
  const { mock } = await import("node:test");
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const running = runTasks(tasks);
    await drainMicrotasks();
    mock.timers.tick(15_000);
    await running;
  } finally {
    mock.timers.reset();
  }
  assert.equal(animeRow.status, "APPROVED");
  assert.equal(requestUpdateManyCalls.length, 0);
  assert.deepEqual(radarrWantedDeletes, []);
});

test("radarr unverifiable Download: the deferred re-check flips once Radarr confirms the file", async () => {
  settings.set(arrSettingKey("radarr", "", "Url"), "http://127.0.0.1:7880");
  settings.set(arrSettingKey("radarr", "", "ApiKey"), "radarr-default-key");
  const row = seedRequest({ tmdbId: 603, mediaType: "MOVIE" });
  // fetchHandler default: throws → unverifiable at delivery time.
  const { body, tasks } = await post(
    radarrPOST,
    webhookReq("radarr", { token: RADARR_SECRET, body: { eventType: "Download", movie: { tmdbId: 603, title: "The Matrix" } } }),
  );
  assert.deepEqual(body, { ok: true, deferred: true, reason: "unverified" });
  assert.equal(row.status, "APPROVED");

  // Radarr answers by the time the scan settles.
  fetchHandler = (raw) => {
    const url = new URL(raw);
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
    if (url.pathname === "/api/v3/movie") return json([{ id: 31, tmdbId: 603, hasFile: true }]);
    if (url.pathname === "/api/v3/queue") return json({ records: [], totalRecords: 0 });
    throw new Error(`unexpected fetch ${raw}`);
  };
  const { mock } = await import("node:test");
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const running = runTasks(tasks);
    await drainMicrotasks();
    mock.timers.tick(15_000);
    await running;
  } finally {
    mock.timers.reset();
  }
  assert.equal(row.status, "AVAILABLE", "a CONFIRMED re-check flips");
  assert.deepEqual(radarrWantedDeletes, [{ tmdbId: 603, arrInstance: "" }]);
});

test("radarr: the same body delivered to two instances is NOT a replay — the digest is keyed on the matched secret", async () => {
  seedRequest({ tmdbId: 550, mediaType: "MOVIE", arrInstance: "" });
  seedRequest({ tmdbId: 550, mediaType: "MOVIE", arrInstance: "anime" });
  const payload = { eventType: "Download", movie: { tmdbId: 550, title: "Redline" } };

  const first = await post(radarrPOST, webhookReq("radarr", { token: RADARR_SECRET, body: payload }));
  assert.equal(first.res.status, 200);
  const second = await post(radarrPOST, webhookReq("radarr", { token: RADARR_ANIME_SECRET, body: payload }));
  assert.equal(second.res.status, 200, "a sibling instance's identical delivery must process, not 409");
});

// ── Download event handling ─────────────────────────────────────────────────

test("radarr Download: one UPDATE flips APPROVED→AVAILABLE on both availableAt branches; PENDING/DECLINED untouched; deferred work scheduled", async () => {
  const fresh = seedRequest({ tmdbId: 603, mediaType: "MOVIE" }); // availableAt null
  const rePush = seedRequest({ tmdbId: 603, mediaType: "MOVIE", availableAt: new Date(1), pendingNotifyAt: new Date(2) });
  const pending = seedRequest({ tmdbId: 603, mediaType: "MOVIE", status: "PENDING" });
  const declined = seedRequest({ tmdbId: 603, mediaType: "MOVIE", status: "DECLINED" });
  scriptRadarr(603, FILE_AFTER_GRAB);

  const { res, body, tasks } = await post(
    radarrPOST,
    webhookReq("radarr", {
      token: RADARR_SECRET,
      body: { eventType: "Download", movie: { tmdbId: 603, title: "The Matrix" } },
    }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(body, { ok: true, marked: 2 });

  for (const row of [fresh, rePush]) {
    assert.equal(row.status, "AVAILABLE");
    assert.ok(row.availableAt instanceof Date && row.availableAt.getTime() > 1000);
    assert.equal(row.pendingNotifyAt, null, "the approve-time 90s backstop must be cleared");
  }
  assert.equal(pending.status, "PENDING", "only APPROVED requests flip on a Download");
  assert.equal(declined.status, "DECLINED");
  assert.deepEqual(
    requestSse.sort(),
    [`${fresh.id}:AVAILABLE:user-1`, `${rePush.id}:AVAILABLE:user-1`].sort(),
    "the live request lists hear exactly the rows that flipped",
  );

  // Instance-scoped where-shapes, under the Radarr advisory lock (1001, 1).
  assert.ok(executeRawCalls.some((sql) => sql.includes("pg_advisory_xact_lock(1001, 1)")));
  // One UPDATE flips every APPROVED row regardless of availableAt — the fresh
  // and re-push rows above both flipping (marked: 2) is the behavioural pin.
  const wheres = requestUpdateManyCalls.map((c) => c.where);
  assert.equal(wheres.length, 1, "a Download issues exactly one MediaRequest UPDATE");
  assert.deepEqual(wheres[0], {
    tmdbId: 603, mediaType: "MOVIE", arrInstance: "", status: "APPROVED",
  });
  assert.ok(!("availableAt" in wheres[0]), "one UPDATE covers both availableAt branches");
  assert.deepEqual(radarrWantedDeletes, [{ tmdbId: 603, arrInstance: "" }]);

  // notifiedAvailable is never touched here — the orchestrator CAS (guardrail
  // 14) is the sole authority.
  for (const call of requestUpdateManyCalls) {
    assert.ok(!("notifiedAvailable" in call.data), "the webhook must not write notifiedAvailable");
  }

  // Deferred library-scan/notify work was scheduled via after(); a success
  // never rolls back its replay digest.
  assert.equal(tasks.length, 1);
  assert.equal(replayDeletes.length, 0);

  // The void-fired deletion-vote wipe targeted this title.
  for (let i = 0; i < 10; i++) await drainMicrotasks();
  assert.deepEqual(deletionVoteDeletes, [{ tmdbId: 603, mediaType: "MOVIE" }]);
});

test("radarr forgery rejection: Radarr reports the movie has NO file → status flip refused", async () => {
  settings.set(arrSettingKey("radarr", "", "Url"), "http://127.0.0.1:7880");
  settings.set(arrSettingKey("radarr", "", "ApiKey"), "radarr-default-key");
  const row = seedRequest({ tmdbId: 603, mediaType: "MOVIE" });
  fetchHandler = () =>
    new Response(JSON.stringify([{ tmdbId: 603, hasFile: false }]), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

  const { res, body } = await post(
    radarrPOST,
    webhookReq("radarr", {
      token: RADARR_SECRET,
      body: { eventType: "Download", movie: { tmdbId: 603, title: "Forged" } },
    }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(body, { ok: true, skipped: true, reason: "not_downloaded" });
  assert.equal(row.status, "APPROVED", "a Download event Radarr disowns must not flip the request");
  assert.equal(requestUpdateManyCalls.length, 0);
  assert.ok(warns.some((w) => w.includes("not confirmed downloaded in Radarr")));
});

test("radarr verification indeterminate (Radarr unreachable) → deferred, nothing written", async () => {
  settings.set(arrSettingKey("radarr", "", "Url"), "http://127.0.0.1:7880");
  settings.set(arrSettingKey("radarr", "", "ApiKey"), "radarr-default-key");
  const row = seedRequest({ tmdbId: 603, mediaType: "MOVIE" });
  // fetchHandler default: throws → isMovieDownloadedInRadarr warns and returns null.

  const { body } = await post(
    radarrPOST,
    webhookReq("radarr", {
      token: RADARR_SECRET,
      body: { eventType: "Download", movie: { tmdbId: 603, title: "The Matrix" } },
    }),
  );
  assert.deepEqual(body, { ok: true, deferred: true, reason: "unverified" });
  assert.equal(row.status, "APPROVED", "null (unverifiable) never transitions; the re-check or the periodic sync reconciles");
  assert.equal(requestUpdateManyCalls.length, 0);
  assert.deepEqual(radarrWantedDeletes, []);
  assert.ok(warns.some((w) => w.includes("[arr] isMovieDownloadedInRadarr failed:")));
});

test("radarr Download payload validation: non-positive tmdbId → 400; missing movie → acknowledged skip", async () => {
  const bad = await post(
    radarrPOST,
    webhookReq("radarr", { token: RADARR_SECRET, body: { eventType: "Download", movie: { tmdbId: -5, title: "X" } } }),
  );
  assert.equal(bad.res.status, 400);
  assert.deepEqual(bad.body, { error: "Invalid tmdbId" });

  // An INT4-overflowing id gets the same bad-payload answer (isTmdbIdInRange), never a Prisma 500.
  const huge = await post(
    radarrPOST,
    webhookReq("radarr", { token: RADARR_SECRET, body: { eventType: "Download", movie: { tmdbId: 3_000_000_000, title: "X" } } }),
  );
  assert.equal(huge.res.status, 400);
  assert.deepEqual(huge.body, { error: "Invalid tmdbId" });

  const noMovie = await post(
    radarrPOST,
    webhookReq("radarr", { token: RADARR_SECRET, body: { eventType: "Download" } }),
  );
  assert.equal(noMovie.res.status, 200);
  assert.deepEqual(noMovie.body, { ok: true, skipped: true });
  assert.equal(requestUpdateManyCalls.length, 0);
});

test("radarr Grab/unknown eventType: acknowledged {skipped:true}, no writes — but still replay-recorded", async () => {
  seedRequest({ tmdbId: 603, mediaType: "MOVIE" });
  const payload = { eventType: "Grab", movie: { tmdbId: 603, title: "The Matrix" } };

  const first = await post(radarrPOST, webhookReq("radarr", { token: RADARR_SECRET, body: payload }));
  assert.equal(first.res.status, 200);
  assert.deepEqual(first.body, { ok: true, skipped: true });
  assert.equal(requests[0].status, "APPROVED");
  assert.equal(first.tasks.length, 0, "skipped events schedule no deferred work");
  assert.equal(replayCreates.length, 1, "non-Test events are replay-recorded even when skipped");

  const replay = await post(radarrPOST, webhookReq("radarr", { token: RADARR_SECRET, body: payload }));
  assert.equal(replay.res.status, 409);
  assert.deepEqual(replay.body, { error: "Replayed webhook" });
});

// ── Test events and the replay cache interplay ──────────────────────────────

test("radarr Test event short-circuits BEFORE the replay digest — repeated Test clicks all connect", async () => {
  for (let i = 0; i < 2; i++) {
    const { res, body } = await post(
      radarrPOST,
      webhookReq("radarr", { token: RADARR_SECRET, body: { eventType: "Test" } }),
    );
    assert.equal(res.status, 200);
    assert.deepEqual(body, { ok: true, message: "Radarr webhook connected" });
  }
  assert.equal(replayCreates.length, 0, "Test events must never be digest-recorded (second click would 409)");
});

test("Health / HealthRestored are acknowledged BEFORE the replay digest on both routes — an indexer flapping twice is never 409'd", async () => {
  // Fixed per-issue payload: a second identical delivery inside the 24h TTL
  // must not be refused (Radarr/Sonarr would then mark Summonarr's notification
  // as failing). Reverting the carve-out makes the second POST 409 and records
  // a digest. The only thing done with one is the channel forward (next test),
  // which keeps its own short dedupe window — so the repeat answers
  // `forwarded: false`, still 200.
  _resetArrHealthDedupeForTests();
  for (const [route, service, secret] of [[radarrPOST, "radarr", RADARR_SECRET], [sonarrPOST, "sonarr", SONARR_SECRET]] as const) {
    for (const eventType of ["Health", "HealthRestored"]) {
      const payload = { eventType, level: "warning", message: "Indexers unavailable due to failures", type: "IndexerStatusCheck" };
      for (let i = 0; i < 2; i++) {
        const { res, body, tasks } = await post(route, webhookReq(service, { token: secret, body: payload }));
        assert.equal(res.status, 200, `${service} ${eventType} delivery ${i + 1} must be acknowledged`);
        assert.deepEqual(body, { ok: true, health: true, forwarded: i === 0 }, `${service} ${eventType} delivery ${i + 1}`);
        assert.equal(tasks.length, 0);
      }
    }
  }
  assert.equal(replayCreates.length, 0, "Health events must never be digest-recorded");
  assert.equal(requestUpdateManyCalls.length, 0);
});

test("a check that fails, recovers and fails again inside the window is forwarded EVERY time — only a repeat of the same state is held back", async () => {
  _resetArrHealthDedupeForTests();
  const send = async (eventType: string) => (await post(radarrPOST, webhookReq("radarr", {
    token: RADARR_SECRET,
    body: { eventType, level: "error", message: "Indexers unavailable due to failures", type: "IndexerStatusCheck" },
  }))).body;
  assert.equal((await send("Health")).forwarded, true);
  assert.equal((await send("HealthRestored")).forwarded, true);
  assert.equal((await send("Health")).forwarded, true, "the re-failure must not be swallowed by the first failure's entry");
  assert.equal((await send("Health")).forwarded, false, "a repeat of the current state is");
});

test("Health / HealthRestored reach the outbound channels as arr.health / arr.health_restored, naming the firing instance", async () => {
  // The secret that matched names the instance (guardrail 32); the event text
  // carries the service, the instance's display name and Radarr's own message.
  _resetArrHealthDedupeForTests();
  agentRows.push(agentRow("arr.health", "arr.health_restored"));
  fetchHandler = (raw) => {
    if (raw === AGENT_URL) return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    throw new Error(`unexpected fetch ${raw}`);
  };
  await post(radarrPOST, webhookReq("radarr", {
    token: RADARR_4K_SECRET,
    body: { eventType: "Health", level: "error", message: "Indexers unavailable due to failures", type: "IndexerStatusCheck" },
  }));
  await post(sonarrPOST, webhookReq("sonarr", {
    token: SONARR_SECRET,
    body: { eventType: "HealthRestored", level: "warning", message: "Download client unavailable", type: "DownloadClientCheck" },
  }));
  for (let i = 0; i < 400 && agentPosts().length < 2; i++) await drainMicrotasks();
  const posts = fetchCalls
    .filter((c) => c.url === AGENT_URL && typeof c.init?.body === "string")
    .map((c) => JSON.parse(c.init!.body as string) as { event: string; text: string | null; request: { instance: string } | null })
    .sort((a, b) => a.event.localeCompare(b.event));
  assert.deepEqual(posts.map((p) => [p.event, p.request?.instance, p.text]), [
    ["arr.health", "4k", "Radarr (4K) — error: Indexers unavailable due to failures"],
    ["arr.health_restored", "", "Sonarr: Download client unavailable"],
  ]);
});

test("radarr replay: an identical Download delivered twice → 409 with no double processing", async () => {
  seedRequest({ tmdbId: 603, mediaType: "MOVIE" });
  scriptRadarr(603, FILE_AFTER_GRAB);
  const payload = { eventType: "Download", movie: { tmdbId: 603, title: "The Matrix" } };

  const first = await post(radarrPOST, webhookReq("radarr", { token: RADARR_SECRET, body: payload }));
  assert.deepEqual(first.body, { ok: true, marked: 1 });
  const updateCallsAfterFirst = requestUpdateManyCalls.length;

  const second = await post(radarrPOST, webhookReq("radarr", { token: RADARR_SECRET, body: payload }));
  assert.equal(second.res.status, 409);
  assert.deepEqual(second.body, { error: "Replayed webhook" });
  assert.equal(requestUpdateManyCalls.length, updateCallsAfterFirst, "a replay must not re-run the flip");
  assert.equal(second.tasks.length, 0, "a replay must not schedule deferred work");
  assert.equal(replayDeletes.length, 0, "a 409 is not a failure — the digest must survive");
});

test("radarr rollback: a handler failure clears the replay digest so the source-side retry can land", async () => {
  seedRequest({ tmdbId: 603, mediaType: "MOVIE" });
  scriptRadarr(603, FILE_AFTER_GRAB);
  const payload = { eventType: "Download", movie: { tmdbId: 603, title: "The Matrix" } };

  txError = new Error("db down");
  await assert.rejects(
    post(radarrPOST, webhookReq("radarr", { token: RADARR_SECRET, body: payload })),
    /db down/,
  );
  assert.equal(replayCreates.length, 1);
  assert.equal(replayDeletes.length, 1, "the finally block must roll the digest back on failure");
  assert.equal(replayDeletes[0], replayCreates[0], "clear must target the digest record just wrote");

  // Sonarr/Radarr retry the failed delivery with the same body — it must be
  // treated as a first delivery again.
  const retry = await post(radarrPOST, webhookReq("radarr", { token: RADARR_SECRET, body: payload }));
  assert.equal(retry.res.status, 200);
  assert.deepEqual(retry.body, { ok: true, marked: 1 });
});

// ── ManualInteractionRequired and IssueGrab completion ──────────────────────

test("radarr ManualInteractionRequired: admins alerted once per stuck item, keyed on the firing instance", async () => {
  const first = await post(
    radarrPOST,
    webhookReq("radarr", {
      token: RADARR_4K_SECRET,
      body: { eventType: "ManualInteractionRequired", movie: { tmdbId: 603, title: "The Matrix" }, downloadClient: "sab" },
    }),
  );
  assert.equal(first.res.status, 200);
  assert.deepEqual(first.body, { ok: true, manualInteraction: true });
  assert.equal(first.tasks.length, 1, "a fresh claim schedules the admin push");

  // The one-shot marker is keyed on service + FIRING INSTANCE + stable tmdbId.
  assert.equal(settingCreateManyCalls.length, 1);
  assert.deepEqual(
    settingCreateManyCalls[0].data.map((d) => d.key),
    ["manualInteractionNotified:radarr:4k:603"],
  );
  assert.equal(settingCreateManyCalls[0].skipDuplicates, true);

  // Radarr re-emits the event per queue tick with volatile fields — a new
  // digest, but the same stable key: claimed already ⇒ no second push.
  const dup = await post(
    radarrPOST,
    webhookReq("radarr", {
      token: RADARR_4K_SECRET,
      body: { eventType: "ManualInteractionRequired", movie: { tmdbId: 603, title: "The Matrix" }, downloadClient: "nzbget" },
    }),
  );
  assert.equal(dup.res.status, 200);
  assert.deepEqual(dup.body, { ok: true, manualInteraction: true });
  assert.equal(dup.tasks.length, 0, "a duplicate claim must not schedule another push");
  const claimsAfterDup = settingCreateManyCalls.length;
  assert.equal(claimsAfterDup, 2, "the duplicate still hits createMany (skipDuplicates, count 0)");

  // No stable id (movie absent, or tmdbId 0/non-integer) ⇒ fail closed: no
  // notify. Replay hashes the full payload, so queue-tick volatility would
  // re-fire forever if shouldNotify stayed true.
  agentRows.push(agentRow("arr.manual_interaction"));
  honourAgentUrl();
  for (const movie of [undefined, { tmdbId: 0, title: "Untitled" }, { tmdbId: 1.5, title: "Untitled" }]) {
    const noId = await post(
      radarrPOST,
      webhookReq("radarr", {
        token: RADARR_4K_SECRET,
        body: { eventType: "ManualInteractionRequired", ...(movie ? { movie } : {}), downloadClient: `sab-${String(movie?.tmdbId ?? "none")}` },
      }),
    );
    assert.equal(noId.tasks.length, 0, `no notify for movie=${JSON.stringify(movie)}`);
  }
  assert.equal(settingCreateManyCalls.length, claimsAfterDup, "no stable id ⇒ no one-shot claim row");
  await waitForAgentPosts(1);
  assert.equal(agentPosts().length, 0, "fail-closed: no arr.manual_interaction emit without a stable id");
});

test("ManualInteractionRequired: the payload's title reaches the channels bounded and stripped of control characters, on both routes", async () => {
  const { MAX_MANUAL_INTERACTION_TITLE } = await import("../src/lib/arr-webhook-events.ts");
  agentRows.push(agentRow("arr.manual_interaction"));
  honourAgentUrl();
  const hostile = `Bad\u0000\r\nTitle\t\u007f ${"x".repeat(50_000)}`;

  const radarr = await post(radarrPOST, webhookReq("radarr", {
    token: RADARR_SECRET,
    body: { eventType: "ManualInteractionRequired", movie: { tmdbId: 603, title: hostile } },
  }));
  await runTasks(radarr.tasks);
  // A lone episode's season/episode numbers are payload values too.
  const sonarr = await post(sonarrPOST, webhookReq("sonarr", {
    token: SONARR_SECRET,
    body: { eventType: "ManualInteractionRequired", series: { tvdbId: 777, title: "Show" }, episodes: [{ seasonNumber: "9".repeat(50_000), episodeNumber: 1 }] },
  }));
  await runTasks(sonarr.tasks);
  await waitForAgentPosts(2);

  const texts = agentPosts().map((p) => String((p as unknown as { message?: unknown }).message ?? JSON.stringify(p)));
  assert.equal(texts.length, 2);
  for (const text of texts) {
    assert.ok(text.length <= MAX_MANUAL_INTERACTION_TITLE + 200, `bounded: got ${text.length} characters`);
    assert.ok(!/[\u0000-\u001f\u007f]/.test(text), "no control characters");
  }
  assert.ok(texts[0].includes("Bad Title x"), texts[0].slice(0, 80));
  assert.ok(texts[1].includes("Show S999"), texts[1].slice(0, 80));
});

test("radarr issue-grab completion: CAS-claimed, scoped to the firing instance; a skipped push stays claimed", async () => {
  const defaultGrab = seedGrab({ tmdbId: 603, mediaType: "MOVIE", arrInstance: "" });
  const fourKGrab = seedGrab({ tmdbId: 603, mediaType: "MOVIE", arrInstance: "4k" });
  scriptRadarr(603, FILE_AFTER_GRAB);

  const { res } = await post(
    radarrPOST,
    webhookReq("radarr", {
      token: RADARR_SECRET,
      body: { eventType: "Download", movie: { tmdbId: 603, title: "The Matrix" } },
    }),
  );
  assert.equal(res.status, 200);

  assert.ok(defaultGrab.notifiedAt instanceof Date, "the default-instance grab must be claimed");
  assert.equal(fourKGrab.notifiedAt, null, "a default Download must never claim a 4k grab");

  // The claim is a CAS: WHERE id + notifiedAt null.
  assert.equal(grabUpdateManyCalls.length, 1);
  assert.deepEqual(grabUpdateManyCalls[0].where, { id: defaultGrab.id, notifiedAt: null });

  // Push has no subscriptions in this harness → "skipped-no-subs": logged, and
  // notifiedAt stays SET. Retrying wouldn't help, so the queued push is settled.
  assert.ok(warns.some((w) => w.includes("grab push skipped (skipped-no-subs)")));
  assert.ok(defaultGrab.notifiedAt instanceof Date);
  assert.deepEqual([...outboxRows.keys()], [], "a push no retry would change is not left queued");
});

test("radarr issue-grab: a failed web push stays QUEUED for the outbox drain, keeps notifiedAt set and does not re-emit arr.grab_completed", async () => {
  const grab = seedGrab({ tmdbId: 603, mediaType: "MOVIE", arrInstance: "" });
  agentRows.push(agentRow("arr.grab_completed"));
  seedFailedIosPush(grab.triggeredById);
  scriptRadarr(603, FILE_AFTER_GRAB);
  honourAgentUrl();

  const first = await post(
    radarrPOST,
    webhookReq("radarr", {
      token: RADARR_SECRET,
      body: { eventType: "Download", movie: { tmdbId: 603, title: "The Matrix" }, downloadId: "dl-1" },
    }),
  );
  assert.equal(first.res.status, 200);
  await waitForAgentPosts(1);
  assert.deepEqual(agentPosts().map((p) => p.event), ["arr.grab_completed"]);
  assert.ok(grab.notifiedAt instanceof Date, "the emit claim stays set after a failed push");
  assert.deepEqual([...outboxRows.keys()], [grabPushKey(grab.id)], "the push the claim queued is still owed");
  assert.deepEqual(outboxRows.get(grabPushKey(grab.id))?.payload, {
    userId: grab.triggeredById, title: grab.title, tmdbId: 603, mediaType: "MOVIE",
    scope: grab.scope, seasonNumber: grab.seasonNumber, episodeNumber: grab.episodeNumber, issueId: grab.issueId,
  }, "the row carries everything the drain needs to send it");
  assert.equal(outboxRows.get(grabPushKey(grab.id))?.userId, grab.triggeredById);
  assert.ok(warns.some((w) => w.includes("grab notification failed, will retry push")));
  assert.equal(grabUpdateManyCalls.length, 1, "exactly one CAS — failed push must not unclaim");

  // A later Download for the same title (volatile downloadId ⇒ new replay digest)
  // does nothing for a claimed grab: the retry is the outbox drain's.
  const warnsBefore = warns.length;
  const second = await post(
    radarrPOST,
    webhookReq("radarr", {
      token: RADARR_SECRET,
      body: { eventType: "Download", movie: { tmdbId: 603, title: "The Matrix" }, downloadId: "dl-2" },
    }),
  );
  assert.equal(second.res.status, 200);
  await waitForAgentPosts(2);
  assert.equal(agentPosts().length, 1, "ntfy/Gotify/NotificationAgent fire once per grab, not once per push retry");
  assert.ok(grab.notifiedAt instanceof Date);
  assert.equal(grabUpdateManyCalls.length, 1, "the second delivery must not re-CAS notifiedAt");
  assert.deepEqual([...outboxRows.keys()], [grabPushKey(grab.id)], "the queued push is untouched");
  assert.ok(!warns.slice(warnsBefore).some((w) => w.includes("grab notification")), "the delivery does not push a claimed grab again");
  assert.equal(
    fetchCalls.filter((c) => c.url.includes("/api/v3/moviefile")).length, 1,
    "an already-claimed grab asks Radarr for nothing more: only the claim is confirmed",
  );
});

// ── the grab claim waits for the instance (guardrail 5j) ────────────────────

test("radarr issue-grab: a Download Radarr can't be asked about claims nothing — no claim, no arr.grab_completed, no push marker", async () => {
  // The default instance's connection is not configured here and every fetch
  // refuses: the verdict is unverifiable, the request flip still goes ahead
  // (the sync reconciles that), but the one-shot grab claim must not.
  const grab = seedGrab({ tmdbId: 603, mediaType: "MOVIE", arrInstance: "" });
  agentRows.push(agentRow("arr.grab_completed"));
  honourAgentUrl();

  const unconfigured = await post(radarrPOST, webhookReq("radarr", { token: RADARR_SECRET, body: { eventType: "Download", movie: { tmdbId: 603 }, downloadId: "a" } }));
  assert.equal(unconfigured.res.status, 200);
  // Configured, but unreachable.
  settings.set(arrSettingKey("radarr", "", "Url"), RADARR_DEFAULT_URL);
  settings.set(arrSettingKey("radarr", "", "ApiKey"), "radarr-default-key");
  const unreachable = await post(radarrPOST, webhookReq("radarr", { token: RADARR_SECRET, body: { eventType: "Download", movie: { tmdbId: 603 }, downloadId: "b" } }));
  assert.equal(unreachable.res.status, 200);
  await drainMicrotasks();

  assert.equal(grab.notifiedAt, null, "an unconfirmed delivery must leave the grab pending");
  assert.equal(grabUpdateManyCalls.length, 0, "the CAS is never reached");
  assert.equal(agentPosts().length, 0);
  assert.equal(outboxRows.size, 0, "nothing is owed for a grab that was not claimed");
  assert.equal(unreachable.tasks.length, 1, "the after() work, which retries the unverified grab once, is scheduled");
});

test("radarr issue-grab: only a file added AFTER the grab confirms it — the old file, no file, a file row naming another movie, or an undated one do not", async () => {
  const grab = seedGrab({ tmdbId: 603, mediaType: "MOVIE", arrInstance: "" });
  const deliver = async (id: string) => {
    const { res } = await post(radarrPOST, webhookReq("radarr", { token: RADARR_SECRET, body: { eventType: "Download", movie: { tmdbId: 603 }, downloadId: id } }));
    assert.equal(res.status, 200);
  };

  // The file the issue was filed about is still the one on disk.
  scriptRadarr(603, FILE_BEFORE_GRAB);
  await deliver("old-file");
  assert.equal(grab.notifiedAt, null, "a file older than the grab is not its replacement");

  scriptRadarr(603, FILE_AFTER_GRAB, { files: [{ id: 999, movieId: 77, dateAdded: FILE_AFTER_GRAB }] });
  await deliver("other-movie");
  assert.equal(grab.notifiedAt, null, "another movie's file row confirms nothing");

  scriptRadarr(603, FILE_AFTER_GRAB, { files: [{ id: 310, movieId: 31 }, { id: 311, movieId: 31, dateAdded: "soon" }, null] });
  await deliver("undated");
  assert.equal(grab.notifiedAt, null, "a row without a usable dateAdded confirms nothing");

  scriptRadarr(603, FILE_AFTER_GRAB, { files: { records: [] } });
  await deliver("not-a-list");
  assert.equal(grab.notifiedAt, null, "an answer that is not a list is no answer");
  assert.equal(grabUpdateManyCalls.length, 0);

  scriptRadarr(603, FILE_AFTER_GRAB);
  await deliver("new-file");
  assert.ok((grabs[0].notifiedAt as Date | null) instanceof Date, "the replacement's own import claims it");
  assert.equal(grabUpdateManyCalls.length, 1);
});

test("an unverified grab is returned for ONE later attempt, which claims it once the instance answers — and stays quiet when it still can't", async () => {
  const { claimCompletedGrabs, retryUnverifiedGrabs } = await import("../src/lib/arr-webhook.ts");
  const grab = { ...seedGrab({ tmdbId: 603, mediaType: "MOVIE", arrInstance: "" }), tmdbId: 603 };
  settings.set(arrSettingKey("radarr", "", "Url"), RADARR_DEFAULT_URL);
  settings.set(arrSettingKey("radarr", "", "ApiKey"), "radarr-default-key");

  // Radarr down: nothing claimed, the grab handed back.
  const unverified = await claimCompletedGrabs([grab as never], "radarr", { arrInstance: "" });
  assert.deepEqual(unverified.map((g) => g.id), [grab.id]);
  await retryUnverifiedGrabs(unverified, "radarr", { arrInstance: "" });
  assert.equal(grabs[0].notifiedAt, null, "still unreachable: still pending");

  // A refuted grab (Radarr answered: no newer file) is NOT handed back.
  scriptRadarr(603, FILE_BEFORE_GRAB);
  assert.deepEqual(await claimCompletedGrabs([grab as never], "radarr", { arrInstance: "" }), []);

  scriptRadarr(603, FILE_AFTER_GRAB);
  await retryUnverifiedGrabs(unverified, "radarr", { arrInstance: "" });
  assert.ok((grabs[0].notifiedAt as Date | null) instanceof Date, "the later attempt claims it");
  assert.equal(grabUpdateManyCalls.length, 1);
});

test("a grab whose issue was RESOLVED while it waited for the later attempt is claimed but owes nothing: no push, no emit", async () => {
  const { claimCompletedGrabs, retryUnverifiedGrabs } = await import("../src/lib/arr-webhook.ts");
  const grab = { ...seedGrab({ tmdbId: 603, mediaType: "MOVIE", arrInstance: "" }), tmdbId: 603 };
  agentRows.push(agentRow("arr.grab_completed"));
  honourAgentUrl();
  settings.set(arrSettingKey("radarr", "", "Url"), RADARR_DEFAULT_URL);
  settings.set(arrSettingKey("radarr", "", "ApiKey"), "radarr-default-key");
  const unverified = await claimCompletedGrabs([grab as never], "radarr", { arrInstance: "" });
  assert.deepEqual(unverified.map((g) => g.id), [grab.id]);

  // An admin resolves the issue before the deferred attempt runs.
  grabs[0].issueStatus = "RESOLVED";
  scriptRadarr(603, FILE_AFTER_GRAB);
  const warnsBefore = warns.length;
  await retryUnverifiedGrabs(unverified, "radarr", { arrInstance: "" });
  await drainMicrotasks();
  assert.ok((grabs[0].notifiedAt as Date | null) instanceof Date, "claimed, so no later delivery re-asks about it");
  assert.equal(outboxRows.size, 0, "no push is queued for a resolved issue");
  assert.ok(!warns.slice(warnsBefore).some((w) => w.includes("grab push") || w.includes("grab notification")), "and none is sent");
  assert.equal(agentPosts().length, 0, "nor announced to the agents");
});

test("grab confirmation is bounded and instance-scoped: a file row past the read cap confirms nothing, and a sibling instance's grab is refuted without a call", async () => {
  const { confirmDeliveredGrabs, MAX_CONFIRM_ROWS } = await import("../src/lib/arr-grab-confirm.ts");
  const grab = { ...seedGrab({ tmdbId: 603, mediaType: "MOVIE", arrInstance: "" }), tmdbId: 603 };
  const filler = Array.from({ length: MAX_CONFIRM_ROWS }, (_, i) => ({ id: i + 1, movieId: 31, dateAdded: FILE_BEFORE_GRAB }));
  scriptRadarr(603, FILE_AFTER_GRAB, { files: [...filler, { id: 999_999, movieId: 31, dateAdded: FILE_AFTER_GRAB }] });
  const capped = await confirmDeliveredGrabs("radarr", "", [grab as never]);
  assert.deepEqual([[...capped.confirmed], [...capped.unverified]], [[], []], "the row past the cap is never read");

  scriptRadarr(603, FILE_AFTER_GRAB, { files: [...filler.slice(1), { id: 999_999, movieId: 31, dateAdded: FILE_AFTER_GRAB }] });
  assert.deepEqual([...(await confirmDeliveredGrabs("radarr", "", [grab as never])).confirmed], [grab.id], "the last row inside the cap is");

  fetchCalls.length = 0;
  const sibling = await confirmDeliveredGrabs("radarr", "4k", [grab as never]);
  assert.deepEqual([[...sibling.confirmed], [...sibling.unverified]], [[], []]);
  assert.equal(fetchCalls.length, 0, "the firing instance is never asked about another instance's grab");
});

test("a queued grab push is settled by any answer a retry would not change, and left queued when the send failed or threw", async () => {
  const { deliverGrabPush, grabPushOf } = await import("../src/lib/issue-grab-notify.ts");
  const grab = seedGrab({ tmdbId: 603, mediaType: "MOVIE", notifiedAt: new Date() });
  const key = grabPushKey(grab.id);
  const queue = () => outboxRows.set(key, { kind: "issue.grab", channel: "push", userId: grab.triggeredById, payload: {} });

  queue();
  assert.equal(await deliverGrabPush(grab.id, grabPushOf(grab as never), "[test]"), "skipped-no-subs");
  assert.equal(outboxRows.has(key), false, "no subscription: settled");

  queue();
  seedRefusedIosPush(grab.triggeredById);
  assert.equal(await deliverGrabPush(grab.id, grabPushOf(grab as never), "[test]"), "rejected");
  assert.equal(outboxRows.has(key), false, "every device refused: settled, a retry would be refused again");
  assert.ok(warns.some((w) => w.includes("grab push skipped (rejected)")));

  queue();
  pushSubRows.length = 0;
  seedFailedIosPush(grab.triggeredById);
  const relayBefore = fetchCalls.filter((c) => c.url === PUSH_RELAY_URL).length;
  assert.equal(await deliverGrabPush(grab.id, grabPushOf(grab as never), "[test]"), "failed");
  assert.equal(fetchCalls.filter((c) => c.url === PUSH_RELAY_URL).length, relayBefore + 1, "the relay was asked and gave no answer");
  assert.equal(outboxRows.has(key), true, "a failed push stays owed");
  assert.equal(grabUpdateManyCalls.length, 0, "the claim is never touched");
});

test("radarr: one secret on two instances is said once in the log; the default instance still handles the event", async () => {
  settings.set(arrSettingKey("radarr", "4k", "WebhookSecret"), RADARR_SECRET);
  const { res } = await post(radarrPOST, webhookReq("radarr", { token: RADARR_SECRET, body: { eventType: "Test" } }));
  assert.equal(res.status, 200);
  assert.ok(warns.some((w) => w.includes("one webhook secret matches several instances (default, 4k)")));
});

// ── body caps, malformed JSON, rate limiting ────────────────────────────────

test("radarr: a declared Content-Length over 1 MB → 413 before auth even runs", async () => {
  const { res, body } = await post(
    radarrPOST,
    webhookReq("radarr", { body: { eventType: "Test" }, headers: { "content-length": "2000000" } }),
  );
  assert.equal(res.status, 413, "the size check must fire before the 401 an unauthenticated call would get");
  assert.deepEqual(body, { error: "Request body too large (max 1MB)" });
});

test("radarr: an oversized actual body without Content-Length → 413 after the read", async () => {
  // NextRequest does not synthesize a Content-Length for string bodies, so the
  // header fast-path passes and the post-read byte check must catch it.
  const { res, body } = await post(
    radarrPOST,
    webhookReq("radarr", { token: RADARR_SECRET, rawBody: "x".repeat(1_048_577) }),
  );
  assert.equal(res.status, 413);
  assert.deepEqual(body, { error: "Payload too large" });
  assert.ok(warns.some((w) => w.includes("413 payload too large")));
});

test("radarr: malformed and non-object JSON bodies → 400 Invalid JSON (auth runs first)", async () => {
  for (const rawBody of ["{nope", "null", "[1,2]", "42"]) {
    const { res, body } = await post(
      radarrPOST,
      webhookReq("radarr", { token: RADARR_SECRET, rawBody }),
    );
    assert.equal(res.status, 400, `expected 400 for body ${JSON.stringify(rawBody)}`);
    assert.deepEqual(body, { error: "Invalid JSON" });
  }
  assert.equal(replayCreates.length, 0, "an unparseable body must never be digest-recorded");
});

test("an unparseable body's 400 log line names the error, never a slice of the body", async () => {
  // V8's SyntaxError message quotes the text around the failure.
  const rawBody = '{"token":"s3cr3t-in-the-body", nope';
  for (const [handler, service] of [[radarrPOST, "radarr"], [sonarrPOST, "sonarr"]] as const) {
    warns.length = 0;
    const { res } = await post(handler, webhookReq(service, { token: service === "radarr" ? RADARR_SECRET : SONARR_SECRET, rawBody }));
    assert.equal(res.status, 400);
    const line = warns.find((w) => w.includes("400 invalid JSON"));
    assert.equal(line, `[webhook/${service}] 400 invalid JSON (SyntaxError)`);
    assert.ok(!warns.some((w) => w.includes("s3cr3t") || w.includes("nope")), warns.join(" | "));
  }
});

test("both: a payload nested too deeply for the replay digest → 400 Invalid JSON, not a 500", async () => {
  // JSON.parse is iterative, so this ~200 KB body parses; the replay digest's
  // canonicaliser recursed once per level and overflowed the stack outside any try.
  const levels = 100_000;
  const rawBody = `{"eventType":"Download","x":${"[".repeat(levels)}${"]".repeat(levels)}}`;
  for (const [handler, svc, token] of [[radarrPOST, "radarr", RADARR_SECRET], [sonarrPOST, "sonarr", SONARR_SECRET]] as const) {
    const { res, body } = await post(handler, webhookReq(svc, { token, rawBody }));
    assert.equal(res.status, 400, svc);
    assert.deepEqual(body, { error: "Invalid JSON" });
  }
  assert.equal(replayCreates.length, 0, "nothing may be digest-recorded");
});

test("radarr: per-IP rate limit — the 601st request inside the window → 429", async () => {
  // 600/min: sized for per-episode Download bursts (a season-pack import fires
  // one event per episode); the bucket still bounds the pre-auth cost per IP.
  const ip = "198.51.100.77";
  for (let i = 0; i < 600; i++) {
    const { res } = await post(radarrPOST, webhookReq("radarr", { ip, body: { eventType: "Test" } }));
    assert.equal(res.status, 401, "unauthenticated calls still consume the bucket");
  }
  const { res, body } = await post(radarrPOST, webhookReq("radarr", { ip, body: { eventType: "Test" } }));
  assert.equal(res.status, 429);
  assert.deepEqual(body, { error: "Too Many Requests" });
});

// ── the shared prologue, on BOTH routes ─────────────────────────────────────
// Auth, instance resolution, body caps, rate limit and the replay rollback live
// in one module (arr-webhook.ts); each pin below runs against both routes so
// neither can drift off it. The firing instance is read back from the
// manual-interaction marker key, which both routes scope to it.

const SHARED = [
  {
    service: "radarr" as const, POST: radarrPOST, secret: RADARR_SECRET, namedSecret: RADARR_ANIME_SECRET,
    slugs: ["", "4k", "anime"], label: "Radarr",
    manual: (id: number) => ({ eventType: "ManualInteractionRequired", movie: { tmdbId: id, title: "T" }, downloadClient: "sab" }),
    markerKey: (inst: string, id: number) => `manualInteractionNotified:radarr:${inst}:${id}`,
  },
  {
    service: "sonarr" as const, POST: sonarrPOST, secret: SONARR_SECRET, namedSecret: SONARR_ANIME_SECRET,
    slugs: ["", "anime"], label: "Sonarr",
    manual: (id: number) => ({ eventType: "ManualInteractionRequired", series: { tvdbId: id, title: "T" }, downloadClient: "sab" }),
    markerKey: (inst: string, id: number) => `manualInteractionNotified:sonarr:${inst}:tvdb:${id}`,
  },
];

for (const r of SHARED) {
  test(`${r.service} (shared prologue): no secret configured anywhere → 401 even with a token`, async () => {
    for (const slug of r.slugs) settings.delete(arrSettingKey(r.service, slug, "WebhookSecret"));
    const { res, body } = await post(r.POST, webhookReq(r.service, { token: "anything", body: { eventType: "Test" } }));
    assert.equal(res.status, 401);
    assert.deepEqual(body, { error: "Unauthorized" });
    assert.ok(warns.some((w) => w.includes(`[webhook/${r.service}] secret not configured`)));
  });

  test(`${r.service} (shared prologue): Bearer and ?token= both authenticate; a non-Bearer header falls through, a wrong Bearer is never rescued`, async () => {
    for (const opts of [{ bearer: r.secret }, { token: r.secret }, { authorization: "Basic dXNlcjpwYXNz", token: r.secret }]) {
      const { res, body } = await post(r.POST, webhookReq(r.service, { ...opts, body: { eventType: "Test" } }));
      assert.equal(res.status, 200, JSON.stringify(opts));
      assert.deepEqual(body, { ok: true, message: `${r.label} webhook connected` });
    }
    const wrongBearer = await post(r.POST, webhookReq(r.service, { bearer: "wrong", token: r.secret, body: { eventType: "Test" } }));
    assert.equal(wrongBearer.res.status, 401);
  });

  test(`${r.service} (shared prologue): absent, wrong and empty credentials → 401 with nothing recorded`, async () => {
    for (const opts of [{}, { token: "not-the-secret" }, { bearer: "not-the-secret" }, { token: "" }]) {
      const { res } = await post(r.POST, webhookReq(r.service, { ...opts, body: r.manual(11) }));
      assert.equal(res.status, 401, JSON.stringify(opts));
    }
    assert.equal(replayCreates.length, 0);
    assert.equal(settingCreateManyCalls.length, 0);
    assert.ok(warns.some((w) => w.includes(`[webhook/${r.service}] 401 unauthorized`)));
  });

  test(`${r.service} (shared prologue): the legacy shared webhookSecret is the DEFAULT instance's only; an equal-secret collision resolves to the default`, async () => {
    settings.delete(arrSettingKey(r.service, "", "WebhookSecret"));
    settings.delete(arrSettingKey(r.service, "anime", "WebhookSecret"));
    settings.set("webhookSecret", "legacy-shared-secret");
    const legacy = await post(r.POST, webhookReq(r.service, { token: "legacy-shared-secret", body: r.manual(21) }));
    assert.equal(legacy.res.status, 200);
    assert.ok(settings.has(r.markerKey("", 21)), "the legacy secret resolves to the default instance");

    seedBaseSettings();
    settings.set(arrSettingKey(r.service, "anime", "WebhookSecret"), r.secret);
    const collided = await post(r.POST, webhookReq(r.service, { token: r.secret, body: r.manual(22) }));
    assert.equal(collided.res.status, 200);
    assert.ok(settings.has(r.markerKey("", 22)), "equal secrets resolve to the default");
    assert.ok(!settings.has(r.markerKey("anime", 22)));

    seedBaseSettings();
    const named = await post(r.POST, webhookReq(r.service, { token: r.namedSecret, body: r.manual(23) }));
    assert.equal(named.res.status, 200);
    assert.ok(settings.has(r.markerKey("anime", 23)), "a named instance's own secret selects it");
  });

  test(`${r.service} (shared prologue): oversized bodies → 413 (declared before auth, actual after the read); malformed JSON → 400 unrecorded`, async () => {
    const declared = await post(r.POST, webhookReq(r.service, { body: { eventType: "Test" }, headers: { "content-length": "2000000" } }));
    assert.equal(declared.res.status, 413);
    const actual = await post(r.POST, webhookReq(r.service, { token: r.secret, rawBody: "x".repeat(1_048_577) }));
    assert.equal(actual.res.status, 413);
    assert.deepEqual(actual.body, { error: "Payload too large" });
    for (const rawBody of ["{nope", "null", "[1,2]", "42"]) {
      const { res, body } = await post(r.POST, webhookReq(r.service, { token: r.secret, rawBody }));
      assert.equal(res.status, 400, rawBody);
      assert.deepEqual(body, { error: "Invalid JSON" });
    }
    assert.equal(replayCreates.length, 0);
  });

  test(`${r.service} (shared prologue): per-IP rate limit — the 601st request inside the window → 429`, async () => {
    const ip = r.service === "radarr" ? "198.51.100.88" : "198.51.100.89";
    for (let i = 0; i < 600; i++) {
      const { res } = await post(r.POST, webhookReq(r.service, { ip, body: { eventType: "Test" } }));
      assert.equal(res.status, 401);
    }
    const { res, body } = await post(r.POST, webhookReq(r.service, { ip, body: { eventType: "Test" } }));
    assert.equal(res.status, 429);
    assert.deepEqual(body, { error: "Too Many Requests" });
  });

  test(`${r.service} (shared prologue): a handler failure rolls the digest back, and the retry is a first delivery`, async () => {
    settingCreateManyError = new Error("db down");
    await assert.rejects(post(r.POST, webhookReq(r.service, { token: r.secret, body: r.manual(31) })), /db down/);
    assert.equal(replayCreates.length, 1);
    assert.deepEqual(replayDeletes, [replayCreates[0]], "the rollback clears exactly the digest just recorded");

    const retry = await post(r.POST, webhookReq(r.service, { token: r.secret, body: r.manual(31) }));
    assert.equal(retry.res.status, 200);
    assert.deepEqual(retry.body, { ok: true, manualInteraction: true });
  });
}

// Every answer a handler RETURNS keeps the digest, early returns included: only
// a throw may roll it back (a bad payload's retry can't help, and a cleared
// digest would let a replay of a handled event through).
test("radarr: early returns keep the replay digest — ManualInteractionRequired, an upgrade MovieFileDelete, an invalid tmdbId", async () => {
  for (const payload of [
    { eventType: "ManualInteractionRequired", movie: { tmdbId: 41, title: "T" }, downloadClient: "sab" },
    { eventType: "MovieFileDelete", movie: { tmdbId: 42, title: "T" }, deleteReason: "upgrade" },
    { eventType: "Download", movie: { tmdbId: -1, title: "T" } },
  ]) {
    const { res } = await post(radarrPOST, webhookReq("radarr", { token: RADARR_SECRET, body: payload }));
    assert.ok(res.status === 200 || res.status === 400, `${payload.eventType}: ${res.status}`);
  }
  assert.equal(replayCreates.length, 3, "each delivery was recorded");
  assert.deepEqual(replayDeletes, [], "no early return may roll its digest back");
});

// ── sonarr specifics ────────────────────────────────────────────────────────

test("sonarr: both transports work on the sibling route; Test event returns the Sonarr message", async () => {
  const viaQuery = await post(
    sonarrPOST,
    webhookReq("sonarr", { token: SONARR_SECRET, body: { eventType: "Test" } }),
  );
  assert.equal(viaQuery.res.status, 200);
  assert.deepEqual(viaQuery.body, { ok: true, message: "Sonarr webhook connected" });

  const viaBearer = await post(
    sonarrPOST,
    webhookReq("sonarr", { bearer: SONARR_SECRET, body: { eventType: "Test" } }),
  );
  assert.equal(viaBearer.res.status, 200);

  const wrong = await post(
    sonarrPOST,
    webhookReq("sonarr", { token: RADARR_SECRET, body: { eventType: "Test" } }),
  );
  assert.equal(wrong.res.status, 401, "a radarr secret must not authenticate the sonarr route");
});

// ── Sonarr fixtures (guardrail 14a) ─────────────────────────────────────────
//
// A Sonarr Download event flips a request only on a CONFIRMED-COMPLETE series,
// so these tests configure the firing instance and script its /api/v3 answers.
// `series` rows are what /api/v3/series?tvdbId= returns; `lookup` is what
// /api/v3/series/lookup?term=tmdb:<id> returns (default: one row carrying the
// requested ids, i.e. Sonarr agrees with the payload); `queue` feeds the
// library-scan gate's /api/v3/queue read.
const SONARR_DEFAULT_URL = "http://127.0.0.1:8989";
const SONARR_ANIME_URL = "http://127.0.0.1:8990";
function configureSonarr(slug: "" | "anime"): void {
  settings.set(arrSettingKey("sonarr", slug, "Url"), slug === "" ? SONARR_DEFAULT_URL : SONARR_ANIME_URL);
  settings.set(arrSettingKey("sonarr", slug, "ApiKey"), slug === "" ? "sonarr-default-key" : "sonarr-anime-key");
}
const season = (seasonNumber: number, episodeFileCount: number, episodeCount: number) =>
  ({ seasonNumber, monitored: seasonNumber > 0, statistics: { episodeFileCount, episodeCount } });
type SonarrScript = {
  series: (url: URL) => unknown;
  lookup?: (url: URL) => unknown;
  queue?: unknown;
  /** /api/v3/episodefile?seriesId= rows — read only when a grab is waiting to be claimed. */
  episodeFiles?: unknown;
  /** /api/v3/episode?seriesId=&seasonNumber= rows — read only for an EPISODE grab. */
  episodeRows?: (url: URL) => unknown;
};
function scriptSonarr(script: SonarrScript): void {
  fetchHandler = (raw) => {
    const url = new URL(raw);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (url.pathname === "/api/v3/series/lookup") {
      if (script.lookup) return json(script.lookup(url));
      const term = url.searchParams.get("term") ?? "";
      const tmdbId = Number(term.replace(/^tmdb:/, ""));
      return json([{ tmdbId, tvdbId: LOOKUP_TVDB_FOR[tmdbId] ?? 0 }]);
    }
    if (url.pathname === "/api/v3/series") return json(script.series(url));
    if (url.pathname === "/api/v3/queue") return json(script.queue ?? { records: [], totalRecords: 0 });
    if (url.pathname === "/api/v3/episodefile" && script.episodeFiles !== undefined) return json(script.episodeFiles);
    if (url.pathname === "/api/v3/episode" && script.episodeRows) return json(script.episodeRows(url));
    throw new Error(`unexpected Sonarr fetch ${raw}`);
  };
}
// The tmdb→tvdb pairs the default lookup script answers with.
const LOOKUP_TVDB_FOR: Record<number, number> = { 888: 777, 999: 5555, 84503: 332335 };
// A complete series for a given tvdbId (two full regular seasons + specials nobody has).
const completeSeries = (tvdbId: number, tmdbId?: number) => [
  { tvdbId, tmdbId, status: "continuing", seasons: [season(0, 0, 4), season(1, 10, 10), season(2, 10, 10)] },
];

test("sonarr Download by tmdbId: instance-scoped flip + wanted eviction + tvdbId backfill, verified against the FIRING instance's Sonarr", async () => {
  const animeRow = seedRequest({ tmdbId: 888, mediaType: "TV", arrInstance: "anime", tvdbId: null });
  const animePending = seedRequest({ tmdbId: 888, mediaType: "TV", arrInstance: "anime", tvdbId: null, status: "PENDING" });
  const defaultRow = seedRequest({ tmdbId: 888, mediaType: "TV", arrInstance: "", tvdbId: null });
  configureSonarr("anime");
  scriptSonarr({ series: () => completeSeries(777, 888) });

  const { res, body } = await post(
    sonarrPOST,
    webhookReq("sonarr", {
      bearer: SONARR_ANIME_SECRET,
      body: { eventType: "Download", series: { tvdbId: 777, tmdbId: 888, title: "Frieren" } },
    }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(body, { ok: true, marked: 1 });

  assert.equal(animeRow.status, "AVAILABLE");
  assert.ok(animeRow.availableAt instanceof Date);
  assert.equal(animeRow.pendingNotifyAt, null);
  assert.equal(defaultRow.status, "APPROVED", "an anime webhook must never flip a default-instance request");
  assert.deepEqual(requestSse, [`${animeRow.id}:AVAILABLE:user-1`], "the live request lists hear exactly the row that flipped");

  // Wanted eviction scoped to the firing instance, under the Sonarr lock (1001, 2).
  assert.deepEqual(sonarrWantedDeletes, [{ tmdbId: 888, arrInstance: "anime" }]);
  assert.deepEqual(sonarrAvailableCreates, [{ tmdbId: 888, arrInstance: "anime" }], "a complete Download must write the available cache like Radarr");
  assert.ok(executeRawCalls.some((sql) => sql.includes("pg_advisory_xact_lock(1001, 2)")));

  // The backfill covers the FIRING instance's rows for the title (whatever
  // their status), so a later tvdbId-only Download finds them. Never a
  // sibling's: a stored tvdbId is read as "this instance's Sonarr tied the two
  // ids" (the SeriesDelete check, the tvdbId flip), and the anime Sonarr's
  // answer says nothing about the default instance's library.
  assert.equal(animeRow.tvdbId, 777);
  assert.equal(animePending.tvdbId, 777);
  assert.equal(defaultRow.tvdbId, null, "one instance's webhook must not stamp a tvdbId on another instance's request");

  // The verify hit the ANIME instance's URL with its own key — never the
  // default's. Sonarr's library row carries tmdbId 888, which settles the
  // ids check, so the slow internet-bound series/lookup is never called.
  assert.equal(fetchCalls.length, 1);
  for (const c of fetchCalls) {
    assert.ok(c.url.startsWith(`${SONARR_ANIME_URL}/api/v3/series`), c.url);
    assert.equal(new Headers(c.init?.headers).get("x-api-key"), "sonarr-anime-key");
  }
  assert.ok(fetchCalls[0].url.includes("tvdbId=777"), "the library read is the cheap ?tvdbId= filter, not a full-library fetch");
  assert.ok(!fetchCalls.some((c) => c.url.includes("/series/lookup")), "no lookup when the library row names its tmdbId");
});

test("sonarr Download by tvdbId only: the request is matched via tvdbId and the wanted row evicted via ITS tmdbId", async () => {
  const defaultRow = seedRequest({ tmdbId: 999, tvdbId: 5555, mediaType: "TV", arrInstance: "" });
  const animeRow = seedRequest({ tmdbId: 999, tvdbId: 5555, mediaType: "TV", arrInstance: "anime" });
  configureSonarr("");
  scriptSonarr({ series: () => completeSeries(5555) });

  const { res, body } = await post(
    sonarrPOST,
    webhookReq("sonarr", {
      token: SONARR_SECRET,
      // Sonarr omits tmdbId on some events — the tvdb fallback path.
      body: { eventType: "Download", series: { tvdbId: 5555, title: "Dark" } },
    }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(body, { ok: true, marked: 1 });
  assert.equal(defaultRow.status, "AVAILABLE");
  assert.equal(animeRow.status, "APPROVED", "the tvdb path is arrInstance-scoped too");
  assert.deepEqual(requestSse, [`${defaultRow.id}:AVAILABLE:user-1`], "the tvdb path announces exactly the row that flipped");
  // No tmdbId in the payload ⇒ no lookup round-trip; just the filtered library read.
  assert.equal(fetchCalls.length, 1);
  assert.ok(fetchCalls[0].url.startsWith(`${SONARR_DEFAULT_URL}/api/v3/series?tvdbId=5555`));

  // The wanted table is tmdbId-keyed: eviction uses the matched request's own
  // tmdbId, scoped to the firing instance.
  assert.deepEqual(sonarrWantedDeletes, [{ tmdbId: 999, arrInstance: "" }]);
  const tvdbWhere = requestUpdateManyCalls.find((c) => "tvdbId" in c.where)?.where;
  assert.deepEqual(tvdbWhere, {
    tvdbId: 5555, mediaType: "TV", arrInstance: "", status: "APPROVED",
  });
});

// A tvdbId-only payload (Sonarr v3 omits tmdbId) used to touch the cache ONLY
// when an APPROVED request carrying that tvdbId flipped; a tmdbId payload always
// did. The same download then left the cache in two different states until the
// next sync — the stale wanted row reading "not in Sonarr yet".
test("sonarr tvdbId-only Download of a complete series with NO request: the cache follows Sonarr's own tmdbId, exactly as a tmdbId payload would", async () => {
  configureSonarr("anime");
  scriptSonarr({ series: () => completeSeries(6000, 6001) });

  const { res, body } = await post(
    sonarrPOST,
    webhookReq("sonarr", { bearer: SONARR_ANIME_SECRET, body: { eventType: "Download", series: { tvdbId: 6000, title: "No Request" } } }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(body, { ok: true, marked: 0 }, "nothing to flip");
  assert.deepEqual(sonarrWantedDeletes, [{ tmdbId: 6001, arrInstance: "anime" }]);
  assert.deepEqual(sonarrAvailableCreates, [{ tmdbId: 6001, arrInstance: "anime" }]);
  assert.ok(executeRawCalls.some((sql) => sql.includes("pg_advisory_xact_lock(1001, 2)")), "under the Sonarr cache lock");
  assert.equal(fetchCalls.length, 1, "Sonarr's library row named the tmdbId — no lookup, no TMDB call");
});

test("sonarr tvdbId-only Download, library row WITHOUT a tmdbId and no request: the sync writer's tvdb→tmdb mapping keys the cache rows", async () => {
  configureSonarr("");
  scriptSonarr({ series: () => completeSeries(6100) });
  tmdbCacheRows.set("tvdb-to-tmdb:6100", { tmdbId: 6101 });

  const { res } = await post(
    sonarrPOST,
    webhookReq("sonarr", { token: SONARR_SECRET, body: { eventType: "Download", series: { tvdbId: 6100, title: "Sonarr v3" } } }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(sonarrWantedDeletes, [{ tmdbId: 6101, arrInstance: "" }]);
  assert.deepEqual(sonarrAvailableCreates, [{ tmdbId: 6101, arrInstance: "" }]);
});

test("sonarr tvdbId-only Download with no tmdbId anywhere writes no cache row and says so", async () => {
  configureSonarr("");
  scriptSonarr({ series: () => completeSeries(6200) });
  const { res } = await post(
    sonarrPOST,
    webhookReq("sonarr", { token: SONARR_SECRET, body: { eventType: "Download", series: { tvdbId: 6200, title: "Unmapped" } } }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(sonarrWantedDeletes, []);
  assert.deepEqual(sonarrAvailableCreates, []);
  assert.ok(warns.some((w) => w.includes("no tmdbId for tvdbId 6200")), warns.join(" | "));
});

// The handler reads nested payload fields an authenticated sender controls.
// A malformed list must not 500 (which also rolled the replay digest back).
test("sonarr: a malformed `episodes` list is ignored, never a 500 — the digest stays recorded", async () => {
  const manual = await post(
    sonarrPOST,
    webhookReq("sonarr", {
      token: SONARR_SECRET,
      body: { eventType: "ManualInteractionRequired", series: { tvdbId: 7100, title: "Odd" }, episodes: [null], downloadClient: "sab" },
    }),
  );
  assert.equal(manual.res.status, 200);
  assert.deepEqual(manual.body, { ok: true, manualInteraction: true });

  seedRequest({ tmdbId: 7201, tvdbId: 7200, mediaType: "TV" });
  configureSonarr("");
  scriptSonarr({ series: () => completeSeries(7200, 7201) });
  const download = await post(
    sonarrPOST,
    webhookReq("sonarr", { token: SONARR_SECRET, body: { eventType: "Download", series: { tvdbId: 7200, tmdbId: 7201, title: "Odd" }, episodes: "x" } }),
  );
  assert.equal(download.res.status, 200);
  assert.deepEqual(download.body, { ok: true, marked: 1 });
  assert.equal(replayCreates.length, 2);
  assert.equal(replayDeletes.length, 0, "a handled event never rolls its digest back");
});

test("sonarr ManualInteractionRequired: stable key prefers tvdbId, falls back to tmdbId; fresh claim schedules push + marker prune", async () => {
  const first = await post(
    sonarrPOST,
    webhookReq("sonarr", {
      token: SONARR_SECRET,
      body: {
        eventType: "ManualInteractionRequired",
        series: { tvdbId: 42, tmdbId: 43, title: "Severance" },
        episodes: [{ seasonNumber: 1, episodeNumber: 5 }],
        downloadClient: "sab",
      },
    }),
  );
  assert.equal(first.res.status, 200);
  assert.deepEqual(first.body, { ok: true, manualInteraction: true });
  assert.equal(first.tasks.length, 1, "a fresh claim schedules ONE deferred unit: the push chained with the 30-day marker prune (the Radarr twin's shape)");
  assert.deepEqual(
    settingCreateManyCalls[0].data.map((d) => d.key),
    ["manualInteractionNotified:sonarr::tvdb:42"],
    "tvdbId is the preferred stable key, tagged with its id type (default instance ⇒ empty slug segment)",
  );

  // Executing the tasks is safe in this harness (push short-circuits on zero
  // subscriptions) and pins the prune's where-shape: prefix + 30-day ISO cutoff.
  await runTasks(first.tasks);
  const prune = settingDeleteManyCalls.find((c) => c.where.key?.startsWith !== undefined);
  assert.ok(prune, "the marker prune must run on a fresh claim");
  assert.equal(prune.where.key?.startsWith, "manualInteractionNotified:");
  const cutoff = prune.where.value?.lt;
  assert.ok(typeof cutoff === "string" && !Number.isNaN(Date.parse(cutoff)));

  // Same stable series, volatile payload fields changed → already claimed.
  const dup = await post(
    sonarrPOST,
    webhookReq("sonarr", {
      token: SONARR_SECRET,
      body: {
        eventType: "ManualInteractionRequired",
        series: { tvdbId: 42, tmdbId: 43, title: "Severance" },
        episodes: [{ seasonNumber: 1, episodeNumber: 5 }],
        downloadClient: "nzbget",
      },
    }),
  );
  assert.equal(dup.tasks.length, 0);

  // No usable tvdbId → the tmdbId fallback keys a DISTINCT claim.
  const tmdbKeyed = await post(
    sonarrPOST,
    webhookReq("sonarr", {
      token: SONARR_SECRET,
      body: {
        eventType: "ManualInteractionRequired",
        series: { tvdbId: 0, tmdbId: 43, title: "Severance" },
        downloadClient: "sab",
      },
    }),
  );
  assert.equal(tmdbKeyed.tasks.length, 1);
  const lastClaim = settingCreateManyCalls[settingCreateManyCalls.length - 1];
  assert.deepEqual(lastClaim.data.map((d) => d.key), ["manualInteractionNotified:sonarr::tmdb:43"]);
});

test("sonarr manual-interaction markers keep tvdb and tmdb ids apart: a Download whose tmdbId equals a parked series' tvdbId never clears that series' marker", async () => {
  // The two id spaces overlap. Untagged, series B (tmdbId 4242) clearing "its"
  // markers deleted the key of parked series A (tvdbId 4242), so A's next queue
  // tick alerted the admins again.
  const parked = await post(
    sonarrPOST,
    webhookReq("sonarr", {
      token: SONARR_SECRET,
      body: { eventType: "ManualInteractionRequired", series: { tvdbId: 4242, tmdbId: 9001, title: "Parked" }, downloadClient: "sab" },
    }),
  );
  assert.equal(parked.tasks.length, 1, "precondition: series A's marker was claimed");
  const parkedKey = "manualInteractionNotified:sonarr::tvdb:4242";
  assert.ok(settings.has(parkedKey));

  configureSonarr("");
  scriptSonarr({ series: () => completeSeries(31337, 4242) });
  const download = await post(
    sonarrPOST,
    webhookReq("sonarr", {
      token: SONARR_SECRET,
      body: { eventType: "Download", series: { tvdbId: 31337, tmdbId: 4242, title: "Other" } },
    }),
  );
  assert.equal(download.res.status, 200);
  await new Promise<void>((r) => setImmediate(r)); // the marker clear is fire-and-forget
  const cleared = settingDeleteManyCalls.flatMap((c) => c.where.key?.in ?? []);
  assert.deepEqual(
    cleared.sort(),
    ["manualInteractionNotified:sonarr::tmdb:4242", "manualInteractionNotified:sonarr::tvdb:31337"],
    "series B clears only its OWN markers, each tagged with its id type",
  );
  assert.ok(settings.has(parkedKey), "series A's marker survived another series' Download");
});

test("sonarr ManualInteractionRequired: no usable tvdbId/tmdbId ⇒ fail closed, no emit", async () => {
  agentRows.push(agentRow("arr.manual_interaction"));
  honourAgentUrl();
  const claimsBefore = settingCreateManyCalls.length;
  for (const series of [
    undefined,
    { title: "Unknown" },
    { tvdbId: 0, tmdbId: 0, title: "Unknown" },
    { tvdbId: 1.5, title: "Unknown" },
  ]) {
    const noId = await post(
      sonarrPOST,
      webhookReq("sonarr", {
        token: SONARR_SECRET,
        body: {
          eventType: "ManualInteractionRequired",
          ...(series ? { series } : {}),
          downloadClient: `sab-${String((series as { tvdbId?: number } | undefined)?.tvdbId ?? "none")}`,
        },
      }),
    );
    assert.equal(noId.tasks.length, 0, `no notify for series=${JSON.stringify(series)}`);
  }
  assert.equal(settingCreateManyCalls.length, claimsBefore, "no stable id ⇒ no one-shot claim row");
  await waitForAgentPosts(1);
  assert.equal(agentPosts().length, 0, "fail-closed: no arr.manual_interaction emit without a stable id");
});

test("sonarr grab completion is scoped to WHAT the Download delivered: an S03E02 import never claims an S01E05 EPISODE grab or an S01 SEASON grab, FULL matches any", async () => {
  configureSonarr("");
  // Still-incomplete series: the request flip is skipped (guardrail 14a) but the
  // grab block runs — exactly the mid-import state where per-episode events
  // for OTHER episodes arrive before the grabbed release does.
  // Sonarr's files: S03E02 and S01E05 both landed after the grabs were fired.
  scriptSonarr({
    series: () => [{ id: 41, tvdbId: 777, tmdbId: 888, status: "continuing", seasons: [season(1, 3, 10), season(3, 2, 10)] }],
    episodeFiles: [
      { id: 410, seriesId: 41, seasonNumber: 3, dateAdded: FILE_AFTER_GRAB },
      { id: 411, seriesId: 41, seasonNumber: 1, dateAdded: FILE_AFTER_GRAB },
    ],
    episodeRows: (url) => (url.searchParams.get("seasonNumber") === "1"
      ? [{ id: 1, seriesId: 41, seasonNumber: 1, episodeNumber: 5, episodeFileId: 411 }]
      : []),
  });
  const episodeGrab = seedGrab({ tmdbId: 888, tvdbId: 777, mediaType: "TV", scope: "EPISODE", seasonNumber: 1, episodeNumber: 5 });
  const seasonGrab = seedGrab({ tmdbId: 888, tvdbId: 777, mediaType: "TV", scope: "SEASON", seasonNumber: 1 });
  const fullGrab = seedGrab({ tmdbId: 888, tvdbId: 777, mediaType: "TV", scope: "FULL" });

  const other = await post(
    sonarrPOST,
    webhookReq("sonarr", {
      token: SONARR_SECRET,
      body: { eventType: "Download", series: { tvdbId: 777, tmdbId: 888, title: "Frieren" }, episodes: [{ seasonNumber: 3, episodeNumber: 2 }] },
    }),
  );
  assert.equal(other.res.status, 200);
  assert.equal(episodeGrab.notifiedAt, null, "S03E02 must not claim the S01E05 EPISODE grab");
  assert.equal(seasonGrab.notifiedAt, null, "S03E02 must not claim the S01 SEASON grab");
  assert.ok(fullGrab.notifiedAt instanceof Date, "a FULL grab is claimed by any delivery");
  assert.equal(grabUpdateManyCalls.length, 1, "exactly one CAS — the filter runs BEFORE the claim, never a claim-then-reset");
  assert.deepEqual(grabUpdateManyCalls[0].where, { id: fullGrab.id, notifiedAt: null });

  const matching = await post(
    sonarrPOST,
    webhookReq("sonarr", {
      token: SONARR_SECRET,
      body: { eventType: "Download", series: { tvdbId: 777, tmdbId: 888, title: "Frieren" }, episodes: [{ seasonNumber: 1, episodeNumber: 5 }] },
    }),
  );
  assert.equal(matching.res.status, 200);
  // Re-read through the table: TS narrowed the locals to `null` after the
  // equal(…, null) asserts above.
  const after = (id: string) => grabs.find((g) => g.id === id)?.notifiedAt ?? null;
  assert.ok(after(episodeGrab.id) instanceof Date, "the matching S01E05 delivery claims the EPISODE grab");
  assert.ok(after(seasonGrab.id) instanceof Date, "an S01 episode claims the S01 SEASON grab");
  assert.equal(grabUpdateManyCalls.length, 3);
});

test("sonarr issue-grab: a failed web push keeps notifiedAt set and does not re-emit arr.grab_completed", async () => {
  configureSonarr("");
  scriptSonarr({
    series: () => [{ id: 41, tvdbId: 777, tmdbId: 888, status: "continuing", seasons: [season(1, 3, 10)] }],
    episodeFiles: [{ id: 410, seriesId: 41, seasonNumber: 1, dateAdded: FILE_AFTER_GRAB }],
  });
  honourAgentUrl();
  const grab = seedGrab({ tmdbId: 888, tvdbId: 777, mediaType: "TV", scope: "FULL" });
  agentRows.push(agentRow("arr.grab_completed"));
  seedFailedIosPush(grab.triggeredById);

  const first = await post(
    sonarrPOST,
    webhookReq("sonarr", {
      token: SONARR_SECRET,
      body: {
        eventType: "Download",
        series: { tvdbId: 777, tmdbId: 888, title: "Frieren" },
        episodes: [{ seasonNumber: 1, episodeNumber: 3 }],
        downloadId: "dl-1",
      },
    }),
  );
  assert.equal(first.res.status, 200);
  await waitForAgentPosts(1);
  assert.deepEqual(agentPosts().map((p) => p.event), ["arr.grab_completed"]);
  assert.ok(grab.notifiedAt instanceof Date, "the emit claim stays set after a failed push");
  assert.deepEqual([...outboxRows.keys()], [grabPushKey(grab.id)], "the push the claim queued is still owed");
  assert.ok(warns.some((w) => w.includes("grab notification failed, will retry push")));
  assert.equal(grabUpdateManyCalls.length, 1, "exactly one CAS — failed push must not unclaim");

  const second = await post(
    sonarrPOST,
    webhookReq("sonarr", {
      token: SONARR_SECRET,
      body: {
        eventType: "Download",
        series: { tvdbId: 777, tmdbId: 888, title: "Frieren" },
        episodes: [{ seasonNumber: 1, episodeNumber: 3 }],
        downloadId: "dl-2",
      },
    }),
  );
  assert.equal(second.res.status, 200);
  await waitForAgentPosts(2);
  assert.equal(agentPosts().length, 1, "ntfy/Gotify/NotificationAgent fire once per grab, not once per push retry");
  assert.ok(grab.notifiedAt instanceof Date);
  assert.equal(grabUpdateManyCalls.length, 1, "the second delivery must not re-CAS notifiedAt");
  assert.deepEqual([...outboxRows.keys()], [grabPushKey(grab.id)], "the queued push is untouched");
});

test("sonarr issue-grab: the claim needs Sonarr's own file in the grab's scope, newer than the grab — per episode, per season, per series", async () => {
  configureSonarr("");
  const episodeGrab = seedGrab({ tmdbId: 888, tvdbId: 777, mediaType: "TV", scope: "EPISODE", seasonNumber: 1, episodeNumber: 5 });
  const seasonGrab = seedGrab({ tmdbId: 888, tvdbId: 777, mediaType: "TV", scope: "SEASON", seasonNumber: 2 });
  const fullGrab = seedGrab({ tmdbId: 888, tvdbId: 777, mediaType: "TV", scope: "FULL" });
  const script = (files: unknown, s1e5FileId: number | null) => scriptSonarr({
    series: () => [{ id: 41, tvdbId: 777, tmdbId: 888, status: "continuing", seasons: [season(1, 3, 10), season(2, 1, 10)] }],
    episodeFiles: files,
    episodeRows: () => [
      { id: 1, seriesId: 41, seasonNumber: 1, episodeNumber: 4, episodeFileId: 412 },
      { id: 2, seriesId: 41, seasonNumber: 1, episodeNumber: 5, episodeFileId: s1e5FileId },
    ],
  });
  // A delivery naming every scope, so only Sonarr's files decide.
  let n = 0;
  const deliver = async () => {
    const { res } = await post(sonarrPOST, webhookReq("sonarr", {
      token: SONARR_SECRET,
      body: { eventType: "Download", series: { tvdbId: 777, tmdbId: 888 }, episodes: [{ seasonNumber: 1, episodeNumber: 5 }, { seasonNumber: 2, episodeNumber: 1 }], downloadId: `d${n++}` },
    }));
    assert.equal(res.status, 200);
  };
  const claimed = () => grabs.filter((g) => g.notifiedAt !== null).map((g) => g.id);

  // Every file predates the grabs: a forged or premature Download claims nothing.
  script([
    { id: 411, seriesId: 41, seasonNumber: 1, dateAdded: FILE_BEFORE_GRAB },
    { id: 412, seriesId: 41, seasonNumber: 1, dateAdded: FILE_BEFORE_GRAB },
    { id: 420, seriesId: 41, seasonNumber: 2, dateAdded: FILE_BEFORE_GRAB },
  ], 411);
  await deliver();
  assert.deepEqual(claimed(), []);
  assert.equal(grabUpdateManyCalls.length, 0);

  // A NEIGHBOUR episode of season 1 (S01E04) was replaced: the series has a new
  // file (FULL), but S01E05's file is still the old one and season 2 has none new.
  script([
    { id: 411, seriesId: 41, seasonNumber: 1, dateAdded: FILE_BEFORE_GRAB },
    { id: 412, seriesId: 41, seasonNumber: 1, dateAdded: FILE_AFTER_GRAB },
    { id: 420, seriesId: 41, seasonNumber: 2, dateAdded: FILE_BEFORE_GRAB },
    { id: 999, seriesId: 55, seasonNumber: 2, dateAdded: FILE_AFTER_GRAB },
  ], 411);
  await deliver();
  assert.deepEqual(claimed(), [fullGrab.id], "another episode's new file, or another series' row, confirms neither the EPISODE nor the SEASON grab");

  // S01E05 has no file at all (deleted, replacement still downloading).
  script([{ id: 420, seriesId: 41, seasonNumber: 2, dateAdded: FILE_BEFORE_GRAB }], null);
  await deliver();
  assert.deepEqual(claimed(), [fullGrab.id]);

  // The replacements landed.
  script([
    { id: 413, seriesId: 41, seasonNumber: 1, dateAdded: FILE_AFTER_GRAB },
    { id: 421, seriesId: 41, seasonNumber: 2, dateAdded: FILE_AFTER_GRAB },
  ], 413);
  await deliver();
  assert.deepEqual(claimed().sort(), [episodeGrab.id, seasonGrab.id, fullGrab.id].sort());
});

test("sonarr issue-grab: Sonarr unreachable claims nothing; a grab with no stored tvdbId is tied to the delivery's series only by Sonarr's own tmdbId", async () => {
  // Unreachable (the base harness refuses every fetch): the verdict defers, and so does the claim.
  configureSonarr("");
  const grab = seedGrab({ tmdbId: 888, tvdbId: 777, mediaType: "TV", scope: "FULL" });
  const down = await post(sonarrPOST, webhookReq("sonarr", { token: SONARR_SECRET, body: { eventType: "Download", series: { tvdbId: 777, tmdbId: 888 }, downloadId: "x" } }));
  assert.deepEqual(down.body, { ok: true, deferred: true, reason: "unverified" });
  assert.equal(grab.notifiedAt, null);
  assert.equal(grabUpdateManyCalls.length, 0);

  // A grab for ANOTHER title (tmdb 999, no stored tvdbId), reached by a payload
  // that pairs its tmdbId with a series Sonarr really holds and just imported
  // (tvdb 777). The library row names no tmdbId and the lookup resolves
  // nothing, so nothing ties 999 to 777: that series' fresh file is not this
  // grab's replacement.
  grabs.length = 0;
  const untied = seedGrab({ tmdbId: 999, tvdbId: null, mediaType: "TV", scope: "FULL" });
  const row = (tmdbId?: number) => [{ id: 41, tvdbId: 777, tmdbId, status: "continuing", seasons: [season(1, 10, 10)] }];
  scriptSonarr({ series: () => row(), lookup: () => [], episodeFiles: [{ id: 410, seriesId: 41, seasonNumber: 1, dateAdded: FILE_AFTER_GRAB }] });
  await post(sonarrPOST, webhookReq("sonarr", { token: SONARR_SECRET, body: { eventType: "Download", series: { tvdbId: 777, tmdbId: 999 }, downloadId: "y" } }));
  assert.equal(untied.notifiedAt, null);

  // Sonarr's own row naming the grab's tmdbId is the tie.
  scriptSonarr({ series: () => row(999), episodeFiles: [{ id: 410, seriesId: 41, seasonNumber: 1, dateAdded: FILE_AFTER_GRAB }] });
  await post(sonarrPOST, webhookReq("sonarr", { token: SONARR_SECRET, body: { eventType: "Download", series: { tvdbId: 777, tmdbId: 999 }, downloadId: "z" } }));
  assert.ok((grabs[0].notifiedAt as Date | null) instanceof Date);
});

test("sonarr Download whose tmdbId NOTHING vouched for (library row without a tmdbId, lookup resolving nothing): the flip goes by the tvdbId only — a request found by that tmdbId alone is left to the sync", async () => {
  // The forgery this closes: a series Sonarr really completed (tvdb 777)
  // paired with any other title's tmdbId (999).
  const otherTitle = seedRequest({ tmdbId: 999, tvdbId: null, mediaType: "TV", arrInstance: "" });
  const tied = seedRequest({ tmdbId: 888, tvdbId: 777, mediaType: "TV", arrInstance: "" });
  configureSonarr("");
  scriptSonarr({ series: (url) => (url.searchParams.get("tvdbId") === "777" ? completeSeries(777) : []), lookup: () => [] });

  const { body } = await post(
    sonarrPOST,
    webhookReq("sonarr", { token: SONARR_SECRET, body: { eventType: "Download", series: { tvdbId: 777, tmdbId: 999, title: "Paired" } } }),
  );
  assert.deepEqual(body, { ok: true, marked: 1 });
  assert.equal(otherTitle.status, "APPROVED", "an unconfirmed payload tmdbId must never find a request");
  assert.equal(otherTitle.tvdbId, null, "and never stamps its tvdbId on one");
  assert.equal(tied.status, "AVAILABLE", "the request this instance's Sonarr tied to the tvdbId still flips");
  assert.ok(!sonarrWantedDeletes.some((d) => d.tmdbId === 999), "no cache row is keyed on the unconfirmed tmdbId");
  assert.ok(!sonarrAvailableCreates.some((d) => d.tmdbId === 999));

  // The lookup resolving the tmdbId to this tvdbId is the confirmation: then it flips by tmdbId.
  const lagging = seedRequest({ tmdbId: 4242, tvdbId: null, mediaType: "TV", arrInstance: "" });
  scriptSonarr({ series: (url) => (url.searchParams.get("tvdbId") === "778" ? completeSeries(778) : []), lookup: () => [{ tmdbId: 4242, tvdbId: 778 }] });
  const confirmed = await post(
    sonarrPOST,
    webhookReq("sonarr", { token: SONARR_SECRET, body: { eventType: "Download", series: { tvdbId: 778, tmdbId: 4242, title: "Confirmed" } } }),
  );
  assert.deepEqual(confirmed.body, { ok: true, marked: 1 });
  assert.equal(lagging.status, "AVAILABLE");
  assert.equal(lagging.tvdbId, 778);
});

test("sonarr: non-Download events and a Download without series are acknowledged skips with no writes", async () => {
  seedRequest({ tmdbId: 888, tvdbId: 777, mediaType: "TV" });
  const grab = await post(
    sonarrPOST,
    webhookReq("sonarr", {
      token: SONARR_SECRET,
      body: { eventType: "Grab", series: { tvdbId: 777, tmdbId: 888, title: "Frieren" } },
    }),
  );
  assert.equal(grab.res.status, 200);
  assert.deepEqual(grab.body, { ok: true, skipped: true });

  const noSeries = await post(
    sonarrPOST,
    webhookReq("sonarr", { token: SONARR_SECRET, body: { eventType: "Download" } }),
  );
  assert.deepEqual(noSeries.body, { ok: true, skipped: true });

  assert.equal(requests[0].status, "APPROVED");
  assert.equal(requestUpdateManyCalls.length, 0);
  assert.equal(sonarrWantedDeletes.length, 0);
});

// ── Sonarr SeriesDelete: the cache follows SONARR, never the payload ────────
//
// The eviction is keyed on a tmdbId, and the secret alone doesn't prove the
// delete happened (the Download path's reasoning). Both rows go only when
// Sonarr reports the series ABSENT, checked so it covers the tmdbId being
// evicted: through the payload tvdbId only when a request on this instance
// stores BOTH ids (Sonarr-sourced — its tvdbId comes from Sonarr's own
// answers), else through Sonarr's lookup of the tmdbId. The tvdb→tmdb cache
// and TMDB's cross-reference never vouch: they are user-edited data (14a).

test("sonarr SeriesDelete with no request tying the pair: the payload tmdbId is checked through Sonarr's lookup, and both rows go once it's absent", async () => {
  configureSonarr("");
  scriptSonarr({ series: () => [] });
  const { res, body } = await post(
    sonarrPOST,
    webhookReq("sonarr", { token: SONARR_SECRET, body: { eventType: "SeriesDelete", series: { tvdbId: 777, tmdbId: 888, title: "Frieren" } } }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(body, { ok: true, evicted: true });
  assert.deepEqual(sonarrWantedDeletes, [{ tmdbId: 888, arrInstance: "" }]);
  assert.deepEqual(sonarrAvailableDeletes, [{ tmdbId: 888, arrInstance: "" }]);
  assert.ok(executeRawCalls.some((q) => q.includes("pg_advisory_xact_lock(1001, 2)")));
  assert.deepEqual(
    fetchCalls.map((c) => c.url),
    [`${SONARR_DEFAULT_URL}/api/v3/series/lookup?term=tmdb:888`, `${SONARR_DEFAULT_URL}/api/v3/series?tvdbId=777`],
  );
});

test("sonarr SeriesDelete forged: an absent tvdbId beside the tmdbId of a series Sonarr still holds evicts nothing — unmapped, or a TMDB-poisoned mapping", async () => {
  configureSonarr("");
  // 4242 is in no library; tmdb 888 is series 777, which Sonarr still holds.
  scriptSonarr({ series: (url) => (url.searchParams.get("tvdbId") === "777" ? completeSeries(777, 888) : []) });
  const sonarrWarns = () => warns.filter((w) => w.startsWith("[webhook/sonarr]"));
  const { res, body } = await post(
    sonarrPOST,
    webhookReq("sonarr", { token: SONARR_SECRET, body: { eventType: "SeriesDelete", series: { tvdbId: 4242, tmdbId: 888, title: "Frieren" } } }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(body, { ok: true, evicted: false, reason: "unconfirmed" });
  assert.equal(sonarrWantedDeletes.length, 0);
  assert.equal(sonarrAvailableDeletes.length, 0);
  assert.ok(!fetchCalls.some((c) => c.url.includes("tvdbId=4242")), "an untied tvdbId says nothing about tmdb 888");
  // The lookup may simply have landed on another series: no forgery warning.
  assert.deepEqual(sonarrWarns(), []);

  // TMDB poisoned: someone edited show 888's TVDB id to 4242, so the
  // tvdb→tmdb cache (filled from TMDB) maps 4242 → 888. No request ties them,
  // so the pair still goes through 888's own lookup — which says held.
  replayRows.clear();
  fetchCalls.length = 0;
  tmdbCacheRows.set("tvdb-to-tmdb:4242", { tmdbId: 888 });
  const poisoned = await post(
    sonarrPOST,
    webhookReq("sonarr", { token: SONARR_SECRET, body: { eventType: "SeriesDelete", series: { tvdbId: 4242, tmdbId: 888, title: "Frieren" } } }),
  );
  assert.deepEqual(poisoned.body, { ok: true, evicted: false, reason: "unconfirmed" });
  assert.ok(!fetchCalls.some((c) => c.url.includes("tvdbId=4242")), "a TMDB-sourced mapping never lets the tvdbId stand in");
  assert.equal(sonarrWantedDeletes.length + sonarrAvailableDeletes.length, 0);
  // Same with only the tvdbId: the poisoned mapping names 888, and 888 is confirmed through its own lookup.
  replayRows.clear();
  const poisonedTvdbOnly = await post(
    sonarrPOST,
    webhookReq("sonarr", { token: SONARR_SECRET, body: { eventType: "SeriesDelete", series: { tvdbId: 4242, title: "Frieren" } } }),
  );
  assert.deepEqual(poisonedTvdbOnly.body, { ok: true, evicted: false, reason: "unconfirmed" });
  assert.equal(sonarrWantedDeletes.length + sonarrAvailableDeletes.length, 0);
  assert.deepEqual(sonarrWarns(), []);

  // A request-tied pair whose series Sonarr still holds (incomplete is still
  // held): checked by tvdbId with no lookup, refused, and THIS one is logged.
  replayRows.clear();
  fetchCalls.length = 0;
  seedRequest({ tmdbId: 888, tvdbId: 777, mediaType: "TV" });
  scriptSonarr({ series: () => [{ tvdbId: 777, tmdbId: 888, status: "continuing", seasons: [season(1, 3, 10)] }] });
  const incomplete = await post(
    sonarrPOST,
    webhookReq("sonarr", { token: SONARR_SECRET, body: { eventType: "SeriesDelete", series: { tvdbId: 777, tmdbId: 888, title: "Frieren" } } }),
  );
  assert.deepEqual(incomplete.body, { ok: true, evicted: false, reason: "not_deleted" });
  assert.deepEqual(fetchCalls.map((c) => c.url), [`${SONARR_DEFAULT_URL}/api/v3/series?tvdbId=777`]);
  assert.equal(sonarrWantedDeletes.length + sonarrAvailableDeletes.length, 0);
  assert.ok(sonarrWarns().some((w) => w.startsWith("[webhook/sonarr] SeriesDelete for tmdbId=") && w.includes("not confirmed by Sonarr") && w.endsWith(" 888")));

  // That request ties 888 to 777 — not to 4242: the forged pair is still untied.
  replayRows.clear();
  fetchCalls.length = 0;
  const forgedBesideRequest = await post(
    sonarrPOST,
    webhookReq("sonarr", { token: SONARR_SECRET, body: { eventType: "SeriesDelete", series: { tvdbId: 4242, tmdbId: 888, title: "Frieren" } } }),
  );
  assert.deepEqual(forgedBesideRequest.body, { ok: true, evicted: false, reason: "unconfirmed" });
  assert.ok(!fetchCalls.some((c) => c.url.includes("tvdbId=4242")));
  assert.equal(sonarrWantedDeletes.length + sonarrAvailableDeletes.length, 0);
});

test("sonarr SeriesDelete genuine v4 (both ids) with Sonarr's tmdb lookup LAGGING: evicted only when a request on THIS instance ties the pair — never by the cache", async () => {
  configureSonarr("");
  scriptSonarr({ series: () => [], lookup: () => [] });
  const deliver = (series: Record<string, unknown>) => {
    replayRows.clear();
    fetchCalls.length = 0;
    return post(sonarrPOST, webhookReq("sonarr", { token: SONARR_SECRET, body: { eventType: "SeriesDelete", series } }));
  };

  // Nothing ties the pair: the lookup is the only witness, and it knows nothing yet.
  assert.deepEqual((await deliver({ tvdbId: 777, tmdbId: 888, title: "Frieren" })).body, { ok: true, evicted: false, reason: "unverified" });
  // The tvdb→tmdb cache agreeing is not enough — it is filled from TMDB.
  tmdbCacheRows.set("tvdb-to-tmdb:777", { tmdbId: 888 });
  assert.deepEqual((await deliver({ tvdbId: 777, tmdbId: 888, title: "Frieren" })).body, { ok: true, evicted: false, reason: "unverified" });
  // A request storing both ids, but on ANOTHER instance, doesn't tie them here.
  seedRequest({ tmdbId: 888, tvdbId: 777, mediaType: "TV", arrInstance: "anime" });
  assert.deepEqual((await deliver({ tvdbId: 777, tmdbId: 888, title: "Frieren" })).body, { ok: true, evicted: false, reason: "unverified" });
  assert.equal(sonarrWantedDeletes.length + sonarrAvailableDeletes.length, 0);

  // A request on this instance that stored both ids ties them: checked by tvdbId, no lookup.
  seedRequest({ tmdbId: 999, tvdbId: 5555, mediaType: "TV" });
  const tied = await deliver({ tvdbId: 5555, tmdbId: 999, title: "Other" });
  assert.deepEqual(tied.body, { ok: true, evicted: true });
  assert.deepEqual(fetchCalls.map((c) => c.url), [`${SONARR_DEFAULT_URL}/api/v3/series?tvdbId=5555`], "no lookup on the tied path");
  assert.deepEqual(sonarrWantedDeletes, [{ tmdbId: 999, arrInstance: "" }]);
  assert.deepEqual(sonarrAvailableDeletes, [{ tmdbId: 999, arrInstance: "" }]);
});

test("sonarr SeriesDelete unverifiable (Sonarr 503, or the instance not configured): no optimistic eviction", async () => {
  configureSonarr("");
  fetchHandler = () => new Response(JSON.stringify({ message: "Service Unavailable" }), { status: 503, headers: { "content-type": "application/json" } });
  const down = await post(
    sonarrPOST,
    webhookReq("sonarr", { token: SONARR_SECRET, body: { eventType: "SeriesDelete", series: { tvdbId: 777, tmdbId: 888, title: "Frieren" } } }),
  );
  assert.equal(down.res.status, 200);
  assert.deepEqual(down.body, { ok: true, evicted: false, reason: "unverified" });

  // The anime instance has a secret but no connection: nothing to ask.
  fetchCalls.length = 0;
  const unconfigured = await post(
    sonarrPOST,
    webhookReq("sonarr", { token: SONARR_ANIME_SECRET, body: { eventType: "SeriesDelete", series: { tvdbId: 777, tmdbId: 888, title: "Frieren" } } }),
  );
  assert.deepEqual(unconfigured.body, { ok: true, evicted: false, reason: "unverified" });
  assert.equal(fetchCalls.length, 0);
  assert.equal(sonarrWantedDeletes.length + sonarrAvailableDeletes.length, 0);
});

test("sonarr SeriesDelete with only a tvdbId: the mapped tmdbId is a CANDIDATE — confirmed through its own lookup, or by the tvdbId when a request ties them", async () => {
  configureSonarr("");
  tmdbCacheRows.set("tvdb-to-tmdb:777", { tmdbId: 888 });
  scriptSonarr({ series: () => [] });
  const gone = await post(
    sonarrPOST,
    webhookReq("sonarr", { token: SONARR_SECRET, body: { eventType: "SeriesDelete", series: { tvdbId: 777, title: "Frieren" } } }),
  );
  assert.deepEqual(gone.body, { ok: true, evicted: true });
  assert.deepEqual(sonarrWantedDeletes, [{ tmdbId: 888, arrInstance: "" }]);
  assert.deepEqual(sonarrAvailableDeletes, [{ tmdbId: 888, arrInstance: "" }]);
  assert.deepEqual(
    fetchCalls.map((c) => c.url),
    [`${SONARR_DEFAULT_URL}/api/v3/series/lookup?term=tmdb:888`, `${SONARR_DEFAULT_URL}/api/v3/series?tvdbId=777`],
    "no request ties 777 to 888, so 888 is confirmed through its own lookup",
  );

  sonarrWantedDeletes.length = 0;
  sonarrAvailableDeletes.length = 0;
  replayRows.clear();
  scriptSonarr({ series: () => completeSeries(777, 888) });
  const held = await post(
    sonarrPOST,
    webhookReq("sonarr", { token: SONARR_SECRET, body: { eventType: "SeriesDelete", series: { tvdbId: 777, title: "Frieren" } } }),
  );
  assert.deepEqual(held.body, { ok: true, evicted: false, reason: "unconfirmed" });
  assert.equal(sonarrWantedDeletes.length + sonarrAvailableDeletes.length, 0);

  // A request ties them: the tvdbId alone answers, no lookup.
  replayRows.clear();
  fetchCalls.length = 0;
  seedRequest({ tmdbId: 888, tvdbId: 777, mediaType: "TV" });
  scriptSonarr({ series: () => [], lookup: () => [] });
  const tied = await post(
    sonarrPOST,
    webhookReq("sonarr", { token: SONARR_SECRET, body: { eventType: "SeriesDelete", series: { tvdbId: 777, title: "Frieren" } } }),
  );
  assert.deepEqual(tied.body, { ok: true, evicted: true });
  assert.deepEqual(fetchCalls.map((c) => c.url), [`${SONARR_DEFAULT_URL}/api/v3/series?tvdbId=777`]);
});

// ── Sonarr: guardrail 14a — "ready" means the series is COMPLETE ────────────
//
// Sonarr fires one Download event per EPISODE. Under the old rule a continuing
// series counted as downloaded with any single file, so the first event of a
// 24-episode season pack flipped the request AVAILABLE and told the requester
// it was ready to watch; the claim burned and nothing announced the real
// completion. These pin the new contract end-to-end through the real
// isSeriesDownloadedInSonarr against scripted /api/v3 payloads.

test("sonarr 14a: an in-progress import (3/10 aired episodes) does NOT flip, answers {skipped, reason:incomplete} with the counts, still schedules the library scan, and logs nothing", async () => {
  const row = seedRequest({ tmdbId: 888, tvdbId: 777, mediaType: "TV", arrInstance: "" });
  configureSonarr("");
  scriptSonarr({
    series: () => [{ tvdbId: 777, tmdbId: 888, status: "continuing", seasons: [season(1, 3, 10)] }],
  });

  const { res, body, tasks } = await post(
    sonarrPOST,
    webhookReq("sonarr", {
      token: SONARR_SECRET,
      body: { eventType: "Download", series: { tvdbId: 777, tmdbId: 888, title: "Frieren" }, episodes: [{ seasonNumber: 1, episodeNumber: 3 }] },
    }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(body, { ok: true, skipped: true, reason: "incomplete", episodeFileCount: 3, episodeCount: 10 });

  assert.equal(row.status, "APPROVED", "a request must not go AVAILABLE off a partial season");
  assert.equal(row.availableAt, null);
  assert.equal(requestUpdateManyCalls.length, 0, "no status write at all");
  assert.equal(sonarrWantedDeletes.length, 0, "the wanted row stays — the series IS still wanted");
  // The episode landed, so the library scan is still scheduled: Plex/Jellyfin
  // should show the new episode even while the request waits.
  assert.equal(tasks.length, 1, "the deferred library-scan task must be scheduled on the incomplete path");
  // Silent by design (guardrail 7): this is the state of every event but the last.
  assert.ok(!warns.some((w) => w.includes("[webhook/sonarr]")), `unexpected webhook warning: ${warns.join(" | ")}`);
});

test("sonarr 14a: specials are EXCLUDED — a season-0 gap never holds a complete series back, and the series-level block Sonarr ships (which sums season 0) is ignored", async () => {
  const row = seedRequest({ tmdbId: 888, tvdbId: 777, mediaType: "TV", arrInstance: "" });
  configureSonarr("");
  scriptSonarr({
    series: () => [{
      tvdbId: 777, tmdbId: 888, status: "ended",
      // What Sonarr really sends: the series aggregate includes the six missing specials.
      statistics: { episodeFileCount: 20, episodeCount: 26 },
      seasons: [season(0, 0, 6), season(1, 10, 10), season(2, 10, 10)],
    }],
  });

  const { body } = await post(
    sonarrPOST,
    webhookReq("sonarr", { token: SONARR_SECRET, body: { eventType: "Download", series: { tvdbId: 777, tmdbId: 888, title: "Frieren" } } }),
  );
  assert.deepEqual(body, { ok: true, marked: 1 });
  assert.equal(row.status, "AVAILABLE");
});

test("sonarr 14a: a COMPLETE continuing series flips — completeness is about aired episodes, not series status", async () => {
  const row = seedRequest({ tmdbId: 888, tvdbId: 777, mediaType: "TV", arrInstance: "" });
  configureSonarr("");
  scriptSonarr({
    // Season 3 has aired 4 of a planned 12; all 4 are on disk. Sonarr's
    // per-season episodeCount already excludes the unaired 8.
    series: () => [{ tvdbId: 777, tmdbId: 888, status: "continuing", seasons: [season(1, 10, 10), season(2, 10, 10), season(3, 4, 4)] }],
  });

  const { body } = await post(
    sonarrPOST,
    webhookReq("sonarr", { token: SONARR_SECRET, body: { eventType: "Download", series: { tvdbId: 777, tmdbId: 888, title: "Frieren" } } }),
  );
  assert.deepEqual(body, { ok: true, marked: 1 });
  assert.equal(row.status, "AVAILABLE");
});

test("sonarr forgery rejection: Sonarr reports the series ABSENT → flip refused with a warning naming the reason; no scan scheduled", async () => {
  const row = seedRequest({ tmdbId: 888, tvdbId: 777, mediaType: "TV", arrInstance: "" });
  configureSonarr("");
  scriptSonarr({ series: () => [] });

  const { body, tasks } = await post(
    sonarrPOST,
    webhookReq("sonarr", { token: SONARR_SECRET, body: { eventType: "Download", series: { tvdbId: 777, tmdbId: 888, title: "Forged" } } }),
  );
  assert.deepEqual(body, { ok: true, skipped: true, reason: "not_downloaded" });
  assert.equal(row.status, "APPROVED");
  assert.equal(tasks.length, 0, "a disowned event must not trigger a library scan either");
  // The harness joins console.warn args without %s substitution, so the reason
  // arrives as a trailing argument rather than inside the parentheses.
  assert.ok(warns.some((w) => w.includes("not confirmed downloaded in Sonarr") && w.endsWith("absent")), warns.join(" | "));
});

test("sonarr ids-disagree: Sonarr's library row for the payload's tvdbId names a DIFFERENT tmdbId → refused (the forgery shape)", async () => {
  // The secret holder pairs a tvdbId Sonarr really downloaded (777, whose own row
  // says tmdbId 555) with another request's tmdbId (888).
  const row = seedRequest({ tmdbId: 888, tvdbId: 777, mediaType: "TV", arrInstance: "" });
  configureSonarr("");
  scriptSonarr({ series: () => completeSeries(777, 555) });

  const { body } = await post(
    sonarrPOST,
    webhookReq("sonarr", { token: SONARR_SECRET, body: { eventType: "Download", series: { tvdbId: 777, tmdbId: 888, title: "Paired" } } }),
  );
  assert.deepEqual(body, { ok: true, skipped: true, reason: "not_downloaded" });
  assert.equal(row.status, "APPROVED");
  assert.ok(warns.some((w) => w.includes("payload ids disagree") && w.includes("in Sonarr's library")), warns.join(" | "));
  assert.ok(warns.some((w) => w.includes("not confirmed downloaded in Sonarr") && w.endsWith("ids-disagree")), warns.join(" | "));
  assert.ok(!fetchCalls.some((c) => c.url.includes("/series/lookup")), "the library row decided it — no lookup");
});

test("sonarr ids-disagree (Sonarr v3 / unmapped row): the library row has no tmdbId, so the lookup decides — a row naming another tvdbId is refused", async () => {
  const row = seedRequest({ tmdbId: 888, tvdbId: 777, mediaType: "TV", arrInstance: "" });
  configureSonarr("");
  scriptSonarr({
    lookup: () => [{ tmdbId: 888, tvdbId: 99999 }], // Sonarr says tmdb 888 IS tvdb 99999, not the payload's 777
    series: () => completeSeries(777), // no tmdbId on the row: v3, or a series Sonarr never mapped
  });

  const { body } = await post(
    sonarrPOST,
    webhookReq("sonarr", { token: SONARR_SECRET, body: { eventType: "Download", series: { tvdbId: 777, tmdbId: 888, title: "Paired" } } }),
  );
  assert.deepEqual(body, { ok: true, skipped: true, reason: "not_downloaded" });
  assert.equal(row.status, "APPROVED");
  assert.ok(warns.some((w) => w.includes("payload ids disagree")));
  assert.ok(warns.some((w) => w.includes("not confirmed downloaded in Sonarr") && w.endsWith("ids-disagree")), warns.join(" | "));
});

test("sonarr lone-row regression: a degraded lookup answering ONE row for a DIFFERENT title is ignored, and the genuine event flips on the payload's tvdbId", async () => {
  // Observed live: `term=tmdb:84503` came back as a single row whose tvdbId was
  // 84503 — a different show — and the ids-disagree guard then refused a real
  // Download for tvdbId 332335. pickSeriesByTmdbId must treat that row as no
  // answer, so the verify proceeds on the payload's own tvdbId. The library row
  // carries no tmdbId here, so the lookup is what decides — the path this guards.
  const row = seedRequest({ tmdbId: 84503, tvdbId: 332335, mediaType: "TV", arrInstance: "" });
  configureSonarr("");
  scriptSonarr({
    lookup: () => [{ tmdbId: 4321, tvdbId: 84503 }],
    series: (url) => (url.searchParams.get("tvdbId") === "332335" ? completeSeries(332335) : []),
  });

  const { body } = await post(
    sonarrPOST,
    webhookReq("sonarr", { token: SONARR_SECRET, body: { eventType: "Download", series: { tvdbId: 332335, tmdbId: 84503, title: "Real Show" } } }),
  );
  assert.deepEqual(body, { ok: true, marked: 1 });
  assert.equal(row.status, "AVAILABLE");
  assert.ok(!warns.some((w) => w.includes("payload ids disagree")), "a rejected lone row must not be reported as a disagreement");
  assert.ok(fetchCalls.some((c) => c.url.includes("tvdbId=332335")), "the library read used the payload's tvdbId");
  assert.ok(fetchCalls.some((c) => c.url.includes("/series/lookup")), "the lookup ran — this test covers the picker, not the library-row path");
});

test("sonarr 14a: an UNVERIFIABLE verdict (Sonarr 503) never flips optimistically — it defers, and the after() task re-verifies once the scan settles and flips then", async () => {
  const row = seedRequest({ tmdbId: 888, tvdbId: 777, mediaType: "TV", arrInstance: "" });
  configureSonarr("");
  // Sonarr 503s the library read on the FIRST verify (it does, under import
  // load), then answers complete on the re-check after the scan has settled.
  let seriesReads = 0;
  fetchHandler = (raw) => {
    const url = new URL(raw);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (url.pathname === "/api/v3/series/lookup") return json([{ tmdbId: 888, tvdbId: 777 }]);
    if (url.pathname === "/api/v3/series") {
      seriesReads++;
      return seriesReads === 1 ? json({ message: "Service Unavailable" }, 503) : json(completeSeries(777, 888));
    }
    if (url.pathname === "/api/v3/queue") return json({ records: [], totalRecords: 0 });
    throw new Error(`unexpected Sonarr fetch ${raw}`);
  };

  const { res, body, tasks } = await post(
    sonarrPOST,
    webhookReq("sonarr", { token: SONARR_SECRET, body: { eventType: "Download", series: { tvdbId: 777, tmdbId: 888, title: "Frieren" } } }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(body, { ok: true, deferred: true, reason: "unverified" });
  assert.equal(row.status, "APPROVED", "the old optimistic flip announced an incomplete series as ready off a transient 503");
  assert.equal(requestUpdateManyCalls.length, 0);
  assert.ok(warns.some((w) => w.includes("[arr] isSeriesDownloadedInSonarr failed:")));
  assert.equal(tasks.length, 1, "exactly one deferred task: the scan + re-verify");

  // Run the deferred task. scheduleLibraryScan arms a real 15s debounce timer,
  // so drive it with mock timers: enable BEFORE the task registers its
  // setTimeout, tick the debounce, then let the async chain drain (the scan's
  // queue read answers "empty" above, so no second timer is armed; with no
  // media server configured the scan itself is a no-op).
  const { mock } = await import("node:test");
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const running = runTasks(tasks);
    await drainMicrotasks();
    mock.timers.tick(15_000);
    await running;
  } finally {
    mock.timers.reset();
  }

  assert.equal(row.status, "AVAILABLE", "the re-verify confirmed completion and flipped the request from the after() task");
  assert.ok(row.availableAt instanceof Date);
  assert.equal(seriesReads, 2, "one 503'd verify, then exactly one re-check");
  assert.deepEqual(sonarrWantedDeletes, [{ tmdbId: 888, arrInstance: "" }], "the late flip evicts the wanted row like the synchronous one");
});

test("sonarr 14a: an unverifiable verdict whose re-check is STILL incomplete leaves the request to the periodic sync — no flip from the after() task either", async () => {
  const row = seedRequest({ tmdbId: 888, tvdbId: 777, mediaType: "TV", arrInstance: "" });
  configureSonarr("");
  let seriesReads = 0;
  fetchHandler = (raw) => {
    const url = new URL(raw);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (url.pathname === "/api/v3/series/lookup") return json([{ tmdbId: 888, tvdbId: 777 }]);
    if (url.pathname === "/api/v3/series") {
      seriesReads++;
      return seriesReads === 1
        ? json({ message: "Service Unavailable" }, 503)
        : json([{ tvdbId: 777, tmdbId: 888, status: "continuing", seasons: [season(1, 5, 10)] }]);
    }
    if (url.pathname === "/api/v3/queue") return json({ records: [], totalRecords: 0 });
    throw new Error(`unexpected Sonarr fetch ${raw}`);
  };

  const { body, tasks } = await post(
    sonarrPOST,
    webhookReq("sonarr", { token: SONARR_SECRET, body: { eventType: "Download", series: { tvdbId: 777, tmdbId: 888, title: "Frieren" } } }),
  );
  assert.deepEqual(body, { ok: true, deferred: true, reason: "unverified" });

  const { mock } = await import("node:test");
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const running = runTasks(tasks);
    await drainMicrotasks();
    mock.timers.tick(15_000);
    await running;
  } finally {
    mock.timers.reset();
  }

  assert.equal(row.status, "APPROVED");
  assert.equal(requestUpdateManyCalls.length, 0);
  assert.equal(seriesReads, 2, "exactly one re-check, never a retry loop");
});
