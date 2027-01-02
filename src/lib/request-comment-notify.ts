import "server-only";
import { prisma } from "./prisma";
import { commentAudience } from "./request-comments";
import { emitNotificationEvent } from "./notify-agents";
import { createInAppNotification } from "./in-app-notify";
import { resolveUserNotificationEmail } from "./notification-email";
import { notifyUserRequestComment, notifyAdminsRequestComment } from "./discord-notify";
import { notifyUserRequestCommentPush, notifyAdminsRequestCommentPush } from "./push";
import { notifyUserRequestCommentEmail, notifyAdminsRequestCommentEmail } from "./email";
import { translatorForUser } from "./i18n/server-locale";
import { requesterLabel } from "./request-policy";
import { OUTBOX_ALL_CHANNELS, OUTBOX_COMMENT_KIND, holdOutboxLock, settleOutbox } from "./outbox";
import { clipText } from "./clip-text";

export interface AnnounceOptions {
  /**
   * Resolve only once every channel has returned (and the row is settled). For
   * the outbox drain, which bounds how many announcements send at once; the
   * live path leaves it off so the request that wrote the comment never waits.
   */
  awaitChannels?: boolean;
}

export interface RequestCommentAnnouncement {
  request: {
    id: string;
    title: string;
    mediaType: "MOVIE" | "TV";
    tmdbId: number;
    posterPath: string | null;
    requestedBy: string;
    arrInstance: string;
  };
  authorId: string;
  /** Name shown to managers one by one (push, email); falls back to the email, so never send it to a channel or an outbound agent. */
  authorName: string;
  /** The author's display name; null when they have none. */
  authorDisplayName: string | null;
  text: string;
  authorIsManager: boolean;
  /**
   * The comment's id, when its announcement was queued with the write
   * (outbox.ts queueAnnouncement): the row is settled once every channel has
   * returned. Absent ⇒ nothing was queued and nothing is settled.
   */
  commentId?: string;
}

/**
 * The name the REQUESTER sees for a manager's comment: the display name, or
 * "Admin" in the REQUESTER's language — never the manager's email (the thread's
 * GET strips `author.email` for a requester, and the notifications must not undo
 * that), and never the commenting manager's language. The issue twin is
 * reporterFacingAuthor (issue-reply-notify.ts).
 */
export function requesterFacingAuthor(authorDisplayName: string | null, requester: { locale?: string | null }): string {
  return authorDisplayName ?? translatorForUser(requester)("shared.thread.admin");
}

// A channel's failure is still swallowed (the comment is committed and the other
// channels must go out), but it is logged once under the channel's name so a
// misconfigured sender is visible.
function logFailure(channel: string) {
  return (err: unknown): null => {
    console.error(`[request-comments] ${channel} failed:`, err instanceof Error ? err.message : err);
    return null;
  };
}

// Fans a new request comment out to its audience (request-comments.ts
// commentAudience): the requester when a manager wrote it, every other manager
// when the requester did. Best-effort and never throws — the comment is already
// committed (guardrail 26), and each channel's failure is logged and swallowed.
//
// Gating is read ONCE per recipient (guardrail 33: not per channel). A removed
// account keeps its email, Discord link and push subscriptions, and the senders
// below re-check deactivatedAt on their own queries too. The per-channel
// preferences (notifyOnComment / emailOnComment / pushOnComment) live in the
// senders so the manager fan-out, which selects its audience in SQL, uses the
// same columns.
//
// The announcement was queued in the comment's own transaction (guardrail 14f).
// The channels still go out without being waited on; once all of them have
// returned the outbox row is deleted. A failed recipient read settles nothing,
// so the drain announces it again; a disabled recipient is settled (dropped).
export async function announceRequestComment(a: RequestCommentAnnouncement, opts: AnnounceOptions = {}): Promise<void> {
  // The row stays owned while the channels send, however long they take (a
  // Discord DM backlog can outlast the 30-minute lock): without the renewal the
  // drain would take the lapsed row and announce the whole thing a second time.
  const release = a.commentId ? holdOutboxLock(OUTBOX_COMMENT_KIND, OUTBOX_ALL_CHANNELS, [a.commentId]) : () => {};
  const sends: Array<Promise<unknown>> = [];
  let owed = false;
  try {
    owed = await announceComment(a, sends);
  } catch (err) {
    owed = true;
    console.error("[request-comments] announce failed:", err instanceof Error ? err.message : err);
  }
  const id = a.commentId;
  const finish = async () => {
    try {
      await Promise.allSettled(sends);
    } finally {
      release();
    }
    if (id && !owed) await settleOutbox(OUTBOX_COMMENT_KIND, OUTBOX_ALL_CHANNELS, [id]);
  };
  if (opts.awaitChannels) await finish();
  else void finish();
}

// Starts every channel (pushed onto `sends`, each already swallowing its own
// failure). Answers true when the announcement is STILL OWED: the recipient
// could not be read.
async function announceComment(a: RequestCommentAnnouncement, sends: Array<Promise<unknown>>): Promise<boolean> {
  {
    const { request } = a;
    const text = clipText(a.text, 1_000);
    const media = { tmdbId: request.tmdbId, mediaType: request.mediaType };

    // Outbound channels (webhook / ntfy / Gotify) hear about every comment —
    // emitted only once the recipient read below has answered, so a failed read
    // (which leaves the whole announcement owed for the drain) emits nothing.
    // The agents' endpoints, like the admin Discord channel below, can be read
    // by people who are not managers: a display name or a label, never the email.
    const publicName = a.authorIsManager
      ? requesterFacingAuthor(a.authorDisplayName, { locale: null })
      : requesterLabel(a.authorDisplayName);
    const emitAgents = () => emitNotificationEvent({
      event: "request.comment",
      media: { type: request.mediaType, tmdbId: request.tmdbId, title: request.title, posterPath: request.posterPath },
      request: { id: request.id, instance: request.arrInstance },
      actor: { name: publicName },
      text,
    });

    const audience = commentAudience({
      authorIsManager: a.authorIsManager,
      authorIsRequester: a.authorId === request.requestedBy,
    });

    if (audience.to === "requester") {
      // Fails CLOSED — a missing row (or a failed read) notifies nobody, the
      // inbox included, so a disabled account has nothing waiting on re-enable.
      const requester = await prisma.user
        .findUnique({
          where: { id: request.requestedBy },
          select: { deactivatedAt: true, email: true, notificationEmail: true, emailOnComment: true, locale: true },
        })
        .then((row) => ({ row }))
        .catch((err: unknown) => { logFailure("requester lookup")(err); return null; });
      // The read failed: nobody is told now — the agents included — and the
      // announcement stays owed, so the drain delivers it once, whole.
      if (!requester) return true;
      emitAgents();
      if (!requester.row || requester.row.deactivatedAt != null) return false;
      const who = requester.row;
      const author = requesterFacingAuthor(a.authorDisplayName, who);

      // Discord labels the author itself, in the language its embed is written in
      // (the instance default in the shared channel), so it gets the display name.
      sends.push(notifyUserRequestComment(request.requestedBy, request.title, a.authorDisplayName, text, media).catch(logFailure("requester discord")));
      sends.push(notifyUserRequestCommentPush({
        userId: request.requestedBy, title: request.title, tmdbId: request.tmdbId, mediaType: request.mediaType, body: text, requestId: request.id,
      }).catch(logFailure("requester push")));
      sends.push(createInAppNotification(request.requestedBy, {
        type: "REQUEST_COMMENT",
        title: request.title,
        body: `${author} commented: ${clipText(text, 400)}`,
        tmdbId: request.tmdbId,
        mediaType: request.mediaType,
        posterPath: request.posterPath,
        // Re-rendered in the reader's language at read time (notification-render.ts).
        data: { v: 1, author, text: clipText(text, 400) },
      }));
      if (who.emailOnComment) {
        const toEmail = resolveUserNotificationEmail(who);
        if (toEmail) {
          sends.push(notifyUserRequestCommentEmail({
            toEmail, title: request.title, tmdbId: request.tmdbId, mediaType: request.mediaType,
            authorName: author, body: text, requestId: request.id, locale: who.locale,
          }).catch(logFailure("requester email")));
        }
      }
      return false;
    }

    emitAgents();
    if (audience.to === "managers") {
      sends.push(notifyAdminsRequestComment(request.title, publicName, text, { excludeUserId: a.authorId, ...media }).catch(logFailure("manager discord")));
      sends.push(notifyAdminsRequestCommentPush({
        title: request.title, tmdbId: request.tmdbId, mediaType: request.mediaType, userName: a.authorName, body: text, requestId: request.id, excludeUserId: a.authorId,
      }).catch(logFailure("manager push")));
      sends.push(notifyAdminsRequestCommentEmail({
        title: request.title, tmdbId: request.tmdbId, mediaType: request.mediaType, userName: a.authorName, body: text, requestId: request.id, excludeUserId: a.authorId,
      }).catch(logFailure("manager email")));
    }
    return false;
  }
}
