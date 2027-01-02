
// Strip HTML-injection (`<>`), NUL, control chars, invisible characters and
// Unicode bidi-overrides from user-supplied text before it's stored or
// displayed. The angle brackets go even though React escapes its output: the
// same text reaches emails, Discord embeds and push payloads.
export function sanitizeText(input: string): string {
  return input
    .replace(/[<>]/g, "")
    .replace(/\0/g, "")
    // C0 controls except tab, LF and CR (multi-line text survives), then DEL
    // and the C1 range.
    .replace(/[\x01-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g, "")
    // Zero-width space, word joiner and BOM: invisible, and used to make two
    // strings that look identical compare different. ZWJ (U+200D) stays — it
    // joins emoji sequences.
    .replace(/[\u200B\u2060\uFEFF]/g, "")
    // Unicode bidi-override characters can reverse displayed text in logs/UI - strip them
    .replace(/[\u202A-\u202E\u2066-\u2069]/g, "")
    .trim();
}

// User-supplied search text for a LIKE/ILIKE match goes through two steps, in
// this order:
//
//   boundSearchTerm → the term as typed, cut to SEARCH_TERM_MAX_LEN. This is
//                     what a page echoes into its search box and URLs.
//   escapeIlike     → applied where the query is built, never to the echo.
//
// `%` and `_` are LIKE wildcards: left live, a wildcard-laden term expands into
// an unindexable pattern scan, so any search box becomes an expensive query on
// demand (a wildcard-scan DoS). Neither helper is an injection defence — search
// terms ride BOUND parameters on every path; only whitelisted identifiers ever
// reach SQL text.
export const SEARCH_TERM_MAX_LEN = 100;

// Bounds the length only. Before escapeIlike, never after: a cut after escaping
// could end the pattern on a lone backslash, which Postgres rejects.
export function boundSearchTerm(input: string): string {
  return input.slice(0, SEARCH_TERM_MAX_LEN);
}

// Escape the LIKE/ILIKE metacharacters (`%`, `_`) and the escape character
// itself so the term matches LITERALLY. A backslash is Postgres's DEFAULT LIKE
// escape, so this works for Prisma's `contains` (which binds the term as given
// and emits no ESCAPE clause) as well as for raw SQL; raw clauses still spell
// out `ESCAPE '\'`. Never DELETE the characters instead: a search for
// `john_doe` then runs as `johndoe`, which misses the stored `john_doe`.
export function escapeIlike(input: string): string {
  return input.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

export function sanitizeOptional(input: string | undefined | null): string | null {
  // Runtime-guard the type, don't just trust it. These values come from JSON
  // request bodies, where the declared body type is a compile-time claim only —
  // a client sending `{"title": 123}` reached `.replace` on a number and threw,
  // turning what should be a 400 into a 500.
  if (typeof input !== "string") return null;
  const cleaned = sanitizeText(input);
  return cleaned || null;
}

// Neutralise anything an interpolated value could use to forge extra log lines
// or repaint an operator's terminal (log-injection defence).
//
// Everything here is removed, never substituted, and CR/LF are removed by two
// separate single-character constant patterns. Both details are load-bearing
// for static analysis, not style. CodeQL's log-injection barrier is:
//
//   this.(StringReplaceCall).replaces(s, "") and s.regexpMatch("\\n")
//
// so it matches ONLY a replace whose replaced string is exactly a newline AND
// whose replacement is the EMPTY string. The earlier `/[\r\n]/g -> " "`
// form failed on the replacement (a space, not ""), which is why seven
// js/log-injection alerts stayed open on callsites that were already sanitised.
// Substituting a space here again will silently reopen all of them.
export function sanitizeForLog(value: unknown): string {
  return String(value)
    .replace(/\r/g, "")
    .replace(/\n/g, "")
    // The Unicode line/paragraph separators are line breaks to plenty of log
    // viewers, so they forge lines just like LF does. (NEL, U+0085, is covered
    // by the C1 range below.)
    .replace(/[\u2028\u2029]/g, "")
    // Remaining C0/C1 controls and DEL. ESC (\x1B) is the important one:
    // ANSI sequences let a value colour, erase or reposition text in an
    // operator's terminal, faking log content without ever emitting a newline.
    .replace(/[\x00-\x1F\x7F-\x9F]/g, "")
    // Bidi overrides reverse displayed text (Trojan-Source-style log spoofing) -
    // same rationale as sanitizeText above.
    .replace(/[\u202A-\u202E\u2066-\u2069]/g, "");
}
