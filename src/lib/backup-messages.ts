import type { Translator } from "./i18n/translate";

// Client-facing translation of the backup pipeline's fixed error messages.
//
// backup-crypto.ts and backup-import.ts phrase their failures in English and
// are shared by the admin and first-run restores, so they stay English and
// untouched; every backup route translates on the way out. The exact English
// text is the lookup key — a message with no entry (one carrying a dynamic
// size, version or fingerprint) passes through unchanged rather than being
// lost. tests/i18n-api-admin.test.mts fails on a fixed message with no entry.
// The two setup-only messages reuse the setup routes' own keys (same text).
const BACKUP_MESSAGE_KEYS: Record<string, string> = {
  "Password is required for encrypted backups": "apiAdmin.backup.lib.passwordRequired",
  "Backup file is truncated (incomplete header)": "apiAdmin.backup.lib.truncatedHeader",
  "Not a valid encrypted backup file (bad magic bytes)": "apiAdmin.backup.lib.badMagic",
  "Backup file is truncated (missing auth tag)": "apiAdmin.backup.lib.truncatedTag",
  "Invalid password or corrupted backup": "apiAdmin.backup.lib.invalidPassword",
  "Backup file is not an encrypted Summonarr dump.": "apiAdmin.backup.lib.notEncrypted",
  "Failed to read backup": "apiAdmin.backup.lib.readFailed",
  "Backup contains no data statements — refusing to wipe the database with an empty restore.": "apiAdmin.backup.lib.emptyRestore",
  "Restore failed and was rolled back — the database is unchanged. Check the server logs for details.": "apiAdmin.backup.lib.rolledBack",
  "Setup import is only available on a fresh server with no users.": "apiAuth.setup.notFresh",
  "Pre-authentication restore is disabled on this internet-facing instance. Set SUMMONARR_ALLOW_SETUP_RESTORE=true to enable a first-run restore, then unset it once the admin account exists.": "apiAuth.setup.restoreDisabled",
};

export function localizeBackupMessage(message: string, t: Translator): string {
  const key = BACKUP_MESSAGE_KEYS[message];
  return key ? t(key) : message;
}

// The restore's warnings on a SUCCESSFUL restore. backup-import.ts builds them
// from these constants (English, joined into `warning` for the audit and the
// tests) and the routes translate each one on the way out. The duplicate-row
// warning carries a count, so it is rebuilt from the summary's count to match.
export const NO_FINGERPRINT_WARNING =
  "This backup has no schema fingerprint (it was created by an older version). Proceeding, but if the schema has drifted the restore will roll back partway through.";
export const TEK_MISMATCH_WARNING =
  "This backup's encrypted secrets (API keys, tokens, SMTP password, two-factor authenticator secrets) were encrypted with a different TOKEN_ENCRYPTION_KEY than this server uses — they will restore but won't be decryptable. Re-enter them in Settings after the restore.";
export const SESSIONS_KEPT_WARNING =
  "Sessions from the backup were KEPT. They work only if this server uses the same NEXTAUTH_SECRET as the old one; otherwise every account must sign in again. A session that was signed out or revoked after the backup was taken works again.";
export const SIGNED_OUT_WARNING =
  "Every account was signed out by the restore (sessions in the backup are never brought back). Sign in again.";

export function duplicateRowsSkippedWarning(count: number): string {
  return `${count} duplicate row(s) in the backup were skipped on restore (the dump contained internal duplicates, e.g. from an older export). The restore is otherwise complete.`;
}

const BACKUP_WARNING_KEYS: Record<string, string> = {
  [NO_FINGERPRINT_WARNING]: "apiAdmin.backup.lib.warnNoFingerprint",
  [TEK_MISMATCH_WARNING]: "apiAdmin.backup.lib.warnTekMismatch",
  [SESSIONS_KEPT_WARNING]: "apiAdmin.backup.lib.warnSessionsKept",
  [SIGNED_OUT_WARNING]: "apiAdmin.backup.lib.warnSignedOut",
};

/** The restore's warnings in the caller's language, one sentence group each, joined; null when there are none. */
export function localizeBackupWarnings(
  warnings: readonly string[],
  conflictSkippedTotal: number,
  t: Translator,
): string | null {
  if (warnings.length === 0) return null;
  const duplicates = duplicateRowsSkippedWarning(conflictSkippedTotal);
  return warnings
    .map((w) => {
      if (w === duplicates) return t("apiAdmin.backup.lib.warnDuplicatesSkipped", { count: conflictSkippedTotal });
      const key = BACKUP_WARNING_KEYS[w];
      return key ? t(key) : w;
    })
    .join(" ");
}
