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
// the slug can't write the old server's Id back over the new one, and a first
// stamp can't land after a removal deleted the slug.
//
// A NEW identity replacing a stored one at the SAME address is a replaced
// server (a reinstall, another box behind the same name): the plays recorded
// under the slug so far were the old server's, so the slug's never-watched
// coverage resets in the same write (guardrail 14d, resetInstanceCoverageInTx).
// A first stamp resets nothing: with no previous identity there is nothing
// to tell apart (an address change is the save's to judge).
import { prisma } from "./prisma";
import { resetInstanceCoverageInTx } from "./instance-coverage-reset";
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

async function stampPlex(slug: string): Promise<void> {
  const cfg = await getPlexConfig(slug);
  if (!cfg.url || !cfg.token) return;
  const probedUrl = cfg.url;
  const read = await getPlexMachineId(trimServerBase(probedUrl), cfg.token, PLEX_IDENTITY_TIMEOUT_MS);
  if (!isWatchLinkId(read)) return;
  const id = read;
  const key = plexSettingKey(slug, "MachineId");
  const stored = (await prisma.setting.findUnique({ where: { key }, select: { value: true } }))?.value || null;
  if (stored === id) return;
  await prisma.$transaction(async (tx) => {
    // The address may have moved while the read was in flight: then this id is
    // the previous server's, and the save already judged the move.
    const url = (await tx.setting.findUnique({ where: { key: plexSettingKey(slug, "ServerUrl") }, select: { value: true } }))?.value ?? "";
    if (url.trim() === "" || !sameServerUrl(url, probedUrl)) return;
    const current = (await tx.setting.findUnique({ where: { key }, select: { value: true } }))?.value || null;
    if (current === id) return;
    await tx.setting.upsert({ where: { key }, create: { key, value: id }, update: { value: id } });
    if (current !== null) await resetInstanceCoverageInTx(tx, "plex", slug);
  });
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
  // Every write — a first stamp too — happens under the address row's lock,
  // after re-reading the address: a save that moved the slug, or a removal that
  // deleted it, either committed first (the address no longer matches, or is
  // gone, and nothing is written) or waits for this commit (and then retires or
  // deletes what was written). An unlocked first stamp could land after a
  // removal and leave an orphan stamp for the next server under the slug.
  await prisma.$transaction(async (tx) => {
    // The address may have moved while the read was in flight: then this Id is
    // the previous server's, and the save already settled the stamp.
    const url = await lockJellyfinUrlInTx(tx, slug);
    if (url.trim() === "" || !sameServerUrl(url, probedUrl)) return;
    const current = (await tx.setting.findUnique({ where: { key }, select: { value: true } }))?.value || null;
    if (current === id) return;
    if (current !== null) await recordJellyfinServerRetiredInTx(tx, slug, current);
    await tx.setting.upsert({ where: { key }, create: { key, value: id }, update: { value: id } });
    if (current !== null) await resetInstanceCoverageInTx(tx, "jellyfin", slug);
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
      // A cleared address keeps its stamp, which the next address is judged by.
      if (from.trim() === "" && (next === null || !stampRow?.value)) return null;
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
