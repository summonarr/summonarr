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
