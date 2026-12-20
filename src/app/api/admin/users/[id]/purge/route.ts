import { NextResponse } from "next/server";
import { maintenanceGuard } from "@/lib/maintenance";
import { withPermission } from "@/lib/api-auth";
import { checkRateLimit } from "@/lib/rate-limit";
import { tooManyRequests } from "@/lib/http";
import { invalidateUserSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { logAudit, auditContext } from "@/lib/audit";
import { Permission } from "@/lib/permissions";
import { purgeUserDataInTx, NotDeactivatedError, isPurgedRow, assertTargetNotAdminInTx, TargetBecameAdminError, TargetGoneError, TargetOutranksCallerError, targetRefusal } from "@/lib/account-lifecycle";
import { translatorForRequest } from "@/lib/i18n/server-locale";
import { BATCH_TX_TIMEOUT } from "@/lib/batch-write";

// POST /api/admin/users/[id]/purge — IRREVERSIBLY scrub a disabled account's
// personal data.
//
// Deactivation (DELETE on this user, or the user's own DELETE /api/profile) turns
// an account off but keeps everything. This is the second, deliberate step that
// actually erases the person: name / email / password / image / Discord /
// notification email, the Plex+Jellyfin provider-subject keys, OAuth rows, push
// subscriptions, watchlist / hidden / in-app notifications, and the
// MediaServerUser identity link. Requests, votes and issues stay attached to the
// resulting de-identified "Deleted user" row so the instance keeps its history.
//
// Use this to service a genuine "delete my data" request — App Store Review
// Guideline 5.1.1(v) / GDPR erasure. It is gated on the account being disabled
// first (enforced inside the transaction), so no single click can destroy a live
// user's data. Authority mirrors the disable path rather than requiring full
// ADMIN: MANAGE_USERS may purge, but only an ADMIN may act on an admin account.
export const POST = withPermission(Permission.MANAGE_USERS)(async (
  req,
  { params }: { params: Promise<{ id: string }> },
  session,
) => {
  const t = translatorForRequest(req);
  // Account writes pause in maintenance for every caller but an ADMIN, as
  // the request and issue delegates' writes do.
  const maint = await maintenanceGuard(session);
  if (maint) return maint;
  const { id } = await params;
  if (!checkRateLimit(`admin-user-purge:${session.user.id}`, 5, 60 * 1000)) {
    return tooManyRequests(60, t("apiAdmin.common.tooManyAttempts"));
  }

  const target = await prisma.user.findUnique({
    where: { id },
    select: { id: true, role: true, permissions: true, name: true, email: true, deactivatedAt: true, purgedAt: true },
  });
  if (!target) return NextResponse.json({ error: t("apiAdmin.common.notFound") }, { status: 404 });

  // By role or by the ADMIN bit — the rule the in-transaction re-check applies.
  // Nor a peer holding management permissions the caller lacks (targetRefusal).
  const refusal = targetRefusal(target, session.user.permissions);
  if (refusal === "admin") {
    return NextResponse.json({ error: t("apiAdmin.users.onlyAdminPurge") }, { status: 403 });
  }
  if (refusal === "outranks") {
    return NextResponse.json({ error: t("apiAdmin.users.cannotManageBeyondOwn") }, { status: 403 });
  }
  // isPurgedRow, not a bare `purgedAt` test (guardrail 33): a legacy tombstone
  // (`deleted-<id>@deleted.invalid`, null marker) is already scrubbed and must
  // read as idempotent success rather than be re-purged and re-audited.
  if (isPurgedRow(target)) return NextResponse.json({ ok: true }); // idempotent
  if (!target.deactivatedAt) {
    return NextResponse.json(
      { error: t("apiAdmin.users.disableBeforePurge") },
      { status: 400 },
    );
  }

  // Captured BEFORE the scrub — after it there is no name/email left to audit,
  // and this row is the only remaining record of who the account belonged to.
  const [requestCount, issueCount, voteCount] = await Promise.all([
    prisma.mediaRequest.count({ where: { requestedBy: id } }),
    prisma.issue.count({ where: { reportedBy: id } }),
    prisma.deletionVote.count({ where: { userId: id } }),
  ]);

  const now = new Date();
  try {
    // The audit scrubs inside purgeUserDataInTx rewrite every matching row one
    // CAS write at a time, so a long-lived account's trail can outrun Prisma's 5s
    // default — and an irreversible purge would then fail on every retry.
    // Prisma-side timeout only: no setBatchTxTimeouts, since lock_timeout would
    // also bound the wait on advisory lock 42 (guardrail 4).
    await prisma.$transaction(async (tx) => {
      // Role re-read under lock 42 (a promotion after the read above must not let a
      // delegate scrub an admin).
      await assertTargetNotAdminInTx(tx, id, session.user.permissions);
      await purgeUserDataInTx(tx, id, now);
    }, { timeout: BATCH_TX_TIMEOUT });
  } catch (err) {
    if (err instanceof TargetBecameAdminError) {
      return NextResponse.json({ error: t("apiAdmin.users.onlyAdminPurge") }, { status: 403 });
    }
    if (err instanceof TargetOutranksCallerError) {
      return NextResponse.json({ error: t("apiAdmin.users.cannotManageBeyondOwn") }, { status: 403 });
    }
    if (err instanceof TargetGoneError) {
      // Hard-deleted between our read and the tx (a Discord merge removes a
      // shadow account): there is nothing left to disable or purge.
      return NextResponse.json({ error: t("apiAdmin.common.notFound") }, { status: 404 });
    }
    if (err instanceof NotDeactivatedError) {
      // Re-activated between our read and the tx.
      return NextResponse.json(
        { error: t("apiAdmin.users.disableBeforePurge") },
        { status: 400 },
      );
    }
    throw err;
  }

  invalidateUserSession(id);

  // Already committed; a failed audit write must not 500 it (guardrail 26).
  void logAudit({
    userId: session.user.id,
    userName: session.user.name ?? session.user.email,
    action: "USER_PURGE",
    target: `user:${id}`,
    details: {
      targetUser: target.name ?? target.email,
      targetEmail: target.email,
      role: target.role,
      historyPreserved: { mediaRequests: requestCount, issues: issueCount, deletionVotes: voteCount },
    },
    ...auditContext(req, session),
  });

  return NextResponse.json({ ok: true });
});
