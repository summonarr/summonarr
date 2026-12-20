import { createHash } from "node:crypto";
import type { prisma } from "@/lib/prisma";
import { apnsEndpointFor, legacyApnsToken } from "@/lib/apns-endpoint";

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
// the MFA and Trakt per-user namespaces. Without it the cap check was a count →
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

type RegisteringSessionClient = Pick<typeof prisma, "authSession" | "user">;

// The session a registration is made under, re-read inside the registration
// transaction AFTER the per-user lock: null when it is no longer live — its
// AuthSession row is gone (sign-out everywhere, a password change, an admin
// revoke, a restore all delete it), it belongs to another account, or it was
// created at or before the account's sessionsRevokedAt / passwordChangedAt
// cutoff. The request's own auth check ran before the lock, so a wipe that
// committed meanwhile would otherwise be undone by the registration landing
// after it. A live session answers its sign-in time (the row's createdAt — a
// privilege rotation renames the row but keeps it).
export async function liveRegisteringSessionInTx(
  tx: RegisteringSessionClient,
  userId: string,
  sessionId: string | undefined,
): Promise<{ createdAt: Date } | null> {
  if (!sessionId) return null;
  const row = await tx.authSession.findUnique({ where: { sessionId }, select: { userId: true, createdAt: true } });
  if (!row || row.userId !== userId) return null;
  const user = await tx.user.findUnique({
    where: { id: userId },
    select: { sessionsRevokedAt: true, passwordChangedAt: true },
  });
  if (!user) return null;
  const cutoff = Math.max(user.sessionsRevokedAt?.getTime() ?? 0, user.passwordChangedAt?.getTime() ?? 0);
  if (cutoff > 0 && row.createdAt.getTime() <= cutoff) return null;
  return { createdAt: row.createdAt };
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
