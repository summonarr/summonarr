import "server-only";
import { randomUUID } from "node:crypto";
import { prisma } from "./prisma";
import { safeFetchAdminConfigured, SafeFetchError } from "./safe-fetch";
import { isFeatureEnabled } from "./features";
import { processSingleton } from "./process-singleton";
import { scheduleDelayed } from "./delayed-jobs";
import { settleLimit } from "./concurrency";
import { calendarSiteUrl } from "./calendar-feed";
import { instanceDefaultLocale, translatorFor } from "./i18n/server-locale";
import { titleResolver } from "./tmdb-localize";
import { mediaLabelT } from "./notify-i18n";
import { forgetWarnOnChange, warnOnChange } from "./log-dedup";
import { isPrismaErrorCode } from "./prisma-errors";
import {
  buildGotifyBody,
  buildNtfyBody,
  buildWebhookPayload,
  classifyStatus,
  gotifyMessageUrl,
  ntfyPublishUrl,
  parseStoredConfig,
  renderTemplate,
  RETRY_DELAYS_MS,
  WEBHOOK_DELIVERY_ID_HEADER,
  type DeliveryVerdict,
  type KindConfig,
  type NotifyEvent,
  type WebhookPayload,
} from "./notify-events";

// Outbound notification channels (generic webhook / ntfy / Gotify), configured
// by admins as NotificationAgent rows. One entry point — emitNotificationEvent —
// which never throws and never blocks the caller: every event site calls it
// fire-and-forget beside the existing Discord/push/email fan-out.
//
// Language: these are instance-wide channels read by whoever runs them, so they
// are written in the instance default language, and media titles are localized
// for that language at send time (guardrail 40a) — the same rule as a shared
// Discord channel post.

export const AGENTS_FEATURE_KEY = "feature.integration.webhooks";
const AGENT_FETCH_TIMEOUT_MS = 10_000;
const AGENT_SEND_CONCURRENCY = 4;
const AGENT_CACHE_TTL_MS = 30_000;

// `kind` and `config` come from one validated union, so requestFor narrows on
// the kind with no casts.
export type LoadedAgent = KindConfig & {
  id: string;
  name: string;
  events: string[];
  secret: string | null;
};

type AgentSourceRow = { id: string; kind: string; name: string; events: string[]; config: unknown; secret: string | null };

// Process-wide (see process-singleton.ts): the admin CRUD route invalidates it,
// and a per-bundle copy would keep serving a deleted agent until its TTL ran out.
const agentState = processSingleton("notify-agents:cache", () => ({
  cache: null as { agents: LoadedAgent[]; expiresAt: number } | null,
  inflight: null as Promise<LoadedAgent[]> | null,
  // Generation counter (the features.ts pattern): a findMany already in flight
  // when the admin route invalidated holds the PRE-write rows; without the gen
  // check it would repopulate the cache after the invalidation and keep serving
  // a deleted/disabled agent (or a rotated secret) for a full TTL.
  gen: 0,
}));

export function invalidateAgentCache(): void {
  agentState.gen++;
  agentState.cache = null;
  agentState.inflight = null;
}

function toLoaded(row: AgentSourceRow): { ok: true; agent: LoadedAgent } | { ok: false; error: string } {
  const parsed = parseStoredConfig(row.kind, row.config);
  if (!parsed.ok) return parsed;
  return { ok: true, agent: { ...parsed.value, id: row.id, name: row.name, events: row.events, secret: row.secret || null } };
}

// An enabled channel whose stored config no longer validates (validation
// tightened in an upgrade) is skipped, never sent. Say so ONCE per condition
// (guardrail 7b — the load repeats every TTL), and again if it recurs after
// being fixed; the admin list flags the row too (toPublicAgent's configValid).
function usableAgents(rows: AgentSourceRow[]): LoadedAgent[] {
  const agents: LoadedAgent[] = [];
  for (const row of rows) {
    const key = `notify-agents:invalid:${row.id}`;
    const r = toLoaded(row);
    if (r.ok) {
      forgetWarnOnChange(key);
      agents.push(r.agent);
      continue;
    }
    warnOnChange(key, `${row.kind}:${r.error}`, `[notify-agents] "${row.name}" (${row.kind}) stored config no longer validates (${r.error}) — channel skipped`);
  }
  return agents;
}

async function loadEnabledAgents(): Promise<LoadedAgent[]> {
  const now = Date.now();
  if (agentState.cache && agentState.cache.expiresAt > now) return agentState.cache.agents;
  if (agentState.inflight) return agentState.inflight;
  const gen = agentState.gen;
  const inflight = (async () => {
    try {
      const rows = await prisma.notificationAgent.findMany({
        where: { enabled: true },
        select: { id: true, kind: true, name: true, events: true, config: true, secret: true },
      });
      const agents = usableAgents(rows);
      // Only cache if no invalidation happened while this read was in flight.
      if (gen === agentState.gen) agentState.cache = { agents, expiresAt: Date.now() + AGENT_CACHE_TTL_MS };
      return agents;
    } finally {
      // Clear only if a later invalidate/read hasn't already replaced the slot.
      if (gen === agentState.gen) agentState.inflight = null;
    }
  })();
  agentState.inflight = inflight;
  return inflight;
}

// ─── Rendering ──────────────────────────────────────────────────────────────

// Literal keys (not built from the event name) so the i18n dead-string check can
// see every one of them. `noTotal` replaces `body` for a disk event whose
// Radarr/Sonarr reported no disk size (a root folder no /diskspace entry holds).
const AGENT_TEXT_KEYS: Record<NotifyEvent["event"], { title: string; body: string; withText?: string; noTotal?: string }> = {
  "request.created": { title: "notify.agent.request.created.title", body: "notify.agent.request.created.body", withText: "notify.agent.request.created.bodyWithText" },
  "request.approved": { title: "notify.agent.request.approved.title", body: "notify.agent.request.approved.body" },
  "request.declined": { title: "notify.agent.request.declined.title", body: "notify.agent.request.declined.body", withText: "notify.agent.request.declined.bodyWithText" },
  "request.available": { title: "notify.agent.request.available.title", body: "notify.agent.request.available.body" },
  "request.comment": { title: "notify.agent.request.comment.title", body: "notify.agent.request.comment.body", withText: "notify.agent.request.comment.bodyWithText" },
  "issue.created": { title: "notify.agent.issue.created.title", body: "notify.agent.issue.created.body", withText: "notify.agent.issue.created.bodyWithText" },
  "issue.reply": { title: "notify.agent.issue.reply.title", body: "notify.agent.issue.reply.body", withText: "notify.agent.issue.reply.bodyWithText" },
  "issue.resolved": { title: "notify.agent.issue.resolved.title", body: "notify.agent.issue.resolved.body", withText: "notify.agent.issue.resolved.bodyWithText" },
  "vote.threshold": { title: "notify.agent.vote.threshold.title", body: "notify.agent.vote.threshold.body" },
  "arr.manual_interaction": { title: "notify.agent.arr.manual_interaction.title", body: "notify.agent.arr.manual_interaction.body", withText: "notify.agent.arr.manual_interaction.bodyWithText" },
  "arr.grab_completed": { title: "notify.agent.arr.grab_completed.title", body: "notify.agent.arr.grab_completed.body" },
  "arr.health": { title: "notify.agent.arr.health.title", body: "notify.agent.arr.health.body", withText: "notify.agent.arr.health.bodyWithText" },
  "arr.health_restored": { title: "notify.agent.arr.health_restored.title", body: "notify.agent.arr.health_restored.body", withText: "notify.agent.arr.health_restored.bodyWithText" },
  "arr.disk_low": { title: "notify.agent.arr.disk_low.title", body: "notify.agent.arr.disk_low.body", noTotal: "notify.agent.arr.disk_low.bodyNoTotal" },
  "arr.disk_ok": { title: "notify.agent.arr.disk_ok.title", body: "notify.agent.arr.disk_ok.body", noTotal: "notify.agent.arr.disk_ok.bodyNoTotal" },
  "arr.download_failed": { title: "notify.agent.arr.download_failed.title", body: "notify.agent.arr.download_failed.body", withText: "notify.agent.arr.download_failed.bodyWithText" },
  "arr.queue_attention": { title: "notify.agent.arr.queue_attention.title", body: "notify.agent.arr.queue_attention.body", withText: "notify.agent.arr.queue_attention.bodyWithText" },
  "stream.concurrent": { title: "notify.agent.stream.concurrent.title", body: "notify.agent.stream.concurrent.body", withText: "notify.agent.stream.concurrent.bodyWithText" },
  "agent.test": { title: "notify.agent.agent.test.title", body: "notify.agent.agent.test.body" },
};

// "Radarr", or "Radarr (4K)" for a named instance.
function arrInstanceLabel(a: NonNullable<NotifyEvent["arr"]>): string {
  const label = a.service === "radarr" ? "Radarr" : "Sonarr";
  return a.instanceName ? `${label} (${a.instanceName})` : label;
}

// Decimal units, as Radarr/Sonarr and most disk tools show them; one decimal.
function formatBytes(n: number | null | undefined, locale: string): string {
  if (n === null || n === undefined || !Number.isFinite(n) || n < 0) return "";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let v = n;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: i === 0 ? 0 : 1 }).format(v)} ${units[i]}`;
}

export function renderAgentText(ev: NotifyEvent, mediaTitle: string | null): { title: string; message: string } {
  const locale = instanceDefaultLocale();
  const t = translatorFor(locale);
  const a = ev.arr;
  const vars = {
    // An arr event about a download nobody matched to a title has only the release name.
    title: mediaTitle ?? a?.release ?? "",
    media: ev.media ? mediaLabelT(t, ev.media.type) : "",
    user: ev.actor?.name ?? "",
    text: ev.text ?? "",
    votes: ev.votes ?? 0,
    instance: a ? arrInstanceLabel(a) : "",
    release: a?.release ?? "",
    path: a?.path ?? "",
    free: formatBytes(a?.freeBytes, locale),
    total: formatBytes(a?.totalBytes, locale),
    percent: a?.freePercent != null ? new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(a.freePercent) : "",
  };
  const keys = AGENT_TEXT_KEYS[ev.event];
  const body =
    ev.text && keys.withText ? keys.withText
    : keys.noTotal && (a?.totalBytes == null || a.freePercent == null) ? keys.noTotal
    : keys.body;
  return { title: t(keys.title, vars), message: t(body, vars) };
}

async function buildPayloads(events: NotifyEvent[]): Promise<WebhookPayload[]> {
  const locale = instanceDefaultLocale();
  const refs = events.flatMap((e) => (e.media ? [{ title: e.media.title, tmdbId: e.media.tmdbId ?? undefined, mediaType: e.media.type }] : []));
  const resolve = await titleResolver(refs, [locale]);
  const siteUrl = calendarSiteUrl();
  const timestamp = new Date().toISOString();
  return events.map((ev) => {
    const mediaTitle = ev.media ? resolve({ title: ev.media.title, tmdbId: ev.media.tmdbId ?? undefined, mediaType: ev.media.type }, locale) : null;
    const { title, message } = renderAgentText(ev, mediaTitle);
    // One id per event, minted here so every retry (which reuses the payload)
    // carries the same one; the timestamp is shared by the whole batch.
    return buildWebhookPayload(ev, { id: randomUUID(), siteUrl, title, message, mediaTitle, timestamp });
  });
}

// ─── Delivery ───────────────────────────────────────────────────────────────

export interface DeliveryResult {
  verdict: DeliveryVerdict;
  status: number | null;
  error: string | null;
}

function requestFor(agent: LoadedAgent, p: WebhookPayload): { url: string; headers: Record<string, string>; body: string } {
  const headers: Record<string, string> = { "Content-Type": "application/json", "User-Agent": "Summonarr" };
  if (agent.kind === "webhook") {
    const cfg = agent.config;
    // Receivers that dedupe read it here; a custom template may drop the body field.
    if (p.id) headers[WEBHOOK_DELIVERY_ID_HEADER] = p.id;
    if (agent.secret) headers[cfg.headerName] = agent.secret;
    const body = cfg.template ? renderTemplate(cfg.template, p) : JSON.stringify(p);
    return { url: cfg.url, headers, body };
  }
  if (agent.kind === "ntfy") {
    const cfg = agent.config;
    if (agent.secret) headers.Authorization = `Bearer ${agent.secret}`;
    return { url: ntfyPublishUrl(cfg.url), headers, body: JSON.stringify(buildNtfyBody(cfg, p)) };
  }
  const cfg = agent.config;
  // Header, never the ?token= query string — a URL ends up in proxy access logs.
  if (agent.secret) headers["X-Gotify-Key"] = agent.secret;
  return { url: gotifyMessageUrl(cfg.url), headers, body: JSON.stringify(buildGotifyBody(cfg, p)) };
}

// The error's class name only — never its message (see deliverOnce).
function errorClassName(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err;
  return /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(name) ? name : "Error";
}

/** One attempt. Admin-entered URL ⇒ safeFetchAdminConfigured (guardrail 5a): LAN ok, metadata blocked. */
export async function deliverOnce(agent: LoadedAgent, p: WebhookPayload): Promise<DeliveryResult> {
  const { url, headers, body } = requestFor(agent, p);
  try {
    const res = await safeFetchAdminConfigured(url, { method: "POST", headers, body, timeoutMs: AGENT_FETCH_TIMEOUT_MS });
    // Drain so the socket is released; the body is never used.
    await res.body?.cancel().catch(() => {});
    const verdict = classifyStatus(res.status);
    return { verdict, status: res.status, error: verdict === "ok" ? null : `HTTP ${res.status}` };
  } catch (err) {
    if (err instanceof SafeFetchError) {
      // An SSRF-policy refusal is a configuration problem — retrying can't fix it.
      if (err.reason !== "timeout" && err.reason !== "network") return { verdict: "fail", status: null, error: err.message.slice(0, 300) };
      return { verdict: "retry", status: null, error: err.message.slice(0, 300) };
    }
    // safeFetch wraps every fetch-level failure in a SafeFetchError, so anything
    // else was thrown BEFORE the network call — e.g. undici's Headers rejecting
    // a header value. That is a config error (retrying can't fix it), and its
    // message embeds the offending value, i.e. the secret, so it must never
    // reach lastError, the warn line or the Test response. Its class name is
    // safe, and tells a header problem (TypeError) from anything else.
    return { verdict: "fail", status: null, error: `request could not be built (${errorClassName(err)}; check the secret and URL)` };
  }
}

/** Bookkeeping only — never rejects. Awaited by the Test button, fire-and-forget on the dispatch path. */
function recordOutcome(agentId: string, r: DeliveryResult): Promise<void> {
  return prisma.notificationAgent
    .update({
      where: { id: agentId },
      data: { lastStatus: r.verdict === "ok" ? "ok" : "failed", lastError: r.error, lastAttemptAt: new Date() },
      select: { id: true },
    })
    .then(() => undefined)
    .catch((err: unknown) => {
      // Deleted between send and record: nothing to record. Anything else is a
      // real write failure — still bookkeeping only, but said.
      if (isPrismaErrorCode(err, "P2025")) return;
      console.warn(`[notify-agents] could not record a delivery outcome: ${err instanceof Error ? err.message : String(err)}`);
    });
}

function recordFailure(agent: LoadedAgent, p: WebhookPayload, r: DeliveryResult): void {
  void recordOutcome(agent.id, r);
  console.warn(`[notify-agents] "${agent.name}" (${agent.kind}) delivery of ${p.event} failed: ${r.error ?? "unknown error"}`);
}

/**
 * A retry the shared pool refused (pending cap at schedule time, or queue cap
 * at fire time) is TERMINAL: nothing will deliver this event, so the row must
 * say so — guardrail 14c promises the last outcome is recorded on the row.
 */
function recordRetryDropped(agent: LoadedAgent, p: WebhookPayload, r: DeliveryResult): void {
  recordFailure(agent, p, { ...r, error: `retry queue full: ${r.error ?? "unknown error"}`.slice(0, 300) });
}

async function deliverWithRetry(agent: LoadedAgent, p: WebhookPayload, attempt = 0): Promise<void> {
  const r = await deliverOnce(agent, p);
  if (r.verdict === "retry" && attempt < RETRY_DELAYS_MS.length) {
    // In-memory retry: a restart drops pending retries (accepted — guardrail 14c).
    // The retry re-resolves the agent by id rather than closing over this
    // snapshot: an admin may disable, delete, unsubscribe or re-point the channel
    // while a retry is pending, and the stale copy would keep posting to the old
    // URL with the old secret, then overwrite the row's fresh status with its
    // failure. A refused retry is recorded as the final failure (both drop paths).
    const scheduled = scheduleDelayed(RETRY_DELAYS_MS[attempt], () => retryDelivery(agent.id, p, attempt + 1), {
      name: `notify-agent:${agent.id}`,
      // Its own share of the pool, so a failing channel's retries can't crowd
      // out the download checks and other follow-ups (delayed-jobs.ts).
      lane: "agent-retry",
      onDrop: () => recordRetryDropped(agent, p, r),
    });
    if (!scheduled) recordRetryDropped(agent, p, r);
    return;
  }
  if (r.verdict === "ok") void recordOutcome(agent.id, r);
  else recordFailure(agent, p, r);
}

async function retryDelivery(agentId: string, p: WebhookPayload, attempt: number): Promise<void> {
  // The integration switch is the admin's kill switch for every channel, so a
  // retry re-checks it too: switched off since attempt 0 ⇒ withdrawn, exactly
  // like a disabled channel (no fetch, no outcome).
  if (!(await isFeatureEnabled(AGENTS_FEATURE_KEY))) return;
  // loadEnabledAgents already filters enabled: true and re-validates the stored
  // config; the admin routes invalidate its cache on every write. Absent, or no
  // longer subscribed ⇒ the admin withdrew this delivery: no fetch, no outcome.
  const current = (await loadEnabledAgents()).find((a) => a.id === agentId);
  if (!current || !current.events.includes(p.event)) return;
  await deliverWithRetry(current, p, attempt);
}

async function dispatch(events: NotifyEvent[]): Promise<void> {
  if (events.length === 0) return;
  if (!(await isFeatureEnabled(AGENTS_FEATURE_KEY))) return;
  const agents = await loadEnabledAgents();
  const interested = events.filter((e) => agents.some((a) => a.events.includes(e.event)));
  if (interested.length === 0) return;
  const payloads = await buildPayloads(interested);
  const jobs = payloads.flatMap((p) => agents.filter((a) => a.events.includes(p.event)).map((agent) => ({ agent, p })));
  // Bounded (guardrail 31): a backlog "now available" batch can be hundreds of events.
  await settleLimit(jobs, AGENT_SEND_CONCURRENCY, ({ agent, p }) => deliverWithRetry(agent, p));
}

/**
 * Fire-and-forget. Never throws, never awaited by the caller's response path.
 * Callers pass the STORED (English) media title; this localizes at send time.
 */
export function emitNotificationEvent(ev: NotifyEvent): void {
  emitNotificationEvents([ev]);
}

export function emitNotificationEvents(events: NotifyEvent[]): void {
  if (events.length === 0) return;
  void dispatch(events).catch((err) => console.error("[notify-agents] dispatch failed:", err instanceof Error ? err.message : err));
}

/** The Test button: one immediate attempt, no retry, outcome recorded and returned. */
export async function sendAgentTest(agent: LoadedAgent, ev: NotifyEvent): Promise<DeliveryResult> {
  const [p] = await buildPayloads([ev]);
  const r = await deliverOnce(agent, p);
  // Awaited here (unlike the dispatch path): the UI reloads the list the moment
  // this responds, and a fire-and-forget write would let it read the pre-test status.
  await recordOutcome(agent.id, r);
  return r;
}

export function loadedAgentFromRow(row: AgentSourceRow): LoadedAgent | null {
  const r = toLoaded(row);
  return r.ok ? r.agent : null;
}
