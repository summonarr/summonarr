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

/**
 * The APNs relay twin. Unlike a connection URL, a BLANK relay URL is a real
 * address: push falls back to the default relay, so clearing a custom relay
 * moves the stored key to the default one, and a first custom URL moves it off
 * the default. Sending the key field at all — a new key, or "" to remove it —
 * says what the key is for the new relay, so nothing is carried over.
 */
export function storedRelayKeyWouldMoveServers(
  storedUrl: string | undefined,
  submittedUrl: string | undefined,
  storedKey: string | undefined,
  submittedKey: string | undefined,
): boolean {
  if (submittedUrl === undefined || submittedKey !== undefined || !storedKey) return false;
  const before = storedUrl?.trim() ?? "";
  const after = submittedUrl.trim();
  if (before === "" && after === "") return false;
  // One side is the default relay, whose address this module doesn't know:
  // treat it as a different server (the admin resends the key).
  if (before === "" || after === "") return true;
  const b = originOf(before);
  const a = originOf(after);
  if (b === null || a === null) return true;
  return b !== a;
}
