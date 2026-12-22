import type { prisma } from "@/lib/prisma";
import { verifyIdentifierPrefixFor } from "@/lib/notification-email-verify";
import { liveRegisteringSessionInTx, pushRegistrationLockQuery } from "@/lib/push-registration";

// State that a session holder can PLANT and that outlives the session itself
// (guardrail 6g). A password change or "sign out everywhere" is the owner's
// compromise response: it ends every session, and these must go with them, or a
// hijacker keeps a channel into the account afterwards:
//
//   - PushSubscription rows: a hijacker's own browser or device keeps receiving
//     the owner's notifications. The owner's own devices re-register on their
//     own (the iOS app after it signs back in; the web bell on its next page
//     load — push-notifications.tsx), so deleting every row costs nothing.
//   - DiscordLinkToken / DiscordMergeCode: a pending link the hijacker started
//     could still be redeemed from THEIR Discord account after the sign-out.
//   - A pending notification-email verification (VerificationToken
//     "notif-email:<userId>:…"): the confirm link is public and needs no
//     session, so a hijacker who asked for one at THEIR address could still
//     confirm it after the sign-out and receive the owner's notification and
//     security mail from then on. An address already CONFIRMED stays bound, like
//     a redeemed Discord link.
//
// A link that was already REDEEMED (User.discordId) and a Trakt connection are
// deliberately left in place — unlinking them would make the owner reconnect
// everything after every password change. Instead the security email lists them
// (account-security-notify.ts) so the owner can spot one that isn't theirs.
//
// Typed off the EXTENDED client (the encryption extension in prisma.ts changes
// it, so the generated Prisma.TransactionClient doesn't fit — account-lifecycle.ts
// does the same).
type FootholdClient = Pick<
  typeof prisma,
  "pushSubscription" | "discordLinkToken" | "discordMergeCode" | "verificationToken" | "$executeRaw"
>;

// The identifier carries the user id, so the prefix matches only THIS user's
// pending verifications (account-lifecycle.ts's purge uses the same match).
function pendingNotificationEmailWhere(userId: string) {
  return { identifier: { startsWith: verifyIdentifierPrefixFor(userId) } };
}

// The ONE list of foothold deletes. Both forms below are built from it, so a
// table added here is cleared by the password change AND by every
// sign-out-everywhere / admin revoke / 2FA reset (interactive form).
//
// The push delete runs under the per-user registration lock (4620,
// push-registration.ts), the lock /api/push/subscribe and /api/push/apns hold
// while they write: a registration that passed its auth check before this wipe
// either commits first (and this delete removes its row) or waits and then
// finds its session gone (liveRegisteringSessionInTx) — never lands after.
//
// The user's row is locked first: the calendar feed, pending notification email
// and Discord link code mints take the same lock (liveMintingSessionInTx), so one
// in flight either commits before these deletes or waits and is refused. NO KEY
// UPDATE, so it never blocks the foreign-key check of a registration that holds
// 4620 and is inserting.
const FOOTHOLD_DELETES = [
  (db: FootholdClient, userId: string) => db.$executeRaw`SELECT 1 FROM "User" WHERE "id" = ${userId} FOR NO KEY UPDATE`,
  (db: FootholdClient, userId: string) => pushRegistrationLockQuery(db, userId),
  (db: FootholdClient, userId: string) => db.pushSubscription.deleteMany({ where: { userId } }),
  (db: FootholdClient, userId: string) => db.discordLinkToken.deleteMany({ where: { userId } }),
  (db: FootholdClient, userId: string) => db.discordMergeCode.deleteMany({ where: { userId } }),
  (db: FootholdClient, userId: string) => db.verificationToken.deleteMany({ where: pendingNotificationEmailWhere(userId) }),
] as const;

// Array-$transaction form: the deletes as unstarted queries for the caller's batch.
export function footholdDeletes(db: FootholdClient, userId: string) {
  return FOOTHOLD_DELETES.map((del) => del(db, userId));
}

// Interactive-transaction form: one statement at a time on the tx connection
// (guardrail 23c) — never a Promise.all over the tx.
export async function clearSessionFootholdsInTx(tx: FootholdClient, userId: string): Promise<void> {
  for (const del of FOOTHOLD_DELETES) await del(tx, userId);
}

type MintClient = Pick<typeof prisma, "authSession" | "user" | "$executeRaw">;

// For a route that mints something from the list above, or the calendar feed
// token, called first in the transaction that stores it: locks the user's row,
// then answers whether the calling session is still live. The request's own auth
// check ran before the lock, so without this a mint that waited out a sign-out or
// password change would store its credential right after the wipe.
export async function liveMintingSessionInTx(tx: MintClient, userId: string, sessionId: string | undefined): Promise<boolean> {
  await tx.$executeRaw`SELECT 1 FROM "User" WHERE "id" = ${userId} FOR NO KEY UPDATE`;
  return (await liveRegisteringSessionInTx(tx, userId, sessionId)) !== null;
}
