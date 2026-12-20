// The typed-code rule shared by the server's TOTP verifier (totp.ts) and the
// browser's step-up prompt (client/step-up.ts). Zero imports, so a client
// component can import it: the two must agree on what an authenticator code
// looks like, or a code the server accepts is sent as a recovery code instead,
// refused, and counted toward the lockout.

export const TOTP_CODE_DIGITS = 6;

// Normalizes what a person types ("123 456", "123-456") to bare digits.
export function normalizeTotpCode(code: string): string {
  return code.replace(/[\s-]/g, "");
}

// True when the normalized code has an authenticator code's shape.
export function isTotpCodeShape(normalized: string): boolean {
  return normalized.length === TOTP_CODE_DIGITS && /^\d+$/.test(normalized);
}
