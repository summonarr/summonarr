// Unit tests for the request-notification fan-out hub (src/lib/request-notifications.ts)
// — the module every AVAILABLE/APPROVED/DECLINED transition routes through. The
// channel internals are owned elsewhere (tests/discord-notify.test.mts,
// tests/notify-available.test.mts for the CAS statement itself,
// tests/notification-data.test.mts for row shaping, tests/in-app-notify.test.mts
// for the single-row writer); what THIS file pins is the hub's own wiring:
//   - notifyAvailablePerServer's per-server split: a requester bound to a media
//     server is notified only when THAT server has the item, with the documented
//     fallbacks when a server isn't configured (and an unknown mediaServer value
//     never notifies). No match ⇒ a complete no-op — zero CAS statements, zero
//     writes, zero channel reads;
//   - the hub claims through claimAvailableNotificationWinners with
//     requireStatusAvailable (the statement carries the notifiedAvailable CAS
//     predicate AND the status='AVAILABLE' guard, and never flips status), and
//     ONLY claimed winners reach any channel — a CAS loser appears in no
//     recipient query, no inbox row, no email;
//   - writeAvailableInAppNotifications: one createMany with skipDuplicates and
//     buildNotificationData-shaped rows per winner; failures are swallowed into
//     a scoped log so an inbox blip can't sink the sync run;
//   - notifyUsersRequestsAvailableEmail: one deduped pref query, then per-winner
//     sends gated on emailOnAvailable and a deliverable address
//     (notificationEmail precedence, synthetic *.local skipped) — driven to the
//     real Resend wire via scripted fetch so recipient selection is observable;
//     a pref-fetch failure is isolated (logged, zero sends, no throw);
//   - pollAndNotifyAvailable: notifies immediately when no server is configured;
//     otherwise probes on the 30s cadence (mocked setTimeout) until satisfied,
//     coalesces identical pending sets into ONE in-flight poll (and cleans up so
//     a later identical set polls fresh), and gives up after 24 probes WITHOUT
//     burning the once-only CAS;
//   - notifyRequestStatusChange: returns void synchronously. APPROVED/DECLINED
//     take the batch fan-out (notifyRequestStatusChanges) with one target: ONE
//     owner read (the disabled-account gate, carrying the email opt-ins), the
//     batch Discord/push recipient queries, ONE inbox createMany regardless of
//     the user's prefs, and the email leg honouring emailOnApproved/
//     emailOnDeclined — no singular per-user channel read is left. AVAILABLE
//     takes its gate, then fanOutAvailableWinners;
//   - disabled accounts (guardrail 33): a deactivated requester gets nothing on
//     any channel, on both the single-request path and the batch CAS path.
//
// No DB, network, or DNS: prisma.setting/user/notification/pushSubscription are
// shadowed in-memory and $queryRaw captures the CAS statement
// (tests/_helpers.mts); globalThis.fetch is scripted (only the Resend hop
// responds; anything else throws); dns/promises.lookup is stubbed for the
// api.resend.com SSRF resolve; the feature-flag cache is invalidated per test.
// Channel identification piggybacks on each channel's distinctive prisma read
// (discord: notifyOnAvailable/discordId; push: pushOnAvailable/pushOn*; email:
// the pref selects) — recipients stay empty so no channel ever reaches its own
// wire except the deliberately-scripted Resend POST. Dynamic imports keep the
// stubs ahead of the module graph (plex.test pattern).
import { test, beforeEach, type TestContext } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";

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

// ── scripted fetch: only the Resend hop and the outbound agent are real ──────
type ResendPost = { auth: string | null; body: { from: string; to: string; subject: string; html: string } };
const resendPosts: ResendPost[] = [];
let resendStatus = 200; // what the scripted Resend answers
const fetchUrls: string[] = [];

// One outbound notification agent (notify-agents.ts) — a generic webhook on an
// RFC1918 literal, so safeFetchAdminConfigured admits it with no DNS. Its POST
// body is the observable for "which events left the hub, and with what
// request id/instance": the agent wire is the only place the emitted
// NotifyEvent's `request` block can be read back.
const AGENT_URL = "http://10.77.0.9:9/hook";
type AgentPost = { event: string; request: { id: string | null; instance: string } | null; media: { tmdbId: number | null; title: string } | null; text: string | null };
const agentPosts: AgentPost[] = [];

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  fetchUrls.push(url);
  if (url === "https://api.resend.com/emails") {
    if (resendStatus !== 200) {
      return new Response(JSON.stringify({ message: `resend ${resendStatus} (unit test)` }), {
        status: resendStatus,
        headers: { "content-type": "application/json" },
      });
    }
    resendPosts.push({
      auth: new Headers(init?.headers).get("authorization"),
      body: JSON.parse(String(init?.body)) as ResendPost["body"],
    });
    return new Response(JSON.stringify({ id: `email_${resendPosts.length}` }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  if (url === AGENT_URL) {
    agentPosts.push(JSON.parse(String(init?.body)) as AgentPost);
    return new Response(null, { status: 204 });
  }
  throw new Error(`unexpected fetch: ${url} — no channel other than Resend or the agent may reach the network`);
}) as typeof fetch;

// Dynamic imports so the stubs above genuinely precede the module-graph load.
const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel, shadowPrismaClientMethod } = await import("./_helpers.mts");
const { invalidateFeatureFlagCache } = await import("../src/lib/features.ts");
const {
  notifyAvailablePerServer,
  writeAvailableInAppNotifications,
  notifyUsersRequestsAvailableEmail,
  pollAndNotifyAvailable,
  notifyRequestStatusChange,
} = await import("../src/lib/request-notifications.ts");
const { invalidateAgentCache } = await import("../src/lib/notify-agents.ts");
const { drainOutbox, ANNOUNCEMENT_DRAIN_CONCURRENCY } = await import("../src/lib/outbox-drain.ts");
const { notifyRequestStatusChanges, deliverAvailableChannel, deliverDecisionChannel } = await import("../src/lib/request-notifications.ts");
const { AVAILABLE_CHANNELS, OUTBOX_MAX_ATTEMPTS, OUTBOX_LOCK_HEARTBEAT_MS, OUTBOX_LOCK_MINUTES } = await import("../src/lib/outbox.ts");

// ── prisma stubs ────────────────────────────────────────────────────────────
// One Setting map serves the feature-flag read AND every channel's config read
// (discord token, VAPID keys, EMAIL_KEYS) — the discord-notify.test pattern.
const settings = new Map<string, string>();
const settingFindManyKeys: string[][] = [];
shadowPrismaModel(prisma, "setting", {
  findMany: async (args: { where?: { key?: { in?: string[] } } }) => {
    const keys = args.where?.key?.in ?? [...settings.keys()];
    settingFindManyKeys.push([...keys]);
    return keys.filter((k) => settings.has(k)).map((k) => ({ key: k, value: settings.get(k)! }));
  },
  findUnique: async (args: { where: { key: string } }) => {
    const v = settings.get(args.where.key);
    return v === undefined ? null : { key: args.where.key, value: v };
  },
});

// user.findMany is dispatched on each channel's distinctive where-shape; the
// recorded args ARE the assertion surface for "which channel got which ids".
type FindManyArgs = { where: Record<string, unknown> & { id?: { in?: string[] } }; select?: Record<string, unknown> };
const discordAvailableQueries: FindManyArgs[] = [];
const pushAvailableQueries: FindManyArgs[] = [];
// The approved/declined fan-out's reads: its one owner read, then the batch
// Discord and push notifiers' recipient queries.
const activeOwnerReads: FindManyArgs[] = [];
const discordStatusQueries: FindManyArgs[] = [];
const pushStatusQueries: FindManyArgs[] = [];
const emailPrefQueries: FindManyArgs[] = [];
type EmailPrefRow = { id: string; email: string; notificationEmail: string | null; emailOnAvailable: boolean };
let emailPrefRows: EmailPrefRow[] = [];
let emailPrefImpl: (args: FindManyArgs) => Promise<EmailPrefRow[]> = async () => emailPrefRows;

type FindUniqueArgs = { where: { id: string }; select: Record<string, unknown> };
const discordUserReads: FindUniqueArgs[] = [];
const pushUserReads: FindUniqueArgs[] = [];
const emailUserReads: FindUniqueArgs[] = [];
let emailUserRow: Record<string, unknown> | null = null;
const activeGateReads: FindUniqueArgs[] = [];
let requesterDisabled = false;
const disabledRecipientQueries: FindManyArgs[] = [];
let disabledRequesterIds: string[] = [];

shadowPrismaModel(prisma, "user", {
  findMany: async (args: FindManyArgs) => {
    // The Discord and push batch notifiers carry their own deactivatedAt filter
    // too (belt-and-braces), so they are recognised by their opt-in first.
    if (args.where.notifyOnAvailable === true) {
      discordAvailableQueries.push(args);
      return []; // no linked Discord users — the channel stops before its wire
    }
    if (args.where.pushOnAvailable === true) {
      pushAvailableQueries.push(args);
      return []; // no push-eligible users — the channel stops before its wire
    }
    if (args.where.notifyOnApproved === true || args.where.notifyOnDeclined === true) {
      discordStatusQueries.push(args);
      return [];
    }
    if (args.where.pushOnApproved === true || args.where.pushOnDeclined === true) {
      pushStatusQueries.push(args);
      return [];
    }
    // notifyRequestStatusChanges' owner read: the disabled-account gate, which
    // also carries the email leg's address, opt-ins and language.
    if (args.where.deactivatedAt === null && args.select?.emailOnDeclined) {
      activeOwnerReads.push(args);
      const ids = args.where.id?.in ?? [];
      return requesterDisabled ? [] : ids.map((id) => ({ id, ...(emailUserRow ?? {}) }));
    }
    // claimAvailableNotificationWinners' disabled-recipient filter — the batch
    // chokepoint that drops removed users from all four channels at once. It
    // asks for exactly the disabled ids; an empty result means everyone is
    // active, which is what these fan-out tests assume unless stated otherwise.
    if (args.where.deactivatedAt !== undefined) {
      disabledRecipientQueries.push(args);
      return disabledRequesterIds.map((id) => ({ id }));
    }
    emailPrefQueries.push(args);
    return emailPrefImpl(args);
  },
  findUnique: async (args: FindUniqueArgs) => {
    // The manual "mark available" gate: one lookup that decides whether ANY
    // channel runs for this requester (account removal disables rather than
    // scrubs, so the row keeps a live email + push subscriptions). discord-notify's
    // notifyUser also selects deactivatedAt (guardrail 33 at the single-user
    // chokepoint), so recognise ITS read by discordId first.
    if (args.select.discordId) {
      discordUserReads.push(args);
      return null; // unlinked — discord stops after recipient resolution
    }
    if (args.select.deactivatedAt) {
      activeGateReads.push(args);
      return { ...(emailUserRow ?? {}), deactivatedAt: requesterDisabled ? new Date("2026-07-01T00:00:00.000Z") : null };
    }
    // Any other per-user read is a singular channel path the hub no longer has.
    if (args.select.pushOnApproved || args.select.pushOnDeclined) {
      pushUserReads.push(args);
      return null;
    }
    emailUserReads.push(args);
    return emailUserRow;
  },
});

const notifCreates: Array<{ data: Record<string, unknown> }> = [];
const createManyCalls: Array<{ data: Array<Record<string, unknown>>; skipDuplicates?: boolean }> = [];
let createManyImpl: (args: { data: Array<Record<string, unknown>> }) => Promise<unknown> = async (args) => ({
  count: args.data.length,
});
// A test that measures how many inbox writes run at once slows each one down.
let notifCreateDelayMs = 0;
let notifInFlight = 0;
let notifMaxInFlight = 0;
shadowPrismaModel(prisma, "notification", {
  create: async (args: { data: Record<string, unknown> }) => {
    notifInFlight++;
    notifMaxInFlight = Math.max(notifMaxInFlight, notifInFlight);
    try {
      if (notifCreateDelayMs > 0) await new Promise((r) => setTimeout(r, notifCreateDelayMs));
      notifCreates.push(args);
      return args.data;
    } finally {
      notifInFlight--;
    }
  },
  createMany: async (args: { data: Array<Record<string, unknown>>; skipDuplicates?: boolean }) => {
    createManyCalls.push(args);
    return createManyImpl(args);
  },
});

shadowPrismaModel(prisma, "pushSubscription", { findMany: async () => [] });
// The outbox (outbox.ts): the fan-out settles each channel's rows by key, the
// drain drops rows by id. Both are deleteMany; the where shape tells them apart.
type OutboxDelete = { where: { dedupeKey?: { in: string[] }; id?: { in: string[] } } };
const outboxDeletes: OutboxDelete[] = [];
let outboxDeleteImpl: (args: OutboxDelete) => Promise<unknown> = async () => ({ count: 0 });
// A channel still sending renews its rows' lock (holdOutboxLock): updateMany.
type OutboxRenew = { where: { dedupeKey: { in: string[] } }; data: { lockedUntil: Date } };
const outboxRenewals: OutboxRenew[] = [];
shadowPrismaModel(prisma, "outbox", {
  deleteMany: async (args: OutboxDelete) => {
    outboxDeletes.push(args);
    return outboxDeleteImpl(args);
  },
  updateMany: async (args: OutboxRenew) => {
    outboxRenewals.push(args);
    return { count: args.where.dedupeKey.in.length };
  },
});
// The drain re-reads each owed request's status. null: every request exists
// and is AVAILABLE (the state a "now available" claim leaves it in).
let requestStatus: Record<string, string> | null = null;
// approvedAt / availableAt per request id (absent ⇒ null).
let requestDates: Record<string, { approvedAt?: Date; availableAt?: Date }> = {};
shadowPrismaModel(prisma, "mediaRequest", {
  findMany: async (args: { where: { id: { in: string[] } } }) =>
    args.where.id.in.flatMap((id) => {
      const status = requestStatus === null ? "AVAILABLE" : requestStatus[id];
      const dates = requestDates[id] ?? {};
      return status ? [{ id, status, approvedAt: dates.approvedAt ?? null, availableAt: dates.availableAt ?? null }] : [];
    }),
});
const settledKeys = () => outboxDeletes.flatMap((d) => d.where.dedupeKey?.in ?? []).sort();
const droppedIds = () => outboxDeletes.flatMap((d) => d.where.id?.in ?? []).sort();
// Outbound notification channels (notify-agents.ts): none unless a test seeds
// one with agentRow(). The feature flag defaults ON, so the agent list IS the
// gate — and notify-agents caches it for 30s, hence the invalidate in beforeEach.
type AgentRow = { id: string; kind: string; name: string; events: string[]; config: unknown; secret: string | null };
const agentRows: AgentRow[] = [];
function agentRow(...events: string[]): AgentRow {
  return { id: "agent-1", kind: "webhook", name: "Hook", events, config: { url: AGENT_URL, template: null, headerName: "Authorization" }, secret: null };
}
shadowPrismaModel(prisma, "notificationAgent", {
  findMany: async () => agentRows.map((a) => ({ ...a })),
  update: async () => ({ id: "agent-1" }), // recordOutcome bookkeeping
});

// The CAS claim (notify-available.ts) runs through $queryRaw; the captured
// Prisma.Sql exposes the statement + bind params. Default: every candidate wins.
type SqlLike = { sql: string; values: unknown[] };
const claims: SqlLike[] = [];
let claimImpl: (q: SqlLike) => Promise<{ id: string }[]> = async (q) => q.values.map((v) => ({ id: String(v) }));
shadowPrismaClientMethod(prisma, "$queryRaw", async (q: SqlLike) => {
  claims.push(q);
  return claimImpl(q);
});

// ── helpers ─────────────────────────────────────────────────────────────────
const norm = (sql: string) => sql.replace(/\s+/g, " ").trim();

function reqRow(id: string, mediaServer: string | null, over: Record<string, unknown> = {}) {
  return {
    id,
    requestedBy: `user-${id}`,
    title: `Title ${id}`,
    mediaType: "MOVIE",
    arrInstance: "",
    user: { mediaServer },
    ...over,
  };
}

// Channels short-circuit on ABSENT config; these keys let discord reach its
// recipient query and route email onto the scripted Resend wire.
function configureChannels(): void {
  settings.set("discordBotToken", "bot-token");
  settings.set("emailBackend", "resend");
  settings.set("resendApiKey", "rk_test");
  settings.set("smtpFrom", "noreply@summonarr.test");
  settings.set("enableUserEmails", "true");
}

const drain = async (rounds = 25) => {
  for (let i = 0; i < rounds; i++) await new Promise<void>((r) => setImmediate(r));
};

async function waitFor(cond: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (cond()) return;
    await new Promise<void>((r) => setImmediate(r));
  }
  assert.fail(`timed out waiting for ${label}`);
}

// The hub fires channels fire-and-forget; settle until every counter has been
// stable for a stretch so no floating chain can bleed into the next test.
async function quiesce(): Promise<void> {
  let snapshot = "";
  let stable = 0;
  for (let i = 0; i < 400 && stable < 12; i++) {
    await new Promise<void>((r) => setImmediate(r));
    const now = JSON.stringify([
      settingFindManyKeys.length, discordAvailableQueries.length, pushAvailableQueries.length,
      activeOwnerReads.length, discordStatusQueries.length, pushStatusQueries.length,
      emailPrefQueries.length, discordUserReads.length, pushUserReads.length, emailUserReads.length,
      notifCreates.length, createManyCalls.length, resendPosts.length, fetchUrls.length, claims.length,
      agentPosts.length,
    ]);
    if (now === snapshot) stable++;
    else { snapshot = now; stable = 0; }
  }
}

beforeEach(() => {
  settings.clear();
  resendStatus = 200;
  outboxDeletes.length = 0;
  outboxDeleteImpl = async () => ({ count: 0 });
  outboxRenewals.length = 0;
  invalidateFeatureFlagCache(); // the 10s flag cache must not leak across tests
  warns.length = 0;
  errors.length = 0;
  resendPosts.length = 0;
  fetchUrls.length = 0;
  settingFindManyKeys.length = 0;
  discordAvailableQueries.length = 0;
  pushAvailableQueries.length = 0;
  activeOwnerReads.length = 0;
  discordStatusQueries.length = 0;
  pushStatusQueries.length = 0;
  emailPrefQueries.length = 0;
  emailPrefRows = [];
  emailPrefImpl = async () => emailPrefRows;
  discordUserReads.length = 0;
  pushUserReads.length = 0;
  emailUserReads.length = 0;
  emailUserRow = null;
  activeGateReads.length = 0;
  requesterDisabled = false;
  disabledRecipientQueries.length = 0;
  disabledRequesterIds = [];
  notifCreates.length = 0;
  createManyCalls.length = 0;
  createManyImpl = async (args) => ({ count: args.data.length });
  claims.length = 0;
  claimImpl = async (q) => q.values.map((v) => ({ id: String(v) }));
  agentRows.length = 0;
  agentPosts.length = 0;
  invalidateAgentCache(); // notify-agents caches the agent list for 30s
  requestStatus = null;
  requestDates = {};
  notifCreateDelayMs = 0;
  notifInFlight = 0;
  notifMaxInFlight = 0;
});

// ── notifyAvailablePerServer: per-server split ──────────────────────────────

test("per-server split: only requesters whose own server has the item are claimed; unknown servers never notify", async () => {
  const pending = [
    reqRow("p1", "plex"), // plex has it → notified
    reqRow("j1", "jellyfin"), // jellyfin configured but doesn't have it → held back
    reqRow("n1", null, { user: null }), // no server preference → any match counts
    reqRow("e1", "emby"), // unknown value → never notified (fail closed)
  ];
  await notifyAvailablePerServer(pending, true, false, true, true, "scope");
  assert.equal(claims.length, 1);
  assert.deepEqual(claims[0].values, ["p1", "n1"]);
  await waitFor(() => createManyCalls.length === 1 && pushAvailableQueries.length === 1, "fan-out settle");
  await quiesce();
});

test("unconfigured-server fallbacks: a plex-bound user degrades to jellyfin only when plex is unconfigured", async () => {
  const plexBound = [reqRow("p1", "plex")];

  // Plex not configured, jellyfin has it → notified via the fallback.
  await notifyAvailablePerServer(plexBound, false, true, false, true, "scope");
  assert.deepEqual(claims[0]?.values, ["p1"]);
  await waitFor(() => createManyCalls.length === 1, "first fan-out settle");
  await quiesce();

  // Plex not configured, jellyfin configured but does NOT have it → held back.
  claims.length = 0;
  await notifyAvailablePerServer(plexBound, false, false, false, true, "scope");
  assert.equal(claims.length, 0);

  // Nothing configured at all → every requester is notified (nothing to check).
  await notifyAvailablePerServer(
    [reqRow("p2", "plex"), reqRow("j2", "jellyfin"), reqRow("n2", null)],
    false, false, false, false, "scope",
  );
  assert.deepEqual(claims[0]?.values, ["p2", "j2", "n2"]);
  await waitFor(() => createManyCalls.length === 2, "second fan-out settle");
  await quiesce();
});

test("no server matched (or empty pending) → complete no-op: no CAS, no writes, no channel reads, no network", async () => {
  await notifyAvailablePerServer([reqRow("p1", "plex")], false, true, true, true, "scope");
  await notifyAvailablePerServer([], true, true, true, true, "scope");
  await quiesce();
  assert.equal(claims.length, 0); // notifiedAvailable is never burned on a non-match
  assert.equal(createManyCalls.length, 0);
  assert.equal(discordAvailableQueries.length + pushAvailableQueries.length + emailPrefQueries.length, 0);
  assert.equal(settingFindManyKeys.length, 0); // not even a config/flag read
  assert.equal(fetchUrls.length, 0);
  assert.deepEqual(errors, []);
});

// ── notifyAvailablePerServer: CAS contract + winner-only fan-out ────────────

test("claims with requireStatusAvailable and fans out ONLY the CAS winners — a loser reaches no channel", async () => {
  configureChannels();
  const pending = [reqRow("a", null), reqRow("b", null), reqRow("c", null)];
  claimImpl = async () => [{ id: "a" }, { id: "c" }]; // "b" lost a concurrent race

  await notifyAvailablePerServer(pending, true, false, true, true, "scope");

  // One statement: the notifiedAvailable CAS plus the status guard this
  // non-markAvailable caller must pass — and it never flips status itself.
  assert.equal(claims.length, 1);
  const sql = norm(claims[0].sql);
  assert.match(sql, /AND "notifiedAvailable" = false/);
  assert.match(sql, /AND "status" = 'AVAILABLE'/);
  const setClause = sql.slice(sql.indexOf("SET"), sql.indexOf("WHERE"));
  assert.doesNotMatch(setClause, /"status"/);

  // Email pref fetch is awaited in the hub — winners only.
  assert.equal(emailPrefQueries.length, 1);
  assert.deepEqual(emailPrefQueries[0].where.id?.in, ["user-a", "user-c"]);

  await waitFor(
    () => discordAvailableQueries.length === 1 && pushAvailableQueries.length === 1 && createManyCalls.length === 1,
    "winner fan-out",
  );
  assert.deepEqual(discordAvailableQueries[0].where.id?.in, ["user-a", "user-c"]);
  assert.deepEqual(pushAvailableQueries[0].where.id?.in, ["user-a", "user-c"]);
  assert.deepEqual(createManyCalls[0].data.map((r) => r.userId), ["user-a", "user-c"]);
  const everything = JSON.stringify([discordAvailableQueries, pushAvailableQueries, emailPrefQueries, createManyCalls]);
  assert.ok(!everything.includes("user-b"), "the CAS loser must reach no channel");
  await quiesce();
});

test("zero CAS winners (all lost the race) → no channel is invoked at all", async () => {
  configureChannels();
  claimImpl = async () => [];
  await notifyAvailablePerServer([reqRow("a", null)], true, true, true, true, "scope");
  await quiesce();
  assert.equal(claims.length, 1); // the claim was attempted…
  assert.equal(createManyCalls.length, 0); // …but nothing fanned out
  assert.equal(discordAvailableQueries.length + pushAvailableQueries.length + emailPrefQueries.length, 0);
  assert.equal(resendPosts.length, 0);
});

// ── writeAvailableInAppNotifications ────────────────────────────────────────

test("batch inbox write: one createMany with skipDuplicates and buildNotificationData-shaped rows", async () => {
  await writeAvailableInAppNotifications([
    { requestedBy: "u1", title: "Dune", mediaType: "MOVIE", tmdbId: 438631, posterPath: "/d.jpg" },
    { requestedBy: "u2", title: "Severance", mediaType: "TV" }, // optionals default to null
  ]);
  assert.equal(createManyCalls.length, 1);
  assert.equal(createManyCalls[0].skipDuplicates, true);
  assert.deepEqual(createManyCalls[0].data, [
    {
      userId: "u1",
      type: "REQUEST_AVAILABLE",
      title: "Dune",
      body: "Your movie is now available to watch.",
      tmdbId: 438631,
      mediaType: "MOVIE",
      posterPath: "/d.jpg",
      data: { v: 1 }, // re-rendered in the reader's language at read time
    },
    {
      userId: "u2",
      type: "REQUEST_AVAILABLE",
      title: "Severance",
      body: "Your TV show is now available to watch.",
      tmdbId: null,
      mediaType: "TV",
      posterPath: null,
      data: { v: 1 },
    },
  ]);
  await writeAvailableInAppNotifications([]); // empty winner set is a no-op
  assert.equal(createManyCalls.length, 1);
  assert.deepEqual(errors, []);
});

test("a failed inbox batch write is swallowed into a scoped log — never a throw", async () => {
  createManyImpl = async () => {
    throw new Error("connection refused");
  };
  await writeAvailableInAppNotifications(
    [{ requestedBy: "u1", title: "Dune", mediaType: "MOVIE" }],
    "sync-plex",
  );
  assert.equal(errors.length, 1);
  assert.ok(errors[0].includes("[sync-plex] in-app available write failed:"), errors[0]);
  assert.ok(errors[0].includes("connection refused"));
});

// ── notifyUsersRequestsAvailableEmail ───────────────────────────────────────

test("email recipients: one deduped pref query; emailOnAvailable + deliverable-address gating decide who is mailed", async () => {
  configureChannels();
  emailPrefRows = [
    { id: "u-yes", email: "yes@example.com", notificationEmail: null, emailOnAvailable: true },
    { id: "u-pref", email: "login@example.com", notificationEmail: "custom@example.com", emailOnAvailable: true },
    { id: "u-off", email: "off@example.com", notificationEmail: null, emailOnAvailable: false },
    { id: "u-syn", email: "jellyfin-1@jellyfin.local", notificationEmail: null, emailOnAvailable: true },
  ];
  await notifyUsersRequestsAvailableEmail([
    { requestedBy: "u-yes", title: "Dune", mediaType: "MOVIE", tmdbId: 438631 },
    { requestedBy: "u-yes", title: "Andor", mediaType: "TV" }, // second title, same user → second email
    { requestedBy: "u-pref", title: "Dune", mediaType: "MOVIE" },
    { requestedBy: "u-off", title: "Dune", mediaType: "MOVIE" }, // opted out
    { requestedBy: "u-syn", title: "Dune", mediaType: "MOVIE" }, // synthetic login identity, no notificationEmail
    { requestedBy: "u-ghost", title: "Dune", mediaType: "MOVIE" }, // no user row at all
  ]);

  // ONE pref query, user ids deduped, exactly the pref columns selected.
  assert.equal(emailPrefQueries.length, 1);
  assert.deepEqual(emailPrefQueries[0].where.id?.in, ["u-yes", "u-pref", "u-off", "u-syn", "u-ghost"]);
  assert.deepEqual(emailPrefQueries[0].select, {
    id: true,
    email: true,
    notificationEmail: true,
    emailOnAvailable: true,
    locale: true, // each mail is written in its recipient's language
  });

  await waitFor(() => resendPosts.length === 3, "three deliverable emails");
  await quiesce();
  assert.equal(resendPosts.length, 3); // opted-out / synthetic / unknown users stayed silent
  assert.deepEqual(
    resendPosts.map((p) => p.body.to).sort(),
    ["custom@example.com", "yes@example.com", "yes@example.com"], // notificationEmail wins over the login email
  );
  for (const p of resendPosts) {
    assert.equal(p.auth, "Bearer rk_test");
    assert.ok(p.body.subject.startsWith("Now Available:"), p.body.subject);
  }
  assert.deepEqual(errors, []);
});

test("a failed email-pref fetch is isolated: scoped log, zero sends, and the call still resolves", async () => {
  configureChannels();
  emailPrefImpl = async () => {
    throw new Error("pool exhausted");
  };
  await notifyUsersRequestsAvailableEmail(
    [{ requestedBy: "u-yes", title: "Dune", mediaType: "MOVIE" }],
    "sync-jellyfin",
  );
  await quiesce();
  assert.equal(errors.length, 1);
  assert.ok(errors[0].includes("[sync-jellyfin] email-pref fetch failed:"), errors[0]);
  assert.equal(resendPosts.length, 0);

  await notifyUsersRequestsAvailableEmail([]); // empty winners: not even a pref query
  assert.equal(emailPrefQueries.length, 1); // only the failed one from above
});

// ── pollAndNotifyAvailable ──────────────────────────────────────────────────

test("no media server configured: notifies immediately — no polling, no timers", async () => {
  const pending = [reqRow("nc1", "plex"), reqRow("nc2", null)];
  await pollAndNotifyAvailable(pending, null, null, "nc");
  assert.equal(claims.length, 1);
  assert.deepEqual(claims[0].values, ["nc1", "nc2"]); // server-bound users included: nothing to check against
  await waitFor(() => createManyCalls.length === 1, "inbox write");
  await quiesce();
});

test("only RESTRICTED servers configured: nothing is claimed — the sync's grant-aware sweep notifies", async () => {
  const pending = [reqRow("ro1", "plex"), reqRow("ro2", null)];
  await pollAndNotifyAvailable(pending, null, null, "ro", { plex: false, jellyfin: true });
  assert.equal(claims.length, 0, "the once-only claim is not burned off a library nobody looked at");
  assert.equal(createManyCalls.length, 0);
  await quiesce();
});

test("a restricted-only type is configured, not absent: its requester waits for the sync while the visible type's is told", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let checks = 0;
  const checkPlex = async () => {
    checks++;
    return true;
  };
  const p = pollAndNotifyAvailable([reqRow("mx1", "plex"), reqRow("mx2", "jellyfin")], checkPlex, null, "mixed", { plex: false, jellyfin: true });
  t.mock.timers.tick(30_000);
  await drain();
  await p;
  assert.equal(checks, 1, "every probe found it — no more polling");
  assert.equal(claims.length, 1);
  assert.deepEqual(claims[0].values, ["mx1"], "the Jellyfin requester is left to the sync");
  await waitFor(() => createManyCalls.length === 1, "inbox write");
  await quiesce();
});

test("polls on the 30s cadence until the server reports the item, then claims exactly once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let plexChecks = 0;
  const checkPlex = async () => {
    plexChecks++;
    return plexChecks >= 2; // present on the second probe
  };
  const p = pollAndNotifyAvailable([reqRow("poll1", "plex")], checkPlex, null, "poll");

  await drain();
  assert.equal(plexChecks, 0); // parked in the first 30s sleep — no eager probe
  assert.equal(claims.length, 0);

  t.mock.timers.tick(30_000);
  await drain();
  assert.equal(plexChecks, 1);
  assert.equal(claims.length, 0); // not there yet → the once-only CAS is not burned

  t.mock.timers.tick(30_000);
  await drain();
  assert.equal(plexChecks, 2);
  await p;
  assert.equal(claims.length, 1);
  assert.deepEqual(claims[0].values, ["poll1"]);
  await waitFor(() => createManyCalls.length === 1, "inbox write");
  await quiesce();
});

test("an identical pending set joins the in-flight poll; after completion the same set polls fresh", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let checks = 0;
  const checkPlex = async () => {
    checks++;
    return true;
  };
  const p1 = pollAndNotifyAvailable([reqRow("co1", "plex")], checkPlex, null, "co");
  await drain();
  const p2 = pollAndNotifyAvailable([reqRow("co1", "plex")], checkPlex, null, "co"); // same id set, new array

  t.mock.timers.tick(30_000);
  await drain();
  await p1;
  await p2;
  assert.equal(checks, 1); // ONE poll served both webhook invocations
  assert.equal(claims.length, 1); // and one claim

  // The finally-cleanup released the key: a later identical set starts fresh.
  const p3 = pollAndNotifyAvailable([reqRow("co1", "plex")], checkPlex, null, "co");
  await drain();
  assert.equal(checks, 1); // parked on its own first sleep — a genuinely new poll
  t.mock.timers.tick(30_000);
  await drain();
  await p3;
  assert.equal(checks, 2);
  assert.equal(claims.length, 2);
  await quiesce();
});

test("gives up after 24 probes without burning the CAS — the orchestrator fallback owns the row from here", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let checks = 0;
  const checkPlex = async () => {
    checks++;
    return false; // the item never shows up
  };
  const p = pollAndNotifyAvailable([reqRow("gu1", "plex")], checkPlex, null, "giveup");
  for (let i = 0; i < 24; i++) {
    t.mock.timers.tick(30_000);
    await drain(6);
  }
  await p;
  assert.equal(checks, 24); // ITEM_POLL_MAX — the 12-minute budget
  assert.equal(claims.length, 0); // notifiedAvailable untouched → the sync fallback can still notify
  assert.equal(createManyCalls.length, 0);
  await quiesce();
});

test("a probe that THROWS costs one attempt, not the poll: the next probe still finds the item and the requester is told", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let checks = 0;
  const checkPlex = async () => {
    checks++;
    if (checks === 1) throw new Error("plex socket hang up");
    return true;
  };
  const p = pollAndNotifyAvailable([reqRow("th1", "plex")], checkPlex, null, "throws");
  t.mock.timers.tick(30_000);
  await drain();
  assert.equal(checks, 1);
  assert.ok(warns.some((w) => w.includes("[throws] Plex availability probe failed") && w.includes("plex socket hang up")));
  t.mock.timers.tick(30_000);
  await drain();
  await p;
  assert.equal(checks, 2, "the loop went on after the throw");
  assert.equal(claims.length, 1, "and the notify still ran");
  await waitFor(() => createManyCalls.length === 1, "inbox write");
  await quiesce();
});

// ── notifyRequestStatusChange ───────────────────────────────────────────────

test("APPROVED: synchronous void, unconditional in-app row, discord+push+email legs each fired; email honors emailOnApproved; ONE outbound request.approved", async () => {
  configureChannels();
  agentRows.push(agentRow("request.approved", "request.available"));
  emailUserRow = { email: "app@example.com", notificationEmail: null, emailOnApproved: true, emailOnDeclined: false, locale: null };

  const ret = notifyRequestStatusChange("APPROVED", {
    requestedBy: "u-app",
    title: "Dune",
    mediaType: "MOVIE",
    tmdbId: 438631,
    posterPath: "/d.jpg",
    requestId: "req-app",
    arrInstance: "anime",
  });
  assert.equal(ret, undefined); // void — the approve route is never blocked on channels

  await waitFor(() => createManyCalls.length === 1 && resendPosts.length === 1 && agentPosts.length === 1, "approved fan-out");
  await quiesce();

  // The outbound channels got exactly one event, carrying the request's own
  // id + instance (the APPROVED/DECLINED emit stays in the hub).
  assert.equal(agentPosts.length, 1);
  assert.equal(agentPosts[0].event, "request.approved");
  assert.deepEqual(agentPosts[0].request, { id: "req-app", instance: "anime" });

  // In-app inbox row: unconditional, written by the batch writer every decision
  // shares (one createMany), shaped by the shared shaper.
  assert.equal(createManyCalls[0].skipDuplicates, true);
  assert.deepEqual(createManyCalls[0].data, [{
    userId: "u-app",
    type: "REQUEST_APPROVED",
    title: "Dune",
    body: "Your movie request was approved and is downloading.",
    tmdbId: 438631,
    mediaType: "MOVIE",
    posterPath: "/d.jpg",
    data: { v: 1 },
  }]);
  assert.equal(notifCreates.length, 0, "no single-row inbox write beside the batch one");

  // ONE owner read per decision: the disabled-account gate carries the email
  // leg's address, opt-ins and language, so the email leg reads nothing more.
  assert.deepEqual(activeOwnerReads, [{
    where: { id: { in: ["u-app"] }, deactivatedAt: null },
    select: { id: true, email: true, notificationEmail: true, emailOnApproved: true, emailOnDeclined: true, locale: true },
  }]);
  // Discord + push each reached their BATCH recipient resolution for this user,
  // opt-in and disabled-account filter in the query.
  assert.deepEqual(discordStatusQueries.map((q) => q.where), [
    { id: { in: ["u-app"] }, discordId: { not: null }, notifyOnApproved: true, deactivatedAt: null },
  ]);
  assert.deepEqual(pushStatusQueries, [{
    where: { id: { in: ["u-app"] }, pushOnApproved: true, deactivatedAt: null },
    select: { id: true, locale: true },
  }]);
  // The singular per-user channel paths are gone.
  assert.equal(activeGateReads.length, 0, "no findUnique gate");
  assert.equal(discordUserReads.length, 0, "no singular discord read");
  assert.equal(pushUserReads.length, 0, "no singular push read");
  assert.equal(emailUserReads.length, 0, "no second user read for the email leg");
  assert.equal(resendPosts[0].body.to, "app@example.com");
  assert.ok(resendPosts[0].body.subject.includes("Approved"), resendPosts[0].body.subject);
  assert.ok(resendPosts[0].body.subject.includes("Dune"));
  assert.deepEqual(errors, []);
});

test("DECLINED with emailOnDeclined off: the inbox row is still written but no email leaves", async () => {
  configureChannels();
  agentRows.push(agentRow("request.declined"));
  emailUserRow = { email: "dec@example.com", notificationEmail: null, emailOnApproved: true, emailOnDeclined: false, locale: null };

  notifyRequestStatusChange("DECLINED", {
    requestedBy: "u-dec",
    title: "Andor",
    mediaType: "TV",
    adminNote: "duplicate request",
    requestId: "req-dec",
    arrInstance: "",
  });

  await waitFor(() => createManyCalls.length === 1 && pushStatusQueries.length === 1 && agentPosts.length === 1, "declined fan-out");
  await quiesce();

  assert.deepEqual(createManyCalls[0].data, [{
    userId: "u-dec",
    type: "REQUEST_DECLINED",
    title: "Andor",
    body: "Your TV show request was declined.",
    tmdbId: null,
    mediaType: "TV",
    posterPath: null,
    data: { v: 1 },
  }]);
  assert.equal(activeOwnerReads.length, 1, "one user read per notification");
  assert.equal(emailUserReads.length, 0);
  assert.equal(discordStatusQueries[0].where.notifyOnDeclined, true);
  assert.equal(pushStatusQueries[0].where.pushOnDeclined, true);
  // The decline's note rides the outbound event.
  assert.deepEqual([agentPosts[0].event, agentPosts[0].text], ["request.declined", "duplicate request"]);
  assert.equal(resendPosts.length, 0); // the opt-out gate lives in THIS module
  assert.deepEqual(errors, []);
});

test("the email leg reads its opt-ins off the gate's one read: emailOnDeclined on mails, emailOnApproved off does not", async () => {
  configureChannels();
  emailUserRow = { email: "dec@example.com", notificationEmail: null, emailOnApproved: false, emailOnDeclined: true, locale: null };
  notifyRequestStatusChange("DECLINED", { requestedBy: "u-dec2", title: "Andor", mediaType: "TV", adminNote: "already on the server", requestId: "req-dec2", arrInstance: "" });
  await waitFor(() => resendPosts.length === 1, "declined email");
  await quiesce();
  assert.equal(resendPosts[0].body.to, "dec@example.com");
  assert.ok(resendPosts[0].body.html.includes("already on the server"), "the note is in the mail");
  assert.equal(activeOwnerReads.length, 1);
  assert.equal(emailUserReads.length, 0);

  resendPosts.length = 0;
  activeOwnerReads.length = 0;
  notifyRequestStatusChange("APPROVED", { requestedBy: "u-dec2", title: "Andor", mediaType: "TV", requestId: "req-dec2", arrInstance: "" });
  await waitFor(() => createManyCalls.length === 2, "approved inbox row");
  await quiesce();
  assert.equal(resendPosts.length, 0, "emailOnApproved off sends no approval email");
  assert.equal(activeOwnerReads.length, 1);
  assert.deepEqual(errors, []);
});

test("AVAILABLE: the manual admin path IS the batch fan-out — every legacy channel once, ONE outbound request.available, no second channel list (guardrail 14c)", async () => {
  // requests/[id] "mark available" has already won its own notifiedAvailable CAS
  // and passed the disabled-account gate, so it is a claimed winner like any
  // sync/webhook row and must take THE fan-out (fanOutAvailableWinners) rather
  // than a hand-maintained copy. Observable: the batch helpers' distinctive reads
  // (notifyOnAvailable / pushOnAvailable findMany, the pref findMany, ONE
  // createMany) fire exactly once each, the singular per-user reads never do,
  // and the agent wire sees exactly one request.available — the old branch
  // emitted its own event beside the four channels, so routing it through the
  // fan-out without deleting that emit would have fired it twice.
  configureChannels();
  agentRows.push(agentRow("request.available"));
  emailPrefRows = [{ id: "u-av", email: "av@example.com", notificationEmail: null, emailOnAvailable: true }];

  notifyRequestStatusChange("AVAILABLE", {
    requestedBy: "u-av",
    title: "Dune",
    mediaType: "MOVIE",
    tmdbId: 438631,
    posterPath: "/d.jpg",
    requestId: "req-av",
    arrInstance: "4k",
  });

  await waitFor(
    () => createManyCalls.length === 1 && pushAvailableQueries.length === 1 && resendPosts.length === 1 && agentPosts.length === 1,
    "available fan-out",
  );
  await quiesce();

  // One outbound event, carrying the request's own id + instance — and only one.
  assert.equal(agentPosts.length, 1, "request.available must be emitted exactly once");
  assert.equal(agentPosts[0].event, "request.available");
  assert.deepEqual(agentPosts[0].request, { id: "req-av", instance: "4k" });
  assert.equal(agentPosts[0].media?.tmdbId, 438631);

  // Each legacy channel reached its BATCH recipient resolution exactly once …
  assert.deepEqual(discordAvailableQueries.map((q) => q.where.id?.in), [["u-av"]]);
  assert.deepEqual(pushAvailableQueries.map((q) => q.where.id?.in), [["u-av"]]);
  assert.deepEqual(emailPrefQueries.map((q) => q.where.id?.in), [["u-av"]]);
  assert.equal(resendPosts.length, 1);
  assert.equal(resendPosts[0].body.to, "av@example.com");
  // … the inbox row came through the shared batch writer, shaped like every
  // other AVAILABLE row (skipDuplicates and all) …
  assert.equal(createManyCalls.length, 1);
  assert.equal(createManyCalls[0].skipDuplicates, true);
  assert.deepEqual(createManyCalls[0].data, [{
    userId: "u-av",
    type: "REQUEST_AVAILABLE",
    title: "Dune",
    body: "Your movie is now available to watch.",
    tmdbId: 438631,
    mediaType: "MOVIE",
    posterPath: "/d.jpg",
    data: { v: 1 },
  }]);
  // … and the singular per-user channel paths (the old second list) never ran.
  assert.equal(notifCreates.length, 0, "no single-row inbox write beside the batch one");
  assert.equal(discordUserReads.length, 0, "no singular discord read");
  assert.equal(emailUserReads.length, 0, "no singular email-pref read");
  assert.deepEqual(errors, []);
});

test("AVAILABLE for a DISABLED requester: the gate still runs first — nothing reaches the fan-out, no outbound event", async () => {
  configureChannels();
  agentRows.push(agentRow("request.available"));
  requesterDisabled = true;
  emailPrefRows = [{ id: "u-gone", email: "gone@example.com", notificationEmail: null, emailOnAvailable: true }];

  notifyRequestStatusChange("AVAILABLE", { requestedBy: "u-gone", title: "Dune", mediaType: "MOVIE", tmdbId: 438631, requestId: "req-gone", arrInstance: "" });

  await waitFor(() => activeGateReads.length === 1, "disabled-account gate read");
  await quiesce();

  assert.equal(createManyCalls.length, 0, "in-app");
  assert.equal(discordAvailableQueries.length, 0, "discord");
  assert.equal(pushAvailableQueries.length, 0, "push");
  assert.equal(emailPrefQueries.length, 0, "email");
  assert.equal(resendPosts.length, 0);
  assert.equal(agentPosts.length, 0, "the outbound channels follow the gate too (guardrail 14c)");
  assert.deepEqual(errors, []);
});

test("batch fan-out: a DISABLED requester's winner is dropped from every channel", async () => {
  // The batch counterpart of the single-request gate below — suppression happens
  // once, in claimAvailableNotificationWinners, so all four channels inherit it.
  configureChannels();
  const pending = [reqRow("a", null), reqRow("b", null)];
  claimImpl = async () => [{ id: "a" }, { id: "b" }]; // both won the CAS…
  disabledRequesterIds = ["user-a"]; // …but user-a's account is disabled

  await notifyAvailablePerServer(pending, true, false, true, true, "scope");

  assert.equal(disabledRecipientQueries.length, 1);
  await waitFor(
    () => discordAvailableQueries.length === 1 && pushAvailableQueries.length === 1 && createManyCalls.length === 1,
    "winner fan-out",
  );
  assert.deepEqual(discordAvailableQueries[0].where.id?.in, ["user-b"]);
  assert.deepEqual(pushAvailableQueries[0].where.id?.in, ["user-b"]);
  assert.deepEqual(emailPrefQueries[0].where.id?.in, ["user-b"]);
  assert.deepEqual(createManyCalls[0].data.map((r) => r.userId), ["user-b"]);
  const everything = JSON.stringify([discordAvailableQueries, pushAvailableQueries, emailPrefQueries, createManyCalls]);
  assert.ok(!everything.includes("user-a"), "the disabled requester must reach no channel");
  await quiesce();
});

test("a DISABLED requester reaches NO channel — one gate read and nothing else", async () => {
  // Account removal disables rather than scrubs (src/lib/account-lifecycle.ts),
  // so this row still has a live notification email, a Discord link and push
  // subscriptions. An admin clearing out a removed user's leftover requests must
  // not ping them on any channel, the outbound ones included.
  configureChannels();
  agentRows.push(agentRow("request.approved", "request.declined"));
  requesterDisabled = true;
  emailUserRow = { email: "gone@example.com", notificationEmail: null, emailOnApproved: true, emailOnDeclined: true, locale: null };

  for (const status of ["APPROVED", "DECLINED"] as const) {
    activeOwnerReads.length = 0;
    notifyRequestStatusChange(status, {
      requestedBy: "u-gone",
      title: "Dune",
      mediaType: "MOVIE",
      tmdbId: 438631,
      requestId: "req-gone",
      arrInstance: "",
    });

    await waitFor(() => activeOwnerReads.length === 1, "disabled-account gate read");
    await quiesce();

    // The gate is the owner read itself: disabled accounts never come back.
    assert.deepEqual(activeOwnerReads[0].where, { id: { in: ["u-gone"] }, deactivatedAt: null }, status);
    // Not one channel resolved a recipient, and no inbox row was written.
    assert.equal(createManyCalls.length + notifCreates.length, 0, `in-app (${status})`);
    assert.equal(discordStatusQueries.length + discordUserReads.length, 0, `discord (${status})`);
    assert.equal(pushStatusQueries.length + pushUserReads.length, 0, `push (${status})`);
    assert.equal(emailUserReads.length, 0, `email (${status})`);
    assert.equal(resendPosts.length, 0);
    assert.equal(agentPosts.length, 0, `the outbound channels follow the gate too (${status})`);
  }
  assert.deepEqual(errors, []);
});

// ═══ The outbox: a claimed "now available" send survives a restart ══════════
//
// The claim writes one outbox row per channel in its own statement (pinned in
// notify-available.test.mts and, against Postgres, tests/db/outbox.test.mts).
// Here: the fan-out settles each channel once it has been sent, and the drain
// sends what an earlier process left behind.

test("outbox: the fan-out settles EVERY channel's rows for exactly the claimed winners", async () => {
  claimImpl = async () => [{ id: "w1" }]; // w2 lost the claim
  await notifyAvailablePerServer([reqRow("w1", null), reqRow("w2", null)], true, true, true, true, "test");
  await waitFor(() => settledKeys().length === AVAILABLE_CHANNELS.length, "every channel settled");
  await quiesce();

  assert.deepEqual(settledKeys(), AVAILABLE_CHANNELS.map((c) => `request.available:w1:${c}`).sort());
  assert.ok(!settledKeys().some((k) => k.includes(":w2:")), "a row that lost the claim owns no outbox rows to settle");
});

test("outbox: a failed settle never fails the send — it warns and leaves the rows for the drain", async () => {
  outboxDeleteImpl = async () => { throw new Error("pool exhausted (unit test)"); };
  claimImpl = async () => [{ id: "w1" }];
  await notifyAvailablePerServer([reqRow("w1", null)], true, true, true, true, "test");
  await waitFor(() => warns.filter((w) => w.includes("[outbox] could not settle")).length === AVAILABLE_CHANNELS.length, "one warning per channel");
  await quiesce();

  assert.equal(createManyCalls.length, 1, "the inbox row was still written");
  assert.deepEqual(errors, []);
});

const owed = (id: string, channel: string, over: Record<string, unknown> = {}) => ({
  id: `ob-${id}-${channel}`,
  kind: "request.available",
  channel,
  dedupeKey: `request.available:${id}:${channel}`,
  userId: `user-${id}`,
  payload: { id, requestedBy: `user-${id}`, title: `Title ${id}`, mediaType: "MOVIE", tmdbId: 1, posterPath: null, arrInstance: "" },
  attempts: 1,
  expired: false,
  ...over,
});

test("outbox drain: a row left by an earlier run is sent through its own channel, then settled", async () => {
  claimImpl = async () => [owed("a", "inbox"), owed("b", "inbox")] as never;
  const res = await drainOutbox("test");
  await quiesce();

  assert.deepEqual(res, { delivered: 2, dropped: 0 });
  assert.match(norm(claims[0].sql), /^UPDATE "Outbox" SET attempts = attempts \+ 1, "lockedUntil" = \(NOW\(\) AT TIME ZONE 'UTC'\) \+ make_interval/);
  assert.match(norm(claims[0].sql), /WHERE "lockedUntil" < NOW\(\) AT TIME ZONE 'UTC' ORDER BY "createdAt" LIMIT \? FOR UPDATE SKIP LOCKED/, "only rows whose lock lapsed, never a live claimer's");
  assert.equal(createManyCalls.length, 1, "ONE inbox write for the channel's rows");
  assert.deepEqual(createManyCalls[0].data.map((d) => d.userId), ["user-a", "user-b"]);
  assert.deepEqual(settledKeys(), ["request.available:a:inbox", "request.available:b:inbox"]);
  // Only the owed channel ran: no other channel resolved a recipient.
  assert.equal(discordAvailableQueries.length + pushAvailableQueries.length + emailPrefQueries.length, 0);
});

test("outbox drain: expired, out-of-attempts, unreadable and unknown rows are deleted UNSENT", async () => {
  claimImpl = async () => [
    owed("old", "inbox", { expired: true }),
    owed("tired", "inbox", { attempts: OUTBOX_MAX_ATTEMPTS + 1 }),
    owed("junk", "inbox", { payload: { id: "junk" } }),
    owed("odd", "carrier-pigeon"),
    owed("alien", "inbox", { kind: "something.else" }),
  ] as never;
  const res = await drainOutbox("test");
  await quiesce();

  assert.deepEqual(res, { delivered: 0, dropped: 5 });
  assert.deepEqual(droppedIds(), ["ob-alien-inbox", "ob-junk-inbox", "ob-odd-carrier-pigeon", "ob-old-inbox", "ob-tired-inbox"]);
  assert.equal(createManyCalls.length, 0);
});

test("outbox drain (guardrail 33): a requester disabled since the claim gets nothing — the row is dropped", async () => {
  disabledRequesterIds = ["user-gone"];
  try {
    claimImpl = async () => [owed("gone", "inbox"), owed("here", "inbox")] as never;
    const res = await drainOutbox("test");
    await quiesce();

    assert.deepEqual(res, { delivered: 1, dropped: 1 });
    assert.deepEqual(droppedIds(), ["ob-gone-inbox"]);
    assert.deepEqual(createManyCalls[0].data.map((d) => d.userId), ["user-here"]);
  } finally {
    disabledRequesterIds = [];
  }
});

test("outbox drain: nothing owed is one statement and no other work; a failing read never throws", async () => {
  claimImpl = async () => [];
  assert.deepEqual(await drainOutbox("test"), { delivered: 0, dropped: 0 });
  assert.equal(claims.length, 1);
  assert.equal(outboxDeletes.length, 0);

  claimImpl = async () => { throw new Error("db down (unit test)"); };
  assert.deepEqual(await drainOutbox("test"), { delivered: 0, dropped: 0 });
  assert.ok(warns.some((w) => w.includes("outbox drain failed")));
});

// ── approve / decline notices on the outbox ─────────────────────────────────

const decided = (id: string) => ({
  id, requestedBy: `user-${id}`, title: `Title ${id}`, mediaType: "MOVIE", tmdbId: 7, posterPath: null, arrInstance: "", adminNote: null,
});

test("outbox: an approve/decline fan-out settles every channel under its OWN kind — a disabled requester's rows included", async () => {
  for (const [status, kind] of [["APPROVED", "request.approved"], ["DECLINED", "request.declined"]] as const) {
    outboxDeletes.length = 0;
    await notifyRequestStatusChanges(status, [decided("d1")], "test");
    await waitFor(() => settledKeys().length === AVAILABLE_CHANNELS.length, `every ${status} channel settled`);
    await quiesce();
    assert.deepEqual(settledKeys(), AVAILABLE_CHANNELS.map((c) => `${kind}:d1:${c}`).sort());
  }

  // Disabled: nothing is sent, and nothing stays owed either.
  requesterDisabled = true;
  outboxDeletes.length = 0;
  createManyCalls.length = 0;
  await notifyRequestStatusChanges("APPROVED", [decided("d2")], "test");
  await waitFor(() => settledKeys().length === AVAILABLE_CHANNELS.length, "the disabled requester's rows settled");
  await quiesce();
  assert.equal(createManyCalls.length, 0);
});

test("outbox drain: an 'approved' notice is sent only while the request is still APPROVED; a stale one is dropped", async () => {
  requestStatus = { still: "APPROVED", back: "PENDING" };
  claimImpl = async () => [
    owed("still", "inbox", { kind: "request.approved" }),
    owed("back", "inbox", { kind: "request.approved" }),
    owed("deleted", "inbox", { kind: "request.approved" }),
    owed("still", "inbox", { kind: "request.declined", id: "ob-still-declined" }),
  ] as never;

  const res = await drainOutbox("test");
  await quiesce();

  assert.deepEqual(res, { delivered: 1, dropped: 3 });
  assert.deepEqual(droppedIds(), ["ob-back-inbox", "ob-deleted-inbox", "ob-still-declined"]);
  assert.equal(createManyCalls.length, 1);
  assert.deepEqual(createManyCalls[0].data.map((d) => [d.userId, d.type]), [["user-still", "REQUEST_APPROVED"]]);
  assert.deepEqual(settledKeys(), ["request.approved:still:inbox"]);
});

test("outbox drain: an 'approved' notice still goes out once the request has moved on to AVAILABLE; a declined one does not follow a reopen", async () => {
  requestStatus = { fast: "AVAILABLE", reopened: "PENDING" };
  const queuedAt = new Date("2026-12-01T10:00:00.000Z");
  requestDates = { fast: { approvedAt: queuedAt, availableAt: new Date(queuedAt.getTime() + 20_000) } };
  claimImpl = async () => [
    owed("fast", "inbox", { kind: "request.approved", createdAt: queuedAt }),
    owed("reopened", "inbox", { kind: "request.declined" }),
  ] as never;

  const res = await drainOutbox("test");
  await quiesce();

  assert.deepEqual(res, { delivered: 1, dropped: 1 });
  assert.deepEqual(droppedIds(), ["ob-reopened-inbox"]);
  assert.deepEqual(createManyCalls[0].data.map((d) => [d.userId, d.type]), [["user-fast", "REQUEST_APPROVED"]]);
});

test("outbox drain: an 'approved' notice whose request went AVAILABLE only after the claimer's window (a rolled-back approval the sync later marked) is dropped", async () => {
  const queuedAt = new Date("2026-12-01T10:00:00.000Z");
  requestStatus = { late: "AVAILABLE", undated: "AVAILABLE", noApproval: "AVAILABLE" };
  requestDates = {
    // Rolled back to PENDING (approvedAt kept), then marked by a library sync hours later.
    late: { approvedAt: queuedAt, availableAt: new Date(queuedAt.getTime() + 3 * 3_600_000) },
    undated: { approvedAt: queuedAt },
    noApproval: { availableAt: new Date(queuedAt.getTime() + 1_000) },
  };
  claimImpl = async () => [
    owed("late", "inbox", { kind: "request.approved", createdAt: queuedAt }),
    owed("undated", "inbox", { kind: "request.approved", createdAt: queuedAt }),
    owed("noApproval", "inbox", { kind: "request.approved", createdAt: queuedAt }),
  ] as never;

  const res = await drainOutbox("test");
  await quiesce();

  assert.deepEqual(res, { delivered: 0, dropped: 3 });
  assert.deepEqual(droppedIds(), ["ob-late-inbox", "ob-noApproval-inbox", "ob-undated-inbox"]);
  assert.equal(createManyCalls.length, 0);
});

test("outbox drain: redelivered comment announcements send a few at a time, and the pass returns only once their channels have", async () => {
  const ids = Array.from({ length: 8 }, (_, i) => `c${i}`);
  shadowPrismaModel(prisma, "requestComment", { findMany: async () => ids.map((id) => ({ id })) });
  notifCreateDelayMs = 15;
  claimImpl = async () => ids.map((id) => ({
    id: `ob-${id}`, kind: "request.comment", channel: "all", dedupeKey: `request.comment:${id}:all`, userId: "author-1",
    payload: {
      commentId: id,
      request: { id: `r-${id}`, title: "T", mediaType: "MOVIE", tmdbId: 1, posterPath: null, requestedBy: "owner-1", arrInstance: "" },
      authorId: "author-1", authorName: "A", authorDisplayName: null, text: "hi", authorIsManager: true,
    },
    attempts: 1, expired: false,
  })) as never;

  const res = await drainOutbox("test");

  assert.equal(res.delivered, ids.length);
  assert.equal(notifCreates.length, ids.length, "every announcement's inbox write finished before the pass returned");
  assert.deepEqual(settledKeys(), ids.map((id) => `request.comment:${id}:all`).sort(), "and every row was settled");
  assert.ok(notifMaxInFlight <= ANNOUNCEMENT_DRAIN_CONCURRENCY, `at most ${ANNOUNCEMENT_DRAIN_CONCURRENCY} at once, saw ${notifMaxInFlight}`);
  await quiesce();
});

test("outbox drain: a 'now available' notice for a deleted request, or one no longer AVAILABLE, is dropped unsent", async () => {
  requestStatus = { here: "AVAILABLE", demoted: "APPROVED" };
  claimImpl = async () => [owed("here", "inbox"), owed("demoted", "inbox"), owed("deleted", "inbox")] as never;

  const res = await drainOutbox("test");
  await quiesce();

  assert.deepEqual(res, { delivered: 1, dropped: 2 });
  assert.deepEqual(droppedIds(), ["ob-deleted-inbox", "ob-demoted-inbox"]);
  assert.deepEqual(createManyCalls[0].data.map((d) => d.userId), ["user-here"]);
  assert.deepEqual(settledKeys(), ["request.available:here:inbox"]);
});

test("outbox drain: a row that fails its schema is deleted, not re-locked forever", async () => {
  claimImpl = async () => [
    { id: "ob-bad", kind: "request.available", channel: "inbox", dedupeKey: "k", userId: null, payload: {}, attempts: "one", expired: false },
    owed("ok", "inbox"),
  ] as never;

  const res = await drainOutbox("test");
  await quiesce();

  assert.deepEqual(res, { delivered: 1, dropped: 1 });
  assert.deepEqual(droppedIds(), ["ob-bad"]);
});

test("outbox drain: a comment row is not dropped because its AUTHOR was disabled since (the recipient is re-checked by the announcer)", async () => {
  disabledRequesterIds = ["author-1"];
  shadowPrismaModel(prisma, "requestComment", { findMany: async () => [{ id: "c1" }] });
  try {
    claimImpl = async () => [{
      id: "ob-comment", kind: "request.comment", channel: "all", dedupeKey: "request.comment:c1:all", userId: "author-1",
      payload: {
        commentId: "c1",
        request: { id: "r1", title: "T", mediaType: "MOVIE", tmdbId: 1, posterPath: null, requestedBy: "owner-1", arrInstance: "" },
        authorId: "author-1", authorName: "A", authorDisplayName: null, text: "hi", authorIsManager: true,
      },
      attempts: 1, expired: false,
    }] as never;
    const res = await drainOutbox("test");
    await quiesce();

    assert.equal(res.dropped, 0, "the author's state must not drop the announcement");
    assert.equal(res.delivered, 1);
  } finally {
    disabledRequesterIds = [];
  }
});

// ═══ Failure reporting: a send that failed stays owed (guardrail 14f) ═══════
// The senders used to swallow their failures, so a channel that "returned" was
// settled whether or not anything was delivered. Each now reports the sends
// that failed in a way worth repeating; only those rows stay in the outbox.

const { isTransientEmailFailure } = await import("../src/lib/email.ts");

test("isTransientEmailFailure: no connection, a provider 5xx/429 and an SMTP 4xx can pass; a verdict on the message or this server's own configuration cannot", () => {
  assert.equal(isTransientEmailFailure(new Error("connect ETIMEDOUT")), true);
  assert.equal(isTransientEmailFailure(Object.assign(new Error("x"), { httpStatus: 500 })), true);
  assert.equal(isTransientEmailFailure(Object.assign(new Error("x"), { httpStatus: 429 })), true);
  assert.equal(isTransientEmailFailure(Object.assign(new Error("x"), { responseCode: 451 })), true);
  assert.equal(isTransientEmailFailure(Object.assign(new Error("x"), { httpStatus: 422 })), false);
  assert.equal(isTransientEmailFailure(Object.assign(new Error("x"), { responseCode: 550 })), false);
  assert.equal(isTransientEmailFailure(new Error("SMTP host not configured")), false);
  assert.equal(isTransientEmailFailure(new Error("Refusing SMTP host mail.example — address is not allowed")), false);
  assert.equal(isTransientEmailFailure(new Error("Invalid SMTP port: 0")), false);
});

test("isTransientEmailFailure reads the in-repo SMTP client's own error: its reply code and its policy refusals", async () => {
  const { SmtpError } = await import("../src/lib/smtp.ts");
  assert.equal(isTransientEmailFailure(new SmtpError("SMTP server returned 550: no such user", 550)), false);
  assert.equal(isTransientEmailFailure(new SmtpError("SMTP server returned 535: bad credentials", 535)), false);
  assert.equal(isTransientEmailFailure(new SmtpError("SMTP server returned 451: try later", 451)), true);
  assert.equal(isTransientEmailFailure(new SmtpError("SMTP connection closed unexpectedly")), true);
  assert.equal(
    isTransientEmailFailure(new SmtpError("Server does not advertise STARTTLS but requireTLS is set", undefined, { permanent: true })),
    false,
  );
  // A plain Error carrying a `code` is not the SMTP client's and is not read as a reply.
  assert.equal(isTransientEmailFailure(Object.assign(new Error("x"), { code: 550 })), true);
});

const mailable = (id: string) => ({ id: `user-${id}`, email: `${id}@example.com`, notificationEmail: null, emailOnAvailable: true, locale: null });

test("a mail the provider could not take (5xx) stays owed — the other four channels are settled, and it is said once", async () => {
  configureChannels();
  emailPrefRows = [mailable("w1")];
  resendStatus = 503;
  claimImpl = async () => [{ id: "w1" }];
  await notifyAvailablePerServer([reqRow("w1", null)], true, true, true, true, "test");
  await waitFor(() => settledKeys().length === AVAILABLE_CHANNELS.length - 1, "the delivered channels settled");
  await quiesce();

  assert.deepEqual(settledKeys(), AVAILABLE_CHANNELS.filter((c) => c !== "email").map((c) => `request.available:w1:${c}`).sort());
  assert.equal(warns.filter((w) => w.includes("email: 1 notification(s) failed to send and stay queued for a retry")).length, 1);
});

test("a mail the provider REFUSED (4xx) is settled: repeating it could never work", async () => {
  configureChannels();
  emailPrefRows = [mailable("w1")];
  resendStatus = 422;
  claimImpl = async () => [{ id: "w1" }];
  await notifyAvailablePerServer([reqRow("w1", null)], true, true, true, true, "test");
  await waitFor(() => settledKeys().length === AVAILABLE_CHANNELS.length, "every channel settled");
  await quiesce();
  assert.ok(settledKeys().includes("request.available:w1:email"));
});

test("in one batch only the FAILED winner's mail stays owed", async () => {
  configureChannels();
  emailPrefRows = [mailable("good"), mailable("bad")];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === "https://api.resend.com/emails" && String(init?.body).includes("bad@example.com")) {
      return new Response(JSON.stringify({ message: "down" }), { status: 500, headers: { "content-type": "application/json" } });
    }
    return realFetch(input, init);
  }) as typeof fetch;
  try {
    claimImpl = async () => [{ id: "good" }, { id: "bad" }];
    await notifyAvailablePerServer([reqRow("good", null), reqRow("bad", null)], true, true, true, true, "test");
    await waitFor(() => settledKeys().length === 2 * AVAILABLE_CHANNELS.length - 1, "all but one row settled");
    await quiesce();
    assert.ok(settledKeys().includes("request.available:good:email"));
    assert.ok(!settledKeys().includes("request.available:bad:email"));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("an inbox write that fails leaves every inbox row owed; an email-preference read that fails leaves every mail owed", async () => {
  createManyImpl = async () => { throw new Error("pool exhausted (unit test)"); };
  emailPrefImpl = async () => { throw new Error("pool exhausted (unit test)"); };
  claimImpl = async () => [{ id: "w1" }];
  await notifyAvailablePerServer([reqRow("w1", null)], true, true, true, true, "test");
  await waitFor(() => settledKeys().length === AVAILABLE_CHANNELS.length - 2, "the other channels settled");
  await quiesce();
  assert.deepEqual(settledKeys(), ["agents", "discord", "push"].map((c) => `request.available:w1:${c}`).sort());
});

test("approve/decline: a mail that failed stays owed under its own kind", async () => {
  configureChannels();
  emailUserRow = { email: "d1@example.com", notificationEmail: null, emailOnApproved: true, emailOnDeclined: true, locale: null };
  resendStatus = 500;
  await notifyRequestStatusChanges("APPROVED", [decided("d1")], "test");
  await waitFor(() => settledKeys().length === AVAILABLE_CHANNELS.length - 1, "the delivered channels settled");
  await quiesce();
  assert.deepEqual(settledKeys(), AVAILABLE_CHANNELS.filter((c) => c !== "email").map((c) => `request.approved:d1:${c}`).sort());
});

// ── a slow channel keeps its rows owned until it returns ────────────────────
//
// A channel is settled only once its sender returns. Past OUTBOX_LOCK_MINUTES
// the drain would take the rows mid-send and send them again, so the deliver
// functions renew the lock every OUTBOX_LOCK_HEARTBEAT_MS while the sender runs
// and stop the moment it returns.

async function heldWhileSending(
  t: TestContext,
  start: () => Promise<void>,
  key: string,
): Promise<void> {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let release!: () => void;
  createManyImpl = (args) => new Promise((r) => { release = () => r({ count: args.data.length }); });
  const done = start();
  await waitFor(() => createManyCalls.length === 1, "the inbox send started");

  const before = Date.now();
  t.mock.timers.tick(OUTBOX_LOCK_HEARTBEAT_MS);
  await drain();
  t.mock.timers.tick(OUTBOX_LOCK_HEARTBEAT_MS);
  await drain();
  assert.equal(outboxRenewals.length, 2, "renewed once per heartbeat while the sender is pending");
  for (const r of outboxRenewals) {
    assert.deepEqual(r.where.dedupeKey.in, [key]);
    assert.ok(r.data.lockedUntil.getTime() >= before + OUTBOX_LOCK_MINUTES * 60_000 - 1_000, "pushed a whole lock period out");
  }
  assert.equal(outboxDeletes.length, 0, "nothing settled while the channel is still sending");

  release();
  await done;
  assert.deepEqual(settledKeys(), [key]);
  t.mock.timers.tick(OUTBOX_LOCK_HEARTBEAT_MS * 3);
  await drain();
  assert.equal(outboxRenewals.length, 2, "the heartbeat stops once the sender returns");
}

test("outbox: a 'now available' channel still sending keeps its rows locked, and stops renewing once it returns", async (t) => {
  const winner = { ...reqRow("slow", null), requestedBy: "user-slow" } as never;
  await heldWhileSending(t, () => deliverAvailableChannel("inbox", [winner], "test"), "request.available:slow:inbox");
});

test("outbox: an approve/decline channel still sending keeps its rows locked, and stops renewing once it returns", async (t) => {
  await heldWhileSending(t, () => deliverDecisionChannel("APPROVED", "inbox", [decided("slow")], "test"), "request.approved:slow:inbox");
});

test("outbox: a channel that throws still stops renewing", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  createManyImpl = async () => { throw new Error("db down (unit test)"); };
  await deliverDecisionChannel("APPROVED", "inbox", [decided("boom")], "test");
  t.mock.timers.tick(OUTBOX_LOCK_HEARTBEAT_MS * 3);
  await drain();
  assert.equal(outboxRenewals.length, 0);
});
