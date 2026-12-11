// The "TMDB release dates failed" warning, once per title per condition
// (guardrail 7b) — in a ledger of its own.
//
// The shared log-dedup map is sized for a key space bounded by admin config
// and clears WHOLESALE past its cap. A key per title is as large as the list
// of pending movies: a TMDB outage across a few hundred of them wiped that map
// on every title past the cap, so each failing title logged again on every
// pass and every unrelated steady-state warning was re-emitted too. Here the
// oldest title is forgotten instead, and nothing else is touched.

import { processSingleton } from "./process-singleton";

/** Titles whose last failure is remembered; past it the oldest is forgotten. */
export const MAX_RELEASE_INFO_WARNINGS = 2048;

// Process-wide (guardrail 27a): a per-chunk ledger would warn once per chunk.
const lastFailure = processSingleton("arr-release-info-log:lastFailure", () => new Map<number, string>());

/** Warn only when this title's failure differs from the last one logged for it. */
export function warnReleaseInfoOnChange(tmdbId: number, signature: string, message: string): void {
  if (lastFailure.get(tmdbId) === signature) return;
  // Re-inserted so the Map's order is "least recently changed first".
  lastFailure.delete(tmdbId);
  lastFailure.set(tmdbId, signature);
  if (lastFailure.size > MAX_RELEASE_INFO_WARNINGS) {
    const oldest = lastFailure.keys().next().value;
    if (oldest !== undefined) lastFailure.delete(oldest);
  }
  console.warn(message);
}

/** The title's read succeeded: a later failure logs again. */
export function forgetReleaseInfoWarning(tmdbId: number): void {
  lastFailure.delete(tmdbId);
}

/** Test seam. */
export function resetReleaseInfoWarnings(): void {
  lastFailure.clear();
}
