// Route-level unit tests for the SYNC ORCHESTRATOR — src/app/api/sync/route.ts
// and the src/lib/sync-orchestrator*.ts modules it runs,
// the external-cron / admin-"Sync" entry point. It is the single POST that takes
// advisory lock 2000, runs the whole availability pipeline under
// withCronRunRecording, and writes the LIBRARY_SYNC audit row.
//
// Division of labour (this file pins ORCHESTRATION contracts only — it does NOT
// re-test the per-source library-write mechanics):
//   - tests/sync-routes.test.mts OWNS the per-source /api/sync/{plex,jellyfin}
//     routes: the { full:true } body flag, recentOnly vs full replace, field
//     mapping, the ratingKey-scoped stale-mapping clear, unconfigured→400 /
//     unreachable→502. The orchestrator drives the SAME library-write shapes, so
//     here we only assert the orchestrator's OWN contracts around them.
//   - tests/notify-available.test.mts OWNS claimAvailableNotificationWinners'
//     internals (the exact UPDATE … RETURNING statement + winner filter). Here we
//     pin the orchestrator's USE of the CAS — that it is invoked, and that the
//     shared-state effect (exactly-once) holds across the Plex + Jellyfin passes.
//   - tests/cron-auth.test.mts OWNS isCronAuthorized / withCronRunRecording /
//     batchCreateMany. Here we pin only that the route funnels through them.
//   - tests/advisory-lock.test.mts OWNS withAdvisoryLock's control flow. Here we
//     pin the orchestrator's lock-id 2000 usage + the busy (already-running) gate.
//
// Headline pins (their failure messages name the guardrail):
//   - GUARDRAIL 13 / body-ignored: the orchestrator route does NOT read the
//     request body — it ALWAYS does a full library replace. A
//     { recentOnly:true } / { full:false } body must NOT downgrade it to
//     insert-only; each server's plex/jellyfinLibraryItem.deleteMany (scoped to
//     that server's serverInstance, with no date filter) still runs.
//   - GUARDRAIL 15 / snapshot-once: the `stillPending` MediaRequest snapshot
//     (status IN PENDING/APPROVED) is queried EXACTLY ONCE and reused by BOTH the
//     Plex and Jellyfin marking passes — never once-per-source.
//   - GUARDRAIL 14 / exactly-once: a request whose media appears in BOTH Plex and
//     Jellyfin in one run fires the "now available" notification EXACTLY ONCE. The
//     notifiedAvailable compare-and-swap (claimAvailableNotificationWinners) is the
//     mechanism — never a plain updateMany.
//
// No DB / network / DNS:
//   - globalThis.prisma is pre-seeded with a recording fake BEFORE the module
//     graph loads (the sync-routes / cron-auth / poster-cache idiom). The fake
//     MODELS the notifiedAvailable/status state machine so the $queryRaw CAS
//     behaves like real Postgres UPDATE … RETURNING across the two source passes —
//     this is what makes the guardrail-14 exactly-once observable.
//   - The top-level withAdvisoryLock uses a raw `pg` Client (NOT prisma), so
//     Client.prototype is monkey-patched (the advisory-lock.test.mts seam):
//     lock 2000 acquires; lock 2009 (download-policies) reports BUSY so
//     syncDownloadPolicies is skipped and no Jellyfin /Users fetch is needed.
//   - Plex/Jellyfin servers are RFC1918 IP literals so safeFetchAdminConfigured's
//     SSRF stack short-circuits DNS (isIP). Radarr/Sonarr are enabled-but-
//     UNCONFIGURED (no Setting rows) so getSyncableArrInstances returns [] — the
//     wanted-sync runs its empty transaction (giving us the 1001,* advisory-lock
//     to observe for sequencing) but issues zero arr fetches. Discord/push/email
//     channels are unconfigured, so the notify fan-out is a no-op — the winners it
//     receives are observed through the UNCONDITIONAL in-app notification.createMany.
//   - Admin sessions are REAL jose JWTs against in-memory AuthSession/User rows.
//
// Erasable-TS only; node:assert/strict; guardrail 7 console capture (warn/error).
import { readFileSync } from "node:fs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Client } from "pg";

// ── env FIRST (prisma.ts pulls token-crypto; session reads NEXTAUTH_SECRET) ──
process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
process.env.NEXTAUTH_SECRET = "sync-orch-test-secret-0123456789abcdef";
process.env.AUTH_URL = "http://localhost:3000"; // unprefixed cookie name + session trusted origin
process.env.TRUST_PROXY = "true"; // silence rate-limit's module-load warning
process.env.DATABASE_URL = "postgres://u:p@127.0.0.1:5432/db"; // Client.prototype is stubbed; never dialed
const CRON_SECRET = "sync-orch-cron-secret-0123456789abcdef"; // ≥32 chars, boot-shaped
process.env.CRON_SECRET = CRON_SECRET;

// ── console capture (guardrail 7: warn/error only) ──────────────────────────
const warns: string[] = [];
const errors: string[] = [];
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

// ── pg Client prototype stub (the withAdvisoryLock seam) ────────────────────
// withAdvisoryLock news up its OWN `new Client(...)`; connect/query/end are
// prototype methods, so patching them exercises the REAL lock control flow with
// zero network. lockAcquire decides pg_try_advisory_lock's result per lock id.
type PgResult = { rows: unknown[] };
const pgLockCalls: Array<{ op: "try" | "unlock"; lockId: number }> = [];
// Default: everything acquires EXCEPT 2009 (the download-policies sub-lock) —
// reporting it busy makes the orchestrator skip syncDownloadPolicies via onBusy,
// so no Jellyfin /Users fetch is needed. Overridden per-test for the busy gate.
let lockAcquire: (lockId: number) => boolean = (id) => id !== 2009;
const pgProto = Client.prototype as unknown as {
  connect: () => Promise<void>;
  query: (text: string, values?: unknown[]) => Promise<PgResult>;
  end: () => Promise<void>;
};
// The Client each lock id was taken on, so a test can drop that connection
// mid-run (withAdvisoryLock aborts its signal on the client's "end" event).
const lockClients = new Map<number, { emit: (event: string) => boolean }>();
pgProto.connect = async () => {};
pgProto.query = async function (this: { emit: (event: string) => boolean }, text, values) {
  if (text.includes("pg_try_advisory_lock")) {
    const lockId = Number((values ?? [])[0]);
    pgLockCalls.push({ op: "try", lockId });
    lockClients.set(lockId, this);
    return { rows: [{ acquired: lockAcquire(lockId) }] };
  }
  if (text.includes("pg_advisory_unlock")) {
    pgLockCalls.push({ op: "unlock", lockId: Number((values ?? [])[0]) });
    return { rows: [] };
  }
  return { rows: [] }; // SET statement_timeout / idle_in_transaction_session_timeout
};
pgProto.end = async () => {};

// ── scripted fetch (Plex/Jellyfin only; RFC1918 literals, no DNS) ───────────
type FetchCall = { url: URL; method: string; body?: string };
const fetchCalls: FetchCall[] = [];
let respond: (url: URL) => Response | Promise<Response> = (url) => {
  throw new Error(`unexpected fetch ${url} — script a responder for this test`);
};
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  fetchCalls.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined });
  return respond(url);
}) as typeof fetch;

// One outbound notification agent (notify-agents.ts) — a generic webhook on an
// RFC1918 literal (admin-mode SSRF, no DNS). Its POST body is the only seam where
// the emitted `request.available` event's `request.instance` can be read back,
// i.e. the only observable of WHICH instance a fan-out winner carried.
const AGENT_BASE = "http://10.77.0.9:9";
const AGENT_ORIGIN = new URL(AGENT_BASE).origin;
const AGENT_URL = `${AGENT_BASE}/hook`;
type AgentRow = { id: string; kind: string; name: string; events: string[]; config: unknown; secret: string | null };
const agentRows: AgentRow[] = [];
function agentRow(...events: string[]): AgentRow {
  return { id: "agent-1", kind: "webhook", name: "Hook", events, config: { url: AGENT_URL, template: null, headerName: "Authorization" }, secret: null };
}
type AgentPost = { event: string; request: { id: string | null; instance: string } | null; media: { tmdbId: number | null } | null };
function agentPosts(): AgentPost[] {
  return fetchCalls.filter((c) => c.url.href === AGENT_URL && c.body).map((c) => JSON.parse(c.body!) as AgentPost);
}
// The emit is fire-and-forget behind the route's response; settle until the
// expected post has landed, then keep draining so a surplus one would show.
async function settleAgentPosts(expected: number): Promise<void> {
  for (let i = 0; i < 400 && agentPosts().length < expected; i++) await new Promise<void>((r) => setImmediate(r));
  for (let i = 0; i < 40; i++) await new Promise<void>((r) => setImmediate(r));
}

const okJson = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// ── MediaRequest store: MODELS the notifiedAvailable/status state machine ───
type MediaType = "MOVIE" | "TV";
type ReqStatus = "PENDING" | "APPROVED" | "AVAILABLE" | "DECLINED";
type ReqRow = {
  id: string; tmdbId: number; mediaType: MediaType; arrInstance: string;
  requestedBy: string; title: string; posterPath: string | null;
  status: ReqStatus; notifiedAvailable: boolean;
  pendingNotifyAt: Date | null; availableAt: Date | null;
  qualityProfileId: number | null; createdAt: Date; lastArrPushAt: Date | null; tvdbId: number | null;
  cleanedUpAt: Date | null; approvedAt: Date | null;
};
const requests = new Map<string, ReqRow>();
// An approval decision on a request (MediaRequest.approvedAt). A demoted
// AVAILABLE row goes back to APPROVED only when its title carries one.
const APPROVED_AT = new Date("2026-01-02T00:00:00.000Z");
function seedRequest(r: Partial<ReqRow> & { id: string; tmdbId: number; mediaType: MediaType; requestedBy: string; status: ReqStatus }): void {
  requests.set(r.id, {
    arrInstance: "", title: `title-${r.id}`, posterPath: null, notifiedAvailable: false,
    pendingNotifyAt: null, availableAt: null, qualityProfileId: null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"), lastArrPushAt: null, tvdbId: null,
    cleanedUpAt: null, approvedAt: null,
    ...r,
  });
}

type ReqWhere = {
  id?: { in: string[] };
  status?: ReqStatus | { in?: ReqStatus[]; not?: ReqStatus };
  notifiedAvailable?: boolean;
  OR?: Array<{ lastArrPushAt?: null | { lte?: Date } }>;
  cleanedUpAt?: null;
  tmdbId?: { in: number[] };
  approvedAt?: { not: null } | null;
};
function reqMatches(row: ReqRow, where: ReqWhere | undefined): boolean {
  if (!where) return true;
  if (where.id?.in && !where.id.in.includes(row.id)) return false;
  if (where.status !== undefined) {
    if (typeof where.status === "string") {
      if (row.status !== where.status) return false;
    } else {
      if (where.status.in && !where.status.in.includes(row.status)) return false;
      if (where.status.not !== undefined && row.status === where.status.not) return false;
    }
  }
  if (where.notifiedAvailable !== undefined && row.notifiedAvailable !== where.notifiedAvailable) return false;
  if (where.cleanedUpAt === null && row.cleanedUpAt !== null) return false;
  if (where.tmdbId?.in && !where.tmdbId.in.includes(row.tmdbId)) return false;
  if (where.approvedAt && row.approvedAt === null) return false;
  if (where.approvedAt === null && row.approvedAt !== null) return false;
  if (where.OR) {
    const any = where.OR.some((c) => {
      if (c.lastArrPushAt === null) return row.lastArrPushAt === null;
      if (c.lastArrPushAt?.lte) return row.lastArrPushAt !== null && row.lastArrPushAt <= c.lastArrPushAt.lte;
      return true;
    });
    if (!any) return false;
  }
  return true;
}

// ── other in-memory stores ───────────────────────────────────────────────────
type UserRow = {
  id: string; role: string; permissions: bigint; mediaServer: string | null;
  // The multi-server per-user visibility grant blob (User.mediaServerGrants, a
  // nullable Json column). null ⇒ no grant ⇒ restricted instances are invisible.
  mediaServerGrants: unknown;
  sessionsRevokedAt: Date | null; passwordChangedAt: Date | null; deactivatedAt: Date | null;
  email: string | null; notificationEmail: string | null;
  emailOnAvailable: boolean; discordId: string | null; pushOnAvailable: boolean;
};
const usersById = new Map<string, UserRow>();
function defaultUser(id: string): UserRow {
  return {
    id, role: "USER", permissions: 0n, mediaServer: null, mediaServerGrants: null,
    sessionsRevokedAt: null, passwordChangedAt: null, deactivatedAt: null,
    email: null, notificationEmail: null, emailOnAvailable: false, discordId: null, pushOnAvailable: false,
  };
}
const sessionRows = new Set<string>();
const settings = new Map<string, string>();

// ── recorders ─────────────────────────────────────────────────────────────
const settingUpserts: Array<{ key: string; value: string }> = [];
// The create-only staleness baseline: a configured source that has NEVER synced clean has
// no marker row, so the 24h stale window has no origin and the notify fallback can never
// engage. Recorded separately from upserts — a seed must never masquerade as a success.
const settingCreateManyData: Array<{ key: string; value: string }> = [];
const auditRows: Array<Record<string, unknown>> = [];
const notificationCreateManyData: Array<Record<string, unknown>> = [];
const tmdbCacheDeleteManyCalls: unknown[] = [];
const mediaRequestFindManyWheres: Array<ReqWhere | undefined> = [];
const plexLibraryItemFindManyWheres: Array<Record<string, unknown> | undefined> = []; // the dedupe prior-mapping lookup
// Slugs whose PRESERVED library rows survive from an earlier run (guardrail 35 keeps the
// rows of a registered-but-unconfigured server). The demote guard probes for exactly
// these: a slug with rows this run never consulted vetoes the demote, one with none —
// e.g. a default that was never configured at all — does not.
const preservedRowSlugs = { plexLibraryItem: new Set<string>(), jellyfinLibraryItem: new Set<string>() };
const preservedRowFindFirsts: Array<{ model: string; slugs: string[] | undefined }> = [];
function preservedRowHit(model: "plexLibraryItem" | "jellyfinLibraryItem", slugs: string[] | undefined) {
  preservedRowFindFirsts.push({ model, slugs });
  const hit = (slugs ?? []).some((s) => preservedRowSlugs[model].has(s));
  return hit ? { tmdbId: 1 } : null;
}
// The de-registered-instance sweep runs OUTSIDE any transaction (top-level
// prisma), so its deletes land here rather than in the TxRecord journal.
const orphanSweepDeletes: Array<{ model: string; where: Record<string, unknown> | undefined }> = [];
// Top-level (non-tx) $executeRaw statements — the show file-path patch
// (patchPlexShowFilePaths) issues ONE VALUES-joined UPDATE per chunk here.
const rawStatements: Array<{ sql: string; values: unknown[] }> = [];
// Every Setting key read via findUnique, in order — pins the registry read count.
const settingFindUniqueKeys: string[] = [];
const mediaRequestUpdateManyCalls: Array<{ where?: ReqWhere; data: Record<string, unknown> }> = [];
const mediaRequestFindUniqueIds: string[] = [];
// clearDeletionVotesForTmdbs' writes (one deletionVote.deleteMany per title,
// then a setting.deleteMany per `deletionVoteNotified:` marker it re-arms). Both
// delegates already existed as silent no-ops; recording them is what makes the
// AVAILABLE transition's vote wipe observable.
const deletionVoteDeleteWheres: Array<Record<string, unknown> | undefined> = [];
const settingDeleteManyWheres: Array<Record<string, unknown> | undefined> = [];
// Every user.findMany, with its select — the grants gate must ride the requester
// query the marking/notify passes ALREADY issue (extra columns, not an extra
// round-trip), so the count of requester-shaped reads is itself a pin.
const userFindManyCalls: Array<{ where?: Record<string, unknown>; select?: Record<string, unknown> }> = [];
type CasCall = { mode: "markAvailable" | "requireAvailable" | "plain"; ids: string[]; winners: string[]; disarmsPending: boolean };
// Seedable ARR-available rows.
//
// These two delegates used to return a hardcoded [], which made
// availableMovieSet/availableTvSet permanently empty — so nowAvailableApproved
// was always empty and the ENTIRE ARR-available block of the orchestrator was
// unreachable from this suite. Verified by replacing that code with a `throw`:
// the suite still passed 47/47, i.e. no test ever executed it.
//
// `fromCall` exists because the route reads these tables twice: once at run
// start and once after the repush. A row visible only from call 2 is the only
// way to reach the SECOND pass's filter.
type ArrAvailRow = {
  model: "radarrAvailableItem" | "sonarrAvailableItem";
  tmdbId: number; arrInstance: string; fromCall?: number;
};
const arrAvailableRows: ArrAvailRow[] = [];
const arrAvailableReadCounts = { radarrAvailableItem: 0, sonarrAvailableItem: 0 };
function arrAvailableRead(model: ArrAvailRow["model"], ids: number[] | undefined) {
  const n = ++arrAvailableReadCounts[model];
  return arrAvailableRows
    .filter((r) => r.model === model && n >= (r.fromCall ?? 1) && (!ids || ids.includes(r.tmdbId)))
    // arrInstance is required, not cosmetic: the lookup key is vkey(tmdbId, arrInstance).
    .map((r) => ({ tmdbId: r.tmdbId, arrInstance: r.arrInstance }));
}

const casCalls: CasCall[] = [];

// Seedable SonarrWantedItem rows + every read's where (guardrail 14a gate).
const sonarrWantedRows: Array<{ tmdbId: number; arrInstance: string }> = [];
const sonarrWantedFindManyWheres: Array<Record<string, unknown> | undefined> = [];

type Op = { model: string; method: string; args: unknown };
type TxRecord = { ops: Op[]; timeout: number | undefined; failed: boolean };
const transactions: TxRecord[] = [];
const execRawOrder: string[] = []; // ordered advisory-lock $executeRaw SQL across ALL txs (sequencing pin)
const failCreateManyOnModels = new Set<string>();

function recordingDelegate(rec: TxRecord, model: string) {
  return {
    deleteMany: async (args?: unknown) => {
      rec.ops.push({ model, method: "deleteMany", args: args ?? null });
      return { count: 0 };
    },
    createMany: async (args: { data: unknown[]; skipDuplicates?: boolean }) => {
      rec.ops.push({ model, method: "createMany", args });
      if (failCreateManyOnModels.has(model)) throw new Error(`${model} insert exploded (unit test)`);
      return { count: args.data.length };
    },
    // A partial Sonarr result reads the instance's cached rows to merge with
    // (mergePartialWantedSets): none are seeded here.
    findMany: async () => [],
  };
}

// Staged-load bookkeeping for the episode-cache rewrite: chunk sizes handed to
// the staging table, and every staging deleteMany (the stale sweep + this run's
// cleanup). Both happen outside the swap transaction by design.
const episodeStagingLoads: number[] = [];
// Every staged episode row, for tests that read WHICH titles got episodes.
// Not reset per test: a reader clears it first.
const episodeStagingRows: Array<Record<string, unknown>> = [];
const episodeStagingDeletes: (Record<string, unknown> | undefined)[] = [];
// The library twins (replacePlexLibraryForInstances / replaceJellyfinLibraryForInstances):
// every staged load with its rows, and every staging deleteMany (stale sweep +
// this run's cleanup). Both run OUTSIDE the swap transaction by design — the
// transaction holds only the scoped deletes and one INSERT ... SELECT, so a row
// payload inside it is the regression (tests/library-swap.test.mts pins the helper).
type LibraryStagingModel = "plexLibraryItemStaging" | "jellyfinLibraryItemStaging";
const libraryStagingLoads: Array<{ model: LibraryStagingModel; data: Array<Record<string, unknown>> }> = [];
const libraryStagingDeletes: Array<{ model: LibraryStagingModel; where: Record<string, unknown> | undefined }> = [];
// Live tables whose swap INSERT ... SELECT throws inside the transaction (the
// P2028 shape the staged swap exists for: the delete rolls back with it).
const failSwapOnTables = new Set<string>();
function stagingDelegate(model: LibraryStagingModel) {
  return {
    createMany: async (args: { data: Array<Record<string, unknown>> }) => {
      libraryStagingLoads.push({ model, data: args.data });
      return { count: args.data.length };
    },
    deleteMany: async (args?: { where?: Record<string, unknown> }) => {
      libraryStagingDeletes.push({ model, where: args?.where });
      return { count: 0 };
    },
  };
}
/** Every row staged for one library table across the run, minus the per-call runId. */
function stagedLibraryRows<T = Record<string, unknown>>(model: LibraryStagingModel): T[] {
  return libraryStagingLoads
    .filter((l) => l.model === model)
    .flatMap((l) => l.data.map(({ runId: _runId, ...row }) => row as T));
}

// A one-shot failure of the first setting.findMany whose keys it matches — a
// transient DB error inside one phase while the rest of the run reads fine.
let failSettingFindManyOnce: ((keys: string[]) => boolean) | null = null;

const fakePrisma = {
  mediaRequest: {
    findMany: async (args: { where?: ReqWhere }) => {
      mediaRequestFindManyWheres.push(args?.where);
      return [...requests.values()].filter((r) => reqMatches(r, args?.where)).map((r) => ({ ...r }));
    },
    updateMany: async (args: { where?: ReqWhere; data: Record<string, unknown> }) => {
      mediaRequestUpdateManyCalls.push(args);
      let count = 0;
      for (const r of requests.values()) {
        if (reqMatches(r, args.where)) { Object.assign(r, args.data); count++; }
      }
      return { count };
    },
    // The status writes that announce exactly the rows they moved. Recorded with
    // the plain updateMany calls: the same write, answered with the rows.
    updateManyAndReturn: async (args: { where?: ReqWhere; data: Record<string, unknown> }) => {
      mediaRequestUpdateManyCalls.push(args);
      const moved: Array<{ id: string; requestedBy: string }> = [];
      for (const r of requests.values()) {
        if (reqMatches(r, args.where)) { Object.assign(r, args.data); moved.push({ id: r.id, requestedBy: r.requestedBy }); }
      }
      return moved;
    },
    // runDownloadCheck's status re-read (the pendingNotifyAt backstop). Recorded
    // so a test can tell whether the backstop ran for a row at all.
    findUnique: async (args: { where: { id: string } }) => {
      mediaRequestFindUniqueIds.push(args.where.id);
      const r = requests.get(args.where.id);
      return r ? { ...r } : null;
    },
    update: async (args: { where: { id: string }; data: Record<string, unknown> }) => {
      const r = requests.get(args.where.id);
      if (r) Object.assign(r, args.data);
      return r ? { ...r } : {};
    },
  },
  // The compare-and-swap behind guardrail 14. claimAvailableNotificationWinners
  // issues exactly one UPDATE … RETURNING; we replay its semantics against the
  // shared request store so a row already flipped by the Plex pass yields NO
  // winner in the Jellyfin pass — the real exactly-once mechanism.
  // replaceEpisodeCacheForSource's unchanged-set check is raw SQL too; it is not
  // a claim. No answer reads as "changed", so the episode swaps still run.
  $queryRaw: async (query: { sql: string; values: unknown[] }) => {
    const sql = query.sql;
    if (sql.includes(`FROM "TVEpisodeCache"`)) return [];
    // The outbox drain's take-and-relock (outbox-drain.ts) is not a claim
    // either: nothing is owed in this harness.
    if (sql.includes(`UPDATE "Outbox"`)) return [];
    const ids = (query.values ?? []).map(String);
    const mode: CasCall["mode"] = sql.includes("IN ('PENDING', 'APPROVED')")
      ? "markAvailable"
      : sql.includes(`AND "status" = 'AVAILABLE'`)
      ? "requireAvailable"
      : "plain";
    const disarmsPending = sql.includes(`"pendingNotifyAt" = NULL`);
    const winners: string[] = [];
    for (const id of ids) {
      const row = requests.get(id);
      if (!row) continue;
      if (row.notifiedAvailable !== false) continue; // CAS predicate: notifiedAvailable=false
      if (mode === "markAvailable" && !(row.status === "PENDING" || row.status === "APPROVED")) continue;
      if (mode === "requireAvailable" && row.status !== "AVAILABLE") continue;
      row.notifiedAvailable = true;
      if (mode === "markAvailable") {
        row.status = "AVAILABLE";
        row.availableAt = new Date();
        if (disarmsPending) row.pendingNotifyAt = null;
      }
      winners.push(id);
    }
    casCalls.push({ mode, ids, winners, disarmsPending });
    return winners.map((id) => ({ id }));
  },
  // patchPlexShowFilePaths' VALUES-joined UPDATE lands here (top-level, no tx).
  $executeRaw: async (query: { sql: string; values: unknown[] }) => {
    rawStatements.push({ sql: query.sql, values: query.values ?? [] });
    return 0;
  },
  setting: {
    findUnique: async (args: { where: { key: string } }) => {
      settingFindUniqueKeys.push(args.where.key);
      const v = settings.get(args.where.key);
      return v === undefined ? null : { key: args.where.key, value: v };
    },
    findMany: async (args: { where: { key: { in: string[] } } }) => {
      const keys = args.where.key.in;
      if (failSettingFindManyOnce?.(keys)) {
        failSettingFindManyOnce = null;
        throw new Error("setting read failed (unit test)");
      }
      return keys.filter((k) => settings.has(k)).map((k) => ({ key: k, value: settings.get(k) as string }));
    },
    upsert: async (args: { where: { key: string }; create: { key: string; value: string } }) => {
      settingUpserts.push({ key: args.where.key, value: args.create.value });
      settings.set(args.where.key, args.create.value);
      return args.create;
    },
    createMany: async (args: { data: Array<{ key: string; value: string }>; skipDuplicates?: boolean }) => {
      let count = 0;
      for (const row of args.data) {
        settingCreateManyData.push(row);
        if (args.skipDuplicates && settings.has(row.key)) continue; // ON CONFLICT DO NOTHING
        settings.set(row.key, row.value);
        count++;
      }
      return { count };
    },
    deleteMany: async (args?: { where?: Record<string, unknown> }) => {
      settingDeleteManyWheres.push(args?.where);
      return { count: 0 };
    },
  },
  user: {
    findUnique: async (args: { where: { id: string } }) => {
      const u = usersById.get(args.where.id);
      return u ? { ...u } : null;
    },
    findMany: async (args: { where?: { id?: { in: string[] }; deactivatedAt?: unknown }; select?: Record<string, unknown> }) => {
      userFindManyCalls.push({ where: args?.where, select: args?.select });
      const ids = args?.where?.id?.in;
      if (!ids) return []; // email-normalize / any non-id query resolves empty
      const rows = ids.map((id) => ({ ...(usersById.get(id) ?? defaultUser(id)) }));
      // claimAvailableNotificationWinners asks for the DISABLED subset so it can
      // drop those recipients from the fan-out. Honour the predicate — returning
      // every id here would read as "everyone is disabled" and silently suppress
      // the notification this file exists to pin.
      if (args?.where?.deactivatedAt !== undefined) {
        return rows.filter((u) => (u as { deactivatedAt?: Date | null }).deactivatedAt != null);
      }
      return rows;
    },
    update: async () => ({}),
  },
  authSession: {
    findUnique: async (args: { where: { sessionId: string } }) =>
      sessionRows.has(args.where.sessionId)
        ? { id: `row-${args.where.sessionId}`, sessionId: args.where.sessionId }
        : null,
    update: async () => ({}), // lastSeenAt fire-and-forget touch
  },
  auditLog: {
    create: async (args: { data: Record<string, unknown> }) => { auditRows.push(args.data); return args.data; },
  },
  notification: {
    createMany: async (args: { data: Record<string, unknown>[] }) => {
      notificationCreateManyData.push(...args.data);
      return { count: args.data.length };
    },
  },
  pushSubscription: { findMany: async () => [], deleteMany: async () => ({ count: 0 }) },
  // Outbound channels: none unless a test seeds agentRows (the feature flag
  // defaults ON; notify-agents caches this list for 30s — see beforeEach).
  notificationAgent: {
    findMany: async () => agentRows.map((a) => ({ ...a })),
    update: async () => ({ id: "agent-1" }), // recordOutcome bookkeeping
  },
  // The top-level deleteMany on each *arr model is the end-of-run de-registered
  // sweep (not in a tx — the arm's scoped clears go through the $transaction
  // delegates below). Recorded into orphanSweepDeletes beside the library sweeps.
  radarrAvailableItem: {
    findMany: async (args?: { where?: { tmdbId?: { in?: number[] } } }) =>
      arrAvailableRead("radarrAvailableItem", args?.where?.tmdbId?.in),
    deleteMany: async (args?: { where?: Record<string, unknown> }) => {
      orphanSweepDeletes.push({ model: "radarrAvailableItem", where: args?.where });
      return { count: 0 };
    },
  },
  radarrWantedItem: {
    findMany: async () => [],
    deleteMany: async (args?: { where?: Record<string, unknown> }) => {
      orphanSweepDeletes.push({ model: "radarrWantedItem", where: args?.where });
      return { count: 0 };
    },
  },
  sonarrAvailableItem: {
    findMany: async (args?: { where?: { tmdbId?: { in?: number[] } } }) =>
      arrAvailableRead("sonarrAvailableItem", args?.where?.tmdbId?.in),
    deleteMany: async (args?: { where?: Record<string, unknown> }) => {
      orphanSweepDeletes.push({ model: "sonarrAvailableItem", where: args?.where });
      return { count: 0 };
    },
  },
  // Seedable (guardrail 14a): a wanted row is what HOLDS a TV request back from
  // the library marking passes. The read is recorded so the gate's shape — one
  // read per run, scoped to the configured instances — is pinnable.
  sonarrWantedItem: {
    findMany: async (args?: { where?: { tmdbId?: { in?: number[] }; arrInstance?: { in?: string[] } } }) => {
      sonarrWantedFindManyWheres.push(args?.where);
      const ids = args?.where?.tmdbId?.in;
      const slugs = args?.where?.arrInstance?.in;
      return sonarrWantedRows
        .filter((r) => (!ids || ids.includes(r.tmdbId)) && (!slugs || slugs.includes(r.arrInstance)))
        .map((r) => ({ tmdbId: r.tmdbId, arrInstance: r.arrInstance }));
    },
    deleteMany: async (args?: { where?: Record<string, unknown> }) => {
      orphanSweepDeletes.push({ model: "sonarrWantedItem", where: args?.where });
      return { count: 0 };
    },
  },
  plexLibraryItem: {
    // The dedupe prior-mapping lookup. Wheres are recorded so the instance-scoping
    // pin can assert the read carries serverInstance; no fixture seeds prior
    // mappings, so conflation resolves via the lowest-tmdbId tiebreak
    // (plex-dedupe.ts, guardrail 37b).
    findMany: async (args?: { where?: Record<string, unknown> }) => {
      // The spent-votes wipe's arrival read (by tmdbId) is not the dedupe's.
      if (!(args?.where && "tmdbId" in args.where)) plexLibraryItemFindManyWheres.push(args?.where);
      return [];
    },
    // The demote guard's "does this registered-but-unconfigured slug ACTUALLY still hold
    // preserved rows?" probe. Answers from preservedRowSlugs so a never-configured
    // instance (no rows) is distinguishable from one whose token an admin cleared.
    findFirst: async (args?: { where?: { serverInstance?: { in?: string[] } } }) =>
      preservedRowHit("plexLibraryItem", args?.where?.serverInstance?.in),
    // The empty-answer guard's "does this instance already hold rows?" count.
    // Answers from preservedRowSlugs but is NOT recorded in preservedRowFindFirsts,
    // so the demote guard's probe pins stay about the demote guard alone.
    count: async (args?: { where?: { serverInstance?: string } }) =>
      preservedRowSlugs.plexLibraryItem.has(args?.where?.serverInstance ?? "") ? 1 : 0,
    // The end-of-run sweep for de-registered instances (top-level, not in a tx).
    deleteMany: async (args?: { where?: Record<string, unknown> }) => {
      orphanSweepDeletes.push({ model: "plexLibraryItem", where: args?.where });
      return { count: 0 };
    },
  },
  jellyfinLibraryItem: {
    // The spent-votes wipe's arrival read: no fixture seeds a library row.
    findMany: async () => [],
    findFirst: async (args?: { where?: { serverInstance?: { in?: string[] } } }) =>
      preservedRowHit("jellyfinLibraryItem", args?.where?.serverInstance?.in),
    // The empty-answer guard's "does this instance already hold rows?" count (the Plex twin above).
    count: async (args?: { where?: { serverInstance?: string } }) =>
      preservedRowSlugs.jellyfinLibraryItem.has(args?.where?.serverInstance ?? "") ? 1 : 0,
    deleteMany: async (args?: { where?: Record<string, unknown> }) => {
      orphanSweepDeletes.push({ model: "jellyfinLibraryItem", where: args?.where });
      return { count: 0 };
    },
  },
  tmdbCache: {
    deleteMany: async (args: unknown) => { tmdbCacheDeleteManyCalls.push(args); return { count: 0 }; },
    // The tvdb→tmdb mapping cache (arr-id-map.ts) reads here: nothing cached.
    findMany: async () => [],
  },
  plexLibraryItemStaging: stagingDelegate("plexLibraryItemStaging"),
  jellyfinLibraryItemStaging: stagingDelegate("jellyfinLibraryItemStaging"),
  // Whole-table episode rewrites (replaceEpisodeCacheForSource) stage their rows
  // here OUTSIDE any transaction, then swap them across inside one. Unstubbed,
  // these calls reach the real Prisma client and block forever on a DB that does
  // not exist in this harness — the route simply never resolves.
  tVEpisodeCache: {
    count: async () => 0,
  },
  tVEpisodeCacheStaging: {
    createMany: async (args: { data: unknown[] }) => {
      episodeStagingLoads.push(args.data.length);
      for (const row of args.data) episodeStagingRows.push(row as Record<string, unknown>);
      return { count: args.data.length };
    },
    deleteMany: async (args?: { where?: Record<string, unknown> }) => {
      episodeStagingDeletes.push(args?.where);
      return { count: 0 };
    },
  },
  deletionVote: {
    deleteMany: async (args?: { where?: Record<string, unknown> }) => {
      deletionVoteDeleteWheres.push(args?.where);
      return { count: 0 };
    },
    count: async () => 0,
  },
  mediaServerUser: { findMany: async () => [], upsert: async () => ({}), updateMany: async () => ({ count: 0 }) },
  $transaction: async (arg: unknown, opts?: { timeout?: number }) => {
    if (typeof arg === "function") {
      const rec: TxRecord = { ops: [], timeout: opts?.timeout, failed: false };
      transactions.push(rec);
      const tx = {
        $executeRaw: async (strings: TemplateStringsArray) => {
          const sqlText = strings.join("?").replace(/\s+/g, " ").trim();
          rec.ops.push({ model: "$executeRaw", method: "raw", args: sqlText });
          execRawOrder.push(sqlText);
          for (const table of failSwapOnTables) {
            if (sqlText.startsWith(`INSERT INTO "${table}"`)) throw new Error(`${table} swap insert exploded (unit test)`);
          }
          return 0;
        },
        radarrWantedItem: recordingDelegate(rec, "radarrWantedItem"),
        radarrAvailableItem: recordingDelegate(rec, "radarrAvailableItem"),
        sonarrWantedItem: recordingDelegate(rec, "sonarrWantedItem"),
        sonarrAvailableItem: recordingDelegate(rec, "sonarrAvailableItem"),
        plexLibraryItem: recordingDelegate(rec, "plexLibraryItem"),
        jellyfinLibraryItem: recordingDelegate(rec, "jellyfinLibraryItem"),
        tVEpisodeCache: recordingDelegate(rec, "tVEpisodeCache"),
        // The spent-votes wipe (clearDeletionVotesForTmdbs): its deletes, the
        // title's vote lock, then the re-arm reads.
        deletionVote: fakePrisma.deletionVote,
        setting: fakePrisma.setting,
      };
      try {
        return await (arg as (t: unknown) => Promise<unknown>)(tx);
      } catch (err) {
        rec.failed = true;
        throw err;
      }
    }
    return Promise.all(arg as Promise<unknown>[]);
  },
};
(globalThis as unknown as { prisma: unknown }).prisma = fakePrisma;

// ── dynamic imports (env/global stubs must precede the module graph) ─────────
const { NextRequest } = await import("next/server");
const { POST, GET } = await import("../src/app/api/sync/route.ts");
const { syncOrchestratorSource } = await import("./_sync-orchestrator-source.mts");
const { signSessionJwt } = await import("../src/lib/session-jwt.ts");
const { getSessionCookieName } = await import("../src/lib/session-cookie.ts");
const { invalidateFeatureFlagCache } = await import("../src/lib/features.ts");
const { invalidateAgentCache } = await import("../src/lib/notify-agents.ts");
const { resetLogDedup } = await import("../src/lib/log-dedup.ts");
const { sseEmitter } = await import("../src/lib/sse-emitter.ts");
// The live request lists' feed: every request:updated the run emitted.
const requestSse: Array<{ requestId: string; status: string; userId: string }> = [];
sseEmitter.on("event", (e: { type: string; requestId?: string; status?: string; userId?: string }) => {
  if (e.type === "request:updated") requestSse.push({ requestId: e.requestId ?? "", status: e.status ?? "", userId: e.userId ?? "" });
});

type Req = InstanceType<typeof NextRequest>;

// ── fixtures ─────────────────────────────────────────────────────────────────
const PLEX_BASE = "http://10.77.0.1:32400"; // RFC1918 literal: admin SSRF mode, no DNS
const JF_BASE = "http://10.77.0.2:8096";
const PLEX_ORIGIN = new URL(PLEX_BASE).origin;
// RFC1918 literal like the others: admin-configured SSRF mode, no DNS lookup.
const RADARR_BASE = "http://10.77.0.3:7878";
const RADARR_ORIGIN = new URL(RADARR_BASE).origin;
// The legacy 4K Radarr instance (slug "4k", keys radarr4kUrl/radarr4kApiKey —
// guardrail 32): its own RFC1918 literal so a responder can tell the two
// instances apart by origin.
const RADARR_4K_BASE = "http://10.77.0.5:7878";
const RADARR_4K_ORIGIN = new URL(RADARR_4K_BASE).origin;
const COOKIE = getSessionCookieName();
const AS_CRON = { authorization: `Bearer ${CRON_SECRET}` };

function syncReq(opts: { headers?: Record<string, string>; body?: string } = {}): Req {
  return new NextRequest("http://localhost:3000/api/sync", {
    method: "POST",
    headers: opts.headers,
    ...(opts.body !== undefined ? { body: opts.body } : {}),
  });
}

function configureBothServers(): void {
  settings.set("plexServerUrl", PLEX_BASE);
  settings.set("plexAdminToken", "plex-admin-token-1");
  settings.set("jellyfinUrl", JF_BASE);
  settings.set("jellyfinApiKey", "jf-api-key-1");
}

// Plex: one movie section; the listed tmdbIds become movie rows. No show
// section, so the TV + episode passes fetch nothing (getPlexTVEpisodes no-ops).
// ── Radarr fixture ──────────────────────────────────────────────────────────
// The AVAILABLE -> APPROVED demote is gated on the integration being enabled AND this
// run having refreshed the REQUEST'S OWN instance (radarrSyncedSlugs). With no Radarr
// configured, getSyncableArrInstances returns nothing, that set stays empty, and the
// demote short-circuits before any library logic runs — which is why this suite could
// not reach the demote path at all until now.
function configureRadarr(): void {
  settings.set("radarrUrl", RADARR_BASE);
  settings.set("radarrApiKey", "radarr-api-key");
}
// The legacy 4K instance is configured-derived: getArrInstances synthesizes it
// only while BOTH keys are present (it is never registry-backed).
function configureRadarr4k(): void {
  settings.set("radarr4kUrl", RADARR_4K_BASE);
  settings.set("radarr4kApiKey", "radarr-4k-api-key");
}

// Answers the one endpoint getRadarrWantedTmdbIds hits. `tmdbIds` are the movies Radarr
// knows about; anything absent is genuinely not in Radarr, which is the precondition for
// a demote (the request is neither in an arr nor in a library the requester can see).
function radarrResponder(tmdbIds: number[] = []): (url: URL) => Response {
  return (url) => {
    if (url.pathname === "/api/v3/movie") {
      return okJson(tmdbIds.map((tmdbId) => ({ tmdbId, hasFile: true })));
    }
    throw new Error(`unexpected Radarr fetch ${url.href}`);
  };
}

function plexResponder(movieTmdbIds: number[]): (url: URL) => Response {
  return (url) => {
    if (url.pathname === "/library/sections") {
      return okJson({ MediaContainer: { Directory: [{ key: "1", title: "Movies", type: "movie" }] } });
    }
    if (url.pathname === "/library/sections/1/all") {
      return okJson({
        MediaContainer: {
          totalSize: movieTmdbIds.length,
          Metadata: movieTmdbIds.map((id) => ({ ratingKey: `rk${id}`, type: "movie", title: `Movie ${id}`, Guid: [{ id: `tmdb://${id}` }] })),
        },
      });
    }
    throw new Error(`unexpected Plex fetch ${url.pathname}`);
  };
}
// Jellyfin: the listed tmdbIds become movie rows; the Series pass returns empty
// (getJellyfinTVEpisodes no-ops on an empty series map).
function jellyfinResponder(movieTmdbIds: number[]): (url: URL) => Response {
  return (url) => {
    if (url.pathname === "/Items" && url.searchParams.get("IncludeItemTypes") === "Movie") {
      return okJson({
        Items: movieTmdbIds.map((id) => ({ Id: `jf-${id}`, Name: `Movie ${id}`, ProviderIds: { Tmdb: String(id) } })),
        TotalRecordCount: movieTmdbIds.length,
      });
    }
    if (url.pathname === "/Items" && url.searchParams.get("IncludeItemTypes") === "Series") {
      return okJson({ Items: [], TotalRecordCount: 0 });
    }
    throw new Error(`unexpected Jellyfin fetch ${url.pathname}`);
  };
}
function bothServersRespond(plexMovies: number[], jfMovies: number[]): (url: URL) => Response {
  const p = plexResponder(plexMovies);
  const j = jellyfinResponder(jfMovies);
  return (url) => (url.origin === PLEX_ORIGIN ? p(url) : j(url));
}

let sessionSeq = 0;
async function mintSession(role: string): Promise<{ userId: string; token: string }> {
  sessionSeq++;
  const userId = `orch-user-${sessionSeq}`;
  const sessionId = `orch-sess-${sessionSeq}`;
  usersById.set(userId, { ...defaultUser(userId), role, email: "admin@example.com" });
  sessionRows.add(sessionId);
  const token = await signSessionJwt(
    { id: userId, role, permissions: "0", provider: "credentials", sessionId, expiresAt: Math.floor(Date.now() / 1000) + 86_400 },
    { expiresInSeconds: 7_200 },
  );
  return { userId, token };
}

async function bodyOf(res: Response): Promise<Record<string, unknown>> {
  return (await res.json()) as Record<string, unknown>;
}
// Let the route's void/fire-and-forget tails (notification.createMany,
// clearDeletionVotes, notify fan-out, void logAudit) settle before asserting.
async function settle(): Promise<void> {
  for (let i = 0; i < 12; i++) await new Promise<void>((r) => setImmediate(r));
}

// A transaction that touched a specific library model (isolates the library
// write from the arr wanted-sync txs and the episode-cache txs).
function txTouching(model: string): TxRecord[] {
  return transactions.filter((t) => t.ops.some((o) => o.model === model));
}
function firstExecRawIndex(needle: string): number {
  return execRawOrder.findIndex((s) => s.includes(needle));
}
function notifiedTmdbIds(): number[] {
  return notificationCreateManyData.map((d) => d.tmdbId as number);
}

beforeEach(() => {
  requestSse.length = 0;
  fetchCalls.length = 0;
  failSwapOnTables.clear();
  libraryStagingLoads.length = 0;
  libraryStagingDeletes.length = 0;
  warns.length = 0;
  errors.length = 0;
  transactions.length = 0;
  execRawOrder.length = 0;
  settingUpserts.length = 0;
  settingCreateManyData.length = 0;
  preservedRowSlugs.plexLibraryItem.clear();
  preservedRowSlugs.jellyfinLibraryItem.clear();
  preservedRowFindFirsts.length = 0;
  auditRows.length = 0;
  notificationCreateManyData.length = 0;
  tmdbCacheDeleteManyCalls.length = 0;
  mediaRequestFindManyWheres.length = 0;
  mediaRequestUpdateManyCalls.length = 0;
  mediaRequestFindUniqueIds.length = 0;
  deletionVoteDeleteWheres.length = 0;
  settingDeleteManyWheres.length = 0;
  userFindManyCalls.length = 0;
  plexLibraryItemFindManyWheres.length = 0;
  orphanSweepDeletes.length = 0;
  rawStatements.length = 0;
  settingFindUniqueKeys.length = 0;
  casCalls.length = 0;
  arrAvailableRows.length = 0;
  arrAvailableReadCounts.radarrAvailableItem = 0;
  arrAvailableReadCounts.sonarrAvailableItem = 0;
  sonarrWantedRows.length = 0;
  sonarrWantedFindManyWheres.length = 0;
  pgLockCalls.length = 0;
  lockClients.clear();
  requests.clear();
  usersById.clear();
  sessionRows.clear();
  settings.clear();
  failCreateManyOnModels.clear();
  failSettingFindManyOnce = null;
  lockAcquire = (id) => id !== 2009; // 2009 busy ⇒ syncDownloadPolicies skipped
  respond = (url) => { throw new Error(`unexpected fetch ${url} — script a responder for this test`); };
  invalidateFeatureFlagCache(); // module-global 10s flag cache — reset between tests
  agentRows.length = 0;
  invalidateAgentCache(); // notify-agents' 30s agent-list cache
  resetLogDedup(); // warnOnChange is process-wide; a prior test's signature must not mute this one's warn
});

// ═══════════════════════════════════════════════════════════════════════════
// Auth — the route funnels through isCronAuthorized (guardrail 6)
// ═══════════════════════════════════════════════════════════════════════════

test("unauthenticated POST → 403 before any advisory lock, fetch, or library write", async () => {
  configureBothServers();
  const res = await POST(syncReq()); // no Authorization, no cookie
  assert.equal(res.status, 403);
  assert.deepEqual(await bodyOf(res), { error: "Forbidden" });
  await settle();
  assert.equal(pgLockCalls.length, 0, "the auth gate must run before withAdvisoryLock takes lock 2000");
  assert.equal(fetchCalls.length, 0, "no upstream fetch for an unauthorized caller");
  assert.equal(transactions.length, 0, "no DB transaction for an unauthorized caller");
});

test("a wrong Bearer secret → 403 with zero work (compare internals owned by cron-auth tests)", async () => {
  configureBothServers();
  const res = await POST(syncReq({ headers: { authorization: "Bearer not-the-cron-secret-0123456789abcd" } }));
  assert.equal(res.status, 403);
  await settle();
  assert.equal(pgLockCalls.length, 0);
  assert.equal(fetchCalls.length, 0);
});

test("Bearer CRON_SECRET authorizes and drives the full pipeline (library writes + purge)", async () => {
  configureBothServers();
  respond = bothServersRespond([550], [550]);
  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  await settle();
  // The run reached the library-replace stage for both sources and the tail purge.
  assert.equal(txTouching("plexLibraryItem").length, 1, "authorized run must replace the Plex library");
  assert.equal(txTouching("jellyfinLibraryItem").length, 1, "authorized run must replace the Jellyfin library");
  assert.equal(tmdbCacheDeleteManyCalls.length, 4, "the tail purge is four passes: everything else now; ratings, :details and the calendar feed's date blobs each on their own grace");
  // A CRON_SECRET run has no session to attribute — no LIBRARY_SYNC audit row.
  assert.equal(auditRows.length, 0);
});

test("an ADMIN cookie session authorizes + attributes the LIBRARY_SYNC audit row; a USER session is 403", async () => {
  configureBothServers();
  respond = bothServersRespond([550], [550]);
  seedRequest({ id: "req-a", tmdbId: 550, mediaType: "MOVIE", requestedBy: "orch-user-req", status: "PENDING" });

  const admin = await mintSession("ADMIN");
  const res = await POST(syncReq({
    headers: { cookie: `${COOKIE}=${admin.token}`, origin: "http://localhost:3000" }, // isCronAuthorized enforces same-origin for sessions
  }));
  assert.equal(res.status, 200);
  await settle();
  assert.equal(auditRows.length, 1, "an admin-triggered run must write the LIBRARY_SYNC audit row");
  assert.equal(auditRows[0].action, "LIBRARY_SYNC");
  assert.equal(auditRows[0].target, "sync:full");
  assert.equal(auditRows[0].userId, admin.userId);
  const details = JSON.parse(auditRows[0].details as string) as Record<string, number>;
  assert.equal(details.plexMarked, 1);
  assert.equal(details.jellyfinMarked, 1);
  assert.ok("durationMs" in details);

  // A plain USER session cannot drive the orchestrator.
  const user = await mintSession("USER");
  const denied = await POST(syncReq({ headers: { cookie: `${COOKIE}=${user.token}`, origin: "http://localhost:3000" } }));
  assert.equal(denied.status, 403);
  await settle();
  assert.equal(auditRows.length, 1, "the denied USER run must not add an audit row");
});

// ═══════════════════════════════════════════════════════════════════════════
// GUARDRAIL 13 — the orchestrator IGNORES the request body (always full replace)
// ═══════════════════════════════════════════════════════════════════════════

test("guardrail 13: a { recentOnly } / { full:false } / empty body never downgrades the FULL wholesale library replace", async () => {
  for (const body of [JSON.stringify({ recentOnly: true }), JSON.stringify({ full: false }), JSON.stringify({})]) {
    // per-body reset of the run recorders (stores stay; no requests seeded)
    fetchCalls.length = 0;
    transactions.length = 0;
    settings.clear();
    configureBothServers();
    respond = bothServersRespond([700], [700]);

    const res = await POST(syncReq({ headers: AS_CRON, body }));
    assert.equal(res.status, 200, `body ${body}: authorized full run`);
    await settle();

    const plexTx = txTouching("plexLibraryItem");
    const jfTx = txTouching("jellyfinLibraryItem");
    assert.equal(plexTx.length, 1, `body ${body}: exactly one Plex library transaction`);
    assert.equal(jfTx.length, 1, `body ${body}: exactly one Jellyfin library transaction`);

    // The FULL-replace signature. Both sources' deletes are scoped per-instance
    // (serverInstance: "" for the default/only configured server here) rather than
    // table-wide — multi-server support (Phase 1 Jellyfin, Phase 2 Plex) — but each
    // is still an UNCONDITIONAL delete of that instance's rows (no recency/date
    // filter), so recentOnly still can't have downgraded it to insert-only.
    const plexDeletes = plexTx[0].ops.filter((o) => o.model === "plexLibraryItem" && o.method === "deleteMany");
    const jfDeletes = jfTx[0].ops.filter((o) => o.model === "jellyfinLibraryItem" && o.method === "deleteMany");
    assert.deepEqual(
      plexDeletes.map((d) => d.args),
      [{ where: { serverInstance: "" } }],
      `guardrail 13: body ${body} must NOT downgrade to insert-only — the orchestrator ignores the body and always issues the unconditional (per-instance-scoped) Plex library replace`,
    );
    assert.deepEqual(
      jfDeletes.map((d) => d.args),
      [{ where: { serverInstance: "" } }],
      `guardrail 13: body ${body} must NOT downgrade to insert-only — the orchestrator ignores the body and always issues the unconditional (per-instance-scoped) Jellyfin library replace`,
    );
    // And it repopulates inside the SAME transaction (full-replace atomicity):
    // the staged swap's server-side INSERT ... SELECT, never a row payload.
    assert.ok(plexTx[0].ops.some((o) => o.model === "$executeRaw" && String(o.args).startsWith('INSERT INTO "PlexLibraryItem"')));
    assert.ok(jfTx[0].ops.some((o) => o.model === "$executeRaw" && String(o.args).startsWith('INSERT INTO "JellyfinLibraryItem"')));
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// GUARDRAIL 15 — the stillPending snapshot is taken ONCE and reused
// ═══════════════════════════════════════════════════════════════════════════

test("guardrail 15: the stillPending snapshot (status IN PENDING/APPROVED) is queried EXACTLY ONCE per run", async () => {
  configureBothServers();
  respond = bothServersRespond([100], [200]);
  seedRequest({ id: "req-plex", tmdbId: 100, mediaType: "MOVIE", requestedBy: "u-plex", status: "PENDING" });
  seedRequest({ id: "req-jf", tmdbId: 200, mediaType: "MOVIE", requestedBy: "u-jf", status: "PENDING" });

  await POST(syncReq({ headers: AS_CRON }));
  await settle();

  const stillPendingQueries = mediaRequestFindManyWheres.filter(
    (w) =>
      w?.status && typeof w.status === "object" && Array.isArray(w.status.in) &&
      w.status.in.length === 2 && w.status.in.includes("PENDING") && w.status.in.includes("APPROVED") &&
      !w.id, // the snapshot query is unscoped by id (freshRows re-fetch IS id-scoped)
  );
  assert.equal(
    stillPendingQueries.length,
    1,
    "guardrail 15: the shared stillPending snapshot must be taken ONCE and reused across both source passes — a per-source re-query would make this 2",
  );
});

test("guardrail 15: the single stillPending snapshot feeds BOTH the Plex and Jellyfin marking passes", async () => {
  configureBothServers();
  respond = bothServersRespond([100], [200]); // disjoint: 100 only in Plex, 200 only in Jellyfin
  seedRequest({ id: "req-plex", tmdbId: 100, mediaType: "MOVIE", requestedBy: "u-plex", status: "PENDING" });
  seedRequest({ id: "req-jf", tmdbId: 200, mediaType: "MOVIE", requestedBy: "u-jf", status: "PENDING" });

  const res = await POST(syncReq({ headers: AS_CRON }));
  const b = await bodyOf(res);
  await settle();

  // Each source marked ITS request from the one shared snapshot.
  assert.equal(b.plexMarked, 1, "guardrail 15: the Plex pass marked its request off the shared snapshot");
  assert.equal(b.jellyfinMarked, 1, "guardrail 15: the Jellyfin pass marked its request off the SAME shared snapshot");
  assert.equal(requests.get("req-plex")?.status, "AVAILABLE");
  assert.equal(requests.get("req-jf")?.status, "AVAILABLE");
});

// ═══════════════════════════════════════════════════════════════════════════
// GUARDRAIL 14 — one request in BOTH libraries notifies EXACTLY ONCE (the CAS)
// ═══════════════════════════════════════════════════════════════════════════

test("guardrail 14: a request present in BOTH Plex and Jellyfin fires the 'now available' notification EXACTLY ONCE", async () => {
  configureBothServers();
  respond = bothServersRespond([550], [550]); // SAME tmdb in both libraries
  seedRequest({ id: "req-shared", tmdbId: 550, mediaType: "MOVIE", requestedBy: "u-shared", status: "PENDING" });

  const res = await POST(syncReq({ headers: AS_CRON }));
  const b = await bodyOf(res);
  await settle();

  // Both passes matched the request (toMark.length each) …
  assert.equal(b.plexMarked, 1);
  assert.equal(b.jellyfinMarked, 1);

  // … but the notifiedAvailable CAS designated it a winner ONCE — the Jellyfin
  // pass re-reads notifiedAvailable=true and routes it to the non-notifying path.
  const winsForShared = casCalls.filter((c) => c.winners.includes("req-shared")).length;
  assert.equal(
    winsForShared,
    1,
    "guardrail 14: the notifiedAvailable CAS must claim the shared request as a winner EXACTLY ONCE across the Plex + Jellyfin passes",
  );

  // The in-app inbox fan-out (unconditional; the observable of the notify fan-out)
  // received the winner exactly once — no duplicate 'now available' notification.
  const sharedNotifies = notifiedTmdbIds().filter((id) => id === 550).length;
  assert.equal(
    sharedNotifies,
    1,
    "guardrail 14: exactly one 'now available' notification must reach the fan-out for a title present in both libraries",
  );
  assert.equal(requests.get("req-shared")?.notifiedAvailable, true);
});

test("guardrail 14: notifiedAvailable is flipped ONLY by the claim CAS (UPDATE … RETURNING), never a plain updateMany", async () => {
  configureBothServers();
  respond = bothServersRespond([550], [550]);
  seedRequest({ id: "req-shared", tmdbId: 550, mediaType: "MOVIE", requestedBy: "u-shared", status: "PENDING" });

  await POST(syncReq({ headers: AS_CRON }));
  await settle();

  // The winner claim ran in markAvailable mode (status flip + PENDING/APPROVED guard).
  assert.ok(
    casCalls.some((c) => c.mode === "markAvailable" && c.winners.includes("req-shared")),
    "guardrail 14: the AVAILABLE transition must go through the markAvailable CAS",
  );
  // No plain updateMany may ever set notifiedAvailable — that would bypass the
  // exactly-once compare-and-swap.
  const sneaky = mediaRequestUpdateManyCalls.filter((c) => "notifiedAvailable" in (c.data ?? {}));
  assert.deepEqual(
    sneaky,
    [],
    "guardrail 14: notifiedAvailable must never be written by a plain mediaRequest.updateMany — only the CAS may flip it",
  );
});

// ═══════════════════════════════════════════════════════════════════════════
// A DEACTIVATED requester — the TRANSITION's consequences still run; only the
// DELIVERY is withheld (guardrail 33 on top of guardrail 14)
// ═══════════════════════════════════════════════════════════════════════════
//
// claimAvailableNotifications returns TWO sets and the split is the whole point:
//   • `claimed`     — every row the CAS actually flipped to AVAILABLE.
//   • `deliverable` — `claimed` minus the rows whose requester's account is
//                     DISABLED. Account removal disables rather than scrubs, so a
//                     removed user keeps a live email address, a Discord link and
//                     push subscriptions; this is the single chokepoint that
//                     suppresses all four channels at once.
//
// Only the four DELIVERY channels may key off `deliverable`. Everything else is a
// consequence of the TRANSITION and must key off `claimed`, because the claim is
// BURNED on the way past — notifiedAvailable is now true and the row is AVAILABLE,
// which is terminal — so no later run will ever revisit it. Keying a transition
// consequence off `deliverable` therefore does not defer it, it drops it forever:
// the requester's stale "delete this" votes survive against a title that is
// available again (and the `deletionVoteNotified:` key stays set, blocking the
// next legitimate threshold notification), and the 90s pendingNotifyAt backstop
// stays armed on a row that has already gone AVAILABLE.
//
// Both requesters below ride the SAME run, the SAME marking pass and the SAME CAS
// call; the only difference between them is `deactivatedAt`. That makes the
// control inline — "nobody was notified" cannot pass vacuously here, because the
// active requester's notification has to appear in the very same array.

test("a DEACTIVATED requester's AVAILABLE transition still wipes stale deletion votes and disarms pendingNotifyAt — only the notification is withheld", async () => {
  configureBothServers();
  respond = bothServersRespond([550, 551], []); // both titles land in Plex
  usersById.set("u-disabled", { ...defaultUser("u-disabled"), deactivatedAt: new Date("2026-02-01T00:00:00.000Z") });
  usersById.set("u-active", defaultUser("u-active"));
  const armed = new Date("2026-02-02T00:00:00.000Z");
  seedRequest({ id: "req-disabled", tmdbId: 550, mediaType: "MOVIE", requestedBy: "u-disabled", status: "PENDING", pendingNotifyAt: armed });
  seedRequest({ id: "req-active", tmdbId: 551, mediaType: "MOVIE", requestedBy: "u-active", status: "PENDING", pendingNotifyAt: armed });
  // Both titles' threshold alerts had fired; neither had a library row, so the
  // flip is their arrival and every vote is spent.
  settings.set("deletionVoteNotified:550:MOVIE", "at:3");
  settings.set("deletionVoteNotified:551:MOVIE", "at:3");

  await POST(syncReq({ headers: AS_CRON }));
  await settle();

  // Precondition: BOTH rows genuinely transitioned in one markAvailable claim, so
  // both once-only claims are now burned.
  const claim = casCalls.find((c) => c.mode === "markAvailable");
  assert.ok(claim, "the library marking pass must have run its markAvailable claim");
  assert.deepEqual([...claim.winners].sort(), ["req-active", "req-disabled"]);
  for (const id of ["req-disabled", "req-active"]) {
    assert.equal(requests.get(id)?.status, "AVAILABLE", `${id} must have flipped to AVAILABLE`);
    assert.equal(requests.get(id)?.notifiedAvailable, true, `${id}'s once-only claim must be burned`);
  }

  // THE DEFECT THIS PINS. The vote wipe follows the CAS winners, so it covers the
  // disabled requester's tmdbId too. Keyed off `deliverable` it would carry 551
  // alone and 550's stale votes would outlive the re-add permanently.
  assert.deepEqual(
    deletionVoteDeleteWheres,
    [{ tmdbId: 550, mediaType: "MOVIE" }, { tmdbId: 551, mediaType: "MOVIE" }],
    "the deletion-vote wipe must follow `claimed`: a disabled requester's row went AVAILABLE too, " +
      "and its claim is already burned, so nothing later would ever clear its stale votes",
  );
  assert.deepEqual(
    settingDeleteManyWheres,
    [{ key: "deletionVoteNotified:550:MOVIE" }, { key: "deletionVoteNotified:551:MOVIE" }],
    "and so must the per-item deletionVoteNotified: re-arm key, for the same reason",
  );

  // The pendingNotifyAt disarm rides the claim statement itself, so it covers
  // every row the claim flipped — the disabled requester's included — and no
  // follow-up write exists to be keyed off the wrong set.
  assert.equal(claim.disarmsPending, true, "the markAvailable claim must itself clear pendingNotifyAt");
  for (const id of ["req-disabled", "req-active"]) {
    assert.equal(
      requests.get(id)?.pendingNotifyAt,
      null,
      `${id}: the 90s still-pending backstop must be disarmed on every row that went AVAILABLE`,
    );
  }
  assert.deepEqual(
    mediaRequestUpdateManyCalls.filter((c) => "pendingNotifyAt" in (c.data ?? {})),
    [],
    "the disarm is part of the claim, not a separate write",
  );

  // …and the half that must NOT happen. The active requester in the same run is
  // the control: without them this assertion would also pass on a run that
  // notified nobody at all.
  assert.deepEqual(
    notifiedUserIds(),
    ["u-active"],
    "guardrail 33: a disabled account keeps a live email address and push subscriptions, so the " +
      "delivery is suppressed even though the claim was burned",
  );
  assert.deepEqual(notifiedTmdbIds(), [551]);
});

// ═══════════════════════════════════════════════════════════════════════════
// Multi-server Jellyfin (Phase 1) — union-availability + per-instance scoping
// ═══════════════════════════════════════════════════════════════════════════
//
// A second, independently-configured Jellyfin server (media-instance-registry.ts's
// JSON registry + its own jellyfinRemoteUrl/jellyfinRemoteApiKey Settings — see
// media-instances.ts). Unlike the arr instance model, nothing routes a REQUEST
// to a specific Jellyfin server — availability is a union across every
// configured server of a type — so these tests pin that union directly,
// alongside the per-instance-scoped library write it's built on.
const JF_REMOTE_BASE = "http://10.77.0.3:8096";
const JF_REMOTE_ORIGIN = new URL(JF_REMOTE_BASE).origin;

function configureJellyfinMultiServer(): void {
  settings.set("jellyfinUrl", JF_BASE);
  settings.set("jellyfinApiKey", "jf-api-key-default");
  settings.set("jellyfinRemoteUrl", JF_REMOTE_BASE);
  settings.set("jellyfinRemoteApiKey", "jf-api-key-remote");
  settings.set("jellyfinInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
}

// Serves items only for the ONE library id it owns, keyed off the ParentId
// Jellyfin's client sends when a selection is active — so a server asked for
// another server's library id returns nothing, exactly as the real one would.
function jellyfinResponderInLibrary(libraryId: string, movieTmdbIds: number[]): (url: URL) => Response {
  return (url) => {
    if (url.pathname === "/Items" && url.searchParams.get("IncludeItemTypes") === "Movie") {
      const asked = url.searchParams.get("ParentId");
      const items = asked === null || asked === libraryId ? movieTmdbIds : [];
      return okJson({
        Items: items.map((id) => ({ Id: `jf-${id}`, Name: `Movie ${id}`, ProviderIds: { Tmdb: String(id) } })),
        TotalRecordCount: items.length,
      });
    }
    if (url.pathname === "/Items" && url.searchParams.get("IncludeItemTypes") === "Series") {
      return okJson({ Items: [], TotalRecordCount: 0 });
    }
    throw new Error(`unexpected Jellyfin fetch ${url.pathname}`);
  };
}

test("multi-server: each Jellyfin instance filters by ITS OWN library selection, not the default server's", async () => {
  // The Jellyfin half of the same bug. Library ids are GUIDs so they do not
  // collide the way Plex section keys do — the failure is quieter but just as
  // total: the named server is asked for a library id it has never heard of,
  // matches nothing, and its scoped full-replace wipes its rows.
  configureJellyfinMultiServer();
  settings.set("jellyfinLibraries", "lib-default");
  settings.set("jellyfinRemoteLibraries", "lib-remote");
  const defaultResponder = jellyfinResponderInLibrary("lib-default", [300]);
  const remoteResponder = jellyfinResponderInLibrary("lib-remote", [400]);
  respond = (url) => (url.origin === JF_REMOTE_ORIGIN ? remoteResponder(url) : defaultResponder(url));

  seedRequest({ id: "jf-default-only", tmdbId: 300, mediaType: "MOVIE", requestedBy: "u1", status: "PENDING" });
  seedRequest({ id: "jf-remote-only", tmdbId: 400, mediaType: "MOVIE", requestedBy: "u2", status: "PENDING" });

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  await settle();

  assert.equal(requests.get("jf-default-only")?.status, "AVAILABLE", "the default server's own selection still works");
  assert.equal(
    requests.get("jf-remote-only")?.status,
    "AVAILABLE",
    "the named server was asked for the DEFAULT server's library id, matched nothing, and contributed no availability",
  );
});

test("multi-server: a request is marked AVAILABLE via the UNION of two independently-configured Jellyfin instances' libraries", async () => {
  configureJellyfinMultiServer();
  // Disjoint libraries — no overlap — so a match can only come from the UNION,
  // never from either instance's map alone.
  const defaultResponder = jellyfinResponder([300]);
  const remoteResponder = jellyfinResponder([400]);
  respond = (url) => (url.origin === JF_REMOTE_ORIGIN ? remoteResponder(url) : defaultResponder(url));

  seedRequest({ id: "req-default-only", tmdbId: 300, mediaType: "MOVIE", requestedBy: "u1", status: "PENDING" });
  seedRequest({ id: "req-remote-only", tmdbId: 400, mediaType: "MOVIE", requestedBy: "u2", status: "PENDING" });

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  const b = await bodyOf(res);
  await settle();

  assert.equal(
    b.jellyfinMarked,
    2,
    "both requests matched the UNIONED jellyfin availability map — the downstream marking logic never changed, only how the map is populated",
  );
  assert.equal(requests.get("req-default-only")?.status, "AVAILABLE");
  assert.equal(
    requests.get("req-remote-only")?.status,
    "AVAILABLE",
    "a title that exists ONLY on the second, named instance is still marked available — proves the union, not just the default instance's library, backs the decision",
  );
});

test("multi-server: two configured Jellyfin instances each get their OWN serverInstance-scoped deleteMany + createMany — never each other's rows", async () => {
  configureJellyfinMultiServer();
  const defaultResponder = jellyfinResponder([300]);
  const remoteResponder = jellyfinResponder([400]);
  respond = (url) => (url.origin === JF_REMOTE_ORIGIN ? remoteResponder(url) : defaultResponder(url));

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  await settle();

  const jfTx = txTouching("jellyfinLibraryItem");
  assert.equal(jfTx.length, 1, "both instances' scoped writes land inside ONE shared transaction (one lock acquisition — mirrors the arr instance loop)");

  const deletes = jfTx[0].ops.filter((o) => o.model === "jellyfinLibraryItem" && o.method === "deleteMany");
  assert.equal(deletes.length, 2, "one scoped delete per configured instance — never a single unconditional wipe");
  assert.deepEqual(
    deletes.map((d) => (d.args as { where?: { serverInstance?: string } } | null)?.where?.serverInstance ?? null).sort(),
    ["", "remote"],
    "each delete is scoped to its OWN instance slug",
  );

  const creates = libraryStagingLoads.filter((l) => l.model === "jellyfinLibraryItemStaging");
  assert.equal(creates.length, 2, "one staged load per configured instance");
  for (const c of creates) {
    const rows = c.data as Array<{ serverInstance: string; tmdbId: number }>;
    assert.ok(rows.length > 0);
    assert.equal(
      new Set(rows.map((r) => r.serverInstance)).size,
      1,
      "every row within ONE instance's staged load carries that SAME instance's slug — never a mix",
    );
  }
  const allCreatedRows = creates.flatMap((c) => c.data as Array<{ serverInstance: string; tmdbId: number }>);
  assert.deepEqual(allCreatedRows.filter((r) => r.serverInstance === "").map((r) => r.tmdbId), [300], "the default instance's row carries ITS OWN library's tmdbId");
  assert.deepEqual(allCreatedRows.filter((r) => r.serverInstance === "remote").map((r) => r.tmdbId), [400], "the named instance's row carries ITS OWN library's tmdbId, never the default's");
});

// ═══════════════════════════════════════════════════════════════════════════
// Multi-server Plex (Phase 2) — union-availability + per-instance scoping
// ═══════════════════════════════════════════════════════════════════════════
//
// The Plex mirror of the Jellyfin block above: a second, independently-
// configured Plex server (media-instance-registry.ts's JSON registry + its own
// plexRemoteServerUrl/plexRemoteAdminToken Settings). Same contract — nothing
// routes a REQUEST to a specific Plex server; availability is a union across
// every configured server of a type, backed by a per-instance-scoped write.
const PLEX_REMOTE_BASE = "http://10.77.0.4:32400";
const PLEX_REMOTE_ORIGIN = new URL(PLEX_REMOTE_BASE).origin;

function configurePlexMultiServer(): void {
  settings.set("plexServerUrl", PLEX_BASE);
  settings.set("plexAdminToken", "plex-admin-token-default");
  settings.set("plexRemoteServerUrl", PLEX_REMOTE_BASE);
  settings.set("plexRemoteAdminToken", "plex-admin-token-remote");
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
}

// Like plexResponder but takes raw /all Metadata items, for fixtures that need
// full control of ratingKey/Guid shapes (the dedupe-scoping pin).
function plexItemsResponder(items: unknown[]): (url: URL) => Response {
  return (url) => {
    if (url.pathname === "/library/sections") {
      return okJson({ MediaContainer: { Directory: [{ key: "1", title: "Movies", type: "movie" }] } });
    }
    if (url.pathname === "/library/sections/1/all") {
      return okJson({ MediaContainer: { totalSize: items.length, Metadata: items } });
    }
    throw new Error(`unexpected Plex fetch ${url.pathname}`);
  };
}

test("multi-server: a request is marked AVAILABLE via the UNION of two independently-configured Plex instances' libraries", async () => {
  configurePlexMultiServer();
  // Disjoint libraries — no overlap — so a match can only come from the UNION,
  // never from either instance's map alone.
  const defaultResponder = plexResponder([300]);
  const remoteResponder = plexResponder([400]);
  respond = (url) => (url.origin === PLEX_REMOTE_ORIGIN ? remoteResponder(url) : defaultResponder(url));

  seedRequest({ id: "req-default-only", tmdbId: 300, mediaType: "MOVIE", requestedBy: "u1", status: "PENDING" });
  seedRequest({ id: "req-remote-only", tmdbId: 400, mediaType: "MOVIE", requestedBy: "u2", status: "PENDING" });

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  const b = await bodyOf(res);
  await settle();

  assert.equal(
    b.plexMarked,
    2,
    "both requests matched the UNIONED plex availability map — the downstream marking logic never changed, only how the map is populated",
  );
  assert.equal(requests.get("req-default-only")?.status, "AVAILABLE");
  assert.equal(
    requests.get("req-remote-only")?.status,
    "AVAILABLE",
    "a title that exists ONLY on the second, named instance is still marked available — proves the union, not just the default instance's library, backs the decision",
  );
});

// Like plexResponder but the section key is caller-chosen, so two servers can
// number their libraries differently — which is the real-world case, since a
// Plex section key is a small integer scoped to one server.
function plexResponderOnSection(sectionKey: string, movieTmdbIds: number[]): (url: URL) => Response {
  return (url) => {
    if (url.pathname === "/library/sections") {
      return okJson({ MediaContainer: { Directory: [{ key: sectionKey, title: "Movies", type: "movie" }] } });
    }
    if (url.pathname === `/library/sections/${sectionKey}/all`) {
      return okJson({
        MediaContainer: {
          totalSize: movieTmdbIds.length,
          Metadata: movieTmdbIds.map((id) => ({ ratingKey: `rk${id}`, type: "movie", title: `Movie ${id}`, Guid: [{ id: `tmdb://${id}` }] })),
        },
      });
    }
    throw new Error(`unexpected Plex fetch ${url.pathname}`);
  };
}

test("every library-selection lookup in the orchestrator is keyed by an INSTANCE, never a hardcoded default", () => {
  // Four sites read a selection: the Plex and Jellyfin library fetches, and the
  // Plex and Jellyfin TV-episode fetches. The behavioural tests below cover the
  // two library fetches; the episode ones feed TVEpisodeCache, whose per-instance
  // content this harness does not assert, so a revert there survived the suite.
  // Rather than leave half the fix unpinned, require all four to pass a slug —
  // a literal "" would re-apply one server's selection to every server, which is
  // the exact bug.
  const source = syncOrchestratorSource();
  const lookups = source.match(/librarySelections\.get\([^)]*\)/g) ?? [];
  assert.equal(lookups.length, 4, "expected exactly the four selection lookups");
  for (const l of lookups) {
    assert.doesNotMatch(l, /SettingKey\(\s*""/, `${l} pins the DEFAULT server's selection onto every instance`);
    assert.match(l, /SettingKey\((instance\.slug|slug)\s*,/, `${l} must key off the instance being synced`);
  }
});

test("multi-server: each Plex instance filters by ITS OWN library selection, not the default server's", async () => {
  // The bug this pins: one shared `plexLibraries` selection was applied to every
  // instance. Section keys are per-server, so the default's "1" names a
  // different library on the remote — the remote's real Movies section (7) was
  // excluded, it contributed nothing, and because each instance's write is a
  // scoped FULL REPLACE its rows were then replaced with nothing. Everything on
  // that server silently read as unavailable.
  configurePlexMultiServer();
  settings.set("plexLibraries", "1");        // the default server's Movies
  settings.set("plexRemoteLibraries", "7");  // the remote's Movies — a different key
  const defaultResponder = plexResponderOnSection("1", [300]);
  const remoteResponder = plexResponderOnSection("7", [400]);
  respond = (url) => (url.origin === PLEX_REMOTE_ORIGIN ? remoteResponder(url) : defaultResponder(url));

  seedRequest({ id: "req-default-only", tmdbId: 300, mediaType: "MOVIE", requestedBy: "u1", status: "PENDING" });
  seedRequest({ id: "req-remote-only", tmdbId: 400, mediaType: "MOVIE", requestedBy: "u2", status: "PENDING" });

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  await settle();

  assert.equal(requests.get("req-default-only")?.status, "AVAILABLE", "the default server's own selection still works");
  assert.equal(
    requests.get("req-remote-only")?.status,
    "AVAILABLE",
    "the named server was filtered by the DEFAULT server's section keys — its real library was excluded and it contributed nothing",
  );
});

test("multi-server: an instance with NO selection syncs all of its libraries rather than inheriting another server's", async () => {
  // A named instance has no selection until an admin makes one, and the safe
  // reading of "unset" is everything — not "whatever the default picked".
  configurePlexMultiServer();
  settings.set("plexLibraries", "1"); // default narrowed; remote left unset
  const defaultResponder = plexResponderOnSection("1", [300]);
  const remoteResponder = plexResponderOnSection("7", [400]);
  respond = (url) => (url.origin === PLEX_REMOTE_ORIGIN ? remoteResponder(url) : defaultResponder(url));

  seedRequest({ id: "req-remote-unset", tmdbId: 400, mediaType: "MOVIE", requestedBy: "u2", status: "PENDING" });

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  await settle();

  assert.equal(
    requests.get("req-remote-unset")?.status,
    "AVAILABLE",
    "an unset selection must mean ALL libraries on that server, not the default's keys",
  );
});

test("multi-server: two configured Plex instances each get their OWN serverInstance-scoped deleteMany + createMany — never each other's rows", async () => {
  configurePlexMultiServer();
  const defaultResponder = plexResponder([300]);
  const remoteResponder = plexResponder([400]);
  respond = (url) => (url.origin === PLEX_REMOTE_ORIGIN ? remoteResponder(url) : defaultResponder(url));

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  await settle();

  const plexTx = txTouching("plexLibraryItem");
  assert.equal(plexTx.length, 1, "both instances' scoped writes land inside ONE shared transaction (one lock acquisition — mirrors the Jellyfin arm)");

  const deletes = plexTx[0].ops.filter((o) => o.model === "plexLibraryItem" && o.method === "deleteMany");
  assert.equal(deletes.length, 2, "one scoped delete per configured instance — never a single unconditional wipe");
  assert.deepEqual(
    deletes.map((d) => (d.args as { where?: { serverInstance?: string } } | null)?.where?.serverInstance ?? null).sort(),
    ["", "remote"],
    "each delete is scoped to its OWN instance slug",
  );

  const creates = libraryStagingLoads.filter((l) => l.model === "plexLibraryItemStaging");
  assert.equal(creates.length, 2, "one staged load per configured instance");
  for (const c of creates) {
    const rows = c.data as Array<{ serverInstance: string; tmdbId: number }>;
    assert.ok(rows.length > 0);
    assert.equal(
      new Set(rows.map((r) => r.serverInstance)).size,
      1,
      "every row within ONE instance's staged load carries that SAME instance's slug — never a mix",
    );
  }
  const allCreatedRows = creates.flatMap((c) => c.data as Array<{ serverInstance: string; tmdbId: number }>);
  assert.deepEqual(allCreatedRows.filter((r) => r.serverInstance === "").map((r) => r.tmdbId), [300], "the default instance's row carries ITS OWN library's tmdbId");
  assert.deepEqual(allCreatedRows.filter((r) => r.serverInstance === "remote").map((r) => r.tmdbId), [400], "the named instance's row carries ITS OWN library's tmdbId, never the default's");
});

test("multi-server: the conflated-ratingKey dedupe is instance-scoped — the prior-mapping read carries serverInstance, and the SAME ratingKey on two servers is NOT conflation", async () => {
  configurePlexMultiServer();
  // Default instance: ONE item carrying TWO tmdb guids — genuine conflation
  // within that instance's batch (two rows share ratingKey "rk-shared").
  // Remote instance: a single item that happens to reuse the SAME ratingKey —
  // Plex ratingKeys are small server-local integers, so cross-instance equality
  // is routine and legitimate, never conflation.
  const defaultResponder = plexItemsResponder([
    { ratingKey: "rk-shared", type: "movie", title: "Conflated", Guid: [{ id: "tmdb://601" }, { id: "tmdb://602" }] },
  ]);
  const remoteResponder = plexItemsResponder([
    { ratingKey: "rk-shared", type: "movie", title: "Remote Movie", Guid: [{ id: "tmdb://400" }] },
  ]);
  respond = (url) => (url.origin === PLEX_REMOTE_ORIGIN ? remoteResponder(url) : defaultResponder(url));

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  await settle();

  // Exactly ONE prior-mapping lookup fired — for the default instance's conflated
  // MOVIE batch — and it is scoped to THAT instance. An unscoped read could import
  // the remote server's rk-shared→400 mapping and wrongly drop the default's rows.
  // Keyed on the ratingKey itself: keying it on the batch's candidate tmdbIds lost
  // the pin whenever the pinned title was absent from the fetch (see
  // tests/plex-dedupe.test.mts).
  assert.deepEqual(
    plexLibraryItemFindManyWheres,
    [{ mediaType: "MOVIE", serverInstance: "", plexRatingKey: { in: ["rk-shared"] } }],
    "the dedupe's conflated-ratingKey DB read must be scoped to the instance batch being deduped",
  );

  // Dedupe resolved WITHIN the default instance (no prior mapping ⇒ the
  // order-independent tiebreak), while the remote instance's same-ratingKey row
  // survived untouched.
  const plexTx = txTouching("plexLibraryItem");
  assert.equal(plexTx.length, 1);
  const allCreatedRows = stagedLibraryRows<{ serverInstance: string; tmdbId: number; plexRatingKey: string | null }>("plexLibraryItemStaging");
  assert.deepEqual(
    allCreatedRows.filter((r) => r.serverInstance === "").map((r) => r.tmdbId),
    [601],
    "conflation within one instance's batch keeps the first occurrence and drops the second",
  );
  assert.deepEqual(
    allCreatedRows.filter((r) => r.serverInstance === "remote").map((r) => r.tmdbId),
    [400],
    "a cross-instance ratingKey collision is legitimate — the remote row must NOT be deduped away",
  );
  assert.ok(allCreatedRows.every((r) => r.plexRatingKey === "rk-shared"));
});

// ═══════════════════════════════════════════════════════════════════════════
// Per-user media-server VISIBILITY grants — the AVAILABLE flip AND the
// notification are per-requester once an instance is `restricted`
// ═══════════════════════════════════════════════════════════════════════════
//
// Product contract: a request flips to AVAILABLE only when the title sits on a
// server THAT REQUESTER can see, and the notification follows the same gate. A
// requester who cannot see the only server holding the title keeps their request
// OPEN (PENDING/APPROVED) and un-notified, and gets the normal "now available"
// treatment later — when a copy lands somewhere they CAN see, or when the grant
// is issued.
//
// The gate is PRE-CAS by construction (a JS filter over the candidate array,
// before any id reaches claimAvailableNotificationWinners), which is what keeps
// guardrail 14 intact AND leaves the once-only claim UN-BURNED for a gated
// requester — the opposite of notify-available.ts's post-CAS deactivatedAt
// filter, which burns it deliberately.

// A restricted second Plex server: its library counts as availability only for
// users holding mediaServerGrants.plex.remote.view === true.
function configurePlexRestrictedRemote(): void {
  configurePlexMultiServer();
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote", restricted: true }]));
}
function configureJellyfinRestrictedRemote(): void {
  configureJellyfinMultiServer();
  settings.set("jellyfinInstances", JSON.stringify([{ slug: "remote", name: "Remote", restricted: true }]));
}
function seedUser(id: string, grants: unknown): void {
  usersById.set(id, { ...defaultUser(id), mediaServerGrants: grants });
}
// Pin a requester to one media server (the User.mediaServer preference).
//
// A per-test override rather than a changed default, deliberately. Every
// fixture user is mediaServer:null, which is what left the whole preference
// unexercised — but null is load-bearing for two existing pins: flipping the
// default to "jellyfin" breaks the guardrail-14 CAS pin (a shared row routed
// through the mark-only path is already AVAILABLE by the time the second
// source claims it, so the win happens in requireAvailable mode) and the
// grants read-count pin (a non-null preference leaves rows AVAILABLE with
// notifiedAvailable:false, so the trailing notify block issues a SECOND
// requester read). Changing the default would also quietly assert
// plex-preferred semantics across the whole file.
function pinUser(id: string, mediaServer: string | null): void {
  usersById.set(id, { ...defaultUser(id), mediaServer });
}
const GRANT_PLEX_REMOTE = { plex: { remote: { view: true } } };
const GRANT_JF_REMOTE = { jellyfin: { remote: { view: true } } };
function notifiedUserIds(): string[] {
  return notificationCreateManyData.map((d) => d.userId as string);
}
// The requester reads the marking/notify passes issue — identified by the
// `mediaServer` column, which no other user.findMany in the run selects
// (claimAvailableNotificationWinners' disabled-check and the email-pref fetch
// select different shapes).
function requesterReads(): Array<{ where?: Record<string, unknown>; select?: Record<string, unknown> }> {
  return userFindManyCalls.filter((c) => c.select?.mediaServer === true);
}

test("grants: a requester GRANTED the only instance holding the title flips to AVAILABLE and is notified", async () => {
  configurePlexRestrictedRemote();
  // The title exists ONLY on the restricted "remote" server; the default server's
  // library is empty, so nothing but a grant can make this available.
  const defaultResponder = plexResponder([]);
  const remoteResponder = plexResponder([900]);
  respond = (url) => (url.origin === PLEX_REMOTE_ORIGIN ? remoteResponder(url) : defaultResponder(url));
  seedUser("u-granted", GRANT_PLEX_REMOTE);
  seedRequest({ id: "req-granted", tmdbId: 900, mediaType: "MOVIE", requestedBy: "u-granted", status: "PENDING" });

  const res = await POST(syncReq({ headers: AS_CRON }));
  const b = await bodyOf(res);
  await settle();

  assert.equal(b.plexMarked, 1, "the granted requester's request survives the visibility gate");
  assert.equal(requests.get("req-granted")?.status, "AVAILABLE");
  assert.equal(requests.get("req-granted")?.notifiedAvailable, true);
  assert.deepEqual(notifiedUserIds(), ["u-granted"], "exactly one 'now available' notification, to the granted requester");
});

test("grants: an UNGRANTED requester does NOT flip, is NOT notified, and their claim is left UN-BURNED", async () => {
  configurePlexRestrictedRemote();
  const defaultResponder = plexResponder([]);
  const remoteResponder = plexResponder([900]);
  respond = (url) => (url.origin === PLEX_REMOTE_ORIGIN ? remoteResponder(url) : defaultResponder(url));
  // Same title, same run, same restricted server — the ONLY difference is the grant.
  seedUser("u-granted", GRANT_PLEX_REMOTE);
  seedUser("u-ungranted", null);
  seedRequest({ id: "req-granted", tmdbId: 900, mediaType: "MOVIE", requestedBy: "u-granted", status: "PENDING" });
  seedRequest({ id: "req-ungranted", tmdbId: 900, mediaType: "MOVIE", requestedBy: "u-ungranted", status: "APPROVED" });

  const res = await POST(syncReq({ headers: AS_CRON }));
  const b = await bodyOf(res);
  await settle();

  assert.equal(b.plexMarked, 1, "only the granted requester's request is counted as marked");
  assert.equal(requests.get("req-granted")?.status, "AVAILABLE");
  assert.equal(
    requests.get("req-ungranted")?.status,
    "APPROVED",
    "the ungranted requester's request stays OPEN — availability is per-viewer, so an invisible server must not flip it",
  );
  assert.equal(
    requests.get("req-ungranted")?.notifiedAvailable,
    false,
    "the once-only claim must be left UN-BURNED so a later grant can still deliver the notification",
  );
  assert.deepEqual(notifiedUserIds(), ["u-granted"], "the ungranted requester receives no 'now available' notification");
});

test("grants: the gate is PRE-CAS — a gated request id NEVER reaches claimAvailableNotificationWinners", async () => {
  configurePlexRestrictedRemote();
  const defaultResponder = plexResponder([]);
  const remoteResponder = plexResponder([900]);
  respond = (url) => (url.origin === PLEX_REMOTE_ORIGIN ? remoteResponder(url) : defaultResponder(url));
  seedUser("u-granted", GRANT_PLEX_REMOTE);
  seedUser("u-ungranted", null);
  seedRequest({ id: "req-granted", tmdbId: 900, mediaType: "MOVIE", requestedBy: "u-granted", status: "PENDING" });
  seedRequest({ id: "req-ungranted", tmdbId: 900, mediaType: "MOVIE", requestedBy: "u-ungranted", status: "PENDING" });

  await POST(syncReq({ headers: AS_CRON }));
  await settle();

  // Structural: the filter runs on the materialised candidate array BEFORE the
  // UPDATE … RETURNING. A post-CAS filter would still suppress the notification
  // but would BURN notifiedAvailable (and flip status), permanently stranding the
  // requester even after a grant — so assert on the CAS inputs, not just outputs.
  assert.ok(casCalls.length > 0, "the granted requester's claim did run (otherwise this pin proves nothing)");
  const casSawGated = casCalls.filter((c) => c.ids.includes("req-ungranted"));
  assert.deepEqual(
    casSawGated,
    [],
    "the visibility gate must be applied BEFORE the CAS — a gated id must never appear in an UPDATE … RETURNING candidate list",
  );
  assert.ok(
    casCalls.some((c) => c.ids.includes("req-granted")),
    "the un-gated requester's id still reaches the CAS unchanged (guardrail 14's exactly-once mechanism is untouched)",
  );
  // No plain updateMany may flip the gated row either (the toMarkOnly / already-
  // notified branches must be gated too, not just the notifying one).
  const flippedGated = mediaRequestUpdateManyCalls.filter(
    (c) => c.where?.id?.in?.includes("req-ungranted") && (c.data ?? {}).status === "AVAILABLE",
  );
  assert.deepEqual(flippedGated, [], "no non-CAS write may flip a gated request to AVAILABLE either");
});

test("grants RECOVERY: the NEXT run flips + notifies once the grant is issued", async () => {
  configurePlexRestrictedRemote();
  const defaultResponder = plexResponder([]);
  const remoteResponder = plexResponder([900]);
  respond = (url) => (url.origin === PLEX_REMOTE_ORIGIN ? remoteResponder(url) : defaultResponder(url));
  seedUser("u-late", null);
  seedRequest({ id: "req-late", tmdbId: 900, mediaType: "MOVIE", requestedBy: "u-late", status: "PENDING" });

  await POST(syncReq({ headers: AS_CRON }));
  await settle();
  assert.equal(requests.get("req-late")?.status, "PENDING", "run 1: no grant, no flip");
  assert.deepEqual(notifiedUserIds(), [], "run 1: no notification");

  // The admin issues the grant; nothing else about the run changes.
  seedUser("u-late", GRANT_PLEX_REMOTE);
  notificationCreateManyData.length = 0;
  await POST(syncReq({ headers: AS_CRON }));
  await settle();

  assert.equal(requests.get("req-late")?.status, "AVAILABLE", "run 2: the grant makes the same library the requester's own");
  assert.equal(requests.get("req-late")?.notifiedAvailable, true);
  assert.deepEqual(
    notifiedUserIds(),
    ["u-late"],
    "run 2 delivers the 'now available' notification — proof run 1 left the once-only claim un-burned",
  );
});

test("grants RECOVERY: the NEXT run flips + notifies once a copy lands on a VISIBLE instance (no grant needed)", async () => {
  configurePlexRestrictedRemote();
  const emptyDefault = plexResponder([]);
  const remoteResponder = plexResponder([900]);
  respond = (url) => (url.origin === PLEX_REMOTE_ORIGIN ? remoteResponder(url) : emptyDefault(url));
  seedUser("u-ungranted", null);
  seedRequest({ id: "req-copy", tmdbId: 900, mediaType: "MOVIE", requestedBy: "u-ungranted", status: "PENDING" });

  await POST(syncReq({ headers: AS_CRON }));
  await settle();
  assert.equal(requests.get("req-copy")?.status, "PENDING", "run 1: only the invisible server holds it");

  // The title is now on the DEFAULT server too — visible to everyone by
  // construction (defaultInstanceConfig hard-codes restricted:false).
  const stockedDefault = plexResponder([900]);
  respond = (url) => (url.origin === PLEX_REMOTE_ORIGIN ? remoteResponder(url) : stockedDefault(url));
  notificationCreateManyData.length = 0;
  await POST(syncReq({ headers: AS_CRON }));
  await settle();

  assert.equal(requests.get("req-copy")?.status, "AVAILABLE");
  assert.deepEqual(notifiedUserIds(), ["u-ungranted"], "a copy on a visible server delivers the notification with no grant at all");
});

test("grants: the Jellyfin arm carries its OWN per-instance presence map (not the Plex one, not the union)", async () => {
  configureJellyfinRestrictedRemote();
  const defaultResponder = jellyfinResponder([]);
  const remoteResponder = jellyfinResponder([900]);
  respond = (url) => (url.origin === JF_REMOTE_ORIGIN ? remoteResponder(url) : defaultResponder(url));
  seedUser("u-granted", GRANT_JF_REMOTE);
  seedUser("u-ungranted", null);
  // A plex-shaped grant must NOT unlock a jellyfin instance of the same slug —
  // the grant map is keyed by service (see permissions.ts's two-level shape).
  seedUser("u-wrong-service", GRANT_PLEX_REMOTE);
  seedRequest({ id: "req-jf-granted", tmdbId: 900, mediaType: "MOVIE", requestedBy: "u-granted", status: "PENDING" });
  seedRequest({ id: "req-jf-ungranted", tmdbId: 900, mediaType: "MOVIE", requestedBy: "u-ungranted", status: "PENDING" });
  seedRequest({ id: "req-jf-wrong", tmdbId: 900, mediaType: "MOVIE", requestedBy: "u-wrong-service", status: "PENDING" });

  const res = await POST(syncReq({ headers: AS_CRON }));
  const b = await bodyOf(res);
  await settle();

  assert.equal(b.jellyfinMarked, 1);
  assert.equal(requests.get("req-jf-granted")?.status, "AVAILABLE");
  assert.equal(requests.get("req-jf-ungranted")?.status, "PENDING");
  assert.equal(requests.get("req-jf-wrong")?.status, "PENDING", "a plex grant on the same slug must not unlock the jellyfin instance");
  assert.deepEqual(notifiedUserIds(), ["u-granted"]);
});

test("grants: the AVAILABLE-but-unnotified fallback notify is per-viewer too", async () => {
  // The end-of-run fallback (status=AVAILABLE, notifiedAvailable=false) is a
  // SECOND, independent notify gate — rows reach it via the webhook flip or the
  // non-notifying toMarkOnly path, never via markLibraryRequests' claim. Seeded
  // directly here because that is exactly the state those paths leave behind.
  configurePlexRestrictedRemote();
  const defaultResponder = plexResponder([]);
  const remoteResponder = plexResponder([900]);
  respond = (url) => (url.origin === PLEX_REMOTE_ORIGIN ? remoteResponder(url) : defaultResponder(url));
  seedUser("u-granted", GRANT_PLEX_REMOTE);
  seedUser("u-ungranted", null);
  seedRequest({ id: "av-granted", tmdbId: 900, mediaType: "MOVIE", requestedBy: "u-granted", status: "AVAILABLE", notifiedAvailable: false });
  seedRequest({ id: "av-ungranted", tmdbId: 900, mediaType: "MOVIE", requestedBy: "u-ungranted", status: "AVAILABLE", notifiedAvailable: false });

  await POST(syncReq({ headers: AS_CRON }));
  await settle();

  assert.equal(requests.get("av-granted")?.notifiedAvailable, true, "the granted viewer's fallback notify fires");
  assert.equal(
    requests.get("av-ungranted")?.notifiedAvailable,
    false,
    "the ungranted viewer is not notified off a server they cannot see — and their claim stays un-burned",
  );
  assert.deepEqual(notifiedUserIds(), ["u-granted"]);
  assert.deepEqual(
    casCalls.filter((c) => c.ids.includes("av-ungranted")),
    [],
    "the fallback's grants filter is pre-CAS as well — a gated id never enters the claim",
  );
});

test("grants: with NO restricted instance configured the run is byte-identical — every requester flips, notifies, and the requester read count is unchanged", async () => {
  // Same two-instance topology and the same title-on-the-named-server-only
  // fixture as the gated tests above; the ONLY difference is restricted:false.
  configurePlexMultiServer(); // registry entry carries no `restricted` field ⇒ open
  const defaultResponder = plexResponder([]);
  const remoteResponder = plexResponder([900]);
  respond = (url) => (url.origin === PLEX_REMOTE_ORIGIN ? remoteResponder(url) : defaultResponder(url));
  seedUser("u-a", null);
  seedUser("u-b", null);
  seedRequest({ id: "req-a", tmdbId: 900, mediaType: "MOVIE", requestedBy: "u-a", status: "PENDING" });
  seedRequest({ id: "req-b", tmdbId: 900, mediaType: "MOVIE", requestedBy: "u-b", status: "PENDING" });

  const res = await POST(syncReq({ headers: AS_CRON }));
  const b = await bodyOf(res);
  await settle();

  assert.equal(b.plexMarked, 2, "no instance is restricted ⇒ the union IS the per-user answer ⇒ both requests mark");
  assert.equal(requests.get("req-a")?.status, "AVAILABLE");
  assert.equal(requests.get("req-b")?.status, "AVAILABLE");
  assert.deepEqual(notifiedUserIds().sort(), ["u-a", "u-b"], "both requesters are notified, exactly as before grants existed");
  // The gate must cost NO extra round-trip: the grant columns ride the requester
  // read the marking pass already issued (one per source pass that has work).
  assert.equal(
    requesterReads().length,
    1,
    "exactly one requester read for the one marking pass with candidates — the grants columns are extra COLUMNS, never an extra query",
  );
  assert.deepEqual(
    requesterReads()[0].select,
    { id: true, mediaServer: true, role: true, permissions: true, mediaServerGrants: true },
    "the requester read carries the grant columns alongside the pre-existing mediaServer preference column — `role` included because the gate must resolve effectivePermissions, never the raw column",
  );
});

test("grants: a legacy ADMIN row (role=ADMIN, permissions=0) is gated by its ROLE, not its unseeded permissions column", async () => {
  // `User.permissions` is @default(0) and only seeded by a MANUAL one-shot
  // script, so an upgraded deployment really can hold role="ADMIN" with
  // permissions=0 — every read path handles it via effectivePermissions. If the
  // sync gate passed the raw column instead, the ADMIN short-circuit would miss
  // HERE and only here: the badge would read "available" while the operator's
  // own request stayed PENDING forever, with nothing surfacing the strand.
  configurePlexRestrictedRemote();
  respond = (url) => (url.origin === PLEX_REMOTE_ORIGIN ? plexResponder([700])(url) : plexResponder([])(url));
  // Note defaultUser() already carries permissions: 0n — the unseeded state IS
  // this harness's default, which is precisely why an ADMIN-role fixture is the
  // one that exposes a raw-column read.
  usersById.set("u-legacy-admin", { ...defaultUser("u-legacy-admin"), role: "ADMIN" });
  seedRequest({ id: "req-legacy-admin", tmdbId: 700, mediaType: "MOVIE", requestedBy: "u-legacy-admin", status: "PENDING" });

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  await settle();

  assert.equal(
    requests.get("req-legacy-admin")?.status,
    "AVAILABLE",
    "an ADMIN sees every instance regardless of grants — resolved from role, since the permissions column was never seeded",
  );
  assert.deepEqual(notifiedUserIds(), ["u-legacy-admin"]);
});

test("grants: requester reads stay BATCHED and constant — never one per requester", async () => {
  // The property is guardrail 31's: no per-requester round-trip. Enforced mode issues a
  // fixed, small number of BATCHED reads — one for the demote pass (which decides per
  // requester whether a title is on a server they can see) and one at the candidate
  // scope for the marking pass, reused for its mediaServer split. What must never
  // happen is the count scaling with the number of requesters, which is what the
  // assertion below actually pins.
  configurePlexRestrictedRemote();
  const defaultResponder = plexResponder([]);
  const remoteResponder = plexResponder([900]);
  respond = (url) => (url.origin === PLEX_REMOTE_ORIGIN ? remoteResponder(url) : defaultResponder(url));
  // SEVERAL distinct requesters: with one, a per-requester round-trip would be
  // indistinguishable from a batched read, so the count alone would prove nothing.
  const statuses = ["PENDING", "APPROVED", "AVAILABLE"] as const;
  for (let i = 0; i < 12; i++) {
    const u = `u-${i}`;
    seedUser(u, GRANT_PLEX_REMOTE);
    seedRequest({ id: `req-${i}`, tmdbId: 900, mediaType: "MOVIE", requestedBy: u, status: statuses[i % 3] });
  }

  await POST(syncReq({ headers: AS_CRON }));
  await settle();

  // 12 distinct requesters. The reads are bounded by the number of PASSES (the demote,
  // plus one candidate-scope load per marking source, reused for that source's
  // mediaServer split) — never by how many requesters there are. A per-requester
  // round-trip would be at least 12.
  const reads = requesterReads().length;
  assert.ok(reads <= 3, `12 requesters must not mean 12 reads — expected at most 3 batched, got ${reads}`);
});

test("multi-server PARTIAL failure: one instance's library fetch failing preserves its rows, suppresses the success stamp, and vetoes the whole-table episode rewrite", async () => {
  configurePlexMultiServer();
  // The named instance is down; the default is healthy. Every safeguard must
  // treat this run's union as an INCOMPLETE picture.
  const defaultResponder = plexResponder([300]);
  // 404 not 500 — a 5xx sleeps through the Plex page walk's real retry backoff
  // (see the isolation test above).
  respond = (url) => (url.origin === PLEX_REMOTE_ORIGIN ? new Response("gone", { status: 404 }) : defaultResponder(url));

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  const b = await bodyOf(res);
  await settle();

  // (a) Only the healthy instance's scoped delete+rewrite ran — the failed
  // instance never entered `writable`, so its existing library rows survive
  // the run untouched (guardrail 13 per instance).
  const plexTx = txTouching("plexLibraryItem");
  assert.equal(plexTx.length, 1);
  const deletes = plexTx[0].ops.filter((o) => o.model === "plexLibraryItem" && o.method === "deleteMany");
  assert.deepEqual(
    deletes.map((d) => (d.args as { where?: { serverInstance?: string } } | null)?.where?.serverInstance ?? null),
    [""],
    "only the healthy (default) instance is deleted+rewritten; the down instance's rows must survive its outage",
  );

  // (b) THE load-bearing pin: the whole-table TVEpisodeCache rewrite must NOT
  // run on an incomplete union. TVEpisodeCache has no serverInstance column, so
  // a rewrite here would deleteMany({source:"plex"}) — wiping the DOWN server's
  // episode rows — and reinsert only the healthy server's. The gate's
  // `writable.length === fetched.length` term is what this asserts: an instance
  // whose LIBRARY fetch failed never got an episode fetch at all, which the
  // episode loop's own allEpisodesFetched flag cannot see.
  assert.equal(
    txTouching("tVEpisodeCache").length,
    0,
    "a library-fetch failure on ANY instance must veto the all-or-nothing episode rewrite",
  );

  // (c) The run is not stamped clean and the source is reported degraded —
  // plexSyncSucceeded requires EVERY configured instance's fetch to succeed.
  assert.ok(
    !settingUpserts.some((u) => u.key === "lastPlexSyncSucceededAt"),
    "a partial run must not stamp lastPlexSyncSucceededAt",
  );
  assert.deepEqual(b.failedSources, ["plex"]);
});

test("an EMPTY Plex answer for an instance that holds stored rows is held back — rows survive, no success stamp, source reported degraded", async () => {
  configureBothServers();
  preservedRowSlugs.plexLibraryItem.add(""); // the default instance already has library rows
  respond = bothServersRespond([], [550]); // Plex answers 200 with zero titles (stale selection / mid-scan)

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  const b = await bodyOf(res);
  await settle();

  assert.equal(
    txTouching("plexLibraryItem").length,
    0,
    "an empty answer must not run the scoped delete+rewrite that would wipe the instance's rows",
  );
  assert.equal(
    txTouching("tVEpisodeCache").filter((t) => t.ops.some((o) => o.method === "deleteMany" && JSON.stringify(o.args).includes('"plex"'))).length,
    0,
    "the Plex episode rewrite is vetoed while an instance is held back",
  );
  assert.ok(
    !settingUpserts.some((u) => u.key === "lastPlexSyncSucceededAt"),
    "an empty answer must not stamp lastPlexSyncSucceededAt",
  );
  assert.ok((b.failedSources as string[]).includes("plex"), "the Plex source is reported degraded");
  assert.ok(warns.some((w) => w.includes("returned no movies or shows")), "the hold-back is warned once");
});

// The Jellyfin twin of the Plex hold: Jellyfin answers 200 with no titles for a selected
// library that was recreated under a new id, or while it is mid-scan.
function jellyfinWithFolders(movieTmdbIds: number[], folders: Array<{ Id: string; Name: string; CollectionType?: string }>): (url: URL) => Response {
  const items = jellyfinResponder(movieTmdbIds);
  return (url) => (url.pathname === "/Library/MediaFolders" ? okJson({ Items: folders }) : items(url));
}

test("an EMPTY Jellyfin answer for an instance that holds stored rows is held back — rows survive, no success stamp, source reported degraded", async () => {
  configureBothServers();
  preservedRowSlugs.jellyfinLibraryItem.add("");
  const plex = plexResponder([300]);
  const jf = jellyfinWithFolders([], [{ Id: "m1", Name: "Movies", CollectionType: "movies" }]);
  respond = (url) => (url.origin === JF_BASE ? jf(url) : plex(url));

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  const b = await bodyOf(res);
  await settle();

  assert.equal(
    txTouching("jellyfinLibraryItem").length,
    0,
    "an empty answer must not run the scoped delete+rewrite that would wipe the instance's rows",
  );
  assert.equal(
    txTouching("tVEpisodeCache").filter((t) => t.ops.some((o) => o.method === "deleteMany" && JSON.stringify(o.args).includes('"jellyfin"'))).length,
    0,
    "the Jellyfin episode rewrite is vetoed while an instance is held back",
  );
  assert.ok(!settingUpserts.some((u) => u.key === "lastJellyfinSyncSucceededAt"), "no success stamp");
  assert.ok((b.failedSources as string[]).includes("jellyfin"), "the Jellyfin source is reported degraded");
  assert.ok(warns.some((w) => w.includes('Jellyfin instance "') && w.includes("keeping")), "the hold-back is warned");
});

test("Jellyfin: a type that comes back empty while a MIXED (untyped) library could hold it is held back — the guard sees every library, not the picker's list", async () => {
  // No library selection, TV rows stored, the shows come back empty and the
  // only libraries are a movie library and a mixed one. A mixed library holds
  // either type, so the empty TV answer is not trusted. The picker's list
  // (movies/tvshows only) hid the mixed library and the TV rows were wiped.
  configureBothServers();
  preservedRowSlugs.jellyfinLibraryItem.add("");
  const plex = plexResponder([300]);
  const jf = jellyfinWithFolders([550], [
    { Id: "m1", Name: "Movies", CollectionType: "movies" },
    { Id: "x1", Name: "Everything" },
    { Id: "mu", Name: "Music", CollectionType: "music" },
  ]);
  respond = (url) => (url.origin === JF_BASE ? jf(url) : plex(url));

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  const b = await bodyOf(res);
  await settle();
  assert.equal(txTouching("jellyfinLibraryItem").length, 0, "the TV rows are not replaced by an empty answer");
  assert.ok((b.failedSources as string[]).includes("jellyfin"));
});

test("Jellyfin: a music library is not a place shows could be — an empty TV answer beside only movie and music libraries still syncs", async () => {
  configureBothServers();
  preservedRowSlugs.jellyfinLibraryItem.add("");
  const plex = plexResponder([300]);
  const jf = jellyfinWithFolders([550], [
    { Id: "m1", Name: "Movies", CollectionType: "movies" },
    { Id: "mu", Name: "Music", CollectionType: "music" },
  ]);
  respond = (url) => (url.origin === JF_BASE ? jf(url) : plex(url));

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  await settle();
  assert.equal(txTouching("jellyfinLibraryItem").length, 1, "no library could hold shows, so the replace runs");
});

test("an EMPTY Jellyfin answer for an instance with NO stored rows still proceeds", async () => {
  configureBothServers();
  const plex = plexResponder([300]);
  const jf = jellyfinWithFolders([], []);
  respond = (url) => (url.origin === JF_BASE ? jf(url) : plex(url));

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  await settle();

  assert.equal(txTouching("jellyfinLibraryItem").length, 1, "nothing to protect, so the (empty) replace runs as before");
});

test("an EMPTY Plex answer for an instance with NO stored rows still proceeds — a genuinely new or empty server is not blocked", async () => {
  configureBothServers();
  respond = bothServersRespond([], [550]);

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  await settle();

  assert.equal(txTouching("plexLibraryItem").length, 1, "nothing to protect, so the (empty) replace runs as before");
});

test("a Plex listing that ends before the server's own count is a failed fetch — rows and episode cache kept, no success stamp", async () => {
  configureBothServers();
  const both = bothServersRespond([550, 551], [550]);
  respond = (url) => {
    if (url.origin !== PLEX_ORIGIN || url.pathname !== "/library/sections/1/all") return both(url);
    // Two titles, then an empty page, while the server counts five.
    const first = url.searchParams.get("X-Plex-Container-Start") === "0";
    return okJson({
      MediaContainer: {
        totalSize: 5,
        Metadata: first
          ? [550, 551].map((id) => ({ ratingKey: `rk${id}`, type: "movie", title: `Movie ${id}`, Guid: [{ id: `tmdb://${id}` }] }))
          : [],
      },
    });
  };

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  const b = await bodyOf(res);
  await settle();

  assert.equal(txTouching("plexLibraryItem").length, 0, "a short listing must not replace the instance's rows");
  assert.equal(
    txTouching("tVEpisodeCache").filter((t) => t.ops.some((o) => o.method === "deleteMany" && JSON.stringify(o.args).includes('"plex"'))).length,
    0,
    "the Plex episode rewrite is vetoed too",
  );
  assert.ok(!settingUpserts.some((u) => u.key === "lastPlexSyncSucceededAt"));
  assert.ok((b.failedSources as string[]).includes("plex"));
});

// A legacy-agent movie (imdb:// guid, no tmdb id) beside a modern one. This
// suite stubs no TmdbCache read, so the lookup fails and resolution is incomplete.
function plexWithLegacyMovie(): (url: URL) => Response {
  const modern = plexResponder([550]);
  return (url) => {
    if (url.pathname !== "/library/sections/1/all") return modern(url);
    return okJson({
      MediaContainer: {
        totalSize: 2,
        Metadata: [
          { ratingKey: "rk550", type: "movie", title: "Movie 550", Guid: [{ id: "tmdb://550" }] },
          { ratingKey: "rk-old", type: "movie", title: "Old Agent", guid: "com.plexapp.agents.imdb://tt0133093?lang=en" },
        ],
      },
    });
  };
}

test("legacy-agent lookups that did not answer hold a Plex instance whose stored rows depend on them", async () => {
  configureBothServers();
  preservedRowSlugs.plexLibraryItem.add(""); // the title resolved on an earlier run and holds a row
  const plex = plexWithLegacyMovie();
  const both = bothServersRespond([], [550]);
  respond = (url) => (url.origin === PLEX_ORIGIN ? plex(url) : both(url));

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  const b = await bodyOf(res);
  await settle();

  assert.equal(txTouching("plexLibraryItem").length, 0, "the replace would delete the legacy title's stored row");
  assert.ok(!settingUpserts.some((u) => u.key === "lastPlexSyncSucceededAt"));
  assert.ok((b.failedSources as string[]).includes("plex"));
});

test("legacy-agent lookups that did not answer do NOT hold an instance with no stored row to lose", async () => {
  configureBothServers();
  const plex = plexWithLegacyMovie();
  const both = bothServersRespond([], [550]);
  respond = (url) => (url.origin === PLEX_ORIGIN ? plex(url) : both(url));

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  await settle();

  assert.equal(txTouching("plexLibraryItem").length, 1, "a never-resolved legacy item stays invisible; the sync still writes");
});

// Plex with an explicit section list; each listed key answers its own titles
// (movies as tmdb-guid movie rows, an empty list for a show section).
function plexSectionsResponder(
  sections: Array<{ key: string; type: "movie" | "show" }>,
  moviesByKey: Record<string, number[]>,
): (url: URL) => Response {
  return (url) => {
    if (url.pathname === "/library/sections") {
      return okJson({ MediaContainer: { Directory: sections.map((s) => ({ key: s.key, title: `Lib ${s.key}`, type: s.type })) } });
    }
    const m = /^\/library\/sections\/(\w+)\/all$/.exec(url.pathname);
    if (m && sections.some((s) => s.key === m[1])) {
      const ids = moviesByKey[m[1]] ?? [];
      return okJson({
        MediaContainer: {
          totalSize: ids.length,
          Metadata: ids.map((id) => ({ ratingKey: `rk${id}`, type: "movie", title: `Movie ${id}`, Guid: [{ id: `tmdb://${id}` }] })),
        },
      });
    }
    throw new Error(`unexpected Plex fetch ${url.pathname}`);
  };
}

test("a selected Plex library that is no longer on the server (recreated under a new key) holds the instance back — the TV rows are not wiped", async () => {
  // The admin recreated the TV library: it was section 2, Plex now calls it 3,
  // and the saved selection still says "1,2". Movies still come back, TV comes
  // back empty with no error — the old both-empty guard let this through and the
  // scoped replace deleted every TV row and the episode cache, hourly.
  configureBothServers();
  settings.set("plexLibraries", "1,2");
  preservedRowSlugs.plexLibraryItem.add("");
  const plex = plexSectionsResponder([{ key: "1", type: "movie" }, { key: "3", type: "show" }], { "1": [300] });
  const jf = jellyfinResponder([550]);
  respond = (url) => (url.origin === PLEX_ORIGIN ? plex(url) : jf(url));

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  const b = await bodyOf(res);
  await settle();

  assert.equal(txTouching("plexLibraryItem").length, 0, "a stale selection must not run the scoped delete+rewrite");
  assert.equal(
    txTouching("tVEpisodeCache").filter((t) => t.ops.some((o) => o.method === "deleteMany" && JSON.stringify(o.args).includes('"plex"'))).length,
    0,
    "the Plex episode rewrite is vetoed too",
  );
  assert.ok((b.failedSources as string[]).includes("plex"), "the Plex source is reported degraded");
  assert.ok(warns.some((w) => w.includes("no longer on the server") && w.includes("section 2")), "the warning names the missing section");
});

test("a selected Plex section of one type that answers EMPTY (mid-scan) holds the instance back while the other type still answers", async () => {
  configureBothServers();
  preservedRowSlugs.plexLibraryItem.add("");
  const plex = plexSectionsResponder([{ key: "1", type: "movie" }, { key: "2", type: "show" }], { "1": [300] });
  const jf = jellyfinResponder([550]);
  respond = (url) => (url.origin === PLEX_ORIGIN ? plex(url) : jf(url));

  const res = await POST(syncReq({ headers: AS_CRON }));
  const b = await bodyOf(res);
  await settle();

  assert.equal(txTouching("plexLibraryItem").length, 0, "an empty show section must not wipe the stored show rows");
  assert.ok((b.failedSources as string[]).includes("plex"));
  assert.ok(warns.some((w) => w.includes("returned no shows")));
});

test("DESELECTING a Plex library on purpose is not held — the instance is replaced without it", async () => {
  configureBothServers();
  settings.set("plexLibraries", "1"); // the show section 3 still exists but is no longer selected
  preservedRowSlugs.plexLibraryItem.add("");
  const plex = plexSectionsResponder([{ key: "1", type: "movie" }, { key: "3", type: "show" }], { "1": [300] });
  const jf = jellyfinResponder([550]);
  respond = (url) => (url.origin === PLEX_ORIGIN ? plex(url) : jf(url));

  const res = await POST(syncReq({ headers: AS_CRON }));
  const b = await bodyOf(res);
  await settle();

  assert.equal(txTouching("plexLibraryItem").length, 1, "the replace runs: dropping a deselected library is what the admin asked for");
  assert.ok(!((b.failedSources as string[] | undefined) ?? []).includes("plex"));
});

test("multi-server PARTIAL failure still marks a request the HEALTHY instance holds — presence needs no complete union", async () => {
  // plexSyncSucceeded is false on a partial run (above), but the healthy
  // instance's rows DID land. Gating marking on that flag left every title on
  // the healthy server unmarked for as long as the other server was down.
  configurePlexMultiServer();
  const defaultResponder = plexResponder([300]);
  respond = (url) => (url.origin === PLEX_REMOTE_ORIGIN ? new Response("gone", { status: 404 }) : defaultResponder(url));
  seedRequest({ id: "req-healthy", tmdbId: 300, mediaType: "MOVIE", requestedBy: "u-plex", status: "PENDING" });

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  const b = await bodyOf(res);
  await settle();

  assert.deepEqual(b.failedSources, ["plex"], "the run is still reported degraded");
  assert.equal(b.plexMarked, 1, "the healthy instance's title is marked");
  assert.equal(requests.get("req-healthy")?.status, "AVAILABLE");
});

// Plex: one movie section (empty) + one show section. The type=2 walk lists
// the shows (with tmdb guids); the type=4 walk lists their episodes, each
// carrying an on-disk file — the data the show file-path patch runs on.
function plexShowResponder(shows: Array<{ ratingKey: string; tmdbId: number; files: string[] }>): (url: URL) => Response {
  return (url) => {
    if (url.pathname === "/library/sections") {
      return okJson({ MediaContainer: { Directory: [
        { key: "1", title: "Movies", type: "movie" },
        { key: "2", title: "TV", type: "show" },
      ] } });
    }
    if (url.pathname === "/library/sections/1/all") {
      return okJson({ MediaContainer: { totalSize: 0, Metadata: [] } });
    }
    if (url.pathname === "/library/sections/2/all" && url.searchParams.get("type") === "2") {
      return okJson({ MediaContainer: {
        totalSize: shows.length,
        Metadata: shows.map((s) => ({ ratingKey: s.ratingKey, type: "show", title: `Show ${s.tmdbId}`, Guid: [{ id: `tmdb://${s.tmdbId}` }] })),
      } });
    }
    if (url.pathname === "/library/sections/2/all" && url.searchParams.get("type") === "4") {
      const eps = shows.flatMap((s) => s.files.map((file, i) => ({
        grandparentRatingKey: s.ratingKey, parentIndex: 1, index: i + 1, Media: [{ Part: [{ file }] }],
      })));
      return okJson({ MediaContainer: { totalSize: eps.length, Metadata: eps } });
    }
    throw new Error(`unexpected Plex fetch ${url.pathname}?${url.searchParams}`);
  };
}

// A conflated show item R claims tmdb 100, 200 and 300; 300 also has its own
// clean copy S (older, so the newer R is its canonical copy — prefersPlexCopy).
// 37b keeps R for 100 (lowest of the candidates with no clean copy), drops 200,
// and keeps 300 re-pointed onto S. The episode walk then writes R's episodes for
// 100 only and S's for 300 — never any for 200, and never R's for 300.
test("guardrail 37b: a conflated canonical key keeps a title that has its own clean copy, and only the key's winner gets its episodes", async () => {
  episodeStagingRows.length = 0;
  settings.set("plexServerUrl", PLEX_BASE);
  settings.set("plexAdminToken", "plex-admin-token-1");
  respond = (url) => {
    if (url.pathname === "/library/sections") {
      return okJson({ MediaContainer: { Directory: [
        { key: "1", title: "Movies", type: "movie" },
        { key: "2", title: "TV", type: "show" },
      ] } });
    }
    if (url.pathname === "/library/sections/1/all") return okJson({ MediaContainer: { totalSize: 0, Metadata: [] } });
    if (url.pathname === "/library/sections/2/all" && url.searchParams.get("type") === "2") {
      return okJson({ MediaContainer: { totalSize: 2, Metadata: [
        { ratingKey: "70", type: "show", title: "Conflated", addedAt: 2_000_000_000, Guid: [{ id: "tmdb://100" }, { id: "tmdb://200" }, { id: "tmdb://300" }] },
        { ratingKey: "50", type: "show", title: "Clean", addedAt: 1_000_000_000, Guid: [{ id: "tmdb://300" }] },
      ] } });
    }
    if (url.pathname === "/library/sections/2/all" && url.searchParams.get("type") === "4") {
      return okJson({ MediaContainer: { totalSize: 2, Metadata: [
        { grandparentRatingKey: "70", parentIndex: 1, index: 1, Media: [{ Part: [{ file: "/tv/r/s01e01.mkv" }] }] },
        { grandparentRatingKey: "50", parentIndex: 1, index: 2, Media: [{ Part: [{ file: "/tv/s/s01e02.mkv" }] }] },
      ] } });
    }
    throw new Error(`unexpected Plex fetch ${url.pathname}?${url.searchParams}`);
  };

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  await settle();

  const tvRows = stagedLibraryRows<{ mediaType: string; tmdbId: number; plexRatingKey: string; plexRatingKeys: string[] }>("plexLibraryItemStaging")
    .filter((r) => r.mediaType === "TV")
    .map((r) => [r.tmdbId, r.plexRatingKey, [...r.plexRatingKeys].sort()])
    .sort((a, b) => Number(a[0]) - Number(b[0]));
  assert.deepEqual(tvRows, [[100, "70", ["70"]], [300, "50", ["50", "70"]]],
    "300 keeps its row on its clean copy (the conflated key stays in its keys, 37c); 200 has no copy of its own and is dropped");

  const eps = episodeStagingRows
    .map((r) => [r.tmdbId, r.seasonNumber, r.episodeNumber])
    .sort((a, b) => Number(a[0]) - Number(b[0]) || Number(a[2]) - Number(b[2]));
  assert.deepEqual(eps, [[100, 1, 1], [300, 1, 2]],
    "the conflated item's episodes belong to its winner only; 300 keeps its clean copy's");
});

test("show file-path patch: ONE VALUES-joined UPDATE per instance (never one updateMany per show), serverInstance-scoped and filePath-IS-NULL-guarded", async () => {
  settings.set("plexServerUrl", PLEX_BASE);
  settings.set("plexAdminToken", "plex-admin-token-1");
  // Two shows, two episodes each: the patch is per SHOW (first episode file
  // wins), and the statement count must not scale with either.
  respond = plexShowResponder([
    { ratingKey: "show-a", tmdbId: 1399, files: ["/tv/a/s01e01.mkv", "/tv/a/s01e02.mkv"] },
    { ratingKey: "show-b", tmdbId: 1400, files: ["/tv/b/s01e01.mkv", "/tv/b/s01e02.mkv"] },
  ]);

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  await settle();

  // The library write landed first, with the show rows pathless (the TV walk reads no path).
  const plexTx = txTouching("plexLibraryItem");
  assert.equal(plexTx.length, 1);
  const tvRows = stagedLibraryRows<{ mediaType: string; plexRatingKey: string; filePath: string | null }>("plexLibraryItemStaging")
    .filter((r) => r.mediaType === "TV");
  assert.deepEqual(tvRows.map((r) => [r.plexRatingKey, r.filePath]).sort(), [["show-a", null], ["show-b", null]]);

  // No per-row updateMany anywhere — that loop was O(shows) serialized
  // round-trips inside one BATCH_TX_TIMEOUT transaction, every run.
  const perRowUpdates = transactions.flatMap((t) => t.ops).filter((o) => o.model === "plexLibraryItem" && o.method === "updateMany");
  assert.deepEqual(perRowUpdates, [], "the file-path patch must never issue one updateMany per show");

  // Exactly one statement for the whole instance.
  const patches = rawStatements.filter((r) => r.sql.includes('UPDATE "PlexLibraryItem"'));
  assert.equal(patches.length, 1, "one VALUES-joined UPDATE per instance, not per show");
  const [patch] = patches;
  assert.ok(patch.sql.includes('"filePath" IS NULL'), "the concurrent-writer no-op guard must survive");
  assert.ok(patch.sql.includes('"mediaType" = \'TV\''), "TV rows only");
  assert.ok(patch.sql.includes('"serverInstance" = '), "must stay instance-scoped — ratingKeys are server-local");
  assert.ok(patch.values.includes(""), "the default instance's slug is bound as a parameter");
  // First episode file wins per show; the second episode's path never appears.
  assert.deepEqual(
    patch.values.filter((v) => typeof v === "string" && v.startsWith("/tv/")).sort(),
    ["/tv/a/s01e01.mkv", "/tv/b/s01e01.mkv"],
  );
  for (const rk of ["show-a", "show-b"]) assert.ok(patch.values.includes(rk), `ratingKey ${rk} bound`);
});

test("show file-path patch: a failing patch is best-effort — warned, never failing the run, and the episode rewrite still proceeds", async () => {
  settings.set("plexServerUrl", PLEX_BASE);
  settings.set("plexAdminToken", "plex-admin-token-1");
  respond = plexShowResponder([{ ratingKey: "show-a", tmdbId: 1399, files: ["/tv/a/s01e01.mkv"] }]);
  const original = fakePrisma.$executeRaw;
  fakePrisma.$executeRaw = async () => { throw new Error("patch boom"); };
  try {
    const res = await POST(syncReq({ headers: AS_CRON }));
    assert.equal(res.status, 200);
    await settle();
  } finally {
    fakePrisma.$executeRaw = original;
  }
  assert.ok(warns.some((w) => w.includes("show file-path patch failed")), `expected a warn, saw: ${warns.join(" | ")}`);
  assert.equal(txTouching("tVEpisodeCache").length, 1, "the episode-cache rewrite is independent of the patch");
});

test("the post-write registry read is issued ONCE per service and shared by the de-registered sweep and the demote guard", async () => {
  settings.set("plexServerUrl", PLEX_BASE);
  settings.set("plexAdminToken", "plex-admin-token-1");
  respond = plexResponder([300]);

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  await settle();

  // Plex (configured here): the arm's pre-walk getSyncableMediaInstances (which
  // must stay separate — it captures the instance list BEFORE the library walk),
  // the episode-cache hold's getMediaInstances (it runs inside the arm, before
  // the sweep exists, and must see whether a registered named server is
  // unconfigured), and ONE post-write getMediaInstances shared by the sweep and
  // the demote guard. Jellyfin (not configured) never reaches its episode write,
  // so it has no hold read. The sweep and the guard used to re-issue theirs
  // back-to-back.
  for (const [key, expected] of [["plexInstances", 3], ["jellyfinInstances", 2]] as const) {
    assert.equal(
      settingFindUniqueKeys.filter((k) => k === key).length,
      expected,
      `${key}: expected ${expected} reads — saw ${settingFindUniqueKeys.filter((k) => k === key).length}`,
    );
  }
});

test("de-registered instances are swept: the sweep targets exactly the slugs NOT in the registry, scoped per service", async () => {
  // The orchestrator captures its instance list before a multi-minute library
  // walk, so a removal landing mid-run can be re-inserted by the write that
  // follows — and once the slug is de-registered nothing ever targets it
  // again, so the rows would read "in library" forever. Re-reading the
  // registry after the writes closes that window in the same run, and also
  // repairs rows orphaned by a release predating the removal cleanup.
  configurePlexMultiServer();
  respond = (url) => (url.origin === PLEX_REMOTE_ORIGIN ? plexResponder([400])(url) : plexResponder([300])(url));

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  await settle();

  const plexSweep = orphanSweepDeletes.filter((d) => d.model === "plexLibraryItem");
  assert.equal(plexSweep.length, 1, "exactly one sweep per service, after the library writes");
  assert.deepEqual(
    plexSweep[0].where,
    { serverInstance: { notIn: ["", "remote"] } },
    "the sweep spares every REGISTERED slug and targets the rest — a notIn over the registry, never a blanket delete",
  );
  const jfSweep = orphanSweepDeletes.filter((d) => d.model === "jellyfinLibraryItem");
  assert.equal(jfSweep.length, 1);
  assert.deepEqual(
    jfSweep[0].where,
    { serverInstance: { notIn: [""] } },
    "each service sweeps against its OWN registry — a Plex slug must not spare a Jellyfin row or vice versa",
  );
});

test("the sweep spares a REGISTERED but unconfigured instance — an admin mid-edit must not lose their library", async () => {
  // getSyncableMediaInstances (what the sync arms fan out over) requires BOTH
  // connection fields; getMediaInstances (what the sweep reads) requires only
  // registration. That difference is the whole safety margin: an instance
  // whose token is momentarily blank still appears in the registry, so its
  // rows survive exactly as a failed instance's rows do.
  settings.set("plexServerUrl", PLEX_BASE);
  settings.set("plexAdminToken", "plex-admin-token-default");
  settings.set("plexInstances", JSON.stringify([{ slug: "halfway", name: "Halfway" }]));
  settings.set("plexRemoteServerUrl", PLEX_REMOTE_BASE); // a DIFFERENT slug's keys — "halfway" has none
  respond = plexResponder([300]);

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  await settle();

  const plexSweep = orphanSweepDeletes.filter((d) => d.model === "plexLibraryItem");
  assert.deepEqual(
    plexSweep[0].where,
    { serverInstance: { notIn: ["", "halfway"] } },
    "an unconfigured-but-registered slug is spared; only de-registration sweeps rows",
  );
});

test("the *arr sweep spares the legacy \"4k\" slug while it is merely UNCONFIGURED — it is configured-derived, so it can only be blanked, never de-registered", async () => {
  // getArrInstances synthesizes "4k" ONLY while url+apiKey are BOTH present
  // (normalizeEntry rejects a registry "4k" entry, so it is never registry-
  // backed). An admin blanking one field mid key-rotation dropped it from the
  // "registered" list and the next run deleted every 4K wanted/available row —
  // a badge hole for every title until the key was re-entered AND the following
  // sync rebuilt the cache. The sweep's promise ("registered but temporarily
  // unconfigured keeps its rows") must hold for this slug too.
  settings.set("radarr4kUrl", RADARR_4K_BASE); // url only — the mid-rotation shape; nothing fans out to it

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  await settle();

  for (const model of ["radarrWantedItem", "radarrAvailableItem", "sonarrWantedItem", "sonarrAvailableItem"]) {
    const sweep = orphanSweepDeletes.filter((d) => d.model === model);
    assert.equal(sweep.length, 1, `${model}: exactly one sweep per model`);
    assert.deepEqual(
      sweep[0].where,
      { arrInstance: { notIn: ["", "4k"] } },
      `${model}: "4k" is spared beside the synthesized default even though it is not configured`,
    );
  }

  // Fully configured it IS in the registered list — spared once, no duplicate.
  orphanSweepDeletes.length = 0;
  configureRadarr4k();
  respond = radarrResponder([]); // pathname-only: answers the 4K origin's /api/v3/movie
  await POST(syncReq({ headers: AS_CRON }));
  await settle();
  assert.deepEqual(
    orphanSweepDeletes.find((d) => d.model === "radarrWantedItem")?.where,
    { arrInstance: { notIn: ["", "4k"] } },
    "a configured 4K is listed by the registry reader and must not be appended twice",
  );
  assert.deepEqual(
    orphanSweepDeletes.find((d) => d.model === "sonarrWantedItem")?.where,
    { arrInstance: { notIn: ["", "4k"] } },
    "each service spares its OWN 4K — Sonarr's is unconfigured here and still spared",
  );
});

// ═══════════════════════════════════════════════════════════════════════════
// Sequencing + Promise.allSettled isolation
// ═══════════════════════════════════════════════════════════════════════════

test("a Plex fetch failure does NOT sink the Jellyfin pass (Promise.allSettled isolation)", async () => {
  configureBothServers();
  // 404, not 500: the Plex page walk retries 5xx with ~12s of REAL backoff
  // (pinned with mocked timers in tests/plex.test.mts) — a persistent 500 here
  // still passes but sleeps through every retry on each run. A non-429 4xx
  // fast-fails, which is all this isolation pin needs.
  respond = (url) =>
    url.origin === PLEX_ORIGIN ? new Response("gone", { status: 404 }) : jellyfinResponder([200])(url);
  seedRequest({ id: "req-jf", tmdbId: 200, mediaType: "MOVIE", requestedBy: "u-jf", status: "PENDING" });

  const res = await POST(syncReq({ headers: AS_CRON }));
  const b = await bodyOf(res);
  await settle();

  // The whole run still succeeds (200 + degraded), Jellyfin still wrote + marked.
  assert.equal(res.status, 200);
  assert.equal(txTouching("plexLibraryItem").length, 0, "the failed Plex pass must not open a library write");
  assert.equal(txTouching("jellyfinLibraryItem").length, 1, "the Jellyfin pass completes despite Plex failing");
  assert.equal(b.plexMarked, 0);
  assert.equal(b.jellyfinMarked, 1);
  assert.deepEqual(b.failedSources, ["plex"]);
  assert.equal(res.headers.get("x-cron-degraded"), "plex");
  assert.equal(requests.get("req-jf")?.status, "AVAILABLE");
});

test("a successful fetch whose library write throws does NOT mark or notify from that source's in-memory maps", async () => {
  // Maps are filled BEFORE the staged swap. A write failure (here the swap's
  // INSERT ... SELECT throwing inside the transaction — the P2028 shape) already
  // skipped demotion and the last*SyncSucceededAt stamp; marking and the notify
  // fallback must use the same "union is not authoritative" signal.
  configureBothServers();
  failSwapOnTables.add("PlexLibraryItem");
  failSwapOnTables.add("JellyfinLibraryItem");
  respond = bothServersRespond([100], [200]);
  seedRequest({ id: "req-plex", tmdbId: 100, mediaType: "MOVIE", requestedBy: "u-plex", status: "PENDING" });
  seedRequest({ id: "req-jf", tmdbId: 200, mediaType: "MOVIE", requestedBy: "u-jf", status: "PENDING" });

  const res = await POST(syncReq({ headers: AS_CRON }));
  const b = await bodyOf(res);
  await settle();

  assert.equal(res.status, 200);
  assert.equal(b.plexMarked, 0, "a rolled-back Plex write must not mark from the pre-tx map");
  assert.equal(b.jellyfinMarked, 0, "a rolled-back Jellyfin write must not mark from the pre-tx map");
  assert.equal(casCalls.length, 0, "claimAvailableNotifications must not run for a non-authoritative union");
  assert.equal(requests.get("req-plex")?.status, "PENDING");
  assert.equal(requests.get("req-jf")?.status, "PENDING");
  assert.deepEqual(b.failedSources, ["plex", "jellyfin"]);
});

test("a Jellyfin fetch failure does NOT sink the Plex pass (symmetric isolation)", async () => {
  configureBothServers();
  respond = (url) =>
    url.origin === PLEX_ORIGIN ? plexResponder([100])(url) : new Response("nope", { status: 401 });
  seedRequest({ id: "req-plex", tmdbId: 100, mediaType: "MOVIE", requestedBy: "u-plex", status: "PENDING" });

  const res = await POST(syncReq({ headers: AS_CRON }));
  const b = await bodyOf(res);
  await settle();

  assert.equal(res.status, 200);
  assert.equal(txTouching("jellyfinLibraryItem").length, 0, "the failed Jellyfin pass must not open a library write");
  assert.equal(txTouching("plexLibraryItem").length, 1, "the Plex pass completes despite Jellyfin failing");
  assert.equal(b.plexMarked, 1);
  assert.equal(b.jellyfinMarked, 0);
  assert.deepEqual(b.failedSources, ["jellyfin"]);
  assert.equal(requests.get("req-plex")?.status, "AVAILABLE");
});

test("the Radarr + Sonarr wanted refreshes run sequentially and BOTH precede the concurrent library passes", async () => {
  configureBothServers();
  respond = bothServersRespond([550], [550]);

  await POST(syncReq({ headers: AS_CRON }));
  await settle();

  const radarr = firstExecRawIndex("pg_advisory_xact_lock(1001, 1)");
  const sonarr = firstExecRawIndex("pg_advisory_xact_lock(1001, 2)");
  const plexLib = firstExecRawIndex("pg_advisory_xact_lock(2001, 1)");
  const jfLib = firstExecRawIndex("pg_advisory_xact_lock(2001, 2)");
  for (const [label, idx] of [["radarr", radarr], ["sonarr", sonarr], ["plexLib", plexLib], ["jfLib", jfLib]] as const) {
    assert.ok(idx >= 0, `expected the ${label} advisory-lock transaction to run`);
  }
  // Radarr is awaited before Sonarr (sequential to each other) …
  assert.ok(radarr < sonarr, "the Radarr wanted-sync must precede the Sonarr wanted-sync (they are sequential)");
  // … and both wanted-syncs precede the Plex + Jellyfin library replaces.
  assert.ok(sonarr < plexLib && sonarr < jfLib, "both arr wanted-syncs must precede the library passes");
  assert.ok(radarr < plexLib && radarr < jfLib, "both arr wanted-syncs must precede the library passes");
});

// ═══════════════════════════════════════════════════════════════════════════
// Tail: expired-TmdbCache purge
// ═══════════════════════════════════════════════════════════════════════════

test("the expired-TmdbCache purge fires near the end (deleteMany where expiresAt < now)", async () => {
  configureBothServers();
  respond = bothServersRespond([550], [550]);

  await POST(syncReq({ headers: AS_CRON }));
  await settle();

  type PurgeArg = {
    where?: {
      expiresAt?: { lt?: Date };
      NOT?: { OR?: Array<{ key?: { startsWith?: string } }> };
      OR?: Array<{ key?: { startsWith?: string } }>;
    };
  };
  assert.equal(tmdbCacheDeleteManyCalls.length, 4, "four purge passes per run");
  const [general, ratings, details, calendar] = tmdbCacheDeleteManyCalls as PurgeArg[];
  assert.ok(general.where?.expiresAt?.lt instanceof Date, "the purge must scope to expiresAt < now, not wipe the whole cache");

  // The ratings namespaces AND the :details blobs are serve-stale surfaces:
  // getCacheStale/getCacheStaleMany never delete an expired row because it is
  // still a HIT. This purge was the only thing deleting them, one SYNC_INTERVAL
  // after expiry — so a provider outage lost the badges (and the dashboard/
  // carry-forward readers lost their blobs) entirely. Each namespace is excluded
  // from the immediate pass and reaped on its own grace instead.
  // Nested under OR deliberately: the shapes are mutually exclusive, so a bare
  // `NOT: [a, b]` would be a silent no-op if a list-NOT compiles to NOT(a AND b).
  assert.deepEqual(
    general.where?.NOT,
    { OR: [
      { key: { startsWith: "mdblist:tmdb:" } },
      { key: { startsWith: "omdb:tmdb:" } },
      { key: { startsWith: "movie:", endsWith: ":details" } },
      { key: { startsWith: "tv:", endsWith: ":details" } },
      ...(calendar.where?.OR ?? []),
    ] },
    "the immediate purge must spare every serve-stale namespace",
  );
  // The iCal feed reads its date blobs regardless of expiry (calendar-feed.ts);
  // their exact shapes and the overlay exclusion are pinned in
  // tests/tmdb-cache-purge.test.mts.
  assert.equal(calendar.where?.OR?.length, 3, "the calendar grace pass covers release-info, calendar and season blobs");
  assert.ok(
    Date.now() - (calendar.where?.expiresAt?.lt as Date).getTime() >= 29 * 24 * 60 * 60 * 1000,
    "the calendar grace spans the feed's look-back",
  );
  assert.deepEqual(
    details.where?.OR,
    [
      { key: { startsWith: "movie:", endsWith: ":details" } },
      { key: { startsWith: "tv:", endsWith: ":details" } },
    ],
    "the :details grace pass targets exactly the details blobs — endsWith-pinned, so credits/suggestions/seasons and the :missing tombstones still expire immediately",
  );
  assert.deepEqual(
    ratings.where?.OR,
    [{ key: { startsWith: "mdblist:tmdb:" } }, { key: { startsWith: "omdb:tmdb:" } }],
    "the ratings grace purge targets exactly those namespaces — `:tmdb:` scoped, so the list caches still expire immediately",
  );
  const graceCutoff = ratings.where?.expiresAt?.lt as Date;
  assert.ok(graceCutoff instanceof Date, "the grace purge is still expiry-scoped, never a blanket delete");
  assert.ok(
    Date.now() - graceCutoff.getTime() >= 29 * 24 * 60 * 60 * 1000,
    "the ratings grace must be far wider than one sync interval, or serve-stale is still collapsed",
  );
});

// ═══════════════════════════════════════════════════════════════════════════
// Advisory lock 2000 — taken; a second concurrent run is gated
// ═══════════════════════════════════════════════════════════════════════════

test("advisory lock 2000 is acquired and released around a normal run", async () => {
  configureBothServers();
  respond = bothServersRespond([550], [550]);

  await POST(syncReq({ headers: AS_CRON }));
  await settle();

  assert.ok(pgLockCalls.some((c) => c.op === "try" && c.lockId === 2000), "the orchestrator must take advisory lock 2000");
  assert.ok(pgLockCalls.some((c) => c.op === "unlock" && c.lockId === 2000), "advisory lock 2000 must be released in the finally");
  // A real run IS recorded — the control for the busy test's "no ledger row" pin.
  assert.ok(settingUpserts.some((u) => u.key === "cron:lastRun:sync:full"), "a run that happened writes its ledger row");
});

// The System tab's Download policy row reads this ledger entry, and the
// container never calls the standalone cron route.
test("the run's own download-policy pass is recorded under its cron target: ok, failed, and not at all when its lock is busy", async () => {
  const recorded = () => settingUpserts.filter((u) => u.key === "cron:lastRun:download-policies").map((u) => (JSON.parse(u.value) as { ok: boolean }).ok);

  configureBothServers();
  respond = bothServersRespond([550], [550]);
  await POST(syncReq({ headers: AS_CRON }));
  await settle();
  assert.deepEqual(recorded(), [], "its lock was busy: another pass is running, and records itself");

  // The policy pass runs; the scripted Jellyfin answers its /Users with an error.
  lockAcquire = () => true;
  const base = bothServersRespond([550], [550]);
  respond = (url) => (url.pathname === "/Users" ? new Response("{}", { status: 500 }) : base(url));
  await POST(syncReq({ headers: AS_CRON }));
  await settle();
  assert.deepEqual(recorded(), [false], "a pass with errors is a failed run");

  settingUpserts.length = 0;
  settings.delete("jellyfinUrl");
  respond = base;
  await POST(syncReq({ headers: AS_CRON }));
  await settle();
  assert.deepEqual(recorded(), [true]);
});

test("a second concurrent run (lock 2000 busy) is gated: skipped:true, no fetch, no library write", async () => {
  configureBothServers();
  respond = bothServersRespond([550], [550]);
  lockAcquire = (id) => (id === 2000 ? false : true); // another run holds lock 2000

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  assert.deepEqual(await bodyOf(res), { skipped: true, reason: "sync already running" });
  // A skip is not a run (guardrail 7b): the X-Cron-Skipped marker keeps it out of
  // the sync:full ledger, which otherwise logged a ~0 ms ok run per busy answer —
  // over-counting runs/h and turning a failed run's last-run green.
  assert.equal(res.headers.get("X-Cron-Skipped"), "1", "the busy answer must go through cronSkippedResponse");
  assert.ok(
    !settingUpserts.some((u) => u.key === "cron:lastRun:sync:full"),
    "a lock-busy skip must write no cron:lastRun:sync:full ledger row",
  );
  await settle();

  // The busy fast-path runs onBusy() only: work never starts.
  assert.ok(pgLockCalls.some((c) => c.op === "try" && c.lockId === 2000));
  assert.ok(!pgLockCalls.some((c) => c.op === "unlock" && c.lockId === 2000), "a lock never held is never unlocked");
  assert.equal(fetchCalls.length, 0, "the gated run must not fetch any library");
  assert.equal(transactions.length, 0, "the gated run must not open any transaction");
  assert.equal(casCalls.length, 0, "the gated run must not touch the notification CAS");
});

// ── the AVAILABLE -> APPROVED demote is a PER-REQUESTER decision ────────────

test("demote: an AVAILABLE request reverts when its only holder is a restricted server the requester cannot see", async () => {
  // The demote used to read the GLOBAL library union, so a restricted server the
  // requester holds no grant for still counted as "present" and kept the request
  // AVAILABLE — for a copy they cannot watch, and which every read path has always
  // rendered as unavailable. It asks per requester now, the same way the marking pass
  // decides whether to flip a request TO available in the first place.
  configurePlexRestrictedRemote();
  configureRadarr();
  const defaultResponder = plexResponder([]);
  const remoteResponder = plexResponder([900]);
  const radarr = radarrResponder([]); // Radarr does not know this movie
  respond = (url) =>
    url.origin === RADARR_ORIGIN ? radarr(url)
      : url.origin === PLEX_REMOTE_ORIGIN ? remoteResponder(url)
        : defaultResponder(url);

  seedUser("u-ungranted", {});
  seedRequest({ id: "req-ungranted", tmdbId: 900, mediaType: "MOVIE", requestedBy: "u-ungranted", status: "AVAILABLE", approvedAt: APPROVED_AT });

  await POST(syncReq({ headers: AS_CRON }));
  await settle();

  assert.equal(
    requests.get("req-ungranted")?.status,
    "APPROVED",
    "a title held only by a server this requester cannot see is not available TO THEM",
  );
});

test("demote: the SAME title stays AVAILABLE for a requester who holds the grant", async () => {
  // The counterpart. Without it a demote that fired for everyone would satisfy the test
  // above, so this is what stops the per-requester gate becoming a blanket revert.
  configurePlexRestrictedRemote();
  configureRadarr();
  const defaultResponder = plexResponder([]);
  const remoteResponder = plexResponder([900]);
  const radarr = radarrResponder([]);
  respond = (url) =>
    url.origin === RADARR_ORIGIN ? radarr(url)
      : url.origin === PLEX_REMOTE_ORIGIN ? remoteResponder(url)
        : defaultResponder(url);

  seedUser("u-granted", GRANT_PLEX_REMOTE);
  seedRequest({ id: "req-granted", tmdbId: 900, mediaType: "MOVIE", requestedBy: "u-granted", status: "AVAILABLE", approvedAt: APPROVED_AT });

  await POST(syncReq({ headers: AS_CRON }));
  await settle();

  assert.equal(requests.get("req-granted")?.status, "AVAILABLE", "a granted requester keeps their availability");
});

test("demote: a service with NOTHING configured must not look like an incomplete union", async () => {
  // getMediaInstances always synthesizes the default instance, so an unconfigured
  // service reads as 1 registered vs 0 syncable. Without the in-use term on that check,
  // the "registered but unconfigured, can't prove absence" guard fired on every
  // deployment not running BOTH Plex and Jellyfin — silently disabling demotes for
  // almost everyone. This pins that a Plex-only deployment still demotes.
  configurePlexRestrictedRemote(); // Plex configured; Jellyfin entirely absent
  configureRadarr();
  const defaultResponder = plexResponder([]);
  const remoteResponder = plexResponder([900]);
  const radarr = radarrResponder([]);
  respond = (url) =>
    url.origin === RADARR_ORIGIN ? radarr(url)
      : url.origin === PLEX_REMOTE_ORIGIN ? remoteResponder(url)
        : defaultResponder(url);

  seedUser("u-nojf", {});
  seedRequest({ id: "req-nojf", tmdbId: 900, mediaType: "MOVIE", requestedBy: "u-nojf", status: "AVAILABLE", approvedAt: APPROVED_AT });

  await POST(syncReq({ headers: AS_CRON }));
  await settle();

  assert.equal(requests.get("req-nojf")?.status, "APPROVED", "an unconfigured Jellyfin must not veto Plex-based demotes");
});

test("demote: a NAMED-only Plex deployment still demotes — the synthesized default holds no rows, so absence IS provable", async () => {
  // getMediaInstances always synthesizes the default, so an operator who uses Plex
  // exclusively through a named instance and never fills in the legacy default's
  // connection fields reads as 2 registered vs 1 syncable on EVERY run. A raw count
  // comparison made that permanently "incomplete" and vetoed every demote forever — yet
  // the guard's rationale ("its preserved rows are not in this run's union") is vacuous
  // for a server that was never configured: it has no rows.
  settings.set("plexRemoteServerUrl", PLEX_REMOTE_BASE);
  settings.set("plexRemoteAdminToken", "plex-admin-token-remote");
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }]));
  configureRadarr();
  const radarr = radarrResponder([]);
  const remoteResponder = plexResponder([]); // the remote no longer holds it either
  respond = (url) => (url.origin === RADARR_ORIGIN ? radarr(url) : remoteResponder(url));

  seedRequest({ id: "req-named-only", tmdbId: 900, mediaType: "MOVIE", requestedBy: "u-named", status: "AVAILABLE", approvedAt: APPROVED_AT });

  await POST(syncReq({ headers: AS_CRON }));
  await settle();

  assert.deepEqual(
    preservedRowFindFirsts.filter((p) => p.model === "plexLibraryItem").map((p) => p.slugs),
    [],
    "the synthesized default is EXCLUDED from the missing set, so no veto probe is issued for it — its rows (if any survive a blanked connection) are stale orphans, not deliberately-preserved data",
  );
  assert.equal(
    requests.get("req-named-only")?.status,
    "APPROVED",
    "a never-configured (or blanked) default instance must not disable demotes",
  );
});

test("demote: a registered instance that still HOLDS preserved rows does veto the demote", async () => {
  // The counterpart, and the intent this must not regress: an admin who clears a
  // configured server's token drops it out of this run's union while guardrail 35
  // deliberately preserves its rows. A title living only there reads as absent from data
  // never consulted, so the demote stays off.
  settings.set("plexRemoteServerUrl", PLEX_REMOTE_BASE);
  settings.set("plexRemoteAdminToken", "plex-admin-token-remote");
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }, { slug: "attic", name: "Attic" }]));
  preservedRowSlugs.plexLibraryItem.add("attic"); // registered, token cleared, rows survive
  configureRadarr();
  const radarr = radarrResponder([]);
  const remoteResponder = plexResponder([]);
  respond = (url) => (url.origin === RADARR_ORIGIN ? radarr(url) : remoteResponder(url));

  seedRequest({ id: "req-attic", tmdbId: 900, mediaType: "MOVIE", requestedBy: "u-attic", status: "AVAILABLE" });

  await POST(syncReq({ headers: AS_CRON }));
  await settle();

  assert.equal(
    requests.get("req-attic")?.status,
    "AVAILABLE",
    "we cannot prove absence from a server whose preserved rows this run never consulted",
  );
  assert.ok(
    warns.some((w) => w.includes("skipping AVAILABLE->APPROVED demotes")),
    "the veto is announced, naming how many servers are in that state",
  );
});

test("guardrail 7b: the demote-skip veto warns ONCE for an unchanged missing-server set, and again when the SET changes even at the same count", async () => {
  // A registered-but-unconfigured server that still holds rows is a STANDING
  // state until the admin acts. The orchestrator re-derives it identically on
  // every run — hourly, and once per SSE-triggered run during a Plex scan —
  // which is exactly the polling-rate flood warnOnChange exists to stop.
  settings.set("plexRemoteServerUrl", PLEX_REMOTE_BASE);
  settings.set("plexRemoteAdminToken", "plex-admin-token-remote");
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }, { slug: "attic", name: "Attic" }]));
  preservedRowSlugs.plexLibraryItem.add("attic"); // registered, token cleared, rows survive
  respond = plexResponder([]);
  const demoteSkips = () => warns.filter((w) => w.includes("skipping AVAILABLE->APPROVED demotes")).length;

  await POST(syncReq({ headers: AS_CRON }));
  await settle();
  assert.equal(demoteSkips(), 1, "the first run announces the veto");

  await POST(syncReq({ headers: AS_CRON }));
  await settle();
  assert.equal(demoteSkips(), 1, "an identical run restates nothing — cadence is read from the cron run history, never counted in log lines");

  // Same COUNT (one missing Plex server), different SERVER. The signature is the
  // slug LIST the message's count is derived from, so this must re-log — a
  // count-only signature would swallow the swap.
  settings.set("plexInstances", JSON.stringify([{ slug: "remote", name: "Remote" }, { slug: "cellar", name: "Cellar" }]));
  preservedRowSlugs.plexLibraryItem.delete("attic");
  preservedRowSlugs.plexLibraryItem.add("cellar");
  await POST(syncReq({ headers: AS_CRON }));
  await settle();
  assert.equal(demoteSkips(), 2, "a changed missing-server set logs immediately");
});

// ═══════════════════════════════════════════════════════════════════════════
// Stale-sync notify fallback — a source that has NEVER synced clean
// ═══════════════════════════════════════════════════════════════════════════

test("a configured source that has NEVER synced clean gets a create-only staleness baseline", async () => {
  // The 24h fallback ("treat a long-broken source's data as valid so the OTHER source can
  // satisfy the notify gate alone") keys off lastPlexSyncSucceededAt, which is stamped
  // ONLY on a clean run. Without a baseline a source that was never healthy has no row at
  // all, so the window has no origin, *Stale is false forever, and every user pinned to
  // that source is starved permanently — the exact failure the fallback exists to prevent.
  configureBothServers();
  // 404 not 500 — a 5xx pays the Plex page walk's real retry backoff (see the isolation test above).
  respond = (url) =>
    (url.origin === PLEX_ORIGIN ? new Response("gone", { status: 404 }) : jellyfinResponder([550])(url));
  seedRequest({ id: "req-avail", tmdbId: 550, mediaType: "MOVIE", requestedBy: "u-avail", status: "AVAILABLE" });

  await POST(syncReq({ headers: AS_CRON }));
  await settle();

  assert.deepEqual(
    settingCreateManyData.map((r) => r.key),
    ["lastPlexSyncSucceededAt"],
    "only the failing source with no marker is seeded; a source that synced clean is stamped by its own upsert",
  );
  assert.ok(
    !settingUpserts.some((u) => u.key === "lastPlexSyncSucceededAt"),
    "the baseline is a create-only seed — a failed run must never look like a success",
  );
  assert.ok(
    settings.has("lastJellyfinSyncSucceededAt"),
    "the healthy source is stamped normally",
  );
});

test("the staleness baseline never overwrites a real success stamp, and is not seeded on a clean run", async () => {
  // skipDuplicates is what makes the seed idempotent: a source that succeeded hours ago
  // and is failing now keeps its true last-success timestamp, so the 24h window is
  // measured from when it was actually healthy.
  configureBothServers();
  const realSuccess = String(Date.now() - 6 * 60 * 60 * 1000);
  settings.set("lastPlexSyncSucceededAt", realSuccess);
  // 404 not 500 — a 5xx pays the Plex page walk's real retry backoff (see the isolation test above).
  respond = (url) =>
    (url.origin === PLEX_ORIGIN ? new Response("gone", { status: 404 }) : jellyfinResponder([550])(url));
  seedRequest({ id: "req-avail", tmdbId: 550, mediaType: "MOVIE", requestedBy: "u-avail", status: "AVAILABLE" });

  await POST(syncReq({ headers: AS_CRON }));
  await settle();

  assert.equal(settings.get("lastPlexSyncSucceededAt"), realSuccess, "an existing success stamp survives the seed");

  // A run where both sources sync clean seeds nothing at all.
  settingCreateManyData.length = 0;
  settings.clear();
  configureBothServers();
  respond = bothServersRespond([550], [550]);
  await POST(syncReq({ headers: AS_CRON }));
  await settle();
  assert.deepEqual(settingCreateManyData, [], "a clean run seeds no baseline");
});

// ═══════════════════════════════════════════════════════════════════════════
// skippedSources — "never attempted" is not "failed"
// ═══════════════════════════════════════════════════════════════════════════

// Why this field has to exist at all: plexMarked/jellyfinMarked are initialised
// to 0 and always serialized, so "this deployment has no Jellyfin" and "Jellyfin
// is configured and matched nothing" arrive at a client byte-identical. With no
// way to ask the server, every admin sync control instead probed the per-source
// routes and read their `400 {"error":"… not configured"}` as a failure — which
// is why a single-server deployment saw a red error on every click while its one
// configured server had synced perfectly.
test("skippedSources names the media server that is NOT configured, and failedSources stays empty", async () => {
  // Plex only — the shape of the overwhelming majority of real deployments.
  settings.set("plexServerUrl", PLEX_BASE);
  settings.set("plexAdminToken", "plex-admin-token-1");
  respond = plexResponder([100]);
  seedRequest({ id: "req-p", tmdbId: 100, mediaType: "MOVIE", requestedBy: "u-p", status: "PENDING" });

  const res = await POST(syncReq({ headers: AS_CRON }));
  const b = await bodyOf(res);
  await settle();

  assert.equal(res.status, 200);
  const skipped = (b.skippedSources ?? []) as string[];
  assert.ok(skipped.includes("jellyfin"), "an unconfigured Jellyfin is reported as skipped");
  assert.ok(!skipped.includes("plex"), "a configured Plex is NOT skipped");
  // The distinction the whole field exists for: skipped is not failed.
  assert.equal(b.failedSources, undefined, "nothing FAILED — the run was clean");
  assert.equal(b.error, undefined, "and therefore no degraded error string");
  assert.equal(res.headers.get("x-cron-degraded"), null);
  assert.equal(b.plexMarked, 1, "the configured server still did its work");
  assert.equal(requests.get("req-p")?.status, "AVAILABLE");
});

test("a CONFIGURED server that fails is reported as failed, never as skipped", async () => {
  // The counterpart, and the reason a client cannot just treat both lists alike:
  // suppressing not-configured must not also suppress a real outage. Wave 8 made
  // exactly that mistake in SyncButton — it stopped reading the Jellyfin channel
  // at all, so a genuine 502 became "Up to date".
  configureBothServers();
  respond = (url) =>
    url.origin === PLEX_ORIGIN ? plexResponder([100])(url) : new Response("nope", { status: 401 });

  const res = await POST(syncReq({ headers: AS_CRON }));
  const b = await bodyOf(res);
  await settle();

  assert.deepEqual(b.failedSources, ["jellyfin"], "configured + broken ⇒ failed");
  assert.ok(
    !((b.skippedSources ?? []) as string[]).includes("jellyfin"),
    "a configured server must never appear as skipped — that would hide the outage",
  );
});

test("guardrail 36: a NAMED *arr instance's fetch failure surfaces in failedSources + X-Cron-Degraded while the default's rows are still rewritten", async () => {
  // Default Radarr healthy, legacy 4K Radarr down. The default's cache is still
  // rewritten — radarrSyncSucceeded keeps meaning "the step did not blow up",
  // and the revert/re-push gates key on radarrSyncedSlugs — but a CONFIGURED
  // instance failed, so the run must read degraded. Before this the flag alone
  // decided, so the 4K cache sat stale for the whole outage while the System
  // tab and the admin sync button were painted green.
  configureRadarr();
  configureRadarr4k();
  const radarr = radarrResponder([]);
  respond = (url) => (url.origin === RADARR_4K_ORIGIN ? new Response("down", { status: 503 }) : radarr(url));

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200, "degraded stays 200 — a 502 would make the entrypoint re-run the full replace every 5 minutes");
  const b = await bodyOf(res);
  await settle();

  assert.deepEqual(b.failedSources, ["radarr"], "a named instance's fetch failure IS a Radarr failure");
  assert.equal(res.headers.get("X-Cron-Degraded"), "radarr", "the header is what withCronRunRecording turns into ok:false on the System tab");
  assert.match(String(b.error), /radarr \(4k\)/, "the degraded message names WHICH instance to go look at");
  assert.ok(!((b.skippedSources ?? []) as string[]).includes("radarr"), "attempted-and-failed is never also reported as skipped");

  // The flag kept its meaning: the healthy default's rows were rewritten, and
  // ONLY its rows — the down instance's cache survives its outage (guardrail 13).
  const radarrTx = txTouching("radarrWantedItem");
  assert.equal(radarrTx.length, 1, "the wanted-sync transaction still ran for the healthy instance");
  assert.deepEqual(
    radarrTx[0].ops
      .filter((o) => o.model === "radarrWantedItem" && o.method === "deleteMany")
      .map((o) => (o.args as { where?: { arrInstance?: string } } | null)?.where?.arrInstance ?? null),
    [""],
    "only the default instance is cleared+rewritten; the 4K rows must survive its outage",
  );
});

test("a configured media server never appears in skippedSources, and *arr uses synced-slugs not the flag", async () => {
  // The arr half is a deliberate asymmetry worth pinning: radarrEnabled means
  // "the step did not blow up", and an enabled-but-unconfigured Radarr still
  // sets radarrSyncSucceeded while refreshing nothing. So the predicate keys on
  // the synced-slug set instead — otherwise an install with no *arr at all
  // would report them as neither skipped nor failed, i.e. as working.
  configureBothServers();
  respond = bothServersRespond([100], [200]);

  const res = await POST(syncReq({ headers: AS_CRON }));
  const b = await bodyOf(res);
  await settle();

  const skipped = (b.skippedSources ?? []) as string[];
  assert.ok(!skipped.includes("plex"), "a configured Plex is never skipped");
  assert.ok(!skipped.includes("jellyfin"), "a configured Jellyfin is never skipped");
  assert.deepEqual(
    skipped.sort(),
    ["radarr", "sonarr"],
    "no *arr is configured in this harness, so both are skipped — proving the list is derived " +
      "from what was actually there to sync, not from the enabled flag",
  );
  assert.equal(b.failedSources, undefined, "and nothing failed");
});

// ── User.mediaServer source-pinning ─────────────────────────────────────────
//
// A user who signed in through Plex should not be told a title is ready
// because it landed on the Jellyfin server they cannot watch. The orchestrator
// enforces that in four places, and NONE of them was exercised: every fixture
// user is mediaServer:null, so the whole preference could be deleted from the
// route and this suite stayed green. Verified by mutation before these were
// written — deleting any single filter, or all four at once, passed 47/47.
//
// The exact semantics matter and are easy to get backwards. On the LIBRARY
// marking pass a wrong-source hit still flips the row to AVAILABLE (the status
// is a fact about the server, not about the viewer) — what is withheld is the
// NOTIFICATION. A pin asserting "not marked AVAILABLE" here would fail against
// correct code. Only the ARR paths exclude the request outright.

test("source-pinning: a wrong-source library hit marks AVAILABLE but does NOT notify", async () => {
  configureBothServers();
  // 100 is Plex-only, 200 is Jellyfin-only.
  respond = bothServersRespond([100], [200]);

  // Wrong source: a Plex-pinned user whose title landed only on Jellyfin.
  pinUser("u-plex-pinned", "plex");
  seedRequest({ id: "r-wrong", tmdbId: 200, mediaType: "MOVIE", requestedBy: "u-plex-pinned", status: "PENDING" });
  // Right source: a Jellyfin-pinned user on the same Jellyfin-only title.
  pinUser("u-jf-pinned", "jellyfin");
  seedRequest({ id: "r-right", tmdbId: 200, mediaType: "MOVIE", requestedBy: "u-jf-pinned", status: "PENDING" });
  // Unpinned: no preference, so any source is acceptable.
  seedRequest({ id: "r-open", tmdbId: 100, mediaType: "MOVIE", requestedBy: "u-open", status: "PENDING" });

  const res = await POST(syncReq({ headers: AS_CRON }));
  // Non-vacuity: every assertion below is about what did NOT happen to the
  // pinned user, so a run that never executed would satisfy them all.
  assert.equal(res.status, 200, "the sync run must actually authorize and execute");
  await settle();

  // The status flip is NOT gated — the title really is on a server.
  assert.equal(requests.get("r-wrong")!.status, "AVAILABLE", "a wrong-source hit still flips the status");
  // The notification is.
  assert.equal(
    requests.get("r-wrong")!.notifiedAvailable, false,
    "a Plex-pinned user must NOT be notified by a Jellyfin-only hit",
  );
  assert.equal(requests.get("r-right")!.notifiedAvailable, true, "the matching-source user IS notified");
  assert.equal(requests.get("r-open")!.notifiedAvailable, true, "an unpinned user is notified by any source");

  const notified = notifiedUserIds();
  assert.ok(!notified.includes("u-plex-pinned"), `wrong-source user was notified: ${JSON.stringify(notified)}`);
  assert.ok(notified.includes("u-jf-pinned"), "matching-source user missing from the notify fan-out");
});

test("source-pinning: the gated request never reaches the notification CAS at all", async () => {
  configureBothServers();
  respond = bothServersRespond([], [200]);

  pinUser("u-plex-only", "plex");
  seedRequest({ id: "r-gated", tmdbId: 200, mediaType: "MOVIE", requestedBy: "u-plex-only", status: "PENDING" });
  // A control on the SAME title from an unpinned user. Without it `toNotify` is
  // empty, the CAS is never called, and "the gated id never reached the CAS"
  // would hold for the trivial reason that nothing did.
  seedRequest({ id: "r-control", tmdbId: 200, mediaType: "MOVIE", requestedBy: "u-unpinned", status: "PENDING" });

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200, "the sync run must actually authorize and execute");
  await settle();

  // Non-vacuity: the CAS must have RUN this pass, just without the gated id.
  // Without this a 401'd run — or any run that reached no candidates — would
  // satisfy the negative assertion below for entirely the wrong reason.
  const claimedAll = casCalls.flatMap((c) => c.ids);
  assert.ok(
    claimedAll.includes("r-control"),
    "the control request never reached the CAS, so the negative below proves nothing",
  );

  // Guardrail 35's pre-CAS rule: the filter runs on the candidate array BEFORE
  // any id reaches claimAvailableNotificationWinners, so the CAS stays the sole
  // writer of notifiedAvailable and simply never sees the gated id. It must NOT
  // be filtered after the UPDATE ... RETURNING, which would BURN the claim and
  // mean the user could never be notified even after the situation changes.
  const claimed = casCalls.flatMap((c) => c.ids);
  assert.ok(
    !claimed.includes("r-gated"),
    `the gated request reached the CAS and had its claim burned: ${JSON.stringify(claimed)}`,
  );
  // Still re-evaluable on a later run: not notified, and the flag is untouched.
  assert.equal(requests.get("r-gated")!.notifiedAvailable, false);
});

test("source-pinning: the ARR-available pass EXCLUDES a pinned user outright, leaving them APPROVED", async () => {
  configureBothServers();
  // Both libraries empty, so the ARR cache is the ONLY thing that can move a
  // row. This isolates the ARR pass from the library marking pass, which has
  // different semantics (it flips the status and withholds only the notify).
  respond = bothServersRespond([], []);
  arrAvailableRows.push({ model: "radarrAvailableItem", tmdbId: 777, arrInstance: "" });

  pinUser("u-pinned", "plex");
  seedRequest({ id: "r-pinned", tmdbId: 777, mediaType: "MOVIE", requestedBy: "u-pinned", status: "APPROVED" });
  seedRequest({ id: "r-unpinned", tmdbId: 777, mediaType: "MOVIE", requestedBy: "u-unpinned", status: "APPROVED" });

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  await settle();

  // Non-vacuity, and the reason this pin exists: before the fake ARR-available
  // tables became seedable they returned a hardcoded [], so this whole branch
  // of the route was unreachable — replacing it with a `throw` did not fail a
  // single test. The control proves the branch actually ran.
  assert.equal(requests.get("r-unpinned")!.status, "AVAILABLE", "the ARR pass did not run at all");
  assert.equal(requests.get("r-unpinned")!.notifiedAvailable, true);

  // ARR-available means "downloaded in Radarr/Sonarr", which is NOT the same as
  // "scanned into the user's chosen library yet". A pinned user is therefore
  // left APPROVED — not marked, not notified — so the library pass can flip and
  // notify them once the title actually appears on the server they watch.
  // Marking here would be a premature "now available" for a library they
  // cannot see. Note this differs from the library pass, which DOES flip.
  assert.equal(requests.get("r-pinned")!.status, "APPROVED", "a pinned user must not be flipped by the ARR pass");
  assert.equal(requests.get("r-pinned")!.notifiedAvailable, false);
  assert.ok(!notifiedUserIds().includes("u-pinned"), "pinned user was notified off an unreached library");
});

// ── guardrail 32: the ARR passes hand the fan-out the request's OWN instance ──
// The outbound `request.available` event names `request.instance`. The two
// ARR-cache marking passes (run-start cache, then the freshly rewritten cache)
// used to project their winners WITHOUT arrInstance, so a 4K request marked by
// Radarr-4K — the normal route to AVAILABLE for a 4K request, since the arr knows
// about the file before any library scan does — was announced as the DEFAULT
// instance, while the very same request marked by a library pass said "4k".
// Both passes run here with empty libraries, so the ARR cache is the only thing
// that can move a row; the agent's POST body is the observable.

function withAgent(fallback: (url: URL) => Response): (url: URL) => Response {
  return (url) => (url.origin === AGENT_ORIGIN ? okJson({}) : fallback(url));
}

test("guardrail 32: the FIRST ARR pass's request.available names the request's own instance (\"4k\"), not the default", async () => {
  configureBothServers();
  respond = withAgent(bothServersRespond([], []));
  agentRows.push(agentRow("request.available"));
  arrAvailableRows.push({ model: "radarrAvailableItem", tmdbId: 777, arrInstance: "4k" });
  seedRequest({ id: "r-4k", tmdbId: 777, mediaType: "MOVIE", requestedBy: "u-4k", status: "APPROVED", arrInstance: "4k" });
  // Same title on the default instance, where Radarr has NO file: the vkey is
  // (tmdbId, arrInstance), so this row must stay APPROVED — and must not be the
  // row the event is about.
  seedRequest({ id: "r-default", tmdbId: 777, mediaType: "MOVIE", requestedBy: "u-default", status: "APPROVED" });

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  await settle();
  await settleAgentPosts(1);

  assert.equal(requests.get("r-4k")!.status, "AVAILABLE", "precondition: the first ARR pass flipped the 4k request");
  assert.equal(requests.get("r-default")!.status, "APPROVED", "no 4k file is not a default-instance file");
  assert.deepEqual(
    agentPosts().map((p) => [p.event, p.request, p.media?.tmdbId]),
    [["request.available", { id: "r-4k", instance: "4k" }, 777]],
    "the outbound event must carry the winner row's OWN arrInstance",
  );
});

test("guardrail 32: the SECOND ARR pass (fresh cache) names the request's own instance too", async () => {
  configureBothServers();
  respond = withAgent(bothServersRespond([], []));
  agentRows.push(agentRow("request.available"));
  // Visible only from the SECOND radarrAvailableItem read — imported since the
  // run-start snapshot, which is exactly the pass that re-projects its winners.
  arrAvailableRows.push({ model: "radarrAvailableItem", tmdbId: 778, arrInstance: "4k", fromCall: 2 });
  seedRequest({ id: "r-4k-late", tmdbId: 778, mediaType: "MOVIE", requestedBy: "u-4k", status: "APPROVED", arrInstance: "4k" });

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  await settle();
  await settleAgentPosts(1);

  assert.equal(arrAvailableReadCounts.radarrAvailableItem, 2, "precondition: the second ARR pass read the fresh cache");
  assert.equal(requests.get("r-4k-late")!.status, "AVAILABLE", "precondition: the SECOND pass flipped the 4k request");
  assert.deepEqual(
    agentPosts().map((p) => [p.event, p.request]),
    [["request.available", { id: "r-4k-late", instance: "4k" }]],
  );
});

// ── a disabled integration's cache never marks a request available ─────────
// Turning Radarr/Sonarr off stops the cache refresh, but nothing clears the
// default instance's last-synced rows. The first ARR pass read them before the
// feature flags were consulted, so a new approval of a title that sat in that
// stale cache flipped AVAILABLE and notified off an integration the admin had
// switched off (the second pass and the revert were already flag-gated).

test("a DISABLED integration's stale available-cache rows never flip or notify an APPROVED request; the enabled one still does", async () => {
  configureBothServers();
  respond = bothServersRespond([], []); // libraries empty: the ARR cache is the only mover
  settings.set("feature.integration.radarr", "false");
  arrAvailableRows.push({ model: "radarrAvailableItem", tmdbId: 777, arrInstance: "" });
  arrAvailableRows.push({ model: "sonarrAvailableItem", tmdbId: 1399, arrInstance: "" });
  seedRequest({ id: "r-radarr-off", tmdbId: 777, mediaType: "MOVIE", requestedBy: "u-1", status: "APPROVED" });
  seedRequest({ id: "r-sonarr-on", tmdbId: 1399, mediaType: "TV", requestedBy: "u-2", status: "APPROVED" });

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  await settle();

  // Control: Sonarr is enabled, so its row flips exactly as before.
  assert.equal(requests.get("r-sonarr-on")!.status, "AVAILABLE", "the enabled integration's ARR pass did not run");
  assert.equal(requests.get("r-sonarr-on")!.notifiedAvailable, true);

  assert.equal(requests.get("r-radarr-off")!.status, "APPROVED", "a disabled Radarr's stale cache flipped the request");
  assert.equal(requests.get("r-radarr-off")!.notifiedAvailable, false);
  assert.ok(
    !casCalls.some((c) => c.ids.includes("r-radarr-off")),
    "the gated request reached the notifiedAvailable claim",
  );
  assert.ok(!notifiedUserIds().includes("u-1"), "the requester was told a title was ready off a disabled integration");
});

// ── the pendingNotifyAt "download pending" backstop ─────────────────────────
// It must run AFTER the Radarr/Sonarr refresh: a download that imported since the
// last tick has left the queue AND is missing from the run-start cache, so an
// early check read "not downloading" and DMed "hasn't started downloading" about
// a file already on disk (then the second ARR pass DMed "now available").

test("backstop: an overdue row whose file landed in the FRESH arr cache is never checked or DMed (pinned user)", async () => {
  configureBothServers();
  respond = bothServersRespond([], []);
  // Visible only from the SECOND radarrAvailableItem read — i.e. imported since the
  // last run, invisible to the run-start snapshot.
  arrAvailableRows.push({ model: "radarrAvailableItem", tmdbId: 880, arrInstance: "", fromCall: 2 });
  pinUser("u-pinned", "plex"); // the ARR passes leave a pinned user APPROVED
  const armed = new Date(Date.now() - 60 * 60 * 1000);
  seedRequest({ id: "r-done", tmdbId: 880, mediaType: "MOVIE", requestedBy: "u-pinned", status: "APPROVED", pendingNotifyAt: armed });

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  await settle();

  assert.equal(arrAvailableReadCounts.radarrAvailableItem, 2, "precondition: the second ARR pass read the fresh cache");
  assert.ok(!mediaRequestFindUniqueIds.includes("r-done"),
    "a title on disk in the freshly synced cache finished downloading — the backstop must not run for it");
  assert.equal(requests.get("r-done")!.pendingNotifyAt, armed,
    "the backstop was consumed (the old sweep blind-cleared it and DMed 'download pending')");
});

test("backstop: an overdue row with nothing on disk goes through runDownloadCheck's status re-read + APPROVED-scoped CAS consume", async () => {
  configureBothServers();
  respond = bothServersRespond([], []);
  const armed = new Date(Date.now() - 60 * 60 * 1000);
  seedRequest({ id: "r-stuck", tmdbId: 881, mediaType: "MOVIE", requestedBy: "u-1", status: "APPROVED", pendingNotifyAt: armed });

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  await settle();

  assert.ok(mediaRequestFindUniqueIds.includes("r-stuck"), "the backstop must re-read the row's status before notifying");
  const consume = mediaRequestUpdateManyCalls.find(
    (c) => (c.where as { id?: unknown } | undefined)?.id === "r-stuck",
  );
  assert.ok(consume, "the backstop must clear pendingNotifyAt via updateMany, not a blind update by id");
  assert.deepEqual(consume.where, { id: "r-stuck", status: "APPROVED", requestedBy: "u-1", pendingNotifyAt: { not: null } },
    "a CAS consume: an overlapping 90s job for the same row must not also DM");
  assert.equal(requests.get("r-stuck")!.pendingNotifyAt, null);
});

test("backstop: it sits AFTER the Radarr/Sonarr refresh and the second ARR marking pass", () => {
  const src = syncOrchestratorSource();
  const backstop = src.indexOf("await runConcurrent(overdue,");
  assert.ok(backstop > 0, "the overdue sweep must still exist");
  assert.ok(src.indexOf('windDownBefore("Sonarr")') < backstop, "the backstop must follow the arr cache refresh");
  assert.ok(src.indexOf("const nowAvailableSecond") < backstop, "the backstop must follow the second ARR pass");
  assert.ok(!/isMovieDownloadingInRadarr|isSeriesDownloadingInSonarr/.test(src),
    "the orchestrator must go through runDownloadCheck, not a private copy of the check");
});

// ── guardrail 41: the run must wind down when its lock times out ────────────
// STRUCTURAL, not behavioural, and deliberately so: withAdvisoryLock's abort is
// a 30-MINUTE real timer, and the route gives no seam to shorten it. What can be
// pinned is that every arm boundary is still guarded, which is the property that
// stops a >30min run continuing lock-free while the next trigger starts a second
// concurrent full library sync.
test("GUARDRAIL 41: every sync arm is gated on the advisory-lock abort, and no check sits inside a transaction", async () => {
  const src = syncOrchestratorSource();

  assert.match(
    src,
    /const windDownBefore = \(arm: string\): boolean => \{/,
    "the wind-down helper must exist — `void signal` was the bug",
  );
  assert.equal(
    /\bvoid signal;/.test(src),
    false,
    "the signal must be observed, not discarded",
  );
  // …and the helper must actually READ it. Without this, neutering the check to
  // a constant leaves every assertion above green.
  assert.match(
    src,
    /const windDownBefore[\s\S]{0,300}?signal\?\.aborted/,
    "windDownBefore must key on signal?.aborted",
  );

  for (const arm of [
    "Radarr", "Sonarr", "Plex library", "Jellyfin library",
    "second ARR pass", "download check", "re-push", "library read", "de-registered sweep", "revert", "library marking", "pending notify", "cache purge",
  ]) {
    assert.ok(
      src.includes(`windDownBefore("${arm}")`),
      `the ${arm} arm must be gated on the abort`,
    );
  }

  // The check must never land inside a transaction callback: Prisma 7's
  // $transaction takes no AbortSignal, and bailing between a scoped deleteMany
  // and its repopulate is far worse than running long.
  const txBodies = src.match(/\$transaction\(\s*async \([^)]*\) => \{[\s\S]*?\n {4}\}/g) ?? [];
  for (const body of txBodies) {
    assert.equal(
      body.includes("windDownBefore("),
      false,
      "a wind-down check inside a transaction could strand a delete without its repopulate",
    );
  }
});

test("GUARDRAIL 41: every phase after the arms is gated too — a lock lost MID-ARM stops the run before marking and notifying", async () => {
  // The abort can land while an arm is running (a multi-minute library walk).
  // That arm finishes with its flags true, so only a check at the next phase
  // boundary stops the revert, the marking passes and the notify fallback from
  // running lock-free beside the next run. A dropped lock connection aborts the
  // signal exactly as the 30-minute timeout does, and needs no real timer.
  configureBothServers();
  const base = bothServersRespond([603], [603]);
  let dropped = false;
  respond = (url) => {
    if (!dropped && url.origin === PLEX_ORIGIN) {
      dropped = true;
      lockClients.get(2000)?.emit("end");
    }
    return base(url);
  };
  seedRequest({ id: "r-in-library", tmdbId: 603, mediaType: "MOVIE", requestedBy: "u-1", status: "APPROVED" });

  const res = await POST(syncReq({ headers: AS_CRON }));
  await settle();

  assert.ok(dropped, "precondition: the lock connection was dropped mid-arm");
  assert.equal(res.status, 200, "a wind-down returns, it never throws");
  assert.ok(res.headers.get("X-Cron-Degraded"), "a run that stopped early must not be recorded green");
  assert.equal((await bodyOf(res)).windDown, true);
  assert.ok(warns.some((w) => w.includes("winding down before the de-registered sweep step")), warns.join(" | "));
  assert.equal(requests.get("r-in-library")!.status, "APPROVED", "the marking pass ran after the lock was lost");
  assert.equal(casCalls.length, 0, "a notifiedAvailable claim ran after the lock was lost");
  assert.deepEqual(orphanSweepDeletes, [], "the de-registered sweeps ran after the lock was lost");
});

test("GUARDRAIL 41 control: with the lock held the same run marks the request", async () => {
  configureBothServers();
  respond = bothServersRespond([603], [603]);
  seedRequest({ id: "r-in-library", tmdbId: 603, mediaType: "MOVIE", requestedBy: "u-1", status: "APPROVED" });
  const res = await POST(syncReq({ headers: AS_CRON }));
  await settle();
  assert.equal(res.headers.get("X-Cron-Degraded"), null);
  assert.equal(requests.get("r-in-library")!.status, "AVAILABLE");
});

// ═══════════════════════════════════════════════════════════════════════════
// GUARDRAIL 14a — a TV request is "now available" only once Sonarr reports the
// series COMPLETE. Library presence alone never flips a request Sonarr still
// lists as wanted.
//
// Plex indexes a show from its FIRST imported episode, so before this gate the
// library marking pass flipped the request AVAILABLE (and notified "ready to
// watch") off episode 1 of a season pack, burning the once-only claim. The
// Sonarr cache refresh already encodes completeness — an incomplete series
// lands in SonarrWantedItem — and that row is what holds the request back.
// ═══════════════════════════════════════════════════════════════════════════

const SONARR_BASE = "http://10.77.0.4:8989";
const SONARR_ORIGIN = new URL(SONARR_BASE).origin;
function configureSonarr(): void {
  settings.set("sonarrUrl", SONARR_BASE);
  settings.set("sonarrApiKey", "sonarr-api-key");
}
const seasonStats = (seasonNumber: number, episodeFileCount: number, episodeCount: number) =>
  ({ seasonNumber, monitored: seasonNumber > 0, statistics: { episodeFileCount, episodeCount } });
// Answers the one endpoint getSonarrWantedTmdbIds hits. Rows carry a native
// tmdbId so no tvdb→tmdb resolution (TMDB network) is needed.
function sonarrResponder(series: unknown[]): (url: URL) => Response {
  return (url) => {
    if (url.pathname === "/api/v3/series") return okJson(series);
    throw new Error(`unexpected Sonarr fetch ${url.href}`);
  };
}
function plexShowAndSonarr(shows: Array<{ ratingKey: string; tmdbId: number; files: string[] }>, series: unknown[]): void {
  const plex = plexShowResponder(shows);
  const sonarr = sonarrResponder(series);
  respond = (url) => (url.origin === SONARR_ORIGIN ? sonarr(url) : plex(url));
}
const sonarrTxRows = (model: "sonarrWantedItem" | "sonarrAvailableItem") =>
  transactions
    .flatMap((t) => t.ops)
    .filter((o) => o.model === model && o.method === "createMany")
    .flatMap((o) => (o.args as { data: Array<{ tmdbId: number; arrInstance: string }> }).data);

test("guardrail 14a: a show in Plex whose series Sonarr still lists as WANTED is NOT flipped, NOT notified, and its claim is left un-burned — and the cache writer classifies a partial CONTINUING series as wanted", async () => {
  settings.set("plexServerUrl", PLEX_BASE);
  settings.set("plexAdminToken", "plex-admin-token-1");
  configureSonarr();
  // Plex holds the show (its first episode imported); Sonarr reports 3 of 10
  // aired episodes on disk for a continuing series — the shape the OLD writer
  // called "available".
  plexShowAndSonarr(
    [{ ratingKey: "show-1399", tmdbId: 1399, files: ["/tv/got/s01e01.mkv"] }],
    // The series-level block Sonarr really sends rides along; the verdict must come from the seasons.
    [{ tvdbId: 121361, tmdbId: 1399, status: "continuing", statistics: { episodeFileCount: 3, episodeCount: 10 }, seasons: [seasonStats(1, 3, 10)] }],
  );
  sonarrWantedRows.push({ tmdbId: 1399, arrInstance: "" });
  seedUser("u1", {});
  seedRequest({
    id: "req-partial", tmdbId: 1399, mediaType: "TV", requestedBy: "u1", status: "APPROVED",
    lastArrPushAt: new Date(), // inside the re-push backoff: keep the *arr add path out of this test
  });

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  const b = await bodyOf(res);
  await settle();

  // The writer's verdict, end-to-end through the real getSonarrWantedTmdbIds:
  // wanted, not available.
  assert.deepEqual(sonarrTxRows("sonarrWantedItem"), [{ tmdbId: 1399, arrInstance: "" }], "a continuing series at 3/10 is WANTED");
  assert.deepEqual(sonarrTxRows("sonarrAvailableItem"), [], "…and never available");

  // The library pass saw the show in Plex and still held the request.
  assert.equal(b.plexMarked, 0, "library presence must not mark a request Sonarr lists as wanted");
  assert.equal(requests.get("req-partial")?.status, "APPROVED");
  assert.equal(requests.get("req-partial")?.notifiedAvailable, false, "the once-only claim is NOT burned — the real completion must still notify");
  assert.equal(casCalls.filter((c) => c.ids.includes("req-partial")).length, 0, "PRE-CAS: a gated id never reaches the notification claim");

  // One wanted read, scoped to the configured Sonarr instance(s).
  const gateReads = sonarrWantedFindManyWheres.filter((w) => Array.isArray((w?.tmdbId as { in?: number[] } | undefined)?.in));
  assert.equal(gateReads.length, 1, "the gate reads the wanted table ONCE per run, off the shared stillPending snapshot");
  assert.deepEqual((gateReads[0]?.arrInstance as { in: string[] }).in, [""], "…and only for CONFIGURED instances");
});

test("guardrail 14a counterpart: the SAME show with NO wanted row flips and notifies as before — the gate holds on the row, not on Sonarr merely being configured", async () => {
  settings.set("plexServerUrl", PLEX_BASE);
  settings.set("plexAdminToken", "plex-admin-token-1");
  configureSonarr();
  plexShowAndSonarr(
    [{ ratingKey: "show-1399", tmdbId: 1399, files: ["/tv/got/s01e01.mkv"] }],
    // Complete: every aired regular-season episode on disk (specials missing, and irrelevant).
    // Sonarr's own aggregate SUMS season 0 (10/13 here) — the per-season blocks are what decide.
    [{ tvdbId: 121361, tmdbId: 1399, status: "continuing", statistics: { episodeFileCount: 10, episodeCount: 13 }, seasons: [seasonStats(0, 0, 3), seasonStats(1, 10, 10)] }],
  );
  seedUser("u1", {});
  seedRequest({ id: "req-complete", tmdbId: 1399, mediaType: "TV", requestedBy: "u1", status: "APPROVED", lastArrPushAt: new Date() });

  const res = await POST(syncReq({ headers: AS_CRON }));
  const b = await bodyOf(res);
  await settle();

  assert.deepEqual(sonarrTxRows("sonarrAvailableItem"), [{ tmdbId: 1399, arrInstance: "" }], "a complete series is AVAILABLE in the cache");
  assert.deepEqual(sonarrTxRows("sonarrWantedItem"), []);
  assert.equal(b.plexMarked, 1);
  assert.equal(requests.get("req-complete")?.status, "AVAILABLE");
  assert.ok(casCalls.some((c) => c.mode === "markAvailable" && c.ids.includes("req-complete")), "the ungated request reaches the claim");
});

test("guardrail 14a: a wanted row on an UNCONFIGURED Sonarr instance does not hold — Sonarr is not the oracle there, so library presence decides", async () => {
  // The default instance can never be de-registered, so its rows survive an
  // operator blanking the Sonarr connection for good. Reading them would strand
  // every such request in APPROVED forever.
  settings.set("plexServerUrl", PLEX_BASE);
  settings.set("plexAdminToken", "plex-admin-token-1");
  respond = plexShowResponder([{ ratingKey: "show-1399", tmdbId: 1399, files: ["/tv/got/s01e01.mkv"] }]);
  sonarrWantedRows.push({ tmdbId: 1399, arrInstance: "" }); // stale: no Sonarr configured
  seedUser("u1", {});
  seedRequest({ id: "req-stale", tmdbId: 1399, mediaType: "TV", requestedBy: "u1", status: "APPROVED" });

  const res = await POST(syncReq({ headers: AS_CRON }));
  const b = await bodyOf(res);
  await settle();

  assert.equal(b.plexMarked, 1);
  assert.equal(requests.get("req-stale")?.status, "AVAILABLE");
});

test("guardrail 14a: the hold is per INSTANCE — a wanted row on the default Sonarr does not hold a request targeting a different instance", async () => {
  settings.set("plexServerUrl", PLEX_BASE);
  settings.set("plexAdminToken", "plex-admin-token-1");
  configureSonarr();
  plexShowAndSonarr(
    [{ ratingKey: "show-1399", tmdbId: 1399, files: ["/tv/got/s01e01.mkv"] }],
    // The series-level block Sonarr really sends rides along; the verdict must come from the seasons.
    [{ tvdbId: 121361, tmdbId: 1399, status: "continuing", statistics: { episodeFileCount: 3, episodeCount: 10 }, seasons: [seasonStats(1, 3, 10)] }],
  );
  sonarrWantedRows.push({ tmdbId: 1399, arrInstance: "" });
  seedUser("u1", {});
  seedUser("u2", {});
  seedRequest({ id: "req-default", tmdbId: 1399, mediaType: "TV", arrInstance: "", requestedBy: "u1", status: "APPROVED", lastArrPushAt: new Date() });
  seedRequest({ id: "req-anime", tmdbId: 1399, mediaType: "TV", arrInstance: "anime", requestedBy: "u2", status: "APPROVED", lastArrPushAt: new Date() });

  await POST(syncReq({ headers: AS_CRON }));
  await settle();

  assert.equal(requests.get("req-default")?.status, "APPROVED", "held: its own instance lists the series as wanted");
  assert.equal(requests.get("req-anime")?.status, "AVAILABLE", "not held: the anime instance has no wanted row (nothing tracks it there), so library presence decides");
});

// ── Library cleanup: a deleted title is never re-pushed ─────────────────────
// An admin deleting a title through /admin/cleanup removes it from Radarr AND
// every library. Left alone, the next sync reads that absence as a lost file,
// demotes the AVAILABLE request to APPROVED, and the run after that re-pushes it
// to Radarr — re-downloading what was just deleted. The cleanup stamps
// MediaRequest.cleanedUpAt, and the demote's CAS skips a stamped row. Two runs, because
// the re-push reads the request the previous run demoted.
function cleanupScenario(): void {
  settings.set("plexServerUrl", PLEX_BASE);
  settings.set("plexAdminToken", "plex-admin-token-1");
  configureRadarr();
  const plex = plexResponder([]); // the title is gone from Plex…
  const radarr = radarrResponder([]); // …and from Radarr
  respond = (url) => (url.origin === RADARR_ORIGIN ? radarr(url) : plex(url));
  seedUser("u-clean", {});
}
const radarrAddAttempts = () =>
  fetchCalls.filter((c) => c.url.origin === RADARR_ORIGIN && !(c.url.pathname === "/api/v3/movie" && c.method === "GET"));

test("cleanup: a request whose title an admin deleted stays AVAILABLE and is never pushed back to Radarr", async () => {
  cleanupScenario();
  seedRequest({
    id: "req-cleaned", tmdbId: 950, mediaType: "MOVIE", requestedBy: "u-clean", status: "AVAILABLE",
    notifiedAvailable: true, cleanedUpAt: new Date("2026-09-01T00:00:00.000Z"),
  });

  await POST(syncReq({ headers: AS_CRON }));
  await settle();
  await POST(syncReq({ headers: AS_CRON }));
  await settle();

  assert.equal(requests.get("req-cleaned")?.status, "AVAILABLE", "a cleaned-up title is not a lost file — no demote");
  assert.deepEqual(radarrAddAttempts().map((c) => c.url.pathname), [], "nothing may re-add a title the admin deleted");
});

test("cleanup counterpart: the SAME title without the stamp is demoted and then re-pushed — the stamp is what stops it", async () => {
  // Without this the test above would also pass against a sync that never
  // demotes anything at all.
  cleanupScenario();
  seedRequest({ id: "req-lost", tmdbId: 950, mediaType: "MOVIE", requestedBy: "u-clean", status: "AVAILABLE", notifiedAvailable: true, approvedAt: APPROVED_AT });

  await POST(syncReq({ headers: AS_CRON }));
  await settle();
  assert.equal(requests.get("req-lost")?.status, "APPROVED", "a genuinely lost file is demoted");
  await POST(syncReq({ headers: AS_CRON }));
  await settle();
  assert.ok(radarrAddAttempts().length > 0, "…and the next run tries to put it back in Radarr");
});

test("cleanup: the stamp is checked in the demote's CAS WHERE, so a stamp landing mid-run still wins", async () => {
  cleanupScenario();
  seedRequest({ id: "req-race", tmdbId: 951, mediaType: "MOVIE", requestedBy: "u-clean", status: "AVAILABLE", notifiedAvailable: true, approvedAt: APPROVED_AT });

  await POST(syncReq({ headers: AS_CRON }));
  await settle();

  const demote = mediaRequestUpdateManyCalls.find((c) => c.data.status === "APPROVED");
  assert.ok(demote, "the demote ran");
  assert.equal(demote.where?.cleanedUpAt, null, "the demote's where must carry cleanedUpAt: null");
});

// ── a never-approved request is demoted to PENDING, never APPROVED ──────────
// The library passes flip PENDING rows to AVAILABLE too. Demoting such a row to
// APPROVED when its file vanishes would let the next run's re-push download a
// title no admin ever approved.

test("demote: a request that was never approved goes back to PENDING and is never pushed to Radarr", async () => {
  cleanupScenario();
  seedRequest({ id: "req-unreviewed", tmdbId: 952, mediaType: "MOVIE", requestedBy: "u-clean", status: "AVAILABLE", notifiedAvailable: true, pendingNotifyAt: new Date() });

  await POST(syncReq({ headers: AS_CRON }));
  await settle();
  assert.equal(requests.get("req-unreviewed")?.status, "PENDING", "no approval ⇒ back to the review queue");
  assert.equal(requests.get("req-unreviewed")?.pendingNotifyAt, null);
  await POST(syncReq({ headers: AS_CRON }));
  await settle();
  assert.deepEqual(radarrAddAttempts().map((c) => c.url.pathname), [], "an unapproved title must never be pushed");
  const pendingDemote = mediaRequestUpdateManyCalls.find((c) => c.data.status === "PENDING");
  assert.equal(pendingDemote?.where?.cleanedUpAt, null, "the PENDING demote keeps the cleanup CAS");
  assert.equal(pendingDemote?.where?.status, "AVAILABLE", "the PENDING demote keeps the status CAS");
});

test("demote: a mirror copy with no approval of its own follows its approved peer back to APPROVED", async () => {
  cleanupScenario();
  seedRequest({ id: "req-original", tmdbId: 953, mediaType: "MOVIE", requestedBy: "u-clean", status: "AVAILABLE", notifiedAvailable: true, approvedAt: APPROVED_AT });
  seedRequest({ id: "req-mirror", tmdbId: 953, mediaType: "MOVIE", requestedBy: "u-other", status: "AVAILABLE", notifiedAvailable: true });
  // An approval of the same tmdbId on ANOTHER instance does not cover this one.
  seedRequest({ id: "req-4k-approved", tmdbId: 954, mediaType: "MOVIE", arrInstance: "4k", requestedBy: "u-other", status: "PENDING", approvedAt: APPROVED_AT });
  seedRequest({ id: "req-hd-unreviewed", tmdbId: 954, mediaType: "MOVIE", requestedBy: "u-clean", status: "AVAILABLE", notifiedAvailable: true });

  await POST(syncReq({ headers: AS_CRON }));
  await settle();
  assert.equal(requests.get("req-original")?.status, "APPROVED");
  assert.equal(requests.get("req-mirror")?.status, "APPROVED", "the peer's approval covers the title");
  assert.equal(requests.get("req-hd-unreviewed")?.status, "PENDING", "another instance's approval is not this title's");
});

// ── re-push: a mirror copy follows its source's decision ────────────────────
// A request for a title already approved on its instance is created APPROVED
// with no approvedAt of its own (a mirror). Once the source is declined the
// mirror vouches for nothing: re-adding the title from it would undo the decline.

test("re-push: a mirror copy whose source was declined is never pushed to Radarr", async () => {
  cleanupScenario();
  seedRequest({ id: "req-source", tmdbId: 960, mediaType: "MOVIE", requestedBy: "u-clean", status: "DECLINED" });
  seedRequest({ id: "req-mirror", tmdbId: 960, mediaType: "MOVIE", requestedBy: "u-other", status: "APPROVED" });
  // An approval of the same tmdbId on ANOTHER instance does not vouch for this one.
  seedRequest({ id: "req-4k", tmdbId: 960, mediaType: "MOVIE", arrInstance: "4k", requestedBy: "u-other", status: "APPROVED", approvedAt: APPROVED_AT, lastArrPushAt: new Date() });

  await POST(syncReq({ headers: AS_CRON }));
  await settle();
  assert.deepEqual(radarrAddAttempts().map((c) => c.url.pathname), [], "a mirror of a declined request must not re-add the title");
  assert.equal(requests.get("req-mirror")?.lastArrPushAt, null, "no attempt was made");
});

test("re-push counterpart: a mirror copy whose source still stands is pushed", async () => {
  cleanupScenario();
  // The source's own push is inside the backoff, so the mirror is the one sent.
  seedRequest({ id: "req-source", tmdbId: 961, mediaType: "MOVIE", requestedBy: "u-clean", status: "APPROVED", approvedAt: APPROVED_AT, lastArrPushAt: new Date() });
  seedRequest({ id: "req-mirror", tmdbId: 961, mediaType: "MOVIE", requestedBy: "u-other", status: "APPROVED" });

  await POST(syncReq({ headers: AS_CRON }));
  await settle();
  assert.ok(radarrAddAttempts().length > 0, "the still-greenlit title is put back in Radarr");
  assert.notEqual(requests.get("req-mirror")?.lastArrPushAt, null, "the mirror carried the push");
});

// A mirror whose source is gone was never re-pushed, never made available, and
// so sat APPROVED for good. It goes back to the review queue instead.
test("re-push: a mirror copy whose source was declined goes back to PENDING and the live lists hear it", async () => {
  cleanupScenario();
  seedRequest({ id: "req-source", tmdbId: 962, mediaType: "MOVIE", requestedBy: "u-clean", status: "DECLINED" });
  seedRequest({ id: "req-mirror", tmdbId: 962, mediaType: "MOVIE", requestedBy: "u-other", status: "APPROVED" });

  await POST(syncReq({ headers: AS_CRON }));
  await settle();
  assert.equal(requests.get("req-mirror")?.status, "PENDING");
  assert.deepEqual(radarrAddAttempts().map((c) => c.url.pathname), []);
  assert.ok(requestSse.some((e) => e.requestId === "req-mirror" && e.status === "PENDING" && e.userId === "u-other"));
  const write = mediaRequestUpdateManyCalls.find((c) => c.data.status === "PENDING" && c.where?.id?.in?.includes("req-mirror"));
  assert.equal(write?.where?.approvedAt, null, "the CAS spares a row an admin decided meanwhile");
  assert.equal(write?.where?.status, "APPROVED");
});

test("re-push: a mirror whose source was rolled back to PENDING (approvedAt kept) is not greenlit either", async () => {
  cleanupScenario();
  seedRequest({ id: "req-source", tmdbId: 963, mediaType: "MOVIE", requestedBy: "u-clean", status: "PENDING", approvedAt: APPROVED_AT });
  seedRequest({ id: "req-mirror", tmdbId: 963, mediaType: "MOVIE", requestedBy: "u-other", status: "APPROVED" });

  await POST(syncReq({ headers: AS_CRON }));
  await settle();
  assert.deepEqual(radarrAddAttempts().map((c) => c.url.pathname), [], "a rolled-back approval vouches for nothing");
  assert.equal(requests.get("req-mirror")?.status, "PENDING");
});

test("re-push: a mirror whose title Radarr still holds is not sent back to review (it is not stuck)", async () => {
  cleanupScenario();
  arrAvailableRows.push({ model: "radarrAvailableItem", tmdbId: 964, arrInstance: "" });
  seedRequest({ id: "req-source", tmdbId: 964, mediaType: "MOVIE", requestedBy: "u-clean", status: "DECLINED" });
  seedRequest({ id: "req-mirror", tmdbId: 964, mediaType: "MOVIE", requestedBy: "u-other", status: "APPROVED" });

  await POST(syncReq({ headers: AS_CRON }));
  await settle();
  assert.notEqual(requests.get("req-mirror")?.status, "PENDING", "Radarr holds the title, so the run marks it, never reviews it");
  assert.equal(requests.get("req-mirror")?.status, "AVAILABLE");
  assert.deepEqual(
    requestSse.filter((e) => e.requestId === "req-mirror"),
    [{ requestId: "req-mirror", status: "AVAILABLE", userId: "u-other" }],
    "the claim's AVAILABLE flip reaches the live lists, once",
  );
});

// Guardrail 14a: a PARTIAL Sonarr wanted read (a series whose tvdb→tmdb
// mapping failed) leaves a series Sonarr holds with no cache row, so that
// absence proves nothing about a TV mirror on that instance.
function orphanedTvMirrorScenario(series: unknown[]): void {
  configureSonarr();
  const sonarr = sonarrResponder(series);
  respond = (url) => (url.origin === SONARR_ORIGIN ? sonarr(url) : new Response("{}", { status: 500 }));
  seedUser("u-clean", {});
  seedRequest({ id: "req-source", tmdbId: 970, mediaType: "TV", requestedBy: "u-clean", status: "DECLINED" });
  seedRequest({ id: "req-mirror", tmdbId: 970, mediaType: "TV", requestedBy: "u-other", status: "APPROVED" });
}

test("re-push: a TV mirror is NOT sent back to review on a run whose Sonarr wanted read was partial", async () => {
  // Only a tvdbId, which can't be mapped this run (TMDB answers 500): partial.
  orphanedTvMirrorScenario([{ tvdbId: 555001, status: "continuing", seasons: [seasonStats(1, 1, 10)] }]);
  await POST(syncReq({ headers: AS_CRON }));
  await settle();
  assert.equal(requests.get("req-mirror")?.status, "APPROVED", "the series may be the unmapped one: wait for a complete read");
  assert.equal(requestSse.filter((e) => e.requestId === "req-mirror" && e.status === "PENDING").length, 0);
});

test("re-push counterpart: the same TV mirror goes back to review once the Sonarr wanted read is complete", async () => {
  orphanedTvMirrorScenario([{ tvdbId: 555002, tmdbId: 971, status: "continuing", seasons: [seasonStats(1, 1, 10)] }]);
  await POST(syncReq({ headers: AS_CRON }));
  await settle();
  assert.equal(requests.get("req-mirror")?.status, "PENDING", "a complete read that lacks the title proves Sonarr doesn't hold it");
});

test("demote: a mirror whose only approved peer was rolled back to PENDING goes to PENDING, not APPROVED", async () => {
  cleanupScenario();
  seedRequest({ id: "req-peer", tmdbId: 965, mediaType: "MOVIE", requestedBy: "u-clean", status: "PENDING", approvedAt: APPROVED_AT });
  seedRequest({ id: "req-mirror", tmdbId: 965, mediaType: "MOVIE", requestedBy: "u-other", status: "AVAILABLE", notifiedAvailable: true });

  await POST(syncReq({ headers: AS_CRON }));
  await settle();
  assert.equal(requests.get("req-mirror")?.status, "PENDING", "the re-push would never send it, so APPROVED would strand it");
});

test("demote: both demotes announce request:updated for exactly the rows they moved", async () => {
  cleanupScenario();
  seedRequest({ id: "req-approved", tmdbId: 966, mediaType: "MOVIE", requestedBy: "u-clean", status: "AVAILABLE", notifiedAvailable: true, approvedAt: APPROVED_AT });
  seedRequest({ id: "req-unreviewed", tmdbId: 967, mediaType: "MOVIE", requestedBy: "u-clean", status: "AVAILABLE", notifiedAvailable: true });
  seedRequest({ id: "req-cleaned", tmdbId: 968, mediaType: "MOVIE", requestedBy: "u-clean", status: "AVAILABLE", notifiedAvailable: true, cleanedUpAt: new Date("2026-09-01T00:00:00.000Z") });

  await POST(syncReq({ headers: AS_CRON }));
  await settle();
  assert.deepEqual(
    requestSse.map((e) => `${e.requestId}:${e.status}`).sort(),
    ["req-approved:APPROVED", "req-unreviewed:PENDING"],
  );
});

// ── the Sonarr hold when the Sonarr refresh THROWS ──────────────────────────
// A refresh that throws before it learns the configured instances used to leave
// an EMPTY set, which the completeness gate read as "no instance is the oracle":
// every TV request then flipped off library presence alone — a show with one
// downloaded episode announced as ready. The gate must read the registry itself
// and hold on the cached wanted rows.

test("guardrail 14a: a Sonarr refresh that THROWS still holds an incomplete series — the gate reads the registry itself", async () => {
  settings.set("plexServerUrl", PLEX_BASE);
  settings.set("plexAdminToken", "plex-admin-token-1");
  configureSonarr();
  respond = plexShowResponder([{ ratingKey: "show-1399", tmdbId: 1399, files: ["/tv/got/s01e01.mkv"] }]);
  // Last run's verdict: incomplete.
  sonarrWantedRows.push({ tmdbId: 1399, arrInstance: "" });
  // The refresh's configured-instance read fails once; every later read works.
  failSettingFindManyOnce = (keys) => keys.includes("sonarrUrl");
  seedUser("u1", {});
  seedRequest({ id: "req-partial", tmdbId: 1399, mediaType: "TV", requestedBy: "u1", status: "APPROVED", lastArrPushAt: new Date() });

  const res = await POST(syncReq({ headers: AS_CRON }));
  const b = await bodyOf(res);
  await settle();

  assert.ok(errors.some((e) => e.startsWith("[sync] Sonarr wanted sync failed:")), "precondition: the Sonarr refresh threw");
  assert.ok((b.failedSources as string[]).includes("sonarr"), "and the run says so");
  assert.equal(b.plexMarked, 0, "a series Sonarr last listed as wanted must stay held while its refresh is down");
  assert.equal(requests.get("req-partial")?.status, "APPROVED");
  assert.equal(casCalls.filter((c) => c.ids.includes("req-partial")).length, 0, "PRE-CAS: the claim is not burned");
});

// ── the SECOND ARR pass flips a reverted row too ────────────────────────────

test("the SECOND ARR pass flips an APPROVED row whose claim is already burned (a reverted request) without re-notifying", async () => {
  configureBothServers();
  respond = bothServersRespond([], []); // libraries empty: the ARR caches are the only movers
  // Imported since the run-start snapshot: only the second pass sees it.
  arrAvailableRows.push({ model: "radarrAvailableItem", tmdbId: 779, arrInstance: "", fromCall: 2 });
  // A revert moved it back to APPROVED earlier; the claim stays burned.
  seedRequest({ id: "r-reverted", tmdbId: 779, mediaType: "MOVIE", requestedBy: "u-1", status: "APPROVED", notifiedAvailable: true });

  const res = await POST(syncReq({ headers: AS_CRON }));
  const b = await bodyOf(res);
  await settle();

  assert.equal(arrAvailableReadCounts.radarrAvailableItem, 2, "precondition: the second pass read the fresh cache");
  assert.equal(requests.get("r-reverted")?.status, "AVAILABLE", "the fresh cache holds it, so it is available now — not next run");
  assert.deepEqual(notifiedUserIds(), [], "its notification was already sent once");
  assert.equal(b.marked, 1, "a row that actually moved is counted");
});

// ── the revert reads only what it can act on ────────────────────────────────

test("the revert's arr presence read skips AVAILABLE rows whose instance this run did not refresh", async () => {
  // No Radarr configured: no instance was refreshed, so the revert can demote
  // nothing and must not read the caches for it (they grow with the whole
  // request history).
  configureBothServers();
  respond = bothServersRespond([], []);
  seedRequest({ id: "r-old", tmdbId: 880, mediaType: "MOVIE", requestedBy: "u-1", status: "AVAILABLE", notifiedAvailable: true });

  const res = await POST(syncReq({ headers: AS_CRON }));
  assert.equal(res.status, 200);
  await settle();

  assert.equal(arrAvailableReadCounts.radarrAvailableItem, 0, "no cache read for a row the revert cannot act on");
  assert.equal(requests.get("r-old")?.status, "AVAILABLE");
});

// ── guardrail 41 inside the Plex arm: the lock's signal reaches every walk ───
// A dropped lock connection aborts the signal exactly as the 30-minute timeout
// does. Every Plex walk takes it and REJECTS mid-listing (never a partial
// library), so the arm takes its failed-fetch isolation: the stored rows stay,
// and the run winds down at its next phase boundary instead of throwing.

const plexFetchesAfter = (index: number) => fetchCalls.slice(index).filter((c) => c.url.origin === PLEX_ORIGIN);
const plexWrites = () => ({
  tx: txTouching("plexLibraryItem").length,
  staged: stagedLibraryRows("plexLibraryItemStaging").length,
  patches: rawStatements.filter((r) => r.sql.includes('UPDATE "PlexLibraryItem"')).length,
});
// episodeStagingLoads is not reset per test, so each test below clears it first.
const episodeCacheWrites = () => ({ tx: txTouching("tVEpisodeCache").length, staged: episodeStagingLoads.length });

// A movie section listed one item per page over two pages; `onPage` runs as
// each page is served (the hook a test drops the lock from).
function twoPageMovies(onPage: (start: number) => void): (url: URL) => Response {
  return (url) => {
    if (url.pathname === "/library/sections") {
      return okJson({ MediaContainer: { Directory: [{ key: "1", title: "Movies", type: "movie" }] } });
    }
    if (url.pathname === "/library/sections/1/all") {
      const start = Number(url.searchParams.get("X-Plex-Container-Start"));
      onPage(start);
      return okJson({ MediaContainer: { totalSize: 2, Metadata: [{ ratingKey: `rk${800 + start}`, type: "movie", title: `M${start}`, Guid: [{ id: `tmdb://${800 + start}` }] }] } });
    }
    throw new Error(`unexpected Plex fetch ${url.pathname}`);
  };
}
const dropLock = () => lockClients.get(2000)?.emit("end");

test("GUARDRAIL 41: a lock lost MID Plex walk sends no further Plex request, writes nothing, and winds the run down", async () => {
  episodeStagingLoads.length = 0;
  settings.set("plexServerUrl", PLEX_BASE);
  settings.set("plexAdminToken", "plex-admin-token-1");
  let dropAt = -1;
  respond = twoPageMovies((start) => {
    if (start !== 0) return;
    dropAt = fetchCalls.length;
    dropLock();
  });

  const res = await POST(syncReq({ headers: AS_CRON }));
  await settle();

  assert.ok(dropAt > 0, "precondition: the lock dropped while the first page was served");
  assert.deepEqual(plexFetchesAfter(dropAt).map((c) => c.url.href), [], "the walk must not ask for another page once the lock is gone");
  assert.deepEqual(plexWrites(), { tx: 0, staged: 0, patches: 0 }, "the server's stored rows stay — no partial replace");
  assert.deepEqual(episodeCacheWrites(), { tx: 0, staged: 0 });
  assert.equal(res.status, 200, "a wind-down returns, it never throws");
  assert.equal((await bodyOf(res)).windDown, true);
  assert.ok(res.headers.get("X-Cron-Degraded"), "a run that stopped early must not be recorded green");
  assert.ok(!errors.some((e) => e.includes("Plex check failed")), `a lost lock is not a Plex failure: ${errors.join(" | ")}`);
});

test("GUARDRAIL 41: a lock lost after the Plex walk FINISHED but before its write writes nothing — the arm's fetch → write boundary", async () => {
  settings.set("plexServerUrl", PLEX_BASE);
  settings.set("plexAdminToken", "plex-admin-token-1");
  let dropped = false;
  respond = twoPageMovies((start) => {
    if (start !== 1) return; // the last page: the walk itself completes
    dropped = true;
    dropLock();
  });

  const res = await POST(syncReq({ headers: AS_CRON }));
  await settle();

  assert.ok(dropped, "precondition: the lock dropped while the last page was served");
  assert.deepEqual(plexWrites(), { tx: 0, staged: 0, patches: 0 }, "a complete walk is still not written once the lock is gone");
  assert.equal((await bodyOf(res)).windDown, true);
});

test("GUARDRAIL 41: a lock lost MID episode walk stops it, and neither the episode cache nor a show file path is written", async () => {
  episodeStagingLoads.length = 0;
  settings.set("plexServerUrl", PLEX_BASE);
  settings.set("plexAdminToken", "plex-admin-token-1");
  const shows = [{ ratingKey: "show-a", tmdbId: 1399 }, { ratingKey: "show-b", tmdbId: 1400 }];
  let dropAt = -1;
  respond = (url) => {
    const type = url.searchParams.get("type");
    if (url.pathname === "/library/sections") {
      return okJson({ MediaContainer: { Directory: [{ key: "2", title: "TV", type: "show" }] } });
    }
    if (url.pathname === "/library/sections/2/all" && type === "2") {
      return okJson({ MediaContainer: {
        totalSize: shows.length,
        Metadata: shows.map((s) => ({ ratingKey: s.ratingKey, type: "show", title: `Show ${s.tmdbId}`, Guid: [{ id: `tmdb://${s.tmdbId}` }] })),
      } });
    }
    if (url.pathname === "/library/sections/2/all" && type === "4") {
      // One episode per page over two pages; the lock drops on the first.
      const start = Number(url.searchParams.get("X-Plex-Container-Start"));
      if (start === 0) {
        dropAt = fetchCalls.length;
        dropLock();
      }
      const s = shows[start];
      return okJson({ MediaContainer: { totalSize: 2, Metadata: [{ grandparentRatingKey: s.ratingKey, parentIndex: 1, index: 1, Media: [{ Part: [{ file: `/tv/${s.ratingKey}.mkv` }] }] }] } });
    }
    throw new Error(`unexpected Plex fetch ${url.pathname}?${url.searchParams}`);
  };

  const res = await POST(syncReq({ headers: AS_CRON }));
  await settle();

  assert.ok(dropAt > 0, "precondition: the lock dropped during the episode walk");
  assert.equal(txTouching("plexLibraryItem").length, 1, "control: the library write ran before the lock was lost");
  assert.deepEqual(plexFetchesAfter(dropAt).map((c) => c.url.href), [], "the episode walk must not ask for another page once the lock is gone");
  assert.deepEqual(episodeCacheWrites(), { tx: 0, staged: 0 }, "a walk that lost its lock must not rewrite the episode cache");
  assert.equal(rawStatements.filter((r) => r.sql.includes('UPDATE "PlexLibraryItem"')).length, 0, "nor patch file paths");
  assert.equal((await bodyOf(res)).windDown, true);
  assert.ok(!errors.some((e) => e.includes("Plex TV episode fetch failed")), `a lost lock is not a failed fetch: ${errors.join(" | ")}`);
});

// ── guardrail 41 inside the Jellyfin arm: the twin of the Plex block above ───
// The Jellyfin walks take the lock's signal too and reject mid-listing, so a
// lost lock leaves every Jellyfin server's stored rows and the episode cache
// exactly as they were.

const JF_ORIGIN = new URL(JF_BASE).origin;
const jellyfinPagesAfter = (index: number, type: string) =>
  fetchCalls.slice(index).filter((c) => c.url.origin === JF_ORIGIN && c.url.searchParams.get("IncludeItemTypes") === type);
const jellyfinWrites = () => ({
  tx: txTouching("jellyfinLibraryItem").length,
  staged: stagedLibraryRows("jellyfinLibraryItemStaging").length,
});
function configureJellyfinOnly(): void {
  settings.set("jellyfinUrl", JF_BASE);
  settings.set("jellyfinApiKey", "jf-api-key-1");
}
const startIndexOf = (url: URL) => Number(url.searchParams.get("StartIndex"));

// A Movie listing that counts more than one page (LIBRARY_PAGE_SIZE is 5,000),
// so the walk asks for StartIndex=5000 next; no shows. `onMoviePage` runs as
// each page is served.
function twoPageJellyfinMovies(onMoviePage: (start: number) => void): (url: URL) => Response {
  return (url) => {
    if (url.pathname !== "/Items") throw new Error(`unexpected Jellyfin fetch ${url.pathname}`);
    if (url.searchParams.get("IncludeItemTypes") === "Series") return okJson({ Items: [], TotalRecordCount: 0 });
    const start = startIndexOf(url);
    onMoviePage(start);
    const ids = start === 0 ? Array.from({ length: 5000 }, (_, i) => 100_000 + i) : [900_000];
    return okJson({ Items: ids.map((id) => ({ Id: `jf-${id}`, Name: `M${id}`, ProviderIds: { Tmdb: String(id) } })), TotalRecordCount: 5001 });
  };
}

test("GUARDRAIL 41: a lock lost MID Jellyfin walk sends no further page, writes nothing, and winds the run down", async () => {
  episodeStagingLoads.length = 0;
  configureJellyfinOnly();
  let dropAt = -1;
  respond = twoPageJellyfinMovies((start) => {
    if (start !== 0) return;
    dropAt = fetchCalls.length;
    dropLock();
  });

  const res = await POST(syncReq({ headers: AS_CRON }));
  await settle();

  assert.ok(dropAt > 0, "precondition: the lock dropped while the first page was served");
  assert.deepEqual(jellyfinPagesAfter(dropAt, "Movie").map((c) => c.url.href), [], "the walk must not ask for another page once the lock is gone");
  assert.deepEqual(jellyfinWrites(), { tx: 0, staged: 0 }, "the server's stored rows stay — no partial replace");
  assert.deepEqual(episodeCacheWrites(), { tx: 0, staged: 0 });
  assert.equal(res.status, 200, "a wind-down returns, it never throws");
  assert.equal((await bodyOf(res)).windDown, true);
  assert.ok(!errors.some((e) => e.includes("Jellyfin check failed")), `a lost lock is not a Jellyfin failure: ${errors.join(" | ")}`);
});

test("GUARDRAIL 41: a lock lost after the Jellyfin walk FINISHED but before its write writes nothing — the arm's fetch → write boundary", async () => {
  configureJellyfinOnly();
  let dropped = false;
  respond = twoPageJellyfinMovies((start) => {
    if (start !== 5000) return; // the last page: the walk itself completes
    dropped = true;
    dropLock();
  });

  const res = await POST(syncReq({ headers: AS_CRON }));
  await settle();

  assert.ok(dropped, "precondition: the lock dropped while the last page was served");
  assert.deepEqual(jellyfinWrites(), { tx: 0, staged: 0 }, "a complete walk is still not written once the lock is gone");
  assert.equal((await bodyOf(res)).windDown, true);
  assert.ok(!errors.some((e) => e.includes("Jellyfin check failed")), errors.join(" | "));
});

// One show; its Episode listing is `pages` full pages (EPISODE_PAGE_SIZE is
// 1,000) and `onEpisodePage` runs as each is served.
function jellyfinShowWithEpisodes(pages: number, onEpisodePage: (start: number) => void): (url: URL) => Response {
  return (url) => {
    if (url.pathname !== "/Items") throw new Error(`unexpected Jellyfin fetch ${url.pathname}`);
    switch (url.searchParams.get("IncludeItemTypes")) {
      case "Movie":
        return okJson({ Items: [], TotalRecordCount: 0 });
      case "Series":
        return okJson({ Items: [{ Id: "jf-show-1", Name: "Show", ProviderIds: { Tmdb: "1399" } }], TotalRecordCount: 1 });
      case "Episode": {
        const start = startIndexOf(url);
        onEpisodePage(start);
        const items = Array.from({ length: 1000 }, (_, i) => ({ SeriesId: "jf-show-1", ParentIndexNumber: 1, IndexNumber: start + i + 1 }));
        return okJson({ Items: items, TotalRecordCount: pages * 1000 });
      }
      default:
        throw new Error(`unexpected Jellyfin fetch ${url}`);
    }
  };
}

test("GUARDRAIL 41: a lock lost MID Jellyfin episode walk stops it, and the episode cache is not rewritten", async () => {
  episodeStagingLoads.length = 0;
  configureJellyfinOnly();
  let dropAt = -1;
  respond = jellyfinShowWithEpisodes(2, (start) => {
    if (start !== 0) return;
    dropAt = fetchCalls.length;
    dropLock();
  });

  const res = await POST(syncReq({ headers: AS_CRON }));
  await settle();

  assert.ok(dropAt > 0, "precondition: the lock dropped during the episode walk");
  assert.equal(txTouching("jellyfinLibraryItem").length, 1, "control: the library write ran before the lock was lost");
  assert.deepEqual(jellyfinPagesAfter(dropAt, "Episode").map((c) => c.url.href), [], "the episode walk must not ask for another page once the lock is gone");
  assert.deepEqual(episodeCacheWrites(), { tx: 0, staged: 0 }, "a walk that lost its lock must not rewrite the episode cache");
  assert.equal((await bodyOf(res)).windDown, true);
  assert.ok(!errors.some((e) => e.includes("Jellyfin TV episode fetch failed")), `a lost lock is not a failed fetch: ${errors.join(" | ")}`);
});

test("GUARDRAIL 41: a lock lost as the Jellyfin episode walk FINISHES still does not rewrite the episode cache", async () => {
  episodeStagingLoads.length = 0;
  configureJellyfinOnly();
  let dropped = false;
  respond = jellyfinShowWithEpisodes(1, () => {
    dropped = true; // the only page: the walk itself completes
    dropLock();
  });

  const res = await POST(syncReq({ headers: AS_CRON }));
  await settle();

  assert.ok(dropped, "precondition: the lock dropped while the last episode page was served");
  assert.deepEqual(episodeCacheWrites(), { tx: 0, staged: 0 }, "a complete walk is still not written once the lock is gone");
  assert.equal((await bodyOf(res)).windDown, true);
});

// ── guardrail 14f / 41: notices owed by an earlier run are redelivered even when this run stops early ──
// Structural, like the guardrail-41 pin above: a run that winds down at a phase
// boundary (or throws) returns before any later step, so the drain must sit in a
// `finally` around the whole sequence, never between two phases.
test("GUARDRAIL 14f: the outbox drain runs in a finally around every phase, not between two of them", async () => {
  const src = readFileSync(new URL("../src/lib/sync-orchestrator.ts", import.meta.url), "utf8");
  assert.match(
    src,
    /try \{\s*return await runSyncPhases\(actor, t, signal\);\s*\} finally \{[\s\S]*?await drainOutbox\("sync"\);\s*\}/,
    "drainOutbox must run in the finally of the wrapper around runSyncPhases",
  );
  const phases = src.slice(src.indexOf("async function runSyncPhases"));
  assert.ok(!phases.includes("drainOutbox("), "the phases themselves must not call the drain (an early return would skip it)");
});

test("GUARDRAIL 41: the download-policy pass observes the run's lock and the episode-cache rewrite holds for an unconfigured named server", async () => {
  const libs = readFileSync(new URL("../src/lib/sync-orchestrator-libraries.ts", import.meta.url), "utf8");
  assert.match(libs, /recordedPolicyPass\(signal \? AbortSignal\.any\(\[lockSignal, signal\]\) : lockSignal\)/);
  assert.match(libs, /await syncDownloadPolicies\(signal\);/);
  assert.equal((libs.match(/await unconfiguredNamedServerHoldsRows\(/g) ?? []).length, 2, "one call per source");
  assert.match(libs, /from "\.\/episode-cache-hold"/, "the orchestrator uses the shared hold, never a private copy");
  assert.ok(!libs.includes("async function unconfiguredNamedServerHoldsRows"), "one implementation, in episode-cache-hold.ts");
  const policy = readFileSync(new URL("../src/lib/download-policy.ts", import.meta.url), "utf8");
  assert.match(policy, /if \(signal\?\.aborted\) return results;\s*\n\s*const cfg = await getJellyfinConfig/);
  assert.match(policy, /if \(signal\?\.aborted\) return results;\s*\n\s*\n?\s*\/\/ After EVERY instance/);
});

// ═══════════════════════════════════════════════════════════════════════════
// Background mode — the request queue's "Sync now" (guardrail 37a)
// ═══════════════════════════════════════════════════════════════════════════

async function pollSyncJob(job: string, headers: Record<string, string>): Promise<Response> {
  for (let i = 0; i < 200; i++) {
    const res = await GET(new NextRequest(`http://localhost:3000/api/sync?job=${job}`, { headers }));
    if (res.status !== 202) return res;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("the background sync never answered");
}

test("an admin's { async: true } answers 202 { job } at once; GET ?job= replays the run's own answer", async () => {
  configureBothServers();
  respond = bothServersRespond([550], [550]);
  seedRequest({ id: "req-bg", tmdbId: 550, mediaType: "MOVIE", requestedBy: "orch-user-req", status: "PENDING" });
  const admin = await mintSession("ADMIN");
  const headers = { cookie: `${COOKIE}=${admin.token}`, origin: "http://localhost:3000" };
  const started = await POST(syncReq({ headers, body: JSON.stringify({ async: true }) }));
  assert.equal(started.status, 202);
  const { job } = (await started.json()) as { job: string };
  assert.match(job, /^[0-9a-f]{32}$/);
  const answer = await pollSyncJob(job, headers);
  assert.equal(answer.status, 200);
  const body = (await answer.json()) as Record<string, unknown>;
  assert.equal(body.plexMarked, 1);
  assert.equal(body.jellyfinMarked, 1);
  assert.equal(auditRows.length, 1, "the background run is attributed like the synchronous one");
});

test("a background sync that finds the lock busy answers the skip, never an error", async () => {
  configureBothServers();
  lockAcquire = (id) => id !== 2009 && id !== 2000;
  try {
    const admin = await mintSession("ADMIN");
    const headers = { cookie: `${COOKIE}=${admin.token}`, origin: "http://localhost:3000" };
    const started = await POST(syncReq({ headers, body: JSON.stringify({ async: true }) }));
    assert.equal(started.status, 202);
    const { job } = (await started.json()) as { job: string };
    const answer = await pollSyncJob(job, headers);
    assert.equal(answer.status, 200);
    assert.equal(((await answer.json()) as { skipped?: unknown }).skipped, true);
  } finally {
    lockAcquire = (id) => id !== 2009;
  }
});

test("CRON_SECRET and a missing or malformed admin body keep the synchronous answer", async () => {
  configureBothServers();
  respond = bothServersRespond([550], [550]);
  const cron = await POST(syncReq({ headers: AS_CRON, body: JSON.stringify({ async: true }) }));
  assert.equal(cron.status, 200, "a cron run is never a background job");
  assert.equal(typeof ((await cron.json()) as { plexMarked?: unknown }).plexMarked, "number");
  const admin = await mintSession("ADMIN");
  const headers = { cookie: `${COOKIE}=${admin.token}`, origin: "http://localhost:3000" };
  for (const body of [undefined, "{not json", JSON.stringify({ async: "yes" })]) {
    const res = await POST(syncReq({ headers, ...(body !== undefined ? { body } : {}) }));
    assert.equal(res.status, 200, `body ${String(body)} ran synchronously`);
  }
  // A cron caller has no jobs to poll.
  const denied = await GET(new NextRequest("http://localhost:3000/api/sync?job=" + "a".repeat(32), { headers: AS_CRON }));
  assert.equal(denied.status, 403);
});
