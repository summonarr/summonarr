// The words a TRaSH sync answer carries that the admin cards read back
// (src/components/admin/trash-guides/outcomes.ts). One copy for the writer and
// the reader: a rewording on either side alone would show a disabled feature as
// "already running", or list every apply failure twice.
//
// Zero runtime imports: the cron route, the appliers and the client cards all load it.
import type { Translator, TranslateVars } from "./i18n/translate";

/** The trash-sync route's skip reason while TRaSH Guides is off server-side. */
export const TRASH_DISABLED_SKIP_REASON = "TRaSH Guides disabled";

/** How runTrashSync folds one spec's apply failure into the run's errors[]. */
export function foldedApplyError(trashId: string, error: string): string {
  return `apply ${trashId}: ${error}`;
}

// ── what an apply says went wrong ────────────────────────────────────────────
// Stored as English on the application (lastError), audited and answered in
// ApplyResult; the cards translate the ones written here through
// trashErrorText. A message Radarr or Sonarr gave is shown as it came.

/**
 * A spec whose stored payload fails its validator: a row written by an older
 * version, or edited by hand. The next refresh of a changed file rewrites it.
 */
export const STORED_PAYLOAD_INVALID =
  "The stored TRaSH definition is malformed, so it was not applied. Refresh the catalog to fetch it again.";

/** An application whose spec the upstream catalog no longer carries. */
export const REMOVED_UPSTREAM_ERROR =
  "Removed from the TRaSH Guides catalog upstream, so it is no longer applied. Delete this application to drop the spec.";

export const CUSTOM_FORMATS_UNREADABLE = "Could not read existing custom formats from the *arr instance";
export const QUALITY_PROFILES_UNREADABLE = "Could not read existing quality profiles from the *arr instance";

/** `instance` is the service, with a named instance's slug: "RADARR (anime)". */
export function notConfiguredError(instance: string): string {
  return `${instance} is not configured`;
}

export function noGroupMembersError(expected: number): string {
  return `No member custom formats found in catalog (${expected} expected). Refresh Catalog first.`;
}

/** `names` are the ones listed; `more` counts the rest. */
export function requiredMembersFailedError(names: string, more: number): string {
  return `Required CF apply failed: ${names}${more > 0 ? ` (+${more} more)` : ""}`;
}

/** A profile's warnings. `detail` is the custom format's name and its own error. */
export function cfMissingFromProfileWarning(detail: string): string {
  return `Custom format not applied, so it is missing from this profile — ${detail}`;
}
export function cfNotInCatalogWarning(trashId: string): string {
  return `Custom format ${trashId} is not in the catalog, so it is unscored — refresh the catalog`;
}
export function moreWarnings(count: number): string {
  return `…and ${count} more`;
}

// Literal catalog keys, so the unused-key check sees them.
const FIXED_ERROR_KEYS: ReadonlyMap<string, string> = new Map([
  [STORED_PAYLOAD_INVALID, "trash.error.storedInvalid"],
  [REMOVED_UPSTREAM_ERROR, "trash.error.removedUpstream"],
  [CUSTOM_FORMATS_UNREADABLE, "trash.error.customFormatsUnreadable"],
  [QUALITY_PROFILES_UNREADABLE, "trash.error.qualityProfilesUnreadable"],
]);

const ERROR_PATTERNS: ReadonlyArray<{ re: RegExp; key: string; vars: (m: RegExpExecArray) => TranslateVars }> = [
  { re: /^((?:RADARR|SONARR)(?: \([^()]+\))?) is not configured$/, key: "trash.error.notConfigured", vars: (m) => ({ instance: m[1] }) },
  { re: /^No member custom formats found in catalog \((\d+) expected\)\. Refresh Catalog first\.$/, key: "trash.error.noGroupMembers", vars: (m) => ({ expected: m[1] }) },
  { re: /^Required CF apply failed: ([^]*) \(\+(\d+) more\)$/, key: "trash.error.requiredFailedMore", vars: (m) => ({ names: m[1], more: m[2] }) },
  { re: /^Required CF apply failed: ([^]*)$/, key: "trash.error.requiredFailed", vars: (m) => ({ names: m[1] }) },
  { re: /^Custom format not applied, so it is missing from this profile — ([^]*)$/, key: "trash.warning.cfNotApplied", vars: (m) => ({ detail: m[1] }) },
  { re: /^Custom format (\S+) is not in the catalog, so it is unscored — refresh the catalog$/, key: "trash.warning.cfNotInCatalog", vars: (m) => ({ id: m[1] }) },
  { re: /^…and (\d+) more$/, key: "trash.warning.more", vars: (m) => ({ more: m[1] }) },
];

/** An apply's error or warning in the viewer's language; anything not written here is returned as it is. */
export function trashErrorText(t: Translator, text: string): string {
  const fixed = FIXED_ERROR_KEYS.get(text);
  if (fixed) return t(fixed);
  for (const { re, key, vars } of ERROR_PATTERNS) {
    const m = re.exec(text);
    if (m) return t(key, vars(m));
  }
  return text;
}
