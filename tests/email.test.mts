// Unit tests for the notification-email ORCHESTRATION layer (src/lib/email.ts) —
// the seam between "something happened" call sites and the transports. Sibling
// ownership: tests/smtp.test.mts owns the SMTP wire (RFC 5322/2045/5321, AUTH,
// TLS) via fake sockets, and tests/notification-email.test.mts owns
// resolveUserNotificationEmail — neither is re-tested here. This file pins what
// email.ts adds ON TOP of those:
//   - the three-stage send gate (feature.integration.email flag → the
//     enableUserEmails master toggle → backend-specific config presence), that
//     isNotificationEmailEnabled mirrors it exactly, and that a closed gate
//     short-circuits with ZERO transport activity and ZERO recipient reads;
//   - recipient resolution: getAdminEmails (MANAGE_REQUESTS bitmask incl. the
//     ADMIN superbit, exclusion where-shape, synthetic-address drop via the
//     resolver) and getIssueAdminEmails (notifyOnIssue as a DB-side filter,
//     MANAGE_ISSUES bitmask client-side, restrictToUserId short-circuit);
//   - per-recipient failure isolation (Promise.all: every send is issued even
//     when one fails) and the log-never-throw notifier error contract;
//   - sendTestEmail's toggle bypass (but NOT flag bypass) and loud errors,
//     vs sendNotificationEmailVerification which respects the toggle;
//   - verification-link building (token URL-encoding, siteUrl/AUTH_URL base);
//   - header-injection scrubbing (safeHeader/safeTo/safeSubject) caller-side,
//     before the transport-layer defense smtp.test.mts already pins;
//   - the SMTP path's pre-socket gates (isSafeAddrForAdmin refusal for IP
//     literals and DNS answers, port validation).
//
// Transport seam chosen: the RESEND backend (sendOne → safeFetchTrusted →
// api.resend.com) carries every actually-sent email, with globalThis.fetch
// scripted and dns.lookup stubbed (the plex.test.mts pattern) — the least-
// scaffolding seam, and it makes "no transport activity" a single
// fetchCalls.length === 0 assertion. The SMTP backend is exercised only up to
// its pre-connect failures (they throw before any socket); net.connect and
// tls.connect are additionally replaced with throwing guards so a regression
// that reaches the socket layer fails fast instead of opening a connection.
//
// No DB or network: prisma.setting / prisma.user are shadowed in-memory
// (tests/_helpers.mts). Bypassing the Setting crypto extension is faithful for
// the sensitive keys read here (smtpPassword/resendApiKey) — the extension
// hands callers plaintext, which is exactly what the stub returns.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";
import net from "node:net";
import tls from "node:tls";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32); // prisma.ts pulls in token-crypto

// ── DNS stub ────────────────────────────────────────────────────────────────
// Serves both consumers of the shared dns.promises object: ssrf.ts's
// lookupHostCached/verifyResolvedHost (safeFetchTrusted's rebind checks for
// api.resend.com) and email.ts's own resolveSafeSmtpHost. Per-host override so
// SMTP-host tests can point a hostname at a blocked address.
const DEFAULT_PUBLIC_ADDR = "93.184.216.34";
let dnsByHost: Record<string, string> = {};
const dnsLookups: string[] = [];
const fakeLookup = async (host: string) => {
  dnsLookups.push(host);
  return [{ address: dnsByHost[host] ?? DEFAULT_PUBLIC_ADDR, family: 4 }];
};
(dns as { lookup: unknown }).lookup = fakeLookup;
if ((dns as { lookup: unknown }).lookup !== fakeLookup) {
  throw new Error("could not stub dns.lookup — aborting before a real DNS query can leave the process");
}

// ── socket guards ───────────────────────────────────────────────────────────
// Every SMTP-path test here must fail BEFORE the socket layer. If one ever
// reaches net/tls.connect, fail loudly instead of dialing a real host.
const socketGuard = () => {
  throw new Error("unexpected net/tls.connect — email.test.mts must fail before any socket opens");
};
(net as unknown as { connect: unknown }).connect = socketGuard;
(tls as unknown as { connect: unknown }).connect = socketGuard;
if ((net as unknown as { connect: unknown }).connect !== socketGuard) {
  throw new Error("could not stub net.connect — aborting before a real socket can open");
}

// ── console capture ─────────────────────────────────────────────────────────
const warns: string[] = [];
const errors: string[] = [];
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

// ── scripted fetch ──────────────────────────────────────────────────────────
type FetchCall = { url: string; method: string | undefined; headers: Headers; body: string | undefined };
const fetchCalls: FetchCall[] = [];
let respond: (call: FetchCall) => Response = () =>
  new Response(JSON.stringify({ id: "email_ok" }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const call: FetchCall = {
    url: String(input),
    method: init?.method,
    headers: new Headers(init?.headers),
    body: typeof init?.body === "string" ? init.body : undefined,
  };
  fetchCalls.push(call);
  return respond(call);
}) as typeof fetch;

// Dynamic imports so the stubs above genuinely precede the module-graph load
// (static imports would hoist above them).
const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel } = await import("./_helpers.mts");
const { invalidateFeatureFlagCache } = await import("../src/lib/features.ts");
const { Permission } = await import("../src/lib/permissions.ts");
const {
  isNotificationEmailEnabled,
  notifyAdminsNewRequest,
  notifyAdminsNewIssue,
  notifyAdminsIssueMessageEmail,
  notifyUserRequestAvailableEmail,
  emailBatch,
  sendTestEmail,
  sendNotificationEmailVerification,
  notifyUserSecurityEventEmail,
  EMAIL_SEND_CONCURRENCY,
  emailSendGateStats,
} = await import("../src/lib/email.ts");

// ── prisma stubs ────────────────────────────────────────────────────────────
// One Setting map serves both readers: getEmailConfig (the EMAIL_KEYS findMany)
// and features.ts getFeatureFlags (the FEATURE_KEYS findMany). Missing feature
// rows fall back to defaults — feature.integration.email defaults ON.
const settings = new Map<string, string>();
// How many times the email config itself (the read naming smtpHost) was read.
let emailConfigReads = 0;
shadowPrismaModel(prisma, "setting", {
  findMany: async (args: { where: { key: { in: string[] } } }) => {
    if (args.where.key.in.includes("smtpHost")) emailConfigReads++;
    return args.where.key.in
      .filter((k) => settings.has(k))
      .map((k) => ({ key: k, value: settings.get(k) as string }));
  },
});

type UserRow = { email: string; notificationEmail: string | null; role: string; permissions: bigint; locale?: string | null };
let userRows: UserRow[] = [];
const userFindManyCalls: Array<{ where?: unknown; select?: unknown }> = [];
shadowPrismaModel(prisma, "user", {
  findMany: async (args: { where?: unknown; select?: unknown }) => {
    userFindManyCalls.push(args);
    return userRows;
  },
});

// TmdbCache: the cached TMDB title translations a non-English recipient's
// title is resolved from (tmdb-localize's titleResolver — guardrail 40a).
// Seeded per test with `<movie|tv>:<id>:i18n:v2` rows (seedTranslation); empty
// ⇒ every title stays English. Reads are recorded so the English no-op (zero
// DB reads) is pinnable. Without this shadow the Spanish-recipient case below
// reached the REAL delegate — a live connection attempt that titleResolver's
// catch swallowed, leaving the localized-title path with no pin at all.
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

// ── helpers ─────────────────────────────────────────────────────────────────
function configureResend(overrides: Record<string, string | undefined> = {}): void {
  settings.clear(); // each configure is a full baseline — no leakage between phases
  settings.set("enableUserEmails", "true");
  settings.set("emailBackend", "resend");
  settings.set("resendApiKey", "re_test_123");
  settings.set("resendFrom", "Summonarr <noreply@example.com>");
  settings.set("siteUrl", "https://summonarr.example.com");
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) settings.delete(k);
    else settings.set(k, v);
  }
  invalidateFeatureFlagCache();
}

function adminUser(email: string, extra: Partial<UserRow> = {}): UserRow {
  return { email, notificationEmail: null, role: "ADMIN", permissions: 0n, ...extra };
}

type SentEmail = { from: string; to: string; subject: string; html: string };
function sentEmails(): SentEmail[] {
  return fetchCalls.map((c) => JSON.parse(c.body ?? "{}") as SentEmail);
}

beforeEach(() => {
  settings.clear();
  userRows = [];
  userFindManyCalls.length = 0;
  translationRows.clear();
  translationReads.length = 0;
  fetchCalls.length = 0;
  warns.length = 0;
  errors.length = 0;
  dnsByHost = {};
  dnsLookups.length = 0;
  delete process.env.AUTH_URL;
  respond = () =>
    new Response(JSON.stringify({ id: "email_ok" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  invalidateFeatureFlagCache();
});

// ── the send gate ───────────────────────────────────────────────────────────

test("isNotificationEmailEnabled mirrors the full gate: flag → master toggle → per-backend config", async () => {
  // Nothing configured: flag defaults ON but the master toggle is off ⇒ false.
  assert.equal(await isNotificationEmailEnabled(), false);

  // Toggle on, no transport: the DEFAULT backend is smtp (emailBackend unset),
  // so a configured resendApiKey alone must NOT count as "configured".
  settings.set("enableUserEmails", "true");
  settings.set("resendApiKey", "re_test_123");
  assert.equal(await isNotificationEmailEnabled(), false);

  // smtpHost is the smtp backend's minimum config.
  settings.set("smtpHost", "mail.example.com");
  assert.equal(await isNotificationEmailEnabled(), true);

  // Switching to resend makes smtp config irrelevant: key absent ⇒ false…
  settings.set("emailBackend", "resend");
  settings.delete("resendApiKey");
  assert.equal(await isNotificationEmailEnabled(), false);
  // …key present ⇒ true.
  settings.set("resendApiKey", "re_test_123");
  assert.equal(await isNotificationEmailEnabled(), true);

  // The feature flag kills the whole gate even with everything else on.
  settings.set("feature.integration.email", "false");
  invalidateFeatureFlagCache();
  assert.equal(await isNotificationEmailEnabled(), false);
});

test("feature flag off: notifiers no-op with zero transport activity and zero recipient reads", async () => {
  configureResend({ "feature.integration.email": "false" });
  userRows = [adminUser("alpha@example.com")];
  await notifyAdminsNewRequest({ title: "Dune", mediaType: "MOVIE", requestedBy: "Paul", note: null });
  await notifyUserRequestAvailableEmail({ toEmail: "user@example.com", title: "Dune", mediaType: "MOVIE" });
  assert.equal(fetchCalls.length, 0);
  assert.equal(userFindManyCalls.length, 0); // recipient query is behind the gate
  assert.deepEqual(errors, []); // a closed gate is a clean return, not an error
});

test("master toggle off / backend unconfigured: notifiers mute before the recipient query", async () => {
  // Toggle off (unset), transport fully configured.
  configureResend({ enableUserEmails: undefined });
  userRows = [adminUser("alpha@example.com")];
  await notifyAdminsNewRequest({ title: "Dune", mediaType: "MOVIE", requestedBy: "Paul", note: null });
  assert.equal(fetchCalls.length, 0);
  assert.equal(userFindManyCalls.length, 0);

  // Toggle on but the selected backend lacks its minimum config.
  configureResend({ resendApiKey: undefined });
  await notifyAdminsNewRequest({ title: "Dune", mediaType: "MOVIE", requestedBy: "Paul", note: null });
  assert.equal(fetchCalls.length, 0);
  assert.equal(userFindManyCalls.length, 0); // isBackendConfigured runs before getAdminEmails
  assert.deepEqual(errors, []);
});

// ── admin recipient resolution ──────────────────────────────────────────────

test("notifyAdminsNewRequest: MANAGE_REQUESTS bitmask selects recipients; exclusion and select shape pinned", async () => {
  configureResend();
  userRows = [
    adminUser("alpha@example.com"), // role ADMIN ⇒ superbit
    { email: "bravo@example.com", notificationEmail: null, role: "USER", permissions: Permission.MANAGE_REQUESTS },
    { email: "charlie@example.com", notificationEmail: null, role: "USER", permissions: 0n }, // USER preset lacks MANAGE_REQUESTS
    { email: "delta@example.com", notificationEmail: null, role: "ISSUE_ADMIN", permissions: 0n }, // preset has MANAGE_ISSUES, not MANAGE_REQUESTS
    adminUser("jellyfin-abc@jellyfin.local"), // synthetic identity — dropped by the resolver
    adminUser("echo-login@example.com", { notificationEmail: "echo-notify@example.com" }), // preference wins
  ];

  await notifyAdminsNewRequest({
    title: "Dune",
    mediaType: "MOVIE",
    requestedBy: "Paul Atreides",
    note: "please and thank you",
    releaseYear: "2021",
    excludeUserId: "u-req",
  });

  // The requester exclusion is a DB-side where; the select is exactly what the
  // permission filter + resolver consume.
  assert.equal(userFindManyCalls.length, 1);
  assert.deepEqual(userFindManyCalls[0].where, { deactivatedAt: null, id: { not: "u-req" } });
  assert.deepEqual(userFindManyCalls[0].select, {
    email: true,
    notificationEmail: true,
    role: true,
    permissions: true,
    locale: true, // each admin's mail is written in their own language
  });

  // One send per eligible recipient, through the resend wire.
  const emails = sentEmails();
  assert.deepEqual(
    emails.map((e) => e.to).sort(),
    ["alpha@example.com", "bravo@example.com", "echo-notify@example.com"],
  );
  const wire = fetchCalls[0];
  assert.equal(wire.url, "https://api.resend.com/emails");
  assert.equal(wire.method, "POST");
  assert.equal(wire.headers.get("authorization"), "Bearer re_test_123");
  assert.equal(wire.headers.get("content-type"), "application/json");
  for (const e of emails) {
    assert.equal(e.from, "Summonarr <noreply@example.com>");
    assert.equal(e.subject, "New Movie Request: Dune");
    assert.ok(e.html.includes("Dune (2021)"), "title carries the release year");
    assert.ok(e.html.includes("please and thank you"), "the note block renders");
  }
  assert.deepEqual(errors, []);
});

test("a multi-line note keeps its line breaks, and stays escaped", async () => {
  configureResend();
  userRows = [adminUser("alpha@example.com")];
  await notifyAdminsNewIssue({
    title: "Dune", mediaType: "MOVIE", issueType: "WRONG_AUDIO", reportedBy: "Paul",
    note: "1. play\n2. <b>stop</b>\r\n3. report", issueId: "iss-1", excludeUserId: "u-rep",
  });
  assert.ok(sentEmails()[0].html.includes("1. play<br/>2. &lt;b&gt;stop&lt;/b&gt;<br/>3. report"));
});

test("notifyAdminsNewIssue: notifyOnIssue filters DB-side, MANAGE_ISSUES filters client-side", async () => {
  configureResend();
  // The stub returns rows AS IF they matched notifyOnIssue — the DB-side
  // contract is the where shape; the bitmask filter is what runs on the rows.
  userRows = [
    adminUser("alpha@example.com"), // superbit passes MANAGE_ISSUES
    { email: "issue-admin@example.com", notificationEmail: null, role: "ISSUE_ADMIN", permissions: 0n }, // preset grants MANAGE_ISSUES
    { email: "granted@example.com", notificationEmail: null, role: "USER", permissions: Permission.MANAGE_ISSUES },
    { email: "plain@example.com", notificationEmail: null, role: "USER", permissions: 0n }, // excluded
  ];

  await notifyAdminsNewIssue({
    title: "Dune",
    mediaType: "MOVIE",
    issueType: "WRONG_AUDIO",
    reportedBy: "Paul",
    note: "the audio is in Chakobsa",
    issueId: "iss-1",
    excludeUserId: "u-rep",
  });

  assert.equal(userFindManyCalls.length, 1);
  assert.deepEqual(userFindManyCalls[0].where, { notifyOnIssue: true, deactivatedAt: null, id: { not: "u-rep" } });
  const emails = sentEmails();
  assert.deepEqual(
    emails.map((e) => e.to).sort(),
    ["alpha@example.com", "granted@example.com", "issue-admin@example.com"],
  );
  assert.equal(emails[0].subject, "New Issue Report: Dune");
  assert.ok(emails[0].html.includes("/admin/issues?selected=iss-1"), "CTA deep-links to the issue");
  // Pins current behavior: the label transform replaces underscores and
  // uppercases word starts but never lowercases, so uppercase enum values
  // (the real IssueType shape) render as "WRONG AUDIO", not "Wrong Audio".
  assert.ok(emails[0].html.includes("WRONG AUDIO"), "issue type keeps enum casing, underscores become spaces");
});

test("notifyAdminsIssueMessageEmail: restrictToUserId === excludeUserId short-circuits before any query", async () => {
  configureResend();
  userRows = [adminUser("alpha@example.com")];

  // Restricting to the same user we exclude can never produce a recipient —
  // pinned as zero DB reads and zero sends, not an empty-result query.
  await notifyAdminsIssueMessageEmail({
    issueTitle: "Broken subtitles",
    userName: "Paul",
    body: "still broken",
    issueId: "iss-2",
    excludeUserId: "u1",
    restrictToUserId: "u1",
  });
  assert.equal(userFindManyCalls.length, 0);
  assert.equal(fetchCalls.length, 0);

  // A genuine restriction targets exactly that user id, still gated by notifyOnIssue.
  userRows = [{ email: "target@example.com", notificationEmail: null, role: "ISSUE_ADMIN", permissions: 0n }];
  await notifyAdminsIssueMessageEmail({
    issueTitle: "Broken subtitles",
    userName: "Paul",
    body: "still broken",
    issueId: "iss-2",
    excludeUserId: "u1",
    restrictToUserId: "u2",
  });
  assert.equal(userFindManyCalls.length, 1);
  assert.deepEqual(userFindManyCalls[0].where, { notifyOnIssue: true, deactivatedAt: null, id: "u2" });
  assert.deepEqual(sentEmails().map((e) => e.to), ["target@example.com"]);
});

test("no eligible recipients: clean no-op after the query, no transport, no error", async () => {
  configureResend();
  userRows = [
    { email: "plain@example.com", notificationEmail: null, role: "USER", permissions: 0n },
    adminUser("discord_1@discord.local"), // synthetic — resolver returns null
  ];
  await notifyAdminsNewRequest({ title: "Dune", mediaType: "TV", requestedBy: "Paul", note: null });
  assert.equal(userFindManyCalls.length, 1); // the gate was open; recipients just filtered to none
  assert.equal(fetchCalls.length, 0);
  assert.deepEqual(errors, []);
});

// ── failure isolation and error degradation ────────────────────────────────

test("one failing recipient: every send is still issued, the notifier logs once and never throws", async () => {
  configureResend();
  userRows = [
    adminUser("alpha@example.com"),
    adminUser("bravo@example.com"),
    adminUser("charlie@example.com"),
  ];
  respond = (call) => {
    const to = (JSON.parse(call.body ?? "{}") as { to: string }).to;
    return to === "bravo@example.com"
      ? new Response(JSON.stringify({ message: "quota exceeded" }), { status: 429 })
      : new Response(JSON.stringify({ id: "ok" }), { status: 200 });
  };

  // Must resolve — the notifier contract is log, never throw to the caller.
  await notifyAdminsNewRequest({ title: "Dune", mediaType: "MOVIE", requestedBy: "Paul", note: null });

  // All three sends were issued (Promise.all starts them all before any settles);
  // the one failure did not suppress the other two deliveries.
  assert.deepEqual(
    sentEmails().map((e) => e.to).sort(),
    ["alpha@example.com", "bravo@example.com", "charlie@example.com"],
  );
  assert.equal(errors.length, 1);
  assert.ok(errors[0].startsWith("[email] Failed to send new request notification:"), "scoped [email] log");
  assert.ok(errors[0].includes("quota exceeded"), "surfaces the Resend error message");
});

// ── user-facing notifier: single recipient, deep link, header scrubbing ────

test("notifyUserRequestAvailableEmail: single send, tmdb deep link, CRLF scrubbed from to/subject", async () => {
  configureResend({ siteUrl: "https://summonarr.example.com/" }); // trailing slash must not double up
  await notifyUserRequestAvailableEmail({
    toEmail: "user@example.com",
    title: "Dune",
    mediaType: "MOVIE",
    tmdbId: 550,
  });
  assert.equal(fetchCalls.length, 1);
  const sent = sentEmails()[0];
  assert.equal(sent.to, "user@example.com");
  assert.equal(sent.subject, "Now Available: Dune");
  assert.ok(sent.html.includes('href="https://summonarr.example.com/movie/550"'), "CTA deep-links to the media page");
  assert.equal(userFindManyCalls.length, 0); // user notifiers never query recipients

  // Header-injection scrubbing happens caller-side (safeHeader/safeSubject),
  // before the smtp-layer defense smtp.test.mts pins separately.
  fetchCalls.length = 0;
  await notifyUserRequestAvailableEmail({
    toEmail: "victim@example.com\r\nBcc: hidden@evil.example",
    title: "Dune\r\nX-Injected: 1",
    mediaType: "MOVIE",
  });
  const scrubbed = sentEmails()[0];
  assert.equal(/[\r\n]/.test(scrubbed.to), false);
  assert.equal(/[\r\n]/.test(scrubbed.subject), false);
  assert.equal(scrubbed.to, "victim@example.com Bcc: hidden@evil.example");
  assert.equal(scrubbed.subject, "Now Available: Dune X-Injected: 1");
});

// ── recipient language ──────────────────────────────────────────────────────

test("a recipient with locale 'es' gets a Spanish email with the SPANISH TITLE; a null locale stays English and reads no translation", async () => {
  configureResend();
  seedTranslation("movie", 550, { es: "Duna", fr: "Dune (fr)" });
  await notifyUserRequestAvailableEmail({ toEmail: "es@example.com", title: "Dune", mediaType: "MOVIE", tmdbId: 550, locale: "es" });
  assert.deepEqual(translationReads, [["movie:550:i18n:v2"]], "one cache read, keyed by the title's TMDB identity");
  await notifyUserRequestAvailableEmail({ toEmail: "en@example.com", title: "Dune", mediaType: "MOVIE", tmdbId: 550, locale: null });
  assert.equal(translationReads.length, 1, "English is a no-op: no translation read at all (guardrail 40a)");
  const [es, en] = sentEmails();
  assert.equal(fetchCalls.length, 2, "two emails and no TMDB fetch — the seeded row answered");
  // The stored English title is display-localized at send time, never written
  // back (guardrail 40a): subject, preheader and body all carry "Duna".
  assert.equal(es.subject, "Ya disponible: Duna");
  assert.ok(es.html.includes("Duna"), "body carries the Spanish title");
  assert.ok(!es.html.includes("Dune"), "the English title appears nowhere in the Spanish email");
  assert.ok(es.html.includes('<html lang="es">'));
  assert.ok(es.html.includes("Empezar a ver"), "CTA label translated");
  assert.ok(es.html.includes("Enviado por"), "footer translated");
  assert.ok(es.html.includes('href="https://summonarr.example.com/movie/550"'), "links are never translated");
  assert.equal(en.subject, "Now Available: Dune");
  assert.ok(en.html.includes('<html lang="en">'));
  assert.ok(en.html.includes("Start Watching") && en.html.includes("Sent by"));
});

test("admin fan-out: each admin is mailed in their own language, from the same single recipient query", async () => {
  configureResend();
  userRows = [
    { ...adminUser("es-admin@example.com"), locale: "es" },
    { ...adminUser("en-admin@example.com"), locale: null },
    { ...adminUser("bad-admin@example.com"), locale: "xx" }, // unknown → instance default
  ];
  await notifyAdminsNewRequest({ title: "Dune", mediaType: "TV", requestedBy: "Paul", note: null });
  assert.equal(userFindManyCalls.length, 1);
  const byTo = new Map(sentEmails().map((e) => [e.to, e]));
  assert.equal(byTo.get("es-admin@example.com")?.subject, "Nueva solicitud (Serie): Dune");
  assert.ok(byTo.get("es-admin@example.com")?.html.includes("Solicitado por"));
  assert.equal(byTo.get("en-admin@example.com")?.subject, "New TV Show Request: Dune");
  assert.equal(byTo.get("bad-admin@example.com")?.subject, "New TV Show Request: Dune");
  assert.deepEqual(errors, []);
});

test("a German admin's new-issue email title-cases the inline issue label instead of shouting the catalog's caps", async () => {
  configureResend();
  userRows = [{ ...adminUser("de-admin@example.com"), locale: "de" }];
  await notifyAdminsNewIssue({ title: "Dune", mediaType: "MOVIE", issueType: "BAD_VIDEO", reportedBy: "alice", note: null });
  const [mail] = sentEmails();
  assert.equal(mail.subject, "Neue Problemmeldung: Dune");
  // Mid-sentence: the de catalog's "SCHLECHTES VIDEO" becomes "Schlechtes Video"
  // (fr/es/it/pt lowercase theirs; German would lose its nouns that way).
  assert.ok(mail.html.includes("alice hat ein Problem (Schlechtes Video) bei Dune gemeldet"), mail.html);
  assert.ok(!mail.html.includes("(SCHLECHTES VIDEO)"), "no shouting caps mid-sentence");
  // The details table shows the catalog label as-is — it is a cell, not prose.
  assert.ok(mail.html.includes("SCHLECHTES VIDEO"));
  // The media noun keeps its capital either way.
  assert.ok(mail.html.includes("Ein Benutzer hat ein Problem gemeldet (Film)."), mail.html);
  assert.deepEqual(errors, []);
});

// ── sendTestEmail ───────────────────────────────────────────────────────────

test("sendTestEmail bypasses the master toggle but not the feature flag, and fails loud", async () => {
  // Toggle OFF: notifiers are muted, but the admin test email still goes out —
  // that's the whole point of the transport test. Also pins the from-address
  // fallback chain (no resendFrom ⇒ smtpFrom is reused).
  configureResend({
    enableUserEmails: undefined,
    resendFrom: undefined,
    smtpFrom: "Summonarr <smtp-from@example.com>",
  });
  await sendTestEmail("admin@example.com");
  assert.equal(fetchCalls.length, 1);
  assert.equal(sentEmails()[0].to, "admin@example.com");
  assert.equal(sentEmails()[0].subject, "Summonarr — Test Email");
  assert.equal(sentEmails()[0].from, "Summonarr <smtp-from@example.com>");

  // The feature flag is NOT bypassed.
  fetchCalls.length = 0;
  configureResend({ "feature.integration.email": "false" });
  await assert.rejects(() => sendTestEmail("admin@example.com"), /Email integration is disabled/);
  assert.equal(fetchCalls.length, 0);

  // Backend-specific unconfigured messages, still zero transport.
  configureResend({ resendApiKey: undefined });
  await assert.rejects(() => sendTestEmail("admin@example.com"), /Resend API key not configured/);
  configureResend({ emailBackend: undefined, smtpHost: undefined }); // default smtp backend, no host
  await assert.rejects(() => sendTestEmail("admin@example.com"), /SMTP not configured/);
  assert.equal(fetchCalls.length, 0);

  // Transport failures propagate to the caller (loud), unlike the notifiers.
  configureResend();
  respond = () => new Response(JSON.stringify({ message: "invalid api key" }), { status: 401 });
  await assert.rejects(() => sendTestEmail("admin@example.com"), /invalid api key/);
});

// ── sendNotificationEmailVerification ───────────────────────────────────────

test("verification email: token is URL-encoded into the confirm link under a trimmed siteUrl", async () => {
  configureResend({ siteUrl: "https://summonarr.example.com///" });
  const token = "a b/c+&=";
  await sendNotificationEmailVerification("new-addr@example.com", token);
  assert.equal(fetchCalls.length, 1);
  const sent = sentEmails()[0];
  assert.equal(sent.to, "new-addr@example.com");
  assert.equal(sent.subject, "Verify your Summonarr notification email");
  assert.ok(
    sent.html.includes(
      "https://summonarr.example.com/api/profile/notification-email/confirm?token=a%20b%2Fc%2B%26%3D",
    ),
    "link = trimmed siteUrl + confirm path + encodeURIComponent(token)",
  );
});

test("verification email: respects the master toggle, falls back to AUTH_URL, refuses with no base", async () => {
  // Unlike sendTestEmail, this flow respects enableUserEmails — a muted server
  // must not start mailing verification links.
  configureResend({ enableUserEmails: undefined });
  await assert.rejects(
    () => sendNotificationEmailVerification("x@example.com", "tok"),
    /Email transport is not configured on this server/,
  );
  assert.equal(fetchCalls.length, 0);

  // No siteUrl Setting → AUTH_URL is the link base (trailing slash trimmed).
  configureResend({ siteUrl: undefined });
  process.env.AUTH_URL = "https://auth.example.com/";
  await sendNotificationEmailVerification("x@example.com", "tok123");
  assert.ok(
    sentEmails()[0].html.includes(
      "https://auth.example.com/api/profile/notification-email/confirm?token=tok123",
    ),
  );

  // Neither siteUrl nor AUTH_URL: refuse rather than emit a relative/broken link.
  fetchCalls.length = 0;
  delete process.env.AUTH_URL;
  await assert.rejects(
    () => sendNotificationEmailVerification("x@example.com", "tok"),
    /No site URL is configured/,
  );
  assert.equal(fetchCalls.length, 0);
});

test("verification email: the AUTH_URL fallback carries BASE_PATH so the confirm link resolves on a subpath deployment", async () => {
  const prevAuth = process.env.AUTH_URL;
  const prevBase = process.env.BASE_PATH;
  try {
    configureResend({ siteUrl: undefined });
    process.env.AUTH_URL = "https://auth.example.com/";
    process.env.BASE_PATH = "/request/";
    await sendNotificationEmailVerification("x@example.com", "tok9");
    assert.ok(
      sentEmails()[0].html.includes("https://auth.example.com/request/api/profile/notification-email/confirm?token=tok9"),
    );
    // A host named like the base path still needs it on the end.
    process.env.AUTH_URL = "http://request";
    await sendNotificationEmailVerification("x@example.com", "tok10");
    assert.ok(sentEmails()[1].html.includes("http://request/request/api/profile/notification-email/confirm?token=tok10"));
  } finally {
    if (prevAuth === undefined) delete process.env.AUTH_URL; else process.env.AUTH_URL = prevAuth;
    if (prevBase === undefined) delete process.env.BASE_PATH; else process.env.BASE_PATH = prevBase;
  }
});

test("security notice: the heading is escaped exactly once (no &amp;amp;)", async () => {
  configureResend();
  await notifyUserSecurityEventEmail({
    toEmail: "u@example.com",
    subject: "s",
    heading: "Security & sign-in <alert>",
    message: "m",
  });
  const html = sentEmails()[0].html;
  assert.ok(html.includes("Security &amp; sign-in &lt;alert&gt;"), "heading is HTML-escaped once");
  assert.equal(html.includes("&amp;amp;"), false, "heading must not be double-escaped");
  assert.equal(html.includes("&amp;lt;"), false);
});

test("security notice: the ACCOUNT advice points at an administrator and the profile, the default keeps the two-factor advice", async () => {
  // After a password change or a sign-out-everywhere the recipient may not be
  // able to sign in at all, so "change your password and review two-factor" is
  // the wrong advice there (guardrail 6g).
  configureResend({ siteUrl: "https://media.example.com" });
  await notifyUserSecurityEventEmail({ toEmail: "u@example.com", subject: "s", heading: "h", message: "m", advice: "account", ctaPath: "/profile" });
  await notifyUserSecurityEventEmail({ toEmail: "u@example.com", subject: "s", heading: "h", message: "m" });
  const [account, mfa] = sentEmails().map((e) => e.html);
  assert.ok(account.includes("contact your Summonarr administrator"));
  assert.ok(account.includes("https://media.example.com/profile\""), "the button goes to the profile");
  assert.equal(account.includes("two-factor settings"), false);
  assert.ok(mfa.includes("two-factor settings"));
  assert.ok(mfa.includes("/profile#two-factor"));
});

// ── SMTP path: pre-socket gates ─────────────────────────────────────────────

test("smtp backend: SSRF and port gates fire before any socket (and the resend path is never touched)", async () => {
  // IP-literal host in a blocked range (link-local = cloud metadata) is refused
  // by isSafeAddrForAdmin without a DNS lookup.
  configureResend({ emailBackend: undefined, resendApiKey: undefined, smtpHost: "169.254.169.254" });
  await assert.rejects(
    () => sendTestEmail("admin@example.com"),
    /Refusing SMTP host 169\.254\.169\.254 — address is not allowed/,
  );

  // A hostname is resolved and EVERY address must pass the admin policy.
  dnsByHost["smtp.internal.test"] = "169.254.99.1";
  configureResend({ emailBackend: undefined, resendApiKey: undefined, smtpHost: "smtp.internal.test" });
  await assert.rejects(
    () => sendTestEmail("admin@example.com"),
    /Refusing SMTP host smtp\.internal\.test — resolves to 169\.254\.99\.1 which is not allowed/,
  );

  // Garbage port from the Setting row fails with a clear error instead of
  // crashing net.connect deep inside a fire-and-forget notifier. Reaching this
  // error also proves the smtp (default) backend was selected.
  configureResend({
    emailBackend: undefined,
    resendApiKey: undefined,
    smtpHost: "192.0.2.10",
    smtpPort: "banana",
  });
  await assert.rejects(() => sendTestEmail("admin@example.com"), /Invalid SMTP port: banana/);

  assert.equal(fetchCalls.length, 0); // resend transport never involved
});

test("smtp backend: an admin fan-out resolves the SMTP host ONCE and connects once per recipient", async () => {
  configureResend({ emailBackend: undefined, resendApiKey: undefined, smtpHost: "smtp.mail.test" });
  userRows = [adminUser("a@example.com"), adminUser("b@example.com", { locale: "es" }), adminUser("c@example.com")];
  // Every connect is refused, so nothing is sent — what is pinned is the work
  // done before it: one validated resolution shared by every recipient (and
  // both language groups), each connect aimed at that validated address.
  const connects: string[] = [];
  const guard = (net as unknown as { connect: unknown }).connect;
  (net as unknown as { connect: unknown }).connect = (opts: { host: string }) => {
    connects.push(opts.host);
    throw new Error("connection refused (test)");
  };
  try {
    await notifyAdminsNewRequest({ title: "Dune", mediaType: "MOVIE", requestedBy: "Paul", note: null });
  } finally {
    (net as unknown as { connect: unknown }).connect = guard;
  }
  assert.deepEqual(dnsLookups.filter((h) => h === "smtp.mail.test"), ["smtp.mail.test"]);
  assert.deepEqual(connects, [DEFAULT_PUBLIC_ADDR, DEFAULT_PUBLIC_ADDR, DEFAULT_PUBLIC_ADDR]);
  assert.equal(errors.filter((e) => e.includes("[email] Failed to send new request notification")).length, 1);
  assert.equal(fetchCalls.length, 0);
});

test("admin recipients sharing one address (differing only in case) get ONE email", async () => {
  configureResend();
  userRows = [
    adminUser("login-a@example.com", { notificationEmail: "Ops@Example.com" }),
    { email: "login-b@example.com", notificationEmail: "ops@example.com", role: "USER", permissions: Permission.MANAGE_REQUESTS },
    adminUser("other@example.com"),
  ];
  await notifyAdminsNewRequest({ title: "Dune", mediaType: "MOVIE", requestedBy: "Paul", note: null });
  // The first row's spelling is the one kept.
  assert.deepEqual(sentEmails().map((e) => e.to).sort(), ["Ops@Example.com", "other@example.com"]);
});

test("user-supplied text in the subheading and details is escaped exactly once", async () => {
  configureResend();
  const hostile = "<b>x</b>&";
  const escaped = "&lt;b&gt;x&lt;/b&gt;&amp;";
  userRows = [adminUser("alpha@example.com")];
  await notifyAdminsIssueMessageEmail({ issueTitle: hostile, userName: hostile, body: "hi", issueId: "i1" });
  await notifyUserRequestAvailableEmail({ toEmail: "u@example.com", title: hostile, mediaType: "MOVIE" });
  const [admin, user] = sentEmails().map((e) => e.html);
  for (const html of [admin, user]) {
    assert.equal(html.includes("<b>x</b>"), false, "no raw markup from user data");
    assert.equal(html.includes("&amp;lt;"), false, "nothing escaped twice");
    assert.equal(html.includes("&amp;amp;"), false, "nothing escaped twice");
  }
  // Admin: the subheading names the user, and the details carry title and user.
  const subheading = /<p style="margin:0 0 20px[^"]*">([\s\S]*?)<\/p>/.exec(admin)?.[1] ?? "";
  assert.ok(subheading.includes(escaped), subheading);
  assert.equal(admin.split(`>${escaped}</td>`).length - 1, 2, "both detail values are escaped once");
  // User: the title rides inside <strong> in the subheading.
  assert.ok(user.includes(`<strong style="color:#fafafa">${escaped}</strong>`));
});

test("a Resend refusal whose message is not text reports the status instead", async () => {
  configureResend();
  const reply = (body: unknown) => () =>
    new Response(JSON.stringify(body), { status: 422, headers: { "content-type": "application/json" } });
  respond = reply({ message: { nested: true } });
  await assert.rejects(() => sendTestEmail("admin@example.com"), (err: Error) => err.message === "Resend send failed (422)");
  respond = reply({ message: "Invalid `to` field" });
  await assert.rejects(() => sendTestEmail("admin@example.com"), /Invalid `to` field/);
});

test("smtp backend: a per-user fan-out sharing one batch reads the config and resolves the host ONCE; without a batch, once per send", async () => {
  configureResend({ emailBackend: undefined, resendApiKey: undefined, smtpHost: "smtp.mail.test" });
  const connects: string[] = [];
  const guard = (net as unknown as { connect: unknown }).connect;
  (net as unknown as { connect: unknown }).connect = (opts: { host: string }) => {
    connects.push(opts.host);
    throw new Error("connection refused (test)");
  };
  const send = (batch?: ReturnType<typeof emailBatch>) =>
    Promise.all(["a", "b", "c"].map((u) =>
      notifyUserRequestAvailableEmail({ batch, toEmail: `${u}@example.com`, title: "Dune", mediaType: "MOVIE" })));
  try {
    emailConfigReads = 0;
    // A refused connect is worth repeating, so every send stays owed.
    assert.deepEqual(await send(emailBatch()), [true, true, true]);
    assert.equal(emailConfigReads, 1);
    assert.deepEqual(dnsLookups.filter((h) => h === "smtp.mail.test"), ["smtp.mail.test"]);
    assert.deepEqual(connects, [DEFAULT_PUBLIC_ADDR, DEFAULT_PUBLIC_ADDR, DEFAULT_PUBLIC_ADDR]);

    // The single-send shape is unchanged: its own read and its own resolution.
    emailConfigReads = 0;
    dnsLookups.length = 0;
    await send();
    assert.equal(emailConfigReads, 3);
    assert.equal(dnsLookups.filter((h) => h === "smtp.mail.test").length, 3);

    // A batch on a switched-off transport sends nothing and owes nothing.
    settings.set("enableUserEmails", "false");
    connects.length = 0;
    assert.deepEqual(await send(emailBatch()), [false, false, false]);
    assert.deepEqual(connects, []);
  } finally {
    (net as unknown as { connect: unknown }).connect = guard;
  }
});

// ── process-wide send concurrency (guardrail 27a) ───────────────────────────

test("every send of the process shares ONE concurrency cap, however many callers fan out at once", async () => {
  configureResend();
  userRows = [1, 2, 3, 4, 5].map((n) => adminUser(`admin${n}@example.com`));
  const realFetch = globalThis.fetch;
  let inFlight = 0;
  let maxInFlight = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return await realFetch(input, init);
    } finally {
      inFlight--;
    }
  }) as typeof fetch;
  try {
    // Three admin fan-outs (each bounded per call) plus three single-user sends,
    // all at once — the outbox drain's shape.
    await Promise.all([
      notifyAdminsNewRequest({ title: "A", mediaType: "MOVIE", requestedBy: "P", note: null }),
      notifyAdminsNewRequest({ title: "B", mediaType: "MOVIE", requestedBy: "P", note: null }),
      notifyAdminsNewRequest({ title: "C", mediaType: "MOVIE", requestedBy: "P", note: null }),
      notifyUserRequestAvailableEmail({ toEmail: "u1@example.com", title: "D", mediaType: "MOVIE" }),
      notifyUserRequestAvailableEmail({ toEmail: "u2@example.com", title: "E", mediaType: "MOVIE" }),
      notifyUserRequestAvailableEmail({ toEmail: "u3@example.com", title: "F", mediaType: "MOVIE" }),
    ]);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(fetchCalls.length, 18, "every send still goes out");
  assert.ok(maxInFlight <= EMAIL_SEND_CONCURRENCY, `at most ${EMAIL_SEND_CONCURRENCY} sends at once, saw ${maxInFlight}`);
  assert.equal(maxInFlight, EMAIL_SEND_CONCURRENCY, "the cap is used, not serialized below it");
  const gate = emailSendGateStats();
  assert.deepEqual([gate.active, gate.queued], [0, 0], "every slot is handed back");
  assert.deepEqual(errors, []);
});
