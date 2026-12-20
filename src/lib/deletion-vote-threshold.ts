import { after } from "next/server";
import { prisma } from "@/lib/prisma";
import { emitNotificationEvent } from "@/lib/notify-agents";
import { notifyAdminsDeletionVoteThreshold } from "@/lib/email";
import { notifyAdminsDeletionVoteThresholdPush } from "@/lib/push";
import { isTmdbIdInRange, parseTmdbIdParam } from "@/lib/tmdb-id";
import { OUTBOX_ALL_CHANNELS, OUTBOX_VOTE_THRESHOLD_KIND, outboxKey, queueVoteAlert, settleOutbox, voteAlertSubject } from "@/lib/outbox";
import {
  DELETION_VOTE_THRESHOLD_KEY,
  deletionVoteMarkerKey,
  parseDeletionVoteThreshold,
} from "@/lib/deletion-vote-keys";

/** The threshold Setting, read on `db` (a transaction's client inside one). 0 = off. */
export async function readDeletionVoteThreshold(db: Pick<typeof prisma, "setting"> = prisma): Promise<number> {
  const row = await db.setting.findUnique({ where: { key: DELETION_VOTE_THRESHOLD_KEY } });
  return parseDeletionVoteThreshold(row?.value);
}

/**
 * The two-key transaction lock namespace for one title's deletion votes
 * (`pg_advisory_xact_lock(4650, hashtext('<tmdbId>:<mediaType>'))`). Every path
 * that removes votes and re-arms the marker, the admin dismiss and the alert
 * claim take it BEFORE they count the title's votes, so two of them can't both
 * count under READ COMMITTED without seeing the other: two concurrent un-votes
 * each saw the other's vote still there and neither re-armed.
 *
 * Taken AFTER a caller's own vote delete, never before it: the delete holds
 * row locks, so lock-then-delete in one path and delete-then-lock in another
 * could deadlock. The count after the lock is a fresh statement, so it sees
 * every transaction that held the lock before it.
 */
export async function lockVoteTitleInTx(tx: Pick<typeof prisma, "$executeRaw">, tmdbId: number, mediaType: "MOVIE" | "TV"): Promise<void> {
  const titleKey = `${tmdbId}:${mediaType}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(4650, hashtext(${titleKey}))`;
}

type VoteTx = Pick<typeof prisma, "setting" | "deletionVote" | "$executeRaw">;

/**
 * The threshold a stored marker fired at. A marker is written as
 * `at:<threshold>`; anything else was written before the value was kept (the
 * old plain "1") and stands for whatever the threshold is now — so an upgrade
 * re-alerts nothing, and only a later threshold change re-arms such a title.
 */
export function voteMarkerFiredAt(value: string, currentThreshold: number): number {
  return value.startsWith(VOTE_MARKER_PREFIX)
    ? parseDeletionVoteThreshold(value.slice(VOTE_MARKER_PREFIX.length))
    : currentThreshold;
}

const VOTE_MARKER_PREFIX = "at:";

/** The value a claim writes: the threshold it fired at. */
export function voteMarkerValue(threshold: number): string {
  return `${VOTE_MARKER_PREFIX}${threshold}`;
}

/**
 * Whether a stored marker still records an alert for THIS threshold. One
 * written under another threshold is no marker at all for the current one, so
 * changing the threshold re-arms every title (a pre-upgrade marker counts as
 * the current threshold's — voteMarkerFiredAt).
 */
export function voteMarkerStands(value: string | null | undefined, threshold: number): boolean {
  return threshold > 0 && value != null && voteMarkerFiredAt(value, threshold) === threshold;
}

/**
 * Re-arm the one-shot threshold alert of every listed title whose tally is now
 * below the threshold, inside the transaction that removed votes from them: a
 * marker left behind would silently block the alert the next time the title
 * crosses the threshold. The un-vote route's rule, for a caller that drops
 * votes on several titles at once. Takes each title's lock (sorted, so two
 * callers can't deadlock on each other) before counting. One statement at a
 * time (guardrail 23c); deleteMany raises nothing when the marker is absent
 * (guardrail 23).
 */
export async function rearmVoteAlertsBelowThreshold(
  tx: VoteTx,
  titles: ReadonlyArray<{ tmdbId: number; mediaType: "MOVIE" | "TV" }>,
): Promise<void> {
  const unique = uniqueTitles(titles);
  for (const { tmdbId, mediaType } of unique) await lockVoteTitleInTx(tx, tmdbId, mediaType);
  await rearmLockedVoteAlerts(tx, unique);
}

function uniqueTitles(
  titles: ReadonlyArray<{ tmdbId: number; mediaType: "MOVIE" | "TV" }>,
): Array<{ tmdbId: number; mediaType: "MOVIE" | "TV" }> {
  const byKey = new Map<string, { tmdbId: number; mediaType: "MOVIE" | "TV" }>();
  for (const { tmdbId, mediaType } of titles) byKey.set(deletionVoteMarkerKey(tmdbId, mediaType), { tmdbId, mediaType });
  return [...byKey.values()].sort((a, b) => a.tmdbId - b.tmdbId || a.mediaType.localeCompare(b.mediaType));
}

/**
 * The re-arm itself, for titles whose locks this transaction already holds.
 * A marker goes when the tally is below the current threshold OR below the
 * threshold the marker fired at — so with the threshold switched off (0) a
 * title that falls below its old threshold still loses its marker, and
 * switching the same threshold back on alerts it again when it re-crosses.
 */
export async function rearmLockedVoteAlerts(
  tx: Pick<typeof prisma, "setting" | "deletionVote">,
  titles: ReadonlyArray<{ tmdbId: number; mediaType: "MOVIE" | "TV" }>,
): Promise<void> {
  if (titles.length === 0) return;
  const threshold = await readDeletionVoteThreshold(tx);
  for (const { tmdbId, mediaType } of uniqueTitles(titles)) {
    const key = deletionVoteMarkerKey(tmdbId, mediaType);
    const marker = await tx.setting.findUnique({ where: { key } });
    if (!marker) continue;
    // A pre-upgrade marker never recorded what it fired at. With the threshold
    // on it stands for the current one (voteMarkerFiredAt); with it off it
    // stands for nothing, and its old threshold can't be read back to compare
    // against — so a caller that removed votes drops it, as the doc above says.
    if (threshold <= 0 && !marker.value.startsWith(VOTE_MARKER_PREFIX)) {
      await tx.setting.deleteMany({ where: { key } });
      continue;
    }
    const firedAt = voteMarkerFiredAt(marker.value, threshold);
    const remaining = await tx.deletionVote.count({ where: { tmdbId, mediaType } });
    if (remaining < Math.max(threshold, firedAt)) await tx.setting.deleteMany({ where: { key } });
  }
}

/**
 * The title a /api/votes/[tmdbId] call names: the canonical path id within
 * INT4 and the `mediaType` query parameter. The un-vote (DELETE) and the admin
 * dismiss (PATCH) parse it the same way.
 */
export function parseVoteTitleParams(
  rawId: string,
  searchParams: URLSearchParams,
): { ok: true; tmdbId: number; mediaType: "MOVIE" | "TV" } | { ok: false; error: "tmdbId" | "mediaType" } {
  const tmdbId = parseTmdbIdParam(rawId);
  if (tmdbId === null || !isTmdbIdInRange(tmdbId)) return { ok: false, error: "tmdbId" };
  const mediaType = searchParams.get("mediaType");
  if (mediaType !== "MOVIE" && mediaType !== "TV") return { ok: false, error: "mediaType" };
  return { ok: true, tmdbId, mediaType };
}

/**
 * Fire the "deletion threshold reached" admin alert exactly once per title and
 * threshold, after a vote on it COMMITTED. The marker row is the one-shot gate:
 * its value is the threshold it fired at, and the claim — under the title's
 * lock, so concurrent voters and un-voters are decided one at a time — writes
 * it only when no marker for the current threshold stands. The winner queues
 * the alert in the SAME transaction (outbox.ts), so a process that dies after
 * the claim leaves the alert for the outbox drain instead of losing it — no
 * later vote can win that claim again.
 *
 * Runs OUTSIDE the vote's own write, after it (guardrail 23): a bare create()
 * whose duplicate-key error is caught-and-ignored inside a single-level
 * interactive tx leaves Postgres in the aborted state, so the trailing COMMIT
 * becomes a ROLLBACK and silently discards the vote too. No statement of the
 * claim's transaction can raise a duplicate (two upserts).
 *
 * Not covered: LOWERING the threshold leaves a title already over the new one
 * unalerted until its next vote runs this check.
 */
export async function alertIfVoteThresholdReached(media: {
  tmdbId: number;
  mediaType: "MOVIE" | "TV";
  title: string;
  posterPath: string | null;
}): Promise<void> {
  const { tmdbId, mediaType } = media;
  const threshold = await readDeletionVoteThreshold();
  if (threshold <= 0) return;
  const voteCount = await prisma.deletionVote.count({ where: { tmdbId, mediaType } });
  if (voteCount < threshold) return;
  const claimKey = deletionVoteMarkerKey(tmdbId, mediaType);
  // Later votes on an already-alerted title stop here, without writing anything.
  const marker = await prisma.setting.findUnique({ where: { key: claimKey } });
  if (voteMarkerStands(marker?.value, threshold)) return;
  const subject = voteAlertSubject(tmdbId, mediaType);
  const queued: ThresholdAlertData = { title: media.title, mediaType, voteCount, posterPath: media.posterPath, tmdbId };
  // Under the title's lock the count and the marker are decided together with
  // every un-vote's re-arm and the admin dismiss. The marker is upserted with
  // the threshold it fired at: a marker from another threshold stands for
  // nothing (voteMarkerStands) and is replaced. Neither write can raise a
  // duplicate (guardrail 23).
  const won = await prisma.$transaction(async (tx) => {
    await lockVoteTitleInTx(tx, tmdbId, mediaType);
    const lockedCount = await tx.deletionVote.count({ where: { tmdbId, mediaType } });
    if (lockedCount < threshold) return false;
    const current = await tx.setting.findUnique({ where: { key: claimKey } });
    if (voteMarkerStands(current?.value, threshold)) return false;
    const value = voteMarkerValue(threshold);
    await tx.setting.upsert({ where: { key: claimKey }, create: { key: claimKey, value }, update: { value } });
    await queueVoteAlert(tx, subject, { ...queued, voteCount: lockedCount });
    return true;
  });
  if (!won) return;
  // Re-count after winning the claim. Every vote remover takes the title's
  // lock, so none can land between the locked count and the claim; one that
  // commits just after it (an un-vote, the "now available" wipe in
  // notify-available.ts) would leave a false alert for a title whose votes are
  // gone. Only notify if still over.
  const recount = await prisma.deletionVote.count({ where: { tmdbId, mediaType } });
  if (recount < threshold) {
    // The race wiped the votes, so give the claim back. Left in place, the key
    // would block the alert when the title genuinely reaches the threshold
    // again. The marker and the queued row are keyed by the title alone, so
    // the release is decided under the title's lock on a fresh count: a voter
    // that re-crossed the threshold since the recount has claimed (or kept)
    // the marker and owes the row, and both stay. Best-effort: the vote is
    // already saved, and the drain drops a queued alert whose title is no
    // longer over the threshold.
    await prisma
      .$transaction(async (tx) => {
        await lockVoteTitleInTx(tx, tmdbId, mediaType);
        const lockedRecount = await tx.deletionVote.count({ where: { tmdbId, mediaType } });
        if (lockedRecount >= threshold) return;
        await tx.setting.deleteMany({ where: { key: { in: [claimKey] } } });
        await tx.outbox.deleteMany({
          where: { dedupeKey: { in: [outboxKey(OUTBOX_VOTE_THRESHOLD_KIND, subject, OUTBOX_ALL_CHANNELS)] } },
        });
      })
      .catch((err) => console.warn("[votes] releasing threshold claim failed:", err));
    return;
  }
  const data = { ...queued, voteCount: recount };
  after(async () => {
    await deliverThresholdAlert(data);
    // A row a failed delete leaves only costs one repeat from the drain.
    await settleOutbox(OUTBOX_VOTE_THRESHOLD_KIND, OUTBOX_ALL_CHANNELS, [subject]);
  });
}

export type ThresholdAlertData = { title: string; mediaType: "MOVIE" | "TV"; voteCount: number; posterPath: string | null; tmdbId: number };

async function deliverThresholdAlert(data: ThresholdAlertData): Promise<void> {
  try {
    emitNotificationEvent({
      event: "vote.threshold",
      media: { type: data.mediaType, tmdbId: data.tmdbId, title: data.title, posterPath: data.posterPath },
      votes: data.voteCount,
    });
  } catch (err) {
    // An outbound-agent failure must not keep the admins' email and push from going out.
    console.warn("[votes] threshold agent emit failed:", err);
  }
  await Promise.allSettled([
    notifyAdminsDeletionVoteThreshold(data),
    notifyAdminsDeletionVoteThresholdPush(data),
  ]);
}

/**
 * The outbox drain's half: an alert whose claimer never finished it. The title
 * is re-judged first — the alert is owed only while the claim marker still
 * stands (a dismiss or a "now available" wipe deletes it) and the title is
 * still at or over the threshold — then delivered with the current count.
 * The row is deleted either way; returns whether the alert was sent. Throws
 * only when a read fails, which leaves the row for the next pass.
 */
export async function deliverQueuedVoteAlert(queued: ThresholdAlertData): Promise<boolean> {
  const { tmdbId, mediaType } = queued;
  const subject = voteAlertSubject(tmdbId, mediaType);
  const threshold = await readDeletionVoteThreshold();
  const marker = threshold > 0 ? await prisma.setting.findUnique({ where: { key: deletionVoteMarkerKey(tmdbId, mediaType) } }) : null;
  // A marker written under another threshold is no claim on this one.
  const claimed = voteMarkerStands(marker?.value, threshold);
  const voteCount = claimed ? await prisma.deletionVote.count({ where: { tmdbId, mediaType } }) : 0;
  const owed = claimed && voteCount >= threshold;
  if (owed) await deliverThresholdAlert({ ...queued, voteCount });
  await settleOutbox(OUTBOX_VOTE_THRESHOLD_KIND, OUTBOX_ALL_CHANNELS, [subject]);
  return owed;
}
