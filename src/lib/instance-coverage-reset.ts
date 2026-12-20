// The never-watched coverage reset of one server slug (guardrail 14d), written
// by every save that may point a slug at ANOTHER server: Settings → Media (the
// default Jellyfin address) and the media-instances manager (an added server, a
// removed one, a re-addressed one). PlayHistory keeps the old server's rows
// under the slug (guardrail 19), so without the stamp the new server inherits
// their coverage. One home, so the two routes can't drift.
import type { PrismaTxClient } from "./prisma";
import { instanceCoverageStampKey, upstreamStatusKey } from "./never-watched-data";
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

type CoverageTx = Pick<PrismaTxClient, "setting" | "upstreamWatchEvidence">;

/**
 * A slug that now reaches (or may reach) ANOTHER server — a re-addressed slug,
 * a server replaced at the same address, a restored database: recording counts
 * again only from now, AND the old server's upstream watch-record snapshot
 * goes with it, in the caller's transaction. A status left behind would read
 * "ok" for evidence the server now under the slug never produced, lifting the
 * cleanup's upstreamUnchecked hold (guardrail 14d) until the next refresh; with
 * no status row the hold applies. One statement at a time (guardrail 23c).
 */
export async function resetInstanceCoverageInTx(tx: CoverageTx, service: MediaServerService, slug: string): Promise<void> {
  await stampInstanceCoverageResetInTx(tx, service, slug);
  await tx.setting.deleteMany({ where: { key: upstreamStatusKey(service, slug) } });
  await tx.upstreamWatchEvidence.deleteMany({ where: { source: service, serverInstance: slug } });
}

/**
 * After a database restore, in the restore's transaction: PlayHistory and the
 * upstream snapshots are the BACKUP's copies, so every play recorded between
 * the backup and the restore is gone while the old coverage windows would
 * still claim those days were observed — titles watched then would read as
 * never watched, and deletable (guardrail 14d). Every slug that recorded plays
 * (the only slugs a coverage window exists for), and both defaults, count
 * again only from now; every upstream status and evidence row goes, so the
 * upstreamUnchecked hold applies until the next upstream refresh. One
 * statement at a time (guardrail 23c).
 */
export async function resetEveryInstanceCoverageInTx(
  tx: Pick<PrismaTxClient, "setting" | "upstreamWatchEvidence" | "playHistory">,
): Promise<void> {
  const slugs = new Map<string, { service: MediaServerService; slug: string }>([
    ["plex:", { service: "plex", slug: "" }],
    ["jellyfin:", { service: "jellyfin", slug: "" }],
  ]);
  // GROUP BY in SQL (a findMany `distinct` would read every row into memory).
  const recorded = await tx.playHistory.groupBy({ by: ["source", "serverInstance"] });
  for (const r of recorded) {
    if (r.source !== "plex" && r.source !== "jellyfin") continue;
    slugs.set(`${r.source}:${r.serverInstance}`, { service: r.source, slug: r.serverInstance });
  }
  for (const { service, slug } of slugs.values()) await stampInstanceCoverageResetInTx(tx, service, slug);
  for (const service of ["plex", "jellyfin"] as const) {
    await tx.setting.deleteMany({ where: { key: { startsWith: upstreamStatusKey(service, "") } } });
  }
  await tx.upstreamWatchEvidence.deleteMany({});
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
