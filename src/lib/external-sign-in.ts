// Whether a change to the media-server connections would leave an instance with
// local login switched off and NO other way to sign in. The settings PATCH
// refuses to switch local login off in that state (disableLocalLoginError,
// settings/route.ts); this is the same predicate — OIDC configured, or a
// syncable Plex or Jellyfin server — for the routes that can take the last
// server away AFTER it was switched off: Disconnect Plex and the named-server
// manager. Recovery from that state is a database edit.
import { getSyncableMediaInstances } from "./media-instance-registry";
import { type MediaServerService, jellyfinSettingKey, plexSettingKey } from "./media-instances";
import { isOidcConfigured } from "./oidc";
import type { PrismaTxClient } from "./prisma";

type SettingReader = Pick<PrismaTxClient, "setting">;

// The two connection rows a server needs to be syncable (and to show its
// sign-in tab) — the registry's own rule: both present after trimming.
function connectionKeys(service: MediaServerService, slug: string): [string, string] {
  return service === "plex"
    ? [plexSettingKey(slug, "ServerUrl"), plexSettingKey(slug, "AdminToken")]
    : [jellyfinSettingKey(slug, "Url"), jellyfinSettingKey(slug, "ApiKey")];
}

/**
 * True when local login is off and, once the change lands, nothing else signs
 * anyone in. `edited` is the service the caller changes and the slugs it will
 * have registered afterwards, read through `db` (the caller's transaction, so
 * its own uncommitted writes count); the other service is read as stored.
 */
export async function leavesNoSignInInTx(
  db: SettingReader,
  edited: { service: MediaServerService; slugs: readonly string[] },
): Promise<boolean> {
  const flag = await db.setting.findUnique({ where: { key: "disableLocalLogin" }, select: { value: true } });
  if (flag?.value !== "true") return false;
  if (isOidcConfigured()) return false;
  if (edited.slugs.length > 0) {
    const pairs = edited.slugs.map((slug) => connectionKeys(edited.service, slug));
    const rows = await db.setting.findMany({ where: { key: { in: pairs.flat() } } });
    const filled = new Set(rows.filter((r) => r.value.trim()).map((r) => r.key));
    if (pairs.some((keys) => keys.every((k) => filled.has(k)))) return false;
  }
  const other: MediaServerService = edited.service === "plex" ? "jellyfin" : "plex";
  return (await getSyncableMediaInstances(other)).length === 0;
}
