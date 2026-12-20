import { NextResponse } from "next/server";
import { maintenanceGuard } from "@/lib/maintenance";
import { readJsonCapped } from "@/lib/body-size";
import { withPermission } from "@/lib/api-auth";
import { Permission } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { logAudit, auditContext } from "@/lib/audit";
import { translatorForRequest } from "@/lib/i18n/server-locale";

// Safety bound so a pathologically large media server can't return an
// unbounded row set to the admin client. Far above any realistic active user
// count; past it the answer says so (`truncated`) rather than silently
// stopping at the bound.
const MAX_LISTED_SERVER_USERS = 10_000;

// MANAGE_USERS (not withAdmin), like /api/admin/users: the Users page mounts the
// server-user table for every MANAGE_USERS holder, so an ADMIN-only API here left
// every control on that half of the page answering 403 for the delegates the
// page was opened to. Same bit on all four server-users routes.
export const GET = withPermission(Permission.MANAGE_USERS)(async (_req, _ctx, _session) => {
  const [rows, autoDisableRow] = await Promise.all([
    prisma.mediaServerUser.findMany({
      where: { active: true }, // hide soft-deleted (departed) server users from active management
      // One past the bound, to tell a full list from a cut one.
      take: MAX_LISTED_SERVER_USERS + 1,
      select: {
        id: true,
        source: true,
        // Multi-server support — distinguishes same-named/same-sourceUserId rows
        // across two independently-configured servers of the same provider.
        serverInstance: true,
        sourceUserId: true,
        username: true,
        email: true,
        thumbUrl: true,
        downloadsEnabled: true,
        isServerAdmin: true,
        userId: true,
        manualUserLink: true, // admin pinned this binding — automatic linking skips the row
        user: { select: { name: true, email: true } },
      },
      orderBy: [{ source: "asc" }, { username: "asc" }],
    }),
    prisma.setting.findUnique({ where: { key: "downloadAutoDisableNew" }, select: { value: true } }),
  ]);

  const truncated = rows.length > MAX_LISTED_SERVER_USERS;
  const users = truncated ? rows.slice(0, MAX_LISTED_SERVER_USERS) : rows;

  // Returned as an object (not a bare array) so the "auto-disable downloads for
  // new Jellyfin users" flag travels with the list — the native admin client
  // reads and toggles it. `truncated` is additive.
  return NextResponse.json({ users, autoDisableNew: autoDisableRow?.value === "true", truncated });
});

export const PATCH = withPermission(Permission.MANAGE_USERS)(async (req, _ctx, session) => {
  const t = translatorForRequest(req);
  // Account writes pause in maintenance for every caller but an ADMIN, as
  // the request and issue delegates' writes do.
  const maint = await maintenanceGuard(session);
  if (maint) return maint;
  const parsed = await readJsonCapped<{ autoDisableNew?: boolean }>(req, 16384);
  if (parsed instanceof NextResponse) return parsed;
  const body = parsed;

  if (body.autoDisableNew !== undefined) {
    if (typeof body.autoDisableNew !== "boolean") {
      return NextResponse.json({ error: t("apiAdmin.serverUsers.autoDisableNewBoolean") }, { status: 400 });
    }
    const newValue = body.autoDisableNew ? "true" : "false";

    // Audit this write by hand: the Setting decides whether newly found
    // Jellyfin users lose download rights, and it is saved here rather than
    // through /api/settings, so that route's audit trail never sees it.
    const before = await prisma.setting.findUnique({
      where: { key: "downloadAutoDisableNew" },
      select: { value: true },
    });
    await prisma.setting.upsert({
      where: { key: "downloadAutoDisableNew" },
      create: { key: "downloadAutoDisableNew", value: newValue },
      update: { value: newValue },
    });
    void logAudit({
      userId: session.user.id,
      userName: session.user.name ?? session.user.email ?? null,
      action: "SETTINGS_CHANGE",
      target: "settings:downloadAutoDisableNew",
      details: {
        key: "downloadAutoDisableNew",
        before: { value: before?.value ?? null },
        after: { value: newValue },
      },
      ...auditContext(req, session),
    });
  }

  return NextResponse.json({ ok: true });
});
