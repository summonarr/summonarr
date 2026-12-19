// A stored API key belongs to the server it was entered for. A PATCH that moves
// an Arr/Jellyfin connection to a different server (another origin) without
// also sending a key must not reuse the stored one: the connection probe would
// hand that key to the new address, and so would every later sync. The admin
// re-enters the key instead. Same-origin edits (a path or trailing-slash fix)
// keep the stored key, as before.

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * True when the submitted URL points at a different server than the stored one,
 * a key is stored, and no new key was submitted, so the stored key would follow
 * the URL to the new server.
 */
export function storedKeyWouldMoveServers(
  storedUrl: string | undefined,
  submittedUrl: string | undefined,
  storedKey: string | undefined,
  submittedKey: string | undefined,
): boolean {
  if (!submittedUrl || submittedKey || !storedKey) return false;
  if (!storedUrl) return true;
  const before = originOf(storedUrl);
  const after = originOf(submittedUrl);
  if (before === null || after === null) return true;
  return before !== after;
}

// The SMTP twin: `smtpHost` is a bare host name, not a URL, and the stored
// password (with the stored username) would AUTH against whatever host is
// saved next — the test email included. Host names compare case-insensitively
// and without a trailing root dot; a port change keeps the password.
function normalizeHost(host: string): string {
  let h = host.trim().toLowerCase();
  while (h.endsWith(".")) h = h.slice(0, -1);
  return h;
}

/**
 * True when the submitted host is a different server than the stored one, a
 * password is stored, and no new password was submitted, so the stored
 * password would follow the host to the new server.
 */
export function storedSecretWouldMoveHosts(
  storedHost: string | undefined,
  submittedHost: string | undefined,
  storedSecret: string | undefined,
  submittedSecret: string | undefined,
): boolean {
  if (!submittedHost || submittedSecret || !storedSecret) return false;
  if (!storedHost) return true;
  return normalizeHost(storedHost) !== normalizeHost(submittedHost);
}
