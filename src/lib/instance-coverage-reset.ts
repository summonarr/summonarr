// The never-watched coverage reset of one server slug (guardrail 14d), written
// by every save that may point a slug at ANOTHER server: Settings → Media (the
// default Jellyfin address) and the media-instances manager (an added server, a
// removed one, a re-addressed one). PlayHistory keeps the old server's rows
// under the slug (guardrail 19), so without the stamp the new server inherits
// their coverage. One home, so the two routes can't drift.
import type { PrismaTxClient } from "./prisma";
import { instanceCoverageStampKey } from "./never-watched-data";
import { sameServerUrl } from "./server-url";
import type { MediaServerService } from "./media-instances";

type SettingTx = Pick<PrismaTxClient, "setting">;

// Recording on this slug counts again only from now. Kept when the slug is
// removed: it is what stops a server re-registered under it inheriting the old
// server's plays.
export async function stampInstanceCoverageResetInTx(tx: SettingTx, service: MediaServerService, slug: string): Promise<void> {
  const key = instanceCoverageStampKey(service, slug);
  const value = new Date().toISOString();
  await tx.setting.upsert({ where: { key }, create: { key, value }, update: { value } });
}

/**
 * Whether a slug whose address moved from `storedUrl` to `nextUrl` may now
 * reach ANOTHER server, decided by the server's own id, never by the address
 * string (34e). `idBefore` is the id known for the old address, `idAfter` the
 * id known for the new one ("" or null: unknown). An unknown id on either side
 * is "may be another server" — the safe side, since a needless reset only
 * shortens the window, while a missed one judges a new server by old plays.
 * A cleared or unchanged address resets nothing.
 */
export function addressMayReachAnotherServer(
  storedUrl: string,
  nextUrl: string,
  idBefore: string | null,
  idAfter: string | null,
): boolean {
  if (nextUrl === "" || sameServerUrl(storedUrl, nextUrl)) return false;
  if (storedUrl === "" || !idBefore || !idAfter) return true;
  return idBefore !== idAfter;
}
