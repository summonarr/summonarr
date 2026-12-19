// Jellyfin offboarding — sign out the Summonarr account of a member the
// Jellyfin server no longer has (guardrail 6j).
//
// Removing or disabling an account on the Jellyfin server stops it signing in
// here (Jellyfin refuses the credential and the QuickConnect request), but the
// Summonarr session it already holds stays valid: a browser's until its
// configured deadline, the iOS app's forever (guardrail 6c). The hourly Jellyfin
// user sync (download-policy.ts) is the one place that learns of the departure,
// so the write that marks an identity inactive also sets
// MediaServerUser.offboardPending, in the same statement. Once every server has
// synced, the account whose SIGN-IN identity it is — User.jellyfinUserId, which
// only the Jellyfin and QuickConnect sign-ins write — is signed out everywhere
// through revokeAllUserSessions, with an audit row.
//
// Rules:
//   - Only when the identity is gone from EVERY configured Jellyfin server
//     (guardrail 35 — the membership union fails open). "Still a member" is any
//     ACTIVE jellyfin MediaServerUser row that carries the id OR is linked to
//     the account, on any server.
//   - A server with no opinion poisons the run. A configured server whose user
//     fetch failed or came back empty THIS run, and that has never stored a user
//     (cold), could be the one the member is still on — nothing is revoked and
//     every identity waits for the next run. A server with rows is STALE, not
//     indeterminate: its last-known rows count, so one outage doesn't stall the
//     others — EXCEPT for an identity that has a row on that server. Its row
//     there is inactive (an active one is "still a member"), and inactive may
//     only mean the server was REMOVED and re-added under the same slug (the
//     removal turns every row inactive and pending without the server saying
//     anyone left). An unanswered fetch never decides such an identity: it
//     stays pending until a run in which that server answers.
//   - ADMINs (role or the ADMIN bit) are exempt, as the Plex membership
//     re-check in session-refresh.ts exempts them — never lock the operator out
//     over a media-server change. Re-decided on a fresh read under advisory lock
//     42 (the role-change lock) inside the revoke's own transaction.
//   - Never a hard delete (guardrail 28). The sessions go; the account and every
//     MediaServerUser row stay.
//   - Pending is a COLUMN, never memory. Offboarding acts on the
//     active→inactive transition, which the sync sees once; offboardPending is
//     set by that same write, so neither a run that throws afterwards nor a
//     restart can lose the departure (an in-memory ledger lost both the restart
//     case and every identity a cold server was holding back).
//   - An identity stops being pending only once DECIDED (revoked, exempt, still
//     a member, or no account), and only after the revoke committed (guardrail
//     27), so a failed revoke or a poisoned run retries next hour. A failed
//     clear after a revoke repeats the revoke next run, which is harmless.
//   - Rows that were already inactive when the column was added are not pending
//     (default false): the upgrade signs nobody out.

import { prisma } from "./prisma";
import { revokeAllUserSessions } from "./auth";
import { logAudit } from "./audit";
import { isAdminTarget, lockTargetInTx } from "./account-lifecycle";
import { Permission } from "./permissions";
import type { MediaInstanceKey } from "./media-instances";

class OffboardExemptError extends Error {}

export type OffboardOutcome = "revoked" | "admin" | "still-member" | "no-account" | "held";

export interface OffboardRunResult {
  revoked: number;
  errors: number;
  /** true ⇒ a cold server with no opinion held every identity back. */
  deferred: boolean;
}

// The Jellyfin user ids still to decide: every identity some server's row marks
// pending, once each (one id can be pending on several servers).
async function pendingJellyfinUserIds(): Promise<string[]> {
  const rows = await prisma.mediaServerUser.findMany({
    where: { source: "jellyfin", offboardPending: true },
    select: { sourceUserId: true },
  });
  return [...new Set(rows.map((r) => r.sourceUserId))];
}

// Decided: the identity is no longer pending on any server.
async function clearPending(jellyfinUserId: string): Promise<void> {
  await prisma.mediaServerUser.updateMany({
    where: { source: "jellyfin", sourceUserId: jellyfinUserId, offboardPending: true },
    data: { offboardPending: false },
  });
}

export async function offboardJellyfinIdentities(input: {
  /** Configured servers whose user fetch failed or came back empty this run. */
  noOpinion: MediaInstanceKey[];
}): Promise<OffboardRunResult> {
  const result: OffboardRunResult = { revoked: 0, errors: 0, deferred: false };
  const pending = await pendingJellyfinUserIds();
  if (pending.length === 0) return result;

  for (const slug of input.noOpinion) {
    const known = await prisma.mediaServerUser.findFirst({
      where: { source: "jellyfin", serverInstance: slug },
      select: { id: true },
    });
    if (!known) {
      result.deferred = true;
      return result;
    }
  }

  for (const jellyfinUserId of pending) {
    try {
      const outcome = await offboardOne(jellyfinUserId, input.noOpinion);
      // Not decided: a server that holds a row for it gave no answer this run.
      if (outcome === "held") continue;
      // After the decision (and, for a revoke, after it committed — guardrail 27).
      await clearPending(jellyfinUserId);
      if (outcome === "revoked") result.revoked++;
    } catch (err) {
      result.errors++;
      console.warn(
        "[jellyfin-offboarding] session revoke failed; will retry next run:",
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  return result;
}

async function offboardOne(jellyfinUserId: string, noOpinion: MediaInstanceKey[]): Promise<OffboardOutcome> {
  const user = await prisma.user.findUnique({
    where: { jellyfinUserId },
    select: { id: true, name: true },
  });
  if (!user) return "no-account";

  const stillMember = await prisma.mediaServerUser.findFirst({
    where: {
      source: "jellyfin",
      active: true,
      OR: [{ sourceUserId: jellyfinUserId }, { userId: user.id }],
    },
    select: { id: true },
  });
  if (stillMember) return "still-member";

  // A server with a row for this identity did not answer this run (a stale
  // server's row is inactive, and may say only that the server was removed and
  // re-added): hold, never revoke, until that server answers.
  if (noOpinion.length > 0) {
    const unanswered = await prisma.mediaServerUser.findFirst({
      where: {
        source: "jellyfin",
        serverInstance: { in: noOpinion },
        OR: [{ sourceUserId: jellyfinUserId }, { userId: user.id }],
      },
      select: { id: true },
    });
    if (unanswered) return "held";
  }

  // ADMINs are exempt — decided on a fresh read under lock 42, inside the
  // revoke, so a promotion landing after the reads above still counts.
  try {
    await revokeAllUserSessions(user.id, async (tx) => {
      // The system acts here, not a delegate: nothing to refuse, only an
      // exemption to decide (the same admin-target rule the admin routes use).
      const fresh = await lockTargetInTx(tx, user.id, Permission.ADMIN);
      if (!fresh || isAdminTarget(fresh)) throw new OffboardExemptError();
    });
  } catch (err) {
    if (err instanceof OffboardExemptError) return "admin";
    throw err;
  }

  // The revoke committed — a failed audit write must not undo or retry it
  // (guardrail 26).
  void logAudit({
    userId: "system",
    userName: "cron",
    action: "SESSION_REVOKE",
    target: `user:${user.id}`,
    details: {
      // By id, plus the display name when there is one — never the email
      // (guardrail 33: the purge's scrub finds this row by its user: target).
      targetUserId: user.id,
      ...(user.name ? { targetUser: user.name } : {}),
      revokedAll: true,
      reason: "jellyfin_offboarded",
      jellyfinUserId,
    },
  });
  return "revoked";
}
