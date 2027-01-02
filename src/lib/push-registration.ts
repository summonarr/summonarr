import { createHash } from "node:crypto";
import type { prisma } from "@/lib/prisma";
import { apnsEndpointFor, legacyApnsToken } from "@/lib/apns-endpoint";
import { safeCompareStrings } from "@/lib/safe-compare";

// The write side shared by /api/push/subscribe (web) and /api/push/apns (iOS):
// the per-user cap, its eviction, and the removal tombstones that keep a removed
// browser or iPhone from re-registering itself on its next page load or launch.
//
// Every helper here runs inside the caller's interactive transaction, AFTER
// lockUserPushRegistrationsInTx, one statement at a time (guardrail 23c), with
// no try/catch around a write (guardrail 23).

// Typed off the EXTENDED client, like session-footholds.ts: the generated
// TransactionClient doesn't fit the client the encryption extension returns.
type PushRegistrationClient = Pick<typeof prisma, "pushSubscription" | "pushSubscriptionRemoval" | "$executeRaw">;

// Per-user advisory lock, two-key form (4620, hashtext(userId)) — 4610/4611 are
// the MFA per-user namespace. Without it the cap check was a count →
// delete-oldest → insert at READ COMMITTED, so two concurrent registrations both
// saw room and left the user one over the cap for good.
export async function lockUserPushRegistrationsInTx(tx: PushRegistrationClient, userId: string): Promise<void> {
  await pushRegistrationLockQuery(tx, userId);
}

// The same lock as an unstarted query, for an array-form $transaction batch
// (the password change's foothold wipe, session-footholds.ts). Every writer of
// a user's PushSubscription rows takes it — the registration routes AND the
// guardrail-6g wipe — so a registration in flight can't commit beside a wipe
// and leave a row the wipe never saw.
export function pushRegistrationLockQuery(db: Pick<typeof prisma, "$executeRaw">, userId: string) {
  return db.$executeRaw`SELECT pg_advisory_xact_lock(4620, hashtext(${userId}))`;
}

// Ending a session also ends the push registrations made under it, or a revoked
// device keeps receiving the account's notifications. Two steps around the
// session delete, in this order:
//
//   1. lockUserForSessionRevokeInTx, BEFORE deleting any AuthSession row. The
//      foothold wipe (session-footholds.ts) takes the User row, then 4620;
//      taking the User row first here too means two revokes of one account
//      queue on it instead of deadlocking on the locks after it.
//   2. dropSessionPushRowsInTx, AFTER the delete. It takes 4620, so a
//      registration in flight either commits first (and its row goes here) or
//      waits and finds its session gone.
//
// Only rows linked to the given sessions go. No tombstone is written: the owner
// signing in again on that device is meant to bring it back.
export async function lockUserForSessionRevokeInTx(tx: Pick<typeof prisma, "$executeRaw">, userId: string): Promise<void> {
  await tx.$executeRaw`SELECT 1 FROM "User" WHERE "id" = ${userId} FOR NO KEY UPDATE`;
}

export async function dropSessionPushRowsInTx(
  tx: Pick<typeof prisma, "pushSubscription" | "$executeRaw">,
  userId: string,
  sessionRowIds: readonly string[],
): Promise<void> {
  if (sessionRowIds.length === 0) return;
  await pushRegistrationLockQuery(tx, userId);
  await tx.pushSubscription.deleteMany({ where: { userId, sessionRowId: { in: [...sessionRowIds] } } });
}

type DeviceHandoffClient = Pick<typeof prisma, "pushSubscription" | "authSession">;
type OtherAccountsRow = { id: string; userId: string; publicKey: string | null; sessionRowId: string | null };

// May a device another account registered be handed to the caller? Knowing its
// APNs token is never enough — that would let one account take over another's
// device. Either of two things is:
//
//   - The session it was registered under is gone, so that account is no longer
//     signed in there and nobody's notifications are being taken.
//   - The caller presents the device's own E2E public key as well. It is made on
//     the device, survives a sign-out, and no route ever returns it, so a caller
//     holding both is the same phone. This is the offline sign-out: the server
//     never heard about it, so the old session and row are still here.
//
// A row with neither a session link nor a matching key stays refused (409).
export async function canTakeOverDeviceInTx(
  tx: DeviceHandoffClient,
  row: OtherAccountsRow,
  presentedKey: string | null,
): Promise<boolean> {
  if (presentedKey && row.publicKey && safeCompareStrings(presentedKey, row.publicKey)) return true;
  if (!row.sessionRowId) return false;
  const session = await tx.authSession.findUnique({ where: { id: row.sessionRowId }, select: { userId: true, expiresAt: true } });
  return !session || session.userId !== row.userId || session.expiresAt.getTime() <= Date.now();
}

// Removes the other account's row, but only as it was when the check above
// passed: the caller's lock doesn't cover that account, which may have
// registered again since. False = it changed, so the device is still theirs.
export async function releaseDeviceInTx(tx: DeviceHandoffClient, row: OtherAccountsRow): Promise<boolean> {
  const { count } = await tx.pushSubscription.deleteMany({
    where: { id: row.id, userId: row.userId, publicKey: row.publicKey, sessionRowId: row.sessionRowId },
  });
  return count > 0;
}

type RegisteringSessionClient = Pick<typeof prisma, "authSession" | "user">;

// The session a registration is made under, re-read inside the registration
// transaction AFTER the per-user lock: null when it is no longer live — its
// AuthSession row is gone (sign-out everywhere, a password change, an admin
// revoke, a restore all delete it), it belongs to another account, or it was
// created at or before the account's sessionsRevokedAt / passwordChangedAt
// cutoff. The request's own auth check ran before the lock, so a wipe that
// committed meanwhile would otherwise be undone by the registration landing
// after it. A live session answers its row id (what the registration is linked
// to) and its sign-in time, the row's createdAt — a privilege rotation renames
// the row but keeps both.
export async function liveRegisteringSessionInTx(
  tx: RegisteringSessionClient,
  userId: string,
  sessionId: string | undefined,
): Promise<{ id: string; createdAt: Date } | null> {
  if (!sessionId) return null;
  const row = await tx.authSession.findUnique({ where: { sessionId }, select: { id: true, userId: true, createdAt: true } });
  if (!row || row.userId !== userId) return null;
  const user = await tx.user.findUnique({
    where: { id: userId },
    select: { sessionsRevokedAt: true, passwordChangedAt: true },
  });
  if (!user) return null;
  const cutoff = Math.max(user.sessionsRevokedAt?.getTime() ?? 0, user.passwordChangedAt?.getTime() ?? 0);
  if (cutoff > 0 && row.createdAt.getTime() <= cutoff) return null;
  return { id: row.id, createdAt: row.createdAt };
}

// Newest tombstones kept per user. A tombstone only matters while the removed
// browser still holds its subscription; capping the list bounds what an account
// that churns registrations can make the table hold.
export const MAX_PUSH_REMOVALS_PER_USER = 50;

// Tombstones hold a hash of the endpoint, never the endpoint: a push-service URL
// is a delivery capability for that browser, and a removed one has no reason to
// stay in the database or its backups. Domain-separated, like apnsEndpointFor.
export function pushEndpointHash(endpoint: string): string {
  return createHash("sha256").update(`summonarr-push-removal:v1:${endpoint}`).digest("hex");
}

// The handle a removed row is tombstoned under: its endpoint, except that an
// iOS row still under the legacy `apns:<token>` handle is keyed by the hashed
// handle the app's next registration derives (apns-endpoint.ts).
function removalHandle(endpoint: string): string {
  const legacyToken = legacyApnsToken(endpoint);
  return legacyToken ? apnsEndpointFor(legacyToken) : endpoint;
}

// When the endpoint was removed on purpose, or null when it was not.
export async function pushEndpointRemovedAtInTx(
  tx: PushRegistrationClient,
  userId: string,
  endpoint: string,
): Promise<Date | null> {
  const row = await tx.pushSubscriptionRemoval.findUnique({
    where: { userId_endpointHash: { userId, endpointHash: pushEndpointHash(endpoint) } },
    select: { removedAt: true },
  });
  return row?.removedAt ?? null;
}

export async function isPushEndpointRemovedInTx(
  tx: PushRegistrationClient,
  userId: string,
  endpoint: string,
): Promise<boolean> {
  return (await pushEndpointRemovedAtInTx(tx, userId, endpoint)) !== null;
}

// A deliberate subscribe from that browser: the user wants it back.
export async function clearPushEndpointRemovalInTx(
  tx: PushRegistrationClient,
  userId: string,
  endpoint: string,
): Promise<void> {
  await tx.pushSubscriptionRemoval.deleteMany({ where: { userId, endpointHash: pushEndpointHash(endpoint) } });
}

// Records removed rows, web AND iOS. The web bell re-sends its subscription on
// every page load, and the iOS app re-POSTs its token on every launch, so
// without a tombstone either would quietly undo a Remove device — and a
// cap-evicted device coming back would evict another one in turn, for good.
// An iOS tombstone yields to a session signed in after it (/api/push/apns).
export async function tombstoneRemovedPushRowsInTx(
  tx: PushRegistrationClient,
  userId: string,
  rows: ReadonlyArray<{ endpoint: string }>,
): Promise<void> {
  if (rows.length === 0) return;
  // Two statements for the whole batch, not one upsert per row: refresh the
  // tombstones that already exist, then add the rest.
  const endpointHashes = [...new Set(rows.map((r) => pushEndpointHash(removalHandle(r.endpoint))))];
  await tx.pushSubscriptionRemoval.updateMany({
    where: { userId, endpointHash: { in: endpointHashes } },
    data: { removedAt: new Date() },
  });
  await tx.pushSubscriptionRemoval.createMany({
    data: endpointHashes.map((endpointHash) => ({ userId, endpointHash })),
    skipDuplicates: true,
  });
  const stale = await tx.pushSubscriptionRemoval.findMany({
    where: { userId },
    orderBy: { removedAt: "desc" },
    skip: MAX_PUSH_REMOVALS_PER_USER,
    select: { id: true },
  });
  if (stale.length > 0) {
    await tx.pushSubscriptionRemoval.deleteMany({ where: { id: { in: stale.map((r) => r.id) } } });
  }
}

// The user's registration count, for the cap check.
export async function countUserPushRegistrationsInTx(tx: PushRegistrationClient, userId: string): Promise<number> {
  return tx.pushSubscription.count({ where: { userId } });
}

// Makes room for one more registration under `cap` (0 or less = no cap) by
// evicting the user's oldest rows: as many as it takes to leave cap - 1, so a
// cap an admin lowered is enforced on the next registration instead of the
// user staying over it for good. An evicted row is tombstoned so that browser's
// next page load, or that iPhone's next launch, can't bring it back and evict
// another device in turn.
export async function evictOldestForCapInTx(tx: PushRegistrationClient, userId: string, cap: number): Promise<void> {
  if (cap <= 0) return;
  const count = await countUserPushRegistrationsInTx(tx, userId);
  if (count < cap) return;
  const oldest = await tx.pushSubscription.findMany({
    where: { userId },
    orderBy: { createdAt: "asc" },
    take: count - cap + 1,
    select: { id: true, endpoint: true },
  });
  if (oldest.length === 0) return;
  // deleteMany (not delete): a missing row is count 0, not a P2025 that would
  // abort the transaction (guardrail 23).
  await tx.pushSubscription.deleteMany({ where: { id: { in: oldest.map((r) => r.id) } } });
  await tombstoneRemovedPushRowsInTx(tx, userId, oldest);
}
