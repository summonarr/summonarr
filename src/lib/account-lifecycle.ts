import "server-only";

import { prisma, type PrismaTxClient } from "./prisma";
import { verifyIdentifierPrefixFor } from "./notification-email-verify";
import { deleteAllMfaInTx, lockUserMfaInTx } from "./mfa/mfa-store";
import { scrubTargetPiiFromAudit, scrubLegacySessionRevokePii, scrubOwnedRequestPii, scrubRequesterPii } from "./audit-scrub";
import { REDACTED_USER_NAME } from "./audit";
import { MANAGEMENT_MASK, Permission, effectivePermissions } from "./permissions";
import { Prisma } from "@/generated/prisma";

// The extended client's transaction client (see PrismaTxClient in ./prisma).
type TxClient = PrismaTxClient;

// Thrown inside the deactivation transaction to roll it back when the target is
// the last active admin (guardrail 23: propagate out of the tx, don't swallow).
export class LastAdminError extends Error {}

// Thrown by purgeUserDataInTx when the target is still active. Purging is the
// irreversible half of account removal and is only ever reachable for an account
// that is already disabled — see the note on that function.
export class NotDeactivatedError extends Error {}

// Raised when the target turned out to be an ADMIN once re-read under lock 42 and
// the acting delegate lacks the ADMIN bit (a promotion landed after the route's
// first, unlocked read).
export class TargetBecameAdminError extends Error {}

// Raised when the target, re-read under lock 42, holds management permissions
// the acting delegate does not (see targetOutranksCaller) — it was granted them
// after the route's first, unlocked read.
export class TargetOutranksCallerError extends Error {}

// Raised when the target's row is gone by the time the transaction re-reads it
// (a shadow account hard-deleted by a Discord merge, say). Routes answer 404.
export class TargetGoneError extends Error {}

// Advisory lock 42: the lock every path that changes who is an active ADMIN, or
// acts on an account depending on whether it is one, takes FIRST in its
// transaction (role change, deactivate, reactivate, purge, session revoke, 2FA
// reset, Jellyfin offboarding). One statement, spelled once: a typo at any one
// site would silently drop it out of the serialization. Tests match the text.
export const USER_ROLE_LOCK_SQL = "SELECT pg_advisory_xact_lock(42)";

export async function lockUserRolesInTx(tx: { $executeRawUnsafe: (q: string) => Promise<unknown> }): Promise<void> {
  await tx.$executeRawUnsafe(USER_ROLE_LOCK_SQL);
}

// An admin target is one with role ADMIN OR the ADMIN superbit. The users PATCH
// keeps the two in lockstep, but these gates guard what a MANAGE_USERS delegate
// may do to an account, so they must not depend on that invariant holding for
// legacy or hand-edited rows.
export function isAdminTarget(row: { role: string; permissions?: bigint | null } | null | undefined): boolean {
  if (!row) return false;
  if (row.role === "ADMIN") return true;
  return typeof row.permissions === "bigint" && (row.permissions & Permission.ADMIN) !== 0n;
}

// A MANAGE_USERS delegate manages accounts at or below its own level: it may not
// act on a peer holding a management permission (MANAGEMENT_MASK) it lacks
// itself — an ISSUE_ADMIN, or a MANAGE_REQUESTS holder, seen by a caller with
// MANAGE_USERS alone. Otherwise a delegate could demote, disable, purge, strip
// the second factor of, or sign out a colleague whose authority an ADMIN granted
// and the delegate could never grant back. A target with the same or fewer
// management bits stays manageable — that is the delegated job. The target's
// mask is the EFFECTIVE one (an unseeded ISSUE_ADMIN row still holds
// MANAGE_ISSUES); `callerPerms` is the session's effective mask. An ADMIN caller
// is never outranked; an ADMIN target is isAdminTarget's business, answered
// first by every gate.
export function targetOutranksCaller(
  row: { role: string; permissions?: bigint | null } | null | undefined,
  callerPerms: bigint,
): boolean {
  if (!row) return false;
  if ((callerPerms & Permission.ADMIN) !== 0n) return false;
  const held = effectivePermissions(row.role, typeof row.permissions === "bigint" ? row.permissions : 0n);
  return (held & MANAGEMENT_MASK & ~callerPerms) !== 0n;
}

// Why a caller may not act on a target, or null when it may: "admin" — an admin
// target and a caller without the ADMIN bit; "outranks" — targetOutranksCaller.
// The one decision every delegate-reachable users/[id] handler makes, before
// its transaction and again inside it (lockTargetInTx).
export function targetRefusal(
  row: { role: string; permissions?: bigint | null } | null | undefined,
  callerPerms: bigint,
): "admin" | "outranks" | null {
  if ((callerPerms & Permission.ADMIN) !== 0n) return null;
  if (isAdminTarget(row)) return "admin";
  return targetOutranksCaller(row, callerPerms) ? "outranks" : null;
}

export interface LockedTarget {
  role: string;
  permissions: bigint | null;
  deactivatedAt: Date | null;
}

type LockTx = {
  $executeRawUnsafe: (q: string) => Promise<unknown>;
  user: {
    findUnique: (a: {
      where: { id: string };
      select: { role: true; permissions: true; deactivatedAt: true };
    }) => Promise<LockedTarget | null>;
  };
};

// Takes lock 42, re-reads the target INSIDE the transaction, and refuses a
// non-ADMIN caller when it is an admin target now, or holds management
// permissions the caller lacks (targetRefusal). `callerPerms` is the caller's
// effective mask; a system caller passes Permission.ADMIN. Returns the fresh
// row, or null when it is gone. Call it first in the tx that performs the action.
export async function lockTargetInTx(tx: LockTx, id: string, callerPerms: bigint): Promise<LockedTarget | null> {
  await lockUserRolesInTx(tx);
  const fresh = await tx.user.findUnique({
    where: { id },
    select: { role: true, permissions: true, deactivatedAt: true },
  });
  const refusal = targetRefusal(fresh, callerPerms);
  if (refusal === "admin") throw new TargetBecameAdminError();
  if (refusal === "outranks") throw new TargetOutranksCallerError();
  return fresh;
}

export async function assertTargetNotAdminInTx(tx: LockTx, id: string, callerPerms: bigint): Promise<void> {
  await lockTargetInTx(tx, id, callerPerms);
}

// The tombstone address a purge rewrites `email` to. RFC-2606 reserved `.invalid`
// (never routable) with the row's own id embedded, so it is unique per user AND
// unforgeable as a real address — which makes it a reliable structural marker
// that a row has been scrubbed.
// The two halves around the id, so the set-based SQL in markLegacyPurgedAccounts
// binds the same pattern instead of spelling it again.
const PURGED_EMAIL_PREFIX = "deleted-";
const PURGED_EMAIL_SUFFIX = "@deleted.invalid";

export function purgedEmailFor(id: string): string {
  return `${PURGED_EMAIL_PREFIX}${id}${PURGED_EMAIL_SUFFIX}`;
}

// Has this row been scrubbed? `purgedAt` is the explicit marker, but it did not
// exist before the deactivate/purge split — every account removed by the older
// anonymize-on-delete code carries the scrubbed SHAPE with a null `purgedAt`.
// Treating those as merely "disabled" let them be re-enabled into a zombie: an
// ACTIVE row with no password, no provider subject, no OAuth rows and an
// unroutable email, so nobody can ever sign into it, while it counts toward the
// active-admin total and re-enters the Plex backfill's candidate set (which
// warns about it on every boot). Check the shape as well as the column.
export function isPurgedRow(row: { id: string; email: string; purgedAt: Date | null }): boolean {
  return row.purgedAt != null || row.email === purgedEmailFor(row.id);
}

// ─── Account removal is TWO steps ──────────────────────────────────────────
//
// 1. DEACTIVATE (this function) — reversible. Shared by the self-delete
//    (/api/profile) and admin-delete (/api/admin/users/[id]) paths. Every
//    session is revoked and sign-in is refused for every provider, but NOTHING
//    is scrubbed: name, email, provider-subject keys, OAuth rows, Discord link,
//    push subscriptions and the MediaServerUser link all survive, so an admin
//    can re-enable the account and the user picks up exactly where they left off.
//    Critically, the MediaServerUser link is left INTACT — severing it orphans
//    the user's Plex/Jellyfin identity and every subsequent watch stops being
//    attributed to them (both getMyWatchHistory and the admin per-user views
//    resolve play history through MediaServerUser.userId).
//
// 2. PURGE (purgeUserDataInTx) — irreversible, admin-only, and only reachable
//    for an already-disabled account. This is the anonymization: PII scrubbed,
//    provider keys + OAuth rows cleared, MediaServerUser link severed, while
//    requests / votes / issues stay attached to the now de-identified row so the
//    instance keeps its history. This is what satisfies a genuine "delete my
//    data" request (App Store Guideline 5.1.1(v), GDPR erasure).
//
// Deactivation alone does NOT scrub, so it is not a data deletion — when a user
// asks for their data to be removed, an admin must follow up with a purge.
//
// Runs INSIDE the caller's $transaction. Throws LastAdminError (rolling the
// whole thing back) when the target is the last active admin. The caller is
// responsible for the already-deactivated short-circuit: re-running this on a
// disabled ADMIN row would see its own row excluded from the active-admin count
// and throw LastAdminError spuriously.
export async function deactivateUserInTx(
  tx: TxClient,
  id: string,
  targetRole: string,
  now: Date,
): Promise<void> {
  if (targetRole === "ADMIN") {
    // Never disable the LAST active admin and lock the instance out of
    // administration. Advisory lock 42 + an atomic count of non-deactivated
    // admins guards against concurrent deletes/demotions (mirrors the role-change
    // CAS). A 0-row result throws to roll the whole thing back.
    await lockUserRolesInTx(tx);
    const rows = await tx.$executeRaw`
      UPDATE "User" SET "deactivatedAt" = ${now}
      WHERE id = ${id} AND "deactivatedAt" IS NULL
      AND (SELECT COUNT(*) FROM "User" WHERE role = 'ADMIN' AND "deactivatedAt" IS NULL) > 1
    `;
    if (rows === 0) throw new LastAdminError();
  }
  // Kill every device session. `sessionsRevokedAt` is the cross-replica backstop
  // that pushes every already-minted JWT's iat below the cutoff; `deactivatedAt`
  // is the absolute block honored by verifyAndRefreshSession and by every
  // sign-in path (signInAndMintSession throws AccountDeactivatedError).
  await tx.authSession.deleteMany({ where: { userId: id } });
  await tx.user.update({
    where: { id },
    data: { deactivatedAt: now, sessionsRevokedAt: now },
  });
}

// Re-enable a disabled account. `sessionsRevokedAt` is deliberately NOT cleared —
// the sessions that existed before deactivation stay dead; the user signs in
// again to get a fresh one. Returns false when the row is missing, already
// active, or purged: a purged row has no identity left to sign in with, so
// re-enabling it would only resurrect a ghost (and re-add it to the
// active-admin count).
export async function reactivateUser(
  id: string,
  db: Pick<typeof prisma, "$executeRaw"> = prisma,
): Promise<boolean> {
  // Raw SQL because the scrubbed-shape guard compares `email` against a value
  // derived from the row's own id, which Prisma's updateMany filter can't
  // express. Doing it in the statement keeps the check atomic — a read-then-write
  // could race a concurrent purge and resurrect a row mid-scrub. The
  // `purgedAt IS NULL` term alone is NOT enough: rows scrubbed before that
  // column existed carry the tombstone email with a null `purgedAt` (see
  // isPurgedRow), and re-enabling one produces an unusable zombie account.
  //
  // The calendar feed URL is cleared too: it is a bearer credential handed out
  // before the account was disabled, and re-enabling must not silently revive a
  // link that may have leaked in the meantime. The user can generate a new one.
  //
  // The tombstone is bound as a value from purgedEmailFor, so this guard can't
  // drift from the address the purge writes.
  const rows = await db.$executeRaw`
    UPDATE "User" SET "deactivatedAt" = NULL,
      "calendarTokenHash" = NULL, "calendarTokenCreatedAt" = NULL
    WHERE id = ${id}
      AND "purgedAt" IS NULL
      AND "deactivatedAt" IS NOT NULL
      AND email <> ${purgedEmailFor(id)}
  `;
  return rows === 1;
}

// One-shot boot self-heal for accounts scrubbed BEFORE `purgedAt` existed.
// Stamps the marker so every purge-aware surface (the reactivate guard, the
// admin badge, the Plex backfill's candidate filter) recognises them, and
// re-disables any that were already re-enabled into a zombie. Matches on the
// tombstone email, which only a purge can have written.
//
// Idempotent, and best-effort: never throws, never blocks boot. The match is
// set-based, so it rebuilds purgedEmailFor's address in SQL from the same two
// bound halves.
export async function markLegacyPurgedAccounts(): Promise<void> {
  try {
    const healed = await prisma.$executeRaw`
      UPDATE "User"
      SET "purgedAt" = COALESCE("deactivatedAt", NOW()),
          "deactivatedAt" = COALESCE("deactivatedAt", NOW())
      WHERE "purgedAt" IS NULL
        AND email = ${PURGED_EMAIL_PREFIX} || id || ${PURGED_EMAIL_SUFFIX}
    `;
    if (healed > 0) {
      console.warn(
        `[account-lifecycle] marked ${healed} previously-anonymized account(s) as purged (and re-disabled any that had been re-enabled).`,
      );
    }
  } catch (err) {
    console.error("[account-lifecycle] legacy purge backfill failed:", err instanceof Error ? err.message : err);
  }
}

// The irreversible half — see the note on deactivateUserInTx. Scrubs the row's
// personal data in place and severs every identity link, leaving the user's
// requests / votes / issues attached to a de-identified "Deleted user" row.
//
// Runs INSIDE the caller's $transaction. Throws TargetGoneError when the row no
// longer exists (hard-deleted since the route's read, e.g. a Discord shadow
// account merged away), and NotDeactivatedError when the account is still active: purge is deliberately a two-step operation (disable,
// then purge) so an admin can never destroy a live user's data in one click, and
// that precondition is what makes a last-admin CAS unnecessary here — a disabled
// row is already out of the active-admin count.
export async function purgeUserDataInTx(
  tx: TxClient,
  id: string,
  now: Date,
): Promise<void> {
  // The email is read here, before the scrub below rewrites it: the legacy
  // session-revoke rows, and the older moderation rows of since-deleted
  // requests, can only be found by it. The Plex account id likewise: the scrub
  // nulls it, and the Plex token cache rows are keyed on it.
  const row = await tx.user.findUnique({
    where: { id },
    select: { deactivatedAt: true, purgedAt: true, email: true, plexUserId: true },
  });
  if (!row) throw new TargetGoneError();
  if (row.purgedAt) return; // idempotent — already scrubbed
  if (!row.deactivatedAt) throw new NotDeactivatedError();

  await purgeCredentialsInTx(tx, id);
  await purgePlexTokenCacheInTx(tx, row.email, row.plexUserId);
  await purgeDeviceLinksInTx(tx, id);
  await purgePersonalDataInTx(tx, id);
  await scrubAuditTrailInTx(tx, id, row.email);
  // Then anonymize the row in place (keeps requests/votes/issues linked).
  // Re-check deactivation atomically in the same statement that scrubs the row.
  // The precondition read at the top of this function is several awaited
  // deletes ago — a concurrent reactivate can clear deactivatedAt in that
  // window, and an unguarded update below would still go through, producing a
  // NEW zombie shape: purgedAt set (isPurgedRow reports it scrubbed) but
  // deactivatedAt NULL (every OTHER last-admin CAS in this codebase — the
  // role-change route and deactivateUserInTx both count
  // `role = 'ADMIN' AND deactivatedAt IS NULL` — would miscount it as a second
  // active admin and let the real last admin be deactivated or demoted).
  const scrubbed = await tx.user.updateMany({
    where: { id, deactivatedAt: { not: null } },
    data: {
      name: "Deleted user",
      // isPurgedRow, reactivateUser and markLegacyPurgedAccounts all recognise a
      // scrubbed row by this exact address (built from the same constants).
      email: purgedEmailFor(id),
      image: null,
      passwordHash: null,
      discordId: null,
      notificationEmail: null,
      plexClientId: null,
      plexUserId: null,
      jellyfinUserId: null,
      jellyfinInstance: null,
      purgedAt: now,
      sessionsRevokedAt: now, // pushes every existing JWT's iat below the cutoff
    },
  });
  // Lost the race — the account was reactivated after our read above. Throw so
  // the caller's $transaction rolls back everything issued so far, rather than
  // leaving a half-scrubbed row that's no longer deactivated.
  if (scrubbed.count === 0) throw new NotDeactivatedError();
}

// ─── The purge's steps, grouped by what they remove ────────────────────────
// Every per-user table a purge must reach belongs in exactly one of these. Each
// runs inside the purge's transaction and awaits its queries in turn (guardrail
// 23c).

// Sign-in material: OAuth rows (provider tokens and subjects), device sessions,
// two-factor credentials.
async function purgeCredentialsInTx(tx: TxClient, id: string): Promise<void> {
  await tx.account.deleteMany({ where: { userId: id } });
  await tx.authSession.deleteMany({ where: { userId: id } });
  // Two-factor credentials (guardrail 6d): the encrypted TOTP secret, every
  // passkey public key and every recovery-code hash. They authenticate nothing
  // once the password is nulled below, but they are this person's credential
  // data and an erasure must not leave it behind. Same write set as the admin
  // reset and the self-service disable — and under the same per-user 2FA lock
  // (4610), so an enrollment in flight can't commit a factor past the delete.
  await lockUserMfaInTx(tx, id);
  await deleteAllMfaInTx(tx, id);
}

// The Plex sign-in token cache: each row keeps the verified email and the
// plex.tv account id in plaintext beside the token's hash, and belongs to no
// user row, so nothing keyed on the user id reaches it. Matched on the values
// read before the scrub — the account id, and the email for rows written before
// that column existed. Left behind, they would sit in the table (and in every
// backup) until the expiry sweep.
async function purgePlexTokenCacheInTx(
  tx: TxClient,
  email: string | null | undefined,
  plexUserId: string | null | undefined,
): Promise<void> {
  const match: Prisma.PlexTokenCacheWhereInput[] = [];
  if (plexUserId) match.push({ plexUserId });
  if (email) match.push({ email });
  if (match.length === 0) return;
  await tx.plexTokenCache.deleteMany({ where: { OR: match } });
}

// Push devices and pending Discord link/merge codes.
async function purgeDeviceLinksInTx(tx: TxClient, id: string): Promise<void> {
  // Orphaned device + Discord-link rows would otherwise outlive the anonymized
  // row and keep delivering pushes (to a possibly handed-down device) or leave
  // dangling unique link/merge rows. Remove them in the same transaction.
  await tx.pushSubscription.deleteMany({ where: { userId: id } });
  // The removed-device markers name this account's endpoints (hashed); with no
  // account left to sign in, they guard nothing.
  await tx.pushSubscriptionRemoval.deleteMany({ where: { userId: id } });
  await tx.discordLinkToken.deleteMany({ where: { userId: id } });
  await tx.discordMergeCode.deleteMany({ where: { userId: id } });
}

// The media-server identity link and the private per-user data the instance has
// no use for once the identity is gone.
async function purgePersonalDataInTx(tx: TxClient, id: string): Promise<void> {
  // Sever the play-history identity link: MediaServerUser rows FK this user and
  // are NOT cascade-deleted (guardrail 28). Leaving userId set would let a new
  // account with the same email/sub inherit this user's watch history, IPs, and
  // devices. History rows stay (server data), just unattributed. This is the one
  // step deactivation deliberately skips — it is what stops future watches from
  // being attributed, so it belongs only to the irreversible path.
  await tx.mediaServerUser.updateMany({ where: { userId: id }, data: { userId: null } });
  // Watchlist / hidden / in-app notification rows are personal data with no value
  // to the instance once the identity is gone (unlike requests and issues, which
  // other users can see and vote on). Drop them rather than leaving them behind
  // on the de-identified row.
  await tx.watchlistItem.deleteMany({ where: { userId: id } });
  await tx.hiddenItem.deleteMany({ where: { userId: id } });
  await tx.notification.deleteMany({ where: { userId: id } });
  // Notifications still owed to this account (outbox.ts): their payload names
  // the request title, and nothing should be sent after a purge.
  await tx.outbox.deleteMany({ where: { userId: id } });
  // The issues stay (other people read them), but the snapshot of what THIS person
  // was playing — client, device, when — is their viewing data, not the issue's.
  await tx.issue.updateMany({ where: { reportedBy: id, playbackContext: { not: Prisma.DbNull } }, data: { playbackContext: Prisma.DbNull } });
  // Recommendations are the same class of private per-user data as the two above —
  // a DERIVED taste profile (what to watch next, computed from this person's watch
  // history and watchlist), not shared content anyone else can see. The User model
  // enumerates what deliberately survives de-identified — "requests/votes/issues" —
  // and this is not in it. Leaving it behind meant an irreversible "delete my data"
  // purge kept a per-user profile of exactly the kind erasure is meant to remove.
  await tx.userRecommendation.deleteMany({ where: { userId: id } });
  // The Trakt connection and the watch history imported from it (guardrail 34c)
  // are the same class of private data. The grant itself went with the Account
  // rows above; the User row is anonymized in place, never deleted, so the
  // schema's onDelete cascade would never reach these.
  await tx.traktWatchedItem.deleteMany({ where: { userId: id } });
  await tx.traktRating.deleteMany({ where: { userId: id } });
  await tx.traktConnection.deleteMany({ where: { userId: id } });
  // The watchlist auto-request ledger (guardrail 34b) keeps one row per title
  // that was ever on this person's Summonarr, Plex or Trakt watchlist, with
  // where it came from: the same private data as the watchlist rows above. It
  // only exists to stop re-requesting in a loop, and a purged account is never
  // polled again and can't be re-enabled.
  await tx.autoRequestLedger.deleteMany({ where: { userId: id } });
  // A pending notification-email verification carries the candidate address in its
  // identifier, and the confirm link stays redeemable for its TTL — left behind, a
  // click after the purge would write that address back onto the scrubbed row.
  await tx.verificationToken.deleteMany({
    where: { identifier: { startsWith: verifyIdentifierPrefixFor(id) } },
  });
}

// The audit trail's names and emails for this account. `email` is the address
// read before the scrub rewrites it.
async function scrubAuditTrailInTx(tx: TxClient, id: string, email: string): Promise<void> {
  // The audit trail keeps WHAT happened to this account, not who it was
  // (audit-scrub.ts): admin-action rows ABOUT it lose the target name/email in
  // their details, and rows BY it lose the actor name (often the email) — both
  // keyed by the user id, which survives. IP and user agent stay until the
  // ordinary retention scrub. The USER_PURGE row the route writes after this
  // commits is the one record that still names the account, until retention.
  // A Discord link's rows sit under `discord-link:<id>` and carry the Discord id.
  // Admin single-session revokes written before 2026-10-20 sit under a
  // `session:<sid>` target instead, so they are matched by this account's email;
  // the moderation rows of its requests (`request:<rid>`) name it as the
  // requester. The requests it still owns are matched exactly by their ids (the
  // purge keeps every request, so this read sees all of them); the ones since
  // deleted, by requester id or, on older rows, by the email.
  await scrubTargetPiiFromAudit(tx, { target: { in: [`user:${id}`, `discord-link:${id}`] } });
  await scrubLegacySessionRevokePii(tx, id, email);
  const owned = await tx.mediaRequest.findMany({ where: { requestedBy: id }, select: { id: true } });
  await scrubOwnedRequestPii(tx, owned.map((r) => r.id));
  await scrubRequesterPii(tx, id, email);
  await tx.auditLog.updateMany({ where: { userId: id }, data: { userName: REDACTED_USER_NAME } });
}
