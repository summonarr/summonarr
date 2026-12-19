// Route-level unit tests for POST /api/interactions — the Discord slash-command
// and component webhook (Discord POSTs here when a user runs a bot command or
// clicks a bot button).
//
// This endpoint is PUBLIC. Discord calls it directly from the internet with no
// session, so the ONLY thing standing between an anonymous POST and "create a
// media request as any linked user" is the Ed25519 signature check. That makes
// the request-gate ordering the whole point of this file, and every test below
// signs with a REAL Ed25519 keypair rather than stubbing the verifier — a
// stubbed signature check would make these assertions meaningless.
//
// The gate, in the order it must run:
//   1. BODY CAPS FIRST, both the Content-Length fast-reject and a post-read byte
//      check (a proxy can strip Content-Length on a chunked upload).
//   2. NO PUBLIC KEY ⇒ 503. An unconfigured bot must refuse, never fall open.
//   3. SIGNATURE VERIFICATION ⇒ 401 — and it runs BEFORE JSON.parse. Parsing
//      untrusted input ahead of authentication is the classic ordering mistake;
//      a malformed body from an UNSIGNED caller must be rejected as unsigned,
//      not as bad JSON.
//   4. TIMESTAMP REPLAY WINDOW, deliberately ASYMMETRIC: a past timestamp must
//      be under 5s (Discord's own rule), while future timestamps get only 2s of
//      clock-skew tolerance, because a future timestamp widens the replay window.
//   5. INTERACTION-ID REPLAY GUARD, defence-in-depth beyond that window: a
//      captured, validly-signed interaction re-POSTed inside 5s is rejected.
//      Best-effort by design — ONLY a unique violation counts as a replay, so a
//      storage hiccup can never drop a legitimate interaction.
//
// Two behaviours are deliberately exempt from later gates and are pinned as such:
// PING (type 1) answers PONG even when the Discord integration is switched off,
// so Discord's endpoint verification keeps passing; and the feature gate returns
// an EPHEMERAL explanation (type 4 + flags 64) rather than an error status, so a
// user sees why nothing happened instead of a silent failure.
//
// Finally the /link redemption, which is the counterpart to the binding
// tests/discord-routes.test.mts pins on generate-link: a token minted FOR a
// specific Discord account must be refused for any other, or the token is a
// bearer credential that hands over the victim's request history.
//
// Harness: the real handler, real Ed25519 signing, in-memory prisma stubs,
// scripted discord.com + TMDB. No DB, no network.
import { test, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import dns from "node:dns/promises";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
process.env.NEXTAUTH_SECRET = "interactions-route-secret-0123456789ab";
process.env.AUTH_URL = "http://localhost:3000";
process.env.TRUST_PROXY = "true";
process.env.TMDB_READ_TOKEN = "test-tmdb-read-token";
(process.env as Record<string, string | undefined>).NODE_ENV = "test";

const fakeLookup = async () => [{ address: "93.184.216.34", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;
if ((dns as { lookup: unknown }).lookup !== fakeLookup) throw new Error("could not stub dns.lookup");

const warns: string[] = [];
const errors: string[] = [];
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

// ── a REAL Ed25519 keypair ───────────────────────────────────────────────────
// Discord publishes the raw 32-byte public key as hex; the route re-wraps it in
// an SPKI header to hand to node:crypto. Signing here for real is what makes the
// 401 assertions mean anything.
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const SPKI_PREFIX_LEN = 12; // 302a300506032b6570032100
const PUBLIC_KEY_HEX = publicKey
  .export({ format: "der", type: "spki" })
  .subarray(SPKI_PREFIX_LEN)
  .toString("hex");

function signBody(timestamp: string, body: string): string {
  return cryptoSign(null, Buffer.from(timestamp + body), privateKey).toString("hex");
}

// ── scripted upstreams ───────────────────────────────────────────────────────
const fetchCalls: URL[] = [];
// Bodies of the Discord webhook edits (editOriginal), for the reply-language tests.
const discordEdits: Array<{ content?: string; embeds?: Array<Record<string, unknown>>; components?: unknown[] }> = [];
// One outbound notification agent (notify-agents.ts): a generic webhook on an
// RFC1918 literal (admin-mode SSRF, no DNS). Its POST body is the only place the
// emitted event's `request` block — the id the Discord buttons forward — can be
// read back.
const AGENT_URL = "http://10.77.0.9:9/hook";
type AgentPost = { event: string; request: { id: string | null; instance: string } | null; text?: string | null };
const agentPosts: AgentPost[] = [];
// A Radarr the admin_approve button can push to (the requests-mutation harness's
// responder, trimmed): lookup → root folder → quality profile → add.
const RADARR_HOST = "10.0.0.2";
// Answers the add with this status instead of accepting it (e.g. a gateway 504).
let radarrAddStatus: number | null = null;
// What TMDB's /search answers (the /watchlist add and /issue searches); empty by default.
let tmdbSearchResults: Array<Record<string, unknown>> = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  fetchCalls.push(url);
  if (url.hostname === "discord.com" && url.pathname.includes("/webhooks/") && typeof init?.body === "string") {
    discordEdits.push(JSON.parse(init.body) as (typeof discordEdits)[number]);
  }
  const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "content-type": "application/json" } });
  if (url.href === AGENT_URL) {
    agentPosts.push(JSON.parse(String(init?.body)) as AgentPost);
    return json({});
  }
  if (url.hostname === RADARR_HOST) {
    if (url.pathname.includes("/api/v3/qualityprofile")) return json([{ id: 1, name: "HD-1080p" }]);
    if (url.pathname.includes("/api/v3/rootfolder")) return json([{ path: "/media" }]);
    if (url.pathname.includes("/lookup")) {
      const tmdbId = Number((url.searchParams.get("term") ?? "").replace(/^tmdb:/, "")) || 0;
      return json([{ tmdbId, title: "The Matrix", year: 1999, titleSlug: "the-matrix", images: [], seasons: [] }]);
    }
    if (url.pathname.includes("/api/v3/movie")) {
      if (radarrAddStatus !== null) return new Response("upstream timed out", { status: radarrAddStatus });
      return json({ id: 1, tvdbId: 4242 });
    }
    throw new Error(`unexpected Radarr fetch ${url.href}`);
  }
  if ((url.hostname === "themoviedb.org" || url.hostname.endsWith(".themoviedb.org"))) {
    if (url.pathname.startsWith("/3/search/")) return json({ page: 1, total_pages: 1, results: tmdbSearchResults });
    return json({ page: 1, total_pages: 1, results: [], id: 603, title: "The Matrix" });
  }
  // discord.com: editOriginal / role calls.
  return new Response(null, { status: 204 });
}) as unknown as typeof fetch;

const { NextRequest } = await import("next/server");
const { prisma } = await import("../src/lib/prisma.ts");
// These suites script a dead arr and assert ONE attempt: no retry backoff.
(await import("../src/lib/arr.ts")).arrReadRetry.delaysMs = [];
const { shadowPrismaModel, shadowPrismaClientMethod } = await import("./_helpers.mts");
const { Prisma } = await import("@/generated/prisma");
const { invalidateFeatureFlagCache } = await import("../src/lib/features.ts");
const { invalidateAgentCache } = await import("../src/lib/notify-agents.ts");

// ── op log ───────────────────────────────────────────────────────────────────
type Op = { op: string; args?: unknown };
let ops: Op[] = [];
const rec = (op: string, args?: unknown) => { ops.push({ op, args }); };
const opsOf = (name: string) => ops.filter((o) => o.op === name);

// ── stores ───────────────────────────────────────────────────────────────────
const settings = new Map<string, string>();
// A test can park handleCommand's first awaited read (and then fail it) to model
// a handler that errors AFTER the 25s "taking longer" line went out.
let welcomeGate: Promise<void> | null = null;
shadowPrismaModel(prisma, "setting", {
  findUnique: async (args: { where: { key: string } }) => {
    rec("setting.findUnique", args.where.key);
    if (welcomeGate && args.where.key === "discordWelcomeChannelId") await welcomeGate;
    const v = settings.get(args.where.key);
    return v === undefined ? null : { key: args.where.key, value: v };
  },
  findMany: async (args: { where?: { key?: { in?: string[] } } } = {}) => {
    const keys = args.where?.key?.in;
    if (welcomeGate && keys?.includes("discordWelcomeChannelId")) await welcomeGate;
    const all = [...settings.entries()].map(([key, value]) => ({ key, value }));
    return keys ? all.filter((r) => keys.includes(r.key)) : all;
  },
  upsert: async () => ({}), create: async () => ({}), update: async () => ({}), deleteMany: async () => ({ count: 0 }),
});

// The replay guard writes a nonce row here; `nonces` models its unique index.
// `pendingRows` holds /request result sets (`p:<interactionId>:<discordUserId>`)
// for the pick-button tests.
let nonces = new Set<string>();
let nonceWriteThrows: Error | null = null;
const pendingRows = new Map<string, { data: string; expiresAt: Date }>();
shadowPrismaModel(prisma, "discordSearchCache", {
  create: async (args: { data: { queryKey: string } }) => {
    rec("discordSearchCache.create", args.data.queryKey);
    if (nonceWriteThrows) throw nonceWriteThrows;
    if (nonces.has(args.data.queryKey)) {
      throw new Prisma.PrismaClientKnownRequestError("unique violation", { code: "P2002", clientVersion: "0.0.0-test" });
    }
    nonces.add(args.data.queryKey);
    return { id: "n1" };
  },
  findUnique: async (args: { where: { queryKey: string } }) => {
    const row = pendingRows.get(args.where.queryKey);
    return row ? { queryKey: args.where.queryKey, ...row } : null;
  },
  delete: async (args: { where: { queryKey: string } }) => {
    rec("discordSearchCache.delete", args.where.queryKey);
    pendingRows.delete(args.where.queryKey);
    return {};
  },
  findFirst: async () => null, findMany: async () => [],
  // Stateful so the /watchlist add and /issue result sets they save can be read
  // back by the button that follows, and the /issue claim (a keyed deleteMany)
  // reports whether it won.
  upsert: async (args: { where: { queryKey: string }; create: { data: string; expiresAt: Date } }) => {
    rec("discordSearchCache.upsert", args.where.queryKey);
    pendingRows.set(args.where.queryKey, { data: args.create.data, expiresAt: args.create.expiresAt });
    return {};
  },
  deleteMany: async (args: { where?: { queryKey?: unknown } } = {}) => {
    const k = args.where?.queryKey;
    rec("discordSearchCache.deleteMany", k);
    return { count: typeof k === "string" && pendingRows.delete(k) ? 1 : 0 };
  },
});

// The routed instance's *arr-available cache (RadarrAvailableItem /
// SonarrAvailableItem), keyed `${tmdbId}:${arrInstance}`.
const arrAvailableRows = new Set<string>();
for (const m of ["radarrAvailableItem", "sonarrAvailableItem"]) {
  shadowPrismaModel(prisma, m, {
    findUnique: async (args: { where: { tmdbId_arrInstance: { tmdbId: number; arrInstance: string } } }) => {
      const k = args.where.tmdbId_arrInstance;
      rec(`${m}.findUnique`, k);
      return arrAvailableRows.has(`${k.tmdbId}:${k.arrInstance}`) ? { tmdbId: k.tmdbId, arrInstance: k.arrInstance } : null;
    },
    findMany: async () => [], findFirst: async () => null, count: async () => 0,
  });
}

// `token` is the stored column, which holds the SHA-256 of the /link code
// (discord-link-token.ts); tests type LINK_CODE and seed sha256(LINK_CODE).
type LinkToken = { token: string; userId: string; expiresAt: Date; discordId: string | null; user: Record<string, unknown> };
let linkTokens: LinkToken[] = [];
const LINK_CODE = "0123456789ABCDEF0123456789ABCDEF";
const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
// True while a $transaction callback runs: /link must consume the token inside
// the merge transaction (so a rollback restores it).
let inTx = false;
// Parks /link's token read until `want` redemptions have arrived, so two of them
// are both past the read before either claims the token.
let linkReadGate: { want: number; arrived: number; open: Promise<void>; release: () => void } | null = null;
function gateLinkReads(want: number): void {
  let release = () => {};
  const open = new Promise<void>((r) => { release = r; });
  linkReadGate = { want, arrived: 0, open, release };
}
shadowPrismaModel(prisma, "discordLinkToken", {
  findUnique: async (args: { where: { token?: string; userId?: string } }) => {
    rec("discordLinkToken.findUnique", args.where);
    const hit = linkTokens.find((t) => (args.where.token ? t.token === args.where.token : t.userId === args.where.userId)) ?? null;
    if (linkReadGate) {
      const g = linkReadGate;
      if (++g.arrived >= g.want) g.release();
      await g.open;
    }
    return hit;
  },
  // Like Prisma: a delete of a row that is gone throws P2025.
  delete: async (args: { where: { token: string } }) => {
    rec("discordLinkToken.delete", args);
    if (!linkTokens.some((t) => t.token === args.where.token)) {
      throw new Prisma.PrismaClientKnownRequestError("record not found", { code: "P2025", clientVersion: "0.0.0-test" });
    }
    linkTokens = linkTokens.filter((t) => t.token !== args.where.token);
    return {};
  },
  deleteMany: async (args: { where: { token?: string } }) => {
    rec("discordLinkToken.deleteMany", { ...args.where, inTx });
    const before = linkTokens.length;
    linkTokens = linkTokens.filter((t) => t.token !== args.where.token);
    return { count: before - linkTokens.length };
  },
  upsert: async () => ({}), findMany: async () => [],
});

type AppUser = Record<string, unknown> & { id: string; email: string; discordId: string | null };
let appUsers: AppUser[] = [];
shadowPrismaModel(prisma, "user", {
  findUnique: async (args: { where: { id?: string; discordId?: string } }) => {
    rec("user.findUnique", args.where);
    const hit = args.where.id
      ? appUsers.find((u) => u.id === args.where.id)
      : args.where.discordId
        ? appUsers.find((u) => u.discordId === args.where.discordId)
        : undefined;
    return hit ? { ...hit } : null;
  },
  // The admin approve/decline buttons resolve the clicker by discordId with a
  // `deactivatedAt: null` predicate; honour both so a seeded admin is found.
  findFirst: async (args: { where: { discordId?: string; deactivatedAt?: null } }) => {
    rec("user.findFirst", args.where);
    const hit = appUsers.find(
      (u) =>
        (args.where.discordId === undefined || u.discordId === args.where.discordId) &&
        (!("deactivatedAt" in args.where) || (u.deactivatedAt ?? null) === args.where.deactivatedAt),
    );
    return hit ? { ...hit } : null;
  },
  findMany: async () => appUsers.map((u) => ({ ...u })),
  update: async (args: { where: { id: string }; data: Record<string, unknown> }) => {
    rec("user.update", args);
    const u = appUsers.find((x) => x.id === args.where.id);
    if (u) Object.assign(u, args.data);
    return u ? { ...u } : {};
  },
  updateMany: async (args: unknown) => { rec("user.updateMany", args); return { count: 0 }; },
  create: async (args: unknown) => { rec("user.create", args); return { id: "new" }; },
  // mergeDiscordIntoWebAccount removes the @discord.local shadow row once its
  // requests have been migrated. Without this the merge throws into the route
  // catch and the link silently fails - the token is never consumed.
  delete: async (args: { where: { id: string } }) => {
    rec("user.delete", args.where);
    appUsers = appUsers.filter((u) => u.id !== args.where.id);
    return {};
  },
  deleteMany: async (args: unknown) => { rec("user.deleteMany", args); return { count: 0 }; },
  count: async () => appUsers.length,
});

for (const m of [
  "mediaRequest", "auditLog", "plexLibraryItem", "jellyfinLibraryItem", "tmdbCache",
  "tmdbMediaCore", "radarrWantedItem", "sonarrWantedItem", "blacklistItem", "issue",
  "deletionVote", "notification", "hiddenItem", "watchlistItem", "discordMergeCode",
  // issueMessage/issueGrab: mergeDiscordIntoWebAccount reassigns them from the
  // shadow row. An unstubbed model throws into the route catch, so the link just
  // reports "could not link" and the token is silently left unconsumed.
  "pushSubscription", "mediaServerUser", "playHistory", "issueMessage", "issueGrab",
  "authSession", "account",
]) {
  shadowPrismaModel(prisma, m, {
    findMany: async (args: unknown) => { rec(`${m}.findMany`, args); return []; },
    findUnique: async () => null, findFirst: async () => null, count: async () => 0,
    groupBy: async () => [], aggregate: async () => ({ _count: { _all: 0 }, _sum: {} }),
    create: async (args: unknown) => { rec(`${m}.create`, args); return { id: "x" }; },
    createMany: async () => ({ count: 0 }), update: async (args: unknown) => { rec(`${m}.update`, args); return {}; },
    updateMany: async () => ({ count: 0 }), upsert: async () => ({}),
    deleteMany: async (args: unknown) => { rec(`${m}.deleteMany`, args); return { count: 0 }; },
  });
}
// Cached TMDB title translations (`<movie|tv>:<id>:i18n:v2`), for the replies
// that localize titles (guardrail 40a). Empty unless a test seeds one.
const translationRows = new Map<string, string>();
shadowPrismaModel(prisma, "tmdbCache", {
  findMany: async (args: { where?: { key?: { in?: string[] } } }) =>
    (args.where?.key?.in ?? []).filter((k) => translationRows.has(k)).map((k) => ({
      key: k, data: translationRows.get(k)!, expiresAt: new Date(Date.now() + 3_600_000),
    })),
  findUnique: async () => null, findFirst: async () => null, count: async () => 0,
  create: async () => ({}), createMany: async () => ({ count: 0 }), update: async () => ({}),
  updateMany: async () => ({ count: 0 }), upsert: async () => ({}), deleteMany: async () => ({ count: 0 }),
});
shadowPrismaClientMethod(prisma, "$transaction", async (arg: unknown) => {
  if (Array.isArray(arg)) return Promise.all(arg);
  inTx = true;
  try {
    return await (arg as (tx: unknown) => Promise<unknown>)(prisma);
  } finally {
    inTx = false;
  }
});
shadowPrismaClientMethod(prisma, "$queryRaw", async () => []);
shadowPrismaClientMethod(prisma, "$queryRawUnsafe", async () => []);
shadowPrismaClientMethod(prisma, "$executeRaw", async () => 1);
shadowPrismaClientMethod(prisma, "$executeRawUnsafe", async () => 1);

// MediaRequest rows for the admin approve/decline buttons: findUnique by id and a
// status-predicated updateMany (the CAS the handler relies on). Shadows the
// generic no-op delegate installed above.
type RequestRow = Record<string, unknown> & { id: string; status: string };
let requestRows: RequestRow[] = [];
// Another user's APPROVED/AVAILABLE request for the picked title (the pick flow's
// "already greenlit" mirror lookup, `status: { in: [...] }`). Every other findFirst
// (the clicker's own `existing` row, `earlierPending`) answers null.
let greenlitPeer: { status: string } | null = null;
// Another user's PENDING request for the picked title (the pending branch's
// first-pending read, `status: "PENDING"`); recorded with whether it ran in a tx.
let pendingPeer: { id: string } | null = null;
const pendingPeerReads: Array<{ inTx: boolean }> = [];
// When set, mediaRequest.create throws it (a duplicate-request race, P2002).
let requestCreateThrows: Error | null = null;
shadowPrismaModel(prisma, "mediaRequest", {
  // Projects through `select` like Prisma does, so a column the handler forgets
  // to select is missing here too.
  findUnique: async (args: { where: { id: string }; select?: Record<string, boolean> }) => {
    const r = requestRows.find((x) => x.id === args.where.id);
    if (!r) return null;
    return args.select ? Object.fromEntries(Object.entries(r).filter(([k]) => args.select![k] === true)) : { ...r };
  },
  updateMany: async (args: { where: { id: string; status?: string }; data: Record<string, unknown> }) => {
    rec("mediaRequest.updateMany", args);
    let count = 0;
    for (const r of requestRows) {
      if (r.id !== args.where.id) continue;
      if (args.where.status !== undefined && r.status !== args.where.status) continue;
      Object.assign(r, args.data);
      count++;
    }
    return { count };
  },
  findMany: async (args: { where?: { id?: { in?: string[] }; status?: string | { in?: string[] } } }) => {
    rec("mediaRequest.findMany", args);
    const w = args?.where;
    // The post-push re-read of which approvals still stand.
    // The post-push re-read asks for a status LIST (APPROVAL_STILL_TRUE).
    const statusOk = (st: string) => (typeof w?.status === "string" ? st === w.status : (w?.status?.in ?? []).includes(st));
    return w?.id?.in && w.status ? requestRows.filter((r) => w.id!.in!.includes(r.id) && statusOk(r.status)).map((r) => ({ id: r.id })) : [];
  },
  findFirst: async (args: { where: { status?: string | { in?: string[] }; id?: unknown } }) => {
    rec("mediaRequest.findFirst", args.where);
    if (args.where.status === "PENDING" && args.where.id === undefined) {
      pendingPeerReads.push({ inTx });
      return pendingPeer;
    }
    if (typeof args.where.status === "string") return null;
    // Honour the queried status list, like the real lookup: a peer whose status
    // the caller did not ask for is not found.
    return greenlitPeer && args.where.status?.in?.includes(greenlitPeer.status) ? greenlitPeer : null;
  },
  count: async () => 0,
  groupBy: async () => [], aggregate: async () => ({ _count: { _all: 0 }, _sum: {} }),
  create: async (args: { data: Record<string, unknown> }) => {
    rec("mediaRequest.create", args);
    if (requestCreateThrows) throw requestCreateThrows;
    // Kept, so the chokepoint's status-guarded rollback (an auto-approve whose
    // push failed) finds the row it created.
    const row: RequestRow = { status: "PENDING", ...args.data, id: `x${requestRows.length}`, createdAt: new Date() };
    requestRows.push(row);
    return { ...row };
  },
  createMany: async () => ({ count: 0 }), update: async (args: unknown) => { rec("mediaRequest.update", args); return {}; },
  upsert: async () => ({}), deleteMany: async () => ({ count: 0 }),
});

// Outbound notification channels (notify-agents.ts): none unless a test seeds
// one. The feature flag defaults ON and the agent list is cached for 30s —
// hence the invalidate in beforeEach.
type AgentRow = { id: string; kind: string; name: string; events: string[]; config: unknown; secret: string | null };
const agentRows: AgentRow[] = [];
function agentRow(...events: string[]): AgentRow {
  return { id: "agent-1", kind: "webhook", name: "Hook", events, config: { url: AGENT_URL, template: null, headerName: "Authorization" }, secret: null };
}
shadowPrismaModel(prisma, "notificationAgent", {
  findMany: async () => agentRows.map((a) => ({ ...a })),
  update: async () => ({ id: "agent-1" }),
});

// ── /watchlist, /issue, /recent fixtures ─────────────────────────────────────
// Plex library rows: `libraryTmdbIds` answers availability (attachAvailability's
// OR read) and createIssue's library gate (findFirst); `recentLibraryRows` is
// what the recently-added read (ordered by addedAt) returns.
let libraryTmdbIds = new Set<number>();
let recentLibraryRows: Array<{ tmdbId: number; mediaType: string; addedAt: Date; title: string; year: string | null }> = [];
shadowPrismaModel(prisma, "plexLibraryItem", {
  findMany: async (args: { where: { OR?: Array<{ tmdbId: number; mediaType: string }> }; orderBy?: unknown }) => {
    if (args.where.OR) return args.where.OR.filter((o) => libraryTmdbIds.has(o.tmdbId)).map((o) => ({ tmdbId: o.tmdbId, mediaType: o.mediaType }));
    if (args.orderBy) return recentLibraryRows.map((r) => ({ ...r }));
    return [];
  },
  findFirst: async (args: { where: { tmdbId: number } }) => (libraryTmdbIds.has(args.where.tmdbId) ? { tmdbId: args.where.tmdbId } : null),
});
type WatchRow = { userId: string; tmdbId: number; mediaType: string; title: string; createdAt: Date };
let watchlistRows: WatchRow[] = [];
shadowPrismaModel(prisma, "watchlistItem", {
  findMany: async (args: { where: { userId: string }; take?: number }) =>
    watchlistRows.filter((w) => w.userId === args.where.userId).slice(0, args.take ?? Infinity).map((w) => ({ ...w })),
  count: async (args: { where: { userId: string; tmdbId?: number; mediaType?: string } }) =>
    watchlistRows.filter((w) =>
      w.userId === args.where.userId &&
      (args.where.tmdbId === undefined || w.tmdbId === args.where.tmdbId) &&
      (args.where.mediaType === undefined || w.mediaType === args.where.mediaType)).length,
  findFirst: async (args: { where: { userId: string; tmdbId: number; mediaType: string } }) =>
    watchlistRows.find((w) => w.userId === args.where.userId && w.tmdbId === args.where.tmdbId && w.mediaType === args.where.mediaType) ?? null,
  create: async (args: { data: WatchRow & { posterPath: string | null } }) => {
    rec("watchlistItem.create", args.data);
    watchlistRows.push({ userId: args.data.userId, tmdbId: args.data.tmdbId, mediaType: args.data.mediaType, title: args.data.title, createdAt: new Date() });
    return { tmdbId: args.data.tmdbId, mediaType: args.data.mediaType, title: args.data.title, posterPath: null, createdAt: new Date() };
  },
  deleteMany: async (args: { where: { userId: string; tmdbId: number; mediaType: string } }) => {
    rec("watchlistItem.deleteMany", args.where);
    const before = watchlistRows.length;
    watchlistRows = watchlistRows.filter((w) => !(w.userId === args.where.userId && w.tmdbId === args.where.tmdbId && w.mediaType === args.where.mediaType));
    return { count: before - watchlistRows.length };
  },
});
let hiddenRows: Array<{ userId: string; tmdbId: number; mediaType: string }> = [];
shadowPrismaModel(prisma, "hiddenItem", {
  findMany: async (args: { where: { userId: string } }) => hiddenRows.filter((h) => h.userId === args.where.userId),
});
const { clearRecentlyAddedCache } = await import("../src/lib/recently-added.ts");

const interactions = await import("../src/app/api/interactions/route.ts");
const signature = await import("../src/lib/discord-interactions/signature.ts");

// ── invocation ───────────────────────────────────────────────────────────────
let idSeq = 0;
function nextInteractionId(): string {
  idSeq++;
  return `9${String(idSeq).padStart(17, "0")}`;
}

type PostOpts = {
  signed?: boolean;          // sign with the real key (default true)
  signature?: string;        // override the signature outright
  timestamp?: string;        // override the timestamp
  rawBody?: string;          // send this exact body instead of JSON.stringify
  contentLength?: string;    // override the Content-Length header
};

// The configured server (discordGuildId). Every command/component payload is
// sent FROM it unless the test names a guild_id itself — an explicit
// `guild_id: undefined` models a DM (JSON drops the key).
const GUILD_ID = "555555555555555555";
function fromGuild(payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const p = payload as Record<string, unknown>;
  if ((p.type === 2 || p.type === 3) && !("guild_id" in p)) return { ...p, guild_id: GUILD_ID };
  return payload;
}

async function post(payload: unknown, opts: PostOpts = {}): Promise<Response> {
  const body = opts.rawBody ?? JSON.stringify(fromGuild(payload));
  const timestamp = opts.timestamp ?? String(Math.floor(Date.now() / 1000));
  const signature = opts.signature ?? (opts.signed === false ? "00".repeat(64) : signBody(timestamp, body));
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-signature-ed25519": signature,
    "x-signature-timestamp": timestamp,
  };
  const req = new NextRequest("http://localhost:3000/api/interactions", { method: "POST", headers, body });
  if (opts.contentLength) req.headers.set("content-length", opts.contentLength);
  return interactions.POST(req);
}

const ping = () => ({ id: nextInteractionId(), type: 1 });
const command = (name: string, options: Array<{ name: string; value: string }> = [], discordUserId = "123456789012345678") => ({
  id: nextInteractionId(),
  type: 2,
  application_id: "app-1",
  token: "interaction-token",
  member: { user: { id: discordUserId, username: "someone" } },
  data: { name, options },
});

// The link redemption is fire-and-forget behind withDiscordTimeout; poll for it.
async function waitFor(predicate: () => boolean, turns = 60): Promise<void> {
  for (let i = 0; i < turns; i++) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 0));
  }
}

beforeEach(async () => {
  // Drain any fire-and-forget work from the previous test before resetting, so
  // one test's deferred command handler can't write into the next one's log.
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  ops = [];
  nonces = new Set();
  nonceWriteThrows = null;
  linkTokens = [];
  linkReadGate = null;
  inTx = false;
  appUsers = [];
  fetchCalls.length = 0;
  discordEdits.length = 0;
  warns.length = 0;
  errors.length = 0;
  settings.clear();
  settings.set("discordPublicKey", PUBLIC_KEY_HEX);
  settings.set("discordBotToken", "a-bot-token");
  settings.set("discordGuildId", GUILD_ID);
  // The pick button spends the web request budget; the limiter is process-wide
  // and one account clicks throughout this file, so lift it (0 = unlimited).
  settings.set("rateLimitRequests", "0");
  signature.invalidatePublicKeyCache();
  invalidateFeatureFlagCache();
  requestRows = [];
  greenlitPeer = null;
  pendingPeer = null;
  pendingPeerReads.length = 0;
  requestCreateThrows = null;
  radarrAddStatus = null;
  pendingRows.clear();
  arrAvailableRows.clear();
  agentRows.length = 0;
  agentPosts.length = 0;
  invalidateAgentCache();
  tmdbSearchResults = [];
  libraryTmdbIds = new Set();
  recentLibraryRows = [];
  watchlistRows = [];
  hiddenRows = [];
  clearRecentlyAddedCache();
  welcomeGate = null;
  translationRows.clear();
});

// ── 2: unconfigured bot refuses ──────────────────────────────────────────────

const isTmdbHost = (u: URL): boolean => u.hostname === "themoviedb.org" || u.hostname.endsWith(".themoviedb.org");

test("with NO public key configured the endpoint refuses with 503, never falls open", async () => {
  settings.delete("discordPublicKey");
  signature.invalidatePublicKeyCache();
  const res = await post(ping());
  assert.equal(res.status, 503);
  assert.match(await res.text(), /not configured/i);
});

// ── 3: the signature gate ────────────────────────────────────────────────────

test("a correctly signed PING is answered with PONG", async () => {
  const res = await post(ping());
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { type: 1 });
});

test("an UNSIGNED request is 401", async () => {
  const res = await post(ping(), { signed: false });
  assert.equal(res.status, 401);
  assert.match(await res.text(), /signature/i);
});

test("a signature over a DIFFERENT body is 401 — the body is covered, not just present", async () => {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = signBody(timestamp, JSON.stringify({ id: "1", type: 1 }));
  const res = await post(null, { rawBody: JSON.stringify({ id: "2", type: 2 }), timestamp, signature });
  assert.equal(res.status, 401);
});

test("a signature over a DIFFERENT timestamp is 401 — the timestamp is covered too", async () => {
  const realTs = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify(ping());
  const signature = signBody(String(Number(realTs) - 100), body);
  const res = await post(null, { rawBody: body, timestamp: realTs, signature });
  assert.equal(res.status, 401);
});

test("a signature from the WRONG key is 401", async () => {
  const other = generateKeyPairSync("ed25519");
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify(ping());
  const signature = cryptoSign(null, Buffer.from(timestamp + body), other.privateKey).toString("hex");
  const res = await post(null, { rawBody: body, timestamp, signature });
  assert.equal(res.status, 401);
});

for (const [label, sig] of [
  ["an empty signature", ""],
  ["a non-hex signature", "not-hex-at-all"],
  ["a truncated signature", "abcd"],
  ["an over-long signature", "ab".repeat(200)],
] as const) {
  test(`${label} is a clean 401, not a crash`, async () => {
    const res = await post(ping(), { signature: sig });
    assert.equal(res.status, 401);
  });
}

test("a malformed public key setting yields 401 rather than throwing", async () => {
  settings.set("discordPublicKey", "not-a-key");
  signature.invalidatePublicKeyCache();
  assert.equal((await post(ping())).status, 401);
});

test("SIGNATURE VERIFICATION RUNS BEFORE JSON.parse", async () => {
  // Parsing untrusted input ahead of authentication is the classic ordering
  // mistake. A malformed body from an UNSIGNED caller must be rejected as
  // unsigned (401), never as bad JSON (400).
  const res = await post(null, { rawBody: "{not json at all", signed: false });
  assert.equal(res.status, 401, "an unsigned malformed body must be refused as unsigned");
});

test("a malformed body from a SIGNED caller is a 400", async () => {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = "{still not json";
  const res = await post(null, { rawBody: body, timestamp, signature: signBody(timestamp, body) });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, "Invalid JSON");
});

test("the signature-failure log never echoes the signature or the body", async () => {
  await post(ping(), { signature: "de".repeat(64) });
  const dump = warns.join(" | ");
  assert.ok(dump.includes("[interactions]"), "the rejection should be logged");
  assert.ok(!dump.includes("de".repeat(64)), "the presented signature must not be logged");
});

// ── 1: body caps run first ───────────────────────────────────────────────────

test("an oversized Content-Length is rejected before any signature work", async () => {
  const res = await post(ping(), { contentLength: String(2 * 1024 * 1024) });
  assert.ok(res.status === 400 || res.status === 413, `expected a cap rejection, got ${res.status}`);
  assert.equal(opsOf("setting.findUnique").length, 0, "the public-key read must not happen for an oversized body");
});

test("an oversized BODY is rejected even without a Content-Length header", async () => {
  // A proxy can strip Content-Length on a chunked upload; the capped read is the
  // backstop, and it runs before the public-key read and the signature check.
  const huge = JSON.stringify({ id: "1", type: 1, pad: "z".repeat(1_100_000) });
  const res = await post(null, { rawBody: huge });
  assert.equal(res.status, 413);
  assert.equal(opsOf("setting.findUnique").length, 0, "the public-key read must not happen for an oversized body");
});

test("a chunked over-cap body is refused without reading it to the end", async () => {
  let pulls = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls++;
      controller.enqueue(new Uint8Array(64 * 1024).fill(0x7a));
      if (pulls >= 200) controller.close(); // ~12.5 MB offered
    },
  }, { highWaterMark: 0 });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const req = new NextRequest("http://localhost:3000/api/interactions", {
    method: "POST",
    headers: { "x-signature-ed25519": "00".repeat(64), "x-signature-timestamp": timestamp },
    body: stream,
    duplex: "half",
  } as unknown as ConstructorParameters<typeof NextRequest>[1]);
  assert.equal(req.headers.get("content-length"), null);
  const res = await interactions.POST(req);
  assert.equal(res.status, 413);
  assert.ok(pulls <= 20, `read ${pulls} chunks of 64KB against a 1MB cap`);
  assert.equal(opsOf("setting.findUnique").length, 0);
});

// ── 4: the asymmetric timestamp window ───────────────────────────────────────

test("a timestamp older than 5s is rejected", async () => {
  const old = String(Math.floor(Date.now() / 1000) - 10);
  const body = JSON.stringify(ping());
  const res = await post(null, { rawBody: body, timestamp: old, signature: signBody(old, body) });
  assert.equal(res.status, 401);
  assert.match(await res.text(), /timestamp/i);
});

test("a timestamp within the 5s past window is accepted", async () => {
  const recent = String(Math.floor(Date.now() / 1000) - 2);
  const body = JSON.stringify(ping());
  const res = await post(null, { rawBody: body, timestamp: recent, signature: signBody(recent, body) });
  assert.equal(res.status, 200);
});

test("the FUTURE tolerance is tighter than the past one — a future timestamp widens the replay window", async () => {
  const body = JSON.stringify(ping());
  // +1s: benign clock skew, accepted.
  const near = String(Math.floor(Date.now() / 1000) + 1);
  assert.equal((await post(null, { rawBody: body, timestamp: near, signature: signBody(near, body) })).status, 200);

  // +4s: a 4s-OLD timestamp would pass the 5s past window, but 4s in the
  // FUTURE is past the 2s skew allowance, so it is rejected. (A value above 5s
  // would be rejected either way and would not prove the asymmetry.)
  const body2 = JSON.stringify(ping());
  const far = String(Math.floor(Date.now() / 1000) + 4);
  assert.equal((await post(null, { rawBody: body2, timestamp: far, signature: signBody(far, body2) })).status, 401);
});

test("a non-numeric timestamp is rejected rather than producing NaN arithmetic", async () => {
  const body = JSON.stringify(ping());
  const res = await post(null, { rawBody: body, timestamp: "not-a-number", signature: signBody("not-a-number", body) });
  assert.equal(res.status, 401);
});

// ── PING exemptions ──────────────────────────────────────────────────────────

test("PING answers PONG even when the Discord integration is DISABLED", async () => {
  // Otherwise Discord's endpoint verification fails while the feature is off and
  // the operator cannot re-enable it without re-verifying.
  settings.set("feature.integration.discord", "false");
  invalidateFeatureFlagCache();
  const res = await post(ping());
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { type: 1 });
});

test("PING is still signature-gated — the exemption is from the FEATURE gate only", async () => {
  settings.set("feature.integration.discord", "false");
  invalidateFeatureFlagCache();
  assert.equal((await post(ping(), { signed: false })).status, 401);
});

// ── the feature gate is an ephemeral message, not an error ───────────────────

test("a real interaction while DISABLED gets an ephemeral explanation, not an error status", async () => {
  settings.set("feature.integration.discord", "false");
  invalidateFeatureFlagCache();
  const res = await post(command("status"));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.type, 4, "type 4 = immediate reply");
  assert.equal(body.data.flags, 64, "flags 64 = ephemeral");
  assert.match(body.data.content, /disabled/i);
});

// ── the server gate (discord-guild.ts) ───────────────────────────────────────
// The signature proves an interaction came from Discord, not from OUR server.
// Commands registered globally (or a leftover global set) work in every server
// the bot is in, so a stranger who adds the bot to their own server could run
// /request here. Everything but PING must come from the configured guild.

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
}

test("server gate: a /request from ANOTHER server is refused ephemerally and nothing runs", async () => {
  const res = await post({ ...command("request", [{ name: "type", value: "movie" }, { name: "query", value: "matrix" }]), guild_id: "666666666666666666" });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.type, 4, "an immediate reply, not a deferral (type 5) that would run the handler");
  assert.equal(body.data.flags, 64, "ephemeral");
  assert.equal(body.data.content, "This bot only answers in its own Discord server.");
  await settle();
  assert.equal(opsOf("discordSearchCache.create").length, 0, "refused before the replay guard writes a nonce");
  assert.equal(opsOf("user.findUnique").length, 0, "no account is looked up");
  assert.equal(opsOf("user.create").length, 0, "no @discord.local shadow account is created");
  assert.equal(fetchCalls.length, 0, "no TMDB search and no Discord edit");
});

test("server gate: a DM (no guild_id) is refused — /link from a DM doesn't redeem the token", async () => {
  appUsers.push({ id: "web-1", email: "web@example.com", name: "Web", discordId: null, role: "USER", deactivatedAt: null });
  linkTokens.push({ token: sha256("A".repeat(32)), userId: "web-1", expiresAt: new Date(Date.now() + 60_000), discordId: null, user: appUsers[0] });
  const dm = { ...command("link", [{ name: "token", value: "a".repeat(32) }]), member: undefined, user: { id: "123456789012345678", username: "someone" }, guild_id: undefined };
  const body = await (await post(dm)).json();
  assert.equal(body.type, 4);
  assert.equal(body.data.content, "This bot only answers in its own Discord server.");
  await settle();
  assert.equal(opsOf("discordLinkToken.findUnique").length, 0, "the link token is never read");
  assert.equal(linkTokens.length, 1, "nor consumed");
  assert.equal(appUsers[0].discordId, null, "and no Discord id is bound");
});

test("server gate: a button click from another server is refused — an approve never lands", async () => {
  requestRows = [{ id: "req-x", title: "The Matrix", mediaType: "MOVIE", tmdbId: 603, posterPath: null, status: "PENDING", requestedBy: "u-req", qualityProfileId: null, arrInstance: "" }];
  const click = {
    id: nextInteractionId(), type: 3, application_id: "app-1", token: "t", guild_id: "666666666666666666",
    member: { user: { id: "222222222222222222", username: "admin" } },
    data: { custom_id: "admin_approve:req-x" },
  };
  const body = await (await post(click)).json();
  assert.equal(body.type, 4, "not the type-6 acknowledgement that runs the component handler");
  assert.equal(body.data.flags, 64);
  await settle();
  assert.equal(opsOf("mediaRequest.updateMany").length, 0);
  assert.equal(requestRows[0].status, "PENDING");
});

test("server gate: with NO Guild ID configured every interaction is refused (fail closed); PING still answers", async () => {
  settings.delete("discordGuildId");
  assert.deepEqual(await (await post(ping())).json(), { type: 1 }, "Discord's endpoint verification keeps passing");
  for (const payload of [command("status"), { ...command("status"), guild_id: "666666666666666666" }]) {
    const body = await (await post(payload)).json();
    assert.equal(body.type, 4);
    assert.equal(body.data.flags, 64);
    assert.match(body.data.content, /Guild \(Server\) ID/, "tells the admin what to set");
  }
  await settle();
  assert.equal(opsOf("discordSearchCache.create").length, 0);
  assert.equal(fetchCalls.length, 0);
});

test("server gate: the refusal follows the invoker's Discord locale", async () => {
  const body = await (await post({ ...command("status"), guild_id: "666666666666666666", locale: "es-ES" })).json();
  assert.equal(body.data.content, "Este bot solo responde en su propio servidor de Discord.");
});

test("server gate: the configured guild passes (with surrounding whitespace in the setting)", async () => {
  settings.set("discordGuildId", ` ${GUILD_ID} `);
  const body = await (await post(command("status"))).json();
  assert.equal(body.type, 5, "deferred — the handler runs");
});

// ── reply language ───────────────────────────────────────────────────────────

test("replies follow the invoker's Discord locale (es-ES → Spanish); no locale and no linked choice → English", async () => {
  settings.set("feature.integration.discord", "false");
  invalidateFeatureFlagCache();
  const disabled = await (await post({ ...command("status"), locale: "es-ES" })).json();
  assert.equal(disabled.data.content, "La integración con Discord está desactivada.");
  assert.equal(disabled.type, 4, "machine fields are never translated");

  settings.delete("feature.integration.discord");
  invalidateFeatureFlagCache();
  await post({ ...command("status"), locale: "es-419" });
  await waitFor(() => discordEdits.length > 0);
  assert.equal(discordEdits[0].content, "Todavía no tienes solicitudes.");

  discordEdits.length = 0;
  await post(command("status")); // no interaction.locale, no linked account
  await waitFor(() => discordEdits.length > 0);
  assert.equal(discordEdits[0].content, "You have no requests yet.");
});

test("with no usable Discord locale, the linked account's stored language is used", async () => {
  appUsers = [{ id: "u-es", email: "es@example.com", discordId: "123456789012345678", locale: "es" }];
  await post({ ...command("status"), locale: "ru" }); // unsupported → fall back to the linked user
  await waitFor(() => discordEdits.length > 0);
  // The linked user has no requests in this harness.
  assert.equal(discordEdits[0].content, "Todavía no tienes solicitudes.");
});

test("a Traditional Chinese Discord client (zh-TW / zh-HK) is not answered in Simplified: the linked account's language applies", async () => {
  appUsers = [{ id: "u-es", email: "es@example.com", discordId: "123456789012345678", locale: "es" }];
  for (const locale of ["zh-TW", "zh-HK", "zh-Hant"]) {
    discordEdits.length = 0;
    await post({ ...command("status"), locale });
    await waitFor(() => discordEdits.length > 0);
    assert.equal(discordEdits[0].content, "Todavía no tienes solicitudes.", locale);
  }
  // A Simplified tag still reads as "zh".
  discordEdits.length = 0;
  await post({ ...command("status"), locale: "zh-CN" });
  await waitFor(() => discordEdits.length > 0);
  assert.notEqual(discordEdits[0].content, "Todavía no tienes solicitudes.");
  assert.notEqual(discordEdits[0].content, "You have no requests yet.");
});

test("a disabled integration runs NO command work", async () => {
  settings.set("feature.integration.discord", "false");
  invalidateFeatureFlagCache();
  // A well-formed code, so only the gate (not the code's shape) stops the lookup.
  await post(command("link", [{ name: "token", value: LINK_CODE }]));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(opsOf("discordLinkToken.findUnique").length, 0);
});

// ── 5: the interaction-id replay guard ───────────────────────────────────────

test("a REPLAYED interaction id is rejected with 401", async () => {
  // Defence-in-depth beyond the 5s window: a captured, validly-signed
  // interaction can otherwise be re-POSTed inside it.
  const payload = command("status");
  assert.equal((await post(payload)).status, 200);
  const replay = await post(payload);
  assert.equal(replay.status, 401);
  assert.match(await replay.text(), /duplicate/i);
});

test("the replay guard records one nonce per interaction id", async () => {
  const payload = command("status");
  await post(payload);
  const keys = opsOf("discordSearchCache.create").map((o) => o.args as string);
  assert.deepEqual(keys, [`nonce:${payload.id}`]);
});

test("DISTINCT interaction ids are both accepted", async () => {
  assert.equal((await post(command("status"))).status, 200);
  assert.equal((await post(command("status"))).status, 200);
});

test("a replayed interaction does NO command work", async () => {
  const payload = command("link", [{ name: "token", value: LINK_CODE }]);
  linkTokens = [{
    token: sha256(LINK_CODE), userId: "u1", expiresAt: new Date(Date.now() + 60_000), discordId: null,
    user: { id: "u1", email: "u1@example.com", name: "One", role: "USER" },
  }];
  await post(payload);
  await waitFor(() => linkTokens.length === 0);
  ops = [];
  const replay = await post(payload);
  assert.equal(replay.status, 401);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(opsOf("discordLinkToken.findUnique").length, 0);
});

test("a STORAGE HICCUP in the replay guard must NOT drop a legitimate interaction", async () => {
  // Best-effort by design: only an actual unique violation counts as a replay.
  // Treating any write failure as one would make a transient DB blip silently
  // eat real commands.
  nonceWriteThrows = new Error("connection reset");
  const res = await post(command("status"));
  assert.equal(res.status, 200, "a non-P2002 failure must not reject the interaction");
  assert.ok(errors.some((e) => e.includes("[interactions]")), "the hiccup should still be logged");
});

test("PING is exempt from the replay guard", async () => {
  // Discord re-verifies endpoints with repeated PINGs.
  const payload = ping();
  assert.equal((await post(payload)).status, 200);
  assert.equal((await post(payload)).status, 200, "a repeated PING must keep answering");
});

// ── interaction-type dispatch ────────────────────────────────────────────────

test("a slash command (type 2) is acknowledged with a deferred EPHEMERAL response", async () => {
  const res = await post(command("status"));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.type, 5, "type 5 = deferred");
  assert.equal(body.data.flags, 64, "the deferral must be ephemeral");
});

test("a component interaction (type 3) is acknowledged with type 6", async () => {
  const res = await post({
    id: nextInteractionId(), type: 3, application_id: "app-1", token: "t",
    member: { user: { id: "123456789012345678" } },
    data: { custom_id: "noop" },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { type: 6 });
});

test("an unknown interaction type is a 400", async () => {
  const res = await post({ id: nextInteractionId(), type: 99 });
  assert.equal(res.status, 400);
});

// ── /link redemption: the counterpart to the generate-link binding ───────────

function seedLinkToken(over: Partial<LinkToken> = {}): LinkToken {
  const t: LinkToken = {
    token: sha256(LINK_CODE), userId: "u1", expiresAt: new Date(Date.now() + 60_000), discordId: null,
    user: { id: "u1", email: "u1@example.com", name: "One", role: "USER" },
    ...over,
  };
  linkTokens = [t];
  return t;
}

test("a token BOUND to another Discord account is refused", async () => {
  // The counterpart to generate-link's binding: without this check the token is
  // a bearer credential and whoever sees it inherits the victim's history.
  seedLinkToken({ discordId: "999999999999999999" });
  await post(command("link", [{ name: "token", value: LINK_CODE }], "123456789012345678"));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(linkTokens.length, 1, "a mismatched binding must not consume the token");
  assert.equal(opsOf("user.update").length, 0, "and must not link anything");
});

test("a token bound to the REDEEMING account is accepted", async () => {
  seedLinkToken({ discordId: "123456789012345678" });
  await post(command("link", [{ name: "token", value: LINK_CODE }], "123456789012345678"));
  await waitFor(() => linkTokens.length === 0);
  assert.equal(linkTokens.length, 0, "a matching binding should redeem");
});

test("an UNBOUND token is redeemable by the caller (the web-UI flow)", async () => {
  seedLinkToken({ discordId: null });
  await post(command("link", [{ name: "token", value: LINK_CODE }], "123456789012345678"));
  await waitFor(() => linkTokens.length === 0);
  assert.equal(linkTokens.length, 0);
});

test("an unknown token is refused without touching any account", async () => {
  seedLinkToken();
  await post(command("link", [{ name: "token", value: "F".repeat(32) }]));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(linkTokens.length, 1);
  assert.equal(opsOf("user.update").length, 0);
});

test("an EXPIRED token is deleted rather than left redeemable — with deleteMany, never a bare delete", async () => {
  seedLinkToken({ expiresAt: new Date(Date.now() - 1000) });
  await post(command("link", [{ name: "token", value: LINK_CODE }]));
  await waitFor(() => opsOf("discordLinkToken.deleteMany").length > 0);
  assert.deepEqual(opsOf("discordLinkToken.deleteMany").map((o) => o.args), [{ token: sha256(LINK_CODE), inTx: false }], "an expired token must be cleaned up");
  assert.equal(opsOf("discordLinkToken.delete").length, 0, "a bare delete throws P2025 when the purge cron got there first");
});

test("an expired token the purge already removed still answers 'expired', not 'unexpected error'", async () => {
  // The row was read, then swept before the cleanup ran: the cleanup finds
  // nothing to delete, which must not turn into the generic failure.
  const t = seedLinkToken({ expiresAt: new Date(Date.now() - 1000) });
  linkReadGate = null;
  const origFind = (prisma as unknown as { discordLinkToken: { findUnique: (a: unknown) => Promise<unknown> } }).discordLinkToken.findUnique;
  (prisma as unknown as { discordLinkToken: { findUnique: (a: unknown) => Promise<unknown> } }).discordLinkToken.findUnique = async (a: unknown) => {
    const row = await origFind(a);
    linkTokens = []; // the purge cron's sweep lands right after the read
    return row ?? t;
  };
  try {
    await post(command("link", [{ name: "token", value: LINK_CODE }], "200000000000000009"));
    await waitFor(() => discordEdits.length > 0);
  } finally {
    (prisma as unknown as { discordLinkToken: { findUnique: (a: unknown) => Promise<unknown> } }).discordLinkToken.findUnique = origFind;
  }
  assert.equal(discordEdits[0].content, "Could not link account: Token has expired — generate a new one on your Profile page.");
});

test("a successful redemption consumes the token with deleteMany, never a bare delete", async () => {
  // A concurrent duplicate /link races both callers past the merge; the loser's
  // bare delete would throw P2025 and report "unexpected error" for a link that
  // actually SUCCEEDED.
  seedLinkToken();
  await post(command("link", [{ name: "token", value: LINK_CODE }]));
  await waitFor(() => opsOf("discordLinkToken.deleteMany").length > 0);
  assert.ok(opsOf("discordLinkToken.deleteMany").length > 0);
});

test("a Discord id already linked to a REAL other account blocks the redemption", async () => {
  seedLinkToken();
  appUsers = [{ id: "other", email: "other@example.com", discordId: "123456789012345678", role: "USER" }];
  await post(command("link", [{ name: "token", value: LINK_CODE }], "123456789012345678"));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(linkTokens.length, 1, "the token must survive a blocked redemption");
});

test("a @discord.local SHADOW account an admin DEACTIVATED is refused — the link would lift the deactivation", async () => {
  seedLinkToken();
  appUsers = [{ id: "shadow", email: "123456789012345678@discord.local", discordId: "123456789012345678", role: "USER", deactivatedAt: new Date() }];
  await post(command("link", [{ name: "token", value: LINK_CODE }], "123456789012345678"));
  await waitFor(() => discordEdits.length > 0);
  assert.equal(discordEdits[0].content, "Could not link account: This account has been deactivated.");
  assert.equal(opsOf("user.delete").length, 0, "the disabled shadow is never folded in");
  assert.equal(opsOf("user.update").length, 0, "nothing is linked");
});

test("a @discord.local SHADOW account does NOT block the redemption", async () => {
  // Merging the shadow account is the whole point of linking.
  seedLinkToken();
  appUsers = [{ id: "shadow", email: "123456789012345678@discord.local", discordId: "123456789012345678", role: "USER" }];
  await post(command("link", [{ name: "token", value: LINK_CODE }], "123456789012345678"));
  await waitFor(() => linkTokens.length === 0);
  assert.equal(linkTokens.length, 0);
});

// ── the code is stored hashed ───────────────────────────────────────────────

test("PIN: /link looks the row up by the SHA-256 of the typed code, normalized first", async () => {
  // A lower-case, space-padded copy of the code must still redeem: normalize,
  // then hash, then look up.
  seedLinkToken();
  // Own Discord ids from here on: /link is rate-limited per Discord user (10 a
  // minute), and the tests above have spent the default id's budget.
  await post(command("link", [{ name: "token", value: `  ${LINK_CODE.toLowerCase()} ` }], "200000000000000001"));
  await waitFor(() => linkTokens.length === 0);
  const lookups = opsOf("discordLinkToken.findUnique").map((o) => o.args as { token?: string });
  assert.deepEqual(lookups, [{ token: sha256(LINK_CODE) }], "the lookup key is the hash, never the typed code");
  assert.equal(linkTokens.length, 0, "the code redeems");
  const consumed = opsOf("discordLinkToken.deleteMany").map((o) => o.args as { token: string; inTx: boolean });
  assert.equal(consumed.length, 1);
  assert.equal(consumed[0].token, sha256(LINK_CODE), "and is consumed by its hash");
});

test("PIN: a code stored before hashing shipped is NOT redeemable — it fails once and the user makes a new one", async () => {
  // The documented upgrade behaviour: a row minted by the old route holds the
  // plaintext code. Accepting it would need a lookup by the typed value, which
  // is exactly what would let a value read from the DB be redeemed.
  seedLinkToken({ token: LINK_CODE });
  await post(command("link", [{ name: "token", value: LINK_CODE }], "200000000000000002"));
  await waitFor(() => discordEdits.length > 0);
  assert.equal(discordEdits[0].content, "Could not link account: Invalid token.");
  assert.equal(linkTokens.length, 1, "the legacy row is left for the purge cron");
  assert.equal(opsOf("user.update").length, 0);
});

test("PIN: the stored hash itself is not a redeemable code", async () => {
  // What a database read or a backup file yields. It is refused by shape before
  // any lookup, and its own hash names no row either.
  seedLinkToken();
  await post(command("link", [{ name: "token", value: sha256(LINK_CODE) }], "200000000000000003"));
  await waitFor(() => discordEdits.length > 0);
  assert.equal(discordEdits[0].content, "Could not link account: Invalid token.");
  assert.equal(linkTokens.length, 1);
  assert.equal(opsOf("user.update").length, 0);
});

test("a malformed code is answered 'invalid' without a DB read", async () => {
  seedLinkToken();
  for (const value of ["ABC", "G".repeat(32), `${LINK_CODE}0`]) {
    discordEdits.length = 0;
    ops = [];
    await post(command("link", [{ name: "token", value }], "200000000000000004"));
    await waitFor(() => discordEdits.length > 0);
    assert.equal(discordEdits[0].content, "Could not link account: Invalid token.", value);
    assert.equal(opsOf("discordLinkToken.findUnique").length, 0, `${value} cost a query`);
  }
  assert.equal(linkTokens.length, 1);
});

// ── single use under concurrency ────────────────────────────────────────────

const linksOf = (discordId: string) =>
  opsOf("user.update").filter((o) => (o.args as { data?: { discordId?: string } }).data?.discordId === discordId);

test("PIN: /link consumes the token INSIDE the merge transaction, scoped to its owner and still unexpired", async () => {
  seedLinkToken();
  await post(command("link", [{ name: "token", value: LINK_CODE }], "200000000000000005"));
  await waitFor(() => linkTokens.length === 0);
  const consumed = opsOf("discordLinkToken.deleteMany").map((o) => o.args as Record<string, unknown>);
  assert.equal(consumed.length, 1, "consumed exactly once — by the claim, not again afterwards");
  assert.equal(consumed[0].inTx, true, "a delete outside the merge transaction survives a rolled-back merge");
  assert.equal(consumed[0].token, sha256(LINK_CODE));
  assert.equal(consumed[0].userId, "u1");
  assert.ok((consumed[0].expiresAt as { gt?: unknown })?.gt instanceof Date, "an expired token can't be claimed");
});

test("PIN: two Discord accounts redeeming one UNBOUND code at once link it ONCE; the loser is told it's invalid", async () => {
  // Both used to pass the read and both link — the second overwriting the first.
  seedLinkToken({ discordId: null });
  appUsers = [{ id: "u1", email: "u1@example.com", name: "One", role: "USER", discordId: null }];
  gateLinkReads(2);
  await Promise.all([
    post(command("link", [{ name: "token", value: LINK_CODE }], "200000000000000006")),
    post(command("link", [{ name: "token", value: LINK_CODE }], "200000000000000007")),
  ]);
  await waitFor(() => discordEdits.length >= 2);
  const linked = [...linksOf("200000000000000006"), ...linksOf("200000000000000007")];
  assert.equal(linked.length, 1, "exactly one Discord account is linked");
  const replies = discordEdits.map((e) => String(e.content)).sort();
  assert.equal(replies.filter((r) => r === "Could not link account: Invalid token.").length, 1, replies.join(" | "));
  assert.equal(replies.filter((r) => /One/.test(r)).length, 1, "the winner is told it worked");
  assert.equal(linkTokens.length, 0);
});

test("the same Discord account submitting /link twice at once links once and is told success both times", async () => {
  seedLinkToken({ discordId: null });
  appUsers = [{ id: "u1", email: "u1@example.com", name: "One", role: "USER", discordId: null }];
  gateLinkReads(2);
  await Promise.all([
    post(command("link", [{ name: "token", value: LINK_CODE }], "200000000000000008")),
    post(command("link", [{ name: "token", value: LINK_CODE }], "200000000000000008")),
  ]);
  await waitFor(() => discordEdits.length >= 2);
  assert.equal(linksOf("200000000000000008").length, 1);
  for (const e of discordEdits) assert.match(String(e.content), /One/, "a double-submit is not an error");
});

test("/link with no token argument does not touch the token table", async () => {
  seedLinkToken();
  await post(command("link", []));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(opsOf("discordLinkToken.findUnique").length, 0);
  assert.equal(linkTokens.length, 1);
});

test("/link is refused during maintenance: the token survives and nothing is linked", async () => {
  settings.set("maintenanceEnabled", "true");
  // A non-admin's code: the code is read (only its owner can vouch for an
  // unlinked Discord id), but nothing about it is spent.
  seedLinkToken({ user: { id: "u1", email: "u1@example.com", name: "One", role: "USER", permissions: 0n } });
  await post(command("link", [{ name: "token", value: LINK_CODE }], "200000000000000010"));
  await waitFor(() => discordEdits.length > 0, 400);
  assert.equal(discordEdits.at(-1)?.content, "The site is currently under maintenance. Please try again later.");
  assert.equal(opsOf("discordLinkToken.deleteMany").length, 0);
  assert.equal(linkTokens.length, 1);
  assert.equal(opsOf("user.update").length, 0);
});

// ── hygiene ──────────────────────────────────────────────────────────────────

test("the endpoint never echoes the bot token or the public key", async () => {
  const res = await post(command("status"));
  const text = await res.text();
  assert.ok(!text.includes("a-bot-token"));
  assert.ok(!text.includes(PUBLIC_KEY_HEX));
});

test("every refusal path answers before any command work runs", async () => {
  for (const opts of [{ signed: false }, { timestamp: String(Math.floor(Date.now() / 1000) - 60) }] as PostOpts[]) {
    ops = [];
    const res = await post(command("link", [{ name: "token", value: LINK_CODE }]), opts);
    assert.equal(res.status, 401);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(opsOf("discordLinkToken.findUnique").length, 0, "a refused interaction must not run its command");
  }
});

test("the route source contains no console.log (guardrail 7)", async () => {
  const { readFileSync, readdirSync } = await import("node:fs");
  // The route plus every module it delegates to (src/lib/discord-interactions/**).
  const files = ["src/app/api/interactions/route.ts"];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(`${dir}/${e.name}`);
      else if (e.name.endsWith(".ts")) files.push(`${dir}/${e.name}`);
    }
  };
  walk("src/lib/discord-interactions");
  assert.ok(files.length > 10, "the module tree was found");
  const code = files
    .flatMap((f) => readFileSync(f, "utf-8").split("\n"))
    .map((l) => { const i = l.indexOf("//"); return i === -1 ? l : l.slice(0, i); });
  assert.ok(!code.some((l) => /console\.log\s*\(/.test(l)));
});


// ── admin approve/decline buttons → the requester-facing hub ─────────────────
// notifyRequestStatusChange's RequestInfo names the request id `requestId`; the
// raw MediaRequest row names it `id`. Passing the row straight through
// type-checked (every other field lines up) and silently dropped the id, so
// every Discord-driven decision reached the outbound channels as
// `request.id: null` while the same decision from the web UI carried the id.
// The agent wire is the only seam where the forwarded id can be read back.

const ADMIN_DISCORD = "222222222222222222";
const button = (customId: string, discordUserId = ADMIN_DISCORD) => ({
  id: nextInteractionId(),
  type: 3,
  application_id: "app-1",
  token: "interaction-token",
  member: { user: { id: discordUserId, username: "admin" } },
  data: { custom_id: customId },
});
function seedDecisionFixture(arrInstance: string): void {
  appUsers.push({ id: "admin-1", email: "admin@example.com", name: "Admin", discordId: ADMIN_DISCORD, role: "ADMIN", permissions: 0n, deactivatedAt: null, locale: null });
  appUsers.push({ id: "u-req", email: "req@example.com", name: "Requester", discordId: null, role: "USER", permissions: 0n, deactivatedAt: null, locale: null });
  requestRows = [{ id: "req-1", title: "The Matrix", mediaType: "MOVIE", tmdbId: 603, posterPath: null, status: "PENDING", requestedBy: "u-req", qualityProfileId: null, arrInstance }];
}

test("admin_decline button: the outbound request.declined carries the ROW's id and instance, never null", async () => {
  seedDecisionFixture("4k");
  agentRows.push(agentRow("request.approved", "request.declined"));

  const res = await post(button("admin_decline:req-1"));
  assert.equal(res.status, 200);
  await waitFor(() => agentPosts.length >= 1, 400);

  assert.equal(requestRows[0].status, "DECLINED", "precondition: the button's CAS transitioned the row");
  assert.deepEqual(
    agentPosts.map((p) => [p.event, p.request]),
    [["request.declined", { id: "req-1", instance: "4k" }]],
  );
});

// The button writes no note, so the requester is told the note the row already
// holds — what the web and batch declines send for the same row.
test("admin_decline button: the decline carries the row's stored note, like the web and batch declines", async () => {
  seedDecisionFixture("");
  requestRows[0].adminNote = "already in the library as the extended cut";
  agentRows.push(agentRow("request.declined"));

  const res = await post(button("admin_decline:req-1"));
  assert.equal(res.status, 200);
  await waitFor(() => agentPosts.length >= 1, 400);

  assert.deepEqual(
    agentPosts.map((p) => [p.event, p.request?.id, p.text]),
    [["request.declined", "req-1", "already in the library as the extended cut"]],
  );
});

test("admin_approve button: the outbound request.approved carries the ROW's id, never null", async () => {
  seedDecisionFixture("");
  settings.set("radarrUrl", `http://${RADARR_HOST}:7878`);
  settings.set("radarrApiKey", "radarr-key");
  agentRows.push(agentRow("request.approved", "request.declined"));

  const res = await post(button("admin_approve:req-1"));
  assert.equal(res.status, 200);
  await waitFor(() => agentPosts.length >= 1, 400);

  assert.equal(requestRows[0].status, "APPROVED", "precondition: the Radarr push stuck, so the approval stands");
  assert.deepEqual(
    agentPosts.map((p) => [p.event, p.request]),
    [["request.approved", { id: "req-1", instance: "" }]],
  );
});

// A gateway 504 after the add was sent is no answer: Radarr may already hold the
// title. Like the web PATCH, the approval stands (the sync re-pushes one the arr
// doesn't hold); a definite failure still rolls back.
test("admin_approve: a push with no definite answer (gateway 504) stays APPROVED and is announced; a 500 still rolls back", async () => {
  seedDecisionFixture("");
  settings.set("radarrUrl", `http://${RADARR_HOST}:7878`);
  settings.set("radarrApiKey", "radarr-key");
  agentRows.push(agentRow("request.approved"));
  radarrAddStatus = 504;
  await post(button("admin_approve:req-1"));
  await waitFor(() => agentPosts.length >= 1, 400);
  assert.ok(fetchCalls.some((u) => u.hostname === RADARR_HOST && u.pathname.endsWith("/api/v3/movie")), "fixture sanity: the add was sent");
  assert.equal(requestRows[0].status, "APPROVED", "no rollback on an unknown outcome");
  assert.ok(requestRows[0].pendingNotifyAt instanceof Date, "the backstop stays armed");
  assert.deepEqual(agentPosts.map((p) => p.event), ["request.approved"], "the approval stands, so it is announced");
  assert.equal((await finalEmbedEdit()).embeds?.[0]?.title, "✅ Approved — The Matrix");
  assert.ok(errors.some((e) => e.includes("[arr] Discord approve push outcome unknown")));

  // Control: a definite refusal rolls back exactly as before.
  seedDecisionFixture("");
  agentPosts.length = 0;
  discordEdits.length = 0;
  radarrAddStatus = 500;
  await post(button("admin_approve:req-1"));
  const edit = await finalEmbedEdit();
  assert.equal(requestRows[0].status, "PENDING");
  assert.equal(edit.embeds?.[0]?.title, "⚠️ Back to pending (arr failed) — The Matrix");
  assert.deepEqual(agentPosts, []);
});

// The card used to read "Approved (arr failed) — please add manually" and drop
// its buttons while the request sat PENDING in the app: nobody could retry or
// decline it from Discord, and adding it by hand left the request PENDING.
test("admin_approve: a push that rolls back to PENDING says so on the card and KEEPS the approve/decline buttons", async () => {
  seedDecisionFixture("");
  settings.set("radarrUrl", `http://${RADARR_HOST}:7878`);
  settings.set("radarrApiKey", "radarr-key");
  radarrAddStatus = 500;
  await post(button("admin_approve:req-1"));
  const edit = await finalEmbedEdit();
  assert.equal(requestRows[0].status, "PENDING", "fixture sanity: the push failed and rolled back");
  assert.equal(edit.embeds?.[0]?.title, "⚠️ Back to pending (arr failed) — The Matrix");
  assert.match(String(edit.embeds?.[0]?.description), /back to pending/);
  assert.equal(edit.content, "", "the timeout's line is still cleared");
  assert.equal("components" in edit, false, "no `components` in the edit: Discord keeps the buttons");
  assert.equal(requestRows[0].pendingNotifyAt, null, "the backstop went with the rollback");

  // The buttons still work: a second approve that lands is an ordinary approval.
  radarrAddStatus = null;
  discordEdits.length = 0;
  await post(button("admin_approve:req-1"));
  const second = await finalEmbedEdit();
  assert.equal(requestRows[0].status, "APPROVED");
  assert.equal(second.embeds?.[0]?.title, "✅ Approved — The Matrix");
  assert.deepEqual(second.components, []);
});

// The rollback is the shared state machine's: a write that fails is caught, and
// the card, the audit and the live lists follow what actually happened.
test("admin_approve: a rollback write that FAILS is caught — the card says the arr failed and the row stays APPROVED", async () => {
  seedDecisionFixture("");
  settings.set("radarrUrl", `http://${RADARR_HOST}:7878`);
  settings.set("radarrApiKey", "radarr-key");
  radarrAddStatus = 500;
  const orig = (prisma as unknown as { mediaRequest: Record<string, unknown> }).mediaRequest;
  const origUpdateMany = orig.updateMany as (a: { where: { status?: string }; data: Record<string, unknown> }) => Promise<unknown>;
  shadowPrismaModel(prisma, "mediaRequest", {
    ...orig,
    updateMany: async (args: { where: { status?: string }; data: Record<string, unknown> }) => {
      if (args.data.status === "PENDING") throw new Error("pool timeout");
      return origUpdateMany(args);
    },
  });
  try {
    await post(button("admin_approve:req-1"));
    const edit = await finalEmbedEdit();
    assert.equal(requestRows[0].status, "APPROVED", "the rollback never landed");
    assert.equal(edit.embeds?.[0]?.title, "⚠️ Approved (arr failed) — The Matrix");
    assert.deepEqual(edit.components, []);
  } finally {
    shadowPrismaModel(prisma, "mediaRequest", orig);
  }
  assert.ok(errors.some((e) => e.includes("[requests] rollback to PENDING failed") && e.includes("pool timeout")));
  errors.length = 0;
});

// ── admin buttons: the final edit clears the timeout's `content` ────────────
// Discord's edit-webhook-message is a PARTIAL PATCH — omitted fields keep their
// value. withDiscordTimeout writes "This is taking longer than expected…" into
// `content` at 25s; a slow arr push then finished with an edit carrying only
// `embeds`/`components`, so the "try again" line stayed above the finished embed
// forever and the next admin to obey it got "handled". Every final edit of the
// approve/decline branches must therefore pass `content: ""`.
async function finalEmbedEdit() {
  await waitFor(() => discordEdits.some((e) => Array.isArray(e.embeds) && e.embeds.length > 0), 400);
  const edit = discordEdits.find((e) => Array.isArray(e.embeds) && e.embeds.length > 0);
  assert.ok(edit, "no embed edit was sent");
  return edit;
}

test("admin_approve: the final embed edit passes content:\"\" so the timeout's line is cleared", async () => {
  seedDecisionFixture("");
  settings.set("radarrUrl", `http://${RADARR_HOST}:7878`);
  settings.set("radarrApiKey", "radarr-key");
  await post(button("admin_approve:req-1"));
  const edit = await finalEmbedEdit();
  assert.equal(requestRows[0].status, "APPROVED");
  assert.equal(edit.content, "");
  assert.deepEqual(edit.components, []);
});

test("admin_decline: the final embed edit passes content:\"\"", async () => {
  seedDecisionFixture("4k");
  await post(button("admin_decline:req-1"));
  const edit = await finalEmbedEdit();
  assert.equal(requestRows[0].status, "DECLINED");
  assert.equal(edit.content, "");
});

test("admin_decline: an admin with no display name is never named by email on the shared card", async () => {
  seedDecisionFixture("");
  appUsers.find((u) => u.id === "admin-1")!.name = null;
  await post(button("admin_decline:req-1"));
  const edit = await finalEmbedEdit();
  const card = JSON.stringify(edit);
  assert.doesNotMatch(card, /admin@example\.com/);
  assert.equal(edit.embeds?.[0]?.description, "Declined by **an admin**");
});

test("admin_approve: the decider's display name is markdown-escaped in the card description", async () => {
  seedDecisionFixture("");
  settings.set("radarrUrl", `http://${RADARR_HOST}:7878`);
  settings.set("radarrApiKey", "radarr-key");
  appUsers.find((u) => u.id === "admin-1")!.name = "a_b*c";
  await post(button("admin_approve:req-1"));
  const edit = await finalEmbedEdit();
  assert.equal(edit.embeds?.[0]?.description, "Approved by **a\\_b\\*c**");
});

test("admin button on an already-handled request: the \"handled\" edit passes content:\"\" too", async () => {
  seedDecisionFixture("");
  requestRows[0].status = "DECLINED";
  await post(button("admin_approve:req-1"));
  const edit = await finalEmbedEdit();
  assert.equal(edit.content, "");
  assert.equal(edit.embeds?.[0]?.title, "The Matrix", "the embed still names the title");
});

// ── pick button: *arr-available cache for EVERY instance + the mirror guard ──
// Parity with src/lib/request-create.ts. The Discord fork read the routed
// instance's RadarrAvailableItem/SonarrAvailableItem ONLY for a named slug, so a
// default-instance title Radarr already had on disk (library sync lagging, or an
// arr-only deployment) was re-requested by an auto-approver — a quota slot spent,
// an "already added" push, an APPROVED row the admin list showed until the next
// sync. And the mirror branch copied an AVAILABLE peer verbatim: a peer marked off
// a RESTRICTED server this clicker holds no grant for (guardrail 35) became an
// AVAILABLE row + availableAt for a title they cannot watch, which the sync's
// grant-gated marking pass never revisits.
const PICKER = "333333333333333333";
function seedPick(role: "ADMIN" | "USER"): string {
  // Linked (non-shadow) account so the flow skips the user.upsert shadow path.
  appUsers.push({
    id: "u-pick", email: "picker@example.com", name: "Picker", discordId: PICKER, role, permissions: 0n,
    deactivatedAt: null, locale: null, instanceGrants: null, mediaServerGrants: null, maxContentRating: null,
    movieQuotaLimit: null, movieQuotaDays: null, tvQuotaLimit: null, tvQuotaDays: null,
  });
  settings.set("discordRequireLinkedAccount", "true");
  const searchInteractionId = nextInteractionId();
  pendingRows.set(`p:${searchInteractionId}:${PICKER}`, {
    data: JSON.stringify({
      results: [{ id: 603, title: "The Matrix", mediaType: "movie", releaseYear: "1999", posterPath: null, overview: "", voteAverage: 8.7 }],
      discordUserId: PICKER,
      discordUsername: "picker",
    }),
    expiresAt: new Date(Date.now() + 5 * 60_000),
  });
  return searchInteractionId;
}
const pickReplied = () => discordEdits.some((e) => Array.isArray(e.embeds) && e.embeds.length > 0 && e.content !== undefined);

test("pick: the DEFAULT instance's arr-available row is read, and an auto-approver gets 'already available' — no request", async () => {
  const sid = seedPick("ADMIN");
  arrAvailableRows.add("603:");
  await post(button(`pick:${sid}:${PICKER}:0`, PICKER));
  await waitFor(pickReplied, 400);

  assert.ok(
    opsOf("radarrAvailableItem.findUnique").some((o) => (o.args as { arrInstance: string }).arrInstance === ""),
    "the default instance's RadarrAvailableItem must be read (the old `routedSlug !== \"\"` gate skipped it)",
  );
  assert.deepEqual(opsOf("mediaRequest.create"), [], "a title Radarr already has is not a request");
  const edit = discordEdits.find((e) => Array.isArray(e.embeds) && e.embeds.length > 0);
  assert.match(String(edit?.embeds?.[0]?.description), /library|available/i);
});

test("pick: the arr row alone does NOT short-circuit a user who cannot auto-approve (parity with request-create)", async () => {
  const sid = seedPick("USER");
  arrAvailableRows.add("603:");
  await post(button(`pick:${sid}:${PICKER}:0`, PICKER));
  await waitFor(pickReplied, 400);
  assert.equal(opsOf("mediaRequest.create").length, 1, "a plain requester still files a (pending) request");
});

test("pick mirror: an AVAILABLE peer with NO arr row for the instance is not a greenlight — the pick goes PENDING", async () => {
  // AVAILABLE is not an approval: the library pass flips a PENDING request
  // AVAILABLE off a restricted server or the HD copy of a 4K request. Copied as
  // APPROVED, the sync's re-push would download it with no admin decision.
  const sid = seedPick("USER");
  greenlitPeer = { status: "AVAILABLE" };
  await post(button(`pick:${sid}:${PICKER}:0`, PICKER));
  await waitFor(pickReplied, 400);
  const creates = opsOf("mediaRequest.create");
  assert.equal(creates.length, 1);
  const data = (creates[0].args as { data: Record<string, unknown> }).data;
  assert.ok(!("status" in data), "the pending create: the schema default, never a copied APPROVED");
  assert.ok(!("availableAt" in data));
  assert.ok(!("approvedAt" in data));
});

test("pick mirror: an APPROVED peer is still copied as APPROVED, arr row or not", async () => {
  const sid = seedPick("USER");
  greenlitPeer = { status: "APPROVED" };
  await post(button(`pick:${sid}:${PICKER}:0`, PICKER));
  await waitFor(pickReplied, 400);
  const data = (opsOf("mediaRequest.create")[0].args as { data: Record<string, unknown> }).data;
  assert.equal(data.status, "APPROVED");
  assert.ok(!("approvedAt" in data), "a copy records no approval of its own (guardrail 34a)");
});

test("pick mirror: an AVAILABLE peer WITH the instance's arr row is copied as AVAILABLE with availableAt", async () => {
  const sid = seedPick("USER");
  greenlitPeer = { status: "AVAILABLE" };
  arrAvailableRows.add("603:");
  await post(button(`pick:${sid}:${PICKER}:0`, PICKER));
  await waitFor(pickReplied, 400);
  const data = (opsOf("mediaRequest.create")[0].args as { data: Record<string, unknown> }).data;
  assert.equal(data.status, "AVAILABLE");
  assert.ok(data.availableAt instanceof Date);
});

test("pick: the pending search row is consumed only once a pick is actually filed — a gate rejection leaves it", async () => {
  // Permanently-denied gate: the clicker's own row for the title blocks the pick.
  const sid = seedPick("USER");
  const origFindFirst = (prisma as unknown as { mediaRequest: { findFirst: (a: { where: Record<string, unknown> }) => Promise<unknown> } }).mediaRequest.findFirst;
  shadowPrismaModel(prisma, "mediaRequest", {
    ...(prisma as unknown as { mediaRequest: Record<string, unknown> }).mediaRequest,
    findFirst: async (args: { where: Record<string, unknown> }) =>
      "requestedBy" in args.where ? { id: "mine", status: "DECLINED", permanentlyDeclined: true } : origFindFirst(args),
  });
  try {
    await post(button(`pick:${sid}:${PICKER}:0`, PICKER));
    await waitFor(pickReplied, 400);
    assert.deepEqual(opsOf("mediaRequest.create"), []);
    assert.deepEqual(opsOf("discordSearchCache.delete"), [], "the row must survive a rejection so the other results stay clickable");
    assert.equal(pendingRows.size, 1);
  } finally {
    shadowPrismaModel(prisma, "mediaRequest", { ...(prisma as unknown as { mediaRequest: Record<string, unknown> }).mediaRequest, findFirst: origFindFirst });
  }
});

// Maintenance on a pick follows the web's rule (maintenance.ts): the ADMIN BIT
// of the clicker's linked, active account bypasses it — not the role label.
test("pick: maintenance refuses a plain user, and lets through an account holding the ADMIN bit whatever its role label", async () => {
  settings.set("maintenanceEnabled", "true");
  const sid = seedPick("USER");
  await post(button(`pick:${sid}:${PICKER}:0`, PICKER));
  await waitFor(() => discordEdits.length > 0, 400);
  assert.equal(discordEdits.at(-1)?.content, "The site is currently under maintenance. Please try again later.");
  assert.equal(opsOf("mediaRequest.create").length, 0);

  // A granular admin: role USER, the ADMIN bit in the mask.
  appUsers[0].permissions = 1n;
  discordEdits.length = 0;
  await post(button(`pick:${sid}:${PICKER}:0`, PICKER));
  await waitFor(pickReplied, 400);
  assert.equal(opsOf("mediaRequest.create").length, 1, "the ADMIN bit bypasses maintenance");
});

test("pick: a filed pick consumes the pending search row", async () => {
  const sid = seedPick("USER");
  await post(button(`pick:${sid}:${PICKER}:0`, PICKER));
  await waitFor(pickReplied, 400);
  assert.equal(opsOf("mediaRequest.create").length, 1);
  assert.deepEqual(opsOf("discordSearchCache.delete").map((o) => o.args), [`p:${sid}:${PICKER}`]);
});


// ═══ /watchlist, /issue, /recent ═════════════════════════════════════════════
// /watchlist and /issue act on a SITE account (a personal list, the issue
// tracker), so they need a linked one: a @discord.local shadow row or a
// deactivated account is refused before anything is written. Both file through
// the web's own chokepoints (addToWatchlist, createIssue) as that account.

const MEMBER = "444444444444444444";
const sub = (name: string, options: Array<{ name: string; value: string | number }> = []) => ({ name, type: 1, options });
const slash = (name: string, options: unknown[], discordUserId = MEMBER, extra: Record<string, unknown> = {}) => ({
  id: nextInteractionId(),
  type: 2,
  application_id: "app-1",
  token: "interaction-token",
  member: { user: { id: discordUserId, username: "member" } },
  data: { name, options },
  ...extra,
});
const click = (customId: string, discordUserId = MEMBER, values?: string[]) => ({
  id: nextInteractionId(),
  type: 3,
  application_id: "app-1",
  token: "interaction-token",
  member: { user: { id: discordUserId, username: "member" } },
  data: { custom_id: customId, ...(values ? { component_type: 3, values } : {}) },
});
function linkMember(over: Record<string, unknown> = {}): void {
  appUsers.push({
    id: "u-member", email: "member@example.com", name: "Member", discordId: MEMBER, role: "USER",
    permissions: 0n, deactivatedAt: null, locale: null, mediaServerGrants: null, ...over,
  });
}
const lastEdit = () => discordEdits[discordEdits.length - 1];
const MATRIX = { id: 603, title: "The Matrix", release_date: "1999-03-31", poster_path: null, overview: "Neo.", vote_average: 8.2 };
async function run(payload: unknown, done: () => boolean = () => discordEdits.length > 0): Promise<void> {
  const before = discordEdits.length;
  await post(payload);
  await waitFor(() => discordEdits.length > before && done(), 400);
}

test("/watchlist: an UNLINKED (shadow) Discord user is told to link — nothing is searched or written", async () => {
  appUsers.push({ id: "shadow", email: `discord_${MEMBER}@discord.local`, name: "s", discordId: MEMBER, role: "USER", permissions: 0n, deactivatedAt: null, locale: null });
  tmdbSearchResults = [MATRIX];
  await run(slash("watchlist", [sub("add", [{ name: "type", value: "movie" }, { name: "query", value: "matrix" }])]));
  assert.match(String(lastEdit().content), /link/i);
  assert.equal(fetchCalls.filter((u) => u.pathname.startsWith("/3/search/")).length, 0);
  assert.deepEqual(opsOf("watchlistItem.create"), []);
});

test("/watchlist add: results get Add buttons; the click adds to the LINKED account's watchlist; another user's click does nothing", async () => {
  linkMember();
  tmdbSearchResults = [MATRIX];
  const cmd = slash("watchlist", [sub("add", [{ name: "type", value: "movie" }, { name: "query", value: "matrix" }])]);
  await run(cmd);
  const buttons = (lastEdit().components as Array<{ components: Array<{ custom_id: string }> }>)[0].components;
  assert.equal(buttons[0].custom_id, `wladd:${cmd.id}:${MEMBER}:0`);

  // Someone else clicking the same message: ignored outright — nothing added,
  // and the invoker's message is not rewritten either.
  const editsBefore = discordEdits.length;
  await post(click(`wladd:${cmd.id}:${MEMBER}:0`, "555555555555555555"));
  for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(opsOf("watchlistItem.create"), []);
  assert.equal(discordEdits.length, editsBefore, "a foreign click must not touch the invoker's message");

  await run(click(`wladd:${cmd.id}:${MEMBER}:0`), () => opsOf("watchlistItem.create").length > 0 || /watchlist/i.test(JSON.stringify(lastEdit())));
  const created = opsOf("watchlistItem.create");
  assert.equal(created.length, 1);
  assert.deepEqual(
    { userId: (created[0].args as WatchRow).userId, tmdbId: (created[0].args as WatchRow).tmdbId, mediaType: (created[0].args as WatchRow).mediaType },
    { userId: "u-member", tmdbId: 603, mediaType: "MOVIE" },
  );
  assert.match(String(lastEdit().embeds?.[0]?.description), /Added to your watchlist/);
});

test("/watchlist add: a DEACTIVATED account's click is refused — the watchlist is never touched", async () => {
  linkMember();
  tmdbSearchResults = [MATRIX];
  const cmd = slash("watchlist", [sub("add", [{ name: "type", value: "movie" }, { name: "query", value: "matrix" }])]);
  await run(cmd);
  appUsers[0].deactivatedAt = new Date();
  await run(click(`wladd:${cmd.id}:${MEMBER}:0`));
  assert.match(String(lastEdit().content), /deactivated/i);
  assert.deepEqual(opsOf("watchlistItem.create"), []);
});

test("/watchlist list: newest titles with a remove menu; picking one removes exactly that title and re-renders", async () => {
  linkMember();
  watchlistRows = [
    { userId: "u-member", tmdbId: 603, mediaType: "MOVIE", title: "The Matrix", createdAt: new Date() },
    { userId: "u-member", tmdbId: 1399, mediaType: "TV", title: "Game of Thrones", createdAt: new Date() },
    { userId: "someone-else", tmdbId: 11, mediaType: "MOVIE", title: "Not Yours", createdAt: new Date() },
  ];
  await run(slash("watchlist", [sub("list")]));
  const edit = lastEdit();
  assert.match(String(edit.content), /The Matrix/);
  assert.doesNotMatch(String(edit.content), /Not Yours/);
  const menu = (edit.components as Array<{ components: Array<{ custom_id: string; options: Array<{ value: string }> }> }>)[0].components[0];
  assert.equal(menu.custom_id, `wlrm:${MEMBER}`);
  assert.deepEqual(menu.options.map((o) => o.value), ["MOVIE:603", "TV:1399"]);

  await run(click(`wlrm:${MEMBER}`, MEMBER, ["TV:1399"]));
  assert.deepEqual(opsOf("watchlistItem.deleteMany").map((o) => o.args), [{ userId: "u-member", tmdbId: 1399, mediaType: "TV" }]);
  assert.match(String(lastEdit().content), /Removed \*\*Game of Thrones\*\*/);
  assert.doesNotMatch(String(lastEdit().content), /Game of Thrones\*\* —/);
});

test("/watchlist list and remove: titles are in the reply's language from cached translations", async () => {
  linkMember();
  translationRows.set("movie:603:i18n:v2", JSON.stringify({ es: { title: "Matrix en español" } }));
  watchlistRows = [
    { userId: "u-member", tmdbId: 603, mediaType: "MOVIE", title: "The Matrix", createdAt: new Date() },
    { userId: "u-member", tmdbId: 1399, mediaType: "TV", title: "Game of Thrones", createdAt: new Date() },
  ];
  await run(slash("watchlist", [sub("list")], MEMBER, { locale: "es-ES" }));
  const edit = lastEdit();
  assert.match(String(edit.content), /Matrix en español/);
  assert.doesNotMatch(String(edit.content), /The Matrix/);
  assert.match(String(edit.content), /Game of Thrones/, "an uncached title keeps its stored text");
  const menu = (edit.components as Array<{ components: Array<{ options: Array<{ label: string }> }> }>)[0].components[0];
  assert.deepEqual(menu.options.map((o) => o.label), ["Matrix en español", "Game of Thrones"]);

  await run({ ...click(`wlrm:${MEMBER}`, MEMBER, ["MOVIE:603"]), locale: "es-ES" });
  assert.match(String(lastEdit().content), /Matrix en español/);
  assert.doesNotMatch(String(lastEdit().content), /The Matrix/);
  assert.equal(fetchCalls.filter(isTmdbHost).length, 0, "cache only: no TMDB call from a reply");
});

test("/watchlist list: a forged menu value is refused before any delete", async () => {
  linkMember();
  await run(click(`wlrm:${MEMBER}`, MEMBER, ["MOVIE:603; DROP"]));
  assert.deepEqual(opsOf("watchlistItem.deleteMany"), []);
});

test("/watchlist buttons during maintenance: Add and Remove refuse a member and write nothing; the ADMIN bit lets the click through", async () => {
  linkMember();
  tmdbSearchResults = [MATRIX];
  watchlistRows = [{ userId: "u-member", tmdbId: 1399, mediaType: "TV", title: "Game of Thrones", createdAt: new Date() }];
  const cmd = slash("watchlist", [sub("add", [{ name: "type", value: "movie" }, { name: "query", value: "matrix" }])]);
  await run(cmd);
  settings.set("maintenanceEnabled", "true");

  await run(click(`wladd:${cmd.id}:${MEMBER}:0`));
  assert.match(String(lastEdit().content), /under maintenance/);
  assert.deepEqual(opsOf("watchlistItem.create"), []);

  await run(click(`wlrm:${MEMBER}`, MEMBER, ["TV:1399"]));
  assert.match(String(lastEdit().content), /under maintenance/);
  assert.deepEqual(opsOf("watchlistItem.deleteMany"), []);

  appUsers[0].permissions = 1n; // the ADMIN bit, on a USER-role account
  await run(click(`wlrm:${MEMBER}`, MEMBER, ["TV:1399"]));
  assert.equal(opsOf("watchlistItem.deleteMany").length, 1, "the ADMIN bit bypasses maintenance");
});

test("/issue: only titles in the reporter's library are offered; the pick files ONE issue as the linked account and a second click cannot file another", async () => {
  linkMember();
  tmdbSearchResults = [MATRIX, { id: 604, title: "The Matrix Reloaded", release_date: "2003-05-15", poster_path: null, overview: "", vote_average: 7 }];
  libraryTmdbIds = new Set([603]);
  const cmd = slash("issue", [
    { name: "type", value: "movie" },
    { name: "query", value: "matrix" },
    { name: "problem", value: "WRONG_AUDIO" },
    { name: "note", value: "Russian dub only" },
  ]);
  await run(cmd);
  const buttons = (lastEdit().components as Array<{ components: Array<{ custom_id: string }> }>)[0].components;
  assert.equal(buttons.length, 1, "Reloaded is not in the library, so it is not offered");
  assert.equal(buttons[0].custom_id, `issuepick:${cmd.id}:${MEMBER}:0`);

  await run(click(`issuepick:${cmd.id}:${MEMBER}:0`), () => /reported|library/i.test(JSON.stringify(lastEdit())));
  const creates = opsOf("issue.create");
  assert.equal(creates.length, 1);
  const data = (creates[0].args as { data: Record<string, unknown> }).data;
  assert.equal(data.reportedBy, "u-member");
  assert.equal(data.tmdbId, 603);
  assert.equal(data.issueType, "WRONG_AUDIO");
  assert.equal(data.scope, "FULL");
  assert.equal(data.note, "Russian dub only");
  assert.match(String(lastEdit().embeds?.[0]?.description), /Issue reported/);

  await run(click(`issuepick:${cmd.id}:${MEMBER}:0`));
  assert.equal(opsOf("issue.create").length, 1, "the search is claimed — a double click files nothing more");
  assert.match(String(lastEdit().content), /expired/i);
});

test("/issue: two SIMULTANEOUS clicks on one search file ONE issue — the claim, not the read, decides", async () => {
  linkMember();
  tmdbSearchResults = [MATRIX];
  libraryTmdbIds = new Set([603]);
  const cmd = slash("issue", [{ name: "type", value: "movie" }, { name: "query", value: "matrix" }, { name: "problem", value: "BAD_VIDEO" }]);
  await run(cmd);
  const before = discordEdits.length;
  // Both handlers read the pending search before either claims it.
  await Promise.all([post(click(`issuepick:${cmd.id}:${MEMBER}:0`)), post(click(`issuepick:${cmd.id}:${MEMBER}:0`))]);
  await waitFor(() => discordEdits.length >= before + 2, 400);
  assert.equal(opsOf("issue.create").length, 1);
});

test("/issue: an episode without a season is refused before any search", async () => {
  linkMember();
  await run(slash("issue", [
    { name: "type", value: "tv" },
    { name: "query", value: "dark" },
    { name: "problem", value: "BAD_VIDEO" },
    { name: "episode", value: 3 },
  ]));
  assert.match(String(lastEdit().content), /season/i);
  assert.equal(fetchCalls.filter((u) => u.pathname.startsWith("/3/search/")).length, 0);
});

test("/issue: refused while issues are switched off", async () => {
  linkMember();
  settings.set("feature.page.issues", "false");
  invalidateFeatureFlagCache();
  await run(slash("issue", [{ name: "type", value: "movie" }, { name: "query", value: "matrix" }, { name: "problem", value: "OTHER" }]));
  assert.match(String(lastEdit().content), /turned off/i);
  assert.deepEqual(opsOf("issue.create"), []);
});

test("/recent: newest library titles, filtered by type, minus what the user hid — no link needed", async () => {
  appUsers.push({ id: "u-viewer", email: "v@example.com", name: "V", discordId: MEMBER, role: "USER", permissions: 0n, deactivatedAt: null, locale: null });
  recentLibraryRows = [
    { tmdbId: 1, mediaType: "MOVIE", addedAt: new Date("2026-10-07T00:00:00Z"), title: "Fresh Movie", year: "2026" },
    { tmdbId: 2, mediaType: "TV", addedAt: new Date("2026-10-06T00:00:00Z"), title: "Fresh Show", year: "2025" },
    { tmdbId: 3, mediaType: "MOVIE", addedAt: new Date("2026-10-05T00:00:00Z"), title: "Hidden Movie", year: "2024" },
  ];
  hiddenRows = [{ userId: "u-viewer", tmdbId: 3, mediaType: "MOVIE" }];
  await run(slash("recent", []));
  const all = String(lastEdit().content);
  assert.match(all, /Fresh Movie\*\* \(2026\)/);
  assert.match(all, /Fresh Show/);
  assert.doesNotMatch(all, /Hidden Movie/);

  await run(slash("recent", [{ name: "type", value: "tv" }]));
  assert.doesNotMatch(String(lastEdit().content), /Fresh Movie/);
  assert.match(String(lastEdit().content), /Fresh Show/);
});

test("/recent: titles are in the reply's language from cached translations", async () => {
  recentLibraryRows = [
    { tmdbId: 1, mediaType: "MOVIE", addedAt: new Date("2026-10-07T00:00:00Z"), title: "Fresh Movie", year: "2026" },
    { tmdbId: 2, mediaType: "TV", addedAt: new Date("2026-10-06T00:00:00Z"), title: "Fresh Show", year: "2025" },
  ];
  translationRows.set("tv:2:i18n:v2", JSON.stringify({ es: { title: "Serie nueva" } }));
  await run(slash("recent", [], MEMBER, { locale: "es-ES" }));
  const all = String(lastEdit().content);
  assert.match(all, /Serie nueva/);
  assert.doesNotMatch(all, /Fresh Show/);
  assert.match(all, /Fresh Movie/);
  assert.equal(fetchCalls.filter(isTmdbHost).length, 0, "cache only: no TMDB call from a reply");
});

test("/recent: refused for a DEACTIVATED account, and for an unlinked user while the bot requires a linked account", async () => {
  appUsers.push({ id: "u-gone", email: "gone@example.com", name: "G", discordId: MEMBER, role: "USER", permissions: 0n, deactivatedAt: new Date(), locale: null });
  recentLibraryRows = [{ tmdbId: 1, mediaType: "MOVIE", addedAt: new Date("2026-10-07T00:00:00Z"), title: "Fresh Movie", year: "2026" }];
  await run(slash("recent", []));
  assert.match(String(lastEdit().content), /deactivated/i);

  appUsers = [];
  settings.set("discordRequireLinkedAccount", "true");
  await run(slash("recent", []));
  assert.match(String(lastEdit().content), /link/i);
  assert.doesNotMatch(String(lastEdit().content), /Fresh Movie/);
});

test("/issue: a refused filing gives the search back — the next pick still works", async () => {
  linkMember();
  tmdbSearchResults = [MATRIX];
  libraryTmdbIds = new Set([603]);
  const cmd = slash("issue", [{ name: "type", value: "movie" }, { name: "query", value: "matrix" }, { name: "problem", value: "BAD_VIDEO" }]);
  await run(cmd);
  // The title leaves the library before the click: createIssue refuses it.
  libraryTmdbIds = new Set();
  await run(click(`issuepick:${cmd.id}:${MEMBER}:0`), () => JSON.stringify(lastEdit()).includes("library"));
  assert.equal(opsOf("issue.create").length, 0);
  assert.ok(pendingRows.has(`pi:${cmd.id}:${MEMBER}`), "the search survives a refusal");
  // Back in the library: the same search files.
  libraryTmdbIds = new Set([603]);
  await run(click(`issuepick:${cmd.id}:${MEMBER}:0`), () => opsOf("issue.create").length > 0);
  assert.equal(opsOf("issue.create").length, 1);
});

test("the welcome channel takes /link only — /watchlist, /issue and /recent are refused there", async () => {
  linkMember();
  settings.set("discordWelcomeChannelId", "777777777777777777");
  for (const name of ["watchlist", "issue", "recent"]) {
    await run(slash(name, [], MEMBER, { channel_id: "777777777777777777" }));
    assert.match(String(lastEdit().content), new RegExp(`/${name}`));
  }
  assert.deepEqual(opsOf("watchlistItem.create"), []);
});

// ── pick: an auto-approve whose *arr push fails still alerts the admins ─────
// The row rolls back to PENDING with pendingNotifyAt cleared, so the web path
// (request-create.ts) announces it like any pending request. The Discord fork
// replied "an admin will review it" and told the admins nothing.
test("pick: auto-approve whose push fails announces the PENDING row to the outbound admin channels", async () => {
  const sid = seedPick("ADMIN"); // no Radarr configured ⇒ the push throws
  agentRows.push(agentRow("request.created"));
  await post(button(`pick:${sid}:${PICKER}:0`, PICKER));
  await waitFor(() => agentPosts.length >= 1, 400);
  assert.equal(requestRows.at(-1)?.status ?? "PENDING", "PENDING");
  assert.deepEqual(agentPosts.map((p) => p.event), ["request.created"]);
});

test("pick: a plain pending pick decides its admin alert inside the create tx — the first PENDING request alerts, a later one does not", async () => {
  // Checked after the commit, two concurrent picks for one title could each miss
  // the other's row and both alert. Inside the Serializable tx, that pair is a
  // read/write cycle Postgres aborts, and the retry sees the committed peer.
  agentRows.push(agentRow("request.created"));
  const sid = seedPick("USER");
  await post(button(`pick:${sid}:${PICKER}:0`, PICKER));
  await waitFor(() => agentPosts.length >= 1, 400);
  assert.deepEqual(agentPosts.map((p) => p.event), ["request.created"], "the first pending request alerts");
  assert.deepEqual(pendingPeerReads, [{ inTx: true }], "the first-pending read runs inside the create tx");

  agentPosts.length = 0;
  appUsers = [];
  pendingPeer = { id: "req-other-user" };
  const sid2 = seedPick("USER");
  await post(button(`pick:${sid2}:${PICKER}:0`, PICKER));
  await waitFor(pickReplied, 400);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  assert.equal(opsOf("mediaRequest.create").length, 2, "fixture sanity: both picks filed a request");
  assert.deepEqual(agentPosts, [], "a title already pending review does not alert again");
});

test("pick: an auto-approve whose push gets no definite answer (gateway 504) stays APPROVED — no rollback, no admin alert", async () => {
  settings.set("radarrUrl", `http://${RADARR_HOST}:7878`);
  settings.set("radarrApiKey", "radarr-key");
  radarrAddStatus = 504;
  agentRows.push(agentRow("request.created"));
  const sid = seedPick("ADMIN");
  await post(button(`pick:${sid}:${PICKER}:0`, PICKER));
  await waitFor(pickReplied, 400);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  assert.ok(fetchCalls.some((u) => u.hostname === RADARR_HOST && u.pathname.endsWith("/api/v3/movie")), "fixture sanity: the add was sent");
  assert.deepEqual(
    opsOf("mediaRequest.updateMany").filter((o) => (o.args as { data: { status?: string } }).data.status === "PENDING"),
    [],
    "no rollback to PENDING",
  );
  assert.deepEqual(agentPosts, [], "nothing for the admins to review");
  assert.ok(errors.some((e) => e.includes("push outcome unknown, left APPROVED")));
});

test("pick: files through the request chokepoint — no MediaRequest write, transaction or Radarr/Sonarr push of its own", async () => {
  const { readFileSync } = await import("node:fs");
  const code = readFileSync("src/lib/discord-interactions/components/pick.ts", "utf8")
    .split("\n").map((l) => l.replace(/\/\/.*$/, "")).join("\n");
  assert.match(code, /await createMediaRequest\(/);
  for (const copy of [/mediaRequest\./, /\$transaction/, /addMovieToRadarr|addSeriesToSonarr/, /scheduleDownloadCheck/, /notifyAdminsNewRequest/]) {
    assert.doesNotMatch(code, copy, `pick.ts holds its own copy of the pipeline: ${copy}`);
  }
});

test("pick: a chokepoint-only rule now holds for Discord — a failed push whose row already moved on is not rolled back, re-announced or reported as failed", async () => {
  // The chokepoint rolls a failed auto-approve back only while the row is still
  // APPROVED, and only a row that really went back to PENDING is the admins' to
  // review. The Discord copy used to report "an admin will review it" and alert
  // the admins whatever its rollback found.
  const sid = seedPick("ADMIN"); // no Radarr configured ⇒ the push throws before it is sent
  agentRows.push(agentRow("request.created"));
  const orig = (prisma as unknown as { mediaRequest: Record<string, unknown> }).mediaRequest;
  shadowPrismaModel(prisma, "mediaRequest", {
    ...orig,
    // A webhook flipped the fresh row AVAILABLE before the push failed.
    create: async (args: { data: Record<string, unknown> }) => {
      rec("mediaRequest.create", args);
      const row: RequestRow = { ...args.data, id: "moved-on", status: "AVAILABLE", createdAt: new Date() };
      requestRows.push(row);
      return { ...row, status: "APPROVED" };
    },
  });
  try {
    await post(button(`pick:${sid}:${PICKER}:0`, PICKER));
    await waitFor(pickReplied, 400);
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    assert.equal(requestRows.find((r) => r.id === "moved-on")?.status, "AVAILABLE", "the CAS left the moved-on row alone");
    assert.deepEqual(agentPosts, [], "nothing went back to PENDING, so nothing is announced");
    const { translatorFor } = await import("../src/lib/i18n/server-locale.ts");
    const en = translatorFor("en");
    const description = String(discordEdits.find((e) => Array.isArray(e.embeds) && e.embeds.length > 0)?.embeds?.[0]?.description);
    assert.ok(!description.includes(en("notify.bot.pick.arrFailed")), description);
    assert.ok(description.includes(en("notify.bot.pick.autoApproved")), description);
  } finally {
    shadowPrismaModel(prisma, "mediaRequest", orig);
  }
});

test("pick: an undated TMDB result is stored with releaseYear null, never the display word \"Unknown\"", async () => {
  const sid = seedPick("USER");
  const key = `p:${sid}:${PICKER}`;
  const row = pendingRows.get(key)!;
  const pending = JSON.parse(row.data) as { results: Array<Record<string, unknown>> };
  pending.results[0].releaseYear = "Unknown";
  pendingRows.set(key, { ...row, data: JSON.stringify(pending) });
  await post(button(`pick:${sid}:${PICKER}:0`, PICKER));
  await waitFor(pickReplied, 400);
  const data = (opsOf("mediaRequest.create")[0].args as { data: Record<string, unknown> }).data;
  assert.equal(data.releaseYear, null);
});

// ── editOriginal / status / slow-line boundaries ─────────────────────────────

test("editOriginal caps content at Discord's 2000 characters — an over-long reply is truncated, not sent to 400", async () => {
  settings.set("discordWelcomeChannelId", "777777777777777777");
  await run(slash("x".repeat(3000), [], MEMBER, { channel_id: "777777777777777777" }));
  const content = String(lastEdit().content);
  assert.ok(content.length > 0 && content.length <= 2000, `content was ${content.length} chars`);
});

test("/status caps each title line at 80 characters", async () => {
  linkMember();
  const orig = (prisma as unknown as { mediaRequest: Record<string, unknown> }).mediaRequest;
  shadowPrismaModel(prisma, "mediaRequest", {
    ...orig,
    findMany: async () => [{ title: "T".repeat(200), mediaType: "MOVIE", status: "PENDING", tmdbId: 1 }],
  });
  try {
    await run(slash("status", []));
  } finally {
    shadowPrismaModel(prisma, "mediaRequest", orig);
  }
  const titleRun = /T+/.exec(String(lastEdit().content))![0];
  assert.ok(titleRun.length <= 80 && titleRun.length > 10, `title run was ${titleRun.length} chars`);
});

test("a handler error AFTER the 'taking longer' line is still reported to the user", async () => {
  let release!: () => void;
  welcomeGate = new Promise<void>((_, reject) => { release = () => reject(new Error("boom")); });
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await post(slash("status", []));
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    mock.timers.tick(25_000);
    for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r));
    assert.equal(discordEdits.length, 1, "the slow line went out first");
    release();
    for (let i = 0; i < 60 && discordEdits.length < 2; i++) await new Promise((r) => setImmediate(r));
  } finally {
    mock.timers.reset();
  }
  assert.equal(discordEdits.length, 2, "the failure is reported after the slow line");
  assert.notEqual(discordEdits[0].content, discordEdits[1].content);
  assert.ok(errors.some((e) => e.includes("handler error")));
});

test("/status for a DEACTIVATED linked account answers 'no requests' and reads none (guardrail 33: a disabled account's data is not served)", async () => {
  linkMember({ deactivatedAt: new Date("2026-01-01T00:00:00.000Z") });
  const orig = (prisma as unknown as { mediaRequest: Record<string, unknown> }).mediaRequest;
  let reads = 0;
  shadowPrismaModel(prisma, "mediaRequest", {
    ...orig,
    findMany: async () => { reads++; return [{ title: "Dune Part Two", mediaType: "MOVIE", status: "PENDING", tmdbId: 693134 }]; },
  });
  try {
    await run(slash("status", []));
  } finally {
    shadowPrismaModel(prisma, "mediaRequest", orig);
  }
  assert.equal(reads, 0, "a disabled account's requests are never read");
  assert.doesNotMatch(String(lastEdit().content), /Dune/);
});

// ═══ /request and a deactivated account (guardrail 33) ══════════════════════
// Deactivation leaves role, permissions and mediaServerGrants on the row. /recent,
// /watchlist, /issue and /status already refuse such an account; /request searched
// anyway and badged the results through those grants, so a banned user could keep
// probing what a restricted server holds. It is refused like /recent now, and the
// visibility resolver gives a deactivated row least privilege on its own too.
const { discordVisibleInstances } = await import("../src/lib/discord-interactions/search.ts");
const requestCmd = () => slash("request", [{ name: "type", value: "movie" }, { name: "query", value: "matrix" }]);

test("/request: a DEACTIVATED linked account is refused before the search — no TMDB call, no result set", async () => {
  linkMember({ deactivatedAt: new Date("2026-01-01T00:00:00.000Z") });
  tmdbSearchResults = [MATRIX];
  await run(requestCmd());
  assert.match(String(lastEdit().content), /deactivated/i);
  assert.equal(lastEdit().embeds, undefined, "no result embeds");
  assert.equal(fetchCalls.filter((u) => u.pathname.startsWith("/3/search/")).length, 0, "no TMDB search");
  assert.deepEqual(opsOf("discordSearchCache.upsert"), [], "no result set is saved for a pick");

  // The same account, active again, gets its results: the refusal is the gate.
  appUsers[0].deactivatedAt = null;
  await run(requestCmd());
  assert.equal(lastEdit().embeds?.length, 1);
  assert.match(String(lastEdit().embeds?.[0]?.title), /The Matrix/);
});

test("/request: an unlinked caller is still told to link while the bot requires a linked account", async () => {
  appUsers.push({ id: "shadow", email: `discord_${MEMBER}@discord.local`, name: "s", discordId: MEMBER, role: "USER", permissions: 0n, deactivatedAt: null, locale: null });
  settings.set("discordRequireLinkedAccount", "true");
  tmdbSearchResults = [MATRIX];
  await run(requestCmd());
  assert.match(String(lastEdit().content), /link/i);
  assert.equal(fetchCalls.filter((u) => u.pathname.startsWith("/3/search/")).length, 0);
});

test("discordVisibleInstances: a DEACTIVATED account's grants and ADMIN role open no restricted server", async () => {
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote", restricted: true }]));
  linkMember({ mediaServerGrants: { plex: { remote: { view: true } } } });
  assert.deepEqual((await discordVisibleInstances(MEMBER)).plex, ["", "remote"], "an active grant holder sees the restricted server");
  appUsers[0].deactivatedAt = new Date("2026-01-01T00:00:00.000Z");
  assert.deepEqual((await discordVisibleInstances(MEMBER)).plex, [""], "a deactivated one does not");

  appUsers = [];
  linkMember({ role: "ADMIN", deactivatedAt: new Date("2026-01-01T00:00:00.000Z") });
  assert.deepEqual((await discordVisibleInstances(MEMBER)).plex, [""], "nor does a deactivated former ADMIN");
  appUsers[0].deactivatedAt = null;
  assert.deepEqual((await discordVisibleInstances(MEMBER)).plex, ["", "remote"]);
});

// ── an admin button's failure never wipes the shared admin card ──────────────

test("admin_approve: a handler error leaves the shared card alone and tells only the clicker (ephemeral)", async () => {
  // Components are deferred with type 6, so an edit rewrites the CLICKED
  // message: the admin channel's request card. The error path used to clear its
  // embed and buttons for every admin while the request stayed PENDING.
  seedDecisionFixture("");
  const orig = (prisma as unknown as { mediaRequest: Record<string, unknown> }).mediaRequest;
  shadowPrismaModel(prisma, "mediaRequest", { ...orig, findUnique: async () => { throw new Error("db down"); } });
  try {
    await post(button("admin_approve:req-1"));
    await waitFor(() => discordEdits.length > 0, 400);
  } finally {
    shadowPrismaModel(prisma, "mediaRequest", orig);
  }
  assert.ok(errors.some((e) => e.includes("handleComponent error") && e.includes("db down")));
  assert.deepEqual(discordEdits, [{ content: "An unexpected error occurred.", flags: 64 }], "one ephemeral follow-up, no edit of the card");
  const discord = fetchCalls.filter((u) => u.hostname === "discord.com").map((u) => u.pathname);
  assert.deepEqual(discord, ["/api/v10/webhooks/app-1/interaction-token"], "a follow-up POST, never a PATCH of @original");
  assert.equal(requestRows[0].status, "PENDING");
});

test("a user's own result message is still cleared when its handler fails", async () => {
  const sid = seedPick("USER");
  const orig = (prisma as unknown as { setting: Record<string, unknown> }).setting;
  const origFindMany = orig.findMany as (a: { where?: { key?: { in?: string[] } } }) => Promise<unknown>;
  shadowPrismaModel(prisma, "setting", {
    ...orig,
    // Only the pick's own Discord settings read fails (the route's flag read passes).
    findMany: async (a: { where?: { key?: { in?: string[] } } }) => {
      if (a.where?.key?.in?.includes("discordAutoApproveRoles")) throw new Error("db down");
      return origFindMany(a);
    },
  });
  try {
    await post(button(`pick:${sid}:${PICKER}:0`, PICKER));
    await waitFor(() => discordEdits.length > 0, 400);
  } finally {
    shadowPrismaModel(prisma, "setting", orig);
  }
  assert.deepEqual(discordEdits, [{ content: "An unexpected error occurred.", embeds: [], components: [] }]);
});

// ── the pick clears the requester's deletion vote only once a request exists ─

test("pick: a filed request clears the requester's own deletion vote — scoped to them and the title", async () => {
  const sid = seedPick("USER");
  await post(button(`pick:${sid}:${PICKER}:0`, PICKER));
  await waitFor(pickReplied, 400);
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual(opsOf("deletionVote.deleteMany").map((o) => o.args), [
    { where: { userId: "u-pick", tmdbId: 603, mediaType: "MOVIE" } },
  ]);
});

test("pick: a pick that files NOTHING leaves the deletion vote — a duplicate race, or a title already here", async () => {
  // Cleared before the create, a refused pick had already removed the vote
  // with no request to contradict it.
  requestCreateThrows = new Prisma.PrismaClientKnownRequestError("unique violation", { code: "P2002", clientVersion: "0.0.0-test" });
  const sid = seedPick("USER");
  await post(button(`pick:${sid}:${PICKER}:0`, PICKER));
  await waitFor(pickReplied, 400);
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  assert.match(JSON.stringify(discordEdits), /already been requested|already requested/i);
  assert.deepEqual(opsOf("deletionVote.deleteMany"), []);

  // Already in the library: no request is filed (parity with the web route).
  requestCreateThrows = null;
  discordEdits.length = 0;
  appUsers = [];
  libraryTmdbIds = new Set([603]);
  const sid2 = seedPick("ADMIN");
  arrAvailableRows.add("603:");
  await post(button(`pick:${sid2}:${PICKER}:0`, PICKER));
  await waitFor(pickReplied, 400);
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  assert.equal(opsOf("mediaRequest.create").length, 1, "fixture sanity: only the first pick reached a create");
  assert.deepEqual(opsOf("deletionVote.deleteMany"), []);
});

// ── /request: the query is escaped like every other user text ────────────────

test("/request with no results quotes the query markdown-escaped", async () => {
  linkMember();
  tmdbSearchResults = [];
  await run(slash("request", [{ name: "type", value: "movie" }, { name: "query", value: "a**b_c" }]));
  assert.equal(lastEdit().content, 'No movies found for **"a\\*\\*b\\_c"**.');
});

// ── the public-key cache: the lib is the import path, and it is process-wide ──

test("instrumentation prewarms the key through the lib, not the interactions route module", async () => {
  const { readFileSync } = await import("node:fs");
  const boot = readFileSync("src/instrumentation.ts", "utf8");
  assert.ok(!boot.includes('"@/app/api/interactions/route"'), "boot must not pull in the route's whole module graph");
  assert.match(boot, /import\("@\/lib\/discord-interactions\/signature"\)/);
  assert.match(readFileSync("src/lib/discord-interactions/signature.ts", "utf8"), /processSingleton\(/);
});

test("invalidating the key in ANOTHER chunk's copy of the signature module reaches the route's cache", async () => {
  // A cache-busted import stands in for the settings route's chunk (27a).
  const specifier = "../src/lib/discord-interactions/signature.ts?chunk=settings";
  const otherChunk: typeof import("../src/lib/discord-interactions/signature.ts") = await import(specifier);
  assert.equal((await post(ping())).status, 200, "the route cached the current key");
  const other = generateKeyPairSync("ed25519");
  settings.set("discordPublicKey", other.publicKey.export({ format: "der", type: "spki" }).subarray(SPKI_PREFIX_LEN).toString("hex"));
  otherChunk.invalidatePublicKeyCache();
  assert.equal((await post(ping())).status, 401, "the rotated key is read again: the old signer is refused");
});

// ── the Discord command gates shared with the result buttons ─────────────────

test("/request during maintenance: a member is refused; the ADMIN permission bit (not the role) lets an account through", async () => {
  settings.set("maintenanceEnabled", "true");
  tmdbSearchResults = [MATRIX];
  linkMember();
  await run(slash("request", [{ name: "type", value: "movie" }, { name: "query", value: "matrix" }]));
  assert.match(String(lastEdit().content), /under maintenance/);
  assert.equal(fetchCalls.filter(isTmdbHost).length, 0, "nothing is searched");

  appUsers[0].permissions = 1n; // the ADMIN bit, on a USER-role account
  await run(slash("request", [{ name: "type", value: "movie" }, { name: "query", value: "matrix" }]));
  assert.doesNotMatch(String(lastEdit().content), /under maintenance/);
  assert.equal((lastEdit().components as unknown[]).length, 1, "the admin gets the result buttons");
});

test("/request with a blank or missing query searches nothing and says the search failed", async () => {
  linkMember();
  await run(slash("request", [{ name: "type", value: "movie" }, { name: "query", value: "   " }]));
  assert.equal(lastEdit().content, "Search failed. Please try again.");
  await run(slash("request", []));
  assert.equal(lastEdit().content, "Search failed. Please try again.");
  assert.equal(fetchCalls.filter(isTmdbHost).length, 0);
});

test("a TMDB hit without an integer id is dropped, never offered as a button", async () => {
  linkMember();
  tmdbSearchResults = [{ id: "604", title: "Not an id" }, { title: "No id at all" }, MATRIX];
  const cmd = slash("request", [{ name: "type", value: "movie" }, { name: "query", value: "matrix" }]);
  await run(cmd);
  const buttons = (lastEdit().components as Array<{ components: Array<{ custom_id: string }> }>)[0].components;
  assert.equal(buttons.length, 1);
  const stored = JSON.parse(pendingRows.get(`p:${cmd.id}:${MEMBER}`)!.data) as { results: Array<{ id: unknown }> };
  assert.deepEqual(stored.results.map((r) => r.id), [603]);
});

test("/watchlist add with no results quotes the query markdown-escaped", async () => {
  linkMember();
  tmdbSearchResults = [];
  await run(slash("watchlist", [sub("add", [{ name: "type", value: "movie" }, { name: "query", value: "a**b_c" }])]));
  assert.equal(lastEdit().content, 'No movies found for **"a\\*\\*b\\_c"**.');
});

test("/issue: a filing that THROWS gives the search back — the next pick still works", async () => {
  linkMember();
  tmdbSearchResults = [MATRIX];
  libraryTmdbIds = new Set([603]);
  const cmd = slash("issue", [{ name: "type", value: "movie" }, { name: "query", value: "matrix" }, { name: "problem", value: "BAD_VIDEO" }]);
  await run(cmd);
  const orig = (prisma as unknown as { issue: Record<string, unknown> }).issue;
  shadowPrismaModel(prisma, "issue", { ...orig, create: async () => { throw new Error("db down"); } });
  try {
    await run(click(`issuepick:${cmd.id}:${MEMBER}:0`), () => /unexpected/i.test(String(lastEdit().content)));
  } finally {
    shadowPrismaModel(prisma, "issue", orig);
  }
  assert.ok(pendingRows.has(`pi:${cmd.id}:${MEMBER}`), "the search survives a thrown filing");
  await run(click(`issuepick:${cmd.id}:${MEMBER}:0`), () => opsOf("issue.create").length > 0);
  assert.equal(opsOf("issue.create").length, 1);
});

test("/status reads 'in queue' from the request's OWN instance only", async () => {
  linkMember();
  const origReq = (prisma as unknown as { mediaRequest: Record<string, unknown> }).mediaRequest;
  const origWanted = (prisma as unknown as { radarrWantedItem: Record<string, unknown> }).radarrWantedItem;
  let instance = "4k";
  shadowPrismaModel(prisma, "mediaRequest", {
    ...origReq,
    findMany: async () => [{ title: "Dune", mediaType: "MOVIE", status: "APPROVED", tmdbId: 438631, arrInstance: instance }],
  });
  // Wanted on the default instance only.
  shadowPrismaModel(prisma, "radarrWantedItem", { ...origWanted, findMany: async () => [{ tmdbId: 438631, arrInstance: "" }] });
  try {
    await run(slash("status", []));
    assert.match(String(lastEdit().content), /APPROVED — Pending/, "a 4K request is not queued by the default instance's copy");
    instance = "";
    await run(slash("status", []));
    assert.match(String(lastEdit().content), /APPROVED — In Queue/);
  } finally {
    shadowPrismaModel(prisma, "mediaRequest", origReq);
    shadowPrismaModel(prisma, "radarrWantedItem", origWanted);
  }
});

test("/status and the search badges ignore a switched-OFF integration's stale wanted cache", async () => {
  linkMember();
  const origReq = (prisma as unknown as { mediaRequest: Record<string, unknown> }).mediaRequest;
  const origRadarr = (prisma as unknown as { radarrWantedItem: Record<string, unknown> }).radarrWantedItem;
  const origSonarr = (prisma as unknown as { sonarrWantedItem: Record<string, unknown> }).sonarrWantedItem;
  let radarrReads = 0;
  let sonarrReads = 0;
  shadowPrismaModel(prisma, "mediaRequest", {
    ...origReq,
    findMany: async () => [{ title: "Dune", mediaType: "MOVIE", status: "APPROVED", tmdbId: 438631, arrInstance: "" }],
  });
  shadowPrismaModel(prisma, "radarrWantedItem", { ...origRadarr, findMany: async () => { radarrReads++; return [{ tmdbId: 438631, arrInstance: "" }]; } });
  shadowPrismaModel(prisma, "sonarrWantedItem", { ...origSonarr, findMany: async () => { sonarrReads++; return [{ tmdbId: 1399, arrInstance: "" }]; } });
  try {
    settings.set("feature.integration.radarr", "false");
    settings.set("feature.integration.sonarr", "false");
    invalidateFeatureFlagCache();
    await run(slash("status", []));
    assert.match(String(lastEdit().content), /APPROVED — Pending/, "a stale row of a switched-off Radarr is not 'in queue'");

    const { attachAvailability } = await import("../src/lib/discord-interactions/search.ts");
    const visible = { plex: [], jellyfin: [] } as unknown as Parameters<typeof attachAvailability>[1];
    const base = { title: "x", releaseYear: "2020", posterPath: null, overview: "", voteAverage: 0 };
    const results = [{ ...base, id: 438631, mediaType: "movie" as const }, { ...base, id: 1399, mediaType: "tv" as const }];
    const off = await attachAvailability(results, visible);
    assert.deepEqual(off.map((r) => r.arrPending), [false, false]);
    assert.equal(radarrReads + sonarrReads, 0, "a switched-off integration's tables are not read");

    settings.delete("feature.integration.radarr");
    settings.delete("feature.integration.sonarr");
    invalidateFeatureFlagCache();
    const on = await attachAvailability(results, visible);
    assert.deepEqual(on.map((r) => r.arrPending), [true, true]);
    await run(slash("status", []));
    assert.match(String(lastEdit().content), /APPROVED — In Queue/);
  } finally {
    settings.delete("feature.integration.radarr");
    settings.delete("feature.integration.sonarr");
    invalidateFeatureFlagCache();
    shadowPrismaModel(prisma, "mediaRequest", origReq);
    shadowPrismaModel(prisma, "radarrWantedItem", origRadarr);
    shadowPrismaModel(prisma, "sonarrWantedItem", origSonarr);
  }
});

test("a command or click whose payload names no user is answered with the generic error and touches nothing", async () => {
  const cmd = { ...slash("request", [{ name: "type", value: "movie" }, { name: "query", value: "matrix" }]), member: { roles: [] } };
  await run(cmd);
  assert.equal(lastEdit().content, "An unexpected error occurred. Please try again.");
  assert.equal(opsOf("user.findUnique").length, 0);
  await run({ ...click("pick:1:2:0"), member: {} });
  assert.equal(lastEdit().content, "An unexpected error occurred.");
});

// ── cheap refusals on the public route ───────────────────────────────────────

test("headers that can never verify are refused before the body is read or the key is looked up", async () => {
  signature.invalidatePublicKeyCache();
  for (const [sig, ts] of [["", "1"], ["zz".repeat(64), "1"], ["ab".repeat(63), "1"], ["ab".repeat(64), ""], ["ab".repeat(64), "12a"]] as const) {
    let pulled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { pulled = true; controller.enqueue(new TextEncoder().encode("{}")); controller.close(); },
    }, { highWaterMark: 0 });
    const req = new NextRequest("http://localhost:3000/api/interactions", {
      method: "POST",
      headers: { "x-signature-ed25519": sig, "x-signature-timestamp": ts },
      body: stream,
      duplex: "half",
    } as unknown as ConstructorParameters<typeof NextRequest>[1]);
    const res = await interactions.POST(req);
    assert.equal(res.status, 401);
    assert.equal(pulled, false, "the body is not read");
  }
  assert.equal(opsOf("setting.findUnique").length, 0, "no key lookup");
});

test("a slash command reads its three Discord settings in one query, not three", async () => {
  linkMember();
  await run(slash("status", []));
  const single = opsOf("setting.findUnique").map((o) => o.args);
  for (const key of ["discordWelcomeChannelId", "discordRequireLinkedAccount", "discordAutoApproveRoles"]) {
    assert.ok(!single.includes(key), `${key} must not be its own query`);
  }
});

test("pick: the result button spends the web request budget — a click past it files nothing", async () => {
  settings.set("rateLimitRequests", "1");
  const first = seedPick("USER");
  await post(button(`pick:${first}:${PICKER}:0`, PICKER));
  await waitFor(pickReplied, 400);
  assert.equal(opsOf("mediaRequest.create").length, 1);

  discordEdits.length = 0;
  appUsers = [];
  requestRows = [];
  const second = seedPick("USER");
  await post(button(`pick:${second}:${PICKER}:0`, PICKER));
  await waitFor(() => discordEdits.length > 0, 400);
  assert.match(String(lastEdit().content), /too quickly/i);
  assert.deepEqual(lastEdit().components, []);
  assert.equal(opsOf("mediaRequest.create").length, 1, "the second click filed nothing");
});

// ── result cards and confirmations in the reply's language (guardrail 40a) ───
// The search result cards and the embed a pick leaves behind print the title in
// the reply's language from CACHED translations only — like /status, /recent
// and the watchlist list — while what is stored and filed stays English. The
// TMDB overview renders as markdown in an embed description, so it is escaped.
// Their own Discord user: the read budget (20 a minute) is spent by the tests above.
const READER = "777777777777777771";

test("result cards: titles in the reply's language from the cache, an uncached one in English, the overview escaped — and no TMDB translation call", async () => {
  linkMember({ discordId: READER });
  translationRows.set("movie:603:i18n:v2", JSON.stringify({ es: { title: "Matrix en español" } }));
  tmdbSearchResults = [
    { ...MATRIX, overview: "Neo meets [Morpheus](https://evil.example) @everyone" },
    { id: 604, title: "The Matrix Reloaded", release_date: "2003-05-15", poster_path: null, overview: "", vote_average: 7 },
  ];
  const cmd = slash("watchlist", [sub("add", [{ name: "type", value: "movie" }, { name: "query", value: "matrix" }])], READER, { locale: "es-ES" });
  await run(cmd);
  const embeds = lastEdit().embeds ?? [];
  assert.equal(embeds[0].title, "1. Matrix en español (1999)");
  assert.equal(embeds[1].title, "2. The Matrix Reloaded (2003)", "an uncached title keeps TMDB's English");
  const desc = String(embeds[0].description);
  assert.match(desc, /\\\[Morpheus\\\]\\\(https:\/\/evil\.example\\\) \\@everyone/, "a masked link or mention shows as typed");
  assert.doesNotMatch(desc, /[^\\]\[Morpheus\]\(/);

  // The confirmation the Add click leaves behind, also localized.
  await run({ ...click(`wladd:${cmd.id}:${READER}:0`, READER), locale: "es-ES" }, () => opsOf("watchlistItem.create").length > 0);
  await waitFor(() => String(lastEdit().embeds?.[0]?.title ?? "").length > 0, 400);
  assert.equal(lastEdit().embeds?.[0]?.title, "Matrix en español (1999)");
  assert.equal(fetchCalls.filter(isTmdbHost).filter((u) => /translations/.test(u.pathname)).length, 0, "cache only");
});

test("an issue pick's confirmation is in the reply's language", async () => {
  linkMember({ discordId: READER });
  translationRows.set("movie:603:i18n:v2", JSON.stringify({ es: { title: "Matrix en español" } }));
  tmdbSearchResults = [MATRIX];
  libraryTmdbIds = new Set([603]);
  const cmd = slash("issue", [{ name: "type", value: "movie" }, { name: "query", value: "matrix" }, { name: "problem", value: "BAD_VIDEO" }], READER, { locale: "es-ES" });
  await run(cmd);
  assert.equal(lastEdit().embeds?.[0]?.title, "1. Matrix en español (1999)");
  await run({ ...click(`issuepick:${cmd.id}:${READER}:0`, READER), locale: "es-ES" }, () => opsOf("issue.create").length > 0);
  await waitFor(() => String(lastEdit().embeds?.[0]?.title ?? "").length > 0, 400);
  assert.equal(lastEdit().embeds?.[0]?.title, "Matrix en español (1999)");
});

test("a /request pick's confirmation is in the reply's language; the request is filed with the English title", async () => {
  const sid = seedPick("ADMIN");
  translationRows.set("movie:603:i18n:v2", JSON.stringify({ es: { title: "Matrix en español" } }));
  await post({ ...button(`pick:${sid}:${PICKER}:0`, PICKER), locale: "es-ES" });
  await waitFor(pickReplied, 400);
  const edit = discordEdits.find((e) => Array.isArray(e.embeds) && e.embeds.length > 0);
  assert.equal(edit?.embeds?.[0]?.title, "Matrix en español");
  for (const c of opsOf("mediaRequest.create")) {
    assert.equal((c.args as { data: { title: string } }).data.title, "The Matrix", "stored data stays English");
  }
});
