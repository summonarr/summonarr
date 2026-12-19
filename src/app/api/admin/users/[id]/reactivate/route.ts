import { NextResponse } from "next/server";
import { maintenanceGuard } from "@/lib/maintenance";
import { withPermission } from "@/lib/api-auth";
import { checkRateLimit } from "@/lib/rate-limit";
import { tooManyRequests } from "@/lib/http";
import { invalidateUserSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { logAudit, auditContext } from "@/lib/audit";
import { Permission } from "@/lib/permissions";
import { reactivateUser, isPurgedRow, assertTargetNotAdminInTx, TargetBecameAdminError, TargetOutranksCallerError, targetRefusal } from "@/lib/account-lifecycle";
import { translatorForRequest } from "@/lib/i18n/server-locale";

// POST /api/admin/users/[id]/reactivate — re-enable a disabled account.
//
// The reverse of DELETE /api/admin/users/[id] (and of a user's own
// DELETE /api/profile): account removal disables rather than scrubs, so
// everything the account needs to work again is still there — clearing
// `deactivatedAt` is the whole restore. Sessions are NOT restored:
// `sessionsRevokedAt` stays where deactivation left it, so the user signs in
// again to get a fresh one.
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
  if (!checkRateLimit(`admin-user-reactivate:${session.user.id}`, 10, 60 * 1000)) {
    return tooManyRequests(60, t("apiAdmin.common.tooManyAttempts"));
  }

  const target = await prisma.user.findUnique({
    where: { id },
    select: { id: true, role: true, permissions: true, name: true, email: true, deactivatedAt: true, purgedAt: true },
  });
  if (!target) return NextResponse.json({ error: t("apiAdmin.common.notFound") }, { status: 404 });

  // Same authority gate as the disable path: a non-admin MANAGE_USERS holder must
  // not be able to switch an admin account back on (restoring an admin is at
  // least as privileged as disabling one). By role or by the ADMIN bit — the
  // rule the in-transaction re-check applies. Nor a peer holding management
  // permissions the caller lacks (targetRefusal).
  const refusal = targetRefusal(target, session.user.permissions);
  if (refusal === "admin") {
    return NextResponse.json({ error: t("apiAdmin.users.onlyAdminReenable") }, { status: 403 });
  }
  if (refusal === "outranks") {
    return NextResponse.json({ error: t("apiAdmin.users.cannotManageBeyondOwn") }, { status: 403 });
  }

  // isPurgedRow, not a bare `purgedAt` test: accounts scrubbed before that column
  // existed carry the tombstone email with a null marker, and re-enabling one
  // yields a zombie nobody can sign into (no password, no provider subject, no
  // OAuth rows, an unroutable email) that still counts as an active user.
  if (isPurgedRow(target)) {
    return NextResponse.json(
      { error: t("apiAdmin.users.purgedCannotReenable") },
      { status: 400 },
    );
  }
  if (!target.deactivatedAt) return NextResponse.json({ ok: true }); // idempotent

  let restored: boolean;
  try {
    restored = await prisma.$transaction(async (tx) => {
      // Role re-read under lock 42: a promotion after the read above must not let a
      // delegate switch an admin back on.
      await assertTargetNotAdminInTx(tx, id, session.user.permissions);
      return reactivateUser(id, tx);
    });
  } catch (err) {
    if (err instanceof TargetBecameAdminError) {
      return NextResponse.json({ error: t("apiAdmin.users.onlyAdminReenable") }, { status: 403 });
    }
    if (err instanceof TargetOutranksCallerError) {
      return NextResponse.json({ error: t("apiAdmin.users.cannotManageBeyondOwn") }, { status: 403 });
    }
    throw err;
  }
  if (!restored) {
    // Lost a race with a concurrent purge/reactivate — the row no longer matches
    // the (disabled AND not purged) precondition.
    return NextResponse.json({ error: t("apiAdmin.users.stateChanged") }, { status: 409 });
  }

  invalidateUserSession(id);

  // Already committed; a failed audit write must not 500 it (guardrail 26).
  // The target is named by id (+ display name), never by email (audit-scrub.ts).
  void logAudit({
    userId: session.user.id,
    userName: session.user.name ?? session.user.email,
    action: "USER_REACTIVATE",
    target: `user:${id}`,
    details: { targetUserId: id, ...(target.name ? { targetUser: target.name } : {}), role: target.role },
    ...auditContext(req, session),
  });

  return NextResponse.json({ ok: true });
});
