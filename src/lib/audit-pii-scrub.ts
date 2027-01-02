// The audit-log PII retention scrub, shared by the scrub-audit-pii cron and the
// admin's manual DELETE /api/admin/audit-log, so both keep one promise. Past
// the cutoff it:
//   - nulls ipAddress / userAgent and redacts userName on every row (the row
//     stays keyed by userId, so it can still be joined),
//   - clears the details of login events (free-form, may carry identifiers),
//   - removes the TARGET user's name/email keys from admin-action details
//     (audit-scrub.ts) — the rest of those records stays.
// It redacts; it never deletes a row.
import type { Prisma } from "@/generated/prisma";
import { prisma } from "./prisma";
import { REDACTED_USER_NAME } from "./audit";
import { AUDIT_TARGET_PII_KEYS, scrubTargetPiiFromAudit } from "./audit-scrub";

// Rows per statement. One unbounded UPDATE over a large, long-unscrubbed table
// held its row locks for the whole pass; in batches each statement is short
// and commits on its own. The scrub is idempotent, so a pass that fails part-
// way is finished by the next one.
export const AUDIT_SCRUB_BATCH = 5_000;
// A bound on one pass of a step (AUDIT_SCRUB_BATCH × this many rows): past it
// the step stops and the next run carries on, rather than looping on rows a
// write somehow failed to take out of the filter.
const MAX_BATCHES = 1_000;

export const AUTH_EVENT_ACTIONS = ["AUTH_LOGIN_FAILED", "AUTH_LOGIN", "AUTH_LOGOUT"] as const;

export type AuditPiiScrubCounts = {
  /** Rows whose ipAddress / userAgent / userName were redacted. */
  scrubbed: number;
  /** Login-event rows whose details were cleared. */
  authDetailsCleared: number;
  /** Admin-action rows that lost the target user's name/email keys. */
  adminDetailsScrubbed: number;
};

/** A scrub that stopped on an error; `done` holds the steps that finished. */
export class AuditPiiScrubError extends Error {
  readonly done: Partial<AuditPiiScrubCounts>;
  constructor(cause: unknown, done: Partial<AuditPiiScrubCounts>) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "AuditPiiScrubError";
    this.done = done;
  }
}

// `where` must stop matching a row once `data` is written to it, or the loop
// would see the same rows again (MAX_BATCHES bounds that).
async function updateInBatches(where: Prisma.AuditLogWhereInput, data: Prisma.AuditLogUpdateManyMutationInput): Promise<number> {
  let total = 0;
  for (let batch = 0; batch < MAX_BATCHES; batch++) {
    const { count } = await prisma.auditLog.updateMany({ where, data, limit: AUDIT_SCRUB_BATCH });
    total += count;
    if (count < AUDIT_SCRUB_BATCH) return total;
  }
  // The ceiling, not the end of the matching rows, stopped the loop: the next
  // run carries on, so say so rather than let this one read as complete.
  console.warn("[audit-scrub] batch ceiling reached after %d rows; the next run continues", total);
  return total;
}

// ── The details pass's read point (the cron only) ───────────────────────────
// The details pass finds its rows by substring (one LIKE per key over `details`, which
// no index can serve), and it never takes a row out of `createdAt < cutoff`. So
// every daily run re-read the whole aged trail to find the day's worth that had
// newly crossed the cutoff. The cron now remembers the cutoff its last complete
// run reached and reads only from a margin before it.
//   - The stamp names the key list it was made under: a release that adds a
//     key reads the whole aged trail once more.
//   - No stamp, or one that can't be read, is a full pass. A failed run stamps
//     nothing.
//   - The margin gives every row a week of daily attempts.
//   - The manual DELETE /api/admin/audit-log never bounds its pass: it is the
//     catch-all.
const DETAILS_SCRUB_STAMP_KEY = "auditPiiDetailsScrubbedThrough";
export const DETAILS_SCRUB_MARGIN_MS = 7 * 24 * 60 * 60 * 1000;
const detailsKeyList = (): string => AUDIT_TARGET_PII_KEYS.join(",");

/** The stored stamp for `cutoff`. */
export function detailsScrubStamp(cutoff: Date): string {
  return `${cutoff.toISOString()}|${detailsKeyList()}`;
}

/** Where a details pass may start, from a stored stamp; null = read everything. */
export function detailsScrubStart(stamp: string | null | undefined): Date | null {
  if (!stamp) return null;
  const bar = stamp.indexOf("|");
  if (bar < 0 || stamp.slice(bar + 1) !== detailsKeyList()) return null;
  const through = Date.parse(stamp.slice(0, bar));
  return Number.isFinite(through) ? new Date(through - DETAILS_SCRUB_MARGIN_MS) : null;
}

/** The cron's read point: where its details pass may start, and the cutoff the stamp holds. */
export async function readDetailsScrubPoint(): Promise<{ since: Date | null; through: Date | null }> {
  try {
    const row = await prisma.setting.findUnique({ where: { key: DETAILS_SCRUB_STAMP_KEY } });
    const since = detailsScrubStart(row?.value);
    return { since, through: since ? new Date(since.getTime() + DETAILS_SCRUB_MARGIN_MS) : null };
  } catch {
    // Unreadable is a full pass, which is always correct.
    return { since: null, through: null };
  }
}

/**
 * Records that a complete run reached `cutoff`. Never moves the point back (a
 * longer retention window lowers the cutoff; the rows past it are scrubbed
 * already), except to replace a stamp the read refused. Best-effort: with no
 * stamp the next run is a full pass.
 */
export async function stampDetailsScrubPoint(cutoff: Date, previous: Date | null): Promise<void> {
  if (previous && previous.getTime() >= cutoff.getTime()) return;
  try {
    const value = detailsScrubStamp(cutoff);
    await prisma.setting.upsert({ where: { key: DETAILS_SCRUB_STAMP_KEY }, create: { key: DETAILS_SCRUB_STAMP_KEY, value }, update: { value } });
  } catch (err) {
    console.warn("[audit-scrub] couldn't store the details read point; the next run reads the whole aged trail:", err instanceof Error ? err.message : err);
  }
}

/**
 * Scrubs every row older than `cutoff`. `detailsSince` bounds the details pass
 * alone from below (the cron's read point); the column passes always cover the
 * whole aged trail. Throws AuditPiiScrubError, carrying the finished steps.
 */
export async function scrubAuditPii(cutoff: Date, opts: { detailsSince?: Date | null } = {}): Promise<AuditPiiScrubCounts> {
  const done: Partial<AuditPiiScrubCounts> = {};
  try {
    done.scrubbed = await updateInBatches(
      {
        createdAt: { lt: cutoff },
        OR: [
          { ipAddress: { not: null } },
          { userAgent: { not: null } },
          { userName: { not: REDACTED_USER_NAME } },
        ],
      },
      { ipAddress: null, userAgent: null, userName: REDACTED_USER_NAME },
    );
    done.authDetailsCleared = await updateInBatches(
      { createdAt: { lt: cutoff }, action: { in: [...AUTH_EVENT_ACTIONS] }, details: { not: null } },
      { details: null },
    );
    const since = opts.detailsSince ?? null;
    done.adminDetailsScrubbed = await scrubTargetPiiFromAudit(prisma, { createdAt: { lt: cutoff, ...(since ? { gte: since } : {}) } });
  } catch (err) {
    throw new AuditPiiScrubError(err, done);
  }
  return { scrubbed: done.scrubbed, authDetailsCleared: done.authDetailsCleared, adminDetailsScrubbed: done.adminDetailsScrubbed };
}
