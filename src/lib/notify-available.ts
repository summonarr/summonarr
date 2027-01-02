import "server-only";
import { Prisma } from "@/generated/prisma";
import { prisma } from "./prisma";
import { deletionVoteMarkerKey } from "./deletion-vote-keys";
import { availableOutboxInsert } from "./outbox";
import { lockVoteTitleInTx, rearmLockedVoteAlerts } from "./deletion-vote-threshold";

type MediaType = "MOVIE" | "TV";

export type AvailableNotificationClaim<T> = {
  /** Every row the CAS actually flipped — i.e. every row whose state transition really happened. */
  claimed: T[];
  /** `claimed` minus the rows whose requester's account is DISABLED. */
  deliverable: T[];
};

/**
 * Atomically flips `notifiedAvailable: true` on the candidate set (WHERE
 * notifiedAvailable=false) and returns the subset whose row was actually
 * flipped. This is a compare-and-swap (CAS): read-check-write happen in ONE
 * SQL statement, so no other writer can slip in between a separate read and
 * write (guardrail 14).
 *
 * Multiple paths (orchestrator, per-source sync routes, webhooks) can
 * concurrently flip `notifiedAvailable` for overlapping request sets. The
 * `UPDATE ... RETURNING id` is atomic in Postgres: another writer that wins
 * the race for a row sees zero rows affected (notifiedAvailable already true
 * by the time their WHERE clause re-evaluates), so the row appears only in
 * the genuine winner's RETURNING set.
 *
 * `opts.actorId` is the account acting by hand (the admin's manual "mark
 * available"): a request that account filed itself is claimed like any other
 * but queues no notice, and the caller sends none.
 *
 * When `opts.markAvailable=true` (used by sync paths that also need to flip
 * status), the same UPDATE additionally writes `status='AVAILABLE'` and
 * `availableAt` = now. Without it, only `notifiedAvailable` flips (used by
 * the webhook path where status was already set upstream).
 *
 * Requesters whose account is DISABLED are dropped from `deliverable`. This
 * is the single chokepoint for the batch "now available" fan-out — every sync
 * route and the webhook poller derive their Discord/push/email/in-app payloads
 * from these winners — so filtering here suppresses all four channels at once
 * without touching a dozen per-channel queries. Account removal disables rather
 * than scrubs (see account-lifecycle.ts), so a removed user keeps a live email
 * address and push subscriptions and would otherwise go on receiving "now
 * available" notifications for an account they can no longer sign into. The row
 * still flips to AVAILABLE and still burns `notifiedAvailable` — only the
 * delivery is skipped, so re-enabling the account later does not replay a
 * backlog of stale notifications.
 *
 * That burn is exactly why `claimed` is returned alongside it. The row moved to
 * AVAILABLE, so every consequence of the TRANSITION — the deletion-vote wipe
 * below, the `pendingNotifyAt` disarm — must key off `claimed`; only the four
 * DELIVERY channels key off `deliverable`. Keying a transition consequence off
 * `deliverable` silently skips it for a disabled requester's row, and since the
 * claim is burned no later run can make it up.
 */
export async function claimAvailableNotifications<T extends { id: string; requestedBy: string }>(
  candidates: readonly T[],
  opts: { markAvailable?: boolean; requireStatusAvailable?: boolean; actorId?: string } = {},
): Promise<AvailableNotificationClaim<T>> {
  if (candidates.length === 0) return { claimed: [], deliverable: [] };
  const ids = candidates.map((r) => r.id);
  // Non-markAvailable callers (the notify-fallback path) only flip notifiedAvailable
  // for rows ALREADY AVAILABLE — they don't set status themselves — so they pass
  // requireStatusAvailable to keep that guard. markAvailable callers set status in
  // the same statement and don't need it.
  const statusGuard = opts.requireStatusAvailable ? Prisma.sql`AND "status" = 'AVAILABLE'` : Prisma.empty;
  // The markAvailable candidate sets are snapshots of PENDING/APPROVED rows taken
  // earlier in the sync run. An admin can DECLINE one of those rows before the
  // claim executes (the decline CAS doesn't touch notifiedAvailable), and without
  // a status predicate this UPDATE would resurrect the DECLINED row to AVAILABLE —
  // a terminal state (VALID_TRANSITIONS has AVAILABLE: []) — and notify the
  // requester of content the admin just declined. A row that turned AVAILABLE
  // mid-run (webhook flip) is intentionally skipped here; the webhook's own
  // poller and the orchestrator's requireStatusAvailable fallback pick it up.
  // The claim and the notifications it owes are ONE statement: the RETURNING
  // rows feed the outbox insert in the same data-modifying CTE (outbox.ts), so
  // there is no instant at which notifiedAvailable is burned and nothing
  // records that a send is due. Still one atomic UPDATE for the CAS itself.
  const returning = Prisma.sql`RETURNING id, "requestedBy", title, "mediaType", "tmdbId", "posterPath", "arrInstance"`;
  const claim = opts.markAvailable
    ? Prisma.sql`
        UPDATE "MediaRequest"
        SET "notifiedAvailable" = true,
            "status" = 'AVAILABLE',
            "availableAt" = NOW() AT TIME ZONE 'UTC',
            "pendingNotifyAt" = NULL
        WHERE id IN (${Prisma.join(ids)})
          AND "notifiedAvailable" = false
          AND "status" IN ('PENDING', 'APPROVED')
        ${returning}
      `
    : Prisma.sql`
        UPDATE "MediaRequest"
        SET "notifiedAvailable" = true
        WHERE id IN (${Prisma.join(ids)})
          AND "notifiedAvailable" = false
          ${statusGuard}
        ${returning}
      `;
  const updated = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
    WITH claimed AS (${claim}),
    queued AS (${availableOutboxInsert(Prisma.sql`claimed`, { exceptRequester: opts.actorId })})
    SELECT id FROM claimed
  `);
  if (updated.length === 0) return { claimed: [], deliverable: [] };
  const winnerIds = new Set(updated.map((r) => r.id));
  const claimed = candidates.filter((r) => winnerIds.has(r.id));

  // Only runs when there is actually something to deliver, so the steady-state
  // sync (zero winners) pays nothing for it.
  const disabled = await prisma.user.findMany({
    where: { id: { in: [...new Set(claimed.map((r) => r.requestedBy))] }, deactivatedAt: { not: null } },
    select: { id: true },
  });
  if (disabled.length === 0) return { claimed, deliverable: claimed };
  const disabledIds = new Set(disabled.map((u) => u.id));
  return { claimed, deliverable: claimed.filter((r) => !disabledIds.has(r.requestedBy)) };
}

/**
 * `claimAvailableNotifications(...).deliverable` — for callers that only fan out
 * notifications and draw no other consequence from the transition.
 */
export async function claimAvailableNotificationWinners<T extends { id: string; requestedBy: string }>(
  candidates: readonly T[],
  opts: { markAvailable?: boolean; requireStatusAvailable?: boolean; actorId?: string } = {},
): Promise<T[]> {
  return (await claimAvailableNotifications(candidates, opts)).deliverable;
}

/**
 * Spends the deletion votes a title's (re)arrival makes stale, then re-arms
 * its one-shot threshold alert when the votes left are below it.
 *
 * Call this from every AVAILABLE-transition site. A vote to delete a copy that
 * later left the library and came back must not keep counting against the new
 * copy, nor its `deletionVoteNotified:` marker keep blocking a fresh round of
 * votes. But a flip is not proof of a re-add: a series voted on while Sonarr
 * finishes its episodes, or an HD copy voted on while a 4K request completes,
 * flips with the title in the library the whole time, and those votes stand.
 *
 * So by default only votes cast BEFORE the title's current arrival go: the
 * earliest `addedAt` among its Plex and Jellyfin library rows (any server) —
 * the title has been continuously present since then as far as the library
 * cache can tell. A title with no library row is arriving now, so every vote
 * goes; a title whose rows carry no `addedAt` keeps its votes (its arrival is
 * unknown, and a vote is not ours to drop on a guess). Library cleanup, which
 * has just deleted the title, passes `{ all: true }`.
 *
 * The deletes come first, then each title's vote lock (4650, sorted), then the
 * re-arm count (`rearmLockedVoteAlerts`) — the un-vote route's order.
 *
 * Idempotent (deleteMany on missing rows is a no-op). Best-effort: swallows
 * errors so a transient DB blip during the wipe doesn't roll back the
 * AVAILABLE flip itself.
 */
export async function clearDeletionVotesForTmdbs(
  items: readonly { tmdbId: number; mediaType: MediaType }[],
  opts: { all?: boolean } = {},
): Promise<void> {
  if (items.length === 0) return;
  const byKey = new Map<string, { tmdbId: number; mediaType: MediaType }>();
  for (const { tmdbId, mediaType } of items) byKey.set(deletionVoteMarkerKey(tmdbId, mediaType), { tmdbId, mediaType });
  const titles = [...byKey.values()].sort((a, b) => a.tmdbId - b.tmdbId || a.mediaType.localeCompare(b.mediaType));
  try {
    const cutoffs = opts.all ? null : await arrivalCutoffs(titles);
    await prisma.$transaction(async (tx) => {
      for (const { tmdbId, mediaType } of titles) {
        const cutoff = cutoffs ? cutoffs.get(deletionVoteMarkerKey(tmdbId, mediaType)) : "all";
        if (cutoff === undefined) continue;
        await tx.deletionVote.deleteMany({
          where: cutoff === "all" ? { tmdbId, mediaType } : { tmdbId, mediaType, createdAt: { lt: cutoff } },
        });
      }
      for (const { tmdbId, mediaType } of titles) await lockVoteTitleInTx(tx, tmdbId, mediaType);
      await rearmLockedVoteAlerts(tx, titles);
    });
  } catch (err) {
    console.error("[notify-available] clearDeletionVotesForTmdbs failed:", err);
  }
}

/**
 * Per title: "all" when no library row holds it, the earliest stored `addedAt`
 * across its rows, or absent (keep every vote) when its rows record none.
 */
async function arrivalCutoffs(
  titles: ReadonlyArray<{ tmdbId: number; mediaType: MediaType }>,
): Promise<Map<string, Date | "all">> {
  const held = new Map<string, Date | null>();
  const note = (key: string, addedAt: Date | null | undefined) => {
    const prior = held.get(key);
    if (!held.has(key)) held.set(key, addedAt ?? null);
    else if (addedAt && (!prior || addedAt < prior)) held.set(key, addedAt);
  };
  for (const mediaType of ["MOVIE", "TV"] as const) {
    const tmdbIds = titles.filter((t) => t.mediaType === mediaType).map((t) => t.tmdbId);
    if (tmdbIds.length === 0) continue;
    const where = { mediaType, tmdbId: { in: tmdbIds } };
    const select = { tmdbId: true, addedAt: true } as const;
    for (const row of await prisma.plexLibraryItem.findMany({ where, select })) note(deletionVoteMarkerKey(row.tmdbId, mediaType), row.addedAt);
    for (const row of await prisma.jellyfinLibraryItem.findMany({ where, select })) note(deletionVoteMarkerKey(row.tmdbId, mediaType), row.addedAt);
  }
  const cutoffs = new Map<string, Date | "all">();
  for (const { tmdbId, mediaType } of titles) {
    const key = deletionVoteMarkerKey(tmdbId, mediaType);
    if (!held.has(key)) cutoffs.set(key, "all");
    else {
      const arrived = held.get(key);
      if (arrived) cutoffs.set(key, arrived);
    }
  }
  return cutoffs;
}
