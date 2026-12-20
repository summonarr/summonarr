import "server-only";

// Owner-facing email for account security events outside two-factor (those are
// src/lib/mfa/notify.ts): a password change, signing out everywhere, a Discord
// account being linked, password sign-in being paused after too many wrong
// passwords (guardrail 6i), step-up password confirmations being paused the same
// way (guardrail 6g), and a native app signing in. Best-effort by
// contract, like the MFA notice — always called with `void`, swallows every
// error, never blocks or fails the change it reports, and is a no-op while
// notification email is off.
//
// For a password change or a sign-out-everywhere the notice also LISTS what is
// still connected to the account (a Discord link, a Trakt connection). Those
// survive the sign-out on purpose: unlinking them would make the owner reconnect
// everything after every password change. But a session hijacker could have
// linked their OWN Discord or Trakt account while they held the session, and
// after the owner's compromise response that link would quietly keep acting as
// them — so the owner is shown exactly what to check (guardrail 6g).

import { prisma } from "@/lib/prisma";
import { resolveUserNotificationEmail } from "@/lib/notification-email";
import { notifyUserSecurityEventEmail } from "@/lib/email";
import { translatorForUser } from "@/lib/i18n/server-locale";
import { processSingleton } from "@/lib/process-singleton";
import { forgetWarnOnChange, warnOnChange } from "@/lib/log-dedup";
import type { Translator } from "@/lib/i18n/translate";

export type AccountSecurityEvent =
  | "password-changed"
  | "signed-out-all"
  | "signed-out-others"
  | "discord-linked"
  | "sign-in-locked"
  | "step-up-locked"
  | "app-signed-in"
  | "notification-email-cleared";

// How each event reads in the email. A lockout changed nothing on the account
// and the owner can still sign in once it lifts, so its advice is the password
// + two-factor one, not "contact your administrator". A new app sign-in is
// ended from the Sessions list, so the advice is to sign that device out. A
// paused step-up means someone holding a signed-in session is guessing, and the
// owner can't sign it out themselves until the pause lifts, so it points at the
// Sessions list and says to contact an administrator.
const EMAIL_PRESENTATION = {
  "password-changed": { subjectKey: "notify.account.subject", headingKey: "notify.account.heading", ctaPath: "/profile", advice: "account" },
  "signed-out-all": { subjectKey: "notify.account.subject", headingKey: "notify.account.heading", ctaPath: "/profile", advice: "account" },
  "signed-out-others": { subjectKey: "notify.account.subject", headingKey: "notify.account.heading", ctaPath: "/profile", advice: "account" },
  "discord-linked": { subjectKey: "notify.account.subject", headingKey: "notify.account.heading", ctaPath: "/profile", advice: "account" },
  "sign-in-locked": { subjectKey: "notify.account.subject", headingKey: "notify.account.lockedHeading", ctaPath: "/profile", advice: "mfa" },
  "step-up-locked": { subjectKey: "notify.account.subject", headingKey: "notify.account.stepUpLockedHeading", ctaPath: "/profile#sessions", advice: "account" },
  "app-signed-in": { subjectKey: "notify.account.subject.app-signed-in", headingKey: "notify.account.heading.app-signed-in", ctaPath: "/profile#sessions", advice: "sign-in" },
  "notification-email-cleared": { subjectKey: "notify.account.subject", headingKey: "notify.account.heading", ctaPath: "/profile", advice: "account" },
} as const satisfies Record<AccountSecurityEvent, { subjectKey: string; headingKey: string; ctaPath: string; advice: "account" | "mfa" | "sign-in" }>;

// Per-event extras for the sentence. Only the events that use them read them.
export interface AccountSecurityDetail {
  /** app-signed-in: the new session's device label (UA-derived — untrusted text). */
  device?: string | null;
  /** sign-in-locked / step-up-locked: how long the pause lasts, in minutes. */
  minutes?: number;
  /**
   * notification-email-cleared: the address that was removed. The notice goes
   * THERE — the account's current address is the one a hijacker just changed.
   */
  toEmail?: string | null;
}

// Pure so the wording rules are testable without a mailer: the event sentence,
// plus — for the compromise-response events only — what is still connected.
export function accountSecurityMessage(
  t: Translator,
  event: AccountSecurityEvent,
  linked: { discordId: string | null; traktUsername: string | null },
  detail: AccountSecurityDetail = {},
): string {
  if (event === "app-signed-in") {
    const device = detail.device?.trim();
    return t("notify.account.event.app-signed-in", { device: device || t("notify.account.unknownDevice") });
  }
  if (event === "sign-in-locked" || event === "step-up-locked") {
    return t(`notify.account.event.${event}`, detail.minutes !== undefined ? { minutes: detail.minutes } : undefined);
  }
  const sentence = t(`notify.account.event.${event}`);
  if (event === "discord-linked" || event === "notification-email-cleared") return sentence;
  const items: string[] = [];
  if (linked.discordId) items.push(t("notify.account.linked.discord", { id: linked.discordId }));
  if (linked.traktUsername) items.push(t("notify.account.linked.trakt", { name: linked.traktUsername }));
  if (items.length === 0) return sentence;
  return `${sentence} ${t("notify.account.stillLinked", { list: items.join(", ") })}`;
}

export async function notifyAccountSecurityEvent(
  userId: string,
  event: AccountSecurityEvent,
  detail: AccountSecurityDetail = {},
): Promise<void> {
  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        email: true,
        notificationEmail: true,
        locale: true,
        discordId: true,
        traktConnection: { select: { username: true } },
      },
    });
    if (!user) return;
    const to = detail.toEmail?.trim() || resolveUserNotificationEmail(user);
    if (!to) return;
    const t = translatorForUser(user);
    const present = EMAIL_PRESENTATION[event];
    await notifyUserSecurityEventEmail({
      toEmail: to,
      subject: t(present.subjectKey),
      heading: t(present.headingKey),
      message: accountSecurityMessage(
        t,
        event,
        {
          discordId: user.discordId ?? null,
          traktUsername: user.traktConnection?.username ?? null,
        },
        detail,
      ),
      locale: user.locale ?? null,
      ctaPath: present.ctaPath,
      advice: present.advice,
    });
  } catch (err) {
    console.error("[account] security notification failed:", err instanceof Error ? err.message : err);
  }
}

// ─── sign-in lockout notice ─────────────────────────────────────────────────
//
// The per-account sign-in bucket (`login-email:` in authorizeWithCredentials) is
// full: someone has spent the account's whole budget of wrong passwords within
// the window, and the owner's own password sign-in is refused until it drains.
// The owner is told — at most ONCE per window per account however many attempts
// keep arriving, so a flood can't turn the notice into a mail bomb. The caller
// learns nothing new: the claim is a synchronous map check and the mail goes out
// detached (`void`), so the failed attempt's response and timing are unchanged.

// Far beyond reach: each entry takes a full bucket of failed password verifies.
export const MAX_LOCKOUT_NOTICES = 10_000;
// Process-wide (guardrail 27a): a per-chunk copy would mail once per chunk.
const lockoutNotices = processSingleton("account-security:lockout-notices", () => new Map<string, number>());
const LEDGER_FULL_WARN_KEY = "account-security:lockout-ledger-full";

// Claims the one notice for `key` in the current window: the sign-in bucket's
// email hash, or the step-up bucket's own `step-up-pw:<userId>` key (a distinct
// namespace — a hex hash never starts with it). Synchronous on purpose:
// concurrent attempts can never both claim it. Returns false when it was already
// claimed, or when the ledger is full of live claims (the notice is best-effort;
// the lockout itself still holds). A full ledger is refused rather than evicted:
// evicting a live claim would let a flood of other keys re-mail its owner. The
// refusal is logged once, so a suppressed notice is visible to the operator.
export function claimSignInLockoutNotice(key: string, windowMs: number, now = Date.now()): boolean {
  const until = lockoutNotices.get(key);
  if (until !== undefined && until > now) return false;
  if (until === undefined && lockoutNotices.size >= MAX_LOCKOUT_NOTICES) {
    for (const [k, expiresAt] of lockoutNotices) if (expiresAt <= now) lockoutNotices.delete(k);
    if (lockoutNotices.size >= MAX_LOCKOUT_NOTICES) {
      warnOnChange(
        LEDGER_FULL_WARN_KEY,
        "full",
        `[account] lockout notice ledger is full (${MAX_LOCKOUT_NOTICES} live claims); new lockout emails are suppressed until claims expire`,
      );
      return false;
    }
    forgetWarnOnChange(LEDGER_FULL_WARN_KEY);
  }
  lockoutNotices.set(key, now + windowMs);
  return true;
}

/** Test seam: forget every claimed notice. */
export function resetSignInLockoutNoticesForTests(): void {
  lockoutNotices.clear();
}

// Mails the owner that password sign-in is paused for up to the window. The
// caller decides who qualifies (a live local-password account) from the row it
// already holds. Never throws (notifyAccountSecurityEvent swallows everything).
export async function notifySignInLockout(userId: string, windowMs: number): Promise<void> {
  await notifyAccountSecurityEvent(userId, "sign-in-locked", {
    minutes: Math.max(1, Math.round(windowMs / 60_000)),
  });
}

// Mails the owner that step-up password confirmations (signing out a device,
// sign out everywhere, changing the password, …) are paused for up to the window:
// the shared `step-up-pw:` budget (guardrail 6g) is full, and only a signed-in
// session can spend it. Claimed with claimSignInLockoutNotice under the bucket's
// own key by verifyStepUpPassword. Never throws.
export async function notifyStepUpLockout(userId: string, windowMs: number): Promise<void> {
  await notifyAccountSecurityEvent(userId, "step-up-locked", {
    minutes: Math.max(1, Math.round(windowMs / 60_000)),
  });
}
