// Unit tests for the TRaSH-Guides orchestration layer (src/lib/trash.ts): the
// GitHub catalog refresh, the Radarr/Sonarr apply pipelines, TrashApplication
// bookkeeping, and the runTrashSync cron entry point. Sibling files own the
// layers underneath — tests/trash-validators.test.mts the payload type guards,
// tests/trash-html.test.mts the description sanitizer,
// tests/trash-recommendations.test.mts the starter-pack registry, and
// tests/arr.test.mts the arrFetch error primitives — so this file pins what
// trash.ts composes ON TOP of them:
//   - the fetch layer: exact api.github.com tree + raw.githubusercontent.com
//     file URLs, the shared gh auth headers (token authenticates BOTH hops),
//     service-scoped .json blob filtering, sha-unchanged skip, per-file failure
//     isolation (parse/validator rejects don't sink the batch), truncation
//     persistence, and the batched upserts under { timeout: BATCH_TX_TIMEOUT };
//   - apply wiring: exact POST/PUT bodies for a representative custom format
//     (normalizeSpecFields), naming merge (full GET → merged PUT; Radarr vs the
//     nested Sonarr episodes shapes), quality-size last-writer-wins merge, and
//     the full quality-profile body build (schema carry, allowed-items mapping,
//     group cutoff id, trash_score_set→default→0 scores, remote trash_id metadata
//     mapping, dependency-CF auto-apply);
//   - identity/recovery: remoteId-from-application beats name-match beats POST,
//     PUT-404 → POST recreate (`recreated` flag), prefetch failure fails the
//     whole batch instead of blind-POSTing duplicates ([trash]-scoped warn);
//   - bookkeeping: recordApply success resets error state, failure increments
//     errorCount through the P2025-create-P2002 race path;
//   - orchestration: applySpecs dependency ordering + group-member dedup;
//     runTrashSync's enabled/cadence gates, per-service per-instance fan-out
//     (variant slug → arrSettingKey-derived connection), kind gating, error
//     folding, and per-service refresh failure containment.
// No DB or network: prisma.setting/trashSpec/trashApplication and $transaction
// are shadowed in-memory (tests/_helpers.mts), globalThis.fetch is scripted per
// URL, dns/promises.lookup is stubbed (public address) for the GitHub hostname
// paths, and the arr instances use RFC1918 IP-literal URLs — allowed by the
// admin-configured SSRF mode with no DNS lookup at all.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import dns from "node:dns/promises";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32); // prisma.ts pulls in token-crypto
process.env.NEXTAUTH_SECRET ??= "unit-test-session-secret-0123456789abcdef";
process.env.DATABASE_URL ??= "postgresql://unit:unit@127.0.0.1:9/never_connects";

// ── DNS stub (see tests/trakt.test.mts for the rationale) ───────────────────
const fakeLookup = async () => [{ address: "140.82.112.3", family: 4 }];
(dns as { lookup: unknown }).lookup = fakeLookup;
if ((dns as { lookup: unknown }).lookup !== fakeLookup) {
  throw new Error("could not stub dns.lookup — aborting before a real DNS query can leave the process");
}

// ── console capture ─────────────────────────────────────────────────────────
const warns: string[] = [];
const errors: string[] = [];
console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(" ")); };
console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

// Dynamic imports so the stubs above genuinely precede the module-graph load.
const { prisma } = await import("../src/lib/prisma.ts");
const { shadowPrismaModel, shadowPrismaClientMethod } = await import("./_helpers.mts");
const { BATCH_TX_TIMEOUT } = await import("../src/lib/batch-write.ts");
const { isSchemaError } = await import("../src/lib/trash-schema-error.ts");
const {
  describeSchemaError,
  refreshCatalog,
  applyCustomFormats,
  applyCustomFormatGroups,
  applyNaming,
  applyQualitySizes,
  applyQualityProfiles,
  applySpecs,
  resolveRemoteId,
  runTrashSync,
  listSpecs,
  getSpecDetail,
  __resetGithubTokenCacheForTests,
} = await import("../src/lib/trash.ts");
const { buildProfileItems } = await import("../src/lib/trash-profile-items.ts");
const { upsertRemote } = await import("../src/lib/trash-apply-common.ts");
const { resolveLanguage } = await import("../src/lib/trash-apply-profile.ts");

// ── prisma stubs ────────────────────────────────────────────────────────────

// Setting: plain key→value map. The delegate is shadowed, so the encryption
// extension is bypassed — values are plaintext, matching what callers read.
const settings = new Map<string, string>();
const settingUpserts: Array<{ key: string; value: string }> = [];
const settingDeletes: string[] = [];
// Every Setting key a read asked for, so a test can prove a key was never read.
const settingReads: string[] = [];
shadowPrismaModel(prisma, "setting", {
  findUnique: async (args: { where: { key: string } }) => {
    settingReads.push(args.where.key);
    return settings.has(args.where.key) ? { key: args.where.key, value: settings.get(args.where.key)! } : null;
  },
  findMany: async (args: { where: { key: { in: string[] } } }) => {
    settingReads.push(...args.where.key.in);
    return args.where.key.in
      .filter((k) => settings.has(k))
      .map((k) => ({ key: k, value: settings.get(k)! }));
  },
  upsert: async (args: { where: { key: string }; create: { key: string; value: string } }) => {
    settingUpserts.push({ key: args.where.key, value: args.create.value });
    settings.set(args.where.key, args.create.value);
    return args.create;
  },
  deleteMany: async (args: { where: { key: string } }) => {
    settingDeletes.push(args.where.key);
    return { count: settings.delete(args.where.key) ? 1 : 0 };
  },
});

type Service = "RADARR" | "SONARR";
type SpecRow = {
  id: string;
  service: Service;
  kind: string;
  trashId: string;
  name: string;
  description: string | null;
  payload: unknown;
  upstreamPath: string;
  upstreamSha: string | null;
  fetchedAt: Date;
};
type AppRow = {
  id: string;
  trashSpecId: string;
  arrInstance: string;
  enabled: boolean;
  remoteId: number | null;
  remoteName?: string | null;
  appliedAt: Date | null;
  lastError: string | null;
  lastErrorAt: Date | null;
  errorCount: number;
};

const specRows: SpecRow[] = [];
const appRows: AppRow[] = [];
let specSeq = 0;
let appSeq = 0;

function matchStr(value: string, cond: unknown): boolean {
  if (cond === undefined) return true;
  if (typeof cond === "string") return value === cond;
  if (cond && typeof cond === "object" && Array.isArray((cond as { in?: unknown }).in)) {
    return ((cond as { in: string[] }).in).includes(value);
  }
  return true;
}
function specMatches(row: SpecRow, where: Record<string, unknown> | undefined): boolean {
  if (!where) return true;
  return (
    matchStr(row.id, where.id) &&
    matchStr(row.service, where.service) &&
    matchStr(row.kind, where.kind) &&
    matchStr(row.trashId, where.trashId)
  );
}
function appsFor(specId: string, appWhere?: { arrInstance?: string }): AppRow[] {
  return appRows
    .filter((a) => a.trashSpecId === specId)
    .filter((a) => appWhere?.arrInstance === undefined || a.arrInstance === appWhere.arrInstance)
    .map((a) => ({ ...a }));
}

type SpecFindManyArgs = {
  where?: Record<string, unknown>;
  include?: { applications?: { where?: { arrInstance?: string } } };
  select?: Record<string, unknown> & { applications?: { where?: { arrInstance?: string }; select?: Record<string, unknown> } };
};
// Projects a row onto a Prisma `select` (true-valued keys only).
function pick<T extends object>(row: T, select: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(select)) {
    if (v === true) out[k] = (row as Record<string, unknown>)[k];
  }
  return out;
}
const specUpserts: Array<{
  where: { service_kind_trashId: { service: Service; kind: string; trashId: string } };
  update: Record<string, unknown>;
  create: Record<string, unknown>;
}> = [];
// Per-service failure knob: makes trashSpec.findMany throw for ONE service —
// the per-service containment tests' way of failing a single refresh/apply
// pass now that the GitHub tree fetch is shared across services.
let failSpecFindManyForService: string | null = null;
// Every trashSpec.findMany `where`, in call order — the profile-body test pins
// how many CF reads one profile costs.
const specFindManyWheres: Array<Record<string, unknown> | undefined> = [];
// Every trashSpec.findMany `select`, in call order (undefined = whole rows).
const specFindManySelects: Array<Record<string, unknown> | undefined> = [];
// Every trashSpec.deleteMany `where` — the prune pins read it.
const specDeleteWheres: Array<Record<string, unknown>> = [];

shadowPrismaModel(prisma, "trashSpec", {
  findMany: async (args: SpecFindManyArgs = {}) => {
    specFindManyWheres.push(args.where);
    specFindManySelects.push(args.select);
    if (failSpecFindManyForService !== null && (args.where as { service?: string } | undefined)?.service === failSpecFindManyForService) {
      throw new Error(`trashSpec store exploded for ${failSpecFindManyForService} (unit test)`);
    }
    return specRows
      .filter((r) => specMatches(r, args.where))
      .map((r) => {
        if (args.select) {
          const out = pick(r, args.select);
          const appSel = args.select.applications;
          if (appSel) {
            out.applications = appsFor(r.id, appSel.where).map((a) => (appSel.select ? pick(a, appSel.select) : a));
          }
          return out;
        }
        return args.include?.applications
          ? { ...r, applications: appsFor(r.id, args.include.applications.where) }
          : { ...r };
      });
  },
  // The prune: `where.id.in` plus `applications: { none: {} }`, honoured here.
  deleteMany: async (args: { where: Record<string, unknown> }) => {
    specDeleteWheres.push(args.where);
    const ids = (args.where.id as { in: string[] }).in;
    const requireNoApps = (args.where.applications as { none?: unknown } | undefined)?.none !== undefined;
    let count = 0;
    for (let i = specRows.length - 1; i >= 0; i--) {
      const r = specRows[i];
      if (!ids.includes(r.id)) continue;
      if (requireNoApps && appRows.some((a) => a.trashSpecId === r.id)) continue;
      specRows.splice(i, 1);
      count++;
    }
    return { count };
  },
  findUnique: async (args: { where: { id: string }; include?: { applications?: { where?: { arrInstance?: string } } } }) => {
    const row = specRows.find((r) => r.id === args.where.id);
    if (!row) return null;
    return args.include?.applications
      ? { ...row, applications: appsFor(row.id, args.include.applications.where) }
      : { ...row };
  },
  upsert: async (args: (typeof specUpserts)[number]) => {
    specUpserts.push(args);
    const k = args.where.service_kind_trashId;
    const existing = specRows.find(
      (r) => r.service === k.service && r.kind === k.kind && r.trashId === k.trashId,
    );
    if (existing) {
      Object.assign(existing, args.update);
      return { ...existing };
    }
    const row = {
      id: `spec-${++specSeq}`,
      description: null,
      upstreamSha: null,
      ...args.create,
    } as SpecRow;
    specRows.push(row);
    return { ...row };
  },
});

function applyAppData(row: AppRow, data: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(data)) {
    if (k === "errorCount" && v && typeof v === "object" && typeof (v as { increment?: unknown }).increment === "number") {
      row.errorCount += (v as { increment: number }).increment;
    } else {
      (row as unknown as Record<string, unknown>)[k] = v;
    }
  }
}
// Shaped like a real Prisma known-request error: isPrismaErrorCode reads the
// name AND the code (guardrail 23b), never the class.
function prismaError(code: string, message: string): Error {
  return Object.assign(new Error(message), { name: "PrismaClientKnownRequestError", code });
}

// When set, the next trashApplication.create simulates losing a concurrent-create
// race: a "winner" row (errorCount 1) appears and the create throws P2002 —
// recordApply's fallback must then re-update so the tally reflects BOTH attempts.
let appCreateConflictOnce = false;
// When set, trashApplication.upsert throws for this spec id (a DB blip while
// recording one apply).
let appUpsertThrowsFor: string | null = null;
// When set, trashApplication.findMany throws it (the store failing mid-run).
let appFindManyThrows: Error | null = null;

type AppWhereUnique = { trashSpecId_arrInstance: { trashSpecId: string; arrInstance: string } };
shadowPrismaModel(prisma, "trashApplication", {
  findMany: async (
    args: {
      where?: { enabled?: boolean; arrInstance?: string; appliedAt?: { not: null }; trashSpecId?: { in: string[] }; trashSpec?: Record<string, unknown> };
      include?: { trashSpec?: boolean };
    } = {},
  ) => {
    if (appFindManyThrows) throw appFindManyThrows;
    const w = args.where ?? {};
    return appRows
      .filter((a) => w.enabled === undefined || a.enabled === w.enabled)
      .filter((a) => w.arrInstance === undefined || a.arrInstance === w.arrInstance)
      .filter((a) => w.appliedAt === undefined || a.appliedAt !== null)
      .filter((a) => w.trashSpecId === undefined || w.trashSpecId.in.includes(a.trashSpecId))
      .filter((a) => {
        if (w.trashSpec === undefined) return true;
        const s = specRows.find((r) => r.id === a.trashSpecId);
        return !!s && specMatches(s, w.trashSpec);
      })
      .map((a) =>
        args.include?.trashSpec
          ? { ...a, trashSpec: { ...specRows.find((r) => r.id === a.trashSpecId)! } }
          : { ...a },
      );
  },
  upsert: async (args: { where: AppWhereUnique; update: Record<string, unknown>; create: Record<string, unknown> }) => {
    const k = args.where.trashSpecId_arrInstance;
    if (appUpsertThrowsFor === k.trashSpecId) throw new Error("connection terminated unexpectedly (unit test)");
    const existing = appRows.find(
      (a) => a.trashSpecId === k.trashSpecId && a.arrInstance === k.arrInstance,
    );
    if (existing) {
      applyAppData(existing, args.update);
      return { ...existing };
    }
    const row: AppRow = {
      id: `app-${++appSeq}`,
      trashSpecId: k.trashSpecId,
      arrInstance: k.arrInstance,
      enabled: true,
      remoteId: null,
      appliedAt: null,
      lastError: null,
      lastErrorAt: null,
      errorCount: 0,
    };
    applyAppData(row, args.create);
    appRows.push(row);
    return { ...row };
  },
  updateMany: async (args: { where: { trashSpecId: { in: string[] }; enabled?: boolean }; data: Record<string, unknown> }) => {
    let count = 0;
    for (const a of appRows) {
      if (!args.where.trashSpecId.in.includes(a.trashSpecId)) continue;
      if (args.where.enabled !== undefined && a.enabled !== args.where.enabled) continue;
      applyAppData(a, args.data);
      count++;
    }
    return { count };
  },
  update: async (args: { where: AppWhereUnique; data: Record<string, unknown> }) => {
    const k = args.where.trashSpecId_arrInstance;
    const existing = appRows.find(
      (a) => a.trashSpecId === k.trashSpecId && a.arrInstance === k.arrInstance,
    );
    if (!existing) throw prismaError("P2025", "No record was found for an update.");
    applyAppData(existing, args.data);
    return { ...existing };
  },
  create: async (args: { data: Record<string, unknown> & { trashSpecId: string; arrInstance: string } }) => {
    if (appCreateConflictOnce) {
      appCreateConflictOnce = false;
      appRows.push({
        id: `app-${++appSeq}`,
        trashSpecId: args.data.trashSpecId,
        arrInstance: args.data.arrInstance,
        enabled: true,
        remoteId: null,
        appliedAt: null,
        lastError: "winner error",
        lastErrorAt: new Date(),
        errorCount: 1,
      });
      throw prismaError("P2002", "Unique constraint failed");
    }
    const existing = appRows.find(
      (a) => a.trashSpecId === args.data.trashSpecId && a.arrInstance === args.data.arrInstance,
    );
    if (existing) throw prismaError("P2002", "Unique constraint failed");
    const row: AppRow = {
      id: `app-${++appSeq}`,
      trashSpecId: args.data.trashSpecId,
      arrInstance: args.data.arrInstance,
      enabled: true,
      remoteId: null,
      appliedAt: null,
      lastError: null,
      lastErrorAt: null,
      errorCount: 0,
    };
    applyAppData(row, args.data);
    appRows.push(row);
    return { ...row };
  },
});

// Interactive-transaction stub: run the callback against the same shadowed
// client and record the options so the BATCH_TX_TIMEOUT pin (guardrail 4) is
// assertable.
const txCalls: Array<{ timeout?: number } | undefined> = [];
// When set, the next interactive transaction throws it instead of running.
let txFailNext: Error | null = null;
shadowPrismaClientMethod(prisma, "$transaction", (fnOrOps: unknown, opts?: { timeout?: number }) => {
  txCalls.push(opts);
  if (txFailNext && typeof fnOrOps === "function") {
    const err = txFailNext;
    txFailNext = null;
    return Promise.reject(err);
  }
  if (typeof fnOrOps === "function") return (fnOrOps as (tx: unknown) => Promise<unknown>)(prisma);
  return Promise.all(fnOrOps as Promise<unknown>[]);
});

// ── scripted fetch ──────────────────────────────────────────────────────────
type ScriptedCall = { url: URL; method: string; headers: Headers; body: string | null };
const fetchCalls: ScriptedCall[] = [];
let respond: (call: ScriptedCall) => Response | Promise<Response> = () => {
  throw new Error("unexpected fetch — script a responder for this test");
};
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const call: ScriptedCall = {
    url: new URL(String(input)),
    method: (init?.method ?? "GET").toUpperCase(),
    headers: new Headers(init?.headers),
    body: typeof init?.body === "string" ? init.body : null,
  };
  fetchCalls.push(call);
  return respond(call);
}) as typeof fetch;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
function callKey(c: ScriptedCall): string {
  return `${c.method} ${c.url.origin}${c.url.pathname}`;
}
function router(routes: Record<string, (call: ScriptedCall) => Response>): (call: ScriptedCall) => Response {
  return (call) => {
    const handler = routes[callKey(call)];
    if (!handler) throw new Error(`unexpected fetch: ${callKey(call)}`);
    return handler(call);
  };
}

const TREE_KEY = "GET https://api.github.com/repos/TRaSH-Guides/Guides/git/trees/master";
const RAW_BASE = "https://raw.githubusercontent.com/TRaSH-Guides/Guides/master";

function blob(path: string, sha: string): { path: string; sha: string; type: string } {
  return { path, sha, type: "blob" };
}
// Routes for one GitHub round: the recursive tree plus raw file contents keyed
// by repo path (object values are JSON-encoded; string values served verbatim).
function ghRoutes(
  entries: Array<{ path: string; sha: string; type: string }>,
  files: Record<string, unknown>,
  opts: { truncated?: boolean } = {},
): Record<string, (call: ScriptedCall) => Response> {
  const routes: Record<string, (call: ScriptedCall) => Response> = {
    [TREE_KEY]: () => json({ tree: entries, truncated: opts.truncated ?? false }),
  };
  for (const [path, content] of Object.entries(files)) {
    routes[`GET ${RAW_BASE}/${path}`] = () =>
      typeof content === "string" ? new Response(content, { status: 200 }) : json(content);
  }
  return routes;
}

// ── fixtures ────────────────────────────────────────────────────────────────
const RADARR = "http://10.0.0.5:7878";
const RADARR_ANIME = "http://10.0.0.6:7878";
const SONARR = "http://10.0.0.7:8989";

function configureRadarr(): void {
  settings.set("radarrUrl", RADARR);
  settings.set("radarrApiKey", "radarr-key");
}
function configureRadarrAnime(): void {
  settings.set("radarrAnimeUrl", RADARR_ANIME);
  settings.set("radarrAnimeApiKey", "anime-key");
}
function configureSonarr(): void {
  settings.set("sonarrUrl", SONARR);
  settings.set("sonarrApiKey", "sonarr-key");
}

function seedSpec(input: {
  service: Service;
  kind: string;
  trashId: string;
  name?: string;
  payload?: unknown;
  description?: string | null;
  sha?: string | null;
  path?: string;
}): SpecRow {
  const name = input.name ?? input.trashId;
  const row: SpecRow = {
    id: `spec-${++specSeq}`,
    service: input.service,
    kind: input.kind,
    trashId: input.trashId,
    name,
    description: input.description ?? null,
    payload: input.payload ?? { trash_id: input.trashId, name },
    upstreamPath: input.path ?? `docs/json/test/${input.trashId}.json`,
    upstreamSha: input.sha ?? null,
    fetchedAt: new Date("2026-01-01T00:00:00.000Z"),
  };
  specRows.push(row);
  return row;
}
function seedApp(trashSpecId: string, arrInstance: string, extra: Partial<AppRow> = {}): AppRow {
  const row: AppRow = {
    id: `app-${++appSeq}`,
    trashSpecId,
    arrInstance,
    enabled: true,
    remoteId: null,
    appliedAt: null,
    lastError: null,
    lastErrorAt: null,
    errorCount: 0,
    ...extra,
  };
  appRows.push(row);
  return row;
}
function findApp(trashSpecId: string, arrInstance: string): AppRow | undefined {
  return appRows.find((a) => a.trashSpecId === trashSpecId && a.arrInstance === arrInstance);
}

beforeEach(() => {
  __resetGithubTokenCacheForTests(); // module-level TTL cache — see its own comment
  settings.clear();
  settingUpserts.length = 0;
  settingDeletes.length = 0;
  specRows.length = 0;
  appRows.length = 0;
  specUpserts.length = 0;
  specFindManyWheres.length = 0;
  specFindManySelects.length = 0;
  specDeleteWheres.length = 0;
  txCalls.length = 0;
  fetchCalls.length = 0;
  warns.length = 0;
  errors.length = 0;
  failSpecFindManyForService = null;
  appFindManyThrows = null;
  specSeq = 0;
  appSeq = 0;
  appCreateConflictOnce = false;
  appUpsertThrowsFor = null;
  txFailNext = null;
  respond = () => {
    throw new Error("unexpected fetch — script a responder for this test");
  };
});

// ── describeSchemaError ─────────────────────────────────────────────────────

test("describeSchemaError maps missing trash tables/enum values to db-push hints and everything else to null", () => {
  assert.match(
    describeSchemaError(new Error('relation "public.TrashSpec" does not exist')) ?? "",
    /TrashSpec\/TrashApplication tables are missing/,
  );
  assert.match(
    describeSchemaError(new Error('relation "TrashApplication" does not exist')) ?? "",
    /npx prisma db push/,
  );
  assert.match(
    describeSchemaError(Object.assign(new Error("weird driver failure"), { code: "42P01" })) ?? "",
    /relation referenced by trash-sync does not exist/,
  );
  assert.match(
    describeSchemaError(
      new Error('invalid input value for enum "TrashSpecKind": "CUSTOM_FORMAT_GROUP"'),
    ) ?? "",
    /CUSTOM_FORMAT_GROUP/,
  );
  // Non-schema errors and non-Errors are not translated.
  assert.equal(describeSchemaError(new Error("connect ECONNREFUSED")), null);
  assert.equal(describeSchemaError("relation TrashSpec does not exist"), null);
  assert.equal(describeSchemaError(null), null);
});

// ── refreshCatalog: fetch layer + TrashSpec caching ─────────────────────────

const CF_PAYLOAD = {
  trash_id: "cf-x265",
  name: "x265",
  trash_scores: { default: 100 },
  specifications: [{ name: "spec", implementation: "X", fields: [{ name: "value", value: 1 }] }],
};
const GROUP_PAYLOAD = {
  trash_id: "grp-hdr",
  name: "HDR Formats",
  trash_description: "Group of HDR formats",
  custom_formats: [{ name: "DV", trash_id: "cf-dv", required: true }],
};
const NAMING_PAYLOAD = { file: { standard: "{Movie Title}" }, folder: { default: "{Movie Folder}" } };
const QP_PAYLOAD = { trash_id: "qp-1", name: "HD Bluray + WEB", items: [], formatItems: {} };
const QS_PAYLOAD = {
  trash_id: "qs-movie",
  type: "movie",
  qualities: [{ quality: "Bluray-1080p", min: 50, max: 227 }],
};

const FULL_RADARR_TREE = [
  blob("docs/json/radarr/cf/x265.json", "sha-cf1"),
  blob("docs/json/radarr/cf-groups/hdr.json", "sha-grp1"),
  blob("docs/json/radarr/naming/radarr-naming.json", "sha-naming"),
  blob("docs/json/radarr/quality-profiles/hd-bluray-web.json", "sha-qp1"),
  blob("docs/json/radarr/quality-size/movie.json", "sha-qs1"),
  // Must all be ignored for a RADARR refresh: other service, non-json, dir entry.
  blob("docs/json/sonarr/cf/other.json", "sha-sonarr"),
  blob("docs/json/radarr/cf/readme.md", "sha-md"),
  { path: "docs/json/radarr/cf", sha: "sha-dir", type: "tree" },
];
const FULL_RADARR_FILES = {
  "docs/json/radarr/cf/x265.json": CF_PAYLOAD,
  "docs/json/radarr/cf-groups/hdr.json": GROUP_PAYLOAD,
  "docs/json/radarr/naming/radarr-naming.json": NAMING_PAYLOAD,
  "docs/json/radarr/quality-profiles/hd-bluray-web.json": QP_PAYLOAD,
  "docs/json/radarr/quality-size/movie.json": QS_PAYLOAD,
};

test("refreshCatalog pulls the exact tree + raw URLs, upserts every spec kind, and clears the truncation flag", async () => {
  respond = router(ghRoutes(FULL_RADARR_TREE, FULL_RADARR_FILES));
  const result = await refreshCatalog("RADARR");

  assert.equal(result.service, "RADARR");
  assert.deepEqual(result.customFormats, { fetched: 1, updated: 1, unchanged: 0 });
  assert.deepEqual(result.customFormatGroups, { fetched: 1, updated: 1, unchanged: 0 });
  assert.deepEqual(result.naming, { fetched: 1, updated: 1 });
  assert.deepEqual(result.qualityProfiles, { fetched: 1, updated: 1 });
  assert.deepEqual(result.qualitySizes, { fetched: 1, updated: 1 });
  assert.deepEqual(result.errors, []);
  assert.equal("validationSkipped" in result, false);

  // Wire: one recursive tree call with the gh media-type headers and NO auth.
  const tree = fetchCalls[0];
  assert.equal(callKey(tree), TREE_KEY);
  assert.equal(tree.url.searchParams.get("recursive"), "1");
  assert.equal(tree.headers.get("accept"), "application/vnd.github+json");
  assert.equal(tree.headers.get("user-agent"), "Summonarr-TrashSync/0.1");
  assert.equal(tree.headers.get("authorization"), null);
  // Exactly the five RADARR .json blobs are fetched raw — the sonarr file, the
  // .md file, and the tree entry are all filtered out.
  const rawPaths = fetchCalls
    .filter((c) => c.url.hostname === "raw.githubusercontent.com")
    .map((c) => c.url.pathname.replace("/TRaSH-Guides/Guides/master/", ""));
  assert.deepEqual(rawPaths.sort(), Object.keys(FULL_RADARR_FILES).sort());
  assert.equal(fetchCalls.length, 6);

  // DB: one row per kind with the upstream identity + payload carried through.
  const byKind = new Map(specRows.map((r) => [r.kind, r]));
  assert.equal(specRows.length, 5);
  const cf = byKind.get("CUSTOM_FORMAT")!;
  assert.equal(cf.trashId, "cf-x265");
  assert.equal(cf.name, "x265");
  assert.equal(cf.upstreamPath, "docs/json/radarr/cf/x265.json");
  assert.equal(cf.upstreamSha, "sha-cf1");
  assert.deepEqual(cf.payload, CF_PAYLOAD);
  assert.ok(cf.fetchedAt instanceof Date);
  const group = byKind.get("CUSTOM_FORMAT_GROUP")!;
  assert.equal(group.trashId, "grp-hdr");
  assert.equal(group.description, "Group of HDR formats");
  const naming = byKind.get("NAMING")!;
  assert.equal(naming.trashId, "default");
  assert.equal(naming.name, "TRaSH Standard Naming");
  assert.equal(byKind.get("QUALITY_PROFILE")!.trashId, "qp-1");
  const qs = byKind.get("QUALITY_SIZE")!;
  assert.equal(qs.trashId, "qs-movie");
  assert.equal(qs.name, "movie"); // name falls back to the payload `type`

  // Guardrail 4: every batched upsert transaction carries BATCH_TX_TIMEOUT
  // (cf, cf-group, quality-profile, quality-size; naming upserts outside a tx).
  assert.equal(txCalls.length, 4);
  for (const opts of txCalls) assert.equal(opts?.timeout, BATCH_TX_TIMEOUT);

  // A non-truncated tree clears the persisted truncation marker.
  assert.deepEqual(settingDeletes, ["trashLastRefreshTruncatedAt"]);
  assert.equal(settings.has("trashLastRefreshTruncatedAt"), false);
});

test("a configured trashGithubToken authenticates BOTH the tree call and the raw file fetches", async () => {
  settings.set("trashGithubToken", "gh-token-123");
  respond = router(
    ghRoutes([blob("docs/json/radarr/cf/x265.json", "sha-cf1")], {
      "docs/json/radarr/cf/x265.json": CF_PAYLOAD,
    }),
  );
  await refreshCatalog("RADARR");
  const treeCall = fetchCalls.find((c) => c.url.hostname === "api.github.com")!;
  const rawCall = fetchCalls.find((c) => c.url.hostname === "raw.githubusercontent.com")!;
  assert.equal(treeCall.headers.get("authorization"), "token gh-token-123");
  assert.equal(rawCall.headers.get("authorization"), "token gh-token-123");
});

test("a tree entry whose path and blob sha match the stored row is skipped WITHOUT a download; a changed sha still updates", async () => {
  seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-x265", sha: "sha-cf1", path: "docs/json/radarr/cf/x265.json" });
  seedSpec({ service: "RADARR", kind: "NAMING", trashId: "default", sha: "sha-naming", path: "docs/json/radarr/naming/radarr-naming.json" });
  seedSpec({ service: "RADARR", kind: "QUALITY_PROFILE", trashId: "qp-1", sha: "sha-stale", path: "docs/json/radarr/quality-profiles/hd-bluray-web.json" });
  // Same content, new path: downloaded, and the row's path is rewritten so the
  // next refresh can skip it too.
  seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-moved", sha: "sha-mv", path: "docs/json/radarr/cf/old-name.json" });
  respond = router(
    ghRoutes(
      [
        blob("docs/json/radarr/cf/x265.json", "sha-cf1"),
        blob("docs/json/radarr/cf/new-name.json", "sha-mv"),
        blob("docs/json/radarr/naming/radarr-naming.json", "sha-naming"),
        blob("docs/json/radarr/quality-profiles/hd-bluray-web.json", "sha-qp2"),
      ],
      {
        "docs/json/radarr/cf/new-name.json": { trash_id: "cf-moved", name: "Moved" },
        "docs/json/radarr/quality-profiles/hd-bluray-web.json": QP_PAYLOAD,
      },
    ),
  );
  const result = await refreshCatalog("RADARR");
  // `fetched` counts every file accounted for, the skipped one included.
  assert.deepEqual(result.customFormats, { fetched: 2, updated: 1, unchanged: 1 });
  assert.deepEqual(result.naming, { fetched: 1, updated: 0 });
  assert.deepEqual(result.qualityProfiles, { fetched: 1, updated: 1 }); // sha-stale → sha-qp2
  assert.deepEqual(result.errors, []);
  // Only the changed and the moved files were downloaded: the unchanged CF and
  // the unchanged naming file cost no raw.githubusercontent.com request.
  const rawPaths = fetchCalls
    .filter((c) => c.url.hostname === "raw.githubusercontent.com")
    .map((c) => c.url.pathname.replace("/TRaSH-Guides/Guides/master/", ""))
    .sort();
  assert.deepEqual(rawPaths, ["docs/json/radarr/cf/new-name.json", "docs/json/radarr/quality-profiles/hd-bluray-web.json"]);
  assert.deepEqual(
    specUpserts.map((u) => u.where.service_kind_trashId.trashId).sort(),
    ["cf-moved", "qp-1"],
  );
  assert.equal(specRows.find((r) => r.kind === "QUALITY_PROFILE")!.upstreamSha, "sha-qp2");
  assert.equal(specRows.find((r) => r.trashId === "cf-moved")!.upstreamPath, "docs/json/radarr/cf/new-name.json");
  // Nothing the tree still carries was pruned.
  assert.equal(specRows.length, 4);
});

// raw.githubusercontent.com serves a branch URL from a cache that can lag the
// tree: an old copy stored under the new sha would never be fetched again.
test("a download that is not the blob the tree lists is refused, keeps the stored row, and is retried", async () => {
  const cfPath = "docs/json/radarr/cf/x265.json";
  const namingPath = "docs/json/radarr/naming/radarr-naming.json";
  const gitSha = (text: string) => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex");
  // A BOM and a multi-byte character: the sha is over the bytes, not the text.
  const current = `\uFEFF${JSON.stringify({ ...CF_PAYLOAD, name: "x265 (é)" })}`;
  const naming = JSON.stringify(NAMING_PAYLOAD);
  seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-x265", sha: "old-sha", path: cfPath });
  const tree = [blob(cfPath, gitSha(current)), blob(namingPath, gitSha(naming))];

  respond = router(ghRoutes(tree, { [cfPath]: JSON.stringify(CF_PAYLOAD), [namingPath]: `${naming}\n` }));
  const stale = await refreshCatalog("RADARR");
  assert.equal(stale.customFormats.updated, 0);
  assert.equal(stale.naming.updated, 0);
  assert.equal(stale.errors.filter((e) => e.includes("outdated copy")).length, 2);
  assert.equal(specRows.find((r) => r.kind === "CUSTOM_FORMAT")!.upstreamSha, "old-sha");
  assert.equal(specRows.some((r) => r.kind === "NAMING"), false);

  respond = router(ghRoutes(tree, { [cfPath]: current, [namingPath]: naming }));
  const fresh = await refreshCatalog("RADARR");
  assert.deepEqual(fresh.customFormats, { fetched: 1, updated: 1, unchanged: 0 });
  assert.equal(fresh.naming.updated, 1);
  const row = specRows.find((r) => r.kind === "CUSTOM_FORMAT")!;
  assert.equal(row.upstreamSha, gitSha(current));
  assert.equal(row.name, "x265 (é)");
});

test("a malformed file and a validator-rejected file are isolated per file; only shape mismatches count as validationSkipped", async () => {
  respond = router(
    ghRoutes(
      [
        blob("docs/json/radarr/cf/good.json", "sha-good"),
        blob("docs/json/radarr/cf/bad.json", "sha-bad"),
        blob("docs/json/radarr/cf/invalid.json", "sha-invalid"),
      ],
      {
        "docs/json/radarr/cf/good.json": CF_PAYLOAD,
        "docs/json/radarr/cf/bad.json": "this is not json{",
        "docs/json/radarr/cf/invalid.json": { name: "missing trash_id" },
      },
    ),
  );
  const result = await refreshCatalog("RADARR");
  // Only the good file counts as fetched and lands in the catalog.
  assert.deepEqual(result.customFormats, { fetched: 1, updated: 1, unchanged: 0 });
  assert.equal(result.validationSkipped, 1); // the shape mismatch, NOT the parse error
  assert.deepEqual(specRows.map((r) => r.trashId), ["cf-x265"]);
  const cfErrors = result.errors.filter((e) => e.startsWith("cf: "));
  assert.equal(cfErrors.length, 2);
  assert.ok(
    cfErrors.some((e) => e.includes("cf payload shape mismatch: docs/json/radarr/cf/invalid.json")),
    "the validator reject must name the offending file",
  );
  // The naming file is absent from this tree — surfaced as an error, not a throw.
  assert.ok(
    result.errors.includes("naming: upstream file missing (docs/json/radarr/naming/radarr-naming.json)"),
  );
});

test("a truncated tree warns with the [trash] scope and persists the truncation timestamp until a clean run", async () => {
  respond = router(
    ghRoutes(
      [blob("docs/json/radarr/cf/x265.json", "sha-cf1")],
      { "docs/json/radarr/cf/x265.json": CF_PAYLOAD },
      { truncated: true },
    ),
  );
  const result = await refreshCatalog("RADARR");
  assert.ok(warns.some((w) => w.includes("[trash] tree truncated for TRaSH-Guides/Guides@master")));
  assert.ok(settings.has("trashLastRefreshTruncatedAt"));
  assert.ok(!Number.isNaN(Date.parse(settings.get("trashLastRefreshTruncatedAt")!)));
  // The refresh itself still proceeds over whatever entries did arrive.
  assert.deepEqual(result.customFormats, { fetched: 1, updated: 1, unchanged: 0 });

  // A later non-truncated run clears the marker.
  respond = router(
    ghRoutes([blob("docs/json/radarr/cf/x265.json", "sha-cf1")], {
      "docs/json/radarr/cf/x265.json": CF_PAYLOAD,
    }),
  );
  await refreshCatalog("RADARR");
  assert.equal(settings.has("trashLastRefreshTruncatedAt"), false);
});

test("a non-2xx tree response makes refreshCatalog throw with the status and body excerpt", async () => {
  respond = router({
    [TREE_KEY]: () => new Response("API rate limit exceeded", { status: 403 }),
  });
  await assert.rejects(
    () => refreshCatalog("RADARR"),
    /GitHub tree fetch failed for TRaSH-Guides\/Guides@master: 403 API rate limit exceeded/,
  );
});

test("a batch that fails to save is reported for its files and the refresh goes on; nothing of that kind is retired", async () => {
  // Stored, and no longer listed: a complete custom-format pass would delete it.
  seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-old", sha: "sha-old", path: "docs/json/radarr/cf/old.json" });
  // The first transaction is the custom-format batch.
  txFailNext = new Error("could not serialize access due to concurrent update (db.internal:5432)");
  respond = router(ghRoutes(FULL_RADARR_TREE, FULL_RADARR_FILES));

  const result = await refreshCatalog("RADARR");
  assert.deepEqual(result.customFormats, { fetched: 1, updated: 0, unchanged: 0 });
  // Every later kind still refreshed.
  assert.deepEqual(result.customFormatGroups, { fetched: 1, updated: 1, unchanged: 0 });
  assert.deepEqual(result.naming, { fetched: 1, updated: 1 });
  assert.deepEqual(result.qualityProfiles, { fetched: 1, updated: 1 });
  assert.deepEqual(result.qualitySizes, { fetched: 1, updated: 1 });
  assert.deepEqual(result.errors, ["cf: could not save 1 spec(s) to the database (see the server log)"]);
  // The DB's own text stays in the log.
  assert.ok(errors.some((e) => e.startsWith("[trash] RADARR cf write failed") && e.includes("db.internal")));
  assert.ok(specRows.some((r) => r.trashId === "cf-old"), "an incomplete pass retires nothing of its kind");
  assert.equal(specRows.some((r) => r.trashId === "cf-x265"), false);
  assert.deepEqual(specDeleteWheres, []);
});

test("a missing table or enum value during a batch write still fails the refresh, so the db-push hint reaches the admin", async () => {
  txFailNext = new Error('invalid input value for enum "TrashSpecKind": "CUSTOM_FORMAT_GROUP"');
  respond = router(ghRoutes(FULL_RADARR_TREE, FULL_RADARR_FILES));
  await assert.rejects(() => refreshCatalog("RADARR"), /CUSTOM_FORMAT_GROUP/);
});

test("a tree listing with a malformed entry fails the refresh instead of retiring by a partial listing", async () => {
  seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-x265", sha: "sha-cf1", path: "docs/json/radarr/cf/x265.json" });
  respond = router({
    [TREE_KEY]: () => json({ tree: [blob("docs/json/radarr/cf/x265.json", "sha-cf1"), { path: 5, sha: "s", type: "blob" }], truncated: false }),
  });
  await assert.rejects(
    () => refreshCatalog("RADARR"),
    /GitHub tree response for TRaSH-Guides\/Guides@master was malformed: tree\[1\]\.path: expected string, got number/,
  );
  assert.deepEqual(specDeleteWheres, []);
  assert.equal(fetchCalls.filter((c) => c.url.hostname === "raw.githubusercontent.com").length, 0);
});

// ── refreshCatalog: specs removed upstream ──────────────────────────────────

test("a spec the complete upstream tree no longer carries is retired: deleted when never applied, its applications disabled when it was", async () => {
  configureRadarr();
  seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-x265", sha: "sha-cf1", path: "docs/json/radarr/cf/x265.json" });
  const unused = seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-gone-unused", sha: "s1" });
  const applied = seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-gone-applied", name: "Gone", sha: "s2" });
  const app = seedApp(applied.id, "", { remoteId: 7, appliedAt: new Date("2026-01-02T00:00:00.000Z") });
  // No quality-profile file is listed at all: an empty directory proves nothing
  // (a moved upstream folder reads the same), so this profile stays.
  seedSpec({ service: "RADARR", kind: "QUALITY_PROFILE", trashId: "qp-unlisted", sha: "s3" });
  respond = router(ghRoutes([blob("docs/json/radarr/cf/x265.json", "sha-cf1")], {}));

  const result = await refreshCatalog("RADARR");
  assert.deepEqual(result.removedUpstream, { deleted: 1, disabled: 1 });
  assert.equal(specRows.some((r) => r.id === unused.id), false, "a never-applied spec is deleted");
  assert.ok(specRows.some((r) => r.id === applied.id), "an applied spec is kept, so the admin sees why it stopped");
  assert.ok(specRows.some((r) => r.trashId === "qp-unlisted"), "an empty listing must not prune its kind");
  assert.ok(specRows.some((r) => r.trashId === "cf-x265"));
  assert.equal(app.enabled, false);
  assert.match(app.lastError ?? "", /Removed from the TRaSH Guides catalog upstream/);
  assert.ok(app.lastErrorAt instanceof Date);
  assert.equal(app.remoteId, 7, "the mapping to the arr's CF is kept");
  // The delete re-checks for applications inside the write.
  assert.deepEqual(specDeleteWheres, [{ id: { in: [unused.id] }, applications: { none: {} } }]);

  // The sync no longer pushes the withdrawn definition.
  settings.set("trashGuidesEnabled", "true");
  settings.set("trashLastRefreshAt", new Date().toISOString());
  respond = () => {
    throw new Error("the retired spec must not reach the arr");
  };
  fetchCalls.length = 0;
  const sync = await runTrashSync();
  assert.deepEqual(sync.applied, []);
  assert.equal(fetchCalls.length, 0);

  // A second refresh finds nothing new to retire.
  respond = router(ghRoutes([blob("docs/json/radarr/cf/x265.json", "sha-cf1")], {}));
  const again = await refreshCatalog("RADARR");
  assert.equal("removedUpstream" in again, false);
  assert.ok(specRows.some((r) => r.id === applied.id));
});

test("a truncated tree, a file that failed to load, or an aborted pass retires nothing", async () => {
  const gone = seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-gone", sha: "s1" });
  const gone2 = seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-gone-2", sha: "s2" });
  seedApp(gone2.id, "");

  // Truncated: the listing may simply have cut the file off.
  respond = router(ghRoutes(
    [blob("docs/json/radarr/cf/x265.json", "sha-cf1")],
    { "docs/json/radarr/cf/x265.json": CF_PAYLOAD },
    { truncated: true },
  ));
  const truncatedRun = await refreshCatalog("RADARR");
  assert.equal("removedUpstream" in truncatedRun, false);

  // One file of the kind failed: its trash_id is unknown, so nothing of that kind goes.
  respond = router(ghRoutes(
    [blob("docs/json/radarr/cf/x265.json", "sha-cf1b"), blob("docs/json/radarr/cf/bad.json", "sha-bad")],
    { "docs/json/radarr/cf/x265.json": CF_PAYLOAD, "docs/json/radarr/cf/bad.json": "not json{" },
  ));
  const failedRun = await refreshCatalog("RADARR");
  assert.equal("removedUpstream" in failedRun, false);
  assert.ok(failedRun.errors.some((e) => e.startsWith("cf: ")));

  // Aborted before it started: a partial pass is no evidence of removal — even
  // when every listed file is already stored and so needs no download.
  const controller = new AbortController();
  controller.abort();
  respond = router(ghRoutes([blob("docs/json/radarr/cf/x265.json", "sha-cf1b")], {}));
  const abortedRun = await refreshCatalog("RADARR", undefined, { signal: controller.signal });
  assert.equal(abortedRun.aborted, true);
  assert.equal("removedUpstream" in abortedRun, false);

  assert.ok(specRows.some((r) => r.id === gone.id));
  assert.equal(findApp(gone2.id, "")!.enabled, true);
  assert.deepEqual(specDeleteWheres, []);
});

test("an aborted signal stops the refresh at its next download batch, and runTrashSync does not stamp an aborted refresh", async () => {
  const entries: Array<{ path: string; sha: string; type: string }> = [];
  const files: Record<string, unknown> = {};
  for (let i = 0; i < 20; i++) {
    const path = `docs/json/radarr/cf/cf-${i}.json`;
    entries.push(blob(path, `sha-${i}`));
    files[path] = { trash_id: `cf-${i}`, name: `CF ${i}` };
  }
  const controller = new AbortController();
  const routes = ghRoutes(entries, files);
  respond = (call) => {
    // The first raw download aborts the run, as the lock's work timeout would.
    if (call.url.hostname === "raw.githubusercontent.com") controller.abort();
    return router(routes)(call);
  };

  const result = await refreshCatalog("RADARR", undefined, { signal: controller.signal });
  assert.equal(result.aborted, true);
  const raw = fetchCalls.filter((c) => c.url.hostname === "raw.githubusercontent.com");
  assert.equal(raw.length, 8, "only the batch already in flight is downloaded");
  assert.deepEqual(result.customFormats, { fetched: 8, updated: 8, unchanged: 0 });

  // The cron: an aborted refresh leaves the cadence gate open for the next run.
  settings.set("trashGuidesEnabled", "true");
  const syncController = new AbortController();
  fetchCalls.length = 0;
  respond = (call) => {
    if (call.url.hostname === "raw.githubusercontent.com") syncController.abort();
    return router(routes)(call);
  };
  const sync = await runTrashSync({ signal: syncController.signal });
  assert.deepEqual(sync.refreshed.map((r) => r.service), ["RADARR"], "SONARR is never started");
  assert.equal(settings.has("trashLastRefreshAt"), false);
});

// ── applyCustomFormats ──────────────────────────────────────────────────────

test("a new custom format POSTs the exact normalized body and records the returned remoteId", async () => {
  configureRadarr();
  const spec = seedSpec({
    service: "RADARR",
    kind: "CUSTOM_FORMAT",
    trashId: "cf-dv",
    name: "DV",
    payload: {
      trash_id: "cf-dv",
      name: "DV",
      specifications: [
        // Object-keyed fields (a real TRaSH shape) must become the array form.
        { name: "HDR", implementation: "ReleaseTitleSpecification", fields: { value: 16 } },
        // Already-array fields pass through untouched.
        { name: "already-array", fields: [{ name: "value", value: 3 }] },
        // No fields at all → empty array, not undefined.
        { name: "no-fields" },
        // Non-object entries pass through verbatim (validator doesn't reject them).
        "loose",
      ],
    },
  });
  respond = router({
    [`GET ${RADARR}/api/v3/customformat`]: () => json([]),
    [`POST ${RADARR}/api/v3/customformat`]: () => json({ id: 42 }),
  });

  const results = await applyCustomFormats("RADARR", [spec.id]);
  assert.deepEqual(results, [
    { specId: spec.id, kind: "CUSTOM_FORMAT", trashId: "cf-dv", name: "DV", ok: true, remoteId: 42 },
  ]);

  const post = fetchCalls.find((c) => c.method === "POST")!;
  assert.equal(post.headers.get("x-api-key"), "radarr-key");
  assert.equal(post.headers.get("content-type"), "application/json");
  assert.deepEqual(JSON.parse(post.body!), {
    name: "DV",
    includeCustomFormatWhenRenaming: false,
    specifications: [
      { name: "HDR", implementation: "ReleaseTitleSpecification", fields: [{ name: "value", value: 16 }] },
      { name: "already-array", fields: [{ name: "value", value: 3 }] },
      { name: "no-fields", fields: [] },
      "loose",
    ],
  });

  const app = findApp(spec.id, "")!;
  assert.equal(app.remoteId, 42);
  assert.equal(app.enabled, true);
  assert.equal(app.errorCount, 0);
  assert.equal(app.lastError, null);
  assert.ok(app.appliedAt instanceof Date);
});

test("a stored remoteId and a name-matched remote CF both take the PUT path — no duplicate POST", async () => {
  configureRadarr();
  const known = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-a", name: "A",
    payload: { trash_id: "cf-a", name: "A" },
  });
  seedApp(known.id, "", { remoteId: 7 });
  const nameMatched = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-b", name: "B",
    payload: { trash_id: "cf-b", name: "B" },
  });
  respond = router({
    [`GET ${RADARR}/api/v3/customformat`]: () => json([{ id: 9, name: "B" }]),
    [`PUT ${RADARR}/api/v3/customformat/7`]: () => json({ id: 7 }),
    [`PUT ${RADARR}/api/v3/customformat/9`]: () => json({ id: 9 }),
  });

  const results = await applyCustomFormats("RADARR", [known.id, nameMatched.id]);
  assert.deepEqual(
    results.map((r) => [r.trashId, r.ok, r.remoteId]),
    [["cf-a", true, 7], ["cf-b", true, 9]],
  );
  assert.equal(fetchCalls.filter((c) => c.method === "POST").length, 0);
  // PUT bodies embed the target id alongside the payload body.
  const putBodies = fetchCalls.filter((c) => c.method === "PUT").map((c) => JSON.parse(c.body!) as { id: number });
  assert.deepEqual(putBodies.map((b) => b.id), [7, 9]);
  // The name-matched spec's application now remembers the discovered remoteId.
  assert.equal(findApp(nameMatched.id, "")!.remoteId, 9);
});

test("PUT 404 recovers with a POST recreate and surfaces the recreated flag", async () => {
  configureRadarr();
  const spec = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-gone", name: "Gone",
    payload: { trash_id: "cf-gone", name: "Gone" },
  });
  seedApp(spec.id, "", { remoteId: 77 });
  respond = router({
    [`GET ${RADARR}/api/v3/customformat`]: () => json([]),
    [`PUT ${RADARR}/api/v3/customformat/77`]: () => new Response("NotFound", { status: 404 }),
    [`POST ${RADARR}/api/v3/customformat`]: () => json({ id: 88 }),
  });

  const results = await applyCustomFormats("RADARR", [spec.id]);
  assert.deepEqual(results, [
    { specId: spec.id, kind: "CUSTOM_FORMAT", trashId: "cf-gone", name: "Gone", ok: true, remoteId: 88, recreated: true },
  ]);
  // The recreate POST body must NOT carry the stale id.
  const post = fetchCalls.find((c) => c.method === "POST")!;
  assert.equal("id" in (JSON.parse(post.body!) as object), false);
  assert.equal(findApp(spec.id, "")!.remoteId, 88);
});

test("a stored remoteId now naming a DIFFERENT live CF is never PUT over; a same-name CF under a new id wins", async () => {
  configureRadarr();
  // Arr was reset: id 5 now belongs to an unrelated CF, and "A" was re-imported as id 12.
  const moved = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-a", name: "A",
    payload: { trash_id: "cf-a", name: "A" },
  });
  seedApp(moved.id, "", { remoteId: 5 });
  // Stored id 6 now names an unrelated CF and "B" exists nowhere → POST, not PUT /6.
  const reused = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-b", name: "B",
    payload: { trash_id: "cf-b", name: "B" },
  });
  seedApp(reused.id, "", { remoteId: 6 });
  respond = router({
    [`GET ${RADARR}/api/v3/customformat`]: () =>
      json([{ id: 5, name: "Unrelated" }, { id: 6, name: "Other" }, { id: 12, name: "A" }]),
    [`PUT ${RADARR}/api/v3/customformat/12`]: () => json({ id: 12 }),
    [`POST ${RADARR}/api/v3/customformat`]: () => json({ id: 13 }),
  });

  const results = await applyCustomFormats("RADARR", [moved.id, reused.id]);
  assert.deepEqual(
    results.map((r) => [r.trashId, r.ok, r.remoteId]),
    [["cf-a", true, 12], ["cf-b", true, 13]],
  );
  assert.deepEqual(
    fetchCalls.filter((c) => c.method !== "GET").map(callKey),
    [`PUT ${RADARR}/api/v3/customformat/12`, `POST ${RADARR}/api/v3/customformat`],
  );
  assert.equal(findApp(moved.id, "")!.remoteId, 12);
  assert.equal(findApp(reused.id, "")!.remoteId, 13);
});

test("a custom format TRaSH renamed upstream is renamed in place, not created a second time", async () => {
  configureRadarr();
  const spec = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-dv", name: "DV",
    payload: { trash_id: "cf-dv", name: "DV" },
  });
  let liveName = "";
  respond = router({
    [`GET ${RADARR}/api/v3/customformat`]: () => json(liveName ? [{ id: 5, name: liveName }] : []),
    [`POST ${RADARR}/api/v3/customformat`]: () => json({ id: 5 }),
    [`PUT ${RADARR}/api/v3/customformat/5`]: () => json({ id: 5 }),
  });
  await applyCustomFormats("RADARR", [spec.id]);
  assert.equal(findApp(spec.id, "")!.remoteName, "DV", "the pushed name is recorded");

  liveName = "DV";
  spec.name = "DV (Disk)";
  spec.payload = { trash_id: "cf-dv", name: "DV (Disk)" };
  fetchCalls.length = 0;
  const [result] = await applyCustomFormats("RADARR", [spec.id]);
  assert.deepEqual([result.ok, result.remoteId], [true, 5]);
  assert.deepEqual(fetchCalls.filter((c) => c.method !== "GET").map(callKey), [`PUT ${RADARR}/api/v3/customformat/5`]);
  assert.equal((JSON.parse(fetchCalls.find((c) => c.method === "PUT")!.body!) as { name: string }).name, "DV (Disk)");
  assert.equal(findApp(spec.id, "")!.remoteName, "DV (Disk)");
});

test("a quality profile TRaSH renamed upstream is renamed in place, and still scores a custom format not yet renamed", async () => {
  configureRadarr();
  const dv = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-dv", name: "DV new",
    payload: { trash_id: "cf-dv", name: "DV new", trash_scores: { default: 1500 } },
  });
  seedApp(dv.id, "", { remoteId: 21, remoteName: "DV old", appliedAt: new Date() });
  const qp = seedSpec({
    service: "RADARR", kind: "QUALITY_PROFILE", trashId: "qp-1", name: "P new",
    payload: { trash_id: "qp-1", name: "P new", items: [], formatItems: { DV: "cf-dv" } },
  });
  seedApp(qp.id, "", { remoteId: 12, remoteName: "P old", appliedAt: new Date() });
  respond = router({
    ...profileRoutes({ schemaItems: [], cfs: [{ id: 21, name: "DV old" }] }),
    [`GET ${RADARR}/api/v3/qualityprofile`]: () => json([{ id: 12, name: "P old", formatItems: [] }]),
    [`PUT ${RADARR}/api/v3/qualityprofile/12`]: () => json({ id: 12 }),
  });
  const [result] = await applyQualityProfiles("RADARR", [qp.id]);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(fetchCalls.filter((c) => c.method !== "GET").map(callKey), [`PUT ${RADARR}/api/v3/qualityprofile/12`]);
  const put = JSON.parse(fetchCalls.find((c) => c.method === "PUT")!.body!) as { name: string; formatItems: unknown };
  assert.equal(put.name, "P new");
  assert.deepEqual(put.formatItems, [{ format: 21, name: "DV old", score: 1500 }]);
  assert.equal(findApp(qp.id, "")!.remoteName, "P new");
});

test("resolveRemoteId trusts a stored id only while its live row carries the spec's name", () => {
  const byId = new Map([[1, "A"], [2, "Other"], [9, "B"]]);
  const byName = new Map([["A", 1], ["Other", 2], ["B", 9]]);
  assert.equal(resolveRemoteId(1, "A", byId, byName), 1); // stored + matching name
  assert.equal(resolveRemoteId(2, "B", byId, byName), 9); // stored id reused → name match wins
  assert.equal(resolveRemoteId(2, "C", byId, byName), null); // stored id reused, no name match → POST
  assert.equal(resolveRemoteId(77, "C", byId, byName), 77); // stored id gone → PUT/404/recreate
  assert.equal(resolveRemoteId(77, "B", byId, byName), 9); // stored id gone, same name elsewhere
  assert.equal(resolveRemoteId(null, "B", byId, byName), 9);
  assert.equal(resolveRemoteId(undefined, "C", byId, byName), null);
  assert.equal(resolveRemoteId(2, "C", byId, byName, "Other"), 2); // still the name we pushed → rename in place
  assert.equal(resolveRemoteId(2, "C", byId, byName, "Was C"), null); // another resource's name → never overwrite
  assert.equal(resolveRemoteId(2, "B", byId, byName, "Other"), 9); // the new name already exists → that one
});

test("a failed remote-CF prefetch fails the whole batch instead of blind-POSTing duplicates", async () => {
  configureRadarr();
  const a = seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-a" });
  const b = seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-b" });
  respond = router({
    [`GET ${RADARR}/api/v3/customformat`]: () => new Response("boom", { status: 500 }),
  });

  const results = await applyCustomFormats("RADARR", [a.id, b.id]);
  assert.deepEqual(
    results.map((r) => [r.trashId, r.ok, r.error]),
    [
      ["cf-a", false, "Could not read existing custom formats from the *arr instance"],
      ["cf-b", false, "Could not read existing custom formats from the *arr instance"],
    ],
  );
  assert.equal(fetchCalls.length, 1); // only the prefetch — no writes were attempted
  assert.ok(warns.some((w) => w.includes("[trash] failed to prefetch remote customformat list")));
  assert.equal(findApp(a.id, "")!.errorCount, 1);
  assert.equal(findApp(b.id, "")!.lastError, "Could not read existing custom formats from the *arr instance");
});

test("one failing spec doesn't abort its siblings, and the arr validation body is formatted into the error", async () => {
  configureRadarr();
  const failing = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-p", name: "P",
    payload: { trash_id: "cf-p", name: "P" },
  });
  const passing = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-q", name: "Q",
    payload: { trash_id: "cf-q", name: "Q" },
  });
  respond = router({
    [`GET ${RADARR}/api/v3/customformat`]: () => json([]),
    [`POST ${RADARR}/api/v3/customformat`]: (c) =>
      (JSON.parse(c.body!) as { name: string }).name === "P"
        ? json([{ propertyName: "Name", errorMessage: "Must be unique" }], 400)
        : json({ id: 5 }),
  });

  const results = await applyCustomFormats("RADARR", [failing.id, passing.id]);
  assert.deepEqual(
    results.map((r) => [r.trashId, r.ok, r.error ?? r.remoteId]),
    [["cf-p", false, "400 — Name: Must be unique"], ["cf-q", true, 5]],
  );
  assert.equal(findApp(failing.id, "")!.errorCount, 1);
  assert.ok(findApp(failing.id, "")!.lastErrorAt instanceof Date);
  assert.equal(findApp(passing.id, "")!.errorCount, 0);
});

test("the variant slug scopes settings, wire target, and application rows; unconfigured instances throw labeled errors", async () => {
  // Unconfigured: default and named instances raise distinct labels.
  await assert.rejects(() => applyCustomFormats("RADARR", []), /RADARR is not configured/);
  await assert.rejects(() => applyCustomFormats("RADARR", [], "uhd"), /RADARR \(uhd\) is not configured/);

  // Configured but no matching specs: empty result, no arr traffic.
  configureRadarr();
  assert.deepEqual(await applyCustomFormats("RADARR", ["no-such-spec"]), []);
  assert.equal(fetchCalls.length, 0);

  // The "anime" slug resolves the radarrAnime* Setting keys and stamps its own arrInstance.
  configureRadarrAnime();
  settings.set("arrRadarrInstances", JSON.stringify([{ slug: "anime", name: "Anime" }]));
  const spec = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-anime", name: "Anime CF",
    payload: { trash_id: "cf-anime", name: "Anime CF" },
  });
  respond = router({
    [`GET ${RADARR_ANIME}/api/v3/customformat`]: () => json([]),
    [`POST ${RADARR_ANIME}/api/v3/customformat`]: () => json({ id: 3 }),
  });
  const results = await applyCustomFormats("RADARR", [spec.id], "anime");
  assert.deepEqual(results.map((r) => [r.ok, r.remoteId]), [[true, 3]]);
  for (const c of fetchCalls) {
    assert.equal(c.url.origin, RADARR_ANIME);
    assert.equal(c.headers.get("x-api-key"), "anime-key");
  }
  assert.equal(findApp(spec.id, "anime")!.remoteId, 3);
  assert.equal(findApp(spec.id, ""), undefined); // never touches the default instance's rows
});

test("a slug the registry no longer lists is not configured: its leftover Url/ApiKey settings are never read, nothing is sent, nothing is recorded (guardrail 32)", async () => {
  configureRadarr();
  configureRadarrAnime(); // the rows a de-registered instance can leave behind
  const spec = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-gone", name: "Gone CF",
    payload: { trash_id: "cf-gone", name: "Gone CF" },
  });
  settingReads.length = 0;

  await assert.rejects(() => applyCustomFormats("RADARR", [spec.id], "anime"), /RADARR \(anime\) is not configured/);
  // applySpecs (the route's and the cron's entry) answers it without a row.
  const results = await applySpecs([spec.id], "anime");
  assert.deepEqual(results.map((r) => [r.ok, r.error]), [[false, "RADARR (anime) is not configured"]]);

  assert.equal(fetchCalls.length, 0, "nothing was sent to the de-registered instance");
  assert.deepEqual(settingReads.filter((k) => k.startsWith("radarrAnime")), [], "its Setting keys were never read");
  assert.equal(findApp(spec.id, "anime"), undefined, "no application row for an instance that is not there");
});

test("recordApply failure bookkeeping survives the update-P2025 → create-P2002 race and still counts this attempt", async () => {
  configureRadarr();
  const spec = seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-race" });
  respond = router({
    [`GET ${RADARR}/api/v3/customformat`]: () => new Response("down", { status: 503 }),
  });
  appCreateConflictOnce = true; // a concurrent writer wins the create between our update and create

  const results = await applyCustomFormats("RADARR", [spec.id]);
  assert.equal(results[0].ok, false);
  const app = findApp(spec.id, "")!;
  // Winner's create tallied 1; our follow-up update must increment on top of it
  // and overwrite lastError with THIS attempt's failure.
  assert.equal(app.errorCount, 2);
  assert.equal(app.lastError, "Could not read existing custom formats from the *arr instance");
});

// ── applyNaming ─────────────────────────────────────────────────────────────

test("Radarr naming merges the patch over the FULL fetched config (arr requires every field on PUT)", async () => {
  configureRadarr();
  const spec = seedSpec({
    service: "RADARR", kind: "NAMING", trashId: "default", name: "TRaSH Standard Naming",
    payload: { file: { standard: "STD-FMT" }, folder: { default: "FOLDER-FMT" } },
  });
  respond = router({
    [`GET ${RADARR}/api/v3/config/naming`]: () =>
      json({ id: 1, colonReplacementFormat: 4, renameMovies: false, standardMovieFormat: "old", movieFolderFormat: "old-folder" }),
    [`PUT ${RADARR}/api/v3/config/naming`]: () => json({}),
  });

  const results = await applyNaming("RADARR", [spec.id]);
  assert.deepEqual(results.map((r) => [r.ok, r.trashId]), [[true, "default"]]);
  const put = fetchCalls.find((c) => c.method === "PUT")!;
  assert.deepEqual(JSON.parse(put.body!), {
    id: 1,
    colonReplacementFormat: 4, // unrelated field preserved from the GET
    renameMovies: true,
    replaceIllegalCharacters: true,
    standardMovieFormat: "STD-FMT",
    movieFolderFormat: "FOLDER-FMT",
  });
  assert.ok(findApp(spec.id, "")!.appliedAt instanceof Date);
});

test("Sonarr naming descends nested episode variants to .default, keeps string forms, and shares one failure across the batch", async () => {
  configureSonarr();
  const spec = seedSpec({
    service: "SONARR", kind: "NAMING", trashId: "default", name: "TRaSH Standard Naming",
    payload: {
      series: { default: "SER-FMT" },
      season: { default: "SEA-FMT" },
      episodes: {
        standard: { default: "STD-FMT" }, // object keyed by variant → descend to .default
        daily: "DAILY-FMT",               // legacy string form → used directly
        anime: { default: "ANI-FMT" },
      },
    },
  });
  respond = router({
    [`GET ${SONARR}/api/v3/config/naming`]: () => json({ id: 3, keep: "me", renameEpisodes: false }),
    [`PUT ${SONARR}/api/v3/config/naming`]: () => json({}),
  });

  const results = await applyNaming("SONARR", [spec.id]);
  assert.equal(results[0].ok, true);
  const put = fetchCalls.find((c) => c.method === "PUT")!;
  assert.deepEqual(JSON.parse(put.body!), {
    id: 3,
    keep: "me",
    renameEpisodes: true,
    replaceIllegalCharacters: true,
    standardEpisodeFormat: "STD-FMT",
    dailyEpisodeFormat: "DAILY-FMT",
    animeEpisodeFormat: "ANI-FMT",
    seriesFolderFormat: "SER-FMT",
    seasonFolderFormat: "SEA-FMT",
  });

  // Failure path: an object error body is formatted "status — message" and
  // recorded against every spec in the batch.
  respond = router({
    [`GET ${SONARR}/api/v3/config/naming`]: () => json({ id: 3 }),
    [`PUT ${SONARR}/api/v3/config/naming`]: () => json({ message: "kaboom" }, 500),
  });
  const failed = await applyNaming("SONARR", [spec.id]);
  assert.deepEqual(failed.map((r) => [r.ok, r.error]), [[false, "500 — kaboom"]]);
  assert.equal(findApp(spec.id, "")!.errorCount, 1);
});

// ── applyQualitySizes ───────────────────────────────────────────────────────

test("quality sizes merge into the remote definitions with last-writer-wins per quality name", async () => {
  configureRadarr();
  const first = seedSpec({
    service: "RADARR", kind: "QUALITY_SIZE", trashId: "qs-a",
    payload: {
      trash_id: "qs-a",
      qualities: [
        { quality: "Bluray-1080p", min: 10, max: 100, preferred: 50 },
        { quality: "HDTV-720p", min: 1, max: 20 }, // no preferred → key stays absent
      ],
    },
  });
  const second = seedSpec({
    service: "RADARR", kind: "QUALITY_SIZE", trashId: "qs-b",
    payload: {
      trash_id: "qs-b",
      qualities: [{ quality: "Bluray-1080p", min: 55, max: 227, preferred: 194 }],
    },
  });
  respond = router({
    [`GET ${RADARR}/api/v3/qualitydefinition`]: () =>
      json([
        { id: 1, quality: { id: 10, name: "Bluray-1080p" }, title: "Bluray-1080p", weight: 1, minSize: 2, maxSize: 3, preferredSize: 2.5 },
        { id: 2, quality: { id: 11, name: "HDTV-720p" }, title: "HDTV-720p", weight: 2, minSize: 4, maxSize: 5 },
        { id: 3, quality: { id: 12, name: "Unknown" }, title: "Unknown", weight: 3, minSize: 0, maxSize: 1 },
      ]),
    [`PUT ${RADARR}/api/v3/qualitydefinition/update`]: () => json([]),
  });

  const results = await applyQualitySizes("RADARR", [first.id, second.id]);
  assert.deepEqual(results.map((r) => [r.trashId, r.ok]), [["qs-a", true], ["qs-b", true]]);
  const put = fetchCalls.find((c) => c.method === "PUT")!;
  assert.deepEqual(JSON.parse(put.body!), [
    // second spec overwrote the first's Bluray-1080p entry (last writer wins)
    { id: 1, quality: { id: 10, name: "Bluray-1080p" }, title: "Bluray-1080p", weight: 1, minSize: 55, maxSize: 227, preferredSize: 194 },
    { id: 2, quality: { id: 11, name: "HDTV-720p" }, title: "HDTV-720p", weight: 2, minSize: 1, maxSize: 20 },
    // qualities no spec references are passed back verbatim
    { id: 3, quality: { id: 12, name: "Unknown" }, title: "Unknown", weight: 3, minSize: 0, maxSize: 1 },
  ]);
});

test("quality-size specs merge in name order whatever order the store returns them, and a fully overridden spec says so", async () => {
  configureRadarr();
  // Seeded in REVERSE name order: the merge must not follow row order.
  const b = seedSpec({
    service: "RADARR", kind: "QUALITY_SIZE", trashId: "qs-b",
    payload: { trash_id: "qs-b", qualities: [{ quality: "Bluray-1080p", min: 55, max: 227, preferred: 194 }] },
  });
  const a = seedSpec({
    service: "RADARR", kind: "QUALITY_SIZE", trashId: "qs-a",
    payload: {
      trash_id: "qs-a",
      qualities: [
        { quality: "Bluray-1080p", min: 10, max: 100, preferred: 50 },
        { quality: "HDTV-720p", min: 1, max: 20 },
      ],
    },
  });
  // Sets only Bluray-1080p, which qs-b (later by name) sets again.
  const zero = seedSpec({
    service: "RADARR", kind: "QUALITY_SIZE", trashId: "qs-0",
    payload: { trash_id: "qs-0", qualities: [{ quality: "Bluray-1080p", min: 1, max: 2 }] },
  });
  respond = router({
    [`GET ${RADARR}/api/v3/qualitydefinition`]: () =>
      json([
        { id: 1, quality: { id: 10, name: "Bluray-1080p" }, title: "Bluray-1080p", weight: 1, minSize: 2, maxSize: 3 },
        { id: 2, quality: { id: 11, name: "HDTV-720p" }, title: "HDTV-720p", weight: 2, minSize: 4, maxSize: 5 },
      ]),
    [`PUT ${RADARR}/api/v3/qualitydefinition/update`]: () => json([]),
  });

  const results = await applyQualitySizes("RADARR", [b.id, a.id, zero.id]);
  const put = JSON.parse(fetchCalls.find((c) => c.method === "PUT")!.body!) as Array<Record<string, unknown>>;
  assert.deepEqual(
    put.map((row) => [row.title, row.minSize, row.maxSize, row.preferredSize]),
    [["Bluray-1080p", 55, 227, 194], ["HDTV-720p", 1, 20, undefined]],
  );
  assert.deepEqual(
    results.map((r) => [r.trashId, r.ok, r.supersededBy]),
    [["qs-0", true, ["qs-b"]], ["qs-a", true, undefined], ["qs-b", true, undefined]],
  );
});

// ── applyQualityProfiles / buildProfileBody ─────────────────────────────────

test("applyQualityProfiles builds the full body: schema carry, allowed items, group cutoff, scores, trash_id mapping, dep auto-apply", async () => {
  configureRadarr();
  const cfDv = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-dv", name: "DV",
    payload: { trash_id: "cf-dv", name: "DV", trash_scores: { default: 1500, "sqp-1-1080p": 1000 } },
  });
  seedApp(cfDv.id, "", { remoteId: 21 }); // already applied on this instance
  const cfBad = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-bad", name: "BadCF",
    payload: { trash_id: "cf-bad", name: "BadCF", trash_scores: { default: -10000 } },
  });
  const qp = seedSpec({
    service: "RADARR", kind: "QUALITY_PROFILE", trashId: "qp-1", name: "SQP-1",
    payload: {
      trash_id: "qp-1",
      name: "SQP-1",
      upgradeAllowed: true,
      cutoff: "WEB 1080p",
      cutoffFormatScore: 10000,
      minFormatScore: 0,
      minUpgradeFormatScore: 5000,
      language: "any",
      trash_score_set: "sqp-1-1080p", // upstream's key (sqp-1-1080p.json)
      items: [
        { name: "Bluray-1080p", allowed: true },
        { name: "WEB 1080p", allowed: true, items: ["WEBDL-1080p", "WEBRip-1080p"] },
        { name: "DVD", allowed: false },
      ],
      formatItems: { DV: "cf-dv", BadCF: "cf-bad" },
    },
  });

  // Remote CF list is stateful: the dependency cascade POSTs BadCF, and the
  // later remoteCfs read must see it to build formatItems.
  const remoteCfList: Array<{ id: number; name: string; specifications?: unknown[] }> = [
    { id: 21, name: "DV" },
    // A CF Summonarr never applied, carrying trash_id metadata in its spec fields.
    { id: 50, name: "External", specifications: [{ fields: [{ name: "trash_id", value: "cf-ext" }] }] },
  ];
  respond = router({
    [`GET ${RADARR}/api/v3/qualityprofile`]: () => json([]),
    [`GET ${RADARR}/api/v3/qualityprofile/schema`]: () =>
      json({
        schemaExtra: "carried",
        upgradeAllowed: false,
        minFormatScore: 99,
        items: [
          { quality: { id: 1, name: "DVD" }, allowed: false },
          { quality: { id: 2, name: "Bluray-1080p" }, allowed: false },
          {
            id: 1001, name: "WEB 1080p", allowed: false,
            items: [
              { quality: { id: 3, name: "WEBDL-1080p" }, allowed: false },
              { quality: { id: 4, name: "WEBRip-1080p" }, allowed: false },
              { quality: { id: 5, name: "WEBDL-720p" }, allowed: false },
            ],
          },
          { id: 1002, name: "Legacy Group", allowed: false, items: [{ quality: { id: 6, name: "SDTV" }, allowed: false }] },
        ],
        formatItems: [],
      }),
    [`GET ${RADARR}/api/v3/language`]: () => json([{ id: 1, name: "English" }, { id: 2, name: "Any" }]),
    [`GET ${RADARR}/api/v3/customformat`]: () => json(remoteCfList),
    [`POST ${RADARR}/api/v3/customformat`]: (c) => {
      remoteCfList.push({ id: 33, name: (JSON.parse(c.body!) as { name: string }).name });
      return json({ id: 33 });
    },
    [`POST ${RADARR}/api/v3/qualityprofile`]: () => json({ id: 61 }),
  });

  const results = await applyQualityProfiles("RADARR", [qp.id]);
  assert.deepEqual(results, [
    { specId: qp.id, kind: "QUALITY_PROFILE", trashId: "qp-1", name: "SQP-1", ok: true, remoteId: 61 },
  ]);

  const post = fetchCalls.find((c) => callKey(c) === `POST ${RADARR}/api/v3/qualityprofile`)!;
  const body = JSON.parse(post.body!) as Record<string, unknown>;
  assert.equal(body.schemaExtra, "carried"); // schema fields not overridden survive
  assert.equal(body.name, "SQP-1");
  assert.equal(body.upgradeAllowed, true);
  assert.equal(body.minFormatScore, 0); // profile value beats the schema's 99
  assert.equal(body.cutoffFormatScore, 10000);
  assert.equal(body.minUpgradeFormatScore, 5000);
  assert.equal(body.cutoff, 1001); // the WEB 1080p GROUP id, not a quality id
  assert.deepEqual(body.language, { id: 2, name: "Any" });
  // Built from the TRaSH profile: its ranking (best first) reversed into the
  // API's worst-first order, its groups' members, and every schema quality it
  // doesn't name kept once, disallowed, at the low end.
  assert.deepEqual(body.items, [
    { quality: { id: 5, name: "WEBDL-720p" }, allowed: false }, // in the schema's WEB 1080p group, not TRaSH's
    { id: 1002, name: "Legacy Group", allowed: false, items: [{ quality: { id: 6, name: "SDTV" }, allowed: false }] },
    { quality: { id: 1, name: "DVD" }, allowed: false },
    {
      id: 1001, name: "WEB 1080p", allowed: true,
      items: [
        { quality: { id: 3, name: "WEBDL-1080p" }, allowed: true },
        { quality: { id: 4, name: "WEBRip-1080p" }, allowed: true },
      ],
    },
    { quality: { id: 2, name: "Bluray-1080p" }, allowed: true },
  ]);
  assert.deepEqual(body.formatItems, [
    { format: 21, name: "DV", score: 1000 },       // score_set beats default (1500)
    { format: 50, name: "External", score: 0 },    // trash_id-mapped but unreferenced → 0
    { format: 33, name: "BadCF", score: -10000 },  // no score_set entry → default
  ]);

  // The missing dependency CF was auto-applied on this instance before the profile.
  assert.equal(findApp(cfBad.id, "")!.remoteId, 33);
  assert.equal(findApp(qp.id, "")!.remoteId, 61);

  // The scores above came from rows already in memory. Per profile, the
  // referenced CUSTOM_FORMAT specs are read BY trashId exactly ONCE from
  // TrashSpec (the specs-missing-an-application query; the applied ones ride
  // along on the application read) — buildProfileBody used to re-read the
  // identical set, payload JSON included, a further time just to pick out
  // trash_scores. The cascade's own by-id load of the missing spec is a
  // different read and is not counted here.
  const cfReads = specFindManyWheres.filter((w) => w?.kind === "CUSTOM_FORMAT" && w.trashId !== undefined);
  assert.equal(cfReads.length, 1, `expected one trashId-keyed CUSTOM_FORMAT read per profile, saw ${JSON.stringify(cfReads)}`);
  assert.deepEqual(cfReads[0], {
    service: "RADARR",
    kind: "CUSTOM_FORMAT",
    trashId: { in: ["cf-bad"] }, // cf-dv is already applied, so it is not re-read here either
  });
});

test("a failed remote-profile prefetch fails the profile batch with its own sentinel error", async () => {
  configureRadarr();
  const qp = seedSpec({
    service: "RADARR", kind: "QUALITY_PROFILE", trashId: "qp-1", name: "SQP-1",
    payload: { trash_id: "qp-1", name: "SQP-1" },
  });
  respond = router({
    [`GET ${RADARR}/api/v3/qualityprofile`]: () => new Response("down", { status: 503 }),
  });
  const results = await applyQualityProfiles("RADARR", [qp.id]);
  assert.deepEqual(
    results.map((r) => [r.ok, r.error]),
    [[false, "Could not read existing quality profiles from the *arr instance"]],
  );
  assert.equal(fetchCalls.length, 1); // schema/language/cf reads never happen
  assert.ok(warns.some((w) => w.includes("[trash] failed to prefetch remote qualityprofile list")));
});

// A quality profile whose only referenced CF is applied, so no cascade runs:
// these tests read the body the profile POSTs.
function profileRoutes(opts: {
  schemaItems: unknown[];
  cfs?: unknown[];
}): Record<string, (call: ScriptedCall) => Response> {
  return {
    [`GET ${RADARR}/api/v3/qualityprofile`]: () => json([]),
    [`GET ${RADARR}/api/v3/qualityprofile/schema`]: () => json({ items: opts.schemaItems, formatItems: [] }),
    [`GET ${RADARR}/api/v3/language`]: () => json([]),
    [`GET ${RADARR}/api/v3/customformat`]: () => json(opts.cfs ?? []),
    [`POST ${RADARR}/api/v3/qualityprofile`]: () => json({ id: 70 }),
  };
}
function postedProfile(): Record<string, unknown> {
  const post = fetchCalls.find((c) => callKey(c) === `POST ${RADARR}/api/v3/qualityprofile`)!;
  return JSON.parse(post.body!) as Record<string, unknown>;
}

test("a stored CF remoteId is re-checked against the live list: the CF's score follows its name, never the stale id", async () => {
  configureRadarr();
  // Applied as id 21, but the arr was reset: id 21 is now an unrelated CF and
  // "DV" lives at id 40.
  const cfDv = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-dv", name: "DV",
    payload: { trash_id: "cf-dv", name: "DV", trash_scores: { default: 1500 } },
  });
  seedApp(cfDv.id, "", { remoteId: 21 });
  const qp = seedSpec({
    service: "RADARR", kind: "QUALITY_PROFILE", trashId: "qp-1", name: "P",
    payload: { trash_id: "qp-1", name: "P", items: [], formatItems: { DV: "cf-dv" } },
  });
  respond = router(profileRoutes({
    schemaItems: [],
    cfs: [{ id: 21, name: "Unrelated" }, { id: 40, name: "DV" }],
  }));

  const results = await applyQualityProfiles("RADARR", [qp.id]);
  assert.equal(results[0].ok, true);
  assert.deepEqual(postedProfile().formatItems, [
    { format: 21, name: "Unrelated", score: 0 },
    { format: 40, name: "DV", score: 1500 },
  ]);
  // Found by name, so no cascade re-applied it.
  assert.equal(fetchCalls.some((c) => callKey(c) === `POST ${RADARR}/api/v3/customformat`), false);
});

test("a stored CF remoteId the live list no longer has is treated as unapplied and cascades", async () => {
  configureRadarr();
  const cfDv = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-dv", name: "DV",
    payload: { trash_id: "cf-dv", name: "DV", trash_scores: { default: 1500 } },
  });
  seedApp(cfDv.id, "", { remoteId: 21 });
  const qp = seedSpec({
    service: "RADARR", kind: "QUALITY_PROFILE", trashId: "qp-1", name: "P",
    payload: { trash_id: "qp-1", name: "P", items: [], formatItems: { DV: "cf-dv" } },
  });
  const cfs: Array<{ id: number; name: string }> = [];
  respond = router({
    ...profileRoutes({ schemaItems: [] }),
    [`GET ${RADARR}/api/v3/customformat`]: () => json(cfs),
    // The cascade PUTs the stored id, gets a 404, and recreates.
    [`PUT ${RADARR}/api/v3/customformat/21`]: () => new Response("NotFound", { status: 404 }),
    [`POST ${RADARR}/api/v3/customformat`]: () => {
      cfs.push({ id: 41, name: "DV" });
      return json({ id: 41 });
    },
  });

  await applyQualityProfiles("RADARR", [qp.id]);
  assert.deepEqual(postedProfile().formatItems, [{ format: 41, name: "DV", score: 1500 }]);
  assert.equal(findApp(cfDv.id, "")!.remoteId, 41);
});

test("profile items follow TRaSH's grouping and ranking: a TRaSH-only group is built and can be the cutoff", async () => {
  configureRadarr();
  // TRaSH's anime-remux-1080p shape: "Remux 1080p" is a group the arr's schema
  // doesn't have, and it is the cutoff; its "WEB 1080p" also takes HDTV-1080p.
  const qp = seedSpec({
    service: "RADARR", kind: "QUALITY_PROFILE", trashId: "qp-anime", name: "Remux-1080p - Anime",
    payload: {
      trash_id: "qp-anime",
      name: "Remux-1080p - Anime",
      cutoff: "Remux 1080p",
      items: [
        { name: "Remux 1080p", allowed: true, items: ["Remux-1080p", "Bluray-1080p"] },
        { name: "WEB 1080p", allowed: true, items: ["HDTV-1080p", "WEBRip-1080p", "WEBDL-1080p"] },
        { name: "DVD", allowed: false },
        { name: "Not A Quality", allowed: true }, // unknown to the arr: skipped
        { name: "Unknown", allowed: false },
      ],
      formatItems: {},
    },
  });
  // The arr's schema, worst first.
  respond = router(profileRoutes({
    schemaItems: [
      { quality: { id: 0, name: "Unknown" }, items: [], allowed: false },
      { quality: { id: 2, name: "DVD" }, items: [], allowed: false },
      { quality: { id: 9, name: "HDTV-1080p" }, items: [], allowed: false },
      {
        id: 1003, name: "WEB 1080p", allowed: false,
        items: [
          { quality: { id: 3, name: "WEBDL-1080p" }, items: [], allowed: false },
          { quality: { id: 15, name: "WEBRip-1080p" }, items: [], allowed: false },
        ],
      },
      { quality: { id: 7, name: "Bluray-1080p" }, items: [], allowed: false },
      { quality: { id: 30, name: "Remux-1080p" }, items: [], allowed: false },
    ],
  }));

  await applyQualityProfiles("RADARR", [qp.id]);
  const body = postedProfile();
  assert.deepEqual(body.items, [
    { quality: { id: 0, name: "Unknown" }, items: [], allowed: false },
    { quality: { id: 2, name: "DVD" }, items: [], allowed: false },
    {
      id: 1003, name: "WEB 1080p", allowed: true,
      items: [
        { quality: { id: 9, name: "HDTV-1080p" }, items: [], allowed: true },
        { quality: { id: 15, name: "WEBRip-1080p" }, items: [], allowed: true },
        { quality: { id: 3, name: "WEBDL-1080p" }, items: [], allowed: true },
      ],
    },
    {
      id: 1004, name: "Remux 1080p", allowed: true, // fresh id above every schema group id
      items: [
        { quality: { id: 30, name: "Remux-1080p" }, items: [], allowed: true },
        { quality: { id: 7, name: "Bluray-1080p" }, items: [], allowed: true },
      ],
    },
  ]);
  assert.equal(body.cutoff, 1004);
});

test("a quality TRaSH lists on its own is allowed even where the schema nests it in a group TRaSH doesn't name", async () => {
  configureRadarr();
  const qp = seedSpec({
    service: "RADARR", kind: "QUALITY_PROFILE", trashId: "qp-web", name: "WEB only",
    payload: {
      trash_id: "qp-web",
      name: "WEB only",
      cutoff: "WEBDL-1080p",
      items: [{ name: "WEBDL-1080p", allowed: true }],
      formatItems: {},
    },
  });
  respond = router(profileRoutes({
    schemaItems: [
      {
        id: 1001, name: "WEB 1080p", allowed: false,
        items: [
          { quality: { id: 3, name: "WEBDL-1080p" }, items: [], allowed: false },
          { quality: { id: 15, name: "WEBRip-1080p" }, items: [], allowed: false },
        ],
      },
    ],
  }));

  await applyQualityProfiles("RADARR", [qp.id]);
  const body = postedProfile();
  assert.deepEqual(body.items, [
    { quality: { id: 15, name: "WEBRip-1080p" }, items: [], allowed: false },
    { quality: { id: 3, name: "WEBDL-1080p" }, items: [], allowed: true },
  ]);
  assert.equal(body.cutoff, 3);
});

test("a profile PUT targets the stored profile even when the arr's schema carries an id, and a POST sends none", async () => {
  configureRadarr();
  const known = seedSpec({
    service: "RADARR", kind: "QUALITY_PROFILE", trashId: "qp-known", name: "Known",
    payload: { trash_id: "qp-known", name: "Known", items: [], formatItems: {} },
  });
  seedApp(known.id, "", { remoteId: 12 });
  const fresh = seedSpec({
    service: "RADARR", kind: "QUALITY_PROFILE", trashId: "qp-new", name: "New",
    payload: { trash_id: "qp-new", name: "New", items: [], formatItems: {} },
  });
  respond = router({
    ...profileRoutes({ schemaItems: [] }),
    [`GET ${RADARR}/api/v3/qualityprofile`]: () => json([{ id: 12, name: "Known" }]),
    // The schema endpoint answers with a default id, as a resource does.
    [`GET ${RADARR}/api/v3/qualityprofile/schema`]: () => json({ id: 0, items: [], formatItems: [] }),
    [`PUT ${RADARR}/api/v3/qualityprofile/12`]: () => json({ id: 12 }),
  });

  const results = await applyQualityProfiles("RADARR", [known.id, fresh.id]);
  assert.deepEqual(results.map((r) => [r.trashId, r.ok, r.remoteId]), [["qp-known", true, 12], ["qp-new", true, 70]]);
  const put = fetchCalls.find((c) => callKey(c) === `PUT ${RADARR}/api/v3/qualityprofile/12`)!;
  assert.equal((JSON.parse(put.body!) as { id: unknown }).id, 12);
  assert.equal("id" in postedProfile(), false, "a new profile's POST carries no id");
});

test("a custom format the admin stopped managing is never pushed by a profile, though its live CF keeps its score", async () => {
  configureRadarr();
  const live = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-live", name: "Live",
    payload: { trash_id: "cf-live", name: "Live", trash_scores: { default: 50 } },
  });
  seedApp(live.id, "", { enabled: false, remoteId: 21 });
  // Disabled, and gone from the arr: a profile must not bring it back.
  const gone = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-gone", name: "Gone",
    payload: { trash_id: "cf-gone", name: "Gone", trash_scores: { default: 70 } },
  });
  seedApp(gone.id, "", { enabled: false, remoteId: 99 });
  const qp = seedSpec({
    service: "RADARR", kind: "QUALITY_PROFILE", trashId: "qp-1", name: "P",
    payload: { trash_id: "qp-1", name: "P", items: [], formatItems: { Live: "cf-live", Gone: "cf-gone" } },
  });
  respond = router(profileRoutes({ schemaItems: [], cfs: [{ id: 21, name: "Live" }] }));

  const results = await applyQualityProfiles("RADARR", [qp.id]);
  assert.equal(results[0].ok, true);
  assert.deepEqual(postedProfile().formatItems, [{ format: 21, name: "Live", score: 50 }]);
  assert.equal(
    fetchCalls.some((c) => c.url.pathname.startsWith("/api/v3/customformat") && c.method !== "GET"),
    false,
    "no custom format was written",
  );
  assert.equal(findApp(gone.id, "")!.appliedAt, null);
  assert.equal(findApp(gone.id, "")!.errorCount, 0);
});

test("mapping remote CFs to scores is linear in what the arr sends (guardrail 5i)", async () => {
  configureRadarr();
  const qp = seedSpec({
    service: "RADARR", kind: "QUALITY_PROFILE", trashId: "qp-1", name: "P",
    payload: { trash_id: "qp-1", name: "P", items: [], formatItems: {} },
  });
  // Every remote CF carries its own trash_id field, so each becomes a mapping.
  const N = 2000;
  const cfs = Array.from({ length: N }, (_, i) => ({
    id: i + 1, name: `CF ${i}`, specifications: [{ fields: [{ name: "trash_id", value: `t-${i}` }] }],
  }));
  respond = router(profileRoutes({ schemaItems: [], cfs }));

  // Count every step taken through any Map iterator while the body is built.
  const proto = Map.prototype as unknown as Record<PropertyKey, unknown>;
  const original = proto.entries as (this: Map<unknown, unknown>) => Iterator<unknown>;
  let steps = 0;
  function counting(this: Map<unknown, unknown>) {
    const it = original.call(this);
    return { next() { steps++; return it.next(); }, [Symbol.iterator]() { return this; } };
  }
  proto.entries = counting;
  proto[Symbol.iterator] = counting;
  try {
    await applyQualityProfiles("RADARR", [qp.id]);
  } finally {
    proto.entries = original;
    proto[Symbol.iterator] = original;
  }
  assert.equal((postedProfile().formatItems as unknown[]).length, N);
  assert.ok(steps < 20 * N, `expected O(N) map steps, saw ${steps} for ${N} CFs`);
});

test("an applied CF-Group's custom formats score in every profile its quality_profiles.include names", async () => {
  configureRadarr();
  const brDisk = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-brdisk", name: "BR-DISK",
    payload: { trash_id: "cf-brdisk", name: "BR-DISK", trash_scores: { default: -10000, "sqp-1": -20000 } },
  });
  seedApp(brDisk.id, "", { remoteId: 31, appliedAt: new Date() });
  const lq = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-lq", name: "LQ",
    payload: { trash_id: "cf-lq", name: "LQ", trash_scores: { default: -10000 } },
  });
  seedApp(lq.id, "", { remoteId: 32, appliedAt: new Date() });
  const other = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-other", name: "Other",
    payload: { trash_id: "cf-other", name: "Other", trash_scores: { default: 77 } },
  });
  seedApp(other.id, "", { remoteId: 33, appliedAt: new Date() });
  // A member the admin paused: its group never pushed it, so the profile
  // leaves its score alone.
  const threeD = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-3d", name: "3D",
    payload: { trash_id: "cf-3d", name: "3D", trash_scores: { default: -10000 } },
  });
  seedApp(threeD.id, "", { enabled: false, remoteId: 34, appliedAt: new Date() });
  const unwanted = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT_GROUP", trashId: "grp-unwanted", name: "Unwanted",
    payload: {
      trash_id: "grp-unwanted", name: "Unwanted",
      custom_formats: [{ name: "BR-DISK", trash_id: "cf-brdisk", required: true }, { name: "LQ", trash_id: "cf-lq", required: false }, { name: "3D", trash_id: "cf-3d" }],
      quality_profiles: { include: { "SQP-1": "qp-1" } },
    },
  });
  seedApp(unwanted.id, "", { appliedAt: new Date() });
  // A group that includes another profile, and one this profile is in but
  // whose application is disabled: neither scores here.
  const elsewhere = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT_GROUP", trashId: "grp-else", name: "Else",
    payload: { trash_id: "grp-else", name: "Else", custom_formats: [{ trash_id: "cf-other" }], quality_profiles: { include: { X: "qp-x" } } },
  });
  seedApp(elsewhere.id, "", { appliedAt: new Date() });
  const paused = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT_GROUP", trashId: "grp-paused", name: "Paused",
    payload: { trash_id: "grp-paused", name: "Paused", custom_formats: [{ trash_id: "cf-other" }], quality_profiles: { include: { "SQP-1": "qp-1" } } },
  });
  seedApp(paused.id, "", { enabled: false, appliedAt: new Date() });
  const qp = seedSpec({
    service: "RADARR", kind: "QUALITY_PROFILE", trashId: "qp-1", name: "SQP-1",
    payload: { trash_id: "qp-1", name: "SQP-1", trash_score_set: "sqp-1", items: [], formatItems: {} },
  });
  respond = router(profileRoutes({
    schemaItems: [],
    cfs: [{ id: 31, name: "BR-DISK" }, { id: 32, name: "LQ" }, { id: 33, name: "Other" }, { id: 34, name: "3D" }],
  }));

  const results = await applyQualityProfiles("RADARR", [qp.id]);
  assert.equal(results[0].ok, true);
  assert.deepEqual(postedProfile().formatItems, [
    { format: 31, name: "BR-DISK", score: -20000 }, // the profile's score set
    { format: 32, name: "LQ", score: -10000 },      // its default
    { format: 33, name: "Other", score: 0 },        // no applied group of this profile lists it
    { format: 34, name: "3D", score: 0 },           // paused member: not managed here
  ]);
});

test("a cascaded custom format that fails, or a trash_id missing from the catalog, is a warning on the written profile", async () => {
  configureRadarr();
  const bad = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-bad", name: "BadCF",
    payload: { trash_id: "cf-bad", name: "BadCF", trash_scores: { default: -10000 } },
  });
  const qp = seedSpec({
    service: "RADARR", kind: "QUALITY_PROFILE", trashId: "qp-1", name: "P",
    payload: { trash_id: "qp-1", name: "P", items: [], formatItems: { BadCF: "cf-bad", Ghost: "cf-ghost" } },
  });
  respond = router({
    ...profileRoutes({ schemaItems: [] }),
    [`POST ${RADARR}/api/v3/customformat`]: () => new Response(JSON.stringify([{ propertyName: "Name", errorMessage: "broken" }]), { status: 400 }),
  });

  const results = await applyQualityProfiles("RADARR", [qp.id]);
  assert.equal(results[0].ok, true);
  assert.equal(results[0].remoteId, 70);
  const w = results[0].warnings ?? [];
  assert.equal(w.length, 2, JSON.stringify(w));
  assert.ok(w[0].includes("BadCF") && w[0].includes("broken"), w[0]);
  assert.ok(w[1].includes("cf-ghost"), w[1]);
  assert.equal(findApp(bad.id, "")!.errorCount, 1);
});

test("a profile keeps the arr's own score for every custom format its TRaSH set doesn't manage", async () => {
  configureRadarr();
  const dv = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-dv", name: "DV",
    payload: { trash_id: "cf-dv", name: "DV", trash_scores: { default: 1500 } },
  });
  seedApp(dv.id, "", { remoteId: 21, appliedAt: new Date() });
  const qp = seedSpec({
    service: "RADARR", kind: "QUALITY_PROFILE", trashId: "qp-1", name: "P",
    payload: { trash_id: "qp-1", name: "P", items: [], formatItems: { DV: "cf-dv" } },
  });
  seedApp(qp.id, "", { remoteId: 12, appliedAt: new Date() });
  respond = router({
    ...profileRoutes({
      schemaItems: [],
      cfs: [
        { id: 21, name: "DV" },
        { id: 22, name: "Mine" },
        { id: 23, name: "Tagged", specifications: [{ fields: [{ name: "trash_id", value: "cf-unref" }] }] },
        { id: 24, name: "Brand new" },
      ],
    }),
    [`GET ${RADARR}/api/v3/qualityprofile`]: () => json([{
      id: 12, name: "P",
      formatItems: [
        { format: 21, name: "DV", score: 5 },
        { format: 22, name: "Mine", score: 50 },
        { format: 23, name: "Tagged", score: -3 },
        { format: "junk", score: 9 },
      ],
    }]),
    [`PUT ${RADARR}/api/v3/qualityprofile/12`]: () => json({ id: 12 }),
  });

  const results = await applyQualityProfiles("RADARR", [qp.id]);
  assert.equal(results[0].ok, true);
  const put = fetchCalls.find((c) => callKey(c) === `PUT ${RADARR}/api/v3/qualityprofile/12`)!;
  assert.deepEqual((JSON.parse(put.body!) as { formatItems: unknown }).formatItems, [
    { format: 21, name: "DV", score: 1500 },     // managed: TRaSH's score
    { format: 22, name: "Mine", score: 50 },     // the admin's own score kept
    { format: 23, name: "Tagged", score: -3 },   // trash_id-tagged but not in this profile: kept
    { format: 24, name: "Brand new", score: 0 }, // not on the profile yet
  ]);
});

test("a custom format Summonarr manages that the profile's TRaSH set no longer scores is reset to 0, never left at its old score", async () => {
  configureRadarr();
  const dv = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-dv", name: "DV",
    payload: { trash_id: "cf-dv", name: "DV", trash_scores: { default: 1500 } },
  });
  seedApp(dv.id, "", { remoteId: 21, appliedAt: new Date() });
  // Dropped from the profile upstream (or from a group no longer applied), but
  // still applied on the instance: its old TRaSH score must not stay.
  const dropped = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-dropped", name: "Dropped",
    payload: { trash_id: "cf-dropped", name: "Dropped", trash_scores: { default: -10000 } },
  });
  seedApp(dropped.id, "", { remoteId: 25, appliedAt: new Date() });
  // A member of a group the admin PAUSED for this profile: kept as it is.
  const held = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-held", name: "Held",
    payload: { trash_id: "cf-held", name: "Held", trash_scores: { default: -500 } },
  });
  seedApp(held.id, "", { remoteId: 26, appliedAt: new Date() });
  const pausedGroup = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT_GROUP", trashId: "grp-held", name: "Held group",
    payload: { trash_id: "grp-held", name: "Held group", custom_formats: [{ trash_id: "cf-held" }], quality_profiles: { include: { P: "qp-1" } } },
  });
  seedApp(pausedGroup.id, "", { enabled: false, appliedAt: new Date() });
  // A custom format whose own application the admin paused: kept as it is.
  const paused = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-paused", name: "Paused",
    payload: { trash_id: "cf-paused", name: "Paused", trash_scores: { default: -700 } },
  });
  seedApp(paused.id, "", { enabled: false, remoteId: 27, appliedAt: new Date() });
  const qp = seedSpec({
    service: "RADARR", kind: "QUALITY_PROFILE", trashId: "qp-1", name: "P",
    payload: { trash_id: "qp-1", name: "P", items: [], formatItems: { DV: "cf-dv" } },
  });
  seedApp(qp.id, "", { remoteId: 12, appliedAt: new Date() });
  respond = router({
    ...profileRoutes({
      schemaItems: [],
      cfs: [
        { id: 21, name: "DV" },
        { id: 22, name: "Mine" },
        { id: 25, name: "Dropped" },
        { id: 26, name: "Held" },
        { id: 27, name: "Paused" },
      ],
    }),
    [`GET ${RADARR}/api/v3/qualityprofile`]: () => json([{
      id: 12, name: "P",
      formatItems: [
        { format: 21, name: "DV", score: 1500 },
        { format: 22, name: "Mine", score: 40 },
        { format: 25, name: "Dropped", score: -10000 },
        { format: 26, name: "Held", score: -500 },
        { format: 27, name: "Paused", score: -700 },
      ],
    }]),
    [`PUT ${RADARR}/api/v3/qualityprofile/12`]: () => json({ id: 12 }),
  });

  const results = await applyQualityProfiles("RADARR", [qp.id]);
  assert.equal(results[0].ok, true);
  const put = fetchCalls.find((c) => callKey(c) === `PUT ${RADARR}/api/v3/qualityprofile/12`)!;
  assert.deepEqual((JSON.parse(put.body!) as { formatItems: unknown }).formatItems, [
    { format: 21, name: "DV", score: 1500 },
    { format: 22, name: "Mine", score: 40 },        // the admin's own CF: kept
    { format: 25, name: "Dropped", score: 0 },      // no longer scored by TRaSH: reset
    { format: 26, name: "Held", score: -500 },      // paused group's member: kept
    { format: 27, name: "Paused", score: -700 },    // paused custom format: kept
  ]);
});

// ── applyCustomFormatGroups ─────────────────────────────────────────────────

test("a group cascades its member CFs through one apply batch and records only the group result", async () => {
  configureRadarr();
  const memberDv = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-dv", name: "DV",
    payload: { trash_id: "cf-dv", name: "DV" },
  });
  const memberOpt = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-opt", name: "Opt",
    payload: { trash_id: "cf-opt", name: "Opt" },
  });
  const group = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT_GROUP", trashId: "grp-hdr", name: "HDR Formats",
    payload: {
      trash_id: "grp-hdr",
      name: "HDR Formats",
      custom_formats: [
        { name: "DV", trash_id: "cf-dv", required: true },
        { name: "Opt", trash_id: "cf-opt", required: false },
      ],
    },
  });
  let nextId = 100;
  respond = router({
    [`GET ${RADARR}/api/v3/customformat`]: () => json([]),
    [`POST ${RADARR}/api/v3/customformat`]: () => json({ id: ++nextId }),
  });

  const results = await applyCustomFormatGroups("RADARR", [group.id]);
  // Only the group's own result is returned — member results are internal.
  assert.deepEqual(results, [
    { specId: group.id, kind: "CUSTOM_FORMAT_GROUP", trashId: "grp-hdr", name: "HDR Formats", ok: true },
  ]);
  // Both members were pushed exactly once.
  const postedNames = fetchCalls
    .filter((c) => c.method === "POST")
    .map((c) => (JSON.parse(c.body!) as { name: string }).name);
  assert.deepEqual(postedNames.sort(), ["DV", "Opt"]);
  assert.ok(findApp(memberDv.id, "")!.remoteId);
  assert.ok(findApp(memberOpt.id, "")!.remoteId);
  const groupApp = findApp(group.id, "")!;
  assert.equal(groupApp.remoteId, null); // groups have no arr-side resource
  assert.ok(groupApp.appliedAt instanceof Date);
});

test("group rollup: a required member failure fails the group; an optional member failure does not", async () => {
  configureRadarr();
  seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-reqok", name: "ReqOk", payload: { trash_id: "cf-reqok", name: "ReqOk" } });
  seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-optfail", name: "OptFail", payload: { trash_id: "cf-optfail", name: "OptFail" } });
  seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-reqfail", name: "ReqFail", payload: { trash_id: "cf-reqfail", name: "ReqFail" } });
  const g1 = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT_GROUP", trashId: "grp-1", name: "G1",
    payload: {
      trash_id: "grp-1", name: "G1",
      custom_formats: [
        { name: "ReqOk", trash_id: "cf-reqok", required: true },
        { name: "OptFail", trash_id: "cf-optfail", required: false },
      ],
    },
  });
  const g2 = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT_GROUP", trashId: "grp-2", name: "G2",
    payload: {
      trash_id: "grp-2", name: "G2",
      custom_formats: [{ name: "ReqFail", trash_id: "cf-reqfail", required: true }],
    },
  });
  respond = router({
    [`GET ${RADARR}/api/v3/customformat`]: () => json([]),
    [`POST ${RADARR}/api/v3/customformat`]: (c) =>
      (JSON.parse(c.body!) as { name: string }).name === "ReqOk"
        ? json({ id: 11 })
        : new Response("boom", { status: 500 }),
  });

  const results = await applyCustomFormatGroups("RADARR", [g1.id, g2.id]);
  assert.deepEqual(
    results.map((r) => [r.trashId, r.ok, r.error]),
    [
      ["grp-1", true, undefined],
      ["grp-2", false, "Required CF apply failed: ReqFail"],
    ],
  );
  assert.equal(findApp(g2.id, "")!.errorCount, 1);
});

test("a group never pushes a member whose application is paused on that instance, and the paused member does not fail the group", async () => {
  configureRadarr();
  const managed = seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-managed", name: "Managed", payload: { trash_id: "cf-managed", name: "Managed" } });
  const paused = seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-paused", name: "Paused", payload: { trash_id: "cf-paused", name: "Paused" } });
  const pausedElsewhere = seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-other", name: "Other", payload: { trash_id: "cf-other", name: "Other" } });
  // Paused here (and since deleted in Radarr by hand); the third is paused on another instance only.
  const pausedApp = seedApp(paused.id, "", { enabled: false, remoteId: 7 });
  const stampedAt = pausedApp.appliedAt;
  seedApp(pausedElsewhere.id, "4k", { enabled: false, remoteId: 9 });
  const group = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT_GROUP", trashId: "grp-paused", name: "G",
    payload: {
      trash_id: "grp-paused", name: "G",
      custom_formats: [
        { name: "Managed", trash_id: "cf-managed", required: true },
        { name: "Paused", trash_id: "cf-paused", required: true },
        { name: "Other", trash_id: "cf-other", required: false },
      ],
    },
  });
  let nextId = 200;
  respond = router({
    [`GET ${RADARR}/api/v3/customformat`]: () => json([]),
    [`POST ${RADARR}/api/v3/customformat`]: () => json({ id: ++nextId }),
    [`PUT ${RADARR}/api/v3/customformat/7`]: () => json({ id: 7 }),
  });

  const results = await applyCustomFormatGroups("RADARR", [group.id]);
  assert.deepEqual(results.map((r) => [r.trashId, r.ok, r.error]), [["grp-paused", true, undefined]]);
  const written = fetchCalls
    .filter((c) => c.method !== "GET")
    .map((c) => (JSON.parse(c.body!) as { name: string }).name);
  assert.deepEqual(written.sort(), ["Managed", "Other"]);
  assert.ok(findApp(managed.id, "")!.remoteId);
  const after = findApp(paused.id, "")!;
  assert.equal(after.enabled, false);
  assert.equal(after.remoteId, 7);
  assert.equal(after.appliedAt, stampedAt, "a paused member is not stamped as applied");
});

test("a group on an instance that is not configured records nothing, even when it has no member to push (guardrail 32)", async () => {
  configureRadarr();
  configureRadarrAnime(); // leftover settings of a slug the registry no longer lists
  const paused = seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-p", name: "P", payload: { trash_id: "cf-p", name: "P" } });
  seedApp(paused.id, "anime", { enabled: false, remoteId: 4 });
  const allPaused = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT_GROUP", trashId: "grp-all-paused", name: "AP",
    payload: { trash_id: "grp-all-paused", name: "AP", custom_formats: [{ name: "P", trash_id: "cf-p", required: true }] },
  });
  const noMembers = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT_GROUP", trashId: "grp-none", name: "N",
    payload: { trash_id: "grp-none", name: "N", custom_formats: [{ name: "X", trash_id: "cf-not-in-catalog", required: true }] },
  });

  await assert.rejects(() => applyCustomFormatGroups("RADARR", [allPaused.id, noMembers.id], "anime"), /RADARR \(anime\) is not configured/);
  const results = await applySpecs([allPaused.id, noMembers.id], "anime");
  assert.deepEqual(results.map((r) => [r.ok, r.error]), [
    [false, "RADARR (anime) is not configured"],
    [false, "RADARR (anime) is not configured"],
  ]);
  assert.equal(fetchCalls.length, 0);
  assert.equal(findApp(allPaused.id, "anime"), undefined, "no row for a group on an instance that is not there");
  assert.equal(findApp(noMembers.id, "anime"), undefined);
});

test("a group whose members are entirely absent from the catalog fails with the refresh hint and no arr traffic", async () => {
  // The instance is configured: on one that isn't, the group records nothing
  // at all (the not-configured test below).
  configureRadarr();
  const group = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT_GROUP", trashId: "grp-ghost", name: "Ghost",
    payload: {
      trash_id: "grp-ghost", name: "Ghost",
      custom_formats: [
        { name: "A", trash_id: "cf-ghost-a", required: true },
        { name: "B", trash_id: "cf-ghost-b", required: false },
      ],
    },
  });
  const results = await applyCustomFormatGroups("RADARR", [group.id]);
  assert.deepEqual(
    results.map((r) => [r.ok, r.error]),
    [[false, "No member custom formats found in catalog (2 expected). Refresh Catalog first."]],
  );
  assert.equal(fetchCalls.length, 0);
});

// ── applySpecs: kind ordering + member dedup ────────────────────────────────

test("applySpecs runs kinds in dependency order and dedups member CFs already cascaded by their group", async () => {
  configureRadarr();
  const member = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-member", name: "Member",
    payload: { trash_id: "cf-member", name: "Member" },
  });
  const solo = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-solo", name: "Solo",
    payload: { trash_id: "cf-solo", name: "Solo" },
  });
  const group = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT_GROUP", trashId: "grp-1", name: "G",
    payload: {
      trash_id: "grp-1", name: "G",
      custom_formats: [{ name: "Member", trash_id: "cf-member", required: true }],
    },
  });
  const naming = seedSpec({
    service: "RADARR", kind: "NAMING", trashId: "default", name: "TRaSH Standard Naming",
    payload: { file: { standard: "X" } },
  });
  const size = seedSpec({
    service: "RADARR", kind: "QUALITY_SIZE", trashId: "qs-1",
    payload: { trash_id: "qs-1", qualities: [{ quality: "Bluray-1080p", min: 5, max: 10 }] },
  });
  let nextId = 200;
  respond = router({
    [`GET ${RADARR}/api/v3/customformat`]: () => json([]),
    [`POST ${RADARR}/api/v3/customformat`]: () => json({ id: ++nextId }),
    [`GET ${RADARR}/api/v3/config/naming`]: () => json({ id: 1 }),
    [`PUT ${RADARR}/api/v3/config/naming`]: () => json({}),
    [`GET ${RADARR}/api/v3/qualitydefinition`]: () =>
      json([{ id: 1, quality: { id: 10, name: "Bluray-1080p" }, title: "t", weight: 1 }]),
    [`PUT ${RADARR}/api/v3/qualitydefinition/update`]: () => json([]),
  });

  // Pass everything, member CF included — the group's cascade must absorb it.
  const results = await applySpecs([group.id, member.id, solo.id, naming.id, size.id]);

  // Wire order pins the dependency ordering: group cascade first, then the
  // remaining standalone CF, then naming, then quality sizes.
  assert.deepEqual(
    fetchCalls.map((c) => `${c.method} ${c.url.pathname}`),
    [
      "GET /api/v3/customformat",              // group cascade prefetch
      "POST /api/v3/customformat",             // member CF (via the group)
      "GET /api/v3/customformat",              // standalone CF prefetch
      "POST /api/v3/customformat",             // solo CF
      "GET /api/v3/config/naming",
      "PUT /api/v3/config/naming",
      "GET /api/v3/qualitydefinition",
      "PUT /api/v3/qualitydefinition/update",
    ],
  );
  // The member CF was applied exactly once (by the cascade) and reports no
  // standalone result of its own.
  const postedNames = fetchCalls
    .filter((c) => c.method === "POST")
    .map((c) => (JSON.parse(c.body!) as { name: string }).name);
  assert.deepEqual(postedNames, ["Member", "Solo"]);
  // The member CF the group pushed is reported once, with its group.
  assert.deepEqual(
    results.map((r) => r.trashId),
    ["grp-1", "cf-member", "cf-solo", "default", "qs-1"],
  );
});

test("applySpecs applies a requested CF directly when its group skips it as paused on this instance", async () => {
  // The group never pushes a member paused here, so treating the CF as
  // "cascaded" left it with no result and no push while the answer said ok.
  // Requested by name, it is applied exactly as it is when requested alone.
  configureRadarr();
  const paused = seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-p", name: "P", payload: { trash_id: "cf-p", name: "P" } });
  seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-m", name: "M", payload: { trash_id: "cf-m", name: "M" } });
  seedApp(paused.id, "", { enabled: false, remoteId: 7 });
  const group = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT_GROUP", trashId: "grp-p", name: "G",
    payload: {
      trash_id: "grp-p", name: "G",
      custom_formats: [
        { name: "M", trash_id: "cf-m", required: true },
        { name: "P", trash_id: "cf-p", required: false },
      ],
    },
  });
  let nextId = 300;
  respond = router({
    [`GET ${RADARR}/api/v3/customformat`]: () => json([]),
    [`POST ${RADARR}/api/v3/customformat`]: () => json({ id: ++nextId }),
    [`PUT ${RADARR}/api/v3/customformat/7`]: () => json({ id: 7 }),
  });

  const results = await applySpecs([group.id, paused.id]);
  assert.deepEqual(
    results.map((r) => [r.trashId, r.ok]),
    [["grp-p", true], ["cf-m", true], ["cf-p", true]],
  );
  const written = fetchCalls
    .filter((c) => c.method !== "GET")
    .map((c) => (JSON.parse(c.body!) as { name: string }).name);
  assert.deepEqual(written, ["M", "P"], "the group pushed M; P was pushed on its own");
});

test("applySpecs contains a service that isn't configured: its specs fail without a row, and every other kind still applies", async () => {
  configureRadarr(); // Sonarr deliberately not configured
  const cf = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-r", name: "R",
    payload: { trash_id: "cf-r", name: "R" },
  });
  const sonarrQp = seedSpec({
    service: "SONARR", kind: "QUALITY_PROFILE", trashId: "qp-s", name: "Sonarr Profile",
    payload: { trash_id: "qp-s", name: "Sonarr Profile" },
  });
  const naming = seedSpec({
    service: "RADARR", kind: "NAMING", trashId: "default", name: "TRaSH Standard Naming",
    payload: { file: { standard: "X" } },
  });
  respond = router({
    [`GET ${RADARR}/api/v3/customformat`]: () => json([]),
    [`POST ${RADARR}/api/v3/customformat`]: () => json({ id: 5 }),
    [`GET ${RADARR}/api/v3/config/naming`]: () => json({ id: 1 }),
    [`PUT ${RADARR}/api/v3/config/naming`]: () => json({}),
  });

  const results = await applySpecs([cf.id, sonarrQp.id, naming.id]);
  assert.deepEqual(
    results.map((r) => [r.trashId, r.kind, r.ok, r.error]),
    [
      ["cf-r", "CUSTOM_FORMAT", true, undefined],
      ["qp-s", "QUALITY_PROFILE", false, "SONARR is not configured"],
      ["default", "NAMING", true, undefined],
    ],
  );
  assert.ok(findApp(cf.id, "")!.appliedAt instanceof Date);
  assert.ok(findApp(naming.id, "")!.appliedAt instanceof Date, "naming, after the failing kind, still applied");
  assert.equal(findApp(sonarrQp.id, ""), undefined, "no TrashApplication row for an instance that doesn't exist");
});

test("applySpecs reports every member CF a group pushed: a failed optional member fails the apply though its group is ok", async () => {
  configureRadarr();
  seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-req", name: "Req", payload: { trash_id: "cf-req", name: "Req" } });
  const opt = seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-opt", name: "Opt", payload: { trash_id: "cf-opt", name: "Opt" } });
  const group = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT_GROUP", trashId: "grp-1", name: "G",
    payload: {
      trash_id: "grp-1", name: "G",
      custom_formats: [
        { name: "Req", trash_id: "cf-req", required: true },
        { name: "Opt", trash_id: "cf-opt", required: false },
      ],
    },
  });
  respond = router({
    [`GET ${RADARR}/api/v3/customformat`]: () => json([]),
    [`POST ${RADARR}/api/v3/customformat`]: (c) =>
      (JSON.parse(c.body!) as { name: string }).name === "Opt" ? json({ message: "boom" }, 500) : json({ id: 31 }),
  });

  // The member is requested too (the cron lists every enabled application): it is answered once.
  const results = await applySpecs([group.id, opt.id]);
  assert.deepEqual(
    results.map((r) => [r.trashId, r.ok, r.error]),
    [["grp-1", true, undefined], ["cf-req", true, undefined], ["cf-opt", false, "500 — boom"]],
  );
  assert.equal(fetchCalls.filter((c) => c.method === "POST").length, 2, "each member pushed once");

  // The cron folds the member's failure into its errors.
  seedApp(group.id, "");
  settings.set("trashGuidesEnabled", "true");
  settings.set("trashLastRefreshAt", new Date().toISOString());
  const sync = await runTrashSync();
  assert.ok(sync.errors.includes("apply cf-opt: 500 — boom"), JSON.stringify(sync.errors));
});

test("a group phase that throws answers for the member CFs it would have pushed", async () => {
  // Sonarr is not configured, so the member apply under the group throws.
  const member = seedSpec({ service: "SONARR", kind: "CUSTOM_FORMAT", trashId: "cf-m", name: "M", payload: { trash_id: "cf-m", name: "M" } });
  const group = seedSpec({
    service: "SONARR", kind: "CUSTOM_FORMAT_GROUP", trashId: "grp-s", name: "GS",
    payload: { trash_id: "grp-s", name: "GS", custom_formats: [{ name: "M", trash_id: "cf-m", required: true }] },
  });
  const results = await applySpecs([group.id, member.id]);
  assert.deepEqual(
    results.map((r) => [r.trashId, r.ok, r.error]),
    [["grp-s", false, "SONARR is not configured"], ["cf-m", false, "SONARR is not configured"]],
  );
  assert.equal(fetchCalls.length, 0);
});

test("the apply stops between specs when the lock's signal aborts, and returns what it applied", async () => {
  configureRadarr();
  const a = seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-a", name: "A", payload: { trash_id: "cf-a", name: "A" } });
  const b = seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-b", name: "B", payload: { trash_id: "cf-b", name: "B" } });
  const naming = seedSpec({
    service: "RADARR", kind: "NAMING", trashId: "default", name: "TRaSH Standard Naming",
    payload: { file: { standard: "X" } },
  });
  let controller = new AbortController();
  let nextId = 40;
  respond = router({
    [`GET ${RADARR}/api/v3/customformat`]: () => json([]),
    // The first write is where the lock's work timeout fires.
    [`POST ${RADARR}/api/v3/customformat`]: () => {
      controller.abort();
      return json({ id: ++nextId });
    },
    [`PUT ${RADARR}/api/v3/customformat/41`]: () => {
      controller.abort();
      return json({ id: 41 });
    },
  });

  const results = await applySpecs([a.id, b.id, naming.id], "", { signal: controller.signal });
  assert.deepEqual(results.map((r) => [r.trashId, r.ok]), [["cf-a", true]]);
  assert.equal(fetchCalls.filter((c) => c.method === "POST").length, 1);
  assert.equal(fetchCalls.some((c) => c.url.pathname.includes("config/naming")), false);
  assert.ok(findApp(a.id, "")!.appliedAt instanceof Date, "what was applied is still recorded");
  assert.equal(findApp(b.id, ""), undefined);

  // The cron hands its signal to the apply.
  for (const id of [b.id, naming.id]) seedApp(id, "");
  settings.set("trashGuidesEnabled", "true");
  settings.set("trashLastRefreshAt", new Date().toISOString());
  controller = new AbortController();
  fetchCalls.length = 0;
  const sync = await runTrashSync({ signal: controller.signal });
  assert.deepEqual(sync.applied.map((r) => [r.trashId, r.ok]), [["cf-a", true]]);
  assert.equal(fetchCalls.filter((c) => c.method !== "GET").length, 1);
});

test("a failed bookkeeping write still reports the arr write it followed, and its siblings are recorded", async () => {
  configureRadarr();
  const a = seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-a", name: "A", payload: { trash_id: "cf-a", name: "A" } });
  const b = seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-b", name: "B", payload: { trash_id: "cf-b", name: "B" } });
  let nextId = 50;
  respond = router({
    [`GET ${RADARR}/api/v3/customformat`]: () => json([]),
    [`POST ${RADARR}/api/v3/customformat`]: () => json({ id: ++nextId }),
  });
  appUpsertThrowsFor = a.id;

  const results = await applyCustomFormats("RADARR", [a.id, b.id]);
  assert.deepEqual(results.map((r) => [r.trashId, r.ok, r.remoteId]), [["cf-a", true, 51], ["cf-b", true, 52]]);
  assert.equal(findApp(a.id, ""), undefined);
  assert.equal(findApp(b.id, "")!.remoteId, 52);
  assert.ok(warns.some((w) => w.includes("[trash] could not record an apply")));
});

test("a stored payload that fails its validator is reported per spec and never sent", async () => {
  configureRadarr();
  const bad = seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-bad", name: "Bad", payload: { name: "no trash_id" } });
  const good = seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-good", name: "Good", payload: { trash_id: "cf-good", name: "Good" } });
  const badSize = seedSpec({
    service: "RADARR", kind: "QUALITY_SIZE", trashId: "qs-bad",
    payload: { trash_id: "qs-bad", qualities: [{ quality: "Bluray-1080p", min: "1", max: 2 }] },
  });
  const badProfile = seedSpec({
    service: "RADARR", kind: "QUALITY_PROFILE", trashId: "qp-bad", name: "Bad P",
    payload: { trash_id: "qp-bad", name: "Bad P", minFormatScore: "high" },
  });
  respond = router({
    ...profileRoutes({ schemaItems: [] }),
    [`GET ${RADARR}/api/v3/customformat`]: () => json([]),
    [`POST ${RADARR}/api/v3/customformat`]: () => json({ id: 5 }),
  });

  const results = await applySpecs([bad.id, good.id, badSize.id, badProfile.id]);
  const invalid = /^The stored TRaSH definition is malformed/;
  assert.deepEqual(results.map((r) => [r.trashId, r.ok]), [["cf-bad", false], ["cf-good", true], ["qp-bad", false], ["qs-bad", false]]);
  for (const r of results.filter((x) => !x.ok)) assert.match(r.error ?? "", invalid);
  const posts = fetchCalls.filter((c) => c.method !== "GET");
  assert.deepEqual(posts.map((c) => (JSON.parse(c.body!) as { name: string }).name), ["Good"]);
  assert.equal(fetchCalls.some((c) => c.url.pathname.includes("qualitydefinition")), false, "nothing valid to size");
  assert.match(findApp(bad.id, "")!.lastError ?? "", invalid);
});

test("a malformed arr answer fails the apply with what was wrong, and nothing is written back", async () => {
  configureRadarr();
  const cf = seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-a", name: "A", payload: { trash_id: "cf-a", name: "A" } });
  respond = router({ [`GET ${RADARR}/api/v3/customformat`]: () => json([{ id: "7", name: "A" }]) });
  const cfResults = await applyCustomFormats("RADARR", [cf.id]);
  assert.deepEqual(cfResults.map((r) => [r.ok, r.error]), [[false, "Could not read existing custom formats from the *arr instance"]]);
  assert.ok(warns.some((w) => w.includes("[0].id: expected integer, got string")), JSON.stringify(warns));

  const size = seedSpec({
    service: "RADARR", kind: "QUALITY_SIZE", trashId: "qs-1",
    payload: { trash_id: "qs-1", qualities: [{ quality: "Bluray-1080p", min: 5, max: 10 }] },
  });
  respond = router({ [`GET ${RADARR}/api/v3/qualitydefinition`]: () => json([{ id: 1, title: "Bluray-1080p" }]) });
  const sizeResults = await applyQualitySizes("RADARR", [size.id]);
  assert.deepEqual(
    sizeResults.map((r) => [r.ok, r.error]),
    [[false, "Unexpected response from /api/v3/qualitydefinition: [0].quality: expected object, got undefined"]],
  );

  const naming = seedSpec({ service: "RADARR", kind: "NAMING", trashId: "default", name: "N", payload: { file: { standard: "X" } } });
  respond = router({ [`GET ${RADARR}/api/v3/config/naming`]: () => json([1, 2]) });
  const namingResults = await applyNaming("RADARR", [naming.id]);
  assert.equal(namingResults[0].ok, false);
  assert.match(namingResults[0].error ?? "", /^Unexpected response from \/api\/v3\/config\/naming: expected object, got array/);

  const qp = seedSpec({
    service: "RADARR", kind: "QUALITY_PROFILE", trashId: "qp-1", name: "P",
    payload: { trash_id: "qp-1", name: "P", items: [], formatItems: {} },
  });
  respond = router(profileRoutes({ schemaItems: [{ quality: { id: "3", name: "WEBDL-1080p" }, allowed: false }] }));
  const profileResults = await applyQualityProfiles("RADARR", [qp.id]);
  assert.deepEqual(
    profileResults.map((r) => [r.ok, r.error]),
    [[false, "Unexpected response from /api/v3/qualityprofile/schema items: [0].quality.id: expected integer, got string"]],
  );
  assert.equal(fetchCalls.some((c) => c.method === "PUT" || c.method === "POST"), false);
});

test("an arr error that quotes a credential is masked before it is stored or reported", async () => {
  configureRadarr();
  const cf = seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-a", name: "A", payload: { trash_id: "cf-a", name: "A" } });
  respond = router({
    [`GET ${RADARR}/api/v3/customformat`]: () => json([]),
    [`POST ${RADARR}/api/v3/customformat`]: () =>
      json({ message: "Indexer failed: https://idx.example/api?t=search&apikey=SECRET1234567890" }, 400),
  });
  const [result] = await applyCustomFormats("RADARR", [cf.id]);
  assert.equal(result.ok, false);
  const error = result.error ?? "";
  assert.ok(!error.includes("SECRET1234567890"), error);
  assert.match(error, /^400 — Indexer failed: .*apikey=••••••••/);
  assert.equal(findApp(cf.id, "")!.lastError, result.error);
});

test("upsertRemote PUTs to the resolved id even when the body carries an id of its own", async () => {
  configureRadarr();
  respond = router({ [`PUT ${RADARR}/api/v3/qualityprofile/7`]: () => json({ id: 7 }) });
  const out = await upsertRemote({ url: RADARR, apiKey: "radarr-key" }, "/api/v3/qualityprofile", 7, { id: 0, name: "P" });
  assert.deepEqual(out, { remoteId: 7, recreated: false });
  const put = fetchCalls.find((c) => c.method === "PUT")!;
  assert.deepEqual(JSON.parse(put.body!), { id: 7, name: "P" });
});

test("a profile's language falls back to Radarr's own pseudo-ids when the arr's list is unavailable", () => {
  // Any = -1 and Original = -2 in Radarr's Language.cs; swapped, "Any" would turn the filter off.
  assert.deepEqual(resolveLanguage("any", []), { id: -1, name: "Any" });
  assert.deepEqual(resolveLanguage("Original", []), { id: -2, name: "Original" });
  assert.deepEqual(resolveLanguage(undefined, []), { id: -2, name: "Original" });
  assert.equal(resolveLanguage("French", []), undefined);
  const list = [{ id: 0, name: "Unknown" }, { id: 2, name: "French" }, { id: -1, name: "Any" }];
  assert.deepEqual(resolveLanguage("french", list), { id: 2, name: "French" });
  assert.deepEqual(resolveLanguage("ANY", list), { id: -1, name: "Any" });
});

test("buildProfileItems sends a TRaSH group with one known quality as that quality, named for the cutoff both ways", () => {
  const { items, idByName } = buildProfileItems(
    [{ quality: { id: 3, name: "WEBDL-1080p" }, items: [] }],
    [{ name: "WEB 1080p", allowed: true, items: ["WEBDL-1080p", "Not In The Schema"] }],
  );
  assert.deepEqual(items, [{ quality: { id: 3, name: "WEBDL-1080p" }, items: [], allowed: true }]);
  assert.equal(idByName.get("WEB 1080p"), 3);
  assert.equal(idByName.get("WEBDL-1080p"), 3);
});

// ── runTrashSync ────────────────────────────────────────────────────────────

test("runTrashSync is a no-op with the exact disabled sentinel when trashGuidesEnabled is not 'true'", async () => {
  const result = await runTrashSync();
  assert.deepEqual(result, { refreshed: [], applied: [], errors: ["trashGuidesEnabled is off"] });
  assert.equal(fetchCalls.length, 0);
});

test("the hourly cadence gate skips GitHub when the last refresh is fresh, and refreshes + restamps when stale", async () => {
  settings.set("trashGuidesEnabled", "true");
  const fresh = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  settings.set("trashLastRefreshAt", fresh);
  // No instances configured → the apply phase is also a no-op; ANY fetch throws.
  const gated = await runTrashSync();
  assert.deepEqual(gated, { refreshed: [], applied: [], errors: [] });
  assert.equal(fetchCalls.length, 0);
  assert.equal(settings.get("trashLastRefreshAt"), fresh); // not restamped on a gated run

  // Stale timestamp: both services refresh off ONE shared tree fetch (the
  // ~573 KB recursive listing is identical per service — fetching it per
  // service doubled the GitHub transfer every cycle) and the stamp updates.
  settings.set("trashLastRefreshAt", new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString());
  respond = router(ghRoutes([], {}));
  const refreshedRun = await runTrashSync();
  assert.deepEqual(refreshedRun.refreshed.map((r) => r.service), ["RADARR", "SONARR"]);
  assert.equal(fetchCalls.filter((c) => c.url.hostname === "api.github.com").length, 1, "one tree fetch shared by both services");
  // An empty tree still surfaces the per-service missing-naming errors, namespaced.
  assert.deepEqual(refreshedRun.errors, [
    "RADARR: naming: upstream file missing (docs/json/radarr/naming/radarr-naming.json)",
    "SONARR: naming: upstream file missing (docs/json/sonarr/naming/sonarr-naming.json)",
  ]);
  const stamped = settings.get("trashLastRefreshAt")!;
  assert.notEqual(stamped, fresh);
  assert.ok(Date.now() - Date.parse(stamped) < 60_000, "stamp must be from this run");
});

test("runTrashSync fans out per service and per configured instance, honors kind gating and enabled flags, and folds apply errors", async () => {
  settings.set("trashGuidesEnabled", "true");
  settings.set("trashLastRefreshAt", new Date().toISOString()); // gate the refresh — apply only
  settings.set("trashSyncNaming", "false"); // NAMING kind disabled for this run
  configureRadarr();
  configureRadarrAnime();
  configureSonarr();
  settings.set("arrRadarrInstances", JSON.stringify([{ slug: "anime", name: "Anime" }]));

  const rcf = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-r", name: "R-CF",
    payload: { trash_id: "cf-r", name: "R-CF" },
  });
  seedApp(rcf.id, "", { remoteId: 5 });
  seedApp(rcf.id, "anime", { remoteId: 9 });
  const disabled = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-off", name: "Off",
    payload: { trash_id: "cf-off", name: "Off" },
  });
  seedApp(disabled.id, "", { enabled: false, remoteId: 6 });
  const rnaming = seedSpec({
    service: "RADARR", kind: "NAMING", trashId: "default", name: "TRaSH Standard Naming",
    payload: { file: { standard: "X" } },
  });
  seedApp(rnaming.id, ""); // enabled, but its kind is gated off
  const scf = seedSpec({
    service: "SONARR", kind: "CUSTOM_FORMAT", trashId: "cf-s", name: "S-CF",
    payload: { trash_id: "cf-s", name: "S-CF" },
  });
  seedApp(scf.id, "", { remoteId: 7 });

  respond = router({
    [`GET ${RADARR}/api/v3/customformat`]: () => json([{ id: 5, name: "R-CF" }]),
    [`PUT ${RADARR}/api/v3/customformat/5`]: () => json({ id: 5 }),
    [`GET ${RADARR_ANIME}/api/v3/customformat`]: () => json([]),
    [`PUT ${RADARR_ANIME}/api/v3/customformat/9`]: () => json({ id: 9 }),
    [`GET ${SONARR}/api/v3/customformat`]: () => json([]),
    [`PUT ${SONARR}/api/v3/customformat/7`]: () => json({ message: "kaboom" }, 500),
  });

  const result = await runTrashSync();
  assert.deepEqual(result.refreshed, []);
  assert.deepEqual(
    result.applied.map((r) => [r.trashId, r.ok, r.remoteId ?? r.error]),
    [
      ["cf-r", true, 5],           // radarr default instance
      ["cf-r", true, 9],           // radarr "anime" instance, its own remoteId
      ["cf-s", false, "500 — kaboom"], // sonarr default instance
    ],
  );
  assert.deepEqual(result.errors, ["apply cf-s: 500 — kaboom"]);

  // The disabled application and the gated NAMING kind never reach the wire.
  assert.equal(fetchCalls.some((c) => c.url.pathname.includes("config/naming")), false);
  assert.equal(fetchCalls.some((c) => c.body?.includes("Off")), false);
  // Each instance pass talks to its own base URL with its own key.
  const putOrigins = fetchCalls.filter((c) => c.method === "PUT").map((c) => c.url.origin);
  assert.deepEqual(putOrigins, [RADARR, RADARR_ANIME, SONARR]);
  assert.equal(findApp(scf.id, "")!.errorCount, 1);
  assert.ok(findApp(rcf.id, "anime")!.appliedAt instanceof Date);
});

test("a per-service refresh throw is contained: the other service still refreshes, and the gate stays open so the failed one retries next run", async () => {
  // The tree fetch is shared now, so a per-service failure comes from the
  // service's own work after it — here the RADARR spec-store read throws.
  settings.set("trashGuidesEnabled", "true"); // no trashLastRefreshAt → refresh due
  failSpecFindManyForService = "RADARR";
  respond = (call) => {
    if (call.url.hostname === "api.github.com") return json({ tree: [] });
    throw new Error(`unexpected fetch: ${callKey(call)}`);
  };

  const result = await runTrashSync();
  assert.deepEqual(result.refreshed.map((r) => r.service), ["SONARR"]);
  assert.ok(
    result.errors.some((e) => /^RADARR refresh: could not read or save the catalog \(see the server log\)$/.test(e)),
    `expected a namespaced RADARR refresh error, got: ${JSON.stringify(result.errors)}`,
  );
  // The store's own text (which can name the database host or a query) goes
  // to the log only — never into errors[], the audit row or the Run-now answer.
  assert.equal(result.errors.some((e) => e.includes("store exploded")), false);
  assert.ok(errors.some((e) => e.includes("trashSpec store exploded for RADARR")), "the full failure is logged");
  // Stamping here would hold the failed service off for the cadence window.
  assert.equal(settings.has("trashLastRefreshAt"), false);

  // The next run refreshes again, and once both services ran it stamps.
  failSpecFindManyForService = null;
  const retry = await runTrashSync();
  assert.deepEqual(retry.refreshed.map((r) => r.service), ["RADARR", "SONARR"]);
  assert.ok(settings.has("trashLastRefreshAt"));
});

test("an instance's thrown apply puts no store text in errors[]: it is logged, and a missing schema keeps its hint", async () => {
  settings.set("trashGuidesEnabled", "true");
  settings.set("trashLastRefreshAt", new Date().toISOString()); // apply only
  configureRadarr();
  appFindManyThrows = prismaError("P1001", "Invalid `prisma.trashApplication.findMany()` invocation: Can't reach database server at `postgres:5432`");
  const result = await runTrashSync();
  assert.ok(result.errors.includes("RADARR apply: the apply stopped (see the server log)"), JSON.stringify(result.errors));
  assert.equal(result.errors.some((e) => e.includes("postgres:5432") || e.includes("findMany")), false);
  assert.ok(errors.some((e) => e.includes("postgres:5432")), "the full failure is logged");

  appFindManyThrows = prismaError("P2021", "The table `public.TrashApplication` does not exist in the current database.");
  const schema = await runTrashSync();
  assert.ok(schema.errors.some((e) => /^RADARR apply: .*prisma db push/.test(e)), JSON.stringify(schema.errors));
});

test("a shared-tree fetch failure fails BOTH services' refresh with namespaced errors and skips the last-refresh stamp", async () => {
  settings.set("trashGuidesEnabled", "true"); // no trashLastRefreshAt → refresh due
  respond = (call) => {
    if (call.url.hostname === "api.github.com") return new Response("boom", { status: 500 });
    throw new Error(`unexpected fetch: ${callKey(call)}`);
  };

  const result = await runTrashSync();
  assert.deepEqual(result.refreshed, []);
  assert.ok(
    result.errors.some((e) => /^RADARR refresh: GitHub tree fetch failed/.test(e)) &&
      result.errors.some((e) => /^SONARR refresh: GitHub tree fetch failed/.test(e)),
    `expected namespaced errors for both services, got: ${JSON.stringify(result.errors)}`,
  );
  // No stamp — the next cron tick must retry the refresh, not sit out the
  // cadence window on a run that fetched nothing.
  assert.equal(settings.has("trashLastRefreshAt"), false);
});

// ── listSpecs / getSpecDetail ───────────────────────────────────────────────

test("listSpecs and getSpecDetail map rows per variant with ISO dates, null application, and null on a missing id", async () => {
  const spec = seedSpec({
    service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-a", name: "A",
    description: "desc", sha: "sha-1", path: "docs/json/radarr/cf/a.json",
    payload: { trash_id: "cf-a", name: "A" },
  });
  const appliedAt = new Date("2026-02-01T10:00:00.000Z");
  const lastErrorAt = new Date("2026-02-02T11:00:00.000Z");
  const defaultApp = seedApp(spec.id, "", {
    remoteId: 4, appliedAt, lastError: "old failure", lastErrorAt, errorCount: 2,
  });
  seedApp(spec.id, "anime", { remoteId: 8 });
  const bare = seedSpec({ service: "RADARR", kind: "CUSTOM_FORMAT", trashId: "cf-b", name: "B" });

  const list = await listSpecs("RADARR"); // default variant "hd" → the "" instance rows
  // The status list reads named columns, never the payload JSON it doesn't return.
  const sel = specFindManySelects[0];
  assert.ok(sel, "listSpecs must select its columns");
  assert.equal("payload" in sel, false);
  assert.equal("payload" in (list[0] as object), false);
  const a = list.find((s) => s.id === spec.id)!;
  assert.deepEqual(a.application, {
    id: defaultApp.id,
    enabled: true,
    remoteId: 4,
    appliedAt: "2026-02-01T10:00:00.000Z",
    lastError: "old failure",
    lastErrorAt: "2026-02-02T11:00:00.000Z",
    errorCount: 2,
  });
  assert.equal(a.fetchedAt, "2026-01-01T00:00:00.000Z");
  assert.equal(a.description, "desc");
  assert.equal(list.find((s) => s.id === bare.id)!.application, null);

  // The variant filter selects that instance's application row.
  const animeList = await listSpecs("RADARR", "anime");
  assert.equal(animeList.find((s) => s.id === spec.id)!.application!.remoteId, 8);

  const detail = await getSpecDetail(spec.id);
  assert.equal(detail!.upstreamPath, "docs/json/radarr/cf/a.json");
  assert.equal(detail!.upstreamSha, "sha-1");
  assert.deepEqual(detail!.payload, { trash_id: "cf-a", name: "A" });
  assert.equal(detail!.application!.remoteId, 4);
  assert.equal(await getSpecDetail("no-such-id"), null);
});

test("describeSchemaError recognizes Prisma's missing-table error and isSchemaError mirrors it", () => {
  const err = Object.assign(new Error("The table `public.TrashSpec` does not exist in the current database."), { code: "P2021" });
  assert.match(describeSchemaError(err) ?? "", /prisma db push/);
  assert.equal(isSchemaError(err), true);
  assert.equal(isSchemaError(new Error("boom")), false);
});
