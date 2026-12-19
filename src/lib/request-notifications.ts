import "server-only";
import { settleLimit } from "./concurrency";
import { prisma } from "./prisma";
import { notifyUsersRequestsApproved, notifyUsersRequestsAvailable, notifyUsersRequestsDeclined } from "./discord-notify";
import { notifyUsersRequestsApprovedPush, notifyUsersRequestsAvailablePush, notifyUsersRequestsDeclinedPush } from "./push";
import { emailBatch, notifyUserRequestApprovedEmail, notifyUserRequestDeclinedEmail, notifyUserRequestAvailableEmail } from "./email";
import { resolveUserNotificationEmail } from "./notification-email";
import { claimAvailableNotificationWinners } from "./notify-available";
import { buildNotificationData } from "./notification-data";
import { emitNotificationEvents } from "./notify-agents";
import type { NotifyEvent } from "./notify-events";
import { OUTBOX_APPROVED_KIND, OUTBOX_AVAILABLE_KIND, OUTBOX_DECLINED_KIND, holdOutboxLock, settleOutbox, type AvailableChannel, type NoticeChannel } from "./outbox";

interface RequestInfo {
  requestedBy: string;
  title: string;
  mediaType: string;
  // DECLINED: the row's stored note (see StatusChangeTarget).
  adminNote?: string | null;
  posterPath?: string | null;
  tmdbId?: number;
  // The row's id and instance (guardrail 32): the outbound event names both.
  requestId: string;
  arrInstance: string;
}

export interface PendingAvailableRequest {
  id: string;
  requestedBy: string;
  title: string;
  mediaType: string;
  // posterPath + tmdbId are optional to keep this interface compatible with
  // older webhook-handler selects, but supplying them enables the email-channel
  // branch in notifyAvailablePerServer.
  posterPath?: string | null;
  tmdbId?: number | null;
  // REQUIRED: the outbound `request.available` event names the instance
  // (guardrail 32), and a select that leaves it off would silently report the
  // default slug for a 4K/named request — the webhook polls shipped that way.
  arrInstance: string;
  user: { mediaServer: string | null } | null;
}

type InAppNotificationType = "REQUEST_APPROVED" | "REQUEST_AVAILABLE" | "REQUEST_DECLINED";

function inAppBodyFor(type: InAppNotificationType, mediaType: string): string {
  const label = mediaType === "MOVIE" ? "movie" : "TV show";
  if (type === "REQUEST_APPROVED") return `Your ${label} request was approved and is downloading.`;
  if (type === "REQUEST_AVAILABLE") return `Your ${label} is now available to watch.`;
  return `Your ${label} request was declined.`;
}

// Whether a requester whose account watches on `mediaServer` can see the title
// now: on their own server, or on the other one when theirs isn't configured. No
// preference (null) takes either server. One rule for the poll's exit test and
// the notify filter, so the poll never stops early for a row the filter drops.
function satisfiedFor(
  mediaServer: string | null,
  inPlex: boolean,
  inJellyfin: boolean,
  plexConfigured: boolean,
  jellyfinConfigured: boolean,
): boolean {
  if (!mediaServer) return inPlex || inJellyfin || (!plexConfigured && !jellyfinConfigured);
  if (mediaServer === "plex") return inPlex || (!plexConfigured && (inJellyfin || !jellyfinConfigured));
  if (mediaServer === "jellyfin") return inJellyfin || (!jellyfinConfigured && (inPlex || !plexConfigured));
  return false;
}

// `inPlex`/`inJellyfin` are COLLAPSED booleans — the instance that proved
// presence is not carried here — and that stays sound under multi-server
// per-user visibility grants for one structural reason: every caller of this
// function probes only servers EVERY user can see. pollAndNotifyAvailable's
// checkPlex/checkJellyfin closures are built by visibleAvailabilityChecks
// (arr-webhook-events.ts) over the configured servers whose registry entry is
// not restricted — the default ("") is never restricted (defaultInstanceConfig
// hard-codes restricted:false), and canViewMediaInstance answers true for any
// unrestricted instance. So `true` here already means "present on a server this
// requester can see", for every requester.
//
// A restricted named instance can only enter the picture through the sync
// orchestrator, which does carry per-instance presence and applies the
// per-requester gate itself (presentForRequester in sync-orchestrator-marking.ts).
//
// If a caller ever probes a RESTRICTED instance, this contract breaks and the
// two booleans must become per-instance (an optional slug-set parameter) plus
// the same pre-CAS grants filter the orchestrator applies. Do not widen the
// probe without doing that.
export async function notifyAvailablePerServer(
  pending: PendingAvailableRequest[],
  inPlex: boolean,
  inJellyfin: boolean,
  plexConfigured: boolean,
  jellyfinConfigured: boolean,
  logScope: string,
): Promise<void> {
  const toNotify = pending.filter((req) =>
    satisfiedFor(req.user?.mediaServer ?? null, inPlex, inJellyfin, plexConfigured, jellyfinConfigured),
  );
  if (toNotify.length === 0) return;

  // CAS on notifiedAvailable prevents duplicate "now available" notifications when Plex
  // and Jellyfin both match the item; winner filter ensures we only notify on rows we
  // actually flipped, not the full pre-CAS overlap set. requireStatusAvailable is the
  // documented contract for non-markAvailable callers (notify-available.ts): this path
  // doesn't set status itself, so it must only claim rows ALREADY AVAILABLE. Callers
  // today pre-filter to AVAILABLE (making this a no-op), but the guard keeps a future
  // caller from burning the once-only notifiedAvailable flag on a non-AVAILABLE row.
  const winners = await claimAvailableNotificationWinners(toNotify, { requireStatusAvailable: true });
  await fanOutAvailableWinners(winners, logScope);
}

export interface AvailableWinner {
  // REQUIRED: the request's id is how each channel's outbox rows are settled
  // once sent (outbox.ts). A winner without one could never be settled, and the
  // drain would send it a second time.
  id: string;
  requestedBy: string;
  title: string;
  mediaType: string;
  tmdbId?: number | null;
  posterPath?: string | null;
  // REQUIRED, not defaulted: the outbound event's `request.instance` is read
  // from here (guardrail 32). It was optional-with-`""` once, and four of the
  // seven callers silently dropped it — a 4K request marked by the arr-cache
  // passes or the webhook poll reported the default instance while the same
  // request marked by a library pass reported "4k". The compiler now makes
  // every caller carry the row's own slug.
  arrInstance: string;
}

// THE "now available" fan-out, for every path that has already won the
// once-only claim (claimAvailableNotificationWinners / claimAvailableNotifications
// — guardrail 14): the webhook poll above, every library/arr marking pass
// (src/lib/available-marking.ts, used by the orchestrator and both Resyncs), AND the manual admin "mark available"
// (notifyRequestStatusChange below, after its own CAS + disabled-account
// gate). Callers pass only the claimed, DELIVERABLE rows (disabled requesters
// already dropped — guardrail 33), so every channel here fires exactly once
// per transition. Adding a channel means adding it HERE, not at a call site —
// the sites used to repeat this list six times, and the manual path kept a
// seventh, differently-shaped copy (guardrail 14c).
//
// Every claimed winner already has one outbox row per channel, written by the
// claim itself (notify-available.ts + outbox.ts). Each channel deletes its rows
// when it returns; rows a dead process left behind are sent by the drain
// (outbox-drain.ts) through deliverAvailableChannel, the same per-channel senders.
//
// Returns the email send (bounded, awaited inside); the sync callers `void` it,
// the webhook path awaits it.
export async function fanOutAvailableWinners(winners: AvailableWinner[], logScope: string): Promise<void> {
  if (winners.length === 0) return;
  // Discord, push, the inbox and the outbound channels are not waited on, as
  // before; email is (SMTP connections are bounded — see EMAIL_SEND_CONCURRENCY).
  void deliverAvailableChannel("discord", winners, logScope);
  void deliverAvailableChannel("push", winners, logScope);
  void deliverAvailableChannel("inbox", winners, logScope);
  void deliverAvailableChannel("agents", winners, logScope);
  await deliverAvailableChannel("email", winners, logScope);
}

type ChannelPayload = { requestedBy: string; title: string; mediaType: string; tmdbId: number | undefined };
const channelPayload = (winners: AvailableWinner[]): ChannelPayload[] =>
  winners.map((r) => ({ requestedBy: r.requestedBy, title: r.title, mediaType: r.mediaType, tmdbId: r.tmdbId ?? undefined }));

// One sender per "now available" channel. Adding a channel means adding it
// HERE and to AVAILABLE_CHANNELS in outbox.ts (the type makes the two agree).
//
// A sender answers the indexes of `winners` whose send FAILED in a way worth
// repeating (or nothing when it cannot fail that way): those rows stay owed and
// the drain sends them again; every other winner's row is settled.
type FailedIndexes = number[] | void;
const AVAILABLE_SENDERS: Record<AvailableChannel, (winners: AvailableWinner[], logScope: string) => Promise<FailedIndexes>> = {
  discord: (winners) => notifyUsersRequestsAvailable(channelPayload(winners)),
  push: (winners) => notifyUsersRequestsAvailablePush(channelPayload(winners)),
  // In-app inbox for the batch winners (one createMany).
  inbox: (winners, logScope) => writeAvailableInAppNotifications(winners, logScope),
  // Outbound channels: one event per claimed request. This is the ONLY
  // `request.available` emit — notifyRequestStatusChange routes here rather
  // than emitting its own, or the manual path would fire the event twice.
  // The emit hands off to notify-agents' own in-memory retries and returns.
  agents: async (winners) => emitNotificationEvents(winners.map((w) => availableEvent(w))),
  // So the user's `emailOnAvailable` preference is honoured on the
  // webhook/sync paths too.
  email: (winners, logScope) => notifyUsersRequestsAvailableEmail(winners, logScope),
};

/**
 * Send ONE channel for these winners, then settle the outbox rows of every
 * winner whose send did not fail. Never throws. A sender that throws leaves
 * all its rows for the drain; the winners it reports as failed stay owed too.
 */
export async function deliverAvailableChannel(channel: AvailableChannel, winners: AvailableWinner[], logScope: string): Promise<void> {
  if (winners.length === 0) return;
  let failed: FailedIndexes;
  // The rows stay owned while the channel sends, however long it takes.
  const release = holdOutboxLock(OUTBOX_AVAILABLE_KIND, channel, winners.map((w) => w.id));
  try {
    failed = await AVAILABLE_SENDERS[channel](winners, logScope);
  } catch (err) {
    console.error(`[${logScope}] ${channel} available notify failed:`, err instanceof Error ? err.message : err);
    return;
  } finally {
    release();
  }
  const owed = owedIds(winners, failed, channel, logScope);
  await settleOutbox(OUTBOX_AVAILABLE_KIND, channel, winners.filter((w) => !owed.has(w.id)).map((w) => w.id));
}

// The ids that STAY OWED: the sends the channel reported as failed. They stay
// queued for the drain (it retries after the row's lock lapses,
// OUTBOX_MAX_ATTEMPTS times at most, and drops the row a day after it was
// written); every other row is settled.
function owedIds(sent: ReadonlyArray<{ id: string }>, failed: FailedIndexes, channel: NoticeChannel, logScope: string): Set<string> {
  const owed = new Set<string>();
  for (const index of failed ?? []) {
    const target = sent[index];
    if (target) owed.add(target.id);
  }
  if (owed.size > 0) console.warn(`[${logScope}] ${channel}: ${owed.size} notification(s) failed to send and stay queued for a retry`);
  return owed;
}

function availableEvent(w: AvailableWinner): NotifyEvent {
  return {
    event: "request.available",
    media: { type: w.mediaType === "MOVIE" ? "MOVIE" : "TV", tmdbId: w.tmdbId ?? null, title: w.title, posterPath: w.posterPath ?? null },
    request: { id: w.id, instance: w.arrInstance },
  };
}

type InboxRow = {
  requestedBy: string;
  title: string;
  mediaType: string;
  tmdbId?: number | null;
  posterPath?: string | null;
};

// Shared BATCH in-app inbox writer for the "now available" fan-out. Every
// AVAILABLE transition — the webhook poll (notifyAvailablePerServer above), all
// six sync-orchestrator/per-source claimAvailableNotificationWinners sites and
// the manual admin path (via fanOutAvailableWinners) — routes its winners
// through here, so the header bell / /notifications inbox gets a
// REQUEST_AVAILABLE row for every one of them. The CAS (compare-and-swap) in
// claimAvailableNotificationWinners has already deduped the winner set;
// skipDuplicates is an extra safety net.
// One createMany = one DB round-trip.
// Best-effort: swallows its own errors so an inbox-write blip never aborts the
// sync run or the triggering action. Call fire-and-forget:
// `void writeAvailableInAppNotifications(...)`.
export async function writeAvailableInAppNotifications(winners: InboxRow[], logScope = "notify"): Promise<number[]> {
  return writeInboxRows(winners, "REQUEST_AVAILABLE", logScope);
}

// One createMany of inbox rows of one type, the body copy from inAppBodyFor.
// Never throws. Answers the indexes still owed: none, or — when the one write
// failed, so no row exists — all of them.
async function writeInboxRows(rows: InboxRow[], type: InAppNotificationType, logScope: string): Promise<number[]> {
  if (rows.length === 0) return [];
  try {
    await prisma.notification.createMany({
      data: rows.map((r) =>
        buildNotificationData(r.requestedBy, {
          type,
          title: r.title,
          body: inAppBodyFor(type, r.mediaType),
          tmdbId: r.tmdbId ?? null,
          mediaType: r.mediaType,
          posterPath: r.posterPath ?? null,
          // The body is re-rendered from type + mediaType in the reader's language.
          data: { v: 1 },
        }),
      ),
      skipDuplicates: true,
    });
  } catch (err) {
    const what = type === "REQUEST_AVAILABLE" ? "available" : type === "REQUEST_APPROVED" ? "approved" : "declined";
    console.error(`[${logScope}] in-app ${what} write failed:`, err instanceof Error ? err.message : err);
    return rows.map((_, index) => index);
  }
  return [];
}

// Email-on-available fan-out for the sync/webhook AVAILABLE paths. Batch-fetch
// user prefs in a single query, send per-winner where `emailOnAvailable` is true
// and a deliverable address resolves (synthetic *.local emails return null and
// skip cleanly). The `enableUserEmails` global gate + per-event throttle live
// inside notifyUserRequestAvailableEmail. Exported so the sync routes can fan out
// the email channel for their winner rows.
export async function notifyUsersRequestsAvailableEmail(
  winners: Array<{
    requestedBy: string;
    title: string;
    mediaType: string;
    tmdbId?: number | null;
    posterPath?: string | null;
  }>,
  logScope = "notify",
): Promise<number[]> {
  // Answers the indexes of `winners` whose mail failed in a way worth repeating.
  if (winners.length === 0) return [];
  let prefsFailed = false;
  const userPrefs = await prisma.user.findMany({
    where: { id: { in: [...new Set(winners.map((w) => w.requestedBy))] } },
    select: { id: true, email: true, notificationEmail: true, emailOnAvailable: true, locale: true },
  }).catch((err) => {
    console.error(`[${logScope}] email-pref fetch failed:`, err instanceof Error ? err.message : err);
    prefsFailed = true;
    return [];
  });
  // Nobody's preference could be read: nothing was sent, everything stays owed.
  if (prefsFailed) return winners.map((_, index) => index);
  const prefByUserId = new Map(userPrefs.map((u) => [u.id, u]));
  // BOUNDED (guardrail 31), and awaited. Each send opens its own SMTP connection, and
  // firing the whole winner set at once blew past the relay's per-client connection
  // cap (see EMAIL_SEND_CONCURRENCY) — so a backlog pass, which is exactly when this
  // fans out widest, had most of its mail rejected. The
  // "now available" claim is a once-only CAS that has ALREADY been burned by the time
  // this runs, so a dropped send is never retried: that mail is simply lost.
  const recipients = winners.flatMap((w, index) => {
    const u = prefByUserId.get(w.requestedBy);
    if (!u || !u.emailOnAvailable) return [];
    const to = resolveUserNotificationEmail(u);
    return to ? [{ w, to, locale: u.locale ?? null, index }] : [];
  });
  const failed: number[] = [];
  const batch = emailBatch(); // one config read and SMTP host lookup for the fan-out
  await settleLimit(recipients, EMAIL_SEND_CONCURRENCY, async ({ w, to, locale, index }) => {
    const retry = await notifyUserRequestAvailableEmail({
      batch,
      toEmail: to,
      title: w.title,
      mediaType: w.mediaType,
      posterPath: w.posterPath ?? null,
      tmdbId: w.tmdbId ?? undefined,
      locale,
    }).catch((err) => {
      console.error(`[${logScope}] email error:`, err instanceof Error ? err.message : err);
      return true;
    });
    if (retry) failed.push(index);
  });
  return failed.sort((a, b) => a - b);
}

// SMTP connections are the scarce resource, not CPU: every real relay caps concurrent
// connections per client (Office 365 allows 3, Gmail ~10). Stay under the tightest.
const EMAIL_SEND_CONCURRENCY = 3;

// Poll for up to 12 minutes (24 × 30 s) before giving up — long enough for a
// slow Plex/Jellyfin library scan to pick up the file after a webhook.
const ITEM_POLL_INTERVAL_MS = 30_000;
const ITEM_POLL_MAX = 24;

// One in-flight poll per identical pending set: a season import fires one Download
// webhook per episode, and each used to spawn its own 12-minute 24×30s poll loop
// against Plex + Jellyfin — hundreds of concurrent pollers hammering the media
// servers during a mass import when the library scan lags. The pending rows stay
// unnotified until a poll completes, so repeat webhooks fetch the same id set and
// join the running poll (requests on different arr instances are different rows,
// so their id sets key apart).
// A request row created AFTER a running poll snapshotted its set misses that
// poll's notify — the sync orchestrator's AVAILABLE+unnotified fallback picks it
// up on the next tick.
const inFlightPolls = new Map<string, Promise<void>>();

// `restrictedOnly` marks a type whose configured servers are ALL restricted
// (visibleAvailabilityChecks): it has no probe, but it is configured — a
// requester on it is never satisfied here, and the sync's grant-aware sweep
// notifies them. With no probe at all and such a type present, nothing is
// claimed: "no server configured" would burn every requester's once-only
// claim (guardrail 14) off a library nobody looked at.
export async function pollAndNotifyAvailable(
  pending: PendingAvailableRequest[],
  checkPlex: (() => Promise<boolean>) | null,
  checkJellyfin: (() => Promise<boolean>) | null,
  logScope: string,
  restrictedOnly: { plex: boolean; jellyfin: boolean } = { plex: false, jellyfin: false },
): Promise<void> {
  const plexConfigured = !!checkPlex || restrictedOnly.plex;
  const jellyfinConfigured = !!checkJellyfin || restrictedOnly.jellyfin;

  if (!checkPlex && !checkJellyfin) {
    // Only restricted servers: nothing this poll may look at — the sync decides.
    if (plexConfigured || jellyfinConfigured) return;
    // No polling happens on this branch — nothing to coalesce.
    await notifyAvailablePerServer(pending, false, false, false, false, logScope);
    return;
  }

  const key = pending.map((r) => r.id).sort().join(",");
  const running = inFlightPolls.get(key);
  if (running) return running;

  // A probe that throws costs its attempt, never the poll: a rejection here
  // would end the loop before the notify and nobody would be told.
  const probe = (check: () => Promise<boolean>, server: string) =>
    check().catch((err: unknown) => {
      console.warn(`[${logScope}] ${server} availability probe failed:`, err instanceof Error ? err.message : err);
      return false;
    });

  const poll = (async () => {
    let inPlex = false;
    let inJellyfin = false;

    for (let attempt = 1; attempt <= ITEM_POLL_MAX; attempt++) {
      await new Promise((r) => setTimeout(r, ITEM_POLL_INTERVAL_MS));

      [inPlex, inJellyfin] = await Promise.all([
        checkPlex && !inPlex ? probe(checkPlex, "Plex") : Promise.resolve(inPlex),
        checkJellyfin && !inJellyfin ? probe(checkJellyfin, "Jellyfin") : Promise.resolve(inJellyfin),
      ]);

      // At least one server is configured here (the early return above), so the
      // null case's "neither configured" term is always false, as it always was.
      const allSatisfied = pending.every((req) =>
        satisfiedFor(req.user?.mediaServer ?? null, inPlex, inJellyfin, plexConfigured, jellyfinConfigured),
      );
      // Every probe already found the title: more polling can't change a
      // verdict (a requester on a restricted-only type waits for the sync).
      const probesDone = (!checkPlex || inPlex) && (!checkJellyfin || inJellyfin);
      if (allSatisfied || probesDone) break;
    }

    await notifyAvailablePerServer(pending, inPlex, inJellyfin, plexConfigured, jellyfinConfigured, logScope);
  })().finally(() => {
    inFlightPolls.delete(key);
  });
  inFlightPolls.set(key, poll);
  return poll;
}

// One decided request (the web PATCH, the Discord buttons). Fire-and-forget:
// the deciding route is never held on a channel. A self-action (an admin
// deciding their own request) is the caller's to skip.
export function notifyRequestStatusChange(
  status: "APPROVED" | "AVAILABLE" | "DECLINED",
  request: RequestInfo,
): void {
  if (status === "AVAILABLE") {
    notifyMarkedAvailable(request);
    return;
  }
  // The batch fan-out with one target: its one owner read is the disabled-account
  // gate (guardrail 33) and carries the email opt-ins, so a single decision and a
  // batch one reach the same channels with the same text.
  void notifyRequestStatusChanges(status, [{
    id: request.requestId,
    requestedBy: request.requestedBy,
    title: request.title,
    mediaType: request.mediaType,
    tmdbId: request.tmdbId ?? null,
    posterPath: request.posterPath ?? null,
    arrInstance: request.arrInstance,
    adminNote: request.adminNote,
  }]);
}

// The manual admin "mark available" is a claimed winner like any other
// (requests/[id] runs the notifiedAvailable CAS before calling here), so once its
// requester passes the disabled-account gate (guardrail 33 — account removal
// keeps the email, Discord link and push subscriptions) it takes THE "now
// available" fan-out — every channel plus the one outbound emit — instead of a
// second, hand-maintained channel list (guardrail 14c).
function notifyMarkedAvailable(request: RequestInfo): void {
  void prisma.user
    .findUnique({ where: { id: request.requestedBy }, select: { deactivatedAt: true } })
    .then((u) => {
      if (u?.deactivatedAt) return;
      return fanOutAvailableWinners([{
        id: request.requestId,
        requestedBy: request.requestedBy,
        title: request.title,
        mediaType: request.mediaType,
        tmdbId: request.tmdbId,
        posterPath: request.posterPath,
        arrInstance: request.arrInstance,
      }], "notify");
    })
    .catch((err) => console.error("[notify]", err instanceof Error ? err.message : err));
}

type StatusChangeRecipient = {
  email: string;
  notificationEmail: string | null;
  emailOnApproved: boolean;
  emailOnDeclined: boolean;
  locale: string | null;
};

// The outbound event for a decided request (guardrail 14c): a decline carries
// the admin's note as its text.
function statusEvent(
  status: "APPROVED" | "DECLINED",
  r: { id: string; title: string; mediaType: string; tmdbId?: number | null; posterPath?: string | null; arrInstance: string; adminNote?: string | null },
): NotifyEvent {
  return {
    event: status === "APPROVED" ? "request.approved" : "request.declined",
    media: { type: r.mediaType === "MOVIE" ? "MOVIE" : "TV", tmdbId: r.tmdbId ?? null, title: r.title, posterPath: r.posterPath ?? null },
    request: { id: r.id, instance: r.arrInstance },
    text: status === "DECLINED" ? (r.adminNote ?? null) : null,
  };
}

export interface StatusChangeTarget {
  id: string;
  requestedBy: string;
  title: string;
  mediaType: string;
  tmdbId: number | null;
  posterPath: string | null;
  // The request's own instance (guardrail 32).
  arrInstance: string;
  // DECLINED: the row's note as the decision left it (the one it wrote, else the
  // one already stored), so a decision that sends no note never blanks one.
  adminNote?: string | null;
}

/**
 * THE APPROVED / DECLINED fan-out, for one decided request (notifyRequestStatusChange)
 * or many (the batch approve/decline): the inbox row, Discord, push, the outbound
 * channels and email. Owners are resolved ONCE, disabled accounts dropped for
 * every channel (guardrail 33 — the outbound channels have no per-user gate of
 * their own), and that one read carries the email address and opt-ins. A failed
 * lookup drops the whole fan-out rather than guessing: the transition itself is
 * already durable. Email sends are bounded (guardrail 31). AVAILABLE is not
 * here: it is fanOutAvailableWinners' alone (guardrail 14c). Never throws.
 */
export async function notifyRequestStatusChanges(
  status: "APPROVED" | "DECLINED",
  targets: StatusChangeTarget[],
  logScope = "notify",
): Promise<void> {
  if (targets.length === 0) return;
  // A failed lookup sends nothing and settles nothing: the queued notices stay
  // for the drain.
  const owners = await loadActiveOwners(targets, logScope);
  if (!owners) return;
  // Discord, push, the inbox and the outbound channels are not waited on;
  // email is (SMTP connections are bounded — see EMAIL_SEND_CONCURRENCY).
  void deliverStatusChannel(status, "discord", targets, owners, logScope);
  void deliverStatusChannel(status, "push", targets, owners, logScope);
  void deliverStatusChannel(status, "inbox", targets, owners, logScope);
  void deliverStatusChannel(status, "agents", targets, owners, logScope);
  await deliverStatusChannel(status, "email", targets, owners, logScope);
}

/**
 * ONE channel of an approve/decline notice, for the outbox drain: the same
 * owner read (disabled accounts dropped) and the same sender as the fan-out.
 * Never throws.
 */
export async function deliverDecisionChannel(
  status: "APPROVED" | "DECLINED",
  channel: NoticeChannel,
  targets: StatusChangeTarget[],
  logScope: string,
): Promise<void> {
  if (targets.length === 0) return;
  const owners = await loadActiveOwners(targets, logScope);
  if (!owners) return;
  await deliverStatusChannel(status, channel, targets, owners, logScope);
}

type OwnerMap = Map<string, { id: string } & StatusChangeRecipient>;

// The targets' owners that are NOT disabled (guardrail 33), with the email
// address and opt-ins. null when the read failed.
async function loadActiveOwners(targets: StatusChangeTarget[], logScope: string): Promise<OwnerMap | null> {
  try {
    const owners = await prisma.user.findMany({
      where: { id: { in: [...new Set(targets.map((t) => t.requestedBy))] }, deactivatedAt: null },
      select: { id: true, email: true, notificationEmail: true, emailOnApproved: true, emailOnDeclined: true, locale: true },
    });
    return new Map(owners.map((u) => [u.id, u]));
  } catch (err) {
    console.error(`[${logScope}] active-owner lookup failed; skipping notifications:`, err instanceof Error ? err.message : err);
    return null;
  }
}

const CHANNEL_LOG_LABEL: Record<NoticeChannel, string> = { discord: "Discord", push: "push", inbox: "in-app", agents: "outbound", email: "email" };

// One sender per approve/decline channel, over the live (not disabled) targets.
const STATUS_SENDERS: Record<
  NoticeChannel,
  (status: "APPROVED" | "DECLINED", live: StatusChangeTarget[], owners: OwnerMap, logScope: string) => Promise<FailedIndexes>
> = {
  discord: (status, live) => (status === "APPROVED" ? notifyUsersRequestsApproved(live) : notifyUsersRequestsDeclined(live)),
  push: (status, live) => (status === "APPROVED" ? notifyUsersRequestsApprovedPush(live) : notifyUsersRequestsDeclinedPush(live)),
  inbox: (status, live, _owners, logScope) => writeInboxRows(live, status === "APPROVED" ? "REQUEST_APPROVED" : "REQUEST_DECLINED", logScope),
  // Hands off to notify-agents' own in-memory retries and returns.
  agents: async (status, live) => emitNotificationEvents(live.map((t) => statusEvent(status, t))),
  email: async (status, live, owners, logScope) => {
    const recipients = live.flatMap((t, index) => {
      const u = owners.get(t.requestedBy)!;
      if (!(status === "APPROVED" ? u.emailOnApproved : u.emailOnDeclined)) return [];
      const to = resolveUserNotificationEmail(u);
      return to ? [{ t, to, locale: u.locale ?? null, index }] : [];
    });
    const failed: number[] = [];
    const batch = emailBatch(); // one config read and SMTP host lookup for the fan-out
    await settleLimit(recipients, EMAIL_SEND_CONCURRENCY, async ({ t, to, locale, index }) => {
      const send = status === "APPROVED"
        ? notifyUserRequestApprovedEmail({ batch, toEmail: to, title: t.title, mediaType: t.mediaType, posterPath: t.posterPath, tmdbId: t.tmdbId ?? undefined, locale })
        : notifyUserRequestDeclinedEmail({ batch, toEmail: to, title: t.title, mediaType: t.mediaType, tmdbId: t.tmdbId ?? undefined, adminNote: t.adminNote ?? null, posterPath: t.posterPath, locale });
      const retry = await send.catch((err: unknown) => {
        console.error(`[${logScope}] email notify failed:`, err instanceof Error ? err.message : err);
        return true;
      });
      if (retry) failed.push(index);
    });
    return failed.sort((a, b) => a - b);
  },
};

// Send one channel to the live targets, then settle that channel's outbox rows
// for EVERY target — a disabled requester's notice is dropped, not kept owed.
// A sender that throws leaves its rows for the drain. Never throws.
async function deliverStatusChannel(
  status: "APPROVED" | "DECLINED",
  channel: NoticeChannel,
  targets: StatusChangeTarget[],
  owners: OwnerMap,
  logScope: string,
): Promise<void> {
  const live = targets.filter((t) => owners.has(t.requestedBy));
  const kind = status === "APPROVED" ? OUTBOX_APPROVED_KIND : OUTBOX_DECLINED_KIND;
  let failed: FailedIndexes = undefined;
  // The rows stay owned while the channel sends, however long it takes.
  const release = holdOutboxLock(kind, channel, live.map((t) => t.id));
  try {
    if (live.length > 0) failed = await STATUS_SENDERS[channel](status, live, owners, logScope);
  } catch (err) {
    console.error(`[${logScope}] ${CHANNEL_LOG_LABEL[channel]} notify failed:`, err instanceof Error ? err.message : err);
    return;
  } finally {
    release();
  }
  // The senders' indexes are into `live`: the failed ones stay owed; every
  // other target — a disabled requester's included — is settled.
  const owed = owedIds(live, failed, channel, logScope);
  await settleOutbox(
    kind,
    channel,
    targets.filter((t) => !owed.has(t.id)).map((t) => t.id),
  );
}
