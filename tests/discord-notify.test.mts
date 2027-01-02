// Unit tests for the Discord notification sender (src/lib/discord-notify.ts) —
// the module behind every request/issue Discord ping and the role-assign-on-link
// hook. The contracts pinned here:
//   - GATING SHORT-CIRCUITS: the feature.integration.discord flag and the
//     botToken/channel config are checked BEFORE any network call or user-row
//     read. A disabled integration (or half-configured one) must produce ZERO
//     fetches — resurrecting a disabled bot via a code shuffle is the failure
//     mode this guards.
//   - RECIPIENT RESOLUTION: per-user paths resolve the linked Discord account
//     via prisma.user (discordId + the per-event notifyOn* preference); no
//     linked account or an opted-out preference means no send. The admin
//     fan-out (notifyAdminsIssueMessage) selects by MANAGE_ISSUES permission
//     (role preset or explicit bit) and honors excludeUserId/restrictToUserId/
//     fromAdmin — the exclude path is what stops an admin being pinged for
//     their own reply.
//   - WIRE SHAPE (representative subset, not embed snapshots): exact discord.com
//     /api/v10 URLs, POST/PUT methods, `Bot <token>` auth header, the
//     channel-vs-DM split on discordNotifyChannelId, mention hygiene
//     (allowed_mentions parse:[] everywhere; the explicit users array only on
//     targeted channel posts; DMs carry no content mention), the approve/decline
//     button custom_ids the interaction handler dispatches on, and the
//     256-char title clamp that keeps Discord from 400-dropping the message.
//   - FAILURE DEGRADES: a Discord 4xx/5xx is logged with the [discord-notify]
//     scope and NEVER thrown to the caller — approve/decline routes must not
//     500 because Discord hiccuped. The admin fan-out isolates per-recipient
//     failures.
//   - ROLE SYNC: assignDiscordRolesOnLink maps how the account signs in (the
//     Plex or Jellyfin subject, the synthetic @jellyfin.local email; a local or
//     OIDC account earns no server role) and its app role to the configured role
//     ids. It grants (PUT) the roles the user should have and revokes (DELETE)
//     every other role Summonarr manages. revokeDiscordRolesOnUnlink removes all
//     managed roles. Both skip invalid snowflakes (a snowflake is Discord's
//     numeric id format) and report "ok" / "skipped" / "failed".
//   - PRIVACY: an issue message, an issue resolution and a decline note are
//     private to their thread; a post in the shared channel pings without them.
//   - RATE LIMITS: a 429 is retried after Discord's own wait, a bounded number
//     of times, and never thrown to the caller.
//
// No DB or network: prisma.setting/prisma.user are shadowed in-memory
// (tests/_helpers.mts), globalThis.fetch is scripted, and dns/promises.lookup
// is stubbed so the safe-fetch SSRF resolver never issues a real lookup for
// discord.com. The feature-flag cache is invalidated per test (10s TTL would
// otherwise leak a flag value across tests). Dynamic imports keep the stubs
// ahead of the module graph (static imports would hoist — plex.test pattern).
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";

process.env.NEXTAUTH_SECRET ??= "unit-test-session-secret-0123456789abcdef";
process.env.TOKEN_ENCRYPTION_KEY ??= "ab".repeat(32); // prisma.ts pulls in token-crypto
process.env.DATABASE_URL ??= "postgresql://unit:unit@127.0.0.1:9/never_connects";

// ── DNS stub (safe-fetch resolves discord.com before fetching) ─────────────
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

// ── scripted fetch ──────────────────────────────────────────────────────────
type SentRequest = { url: string; method: string; headers: Headers; body: Record<string, unknown> | undefined };
const sent: SentRequest[] = [];
const okJson = (data: unknown) =>
  new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
// Default responder works for both call shapes: message posts only check res.ok,
// the DM-channel open additionally reads { id } from the body.
let respond: (url: string, init?: RequestInit) => Response | Promise<Response> = () =>
  okJson({ id: "999999999999999999" });

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const raw = init?.body;
  sent.push({
    url,
    method: init?.method ?? "GET",
    headers: new Headers(init?.headers),
    body: typeof raw === "string" && raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : undefined,
  });
  return respond(url, init);
}) as typeof fetch;

// Dynamic imports so the stubs above genuinely precede the module-graph load.
const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel } = await import("./_helpers.mts");
const { invalidateFeatureFlagCache } = await import("../src/lib/features.ts");
const {
  assignDiscordRolesOnLink,
  revokeDiscordRolesOnUnlink,
  notifyAdminsNewRequestDiscord,
  notifyAdminsNewIssueDiscord,
  notifyAdminsIssueMessage,
  notifyUserDownloadPending,
  notifyUserRequestAvailable,
  notifyUsersRequestsApproved,
  notifyUsersRequestsAvailable,
  notifyAdminsRequestComment,
  notifyUserRequestComment,
  notifyUserIssueMessage,
  notifyUserIssueResolved,
  notifyUsersRequestsDeclined,
  forgetDiscordDmChannelsForTests,
} = await import("../src/lib/discord-notify.ts");

// ── prisma stubs ────────────────────────────────────────────────────────────
// One Setting map serves BOTH the feature-flag read (findMany over FEATURE_KEYS)
// and the discord config reads — absent rows read as "unconfigured", and the
// discord flag defaults ON, so a bare map means "integration enabled, nothing
// configured".
const settings = new Map<string, string>();
shadowPrismaModel(prisma, "setting", {
  findMany: async (args: { where?: { key?: { in?: string[] } } }) => {
    const keys = args.where?.key?.in ?? [...settings.keys()];
    return keys.filter((k) => settings.has(k)).map((k) => ({ key: k, value: settings.get(k)! }));
  },
  findUnique: async (args: { where: { key: string } }) => {
    const v = settings.get(args.where.key);
    return v === undefined ? null : { key: args.where.key, value: v };
  },
});

type UserRow = Record<string, unknown>;
let userFindUniqueRow: UserRow | null = null;
let userFindManyRows: UserRow[] = [];
let userFindManyThrows = false; // user.findMany rejects (a busy pool)
const userFindUniqueCalls: unknown[] = [];
const userFindManyWheres: Array<Record<string, unknown>> = [];
const userFindManySelects: Array<Record<string, unknown> | undefined> = [];
shadowPrismaModel(prisma, "user", {
  findUnique: async (args: unknown) => { userFindUniqueCalls.push(args); return userFindUniqueRow; },
  findMany: async (args: { where: Record<string, unknown>; select?: Record<string, unknown> }) => {
    userFindManyWheres.push(args.where);
    userFindManySelects.push(args.select);
    if (userFindManyThrows) throw new Error("pool exhausted (unit test)");
    return userFindManyRows;
  },
});

// Cached TMDB title translations (guardrail 40a) — seeded per test; empty ⇒ every
// title stays English and nothing is fetched.
const translationRows = new Map<string, string>();
shadowPrismaModel(prisma, "tmdbCache", {
  findMany: async (args: { where: { key: { in: string[] } } }) =>
    args.where.key.in
      .filter((k) => translationRows.has(k))
      .map((k) => ({ key: k, data: translationRows.get(k)!, cachedAt: new Date(), expiresAt: new Date(Date.now() + 86_400_000) })),
  upsert: async () => ({}),
  deleteMany: async () => ({ count: 0 }),
});

function setSettings(map: Record<string, string>): void {
  settings.clear();
  for (const [k, v] of Object.entries(map)) settings.set(k, v);
}

const BOT = "test-bot-token";
const AUTH = `Bot ${BOT}`;
const API = "https://discord.com/api/v10";
const CHANNEL = "444444444444444444"; // discordNotifyChannelId
const ADMIN_CHANNEL = "445544554455445544"; // discordAdminRequestChannelId
const DID = "111111111111111111"; // a linked user's Discord id

// The role-sync input (DiscordRoleAccount): a Plex account by default.
type RoleAccount = Parameters<typeof assignDiscordRolesOnLink>[1];
const account = (over: Partial<RoleAccount> = {}): RoleAccount => ({
  email: "alice@example.com",
  role: "USER",
  plexUserId: "plex-1",
  jellyfinUserId: null,
  hasLocalCredentials: false,
  hasOidcAccount: false,
  ...over,
});

// A fully-notifiable linked user; individual tests flip fields off.
const linkedUser = (overrides: UserRow = {}): UserRow => ({
  discordId: DID,
  notifyOnApproved: true,
  notifyOnAvailable: true,
  notifyOnDeclined: true,
  notifyOnIssue: true,
  ...overrides,
});

beforeEach(() => {
  settings.clear();
  invalidateFeatureFlagCache(); // the 10s flag cache must not leak across tests
  sent.length = 0;
  warns.length = 0;
  errors.length = 0;
  userFindUniqueRow = null;
  userFindManyRows = [];
  userFindUniqueCalls.length = 0;
  userFindManyWheres.length = 0;
  userFindManySelects.length = 0;
  respond = () => okJson({ id: "999999999999999999" });
  translationRows.clear();
  forgetDiscordDmChannelsForTests();
});

// ── gating short-circuits ───────────────────────────────────────────────────

test("feature flag off: every entry point returns before any fetch or user read, even fully configured", async () => {
  setSettings({
    "feature.integration.discord": "false",
    discordBotToken: BOT,
    discordNotifyChannelId: CHANNEL,
    discordAdminRequestChannelId: ADMIN_CHANNEL,
    discordGuildId: "900000000000000001",
    discordLinkedRoleId: "900000000000000002",
  });
  userFindUniqueRow = linkedUser();

  await notifyUserDownloadPending("u1", "Dune", "MOVIE");
  await notifyAdminsNewRequestDiscord({ requestId: "r1", title: "Dune", mediaType: "MOVIE", requestedBy: "alice", note: null, posterPath: null });
  await notifyAdminsNewIssueDiscord({ issueId: "i1", title: "Dune", mediaType: "MOVIE", issueType: "OTHER", reportedBy: "alice", note: null, posterPath: null });
  await assignDiscordRolesOnLink(DID, account());
  await notifyAdminsIssueMessage("Dune", "alice", "hello");
  await notifyUsersRequestsApproved([{ requestedBy: "u1", title: "Dune", mediaType: "MOVIE" }]);

  assert.equal(sent.length, 0, "a disabled integration must never touch the network");
  assert.equal(userFindUniqueCalls.length, 0, "recipient lookup must not run when the flag is off");
  assert.equal(userFindManyWheres.length, 0);
});

test("half-configured: missing botToken / channel / valid snowflake all short-circuit before fetch", async () => {
  userFindUniqueRow = linkedUser();

  // Flag on (default), channel present, but no bot token → getConfig() null,
  // and the user row is never read (config gates BEFORE recipient resolution).
  setSettings({ discordNotifyChannelId: CHANNEL });
  await notifyUserDownloadPending("u1", "Dune", "MOVIE");
  await notifyUsersRequestsApproved([{ requestedBy: "u1", title: "Dune", mediaType: "MOVIE" }]);
  assert.equal(sent.length, 0);
  assert.equal(userFindUniqueCalls.length, 0);
  assert.equal(userFindManyWheres.length, 0);

  // Bot token but no admin-request channel → the admin post is skipped.
  setSettings({ discordBotToken: BOT });
  invalidateFeatureFlagCache();
  await notifyAdminsNewRequestDiscord({ requestId: "r1", title: "Dune", mediaType: "MOVIE", requestedBy: "alice", note: null, posterPath: null });
  assert.equal(sent.length, 0);

  // Admin channel configured but not a snowflake → skipped (never sent to Discord).
  setSettings({ discordBotToken: BOT, discordAdminRequestChannelId: "general" });
  invalidateFeatureFlagCache();
  await notifyAdminsNewRequestDiscord({ requestId: "r1", title: "Dune", mediaType: "MOVIE", requestedBy: "alice", note: null, posterPath: null });
  assert.equal(sent.length, 0);

  // Bot token but no notify channel → admin issue fan-out is channel-only, skips
  // without ever querying users.
  setSettings({ discordBotToken: BOT });
  invalidateFeatureFlagCache();
  await notifyAdminsIssueMessage("Dune", "alice", "hello");
  assert.equal(sent.length, 0);
  assert.equal(userFindManyWheres.length, 0);
});

// ── per-user notify: recipient resolution + transport split ────────────────

test("DM path (no channel configured): opens the DM channel then posts, with no mention content", async () => {
  setSettings({ discordBotToken: BOT });
  userFindManyRows = [{ id: "u1", discordId: DID }];
  respond = (url) =>
    url.endsWith("/users/@me/channels") ? okJson({ id: "222222222222222222" }) : okJson({});

  // An approval, one request or many, is this batch notifier's (request-notifications.ts).
  await notifyUsersRequestsApproved([{ requestedBy: "u1", title: "Dune", mediaType: "MOVIE" }]);

  assert.equal(sent.length, 2);
  const [open, msg] = sent;
  assert.equal(open.url, `${API}/users/@me/channels`);
  assert.equal(open.method, "POST");
  assert.equal(open.headers.get("authorization"), AUTH);
  assert.deepEqual(open.body, { recipient_id: DID });

  assert.equal(msg.url, `${API}/channels/222222222222222222/messages`);
  assert.equal(msg.method, "POST");
  assert.equal(msg.headers.get("authorization"), AUTH);
  const embeds = msg.body?.embeds as Array<Record<string, unknown>>;
  assert.equal(embeds.length, 1);
  assert.equal(embeds[0].color, 0x5865f2); // COLORS.approved
  assert.ok(String(embeds[0].title).startsWith("✅ Request Approved — Dune"));
  assert.ok(!("content" in (msg.body ?? {})), "a DM must not carry a mention — the channel IS the recipient");
});

test("channel path: one targeted post with the <@id> mention allowed explicitly and nothing else", async () => {
  setSettings({ discordBotToken: BOT, discordNotifyChannelId: CHANNEL });
  userFindUniqueRow = linkedUser();

  await notifyUserRequestAvailable("u1", "Dune *Part* Two", "MOVIE");

  assert.equal(sent.length, 1);
  const post = sent[0];
  assert.equal(post.url, `${API}/channels/${CHANNEL}/messages`);
  assert.equal(post.method, "POST");
  assert.equal(post.headers.get("authorization"), AUTH);
  assert.equal(post.body?.content, `<@${DID}>`);
  // parse:[] suppresses @everyone/@here; only the single target may ping.
  assert.deepEqual(post.body?.allowed_mentions, { parse: [], users: [DID] });
  const embed = (post.body?.embeds as Array<Record<string, unknown>>)[0];
  assert.equal(embed.color, 0x57f287); // COLORS.available
  // An embed TITLE does not render markdown (the one rule, escMd in
  // discord-notify.ts): the title is passed raw — escaping it would show the
  // backslashes. Descriptions and fields, which do render it, stay escaped.
  assert.ok(String(embed.title).includes("Dune *Part* Two"), String(embed.title));
  assert.ok(!String(embed.title).includes("\\"), String(embed.title));
});

test("every embed title is written raw, never markdown-escaped, across the senders", async () => {
  const { readFileSync } = await import("node:fs");
  const files = [
    "../src/lib/discord-notify.ts",
    "../src/lib/discord-interactions/reply.ts",
    "../src/lib/discord-interactions/components/admin-decision.ts",
    "../src/lib/discord-interactions/components/watchlist.ts",
  ];
  for (const f of files) {
    const source = readFileSync(new URL(f, import.meta.url), "utf8");
    // A `….title` / `….titleFromAdmin` catalog heading fed an escMd'd title.
    const embedTitleEscapes = source.match(/\.title(?:FromAdmin)?",\s*\{\s*title:\s*escMd\(/g) ?? [];
    assert.deepEqual(embedTitleEscapes, [], `${f}: an embed title passes through escMd`);
  }
});

// ── language ────────────────────────────────────────────────────────────────

test("a DM is written in the linked user's language; a shared-channel post uses the instance default", async () => {
  const before = process.env.SUMMONARR_DEFAULT_LOCALE;
  delete process.env.SUMMONARR_DEFAULT_LOCALE;
  try {
    // DM to a Spanish user → Spanish.
    const approve = () => notifyUsersRequestsApproved([{ requestedBy: "u1", title: "Dune", mediaType: "MOVIE" }]);
    setSettings({ discordBotToken: BOT });
    userFindManyRows = [{ id: "u1", discordId: DID, locale: "es" }];
    respond = (url) => (url.endsWith("/users/@me/channels") ? okJson({ id: "222222222222222222" }) : okJson({}));
    await approve();
    const dm = (sent[1].body?.embeds as Array<Record<string, unknown>>)[0];
    assert.equal(dm.title, "✅ Solicitud aprobada — Dune");
    assert.ok(String(dm.description).startsWith("Tu solicitud (**Película**) se aprobó"), String(dm.description));
    assert.ok(userFindManySelects[0]?.locale, "the locale rides the existing recipient read");

    // Same Spanish user, but the notify channel is configured → everyone reads
    // it, so it stays in the instance default (English here).
    sent.length = 0;
    setSettings({ discordBotToken: BOT, discordNotifyChannelId: CHANNEL });
    await approve();
    const shared = (sent[0].body?.embeds as Array<Record<string, unknown>>)[0];
    assert.equal(shared.title, "✅ Request Approved — Dune");

    // An instance default of "es" moves the shared channel to Spanish.
    sent.length = 0;
    process.env.SUMMONARR_DEFAULT_LOCALE = "es";
    userFindManyRows = [{ id: "u1", discordId: DID }];
    await approve();
    assert.equal((sent[0].body?.embeds as Array<Record<string, unknown>>)[0].title, "✅ Solicitud aprobada — Dune");
  } finally {
    if (before === undefined) delete process.env.SUMMONARR_DEFAULT_LOCALE;
    else process.env.SUMMONARR_DEFAULT_LOCALE = before;
  }
});

test("the media title follows the EMBED's language: the user's in a DM, the channel's in a shared post", async () => {
  const before = process.env.SUMMONARR_DEFAULT_LOCALE;
  delete process.env.SUMMONARR_DEFAULT_LOCALE;
  translationRows.set("movie:438631:i18n:v2", JSON.stringify({ es: { title: "Duna" } }));
  try {
    setSettings({ discordBotToken: BOT });
    userFindManyRows = [{ id: "u1", discordId: DID, locale: "es" }];
    respond = (url) => (url.endsWith("/users/@me/channels") ? okJson({ id: "222222222222222222" }) : okJson({}));
    await notifyUsersRequestsApproved([{ requestedBy: "u1", title: "Dune", mediaType: "MOVIE", tmdbId: 438631 }]);
    assert.equal((sent[1].body?.embeds as Array<Record<string, unknown>>)[0].title, "✅ Solicitud aprobada — Duna");

    // A shared channel is read in the instance default — an English embed must
    // not carry the Spanish requester's title.
    sent.length = 0;
    setSettings({ discordBotToken: BOT, discordNotifyChannelId: CHANNEL });
    await notifyUsersRequestsApproved([{ requestedBy: "u1", title: "Dune", mediaType: "MOVIE", tmdbId: 438631 }]);
    assert.equal((sent[0].body?.embeds as Array<Record<string, unknown>>)[0].title, "✅ Request Approved — Dune");

    // An instance default of "es" moves the channel — and its title — to Spanish.
    sent.length = 0;
    process.env.SUMMONARR_DEFAULT_LOCALE = "es";
    await notifyUsersRequestsApproved([{ requestedBy: "u1", title: "Dune", mediaType: "MOVIE", tmdbId: 438631 }]);
    assert.equal((sent[0].body?.embeds as Array<Record<string, unknown>>)[0].title, "✅ Solicitud aprobada — Duna");
  } finally {
    if (before === undefined) delete process.env.SUMMONARR_DEFAULT_LOCALE;
    else process.env.SUMMONARR_DEFAULT_LOCALE = before;
  }
});

test("recipient gating: no linked account or an opted-out preference sends nothing; other prefs stay independent", async () => {
  setSettings({ discordBotToken: BOT, discordNotifyChannelId: CHANNEL });

  // Opted out of approved notifications specifically (the download-pending
  // follow-up rides that preference)…
  userFindUniqueRow = linkedUser({ notifyOnApproved: false });
  await notifyUserDownloadPending("u1", "Dune", "MOVIE");
  assert.equal(sent.length, 0, "notifyOnApproved=false must gate the download-pending ping");

  // …while the available preference on the same user still delivers.
  await notifyUserRequestAvailable("u1", "Dune", "MOVIE");
  assert.equal(sent.length, 1, "an unrelated preference must not gate this event type");

  // No linked Discord account at all → nothing, no error noise.
  sent.length = 0;
  userFindUniqueRow = linkedUser({ discordId: null });
  await notifyUserDownloadPending("u1", "Dune", "MOVIE");
  assert.equal(sent.length, 0);
  assert.equal(errors.length, 0);
});

test("a failed Discord post degrades to a [discord-notify] error log and never throws to the caller", async () => {
  setSettings({ discordBotToken: BOT, discordNotifyChannelId: CHANNEL });
  userFindUniqueRow = linkedUser();
  respond = () => new Response("Missing Access", { status: 403 });

  await notifyUserDownloadPending("u1", "Dune", "MOVIE"); // must resolve, not reject
  assert.equal(sent.length, 1, "the post was attempted");
  assert.ok(
    errors.some((e) => e.includes("[discord-notify] Failed to send notification:") && e.includes("403")),
    "the failure must be logged with scope + status",
  );
});

test("embed titles are clamped to 256 chars at the send boundary (Discord 400-drops longer ones)", async () => {
  setSettings({ discordBotToken: BOT, discordNotifyChannelId: CHANNEL });
  userFindUniqueRow = linkedUser();

  await notifyUserDownloadPending("u1", "x".repeat(300), "MOVIE");

  const embed = (sent[0].body?.embeds as Array<Record<string, unknown>>)[0];
  const title = String(embed.title);
  assert.equal(title.length, 256);
  assert.ok(title.endsWith("…"), "the clamp marks truncation with an ellipsis");
});

// ── admin channel posts (new request / new issue) ───────────────────────────

test("notifyAdminsNewRequestDiscord: exact channel URL, approve/decline button ids, blockquoted note, suppressed mentions", async () => {
  setSettings({ discordBotToken: BOT, discordAdminRequestChannelId: ADMIN_CHANNEL });

  await notifyAdminsNewRequestDiscord({
    requestId: "req-42",
    title: "Dune",
    mediaType: "MOVIE",
    requestedBy: "alice",
    note: "line one\nline two",
    posterPath: "/dune.jpg",
  });

  assert.equal(sent.length, 1);
  const post = sent[0];
  assert.equal(post.url, `${API}/channels/${ADMIN_CHANNEL}/messages`);
  assert.equal(post.method, "POST");
  assert.equal(post.headers.get("authorization"), AUTH);
  assert.deepEqual(post.body?.allowed_mentions, { parse: [] }); // channel-wide post pings nobody

  const embed = (post.body?.embeds as Array<Record<string, unknown>>)[0];
  assert.equal(embed.color, 0xfee75c); // COLORS.pending
  assert.ok(String(embed.title).startsWith("📥 New Request — Dune"));
  // Every note line stays inside the blockquote (a bare second line would
  // render as normal channel text).
  assert.ok(String(embed.description).includes("\n> line one\n> line two"));
  assert.deepEqual(embed.thumbnail, { url: "https://image.tmdb.org/t/p/w185/dune.jpg" });

  // The interaction handler dispatches on these custom_ids — they are the wire contract.
  const rows = post.body?.components as Array<{ components: Array<{ custom_id: string; label: string }> }>;
  assert.deepEqual(
    rows[0].components.map((c) => c.custom_id),
    ["admin_approve:req-42", "admin_decline:req-42"],
  );
});

test("notifyAdminsNewIssueDiscord: same admin channel, human issue-type label, and NO action buttons", async () => {
  setSettings({ discordBotToken: BOT, discordAdminRequestChannelId: ADMIN_CHANNEL });

  await notifyAdminsNewIssueDiscord({
    issueId: "i-7",
    title: "Dune",
    mediaType: "MOVIE",
    issueType: "MISSING_SUBTITLES",
    reportedBy: "bob",
    note: null,
    posterPath: null,
  });

  assert.equal(sent.length, 1);
  const post = sent[0];
  assert.equal(post.url, `${API}/channels/${ADMIN_CHANNEL}/messages`);
  const embed = (post.body?.embeds as Array<Record<string, unknown>>)[0];
  assert.equal(embed.color, 0xeb459e); // COLORS.issue
  assert.ok(String(embed.title).startsWith("🛠️ New Issue — Dune"));
  assert.ok(String(embed.description).includes("Missing subtitles"), "ISSUE_TYPE_LABELS mapping applied");
  // Issues are triaged in-app (claim/resolve/reply) — no embed actions.
  assert.ok(!("components" in (post.body ?? {})));
});

// ── notifyAdminsIssueMessage: fan-out recipient selection ───────────────────

test("admin fan-out selects by MANAGE_ISSUES (role preset or explicit bit) and excludes the acting user via the query", async () => {
  setSettings({ discordBotToken: BOT, discordNotifyChannelId: CHANNEL });
  userFindManyRows = [
    { discordId: "555555555555555555", role: "ADMIN", permissions: 1n }, // ADMIN superbit
    { discordId: "666666666666666666", role: "USER", permissions: 0n }, // USER preset — no MANAGE_ISSUES
    { discordId: "777777777777777777", role: "ISSUE_ADMIN", permissions: 0n }, // preset carries MANAGE_ISSUES
    { discordId: "888888888888888888", role: "USER", permissions: 8n }, // explicit MANAGE_ISSUES bit
  ];

  await notifyAdminsIssueMessage("Dune", "bob", "the audio is wrong", { excludeUserId: "u-author" });

  // The DB query itself carries the recipient policy: linked, opted-in, not the author.
  assert.equal(userFindManyWheres.length, 1);
  assert.deepEqual(userFindManyWheres[0], {
    discordId: { not: null },
    notifyOnIssue: true,
    deactivatedAt: null, // disabled accounts keep their Discord link (guardrail 33)
    id: { not: "u-author" },
  });

  // Only the three MANAGE_ISSUES holders get a targeted channel post.
  assert.deepEqual(
    sent.map((s) => s.body?.content),
    ["<@555555555555555555>", "<@777777777777777777>", "<@888888888888888888>"],
  );
  for (const s of sent) {
    assert.equal(s.url, `${API}/channels/${CHANNEL}/messages`);
    const embed = (s.body?.embeds as Array<Record<string, unknown>>)[0];
    assert.ok(String(embed.title).startsWith("💬 User Reply on Issue — Dune"), "default heading is the user-reply variant");
    // Every linked user reads the shared channel; the issue thread is private.
    assert.ok(!JSON.stringify(s.body).includes("the audio is wrong"), "the message body never reaches the shared channel");
    assert.match(String(embed.description), /Open the issue in Summonarr/);
  }
});

test("admin fan-out: restrictToUserId narrows the query, fromAdmin flips the heading, restrict==exclude is a no-op", async () => {
  setSettings({ discordBotToken: BOT, discordNotifyChannelId: CHANNEL });

  // restrictToUserId === excludeUserId → the sole allowed recipient is the one
  // being excluded — return before even querying users.
  await notifyAdminsIssueMessage("Dune", "admin-jane", "resolved it", {
    restrictToUserId: "u-1",
    excludeUserId: "u-1",
    fromAdmin: true,
  });
  assert.equal(userFindManyWheres.length, 0);
  assert.equal(sent.length, 0);

  userFindManyRows = [{ discordId: "555555555555555555", role: "ADMIN", permissions: 1n }];
  await notifyAdminsIssueMessage("Dune", "admin-jane", "resolved it", {
    restrictToUserId: "u-claimer",
    fromAdmin: true,
  });
  assert.deepEqual(userFindManyWheres[0], {
    discordId: { not: null },
    notifyOnIssue: true,
    deactivatedAt: null, // disabled accounts keep their Discord link (guardrail 33)
    id: "u-claimer",
  });
  const embed = (sent[0].body?.embeds as Array<Record<string, unknown>>)[0];
  assert.ok(String(embed.title).startsWith("💬 Admin Reply on Issue — Dune"));
});

test("admin fan-out: a name-less author is described by role in the shared channel, in both directions", async () => {
  setSettings({ discordBotToken: BOT, discordNotifyChannelId: CHANNEL });
  userFindManyRows = [{ discordId: "555555555555555555", role: "ADMIN", permissions: 1n }];

  await notifyAdminsIssueMessage("Dune", null, "on it", { fromAdmin: true });
  await notifyAdminsIssueMessage("Dune", null, "still broken");
  await notifyAdminsIssueMessage("Dune", "Jane", "on it", { fromAdmin: true });

  const descriptions = sent.map((s) => String((s.body?.embeds as Array<Record<string, unknown>>)[0].description));
  assert.deepEqual(descriptions, [
    "An admin replied. Open the issue in Summonarr to read the message.",
    "The reporter added a message. Open the issue in Summonarr to read it.",
    "**Jane** replied. Open the issue in Summonarr to read the message.",
  ]);
});

test("the issue-reply announcer hands the shared-channel Discord ping the display name, never the email-fallback name", async () => {
  // Every linked user reads the shared channel, and authorName falls back to the
  // author's sign-in email.
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("../src/lib/issue-reply-notify.ts", import.meta.url), "utf8");
  const calls = source.match(/notifyAdminsIssueMessage\(([^)]*)\)/g) ?? [];
  assert.equal(calls.length, 1, "one call site");
  assert.match(calls[0], /^notifyAdminsIssueMessage\(issue\.title, a\.authorDisplayName,/);
  assert.ok(!calls[0].includes("a.authorName"), calls[0]);
});

test("admin fan-out isolates per-recipient failures: one 500 doesn't stop the rest and only logs", async () => {
  setSettings({ discordBotToken: BOT, discordNotifyChannelId: CHANNEL });
  userFindManyRows = [
    { discordId: "555555555555555555", role: "ADMIN", permissions: 1n },
    { discordId: "777777777777777777", role: "ADMIN", permissions: 1n },
  ];
  let calls = 0;
  respond = () => (++calls === 1 ? new Response("boom", { status: 500 }) : okJson({}));

  await notifyAdminsIssueMessage("Dune", "bob", "hello"); // must resolve

  assert.equal(sent.length, 2, "the second admin is still notified");
  assert.equal(sent[1].body?.content, "<@777777777777777777>");
  assert.ok(errors.some((e) => e.includes("[discord-notify] Failed to notify admin:") && e.includes("500")));
});

// ── assignDiscordRolesOnLink ────────────────────────────────────────────────

test("role assignment maps provider + app role to role ids and skips non-snowflake config values", async () => {
  const guild = "900000000000000001";
  const roleCfg = {
    discordBotToken: BOT,
    discordGuildId: guild,
    discordLinkedRoleId: "900000000000000002",
    discordPlexRoleId: "900000000000000003",
    discordJellyfinRoleId: "900000000000000004",
    discordAdminRoleId: "900000000000000005",
    discordIssueAdminRoleId: "900000000000000006",
  };

  // Role sync is a DIFF over the roles Summonarr manages: the roles the user
  // should have are PUT, and any OTHER managed role is DELETEd. Add-only sync
  // left a demoted admin holding their Discord admin role forever. Roles the
  // operator granted by hand are not in the managed set and are never touched.
  const byMethod = (m: string) =>
    sent.filter((s) => s.method === m).map((s) => s.url.split("/roles/")[1]).sort();

  // Plex account (Plex subject id), plain USER → linked + plex granted; the
  // jellyfin, admin and issue-admin roles are managed-but-not-desired, so they
  // are revoked.
  setSettings(roleCfg);
  assert.equal(await assignDiscordRolesOnLink(DID, account()), "ok");
  assert.deepEqual(byMethod("PUT"), ["900000000000000002", "900000000000000003"]);
  assert.deepEqual(byMethod("DELETE"), ["900000000000000004", "900000000000000005", "900000000000000006"]);
  assert.deepEqual(
    sent.filter((s) => s.method === "PUT").map((s) => s.url),
    [
      `${API}/guilds/${guild}/members/${DID}/roles/900000000000000002`,
      `${API}/guilds/${guild}/members/${DID}/roles/900000000000000003`,
    ],
  );
  for (const s of sent) {
    assert.ok(s.method === "PUT" || s.method === "DELETE");
    assert.equal(s.headers.get("authorization"), AUTH);
  }

  // Jellyfin account (synthetic @jellyfin.local email), ISSUE_ADMIN →
  // linked + jellyfin + issue-admin roles.
  sent.length = 0;
  await assignDiscordRolesOnLink(DID, account({ email: "jellyfin-bob@jellyfin.local", plexUserId: null, jellyfinUserId: "jf-bob", role: "ISSUE_ADMIN" }));
  assert.deepEqual(byMethod("PUT"), ["900000000000000002", "900000000000000004", "900000000000000006"]);
  // The plex role is revoked on a Plex→Jellyfin switch, and the full-admin role
  // is revoked for an ISSUE_ADMIN — both previously accumulated silently.
  assert.deepEqual(byMethod("DELETE"), ["900000000000000003", "900000000000000005"]);

  // A non-snowflake configured role id is filtered out instead of sent to Discord.
  sent.length = 0;
  setSettings({ ...roleCfg, discordPlexRoleId: "plex-members" });
  invalidateFeatureFlagCache();
  await assignDiscordRolesOnLink(DID, account());
  // The non-snowflake plex id is filtered out of BOTH sets — it is never granted
  // and never revoked, so a malformed config value can't produce a Discord call.
  assert.deepEqual(byMethod("PUT"), ["900000000000000002"]);
  assert.deepEqual(byMethod("DELETE"), ["900000000000000004", "900000000000000005", "900000000000000006"]);
});

test("the server role follows how the account signs in: none for a local or OIDC account, Plex only for Plex", async () => {
  const guild = "900000000000000001";
  setSettings({
    discordBotToken: BOT,
    discordGuildId: guild,
    discordLinkedRoleId: "900000000000000002",
    discordPlexRoleId: "900000000000000003",
    discordJellyfinRoleId: "900000000000000004",
  });
  const byMethod = (m: string) =>
    sent.filter((s) => s.method === m).map((s) => s.url.split("/roles/")[1]).sort();

  // A local-password account with a real email signs in through neither
  // server: the linked role only, and BOTH server roles are revoked. It used to
  // get the Plex role for not having a @jellyfin.local address.
  await assignDiscordRolesOnLink(DID, account({ plexUserId: null, hasLocalCredentials: true }));
  assert.deepEqual(byMethod("PUT"), ["900000000000000002"]);
  assert.deepEqual(byMethod("DELETE"), ["900000000000000003", "900000000000000004"]);

  // An OIDC account: the same.
  sent.length = 0;
  await assignDiscordRolesOnLink(DID, account({ plexUserId: null, hasOidcAccount: true }));
  assert.deepEqual(byMethod("PUT"), ["900000000000000002"]);

  // A Jellyfin subject id earns the Jellyfin role even with a real email.
  sent.length = 0;
  await assignDiscordRolesOnLink(DID, account({ plexUserId: null, jellyfinUserId: "jf-1" }));
  assert.deepEqual(byMethod("PUT"), ["900000000000000002", "900000000000000004"]);

  // A legacy Plex row (no subject id yet, no password, no OIDC) still reads as Plex.
  sent.length = 0;
  await assignDiscordRolesOnLink(DID, account({ plexUserId: null }));
  assert.deepEqual(byMethod("PUT"), ["900000000000000002", "900000000000000003"]);
});

test("unlink revokes every managed role — and only the managed ones", async () => {
  const guild = "900000000000000001";
  setSettings({
    discordBotToken: BOT,
    discordGuildId: guild,
    discordLinkedRoleId: "900000000000000002",
    discordPlexRoleId: "900000000000000003",
    discordJellyfinRoleId: "900000000000000004",
    discordAdminRoleId: "900000000000000005",
    discordIssueAdminRoleId: "900000000000000006",
  });
  invalidateFeatureFlagCache();

  await revokeDiscordRolesOnUnlink(DID);

  // The role diff in assignDiscordRolesOnLink only runs while an account is
  // LINKED, so without this an unlinked user kept every role Summonarr ever
  // granted — the admin role included — with no way to lose it.
  assert.deepEqual(
    sent.map((s) => s.url.split("/roles/")[1]).sort(),
    [
      "900000000000000002",
      "900000000000000003",
      "900000000000000004",
      "900000000000000005",
      "900000000000000006",
    ],
  );
  for (const s of sent) {
    assert.equal(s.method, "DELETE");
    assert.equal(s.headers.get("authorization"), AUTH);
  }

  // A non-snowflake configured id is filtered out rather than sent to Discord,
  // and an unconfigured guild is a pure no-op.
  sent.length = 0;
  setSettings({ discordBotToken: BOT, discordGuildId: guild, discordAdminRoleId: "not-a-snowflake" });
  invalidateFeatureFlagCache();
  await revokeDiscordRolesOnUnlink(DID);
  assert.equal(sent.length, 0, "no managed role ids are valid → nothing to revoke");

  sent.length = 0;
  setSettings({ discordBotToken: BOT, discordLinkedRoleId: "900000000000000002" });
  invalidateFeatureFlagCache();
  await revokeDiscordRolesOnUnlink(DID);
  assert.equal(sent.length, 0, "no guild configured → zero fetches");
});

test("role assignment: no guild config or invalid member id → zero fetches; a failed PUT only logs", async () => {
  // Bot token but no guild → nothing to do.
  setSettings({ discordBotToken: BOT, discordLinkedRoleId: "900000000000000002" });
  assert.equal(await assignDiscordRolesOnLink(DID, account()), "skipped");
  assert.equal(sent.length, 0);

  // Guild configured but the (external-input) Discord user id is not a snowflake.
  setSettings({
    discordBotToken: BOT,
    discordGuildId: "900000000000000001",
    discordLinkedRoleId: "900000000000000002",
  });
  invalidateFeatureFlagCache();
  await assignDiscordRolesOnLink("not-a-snowflake", account());
  assert.equal(sent.length, 0);

  // A Discord-side failure is logged per role, never thrown — and reported.
  respond = () => new Response("Missing Permissions", { status: 403 });
  assert.equal(await assignDiscordRolesOnLink(DID, account()), "failed");
  assert.equal(sent.length, 1);
  assert.ok(errors.some((e) => e.includes("[discord-notify] Failed to assign role") && e.includes("403")));
});

// ── bulk approved fan-out ───────────────────────────────────────────────────

test("bulk approve: dedups requesters in one opt-in query, posts per REQUEST, and silently skips unresolvable users", async () => {
  setSettings({ discordBotToken: BOT, discordNotifyChannelId: CHANNEL });
  userFindManyRows = [
    { id: "u1", discordId: "111111111111111111" },
    { id: "u2", discordId: "222222222222222222" },
    // u3 absent: no linked discord or opted out — the query already filtered it.
  ];

  await notifyUsersRequestsApproved([
    { requestedBy: "u1", title: "Alpha", mediaType: "MOVIE" },
    { requestedBy: "u1", title: "Beta", mediaType: "TV" },
    { requestedBy: "u2", title: "Gamma", mediaType: "MOVIE" },
    { requestedBy: "u3", title: "Delta", mediaType: "MOVIE" },
  ]);

  // One user query: deduped ids, linked + opted-in filters in the WHERE.
  assert.equal(userFindManyWheres.length, 1);
  assert.deepEqual(userFindManyWheres[0], {
    id: { in: ["u1", "u2", "u3"] },
    discordId: { not: null },
    notifyOnApproved: true,
    deactivatedAt: null,
  });

  // One post per resolvable REQUEST (u1 gets two), none for u3.
  assert.deepEqual(
    sent.map((s) => [s.body?.content, String((s.body?.embeds as Array<Record<string, unknown>>)[0].title)] as const),
    [
      ["<@111111111111111111>", "✅ Request Approved — Alpha"],
      ["<@111111111111111111>", "✅ Request Approved — Beta"],
      ["<@222222222222222222>", "✅ Request Approved — Gamma"],
    ],
  );
});

test("bulk approve: an empty batch is a pure no-op (no config read, no query, no fetch)", async () => {
  setSettings({ discordBotToken: BOT, discordNotifyChannelId: CHANNEL });
  await notifyUsersRequestsApproved([]);
  assert.equal(sent.length, 0);
  assert.equal(userFindManyWheres.length, 0);
});

// ── request comments (guardrail 14e: the thread is private) ─────────────────

test("a requester's comment pings managers in the ADMIN channel — never the shared notification channel", async () => {
  setSettings({ discordBotToken: BOT, discordNotifyChannelId: CHANNEL, discordAdminRequestChannelId: ADMIN_CHANNEL });
  userFindManyRows = [
    { discordId: "555555555555555555", role: "ADMIN", permissions: 1n },
    { discordId: "666666666666666666", role: "USER", permissions: 0n }, // no MANAGE_REQUESTS
  ];

  await notifyAdminsRequestComment("Dune", "user@example.com", "my phone is 555", { excludeUserId: "u-req" });

  assert.equal(sent.length, 1, "one targeted post per request manager");
  assert.equal(sent[0].url, `${API}/channels/${ADMIN_CHANNEL}/messages`);
  assert.ok(!sent.some((r) => r.url.includes(CHANNEL)), "the comment text never reaches the shared channel");
  assert.equal(sent[0].body?.content, "<@555555555555555555>");
  assert.deepEqual(sent[0].body?.allowed_mentions, { parse: [], users: ["555555555555555555"] });
});

test("a requester's comment with NO admin channel configured posts nowhere, even with a shared channel set", async () => {
  setSettings({ discordBotToken: BOT, discordNotifyChannelId: CHANNEL });
  userFindManyRows = [{ discordId: "555555555555555555", role: "ADMIN", permissions: 1n }];

  await notifyAdminsRequestComment("Dune", "bob", "private text");

  assert.equal(sent.length, 0);
  assert.equal(userFindManyWheres.length, 0, "short-circuits before the manager read");
});

test("a manager's reply in the SHARED channel pings the requester without the comment text; a DM carries it", async () => {
  setSettings({ discordBotToken: BOT, discordNotifyChannelId: CHANNEL });
  userFindUniqueRow = linkedUser({ notifyOnComment: true });

  await notifyUserRequestComment("u1", "Dune", "Admin", "the private reply");

  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, `${API}/channels/${CHANNEL}/messages`);
  assert.equal(sent[0].body?.content, `<@${DID}>`, "the requester is still pinged");
  const shared = JSON.stringify(sent[0].body);
  assert.ok(!shared.includes("the private reply"), "no comment text in a channel every linked user reads");

  sent.length = 0;
  setSettings({ discordBotToken: BOT }); // no channel ⇒ DM
  await notifyUserRequestComment("u1", "Dune", "Admin", "the private reply");
  const dm = sent.find((r) => r.url.endsWith("/messages"));
  assert.ok(dm && JSON.stringify(dm.body).includes("the private reply"), "a DM is private, so it carries the text");
});

// ── private text stays out of the shared channel (guardrail 14e's rule) ─────

test("an issue reply in the SHARED channel pings the reporter without the message; a DM carries it", async () => {
  setSettings({ discordBotToken: BOT, discordNotifyChannelId: CHANNEL });
  userFindUniqueRow = linkedUser();

  await notifyUserIssueMessage("u1", "Dune", "Admin", "your private reply");

  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, `${API}/channels/${CHANNEL}/messages`);
  assert.equal(sent[0].body?.content, `<@${DID}>`, "the reporter is still pinged");
  assert.ok(!JSON.stringify(sent[0].body).includes("your private reply"), "no message text in a channel every linked user reads");

  sent.length = 0;
  setSettings({ discordBotToken: BOT }); // no channel ⇒ DM
  respond = (url) => (url.endsWith("/users/@me/channels") ? okJson({ id: "222222222222222222" }) : okJson({}));
  await notifyUserIssueMessage("u1", "Dune", "Admin", "your private reply");
  const dm = sent.find((r) => r.url.endsWith("/messages"));
  assert.ok(dm && JSON.stringify(dm.body).includes("your private reply"), "a DM is private, so it carries the text");
});

test("an issue resolution and a decline note stay out of the shared channel; a DM carries them", async () => {
  setSettings({ discordBotToken: BOT, discordNotifyChannelId: CHANNEL });
  userFindUniqueRow = linkedUser();

  await notifyUserIssueResolved("u1", "Dune", "MOVIE", "re-encoded the private file");
  userFindManyRows = [{ id: "u1", discordId: DID }];
  // A decline's note: the row's own (what every decline sends), or a batch-wide one.
  await notifyUsersRequestsDeclined([{ requestedBy: "u1", title: "Dune", mediaType: "MOVIE", adminNote: "a private note" }]);
  await notifyUsersRequestsDeclined([{ requestedBy: "u1", title: "Dune", mediaType: "MOVIE" }], "a private batch note");

  assert.equal(sent.length, 3);
  for (const post of sent) {
    assert.equal(post.url, `${API}/channels/${CHANNEL}/messages`);
    const text = JSON.stringify(post.body);
    assert.ok(!text.includes("private"), `private text in the shared channel: ${text}`);
    assert.match(String((post.body?.embeds as Array<Record<string, unknown>>)[0].description), /Open the (issue|request) in Summonarr/);
  }

  sent.length = 0;
  setSettings({ discordBotToken: BOT });
  respond = (url) => (url.endsWith("/users/@me/channels") ? okJson({ id: "222222222222222222" }) : okJson({}));
  await notifyUserIssueResolved("u1", "Dune", "MOVIE", "re-encoded the private file");
  await notifyUsersRequestsDeclined([{ requestedBy: "u1", title: "Dune", mediaType: "MOVIE", adminNote: "a private note" }]);
  const dms = sent.filter((r) => r.url.endsWith("/messages")).map((r) => JSON.stringify(r.body));
  assert.ok(dms.some((d) => d.includes("re-encoded the private file")));
  assert.ok(dms.some((d) => d.includes("a private note")));
});

// ── Discord rate limits ──────────────────────────────────────────────────────

test("a 429 is retried after Discord's retry_after, then sent; the caller never sees it", async () => {
  setSettings({ discordBotToken: BOT, discordNotifyChannelId: CHANNEL });
  userFindUniqueRow = linkedUser();
  let calls = 0;
  respond = () => (++calls === 1
    ? new Response(JSON.stringify({ message: "You are being rate limited.", retry_after: 0.02, global: false }), { status: 429, headers: { "content-type": "application/json" } })
    : okJson({}));

  await notifyUserDownloadPending("u1", "Dune", "MOVIE");

  assert.equal(sent.length, 2, "the same post, sent again once Discord's wait passed");
  assert.deepEqual(sent[0].body, sent[1].body);
  assert.deepEqual(errors, [], "a retried 429 that then lands is not a failure");
});

test("the Retry-After header is honoured too, and retries are bounded: a channel that keeps answering 429 is logged, not thrown", async () => {
  setSettings({ discordBotToken: BOT, discordNotifyChannelId: CHANNEL });
  userFindUniqueRow = linkedUser();
  respond = () => new Response("slow down", { status: 429, headers: { "retry-after": "0.01" } });

  await notifyUserDownloadPending("u1", "Dune", "MOVIE"); // must resolve

  assert.equal(sent.length, 4, "one send plus three retries, then the 429 is the answer");
  assert.ok(errors.some((e) => e.includes("[discord-notify] Failed to send notification:") && e.includes("429")));
});

test("a 429 asking for a wait past the budget is not retried", { timeout: 10_000 }, async () => {
  setSettings({ discordBotToken: BOT, discordNotifyChannelId: CHANNEL });
  userFindUniqueRow = linkedUser();
  respond = () => new Response(JSON.stringify({ retry_after: 600 }), { status: 429, headers: { "content-type": "application/json" } });

  const started = Date.now();
  await notifyUserDownloadPending("u1", "Dune", "MOVIE");
  assert.equal(sent.length, 1, "ten minutes is not worth holding a notification for");
  assert.ok(Date.now() - started < 5_000);
  assert.ok(errors.some((e) => e.includes("429")));
});

test("a bucket that reports nothing left holds the next post on that channel until it resets", async () => {
  setSettings({ discordBotToken: BOT, discordNotifyChannelId: CHANNEL });
  userFindUniqueRow = linkedUser();
  const at: number[] = [];
  respond = () => {
    at.push(Date.now());
    return new Response("{}", {
      status: 200,
      headers: { "content-type": "application/json", "x-ratelimit-remaining": at.length === 1 ? "0" : "4", "x-ratelimit-reset-after": "0.15" },
    });
  };

  await notifyUserDownloadPending("u1", "Dune", "MOVIE");
  await notifyUserDownloadPending("u1", "Dune", "MOVIE");

  assert.equal(at.length, 2);
  assert.ok(at[1] - at[0] >= 120, `the second post waited for the bucket (${at[1] - at[0]}ms)`);
});

// ── delivery details ────────────────────────────────────────────────────────

test("a notify channel id that is not a snowflake falls back to DMs and is warned about once", async () => {
  setSettings({ discordBotToken: BOT, discordNotifyChannelId: "general" });
  userFindUniqueRow = linkedUser();
  respond = (url) => (url.endsWith("/users/@me/channels") ? okJson({ id: "222222222222222222" }) : okJson({}));
  await notifyUserRequestAvailable("u1", "Dune", "MOVIE");
  await notifyUserRequestAvailable("u1", "Dune", "MOVIE");
  assert.ok(sent.every((r) => !r.url.includes("/channels/general")), "never posted to the bad id");
  assert.equal(sent.filter((r) => r.url === `${API}/channels/222222222222222222/messages`).length, 2, "both went out as DMs");
  assert.equal(warns.filter((w) => w.includes("discordNotifyChannelId")).length, 1);
});

test("a DM channel is opened once per user and reused; an open answering no id sends nothing", async () => {
  setSettings({ discordBotToken: BOT });
  userFindUniqueRow = linkedUser();
  respond = (url) => (url.endsWith("/users/@me/channels") ? okJson({ id: "222222222222222222" }) : okJson({}));
  await notifyUserRequestAvailable("u1", "Dune", "MOVIE");
  await notifyUserRequestAvailable("u1", "Dune", "MOVIE");
  assert.equal(sent.filter((r) => r.url.endsWith("/users/@me/channels")).length, 1);
  assert.equal(sent.filter((r) => r.url.endsWith("/messages")).length, 2);

  forgetDiscordDmChannelsForTests();
  sent.length = 0;
  respond = (url) => (url.endsWith("/users/@me/channels") ? okJson({}) : okJson({}));
  await notifyUserRequestAvailable("u1", "Dune", "MOVIE");
  assert.deepEqual(sent.map((r) => r.url), [`${API}/users/@me/channels`], "no post to /channels/undefined");
  assert.ok(errors.some((e) => e.includes("no channel id")));
});

test("a replaced bot token opens its own DM channel: the old bot's channel is refused to the new one", async () => {
  userFindUniqueRow = linkedUser();
  const NEW_BOT = `${BOT}-replaced`;
  const channelOf: Record<string, string> = { [`Bot ${BOT}`]: "222222222222222222", [`Bot ${NEW_BOT}`]: "333333333333333333" };
  respond = (url, init) => {
    const channel = channelOf[new Headers(init?.headers).get("authorization") ?? ""];
    return url.endsWith("/users/@me/channels") ? okJson({ id: channel }) : okJson({});
  };
  setSettings({ discordBotToken: BOT });
  await notifyUserRequestAvailable("u1", "Dune", "MOVIE");
  setSettings({ discordBotToken: NEW_BOT });
  await notifyUserRequestAvailable("u1", "Dune", "MOVIE");
  assert.deepEqual(
    sent.filter((r) => r.url.endsWith("/messages")).map((r) => r.url),
    [`${API}/channels/222222222222222222/messages`, `${API}/channels/333333333333333333/messages`],
  );
});

test("a multi-line message keeps every line inside the quote in a DM", async () => {
  setSettings({ discordBotToken: BOT });
  userFindUniqueRow = linkedUser();
  respond = (url) => (url.endsWith("/users/@me/channels") ? okJson({ id: "222222222222222222" }) : okJson({}));
  await notifyUserIssueMessage("u1", "Dune", "Admin", "first line\nsecond line");
  const dm = sent.find((r) => r.url.endsWith("/messages"))!;
  const description = String((dm.body?.embeds as Array<Record<string, unknown>>)[0].description);
  assert.match(description, /> first line\n> second line$/);
});

test("the admin fan-out posts to the channel at most five at a time", async () => {
  setSettings({ discordBotToken: BOT, discordNotifyChannelId: CHANNEL });
  userFindManyRows = Array.from({ length: 7 }, (_, i) => ({ discordId: `55555555555555555${i}`, role: "ADMIN", permissions: 1n }));
  let inFlight = 0;
  let peak = 0;
  respond = async () => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setImmediate(r));
    inFlight--;
    return okJson({});
  };
  await notifyAdminsIssueMessage("Dune", "bob", "hello");
  assert.equal(sent.length, 7);
  assert.ok(peak <= 5, `peak in flight was ${peak}`);
});

// ═══ Failure reporting (guardrail 14f) ══════════════════════════════════════
// The batch notifiers answer the indexes of the requests whose send failed in a
// way worth repeating, so the outbox keeps exactly those owed.

const { DiscordSendError, isTransientDiscordFailure } = await import("../src/lib/discord-notify.ts");

test("isTransientDiscordFailure: no answer, 429 and 5xx are worth repeating; a 4xx is Discord's decision", () => {
  assert.equal(isTransientDiscordFailure(new Error("socket hang up")), true);
  assert.equal(isTransientDiscordFailure(new DiscordSendError("x", null)), true);
  assert.equal(isTransientDiscordFailure(new DiscordSendError("x", 429)), true);
  assert.equal(isTransientDiscordFailure(new DiscordSendError("x", 500)), true);
  assert.equal(isTransientDiscordFailure(new DiscordSendError("x", 503)), true);
  assert.equal(isTransientDiscordFailure(new DiscordSendError("x", 400)), false);
  assert.equal(isTransientDiscordFailure(new DiscordSendError("x", 403)), false);
  assert.equal(isTransientDiscordFailure(new DiscordSendError("x", 404)), false);
});

test("batch notify answers the indexes that FAILED and can be repeated: a 500 and a dropped connection, never a 403 or a delivered post", async () => {
  setSettings({ discordBotToken: BOT, discordNotifyChannelId: CHANNEL });
  userFindManyRows = [
    { id: "u-ok", discordId: "111111111111111111" },
    { id: "u-500", discordId: "222222222222222222" },
    { id: "u-403", discordId: "333333333333333333" },
    { id: "u-net", discordId: "444444444444444444" },
  ];
  const before = respond;
  respond = (_url, init) => {
    const body = String(init?.body ?? "");
    if (body.includes("222222222222222222")) return new Response("upstream down", { status: 500 });
    if (body.includes("333333333333333333")) return new Response(JSON.stringify({ message: "Missing Access" }), { status: 403 });
    if (body.includes("444444444444444444")) throw new Error("socket hang up");
    return okJson({ id: "999999999999999999" });
  };
  try {
    const failed = await notifyUsersRequestsAvailable([
      { requestedBy: "u-ok", title: "A", mediaType: "MOVIE" },
      { requestedBy: "u-500", title: "B", mediaType: "MOVIE" },
      { requestedBy: "u-403", title: "C", mediaType: "MOVIE" },
      { requestedBy: "u-net", title: "D", mediaType: "MOVIE" },
      { requestedBy: "u-unlinked", title: "E", mediaType: "MOVIE" },
    ]);
    assert.deepEqual(failed, [1, 3]);
  } finally {
    respond = before;
  }
});

test("batch notify in DM mode: a 4xx while OPENING the DM channel is settled like a refused post; a 5xx there is still owed", async () => {
  setSettings({ discordBotToken: BOT }); // no notify channel: DMs
  userFindManyRows = [
    { id: "u-403", discordId: "333333333333333333" },
    { id: "u-500", discordId: "222222222222222222" },
  ];
  respond = (url, init) => {
    if (!url.endsWith("/users/@me/channels")) return okJson({});
    const body = String(init?.body ?? "");
    if (body.includes("333333333333333333")) return new Response(JSON.stringify({ message: "Unknown User" }), { status: 404 });
    return new Response("upstream down", { status: 500 });
  };
  const failed = await notifyUsersRequestsAvailable([
    { requestedBy: "u-403", title: "A", mediaType: "MOVIE" },
    { requestedBy: "u-500", title: "B", mediaType: "MOVIE" },
  ]);
  assert.deepEqual(failed, [1]);
  assert.ok(sent.every((r) => r.url.endsWith("/users/@me/channels")), "nothing was posted without a channel");
});

test("batch notify: nothing configured owes nothing; a read that fails before any send owes EVERY request", async () => {
  // Not configured: no bot token.
  assert.deepEqual(await notifyUsersRequestsAvailable([{ requestedBy: "u1", title: "A", mediaType: "MOVIE" }]), []);

  setSettings({ discordBotToken: BOT, discordNotifyChannelId: CHANNEL });
  userFindManyThrows = true;
  try {
    const failed = await notifyUsersRequestsApproved([
      { requestedBy: "u1", title: "A", mediaType: "MOVIE" },
      { requestedBy: "u2", title: "B", mediaType: "MOVIE" },
    ]);
    assert.deepEqual(failed, [0, 1]);
  } finally {
    userFindManyThrows = false;
  }
});

// ── a thread notice's author label follows the embed's language ─────────────

test("a nameless author is labelled in the language the post is written in: the instance default in the shared channel, the user's own in a DM", async () => {
  const before = process.env.SUMMONARR_DEFAULT_LOCALE;
  delete process.env.SUMMONARR_DEFAULT_LOCALE;
  try {
    for (const send of [
      () => notifyUserRequestComment("u1", "Dune", null, "the private reply"),
      () => notifyUserIssueMessage("u1", "Dune", null, "your private reply"),
    ]) {
      sent.length = 0;
      setSettings({ discordBotToken: BOT, discordNotifyChannelId: CHANNEL });
      userFindUniqueRow = linkedUser({ notifyOnComment: true, locale: "es" });
      await send();
      const shared = JSON.stringify(sent[0].body);
      assert.ok(shared.includes("**Admin**"), shared);
      assert.ok(!shared.includes("Administrador"), "no Spanish label inside an English post");

      sent.length = 0;
      setSettings({ discordBotToken: BOT });
      respond = (url) => (url.endsWith("/users/@me/channels") ? okJson({ id: "222222222222222222" }) : okJson({}));
      await send();
      const dm = sent.find((r) => r.url.endsWith("/messages"));
      assert.ok(dm && JSON.stringify(dm.body).includes("**Administrador**"), "a DM is in the recipient's language");
    }
  } finally {
    if (before === undefined) delete process.env.SUMMONARR_DEFAULT_LOCALE;
    else process.env.SUMMONARR_DEFAULT_LOCALE = before;
  }
});

test("the comment and reply announcers hand Discord the author's display name, never a label already translated for the recipient", async () => {
  const { readFileSync } = await import("node:fs");
  const comment = readFileSync(new URL("../src/lib/request-comment-notify.ts", import.meta.url), "utf8");
  const reply = readFileSync(new URL("../src/lib/issue-reply-notify.ts", import.meta.url), "utf8");
  assert.match(comment, /notifyUserRequestComment\(request\.requestedBy, request\.title, a\.authorDisplayName,/);
  assert.match(reply, /notifyUserIssueMessage\(issue\.reportedBy, issue\.title, a\.authorDisplayName,/);
});

// ── who the announcers name and leave out ───────────────────────────────────

const { announceRequestComment } = await import("../src/lib/request-comment-notify.ts");
const { announceIssueReply } = await import("../src/lib/issue-reply-notify.ts");
const { invalidateAgentCache } = await import("../src/lib/notify-agents.ts");
const { issueAdminIdFilter } = await import("../src/lib/issue-admin-filter.ts");
let agentRows: unknown[] = [];
shadowPrismaModel(prisma, "notificationAgent", { findMany: async () => agentRows });
shadowPrismaModel(prisma, "pushSubscription", { findMany: async () => [] });
shadowPrismaModel(prisma, "notification", { create: async () => ({ id: "n" }) });

const HOOK = "https://hooks.example/in";
async function waitForHook(): Promise<SentRequest> {
  for (let i = 0; i < 200; i++) {
    const hit = sent.find((r) => r.url === HOOK);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail("the agent never received the event");
}

test("a requester with no display name is never named by email in the admin channel or to an outbound agent", async () => {
  setSettings({ discordBotToken: BOT, discordAdminRequestChannelId: ADMIN_CHANNEL });
  userFindManyRows = [{ discordId: "555555555555555555", role: "ADMIN", permissions: 1n }];
  agentRows = [{ id: "a1", kind: "webhook", name: "hook", enabled: true, events: ["request.comment"], config: { url: HOOK }, secret: null }];
  invalidateAgentCache();
  try {
    await announceRequestComment({
      request: { id: "r1", title: "Dune", mediaType: "MOVIE", tmdbId: 438631, posterPath: null, requestedBy: "u-req", arrInstance: "" },
      authorId: "u-req",
      authorName: "private.person@example.com",
      authorDisplayName: null,
      authorIsManager: false,
      text: "any news?",
    }, { awaitChannels: true });
    const hook = await waitForHook();
    const post = sent.find((r) => r.url === `${API}/channels/${ADMIN_CHANNEL}/messages`);
    assert.ok(post, "the managers are pinged");
    for (const r of [hook, post]) assert.ok(!JSON.stringify(r.body).includes("private.person"), r.url);
  } finally {
    agentRows = [];
    invalidateAgentCache();
  }
});

test("a reporter told as the reporter is left out of the issue-admin side; the author always is", async () => {
  setSettings({ discordBotToken: BOT, discordNotifyChannelId: CHANNEL });
  // The reporter: an issue admin too, notified on Discord as the reporter.
  userFindUniqueRow = linkedUser({ deactivatedAt: null, email: "rep@example.com", notificationEmail: null, locale: null, role: "ISSUE_ADMIN", permissions: 0n });
  const announce = (over: Record<string, unknown> = {}) => announceIssueReply({
    issue: { id: "i1", title: "Dune", mediaType: "MOVIE", tmdbId: 438631, issueType: "VIDEO", posterPath: null, reportedBy: "u-rep", claimedBy: null, ...over },
    authorId: "u-admin", authorName: "jane", authorDisplayName: "jane", fromIssueAdmin: true, text: "fixed",
  } as Parameters<typeof announceIssueReply>[0], { awaitChannels: true });

  await announce();
  const adminReads = userFindManyWheres.filter((w) => w.notifyOnIssue === true);
  assert.ok(adminReads.length >= 1);
  for (const w of adminReads) assert.deepEqual(w.id, { notIn: ["u-admin", "u-rep"] });

  // The reporter claimed it: the admin side was theirs alone, so there is none.
  userFindManyWheres.length = 0;
  await announce({ claimedBy: "u-rep" });
  assert.equal(userFindManyWheres.filter((w) => w.notifyOnIssue === true).length, 0);

  // A disabled reporter was told nothing; the admin side is the author's exclusion only.
  userFindUniqueRow = { ...userFindUniqueRow, deactivatedAt: new Date() };
  await announce();
  for (const w of userFindManyWheres.filter((x) => x.notifyOnIssue === true)) assert.deepEqual(w.id, { not: "u-admin" });
});

test("a reporter who claimed their issue and lost the permission still reaches the issue admins", async () => {
  setSettings({ discordBotToken: BOT, discordNotifyChannelId: CHANNEL });
  const reply = (fromIssueAdmin: boolean) => announceIssueReply({
    issue: { id: "i1", title: "Dune", mediaType: "MOVIE", tmdbId: 438631, issueType: "VIDEO", posterPath: null, reportedBy: "u-rep", claimedBy: "u-rep" },
    authorId: "u-rep", authorName: "rep", authorDisplayName: "rep", fromIssueAdmin, text: "still broken",
  } as Parameters<typeof announceIssueReply>[0], { awaitChannels: true });
  const adminReads = () => userFindManyWheres.filter((w) => w.notifyOnIssue === true);

  await reply(false);
  assert.ok(adminReads().length >= 1);
  for (const w of adminReads()) assert.deepEqual(w.id, { not: "u-rep" });

  // Still an issue admin: their own reply stays between them and the thread.
  userFindManyWheres.length = 0;
  await reply(true);
  assert.equal(adminReads().length, 0);
});

test("the issue-admin filter: one exclusion, several, the claimer alone, and the claimer left out", () => {
  assert.deepEqual(issueAdminIdFilter({}), {});
  assert.deepEqual(issueAdminIdFilter({ excludeUserId: "a" }), { id: { not: "a" } });
  assert.deepEqual(issueAdminIdFilter({ excludeUserId: ["a", "b"] }), { id: { notIn: ["a", "b"] } });
  assert.deepEqual(issueAdminIdFilter({ excludeUserId: "a", restrictToUserId: "c" }), { id: "c" });
  assert.equal(issueAdminIdFilter({ excludeUserId: ["a", "c"], restrictToUserId: "c" }), null);
});
