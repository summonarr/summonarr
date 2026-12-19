import { DISCORD_SYNTHETIC_EMAIL_SUFFIX } from "@/lib/user-source";
import { prisma } from "@/lib/prisma";
import { checkRateLimit, parseRateLimit } from "@/lib/rate-limit";
import { defaultPermissionsForRole } from "@/lib/permissions";
import { sessionForUser } from "@/lib/auto-request";
import { createMediaRequest, loadRequestContext, type CreateMediaRequestResult } from "@/lib/request-create";
import { TMDB_POSTER_BASE, editOriginal, loadPending, quotaWindowLabel, releaseYearOf, resultTitles } from "../reply";
import { PENDING_SEARCH } from "../pending-schemas";
import { holdsAutoApproveRole, loadDiscordRequestSettings, maintenanceRefuses } from "../request-gates";
import type { ComponentContext, PendingSearch, TmdbResult } from "../types";

// The Discord /request picker files through the request chokepoint
// (createMediaRequest) like the web route and the watchlist auto-request: the
// instance routing and its grants, quota, blacklist, content rating, duplicate
// and stale-decline handling, mirroring, auto-approve with its push and
// rollback, and the admin alerts are ONE copy. Only the Discord parts live here:
// the maintenance gate and the auto-approve role (request-gates.ts, shared with
// the /request command), the linked/shadow account, the deactivation gate, and
// the reply.

// The admin alerts run once the response is sent; Discord was answered before
// this handler started, so they run now.
function runNow(task: () => Promise<void>): void {
  void task().catch((err) => console.error("[interactions] deferred request task failed:", err));
}

// `pick:<interactionId>:<discordUserId>:<index>` — a /request result button.
export async function handlePick(ctx: ComponentContext): Promise<void> {
  const { interaction, t, locale, appId, token, customId, discordUserId } = ctx;
  const [, interactionId, userId, idxStr] = customId.split(":");

  if (discordUserId !== userId) return;

  const key = `p:${interactionId}:${discordUserId}`;
  const pending = await loadPending(key, PENDING_SEARCH);
  if (!pending) {
    prisma.discordSearchCache.delete({ where: { queryKey: key } }).catch(() => {});
    await editOriginal(appId, token, {
      content: t("notify.bot.pick.expired"),
      embeds: [],
      components: [],
    });
    return;
  }

  const selected = pickedResult(pending, idxStr);
  if (!selected) {
    await editOriginal(appId, token, { content: t("notify.bot.pick.invalid"), embeds: [], components: [] });
    return;
  }

  // The pending search row is NOT consumed here. Every gate (maintenance,
  // permission, blacklist, rating, quota, already-requested, permanently denied)
  // answers without creating anything; consuming the row first made the user's
  // next pick from the same results answer "search expired". It is deleted once
  // the chokepoint has filed the pick (or found the title already here).

  // A user who ran /request BEFORE maintenance was enabled could still click a
  // result afterwards and create a request (incl. auto-approve → ARR push).
  if (await maintenanceRefuses(discordUserId)) {
    await editOriginal(appId, token, { content: t("notify.bot.maintenance"), embeds: [], components: [] });
    return;
  }

  // A Discord auto-approve role both exempts the clicker from the linked-account
  // requirement and auto-approves the request (the chokepoint's `autoApprove`).
  const settings = await loadDiscordRequestSettings();
  const hasAutoApproveRole = holdsAutoApproveRole(settings.autoApproveRoles, interaction.member?.roles ?? []);
  const dbUser = await resolveRequester(ctx, pending, settings.requireLinked && !hasAutoApproveRole);
  if (!dbUser) {
    await editOriginal(appId, token, {
      content: t("notify.bot.linkRequiredToRequest"),
      embeds: [],
      components: [],
    });
    return;
  }

  // The reply's language, from cached translations only (guardrail 40a). The
  // request is filed with TMDB's English title (`meta` below): stored data
  // stays English.
  const confirmEmbed: Record<string, unknown> = { title: (await resultTitles([selected], locale))(selected) };
  if (selected.posterPath) {
    confirmEmbed.thumbnail = { url: `${TMDB_POSTER_BASE}${selected.posterPath}` };
  }

  // Deactivation gate. A deactivated (banned) account keeps its role, permissions and
  // discordId fully intact — only `deactivatedAt` is set — so every permission check
  // below still passes for it. Session-backed transports hard-fail these users in
  // verifyAndRefreshSession; Discord is not session-backed, so without this the banned
  // user keeps creating (and, with an auto-approve role, auto-approving) requests.
  if (dbUser.deactivatedAt) {
    confirmEmbed.color = 0xed4245;
    confirmEmbed.description = `(${selected.releaseYear}) — ${t("notify.bot.pick.deactivated")}`;
    await editOriginal(appId, token, { content: "", embeds: [confirmEmbed], components: [] });
    return;
  }

  // The chokepoint, as this account. Discord has no instance picker, no profile
  // and no note: routing is server-side (an auto-routed instance the user can't
  // use falls back to the default), and the title's metadata is the server's own
  // TMDB search result this pick came from.
  const requestCtx = await loadRequestContext(dbUser.id);

  // The web POST's per-user request budget, spent on the click: the route spends
  // it, not the chokepoint. A refused pick files nothing; the user runs /request again.
  if (!checkRateLimit(`requests:${dbUser.id}`, parseRateLimit(requestCtx.settings.rateLimitRequests, 20), 60 * 1000)) {
    await editOriginal(appId, token, { content: t("notify.bot.tooFast"), embeds: [], components: [] });
    return;
  }

  const result = await createMediaRequest(
    sessionForUser(dbUser),
    requestCtx,
    { tmdbId: selected.id, mediaType: selected.mediaType === "movie" ? "MOVIE" : "TV" },
    t,
    {
      afterResponse: runNow,
      autoApprove: hasAutoApproveRole,
      meta: { title: selected.title, posterPath: selected.posterPath ?? null, releaseYear: releaseYearOf(selected) },
    },
  );

  if (!result.ok) {
    await editOriginal(appId, token, { content: "", embeds: [refusalEmbed(confirmEmbed, result, selected.releaseYear, t)], components: [] });
    return;
  }

  // Consume the pending search row only now: the pick is filed (or the title is
  // already here), and the reply that settles it follows. Best-effort — the row
  // also expires.
  prisma.discordSearchCache.delete({ where: { queryKey: key } }).catch(() => {});

  const { note, color } = filedNote(result, t);
  confirmEmbed.color = color;
  confirmEmbed.description = `(${selected.releaseYear}) — ${note}`;
  await editOriginal(appId, token, { content: t("notify.bot.pick.submitted"), embeds: [confirmEmbed], components: [] });
}

// The picked result, or null for an index or entry the stored search can't
// answer. The row is this server's own write, read back from the database: a
// result without a usable id, type and title must not be filed.
function pickedResult(pending: PendingSearch, idxStr: string | undefined): TmdbResult | null {
  const results: unknown[] = Array.isArray(pending.results) ? pending.results : [];
  const r = results[parseInt(idxStr ?? "", 10)] as Partial<TmdbResult> | undefined;
  if (!r || typeof r !== "object") return null;
  if (!Number.isInteger(r.id) || (r.mediaType !== "movie" && r.mediaType !== "tv") || typeof r.title !== "string") return null;
  return r as TmdbResult;
}

// The account the request is filed as: the clicker's linked site account, which
// the linked-account requirement insists on; otherwise their own row, created as
// a shadow account with a synthetic email if they have none (they can merge it
// into a real account via /link). Null when a link is required and missing.
async function resolveRequester(ctx: ComponentContext, pending: PendingSearch, mustBeLinked: boolean) {
  const { discordUser, discordUserId } = ctx;
  if (mustBeLinked) {
    return prisma.user.findFirst({
      where: { discordId: discordUserId, NOT: { email: { endsWith: DISCORD_SYNTHETIC_EMAIL_SUFFIX } } },
    });
  }
  // The LIVE username from the component interaction rather than the cached
  // `pending.discordUsername` (captured at /request time, possibly stale).
  const liveUsername = (discordUser.username as string | undefined) ?? pending.discordUsername;
  const dbUser = await prisma.user.upsert({
    where: { discordId: discordUserId },
    // `permissions` is seeded on create only — deliberately NOT re-set on update, so an
    // admin's per-user permission edits aren't clobbered on every Discord interaction.
    // Legacy rows with permissions=0 stay correct via the effectivePermissions(role, …)
    // fallback in sessionForUser; don't "fix" this by adding permissions to `update`.
    update: {},
    create: {
      discordId: discordUserId,
      name: liveUsername,
      email: `discord_${discordUserId}${DISCORD_SYNTHETIC_EMAIL_SUFFIX}`,
      permissions: defaultPermissionsForRole("USER"),
    },
  });
  // Refresh the display name for SHADOW rows only. `/link` puts the same discordId on
  // the user's REAL row (mergeDiscordIntoWebAccount), so an unconditional
  // `update: { name }` rewrote a provider-provisioned name (Plex/OIDC/registration)
  // with the Discord handle on every result click — and nothing in the UI sets it back.
  if (dbUser.email.endsWith(DISCORD_SYNTHETIC_EMAIL_SUFFIX) && dbUser.name !== liveUsername) {
    return prisma.user.update({ where: { id: dbUser.id }, data: { name: liveUsername } });
  }
  return dbUser;
}

// What the requester is told about a filed pick.
function filedNote(result: Extract<CreateMediaRequestResult, { ok: true }>, t: ComponentContext["t"]): { note: string; color: number } {
  // A library hit is NOT a request: no row, so it doesn't consume the quota.
  if (result.kind === "already-available") return { note: t("notify.bot.pick.inLibrary"), color: 0x57f287 };
  // The push failed and the request rolled back to PENDING — don't tell the
  // user it's "being downloaded"; an admin will review it.
  if (result.branch === "auto-approve" && result.pushFailed) return { note: t("notify.bot.pick.arrFailed"), color: 0xfee75c };
  const key = result.branch === "auto-approve" ? "notify.bot.pick.autoApproved" : result.branch === "mirror-approved" ? "notify.bot.pick.mirrored" : "notify.bot.pick.pending";
  return { note: t(key), color: 0x57f287 };
}

// The reply for a refused pick. A refusal the picker can't produce (it sends no
// instance, profile or note, and its metadata is the server's own) is a fault,
// thrown to the handler's error reply.
function refusalEmbed(
  embed: Record<string, unknown>,
  result: Extract<CreateMediaRequestResult, { ok: false }>,
  releaseYear: string | null | undefined,
  t: ComponentContext["t"],
): Record<string, unknown> {
  const red = (key: string) => ({ ...embed, color: 0xed4245, description: `(${releaseYear}) — ${t(key)}` });
  switch (result.reason) {
    case "forbidden":
      return red("notify.bot.pick.noPermission");
    case "blacklisted":
      return red("notify.bot.pick.blacklisted");
    case "rating-cap":
      return red("notify.bot.pick.rating");
    case "permanently-declined":
      return red("notify.bot.pick.permanentlyDenied");
    case "already-requested":
      return { ...embed, color: 0xfee75c, description: `(${releaseYear}) — ${t("notify.bot.pick.alreadyRequested")}` };
    case "quota":
      return {
        ...embed,
        color: 0xed4245,
        description: t("notify.bot.pick.quota", { limit: result.quota?.limit ?? 0, window: quotaWindowLabel(t, result.quota?.windowLabel) }),
      };
    default:
      throw new Error(`[interactions] unexpected request refusal: ${result.reason}`);
  }
}
