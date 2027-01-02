import "server-only";
import { prisma } from "./prisma";
import { emitNotificationEvent } from "./notify-agents";
import { notifyUserIssueMessage, notifyAdminsIssueMessage } from "./discord-notify";
import { createInAppNotification } from "./in-app-notify";
import { notifyUserIssueMessagePush, notifyAdminsIssueMessagePush } from "./push";
import { notifyUserIssueMessageEmail, notifyAdminsIssueMessageEmail } from "./email";
import { resolveUserNotificationEmail } from "./notification-email";
import { translatorForUser } from "./i18n/server-locale";
import { effectivePermissions, hasPermission, parsePermissions, Permission } from "./permissions";
import { OUTBOX_ALL_CHANNELS, OUTBOX_ISSUE_REPLY_KIND, holdOutboxLock, settleOutbox } from "./outbox";
import type { AnnounceOptions } from "./request-comment-notify";
import { clipText } from "./clip-text";

// A channel that fails must not stop the others, but it should leave a line.
const warnChannel = (channel: string) => (err: unknown) =>
  console.warn(`[issue-messages] ${channel} notification failed:`, err instanceof Error ? err.message : String(err));

export interface IssueReplyAnnouncement {
  issue: {
    id: string;
    title: string;
    mediaType: string;
    tmdbId: number;
    posterPath: string | null;
    issueType: string;
    reportedBy: string;
    claimedBy: string | null;
  };
  authorId: string;
  /** The author's display name; null when they have none. */
  authorDisplayName: string | null;
  /** Name shown to managers one by one (push, email) and to the outbound agents; falls back to the email, so never post it to a shared channel. */
  authorName: string;
  /** The author holds MANAGE_ISSUES (an issue admin replying). */
  fromIssueAdmin: boolean;
  /** The message as stored (trimmed and sanitized). */
  text: string;
  /**
   * The message's id, when its announcement was queued with the write
   * (outbox.ts queueAnnouncement): the row is settled once every channel has
   * returned. Absent ⇒ nothing was queued and nothing is settled.
   */
  messageId?: string;
}

/**
 * The name the REPORTER sees for an issue admin's reply: the display name, or
 * "Admin" in the REPORTER's language — never the admin's email (this route's
 * GET strips `author.email` for a non-manager, and the notifications must not
 * undo that), and never the replying admin's language.
 */
export function reporterFacingAuthor(authorDisplayName: string | null, reporter: { locale?: string | null }): string {
  return authorDisplayName ?? translatorForUser(reporter)("shared.thread.admin");
}

/**
 * Fans a new issue message out after it was written: the outbound agents hear
 * every reply; an issue admin's reply reaches the reporter (Discord, push,
 * inbox, email); and every issue admin but the author (and a reporter already
 * told that way) hears it — only the claimer while the issue is claimed and the
 * claimer is still an active issue admin. Best-effort and never throws: the message is already committed, and
 * each channel swallows its own failure.
 *
 * The reporter is read ONCE (guardrail 33: gate in one place, not per channel),
 * and the read fails CLOSED: a missing row, a failed read or a deactivated
 * reporter notifies nobody, the inbox included — a disabled account keeps its
 * email, Discord link and push subscriptions, and the bell row would otherwise
 * be waiting when it is turned back on. A self-reply (an issue admin writing in
 * a thread they reported) reads nothing and notifies no reporter.
 */
export async function announceIssueReply(a: IssueReplyAnnouncement, opts: AnnounceOptions = {}): Promise<void> {
  // The announcement was queued in the message's own transaction (guardrail
  // 14f). The channels go out without being waited on; once all have returned
  // the outbox row is deleted. A failed reporter read settles nothing, so the
  // drain announces it again.
  // The row stays owned while the channels send, however long they take (a
  // Discord DM backlog can outlast the 30-minute lock): without the renewal the
  // drain would take the lapsed row and announce the whole thing a second time.
  const release = a.messageId ? holdOutboxLock(OUTBOX_ISSUE_REPLY_KIND, OUTBOX_ALL_CHANNELS, [a.messageId]) : () => {};
  const sends: Array<Promise<unknown>> = [];
  let owed = false;
  try {
    owed = await announceReply(a, sends);
  } catch (err) {
    owed = true;
    console.error("[issue-messages] announce failed:", err instanceof Error ? err.message : err);
  }
  const id = a.messageId;
  const finish = async () => {
    try {
      await Promise.allSettled(sends);
    } finally {
      release();
    }
    if (id && !owed) await settleOutbox(OUTBOX_ISSUE_REPLY_KIND, OUTBOX_ALL_CHANNELS, [id]);
  };
  if (opts.awaitChannels) await finish();
  else void finish();
}

// Starts every channel (pushed onto `sends`). True ⇒ still owed: the reporter
// could not be read. The reporter is read FIRST, before any channel starts: a
// failed read sends nothing at all, so the drain's redelivery (which repeats
// the WHOLE announcement, guardrail 14f) is the one delivery — admins and the
// outbound agents are never told twice.
async function announceReply(a: IssueReplyAnnouncement, sends: Array<Promise<unknown>>): Promise<boolean> {
  const { issue, text } = a;
  const media = { tmdbId: issue.tmdbId, mediaType: issue.mediaType };

  let reporter: ReporterRow | null = null;
  if (a.fromIssueAdmin && issue.reportedBy !== a.authorId) {
    const read = await readReporter(issue.reportedBy);
    if (!read) return true;
    // A missing or deactivated reporter is a decision — nobody is told — and
    // the rest of the announcement still goes out.
    if (read.row && read.row.deactivatedAt == null) reporter = read.row;
  }

  // A claimed issue narrows the admin side to the claimer — while the claimer
  // can still hear it. Nothing clears `claimedBy`, so a claimer since disabled
  // (guardrail 33) or stripped of MANAGE_ISSUES would leave every admin
  // unaware of the reply; then it goes to every issue admin but the author.
  // A claimer who switched issue notifications off chose silence for their
  // own issues: the restriction stands and nobody else is told. Read before
  // any channel starts, like the reporter: a failed read keeps it owed.
  let restrictToUserId: string | undefined;
  if (issue.claimedBy) {
    if (issue.claimedBy === a.authorId) {
      // The claimer's own reply as an issue admin: the other admins stay out.
      // A reporter who claimed their issue and has since lost MANAGE_ISSUES
      // writes as the reporter; restricted to them (the excluded author), the
      // reply would reach nobody.
      if (a.fromIssueAdmin) restrictToUserId = issue.claimedBy;
    } else {
      const claimer = await readClaimer(issue.claimedBy);
      if (!claimer) return true;
      if (claimer.row && claimerCanHear(claimer.row)) restrictToUserId = issue.claimedBy;
    }
  }

  emitNotificationEvent({
    event: "issue.reply",
    media: { type: issue.mediaType === "MOVIE" ? "MOVIE" : "TV", tmdbId: issue.tmdbId, title: issue.title, posterPath: issue.posterPath ?? null },
    issue: { id: issue.id, type: issue.issueType },
    actor: { name: a.authorName },
    text: clipText(text, 1_000),
  });

  if (reporter) notifyReporter(a, reporter, sends);

  // The admin side, whoever wrote: every issue admin but the author — or only
  // the claimer, whom the other admins are deliberately kept out of the
  // conversation for. A reporter who is an issue admin too was just told as the
  // reporter, on the same channels: not a second time.
  const adminOpts = {
    excludeUserId: reporter ? [a.authorId, issue.reportedBy] : a.authorId,
    fromAdmin: a.fromIssueAdmin,
    ...(restrictToUserId ? { restrictToUserId } : {}),
  };
  // Discord posts this one to the SHARED channel, so it gets the display name
  // only; the push and email below go to each admin and keep the email fallback.
  sends.push(notifyAdminsIssueMessage(issue.title, a.authorDisplayName, text, { ...adminOpts, ...media }).catch(warnChannel("admin discord")));
  sends.push(notifyAdminsIssueMessagePush({ title: issue.title, ...media, userName: a.authorName, body: text, issueId: issue.id, ...adminOpts }).catch(warnChannel("admin push")));
  sends.push(notifyAdminsIssueMessageEmail({ issueTitle: issue.title, ...media, userName: a.authorName, body: text, issueId: issue.id, ...adminOpts }).catch(warnChannel("admin email")));
  return false;
}

type ReporterRow = {
  deactivatedAt: Date | null;
  email: string;
  notificationEmail: string | null;
  notifyOnIssue: boolean;
  locale: string | null;
};

// Null ⇒ the reporter could not be READ (the announcement stays owed); `row`
// null ⇒ no such account. The same read gives the deactivatedAt check, the
// email preferences and the language the reply is labelled in.
function readReporter(id: string): Promise<{ row: ReporterRow | null } | null> {
  return prisma.user
    .findUnique({
      where: { id },
      select: { deactivatedAt: true, email: true, notificationEmail: true, notifyOnIssue: true, locale: true },
    })
    .then((row) => ({ row }))
    .catch((err: unknown) => {
      warnChannel("reporter lookup")(err);
      return null;
    });
}

type ClaimerRow = { deactivatedAt: Date | null; role: string; permissions: bigint | number | string | null };

// Null ⇒ the claimer could not be READ (the announcement stays owed); `row`
// null ⇒ the account no longer exists.
function readClaimer(id: string): Promise<{ row: ClaimerRow | null } | null> {
  return prisma.user
    .findUnique({ where: { id }, select: { deactivatedAt: true, role: true, permissions: true } })
    .then((row) => ({ row }))
    .catch((err: unknown) => {
      warnChannel("claimer lookup")(err);
      return null;
    });
}

// The recipient helpers' own permission rule (active + effective MANAGE_ISSUES),
// without their notifyOnIssue opt-in — see the claimer note in announceReply.
function claimerCanHear(row: ClaimerRow): boolean {
  if (row.deactivatedAt != null) return false;
  return hasPermission(effectivePermissions(row.role, parsePermissions(String(row.permissions ?? 0))), Permission.MANAGE_ISSUES);
}

function notifyReporter(a: IssueReplyAnnouncement, reporter: ReporterRow, sends: Array<Promise<unknown>>): void {
  const { issue, text } = a;
  const author = reporterFacingAuthor(a.authorDisplayName, reporter);
  const media = { tmdbId: issue.tmdbId, mediaType: issue.mediaType };
  // Discord labels the author itself, in the language its embed is written in
  // (the instance default in the shared channel), so it gets the display name.
  sends.push(notifyUserIssueMessage(issue.reportedBy, issue.title, a.authorDisplayName, text, media).catch(warnChannel("reporter discord")));
  sends.push(notifyUserIssueMessagePush({ userId: issue.reportedBy, title: issue.title, ...media, body: text, issueId: issue.id }).catch(warnChannel("reporter push")));
  sends.push(createInAppNotification(issue.reportedBy, {
    type: "ISSUE_REPLY",
    title: issue.title,
    body: `${author} replied: ${clipText(text, 400)}`,
    tmdbId: issue.tmdbId,
    mediaType: issue.mediaType,
    posterPath: issue.posterPath,
    // Re-rendered in the reader's language at read time (notification-render.ts).
    data: { v: 1, author, text: clipText(text, 400) },
  }));
  if (reporter.notifyOnIssue) {
    const toEmail = resolveUserNotificationEmail(reporter);
    if (toEmail) {
      sends.push(notifyUserIssueMessageEmail({ toEmail, issueTitle: issue.title, ...media, authorName: author, body: text, locale: reporter.locale }).catch(warnChannel("reporter email")));
    }
  }
}
