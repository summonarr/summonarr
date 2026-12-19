// Each configured Plex/Jellyfin server's own identity, stored once per library
// sync so the "Watch on …" links (watch-links-data.ts) need no upstream call
// at page render: Plex's machineIdentifier, Jellyfin's server Id.
//
// A failed or unusable read keeps whatever is stored — an identity only changes
// when a server is reinstalled, and a link built on the old one is merely dead.
// Never throws: this rides the sync and must not fail it.
//
// A Jellyfin stamp is also what sign-in judges a reused slug by (guardrail
// 34e): a NEW Id replacing a stored one retires the stored one, and the write
// lands only while the slug's address is still the one that was read — under
// the address row's lock (lockJellyfinUrlInTx), which every save that moves the
// address takes first. A sync that read the old address before a save moved
// the slug can't write the old server's Id back over the new one. (A first
// stamp, which replaces nothing, compares the address right before writing.)
import { prisma } from "./prisma";
import { lockJellyfinUrlInTx, recordJellyfinServerRetiredInTx, type JellyfinAddressProbe } from "./jellyfin-identity";
import { getPlexMachineId, PLEX_IDENTITY_TIMEOUT_MS } from "./plex";
import { getPlexConfig } from "./plex-config";
import { getJellyfinConfig } from "./jellyfin-config";
import { jellyfinIdentityHeaders } from "./jellyfin-http";
import { safeFetchAdminConfigured } from "./safe-fetch";
import { sameServerUrl, trimServerBase } from "./server-url";
import { asRecord } from "./media-server-payload";
import { plexSettingKey, jellyfinSettingKey } from "./media-instances";
import { isWatchLinkId } from "./watch-links";
import { mapLimit, settleLimit } from "./concurrency";

const JELLYFIN_IDENTITY_TIMEOUT_MS = 10_000;

/** A Jellyfin server's own Id (`/System/Info/Public`, unauthenticated), or null. */
export async function getJellyfinServerId(baseUrl: string): Promise<string | null> {
  try {
    const res = await safeFetchAdminConfigured(`${trimServerBase(baseUrl)}/System/Info/Public`, {
      headers: jellyfinIdentityHeaders(false),
      timeoutMs: JELLYFIN_IDENTITY_TIMEOUT_MS,
    });
    if (!res.ok) return null;
    const id = asRecord(await res.json())?.Id;
    return isWatchLinkId(id) ? id : null;
  } catch {
    return null;
  }
}

async function storeIfChanged(key: string, value: string | null): Promise<void> {
  if (value === null) return;
  const stored = await prisma.setting.findUnique({ where: { key }, select: { value: true } });
  if (stored?.value === value) return;
  await prisma.setting.upsert({ where: { key }, create: { key, value }, update: { value } });
}

async function stampPlex(slug: string): Promise<void> {
  const cfg = await getPlexConfig(slug);
  if (!cfg.url || !cfg.token) return;
  const id = await getPlexMachineId(trimServerBase(cfg.url), cfg.token, PLEX_IDENTITY_TIMEOUT_MS);
  await storeIfChanged(plexSettingKey(slug, "MachineId"), isWatchLinkId(id) ? id : null);
}

async function stampJellyfin(slug: string): Promise<void> {
  const cfg = await getJellyfinConfig(slug);
  if (!cfg.url) return;
  const probedUrl = cfg.url;
  const id = await getJellyfinServerId(probedUrl);
  if (id === null) return;
  const key = jellyfinSettingKey(slug, "ServerId");
  const stored = (await prisma.setting.findUnique({ where: { key }, select: { value: true } }))?.value || null;
  if (stored === id) return;
  if (stored === null) {
    // A first stamp replaces nothing, so there is nothing to retire: the
    // address is compared right before the write. A save landing inside that
    // last step leaves the previous server's Id stamped, and the next stamp
    // reads the new address, sees a different Id and retires it then.
    const url = (await prisma.setting.findUnique({ where: { key: jellyfinSettingKey(slug, "Url") }, select: { value: true } }))?.value ?? "";
    if (url.trim() === "" || !sameServerUrl(url, probedUrl)) return;
    await prisma.setting.upsert({ where: { key }, create: { key, value: id }, update: { value: id } });
    return;
  }
  await prisma.$transaction(async (tx) => {
    // The address may have moved while the read was in flight: then this Id is
    // the previous server's, and the save already settled the stamp.
    const url = await lockJellyfinUrlInTx(tx, slug);
    if (url.trim() === "" || !sameServerUrl(url, probedUrl)) return;
    const current = (await tx.setting.findUnique({ where: { key }, select: { value: true } }))?.value || null;
    if (current === id) return;
    if (current !== null) await recordJellyfinServerRetiredInTx(tx, slug, current);
    await tx.setting.upsert({ where: { key }, create: { key, value: id }, update: { value: id } });
  });
}

/**
 * Before a save that may move or remove Jellyfin slugs: for each slug whose
 * address changes (`next` a new address) or that is removed (`next` null), the
 * server Ids the save's transaction needs to tell whether the slug now reaches
 * another server (settleJellyfinAddressChangeInTx / retireRemovedJellyfinInTx,
 * guardrail 34e). Network reads stay outside the transaction. The old address
 * is read only when no Id is stamped for it. Never throws.
 */
export async function probeJellyfinAddressChanges(
  changes: ReadonlyArray<{ slug: string; next: string | null }>,
): Promise<Map<string, JellyfinAddressProbe>> {
  const out = new Map<string, JellyfinAddressProbe>();
  const probes = await mapLimit(changes, 4, async ({ slug, next }) => {
    try {
      const [urlRow, stampRow] = await Promise.all([
        prisma.setting.findUnique({ where: { key: jellyfinSettingKey(slug, "Url") }, select: { value: true } }),
        prisma.setting.findUnique({ where: { key: jellyfinSettingKey(slug, "ServerId") }, select: { value: true } }),
      ]);
      const from = urlRow?.value ?? "";
      const to = next ?? "";
      if (from.trim() === "") return null;
      if (next !== null && (to.trim() === "" || sameServerUrl(from, to))) return null;
      const [fromId, toId] = await Promise.all([
        stampRow?.value ? Promise.resolve(null) : getJellyfinServerId(from),
        next !== null ? getJellyfinServerId(to) : Promise.resolve(null),
      ]);
      return { slug, probe: { from, to, fromId, toId } };
    } catch {
      return null;
    }
  });
  for (const p of probes) if (p) out.set(p.slug, p.probe);
  return out;
}

export async function stampMediaServerIdentities(targets: {
  plexInstances: ReadonlyArray<{ slug: string }>;
  jellyfinInstances: ReadonlyArray<{ slug: string }>;
}): Promise<void> {
  const tasks = [
    ...targets.plexInstances.map((i) => () => stampPlex(i.slug)),
    ...targets.jellyfinInstances.map((i) => () => stampJellyfin(i.slug)),
  ];
  const results = await settleLimit(tasks, 4, (task) => task());
  for (const result of results) {
    if (result.status === "rejected") {
      console.warn("[sync] media server identity read failed:", result.reason instanceof Error ? result.reason.message : result.reason);
    }
  }
}
