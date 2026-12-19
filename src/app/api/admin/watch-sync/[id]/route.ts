import { NextResponse } from "next/server";
import { withAdmin } from "@/lib/api-auth";
import { prisma } from "@/lib/prisma";
import { readJsonCapped } from "@/lib/body-size";
import { isFeatureEnabled } from "@/lib/features";
import { logAudit, auditContext } from "@/lib/audit";
import { translatorForRequest } from "@/lib/i18n/server-locale";
import { WATCH_SYNC_FEATURE_KEY, removeWatchSyncPair, rescanReadPoint } from "@/lib/watch-sync-data";
import { parseWatchSyncDirection } from "@/lib/watch-sync";
import { withAdvisoryLock, WATCH_SYNC_LOCK_ID } from "@/lib/advisory-lock";

// The rescan's write and the removal are all the lock covers.
const RESCAN_LOCK_TIMEOUT_MS = 30_000;

// One watch sync pair (ADMIN).
//   PATCH { enabled?: boolean, direction?: "both"|"toJellyfin"|"toPlex", syncProgress?: boolean, rescan?: true }
//     — pause/resume, change direction, switch resume-point sync; `rescan` forgets BOTH read points so the
//     next run re-reads the whole Plex history and the whole Jellyfin played
//     list (titles that reached the other server since are then marked; items
//     already in a ledger are not re-queued). A rescan is written under the
//     watch-sync lock and answers 409 while a run is going (nothing is changed).
//     For a pair of identities that were paired before and removed, the read
//     points go back only to that removal, never to null (readPointAfterRemoval).
//   DELETE — removes the pair and its ledgers, and remembers WHEN for its two
//     identities, so a re-created pair never reads back (and echoes) the marks
//     this one made (guardrail 19e). Nothing on either server is unmarked
//     (add-only). Under the watch-sync lock, like a rescan: a run in flight
//     could otherwise still write marks after the recorded time.

export const PATCH = withAdmin(async (req, ctx: { params: Promise<{ id: string }> }, session) => {
  const t = translatorForRequest(req);
  if (!(await isFeatureEnabled(WATCH_SYNC_FEATURE_KEY))) {
    return NextResponse.json({ error: t("apiAdmin.watchSync.disabled") }, { status: 404 });
  }
  const { id } = await ctx.params;
  const parsed = await readJsonCapped<{ enabled?: unknown; rescan?: unknown; direction?: unknown; syncProgress?: unknown }>(req, 1024);
  if (parsed instanceof NextResponse) return parsed;
  const { enabled, rescan, syncProgress } = parsed;
  const direction = parsed.direction === undefined ? undefined : parseWatchSyncDirection(parsed.direction);
  if (
    (enabled !== undefined && typeof enabled !== "boolean") ||
    (syncProgress !== undefined && typeof syncProgress !== "boolean") ||
    (rescan !== undefined && rescan !== true) ||
    direction === null ||
    (enabled === undefined && rescan === undefined && direction === undefined && syncProgress === undefined)
  ) {
    return NextResponse.json({ error: t("apiAdmin.common.invalidBody") }, { status: 400 });
  }
  // updateMany: a concurrent delete answers 404 rather than throwing P2025.
  const write = async () => {
    // A rescan goes back to the beginning — or, for identities paired before,
    // only to that pair's removal: the ledgers that knew its marks went with it.
    const from = rescan ? await rescanReadPoint(id) : null;
    return prisma.watchSyncPair.updateMany({
      where: { id },
      data: {
        ...(enabled !== undefined ? { enabled } : {}),
        ...(direction !== undefined ? { direction } : {}),
        ...(syncProgress !== undefined ? { syncProgress } : {}),
        ...(rescan ? { historyReadTo: from, jellyfinReadTo: from } : {}),
      },
    });
  };
  // A rescan resets the read points under the run's own lock: a run in flight
  // writes its newer read point back as it advances, which would silently undo
  // the reset. Busy answers as "Run now" does and changes nothing. Edits without
  // a rescan stay lock-free.
  const updated = rescan
    ? await withAdvisoryLock(WATCH_SYNC_LOCK_ID, write, () => null, { timeoutMs: RESCAN_LOCK_TIMEOUT_MS })
    : await write();
  if (updated === null) {
    return NextResponse.json(
      { ok: false, error: t("apiAdmin.watchSync.running"), retryAfter: 30 },
      { status: 409, headers: { "Retry-After": "30" } },
    );
  }
  if (updated.count === 0) return NextResponse.json({ error: t("apiAdmin.watchSync.pairNotFound") }, { status: 404 });
  void logAudit({
    userId: session.user.id,
    userName: session.user.name ?? session.user.email,
    ...auditContext(req, session),
    action: "SETTINGS_CHANGE",
    target: `watch-sync:${id}`,
    details: {
      change: "pair-update",
      ...(enabled !== undefined ? { enabled } : {}),
      ...(direction !== undefined ? { direction } : {}),
      ...(syncProgress !== undefined ? { syncProgress } : {}),
      ...(rescan ? { rescan: true } : {}),
    },
  });
  return NextResponse.json({ ok: true });
});

export const DELETE = withAdmin(async (req, ctx: { params: Promise<{ id: string }> }, session) => {
  const t = translatorForRequest(req);
  if (!(await isFeatureEnabled(WATCH_SYNC_FEATURE_KEY))) {
    return NextResponse.json({ error: t("apiAdmin.watchSync.disabled") }, { status: 404 });
  }
  const { id } = await ctx.params;
  // The ledger goes with it (onDelete: Cascade); the removal time stays
  // (removeWatchSyncPair). Busy answers as a rescan does and removes nothing.
  const removed = await withAdvisoryLock(WATCH_SYNC_LOCK_ID, () => removeWatchSyncPair(id), () => null, { timeoutMs: RESCAN_LOCK_TIMEOUT_MS });
  if (removed === null) {
    return NextResponse.json(
      { ok: false, error: t("apiAdmin.watchSync.running"), retryAfter: 30 },
      { status: 409, headers: { "Retry-After": "30" } },
    );
  }
  if (!removed) return NextResponse.json({ error: t("apiAdmin.watchSync.pairNotFound") }, { status: 404 });
  void logAudit({
    userId: session.user.id,
    userName: session.user.name ?? session.user.email,
    ...auditContext(req, session),
    action: "SETTINGS_CHANGE",
    target: `watch-sync:${id}`,
    details: { change: "pair-delete" },
  });
  return NextResponse.json({ ok: true });
});
