/**
 * Writes a Trivy ignore file from `.github/security-exceptions.json`, so the
 * release workflow's Trivy gates honour the same dated, owned exceptions as
 * `npm run security:gate` (guardrail 18a). The exception file's format is the
 * one `scripts/audit-deps.mts` reads; this reuses its parser and expiry rule.
 *
 * Usage:
 *   node scripts/trivy-ignores.mts <output-file>
 *
 * Only LIVE entries are written: an expired exception suppresses nothing here
 * (the dependency gate fails on it). A malformed file exits non-zero, so a
 * broken file can never read as "no exceptions".
 */
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { isExpired, loadExceptions, normalizeCveIds, normalizeExceptionId, type SecurityException } from "./audit-deps.mts";

/**
 * Every id Trivy may report the advisory under. It matches the ignore file
 * against ONE id per finding: the CVE id when the advisory has one, the
 * `GHSA-xxxx-xxxx-xxxx` id only when it has none.
 */
function trivyIds(exception: SecurityException): string[] {
  const id = normalizeExceptionId(exception.id);
  const ghsa = id === null ? [] : [`GHSA-${id.slice("ghsa-".length)}`];
  return [...ghsa, ...(normalizeCveIds(exception.cve) ?? [])];
}

/** The ignore file's lines: every id of each live exception, deduped. */
export function trivyIgnoreLines(exceptions: SecurityException[], now: Date): string[] {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const exception of exceptions) {
    if (isExpired(exception, now)) continue;
    const ids = trivyIds(exception).filter((id) => !seen.has(id));
    if (ids.length === 0) continue;
    for (const id of ids) seen.add(id);
    lines.push(`# ${exception.package} — owner ${exception.owner}, expires ${exception.expires}`);
    lines.push(...ids);
  }
  return lines;
}

/** Builds the ignore file's text for the repo at `cwd`, or the load errors. */
export function buildTrivyIgnore(cwd: string, now: Date): { text: string } | { errors: string[] } {
  const { exceptions, errors } = loadExceptions(cwd);
  if (errors.length > 0) return { errors };
  const lines = trivyIgnoreLines(exceptions, now);
  return { text: lines.length > 0 ? `${lines.join("\n")}\n` : "" };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const out = process.argv[2];
  if (!out) {
    console.error("usage: node scripts/trivy-ignores.mts <output-file>");
    process.exit(2);
  }
  const result = buildTrivyIgnore(process.cwd(), new Date());
  if ("errors" in result) {
    for (const error of result.errors) console.error(`[trivy-ignores] ${error}`);
    process.exit(1);
  }
  writeFileSync(out, result.text);
}
