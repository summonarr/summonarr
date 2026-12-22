// Which issue admins an issue notification may reach, as the `where` fragment on
// User.id. One rule for the three senders (push.ts, email.ts,
// discord-notify.ts). Zero-import.

export interface IssueAdminScope {
  /** Accounts left out: the author, and a reporter already told as the reporter. */
  excludeUserId?: string | readonly string[];
  /** Only this account (the issue's claimer). */
  restrictToUserId?: string;
}

/** Null ⇒ nobody: the one account allowed is also left out. */
export function issueAdminIdFilter(
  opts: IssueAdminScope,
): { id?: string | { not: string } | { notIn: string[] } } | null {
  const excluded = opts.excludeUserId ? [opts.excludeUserId].flat() : [];
  if (opts.restrictToUserId) {
    return excluded.includes(opts.restrictToUserId) ? null : { id: opts.restrictToUserId };
  }
  if (excluded.length === 0) return {};
  return { id: excluded.length === 1 ? { not: excluded[0] } : { notIn: excluded } };
}
