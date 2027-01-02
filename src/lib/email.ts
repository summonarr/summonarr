import { promises as dns } from "dns";
import { isIP } from "net";
import { prisma } from "@/lib/prisma";
import { isFeatureEnabled } from "@/lib/features";
import { resolveUserNotificationEmail } from "@/lib/notification-email";
import { safeFetchTrusted } from "@/lib/safe-fetch";
import { isLoopbackAddress, isSafeAddrForAdmin } from "@/lib/ssrf";
import { sendMail, type SmtpConfig } from "@/lib/smtp";
import { hasPermission, Permission, effectivePermissions, parsePermissions } from "@/lib/permissions";
import { settleLimit } from "@/lib/concurrency";
import { processSingleton } from "@/lib/process-singleton";
import { localeForUser, translatorFor } from "@/lib/i18n/server-locale";
import type { Locale } from "@/lib/i18n/locales";
import type { Translator } from "@/lib/i18n/translate";
import { inlineLabel, issueTypeLabelT, mediaLabelT } from "@/lib/notify-i18n";
import { localizedTitleFor, titleResolver, type TitleRef } from "@/lib/tmdb-localize";
import { issueAdminIdFilter, type IssueAdminScope } from "@/lib/issue-admin-filter";
import { plexReturnBase } from "@/lib/client/plex-approval-url";

// Every email is written in its RECIPIENT's language: the user-facing notifiers
// take the recipient's stored `locale` (null → the instance default), and the
// admin fan-outs group recipients by their own locale and render once per group.
interface Lang {
  t: Translator;
  locale: Locale;
  // A media title in this recipient language (guardrail 40a). Only the admin
  // fan-outs that passed refs to sendManyLocalized resolve translations; for
  // every other Lang it is the stored English title.
  title: (ref: TitleRef) => string;
}

function langFor(locale: string | null | undefined): Lang {
  const resolved = localeForUser({ locale });
  return { t: translatorFor(resolved), locale: resolved, title: (ref) => ref.title };
}

interface Recipient {
  to: string;
  locale: string | null;
}

// Keys read from the Setting table. `emailBackend` picks the transport:
//   - "resend" → Resend HTTP API (direct POST to api.resend.com via safeFetchTrusted)
//   - "smtp"   → SMTP via our own small client in smtp.ts (the default when unset)
// Resend sender falls back to smtpFrom so users sharing one from-address
// don't have to enter it twice. siteUrl is read so CTAs can link to the app.
// `enableUserEmails` is the "Send notification emails" master switch: while it is
// off, getEmailConfig() returns null so EVERY notifier (user- and admin-facing
// alike) is muted — only the explicit admin test email bypasses it.
type EmailBackend = "smtp" | "resend";

// The transport settings sendTestEmail may take in place of the stored rows:
// /api/settings tests the config an admin is about to save BEFORE writing it.
export const EMAIL_TRANSPORT_KEYS = [
  "emailBackend",
  "smtpHost",
  "smtpPort",
  "smtpUser",
  "smtpPassword",
  "smtpFrom",
  "resendApiKey",
  "resendFrom",
] as const;
export type EmailTransportOverrides = Partial<Record<(typeof EMAIL_TRANSPORT_KEYS)[number], string>>;

const EMAIL_KEYS = [...EMAIL_TRANSPORT_KEYS, "siteUrl", "enableUserEmails"] as const;

interface EmailConfig {
  backend: EmailBackend;
  smtpHost?: string;
  smtpPort?: string;
  smtpUser?: string;
  smtpPassword?: string;
  smtpFrom?: string;
  resendApiKey?: string;
  resendFrom?: string;
  siteUrl?: string;
}

async function getEmailConfig(
  opts: { ignoreSendToggle?: boolean; overrides?: EmailTransportOverrides } = {},
): Promise<EmailConfig | null> {
  if (!(await isFeatureEnabled("feature.integration.email"))) return null;
  const rows = await prisma.setting.findMany({ where: { key: { in: [...EMAIL_KEYS] } } });
  const map = Object.fromEntries(rows.map((r) => [r.key, r.value])) as Record<string, string | undefined>;
  // Transport keys only, whatever the caller's object carries.
  for (const key of EMAIL_TRANSPORT_KEYS) {
    const value = opts.overrides?.[key];
    if (value !== undefined) map[key] = value;
  }
  if (!opts.ignoreSendToggle && map.enableUserEmails !== "true") return null;
  const backend: EmailBackend = map.emailBackend === "resend" ? "resend" : "smtp";
  return {
    backend,
    smtpHost: map.smtpHost,
    smtpPort: map.smtpPort,
    smtpUser: map.smtpUser,
    smtpPassword: map.smtpPassword,
    smtpFrom: map.smtpFrom,
    resendApiKey: map.resendApiKey,
    resendFrom: map.resendFrom,
    siteUrl: map.siteUrl,
  };
}

// Returns true when the selected backend has the minimum config required to send.
function isBackendConfigured(cfg: EmailConfig): boolean {
  if (cfg.backend === "resend") return Boolean(cfg.resendApiKey);
  return Boolean(cfg.smtpHost);
}

// Whether notification emails can currently go out: feature flag on, the
// "Send notification emails" master switch on, and a transport configured.
// Mirrors the exact gate every notifier runs, so UI that keys off this
// (the profile email-preference section) can't drift from send behavior.
export async function isNotificationEmailEnabled(): Promise<boolean> {
  const cfg = await getEmailConfig();
  return cfg !== null && isBackendConfigured(cfg);
}

function resolveFromAddress(cfg: EmailConfig): string {
  if (cfg.backend === "resend") {
    return safeHeader(cfg.resendFrom || cfg.smtpFrom || "summonarr@localhost");
  }
  return safeHeader(cfg.smtpFrom || cfg.smtpUser || "summonarr@localhost");
}

// Resolves `host`, validates every address, and returns one to use as the connect target.
// We hand the validated IP literal to our SMTP client (instead of the hostname) so a malicious
// DNS can't swap the answer between our pre-flight check and the connect-time lookup.
async function resolveSafeSmtpHost(host: string): Promise<{ address: string; family: 4 | 6 }> {
  if (isIP(host)) {
    if (!isSafeAddrForAdmin(host)) {
      throw new Error(`Refusing SMTP host ${host} — address is not allowed`);
    }
    return { address: host, family: isIP(host) === 6 ? 6 : 4 };
  }
  const addrs = await dns.lookup(host, { all: true });
  if (addrs.length === 0) {
    throw new Error(`Refusing SMTP host ${host} — DNS returned no addresses`);
  }
  for (const a of addrs) {
    if (!isSafeAddrForAdmin(a.address)) {
      throw new Error(`Refusing SMTP host ${host} — resolves to ${a.address} which is not allowed`);
    }
  }
  const first = addrs[0];
  return { address: first.address, family: first.family === 6 ? 6 : 4 };
}

async function buildSmtpConfig(cfg: EmailConfig): Promise<SmtpConfig> {
  if (!cfg.smtpHost) throw new Error("SMTP host not configured");
  const resolved = await resolveSafeSmtpHost(cfg.smtpHost);
  const port = parseInt(cfg.smtpPort ?? "587", 10);
  if (isNaN(port) || port <= 0 || port > 65535) {
    // A non-numeric/out-of-range Setting value would otherwise make `secure` and
    // `requireTLS` both false and then crash net.connect with an opaque
    // "Port should be >= 0 and < 65536" deep in a fire-and-forget notifier.
    throw new Error(`Invalid SMTP port: ${cfg.smtpPort}`);
  }
  // Key the plaintext carve-out off the address we actually CONNECT to, never the
  // name the admin typed. `isSafeAddrForAdmin` deliberately permits RFC1918/ULA, so
  // an /etc/hosts entry or a resolver search domain can make "localhost" resolve
  // off-box; a name-based check would then hand `AUTH PLAIN <base64>` to a remote
  // relay over an unencrypted socket. Anything we can't prove is loopback keeps TLS.
  const isLoopback = isLoopbackAddress(resolved.address);
  return {
    // Hand TLS the original hostname for SNI + certificate-name validation, while the TCP layer
    // connects to the validated IP. This closes the DNS-rebind window between resolveSafeSmtpHost
    // and the connect-time DNS lookup.
    host: cfg.smtpHost,
    resolvedAddress: resolved.address,
    port,
    secure: port === 465,
    // requireTLS enforces STARTTLS on port 587 but must be skipped for a loopback relay (plaintext dev/test)
    requireTLS: !isLoopback && port === 587,
    // The loopback carve-out is the ONLY place plaintext AUTH is permitted.
    // On any other host, sendMail refuses to transmit credentials unless the
    // channel is TLS (implicit 465 or a successful STARTTLS) — covers custom
    // ports (25/2525) where requireTLS above doesn't apply.
    allowPlaintextAuth: isLoopback,
    auth: cfg.smtpUser ? { user: cfg.smtpUser, pass: cfg.smtpPassword ?? "" } : undefined,
  };
}

// SMTP connections are the scarce resource, not CPU: every real relay caps concurrent
// connections per client (Office 365 allows 3, Gmail ~10). Stay under the tightest.
export const EMAIL_SEND_CONCURRENCY = 3;

// The process-wide send gate (guardrail 27a). A per-call cap alone multiplies:
// the outbox drain redelivers several announcements at once, each fanning out to
// managers through sendMany, while the live paths send beside them — together
// well over the relay's cap, and a refused manager mail of a settled
// announcement is lost. Every send takes a slot here, so ALL sends of this
// process together never exceed EMAIL_SEND_CONCURRENCY. FIFO, unbounded queue;
// a slot is held for one send only, never across a fan-out (no nesting).
const sendGate = processSingleton("email:sendGate", () => ({ active: 0, queue: [] as Array<() => void> }));

async function withSendSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (sendGate.active < EMAIL_SEND_CONCURRENCY) sendGate.active++;
  else await new Promise<void>((resolve) => sendGate.queue.push(resolve));
  try {
    return await fn();
  } finally {
    // Hand the slot straight to the next waiter (active stays the same), or free it.
    const next = sendGate.queue.shift();
    if (next) next();
    else sendGate.active--;
  }
}

/** Test seam: the send gate's occupancy. */
export function emailSendGateStats(): { active: number; queued: number } {
  return { active: sendGate.active, queued: sendGate.queue.length };
}

// Central send dispatcher — every notifier in this file funnels through it,
// one process-wide send slot per call (withSendSlot).
// Throws on failure so callers that want loud errors (sendTestEmail) can catch;
// notifier functions wrap their own try/catch to stay silent on the happy path.
// `smtp` is a batch's already-built SMTP config (see sendMany); absent, it is
// built (host resolved and validated) for this one send.
async function sendOne(cfg: EmailConfig, to: string, subject: string, html: string, smtp?: SmtpConfig): Promise<void> {
  return withSendSlot(() => sendOneNow(cfg, to, subject, html, smtp));
}

async function sendOneNow(cfg: EmailConfig, to: string, subject: string, html: string, smtp?: SmtpConfig): Promise<void> {
  const from = resolveFromAddress(cfg);
  const safeSubjectText = safeHeader(subject);
  const safeTo = safeHeader(to);

  if (cfg.backend === "resend") {
    if (!cfg.resendApiKey) throw new Error("Resend API key not configured");
    const res = await safeFetchTrusted("https://api.resend.com/emails", {
      allowedHosts: ["api.resend.com"],
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.resendApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from, to: safeTo, subject: safeSubjectText, html }),
    });
    if (!res.ok) {
      const body: unknown = await res.json().catch(() => null);
      const message = body && typeof body === "object" ? (body as { message?: unknown }).message : undefined;
      throw Object.assign(
        new Error(typeof message === "string" && message.length > 0 ? message : `Resend send failed (${res.status})`),
        { httpStatus: res.status },
      );
    }
    return;
  }

  const smtpConfig = smtp ?? (await buildSmtpConfig(cfg));
  await sendMail(smtpConfig, { from, to: safeTo, subject: safeSubjectText, html });
}

// The SMTP config a fan-out shares: the host is resolved and validated ONCE per
// batch rather than once per recipient (every send still connects to that
// validated address). Undefined on the Resend backend. Throws like sendOne would.
async function batchSmtpConfig(cfg: EmailConfig): Promise<SmtpConfig | undefined> {
  return cfg.backend === "smtp" ? buildSmtpConfig(cfg) : undefined;
}

// Bounded fan-out (guardrail 31): on the SMTP backend every sendOne is a fresh
// TCP/TLS connect + EHLO/STARTTLS/AUTH handshake, and relays cap
// concurrent connections per client IP (~10) — a bare Promise.all over every
// admin trips `421 Too many concurrent connections` on larger installs. Settle
// instead of race, too: Promise.all surfaces only the FIRST rejection, so a relay
// refusing most recipients looked like a single transient error in the log.
// The first failure is still rethrown so callers keep their throw-on-failure contract.
async function sendMany(
  cfg: EmailConfig,
  recipients: string[],
  subject: string,
  html: string,
  smtp?: SmtpConfig,
): Promise<void> {
  const results = await settleLimit(recipients, EMAIL_SEND_CONCURRENCY, (addr) => sendOne(cfg, addr, subject, html, smtp));
  const failures = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failures.length > 1) {
    // Log the count only — recipient addresses stay out of the logs.
    console.error(`[email] ${failures.length}/${recipients.length} recipients failed to send`);
  }
  if (failures.length > 0) throw failures[0].reason;
}

// Admin fan-out in each recipient's language: one render per locale present,
// then the bounded sendMany per group. Groups go out one after another so the
// SMTP concurrency cap holds across the whole fan-out; every group is attempted
// even when an earlier one failed, and the first failure is rethrown.
async function sendManyLocalized(
  cfg: EmailConfig,
  recipients: Recipient[],
  render: (lang: Lang) => { subject: string; html: string },
  // The media titles the message names, resolved once for every group's language.
  titleRefs: readonly TitleRef[] = [],
): Promise<void> {
  const groups = new Map<Locale, string[]>();
  for (const r of recipients) {
    const locale = localeForUser({ locale: r.locale });
    const list = groups.get(locale) ?? [];
    list.push(r.to);
    groups.set(locale, list);
  }
  const resolve = await titleResolver(titleRefs, groups.keys());
  // One SMTP host resolution for the whole fan-out, every language group.
  const smtp = await batchSmtpConfig(cfg);
  let firstError: unknown = null;
  let failed = false;
  for (const [locale, to] of groups) {
    const { subject, html } = render({ t: translatorFor(locale), locale, title: (ref) => resolve(ref, locale) });
    try {
      await sendMany(cfg, to, subject, html, smtp);
    } catch (err) {
      if (!failed) firstError = err;
      failed = true;
    }
  }
  if (failed) throw firstError;
}

// A newline (CR/LF) inside a header value would let an attacker add fake headers
// ("CRLF injection"), so strip newlines from any value that goes into a header.
function safeHeader(str: string): string {
  return str.replace(/[\r\n]+/g, " ");
}

// The active accounts holding `permission`, narrowed by `where`, as one
// recipient per address. Bitmask authoritative: a custom grant counts, clearing
// the bit stops the mail, the ADMIN superbit always passes, and a legacy
// unseeded row falls back to its role preset (effectivePermissions) — which is
// why the permission is checked here and not in SQL.
//
// Disabled accounts keep their role, permissions and email (guardrail 33 —
// deactivateUserInTx writes exactly two fields), so without the deactivatedAt
// filter they'd keep receiving admin mail forever. A PURGED row is worse: its
// tombstone address (deleted-<id>@deleted.invalid) hard-bounces on every send.
// This is the admin-side chokepoint — the requester fan-out has its own two gates.
async function recipientsWithPermission(
  permission: bigint,
  where: { emailOnComment?: true; notifyOnIssue?: true; id?: string | { not: string } | { notIn: string[] } },
): Promise<Recipient[]> {
  const rows = await prisma.user.findMany({
    where: { deactivatedAt: null, ...where },
    select: { email: true, notificationEmail: true, role: true, permissions: true, locale: true },
  });
  return rows
    .filter((u) => hasPermission(effectivePermissions(u.role, parsePermissions(String(u.permissions ?? 0))), permission))
    .flatMap((a) => {
      const to = resolveUserNotificationEmail(a);
      return to ? [{ to, locale: a.locale ?? null }] : [];
    })
    .filter(firstPerAddress());
}

// Request admins: any holder of MANAGE_REQUESTS (or the ADMIN superbit).
async function getAdminEmails(excludeUserId?: string, userWhere: { emailOnComment?: true } = {}): Promise<Recipient[]> {
  return recipientsWithPermission(Permission.MANAGE_REQUESTS, {
    ...userWhere,
    ...(excludeUserId ? { id: { not: excludeUserId } } : {}),
  });
}

// notificationEmail is not unique: two accounts (a local admin and the same
// person's Plex-linked one) can share an address, and each used to get a copy.
// Keeps the first row per address, compared case-insensitively.
function firstPerAddress(): (r: Recipient) => boolean {
  const seen = new Set<string>();
  return (r) => {
    const key = r.to.trim().toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };
}

// For issue-related admin emails: holders of MANAGE_ISSUES + notifyOnIssue.
async function getIssueAdminEmails(opts: IssueAdminScope = {}): Promise<Recipient[]> {
  const idFilter = issueAdminIdFilter(opts);
  if (!idFilter) return [];
  return recipientsWithPermission(Permission.MANAGE_ISSUES, { notifyOnIssue: true, ...idFilter });
}

// ─── Template ────────────────────────────────────────────────────────────────
//
// One shared dark-zinc template with an accent bar, optional poster artwork,
// a detail block, and an optional CTA button. All notifiers funnel through
// richEmailHtml() so the visual treatment stays consistent.

type Accent = "indigo" | "green" | "red" | "amber";

const ACCENTS: Record<Accent, { bar: string; button: string; buttonHover: string }> = {
  indigo: { bar: "#6366f1", button: "#6366f1", buttonHover: "#818cf8" },
  green:  { bar: "#22c55e", button: "#16a34a", buttonHover: "#22c55e" },
  red:    { bar: "#ef4444", button: "#dc2626", buttonHover: "#ef4444" },
  amber:  { bar: "#f59e0b", button: "#d97706", buttonHover: "#f59e0b" },
};

// Markup that may go into a template slot as-is. Only the helpers below make
// one (tHtml, strong, noteBlockHtml, trustedHtml), so a plain string that
// reaches a slot is always escaped THERE: user data (requester names, titles,
// messages) is escaped exactly once, and a notifier that forgets to escape can
// no longer inject markup into a recipient's mailbox.
class SafeHtml {
  readonly html: string;
  constructor(html: string) {
    this.html = html;
  }
}
type HtmlSlot = string | SafeHtml;

// Template-internal markup this file builds itself. Never user data.
function trustedHtml(html: string): SafeHtml {
  return new SafeHtml(html);
}

// A slot's HTML: SafeHtml as-is, a plain string escaped.
function slotHtml(value: HtmlSlot): string {
  return value instanceof SafeHtml ? value.html : esc(value);
}

// A catalog sentence as HTML. The catalog text is trusted markup (some strings
// carry entities such as &#39;); each string variable is escaped, a SafeHtml one
// (strong(...)) is inlined, a number passes through for plural selection.
function tHtml(t: Translator, key: string, vars?: Readonly<Record<string, HtmlSlot | number>>): SafeHtml {
  if (!vars) return trustedHtml(t(key));
  const htmlVars: Record<string, string | number> = {};
  for (const [name, value] of Object.entries(vars)) {
    htmlVars[name] = typeof value === "number" ? value : slotHtml(value);
  }
  return trustedHtml(t(key, htmlVars));
}

interface TemplateOpts {
  lang: Lang;
  /** Plain text, escaped here. */
  preheader: string;
  accent: Accent;
  /** Plain text, escaped here. */
  heading: string;
  subheading?: SafeHtml;
  posterPath?: string | null;
  mediaType?: string;
  /** Plain strings are escaped here; SafeHtml goes in as-is. */
  details?: Array<[label: HtmlSlot, value: HtmlSlot]>;
  bodyHtml?: SafeHtml;
  ctaLabel?: string;
  ctaHref?: string;
  siteUrl?: string;
}

// TMDB serves poster art from a public CDN — no auth needed, w300 renders crisply at ~120px
function posterUrl(path?: string | null): string | null {
  if (!path) return null;
  const clean = path.startsWith("/") ? path : `/${path}`;
  return `https://image.tmdb.org/t/p/w300${clean}`;
}

function mediaAltText(t: Translator, mediaType?: string): string {
  if (mediaType === "MOVIE") return t("notify.email.posterAlt.movie");
  if (mediaType === "TV") return t("notify.email.posterAlt.tv");
  return t("notify.email.posterAlt.other");
}

function detailTableHtml(details: TemplateOpts["details"]): string {
  return details?.length
    ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;width:100%">
        ${details.map(([l, v]) => detailRow(l, v)).join("")}
      </table>`
    : "";
}

// The details and body, beside the poster when there is one. Two-column poster
// layout collapses nicely in most clients; Outlook renders the poster as an
// inline image-left block, which is acceptable.
function contentBlockHtml(opts: TemplateOpts): string {
  const detailRowsHtml = detailTableHtml(opts.details);
  const poster = posterUrl(opts.posterPath);
  if (!poster) return `${detailRowsHtml}${opts.bodyHtml?.html ?? ""}`;
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;width:100%">
        <tr>
          <td valign="top" width="130" style="padding:0 20px 0 0">
            <img src="${esc(poster)}" width="120" alt="${esc(mediaAltText(opts.lang.t, opts.mediaType))}"
              style="display:block;width:120px;max-width:120px;height:auto;border-radius:8px;border:1px solid #3f3f46" />
          </td>
          <td valign="top" style="min-width:0">
            ${detailRowsHtml}
            ${opts.bodyHtml?.html ?? ""}
          </td>
        </tr>
      </table>`;
}

function ctaButtonHtml(opts: TemplateOpts): string {
  if (!opts.ctaLabel || !opts.ctaHref) return "";
  const accent = ACCENTS[opts.accent];
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:24px 0 4px">
        <tr><td style="border-radius:8px;background:${accent.button}">
          <a href="${esc(opts.ctaHref)}"
            style="display:inline-block;padding:11px 22px;font-size:14px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:8px;background:${accent.button}">
            ${esc(opts.ctaLabel)}
          </a>
        </td></tr>
      </table>`;
}

function subheadingHtml(subheading: SafeHtml | undefined): string {
  return subheading
    ? `<p style="margin:0 0 20px;font-size:14px;color:#a1a1aa;line-height:1.55">${subheading.html}</p>`
    : "";
}

function footerHtml(t: Translator, siteUrl: string | undefined): string {
  return siteUrl
    ? `<p style="margin:0;font-size:11px;color:#52525b;line-height:1.5">
        ${tHtml(t, "notify.email.footer", { brand: trustedHtml(`<a href="${esc(siteUrl)}" style="color:#71717a;text-decoration:none">Summonarr</a>`) }).html}
      </p>`
    : `<p style="margin:0;font-size:11px;color:#52525b;line-height:1.5">${tHtml(t, "notify.email.footer", { brand: "Summonarr" }).html}</p>`;
}

// The page shell: wordmark bar, heading, content, CTA and footer. Every
// fragment above is already escaped or SafeHtml.
function richEmailHtml(opts: TemplateOpts): string {
  const accent = ACCENTS[opts.accent];
  const contentBlock = contentBlockHtml(opts);
  const ctaHtml = ctaButtonHtml(opts);
  const subheading = subheadingHtml(opts.subheading);
  const footer = footerHtml(opts.lang.t, opts.siteUrl);

  return `<!DOCTYPE html>
<html lang="${opts.lang.locale}">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width,initial-scale=1"/>
  <meta name="color-scheme" content="dark"/>
  <meta name="supported-color-schemes" content="dark"/>
  <title>${esc(opts.heading)}</title>
</head>
<body style="margin:0;padding:0;background:#09090b;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',ui-sans-serif,system-ui,sans-serif;color:#e4e4e7">
  <!-- Preheader: shown in inbox list previews, hidden in the body -->
  <div style="display:none;overflow:hidden;line-height:1px;max-height:0;max-width:0;opacity:0;mso-hide:all">
    ${esc(opts.preheader)}
  </div>
  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background:#09090b">
    <tr>
      <td align="center" style="padding:32px 16px">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="560" style="width:100%;max-width:560px;background:#18181b;border:1px solid #27272a;border-radius:14px;overflow:hidden">
          <!-- Accent bar + wordmark -->
          <tr>
            <td style="padding:18px 28px;background:#0f0f10;border-bottom:3px solid ${accent.bar}">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
                <tr>
                  <td style="font-size:15px;font-weight:700;letter-spacing:-0.01em;color:#fafafa">
                    Summonarr
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <!-- Heading -->
          <tr>
            <td style="padding:28px 28px 8px">
              <h1 style="margin:0 0 8px;font-size:20px;line-height:1.3;font-weight:700;color:#fafafa">
                ${esc(opts.heading)}
              </h1>
              ${subheading}
            </td>
          </tr>
          <!-- Content -->
          <tr>
            <td style="padding:4px 28px 8px">
              ${contentBlock}
              ${ctaHtml}
            </td>
          </tr>
          <!-- Footer -->
          <tr>
            <td style="padding:20px 28px 24px;border-top:1px solid #27272a">
              ${footer}
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function detailRow(label: HtmlSlot, value: HtmlSlot): string {
  return `<tr>
    <td style="padding:6px 14px 6px 0;color:#71717a;white-space:nowrap;vertical-align:top;font-size:12px;text-transform:uppercase;letter-spacing:0.04em;font-weight:600">${slotHtml(label)}</td>
    <td style="padding:6px 0;color:#e4e4e7;font-size:14px;line-height:1.5;vertical-align:top">${slotHtml(value)}</td>
  </tr>`;
}

function buildSiteUrl(siteUrl: string | undefined, path: string): string | undefined {
  if (!siteUrl) return undefined;
  const trimmed = siteUrl.replace(/\/+$/, "");
  const prefixed = path.startsWith("/") ? path : `/${path}`;
  return `${trimmed}${prefixed}`;
}

// A line break in the text becomes a <br/>: HTML collapses a bare newline, and
// Outlook ignores white-space:pre-wrap. Only after escaping, so the tag survives.
function noteBlockHtml(note: string | null | undefined, label: string): SafeHtml | undefined {
  if (!note) return undefined;
  return trustedHtml(`<div style="margin-top:14px;padding:12px 14px;background:#1f1f23;border-left:3px solid #52525b;border-radius:6px">
    <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.04em;font-weight:600;color:#71717a;margin-bottom:4px">${esc(label)}</div>
    <div style="font-size:13px;color:#d4d4d8;line-height:1.5">${esc(note).replace(/\r\n|\r|\n/g, "<br/>")}</div>
  </div>`);
}

// ─── Notifiers ──────────────────────────────────────────────────────────────

// The frame every user-facing notifier shares: the email switch and transport
// gate, the recipient's language, the named media title in that language
// (guardrail 40a), one send, and the never-throw contract — a failure is logged
// once under `logLabel`, never with the address.
/**
 * Whether sending this mail again later could work. Not worth repeating: the
 * provider's verdict on THIS message (Resend 4xx other than 429, an SMTP 5xx
 * reply) and this server's own configuration (no host, a refused host, a bad
 * port, a server without the TLS or AUTH support the configuration demands).
 * Everything else — no connection, a timeout, an SMTP 4xx, a provider 5xx — is.
 */
export function isTransientEmailFailure(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return true;
  const { httpStatus, responseCode, message, name, code, permanent } = err as {
    httpStatus?: unknown; responseCode?: unknown; message?: unknown; name?: unknown; code?: unknown; permanent?: unknown;
  };
  if (typeof httpStatus === "number") return httpStatus === 429 || httpStatus >= 500;
  if (typeof responseCode === "number") return responseCode < 500;
  // The in-repo SMTP client (smtp.ts) names the reply code `code`, and marks
  // its own policy refusals (TLS/AUTH the configuration demands, a bad
  // address) `permanent`.
  if (name === "SmtpError") {
    if (permanent === true) return false;
    if (typeof code === "number") return code < 500;
  }
  if (typeof message === "string" && /not configured|^Refusing SMTP host|^Invalid SMTP port/.test(message)) return false;
  return true;
}

// One fan-out's shared transport: the email Settings are read, and the SMTP
// host resolved and validated, ONCE for the whole batch — on first use —
// instead of once per recipient. A failure of that read fails every send of
// the batch the same way a per-send read would have (logged, kept owed when it
// can pass). Hand one to each per-user notifier call of a batch; never keep
// one past the batch (a settings change must reach the next one).
export type EmailBatch = { transport(): Promise<{ cfg: EmailConfig; smtp: SmtpConfig | undefined } | null> };

export function emailBatch(): EmailBatch {
  let shared: ReturnType<EmailBatch["transport"]> | null = null;
  return {
    transport: () =>
      (shared ??= (async () => {
        const cfg = await getEmailConfig();
        if (!cfg || !isBackendConfigured(cfg)) return null;
        return { cfg, smtp: await batchSmtpConfig(cfg) };
      })()),
  };
}

// Answers true when the send FAILED in a way worth repeating
// (isTransientEmailFailure) — the request notices keep that mail owed
// (guardrail 14f). False: sent, switched off, or refused for good. Never throws.
async function sendUserTemplate(
  to: { toEmail: string; locale?: string | null; batch?: EmailBatch },
  titleRef: TitleRef | null,
  build: (lang: Lang, title: string, cfg: EmailConfig) => { subject: string; html: string },
  logLabel: string,
): Promise<boolean> {
  try {
    const shared = to.batch ? await to.batch.transport() : null;
    const cfg = to.batch ? shared?.cfg : await getEmailConfig();
    if (!cfg || !isBackendConfigured(cfg)) return false;
    const lang = langFor(to.locale);
    const title = titleRef ? await localizedTitleFor(titleRef, to.locale) : "";
    const { subject, html } = build(lang, title, cfg);
    await sendOne(cfg, to.toEmail, subject, html, shared?.smtp);
    return false;
  } catch (err) {
    console.error(`[email] Failed to send ${logLabel} notification:`, err instanceof Error ? err.message : err);
    return isTransientEmailFailure(err);
  }
}

// The admin fan-out's frame: the same gates, checked BEFORE the recipient query
// (an unconfigured transport costs no read), then each recipient's language
// through sendManyLocalized — titles resolved once per language (guardrail 40a),
// sends bounded (guardrail 31). Never throws; a failure is logged once.
async function sendAdminTemplate(
  getRecipients: () => Promise<Recipient[]>,
  render: (lang: Lang, cfg: EmailConfig) => { subject: string; html: string },
  titleRefs: readonly TitleRef[],
  logLabel: string,
): Promise<void> {
  try {
    const cfg = await getEmailConfig();
    if (!cfg || !isBackendConfigured(cfg)) return;
    const to = await getRecipients();
    if (!to.length) return;
    await sendManyLocalized(cfg, to, (lang) => render(lang, cfg), titleRefs);
  } catch (err) {
    console.error(`[email] Failed to send ${logLabel} notification:`, err instanceof Error ? err.message : err);
  }
}

export async function notifyAdminsNewRequest(data: {
  title: string;
  mediaType: string;
  requestedBy: string;
  note: string | null;
  posterPath?: string | null;
  tmdbId?: number;
  releaseYear?: string | null;
  excludeUserId?: string;
}) {
  const titleRef = { title: data.title, tmdbId: data.tmdbId, mediaType: data.mediaType };
  await sendAdminTemplate(() => getAdminEmails(data.excludeUserId), (lang, cfg) => {
    const { t } = lang;
    const title = lang.title(titleRef);
    const titleWithYear = data.releaseYear ? `${title} (${data.releaseYear})` : title;
    const mediaLabel = mediaLabelT(t, data.mediaType);
    const html = richEmailHtml({
      lang,
      preheader: t("notify.email.newRequest.preheader", { user: data.requestedBy, media: inlineLabel(mediaLabel, lang.locale), title }),
      accent: "indigo",
      heading: t("notify.email.newRequest.heading"),
      subheading: tHtml(t, "notify.email.newRequest.subheading", { media: inlineLabel(mediaLabel, lang.locale) }),
      posterPath: data.posterPath,
      mediaType: data.mediaType,
      details: [
        [t("notify.email.detail.title"), titleWithYear],
        [t("notify.email.detail.type"), mediaLabel],
        [t("notify.email.detail.requestedBy"), data.requestedBy],
      ],
      bodyHtml: noteBlockHtml(data.note, t("notify.email.note.note")),
      ctaLabel: t("notify.email.newRequest.cta"),
      ctaHref: buildSiteUrl(cfg.siteUrl, "/"),
      siteUrl: cfg.siteUrl,
    });
    return { subject: t("notify.email.newRequest.subject", { media: mediaLabel, title }), html };
  }, [titleRef], "new request");
}

export async function notifyAdminsNewIssue(data: {
  title: string;
  mediaType: string;
  tmdbId?: number;
  issueType: string;
  reportedBy: string;
  note: string | null;
  posterPath?: string | null;
  issueId?: string;
  excludeUserId?: string;
}) {
  const titleRef = { title: data.title, tmdbId: data.tmdbId, mediaType: data.mediaType };
  const ctaPath = data.issueId ? `/admin/issues?selected=${data.issueId}` : "/admin/issues";
  // Issue managers (MANAGE_ISSUES) must get the new-issue email, matching the
  // push counterpart. getAdminEmails() picks request managers instead.
  await sendAdminTemplate(() => getIssueAdminEmails({ excludeUserId: data.excludeUserId }), (lang, cfg) => {
    const { t } = lang;
    const title = lang.title(titleRef);
    const mediaLabel = mediaLabelT(t, data.mediaType);
    const issueLabel = issueTypeLabelT(t, data.issueType);
    const html = richEmailHtml({
      lang,
      preheader: t("notify.email.newIssue.preheader", { user: data.reportedBy, issue: inlineLabel(issueLabel, lang.locale), title }),
      accent: "amber",
      heading: t("notify.email.newIssue.heading"),
      subheading: tHtml(t, "notify.email.newIssue.subheading", { media: inlineLabel(mediaLabel, lang.locale) }),
      posterPath: data.posterPath,
      mediaType: data.mediaType,
      details: [
        [t("notify.email.detail.title"), title],
        [t("notify.email.detail.type"), mediaLabel],
        [t("notify.email.detail.issue"), issueLabel],
        [t("notify.email.detail.reportedBy"), data.reportedBy],
      ],
      bodyHtml: noteBlockHtml(data.note, t("notify.email.note.description")),
      ctaLabel: t("notify.email.newIssue.cta"),
      ctaHref: buildSiteUrl(cfg.siteUrl, ctaPath),
      siteUrl: cfg.siteUrl,
    });
    return { subject: t("notify.email.newIssue.subject", { title }), html };
  }, [titleRef], "new issue");
}

export async function notifyAdminsIssueMessageEmail(data: {
  issueTitle: string;
  tmdbId?: number;
  mediaType?: string;
  userName: string;
  body: string;
  issueId: string;
  excludeUserId?: IssueAdminScope["excludeUserId"];
  fromAdmin?: boolean;
  restrictToUserId?: string;
}): Promise<void> {
  const titleRef = { title: data.issueTitle, tmdbId: data.tmdbId, mediaType: data.mediaType };
  await sendAdminTemplate(
    () => getIssueAdminEmails({ excludeUserId: data.excludeUserId, restrictToUserId: data.restrictToUserId }),
    (lang, cfg) => {
      const { t } = lang;
      const title = lang.title(titleRef);
      const subject = data.fromAdmin
        ? t("notify.email.adminIssueMessage.subjectFromAdmin", { title })
        : t("notify.email.adminIssueMessage.subject", { title });
      const html = richEmailHtml({
        lang,
        preheader: t("notify.email.adminIssueMessage.preheader", { user: data.userName, title }),
        accent: "amber",
        heading: data.fromAdmin
          ? t("notify.email.adminIssueMessage.headingFromAdmin")
          : t("notify.email.adminIssueMessage.heading"),
        subheading: tHtml(t, "notify.email.adminIssueMessage.subheading", { user: data.userName }),
        details: [
          [t("notify.email.detail.issue"), title],
          [t("notify.email.detail.from"), data.userName],
        ],
        bodyHtml: noteBlockHtml(data.body, t("notify.email.note.message")),
        ctaLabel: t("notify.email.cta.viewIssue"),
        ctaHref: buildSiteUrl(cfg.siteUrl, `/admin/issues?selected=${data.issueId}`),
        siteUrl: cfg.siteUrl,
      });
      return { subject, html };
    },
    [titleRef],
    "admin issue-message",
  );
}

export async function notifyAdminsRequestCommentEmail(data: {
  title: string;
  tmdbId?: number;
  mediaType?: string;
  userName: string;
  body: string;
  requestId: string;
  excludeUserId?: string;
}): Promise<void> {
  const titleRef = { title: data.title, tmdbId: data.tmdbId, mediaType: data.mediaType };
  await sendAdminTemplate(() => getAdminEmails(data.excludeUserId, { emailOnComment: true }), (lang, cfg) => {
    const { t } = lang;
    const title = lang.title(titleRef);
    const html = richEmailHtml({
      lang,
      preheader: t("notify.email.adminRequestComment.preheader", { user: data.userName, title }),
      accent: "amber",
      heading: t("notify.email.adminRequestComment.heading"),
      subheading: tHtml(t, "notify.email.adminRequestComment.subheading", { user: data.userName }),
      details: [
        [t("notify.email.detail.request"), title],
        [t("notify.email.detail.from"), data.userName],
      ],
      bodyHtml: noteBlockHtml(data.body, t("notify.email.note.message")),
      ctaLabel: t("notify.email.cta.viewRequestQueue"),
      ctaHref: buildSiteUrl(cfg.siteUrl, `/admin?comments=${data.requestId}`),
      siteUrl: cfg.siteUrl,
    });
    return { subject: t("notify.email.adminRequestComment.subject", { title }), html };
  }, [titleRef], "admin request-comment");
}

export async function notifyUserRequestCommentEmail(data: {
  toEmail: string;
  title: string;
  tmdbId?: number;
  mediaType?: string;
  authorName: string;
  body: string;
  requestId: string;
  /** The recipient's stored User.locale (null → the instance default). */
  locale?: string | null;
}): Promise<void> {
  await sendUserTemplate(data, { title: data.title, tmdbId: data.tmdbId, mediaType: data.mediaType }, (lang, title, cfg) => {
    const { t } = lang;
    const html = richEmailHtml({
      lang,
      preheader: t("notify.email.userRequestComment.preheader", { user: data.authorName, title }),
      accent: "indigo",
      heading: t("notify.email.userRequestComment.heading"),
      subheading: tHtml(t, "notify.email.userRequestComment.subheading", { user: data.authorName }),
      details: [
        [t("notify.email.detail.request"), title],
        [t("notify.email.detail.from"), data.authorName],
      ],
      bodyHtml: noteBlockHtml(data.body, t("notify.email.note.message")),
      ctaLabel: t("notify.email.cta.viewRequests"),
      ctaHref: buildSiteUrl(cfg.siteUrl, `/requests?comments=${data.requestId}`),
      siteUrl: cfg.siteUrl,
    });
    return { subject: t("notify.email.userRequestComment.subject", { title }), html };
  }, "user request-comment");
}

export async function notifyUserIssueMessageEmail(data: {
  toEmail: string;
  issueTitle: string;
  tmdbId?: number;
  mediaType?: string;
  authorName: string;
  body: string;
  /** The recipient's stored User.locale (null → the instance default). */
  locale?: string | null;
}): Promise<void> {
  await sendUserTemplate(data, { title: data.issueTitle, tmdbId: data.tmdbId, mediaType: data.mediaType }, (lang, title, cfg) => {
    const { t } = lang;
    const html = richEmailHtml({
      lang,
      preheader: t("notify.email.userIssueMessage.preheader", { user: data.authorName, title }),
      accent: "indigo",
      heading: t("notify.email.userIssueMessage.heading"),
      subheading: tHtml(t, "notify.email.userIssueMessage.subheading", { user: data.authorName }),
      details: [
        [t("notify.email.detail.issue"), title],
        [t("notify.email.detail.from"), data.authorName],
      ],
      bodyHtml: noteBlockHtml(data.body, t("notify.email.note.message")),
      ctaLabel: t("notify.email.cta.viewIssue"),
      ctaHref: buildSiteUrl(cfg.siteUrl, "/issues"),
      siteUrl: cfg.siteUrl,
    });
    return { subject: t("notify.email.userIssueMessage.subject", { title }), html };
  }, "user issue-message");
}

export async function notifyUserRequestApprovedEmail(data: {
  toEmail: string;
  title: string;
  mediaType: string;
  posterPath?: string | null;
  tmdbId?: number;
  /** The recipient's stored User.locale (null → the instance default). */
  locale?: string | null;
  /** A fan-out's shared transport (emailBatch), so the batch reads the config once. */
  batch?: EmailBatch;
}): Promise<boolean> {
  return sendUserTemplate(data, { title: data.title, tmdbId: data.tmdbId, mediaType: data.mediaType }, (lang, title, cfg) => {
    const { t } = lang;
    const mediaLabel = mediaLabelT(t, data.mediaType);
    const html = richEmailHtml({
      lang,
      preheader: t("notify.email.approved.preheader", { media: inlineLabel(mediaLabel, lang.locale), title }),
      accent: "green",
      heading: t("notify.email.approved.heading"),
      subheading: tHtml(t, "notify.email.approved.subheading", { media: strong(mediaLabel), title: strong(title) }),
      posterPath: data.posterPath,
      mediaType: data.mediaType,
      ctaLabel: t("notify.email.cta.viewRequests"),
      ctaHref: buildSiteUrl(cfg.siteUrl, "/requests"),
      siteUrl: cfg.siteUrl,
    });
    return { subject: t("notify.email.approved.subject", { media: mediaLabel, title }), html };
  }, "user approved");
}

export async function notifyUserRequestDeclinedEmail(data: {
  toEmail: string;
  title: string;
  mediaType: string;
  tmdbId?: number;
  adminNote?: string | null;
  posterPath?: string | null;
  /** The recipient's stored User.locale (null → the instance default). */
  locale?: string | null;
  /** A fan-out's shared transport (emailBatch), so the batch reads the config once. */
  batch?: EmailBatch;
}): Promise<boolean> {
  return sendUserTemplate(data, { title: data.title, tmdbId: data.tmdbId, mediaType: data.mediaType }, (lang, title, cfg) => {
    const { t } = lang;
    const mediaLabel = mediaLabelT(t, data.mediaType);
    const html = richEmailHtml({
      lang,
      preheader: t("notify.email.declined.preheader", { media: inlineLabel(mediaLabel, lang.locale), title }),
      accent: "red",
      heading: t("notify.email.declined.heading"),
      subheading: tHtml(t, "notify.email.declined.subheading", { media: strong(mediaLabel), title: strong(title) }),
      posterPath: data.posterPath,
      mediaType: data.mediaType,
      bodyHtml: noteBlockHtml(data.adminNote, t("notify.email.note.adminNote")),
      ctaLabel: t("notify.email.cta.viewRequests"),
      ctaHref: buildSiteUrl(cfg.siteUrl, "/requests"),
      siteUrl: cfg.siteUrl,
    });
    return { subject: t("notify.email.declined.subject", { media: mediaLabel, title }), html };
  }, "user declined");
}

export async function notifyUserRequestAvailableEmail(data: {
  toEmail: string;
  title: string;
  mediaType: string;
  posterPath?: string | null;
  tmdbId?: number;
  /** The recipient's stored User.locale (null → the instance default). */
  locale?: string | null;
  /** A fan-out's shared transport (emailBatch), so the batch reads the config once. */
  batch?: EmailBatch;
}): Promise<boolean> {
  const mediaSlug = data.mediaType === "MOVIE" ? "movie" : "tv";
  const deepLink = data.tmdbId ? `/${mediaSlug}/${data.tmdbId}` : "/requests";
  return sendUserTemplate(data, { title: data.title, tmdbId: data.tmdbId, mediaType: data.mediaType }, (lang, title, cfg) => {
    const { t } = lang;
    const mediaLabel = mediaLabelT(t, data.mediaType);
    const html = richEmailHtml({
      lang,
      preheader: t("notify.email.available.preheader", { title }),
      accent: "green",
      heading: t("notify.email.available.heading"),
      subheading: tHtml(t, "notify.email.available.subheading", { media: strong(mediaLabel), title: strong(title) }),
      posterPath: data.posterPath,
      mediaType: data.mediaType,
      ctaLabel: t("notify.email.available.cta"),
      ctaHref: buildSiteUrl(cfg.siteUrl, deepLink),
      siteUrl: cfg.siteUrl,
    });
    return { subject: t("notify.email.available.subject", { title }), html };
  }, "user available");
}

export async function notifyAdminsDeletionVoteThreshold(data: {
  title: string;
  mediaType: string;
  voteCount: number;
  posterPath?: string | null;
  tmdbId?: number;
}) {
  const titleRef = { title: data.title, tmdbId: data.tmdbId, mediaType: data.mediaType };
  await sendAdminTemplate(() => getAdminEmails(), (lang, cfg) => {
    const { t } = lang;
    const title = lang.title(titleRef);
    const mediaLabel = mediaLabelT(t, data.mediaType);
    const html = richEmailHtml({
      lang,
      preheader: t("notify.email.deletionVote.preheader", { votes: String(data.voteCount), title }),
      accent: "amber",
      heading: t("notify.email.deletionVote.heading"),
      subheading: tHtml(t, "notify.email.deletionVote.subheading", { media: inlineLabel(mediaLabel, lang.locale) }),
      posterPath: data.posterPath,
      mediaType: data.mediaType,
      details: [
        [t("notify.email.detail.title"), title],
        [t("notify.email.detail.type"), mediaLabel],
        [t("notify.email.detail.votes"), String(data.voteCount)],
      ],
      ctaLabel: t("notify.email.deletionVote.cta"),
      ctaHref: buildSiteUrl(cfg.siteUrl, "/votes"),
      siteUrl: cfg.siteUrl,
    });
    return { subject: t("notify.email.deletionVote.subject", { title }), html };
  }, [titleRef], "deletion vote threshold");
}

// The "if this wasn't you" sentence for each advice kind (see `advice` below).
const SECURITY_ADVICE_SUBHEADING = {
  mfa: "notify.email.security.subheading",
  account: "notify.email.account.subheading",
  "sign-in": "notify.email.signin.subheading",
} as const;

// Account-security notice (two-factor changed / locked, account events, a new
// app sign-in). Best-effort like every notifier here: gated on the same email
// switch, never throws. Plain text only in `message` — it is escaped, so no
// caller can inject markup.
export async function notifyUserSecurityEventEmail(data: {
  toEmail: string;
  subject: string;
  heading: string;
  message: string;
  /** The recipient's stored User.locale (null → the instance default). */
  locale?: string | null;
  /** Where the button goes. Default: the two-factor section of the profile. */
  ctaPath?: string;
  /**
   * The "if this wasn't you" advice. "mfa" (default) says to change the password
   * and review two-factor; "account" says to contact an administrator — after a
   * password change or a sign-out-everywhere the recipient may no longer be able
   * to sign in at all; "sign-in" says to sign the new device out and change the
   * password — after a new sign-in the owner is still signed in themselves.
   */
  advice?: "mfa" | "account" | "sign-in";
}): Promise<void> {
  await sendUserTemplate(data, null, (lang, _title, cfg) => {
    const { t } = lang;
    const html = richEmailHtml({
      lang,
      preheader: data.message,
      accent: "amber",
      heading: data.heading,
      subheading: tHtml(t, SECURITY_ADVICE_SUBHEADING[data.advice ?? "mfa"], { message: data.message }),
      ctaLabel: cfg.siteUrl ? t("notify.email.security.cta") : undefined,
      ctaHref: cfg.siteUrl ? buildSiteUrl(cfg.siteUrl, data.ctaPath ?? "/profile#two-factor") : undefined,
      siteUrl: cfg.siteUrl,
    });
    return { subject: data.subject, html };
  }, "security");
}

// `locale` is the language to write the test email in (the settings route passes
// the requesting admin's); omitted → the instance default. `overrides` replaces
// stored transport settings for this one send (an unsaved config under test).
export async function sendTestEmail(to: string, locale?: string | null, overrides?: EmailTransportOverrides): Promise<void> {
  // Bypass the send toggle (but not the feature flag) so admins can verify the
  // SMTP/Resend transport before switching notification emails on.
  const cfg = await getEmailConfig({ ignoreSendToggle: true, overrides });
  if (!cfg) throw new Error("Email integration is disabled");
  if (!isBackendConfigured(cfg)) {
    throw new Error(cfg.backend === "resend" ? "Resend API key not configured" : "SMTP not configured");
  }
  const lang = langFor(locale);
  const { t } = lang;
  const html = richEmailHtml({
    lang,
    preheader: t("notify.email.test.preheader"),
    accent: "indigo",
    heading: t("notify.email.test.heading"),
    subheading: tHtml(t, "notify.email.test.subheading", { backend: strong(cfg.backend === "resend" ? "Resend" : "SMTP") }),
    ctaLabel: cfg.siteUrl ? t("notify.email.test.cta") : undefined,
    ctaHref: cfg.siteUrl ? buildSiteUrl(cfg.siteUrl, "/") : undefined,
    siteUrl: cfg.siteUrl,
  });
  await sendOne(cfg, to, t("notify.email.test.subject"), html);
}

// Mails a one-time verification link to `to` for the Jellyfin self-service
// notification-email flow. Throws when no transport is configured (the route
// surfaces that to the user). The raw token travels only in this link.
// `locale` is the language to write it in (the route passes the requesting
// user's); omitted → the instance default.
export async function sendNotificationEmailVerification(to: string, token: string, locale?: string | null): Promise<void> {
  const cfg = await getEmailConfig();
  if (!cfg || !isBackendConfigured(cfg)) {
    throw new Error("Email transport is not configured on this server");
  }
  let base = (cfg.siteUrl || "").replace(/\/+$/, "");
  if (!base) {
    // AUTH_URL is the bare origin; on a BASE_PATH deployment the app (and this
    // route) live under that prefix, so the fallback link needs it too or the
    // emailed Confirm link 404s (the same rule calendarSiteUrl applies).
    const authUrl = (process.env.AUTH_URL || "").trim();
    if (authUrl) base = plexReturnBase(authUrl, "", process.env.BASE_PATH ?? "");
  }
  if (!base) throw new Error("No site URL is configured for the verification link");
  const verifyUrl = `${base}/api/profile/notification-email/confirm?token=${encodeURIComponent(token)}`;
  const lang = langFor(locale);
  const { t } = lang;
  const html = richEmailHtml({
    lang,
    preheader: t("notify.email.verify.preheader"),
    accent: "indigo",
    heading: t("notify.email.verify.heading"),
    subheading: tHtml(t, "notify.email.verify.subheading"),
    ctaLabel: t("notify.email.verify.cta"),
    ctaHref: verifyUrl,
    siteUrl: cfg.siteUrl,
  });
  await sendOne(cfg, to, t("notify.email.verify.subject"), html);
}

// Emphasis inside a subheading. A plain string is escaped.
function strong(value: HtmlSlot): SafeHtml {
  return trustedHtml(`<strong style="color:#fafafa">${slotHtml(value)}</strong>`);
}

// The escaper. Template code uses it for attribute and text values it splices
// itself; a notifier hands plain strings to a slot instead (slotHtml escapes).
function esc(str: string): string {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
