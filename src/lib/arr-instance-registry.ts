// Server-side registry of configured Radarr/Sonarr instances (multi-instance
// support). The connection config for each instance lives in Setting rows keyed
// by arrSettingKey (radarr<Slug>Url, …); THIS module holds the instance *list* +
// per-instance routing/access/display metadata, persisted as a JSON array in the
// Setting `arrRadarrInstances` / `arrSonarrInstances`.
//
// The default ("") and legacy 4K ("4k") instances are synthesized so existing
// deployments — which have radarr4kUrl set but no registry Setting yet — keep
// working with zero config change. Named instances (anime, …) are added via the
// admin settings UI (/api/admin/arr-instances), which writes the registry JSON
// built by buildArrInstanceRegistryWrite inside its own transaction.
//
// Impure (reads Setting) — the pure key derivation + routing predicate live in
// arr-instances.ts and are re-used here.

import { Prisma } from "@/generated/prisma";
import { prisma, type PrismaTxClient } from "./prisma";
import { warnOnChange, forgetWarnOnChange } from "./log-dedup";
import {
  type ArrInstanceConfig,
  type ArrService,
  type ArrAutoRoute,
  DEFAULT_ARR_INSTANCE,
  FOURK_ARR_INSTANCE,
  arrSettingKey,
  isValidInstanceSlug,
} from "./arr-instances";

const REGISTRY_KEY: Record<ArrService, string> = {
  radarr: "arrRadarrInstances",
  sonarr: "arrSonarrInstances",
};

// Serializes saves of one service's registry (the admin arr-instances POST).
// A transaction-scoped advisory lock rather than a row lock because the row may
// not exist yet: two first-ever saves would otherwise both read "no instances"
// and the second would overwrite the first's entry, orphaning its Setting rows.
// Literal ids — pg_advisory_xact_lock has no (int, bigint) overload, so a bound
// parameter would not resolve. The media registry uses 2101/3 and 2101/4.
const REGISTRY_SAVE_LOCK: Record<ArrService, Prisma.Sql> = {
  radarr: Prisma.sql`SELECT pg_advisory_xact_lock(2101, 1)`,
  sonarr: Prisma.sql`SELECT pg_advisory_xact_lock(2101, 2)`,
};

// The interactive-tx client of the EXTENDED prisma (the generated
// Prisma.TransactionClient is not assignable to it — see account-lifecycle.ts).
type TxClient = PrismaTxClient;
type RegistryTx = Pick<TxClient, "$executeRaw" | "setting">;

// The synthesized default instance — always present, open to any requester,
// honors the shared-library availability check, never auto-routed.
function defaultInstanceConfig(): ArrInstanceConfig {
  return {
    slug: DEFAULT_ARR_INSTANCE,
    name: "Default",
    restricted: false,
    serverAll: false,
    skipLibraryCheck: false,
    autoRoute: null,
  };
}

// The synthesized legacy 4K instance. `restricted` is informational — 4K access
// is decided by the REQUEST_4K*/AUTO_APPROVE_4K* permission bits (see
// canRequestInstance), not the registry — but skipLibraryCheck=true preserves the
// legacy behavior where a 4K request is NOT suppressed by a shared-library hit.
function legacyFourKConfig(): ArrInstanceConfig {
  return {
    slug: FOURK_ARR_INSTANCE,
    name: "4K",
    restricted: true,
    serverAll: false,
    skipLibraryCheck: true,
    autoRoute: null,
  };
}

// An auto-route rule is checked on every routing decision and persisted as
// written, so its lists are bounded on read AND write (both go through here):
// TMDB genre ids are positive integers, and an original language is a short
// code ("ja", "zh") — a BCP 47 tag is at most 35 characters.
export const MAX_AUTO_ROUTE_ITEMS = 50;
const MAX_LANGUAGE_CODE_LEN = 35;

function boundedList<T>(v: unknown, keep: (x: unknown) => x is T): T[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = new Set<T>();
  for (const x of v) {
    if (out.size >= MAX_AUTO_ROUTE_ITEMS) break;
    if (keep(x)) out.add(x);
  }
  return [...out];
}

const isGenreId = (g: unknown): g is number => typeof g === "number" && Number.isSafeInteger(g) && g > 0;
const isLanguageCode = (l: unknown): l is string => typeof l === "string" && l.length > 0 && l.length <= MAX_LANGUAGE_CODE_LEN;

// Coerce one untrusted registry entry into a well-formed ArrInstanceConfig, or
// null to drop it. Defensive against a hand-edited / older-shape JSON blob.
function normalizeEntry(raw: unknown): ArrInstanceConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const slug = typeof o.slug === "string" ? o.slug : "";
  // The default ("") and legacy 4K ("4k") instances are synthesized separately and
  // must never come from the registry: a registry "4k" entry would shadow the
  // synthesized legacyFourKConfig() (flipping skipLibraryCheck, making it autoRoute-
  // eligible). Access is still governed by the 4K permission bits regardless, so this
  // is a robustness gate, not a security one.
  if (slug === DEFAULT_ARR_INSTANCE || slug === FOURK_ARR_INSTANCE || !isValidInstanceSlug(slug)) return null;
  let autoRoute: ArrAutoRoute | null = null;
  if (o.autoRoute && typeof o.autoRoute === "object") {
    const r = o.autoRoute as Record<string, unknown>;
    autoRoute = {
      animeOnly: r.animeOnly === true,
      genreIds: boundedList(r.genreIds, isGenreId),
      originalLanguages: boundedList(r.originalLanguages, isLanguageCode),
    };
  }
  return {
    slug,
    // Trimmed + bounded on READ too: rows written before the write-side cap can
    // carry an untrimmed or oversized name, and this label lands on buttons and chips.
    name: typeof o.name === "string" && o.name.trim() ? o.name.trim().slice(0, 100) : slug,
    restricted: o.restricted === true,
    serverAll: o.serverAll === true,
    skipLibraryCheck: o.skipLibraryCheck === true,
    autoRoute,
  };
}

// Warn rather than silently coerce: an empty list here invisibly disables
// every named instance (webhook secret discrimination 401s, auto-routing
// stops, sync fan-out skips) with nothing in the logs to explain it. The
// registry is read on many request paths, so a corrupt row is one unchanged
// condition, logged once until it changes (guardrail 7b).
function warnCorruptRegistry(service: ArrService, why: "not a JSON array" | "unparseable JSON"): void {
  warnOnChange(
    `arr-registry-corrupt:${service}`,
    why,
    `[arr] instance registry ${REGISTRY_KEY[service]} is corrupted (${why}); treating as no named instances`,
  );
}

// `readable: false` marks a registry Setting that is present but not a JSON
// array: the named list is UNKNOWN, never empty, for a caller that deletes
// from it (the sync orchestrator's de-registered sweep). A missing or blank
// Setting is a legitimate empty list.
function parseRegistry(service: ArrService, value: string | null | undefined): { instances: ArrInstanceConfig[]; readable: boolean } {
  if (!value) {
    forgetWarnOnChange(`arr-registry-corrupt:${service}`);
    return { instances: [], readable: true };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    warnCorruptRegistry(service, "unparseable JSON");
    return { instances: [], readable: false };
  }
  if (!Array.isArray(parsed)) {
    warnCorruptRegistry(service, "not a JSON array");
    return { instances: [], readable: false };
  }
  forgetWarnOnChange(`arr-registry-corrupt:${service}`);
  return { instances: normalizeRegistryEntries(service, parsed), readable: true };
}

function parseRegistryValue(service: ArrService, value: string | null | undefined): ArrInstanceConfig[] {
  return parseRegistry(service, value).instances;
}

function normalizeRegistryEntries(service: ArrService, parsed: readonly unknown[]): ArrInstanceConfig[] {
  const out: ArrInstanceConfig[] = [];
  const seen = new Set<string>([DEFAULT_ARR_INSTANCE]);
  const dropped: string[] = [];
  for (const entry of parsed) {
    const norm = normalizeEntry(entry);
    if (norm && !seen.has(norm.slug)) {
      out.push(norm);
      seen.add(norm.slug);
    } else if (!norm) {
      const slug = entry && typeof entry === "object" ? (entry as { slug?: unknown }).slug : undefined;
      // A NAMED-looking slug the current rules refuse (e.g. "external", whose
      // Url key is the default instance's ExternalUrl). It stops working
      // silently otherwise; once per change, not per read (guardrail 7b).
      if (typeof slug === "string" && slug !== DEFAULT_ARR_INSTANCE && slug !== FOURK_ARR_INSTANCE) dropped.push(slug);
    }
  }
  const warnKey = `arr-registry-dropped:${service}`;
  if (dropped.length > 0) {
    const list = dropped.map((d) => JSON.stringify(d.slice(0, 40))).join(", ");
    warnOnChange(warnKey, list, `[arr] instance registry ${REGISTRY_KEY[service]} has entries with an invalid or reserved slug (${list}); they are ignored — remove them and re-add the instance under another slug`);
  } else {
    forgetWarnOnChange(warnKey);
  }
  return out;
}

async function readRegistryChecked(service: ArrService): Promise<{ instances: ArrInstanceConfig[]; readable: boolean }> {
  const row = await prisma.setting.findUnique({ where: { key: REGISTRY_KEY[service] } });
  return parseRegistry(service, row?.value);
}

// The registry as a SAVE must see it: inside the caller's transaction, after
// the per-service save lock, so the diff a save computes ("which named slugs did
// this list drop") is against the list no other save can change before this
// one commits. Read before the lock, a save that landed in between (an instance
// added in another tab) was overwritten without ever being "removed", so its
// Setting rows — the encrypted API key included — were never cleaned up.
// Named entries only (the built-ins are synthesized, never stored).
export async function readArrInstanceRegistryForSave(tx: RegistryTx, service: ArrService): Promise<ArrInstanceConfig[]> {
  await tx.$executeRaw(REGISTRY_SAVE_LOCK[service]);
  const row = await tx.setting.findUnique({ where: { key: REGISTRY_KEY[service] } });
  return parseRegistryValue(service, row?.value);
}

// Serializes the check below across the two services' saves, which otherwise
// hold different locks (2101/1 and 2101/2).
const GRANT_REVOKE_LOCK = Prisma.sql`SELECT pg_advisory_xact_lock(2101, 5)`;

// Of the named slugs a save just removed from `removedFrom`, the ones the OTHER
// service does not register either — the slugs whose per-user grants
// (User.instanceGrants, one entry per slug for both services) no instance is
// left to answer. Call it AFTER the caller's own registry write, in the same
// transaction: under the lock, when Radarr "anime" and Sonarr "anime" are
// removed at the same moment, the save that gets here second reads the first
// one's committed registry and reports the slug, where each would otherwise
// see the other's instance still registered and both would keep the grants.
export async function slugsRegisteredNowhereInTx(tx: RegistryTx, removedFrom: ArrService, removed: readonly string[]): Promise<string[]> {
  if (removed.length === 0) return [];
  await tx.$executeRaw(GRANT_REVOKE_LOCK);
  const other: ArrService = removedFrom === "radarr" ? "sonarr" : "radarr";
  const row = await tx.setting.findUnique({ where: { key: REGISTRY_KEY[other] } });
  const kept = new Set(parseRegistryValue(other, row?.value).map((i) => i.slug));
  return removed.filter((slug) => !kept.has(slug));
}

// Every NAMED slug either service registers, for a writer of
// User.instanceGrants: read under the same lock as the check above, so a
// removal's revoke and a grant write never interleave — the write either
// commits first and is revoked with the rest, or reads the registry the
// removal committed.
export async function arrSlugsForGrantWriteInTx(tx: RegistryTx): Promise<Set<string>> {
  await tx.$executeRaw(GRANT_REVOKE_LOCK);
  const radarr = await tx.setting.findUnique({ where: { key: REGISTRY_KEY.radarr } });
  const sonarr = await tx.setting.findUnique({ where: { key: REGISTRY_KEY.sonarr } });
  return new Set([...parseRegistryValue("radarr", radarr?.value), ...parseRegistryValue("sonarr", sonarr?.value)].map((i) => i.slug));
}

// The slugs (of `slugs`) whose connection is configured — url + apiKey BOTH
// non-empty — read with ONE Setting query over every slug's two keys. Every
// configured-ness probe in this module funnels through here so the per-request
// cost is a fixed two round-trips (registry + this), not 2 + N: the old shape
// issued one findMany per instance and re-probed the 4K keys on every call.
async function readConfiguredSlugs(service: ArrService, slugs: readonly string[]): Promise<Set<string>> {
  if (slugs.length === 0) return new Set();
  const keys = slugs.flatMap((slug) => [arrSettingKey(service, slug, "Url"), arrSettingKey(service, slug, "ApiKey")]);
  const rows = await prisma.setting.findMany({ where: { key: { in: keys } } });
  const map = new Map(rows.map((r) => [r.key, r.value]));
  const out = new Set<string>();
  for (const slug of slugs) {
    // Presence of the row is not enough — a blanked value is "unconfigured".
    if (map.get(arrSettingKey(service, slug, "Url")) && map.get(arrSettingKey(service, slug, "ApiKey"))) out.add(slug);
  }
  return out;
}

// Whether an instance's connection is configured (url + apiKey both present).
export async function isInstanceConfigured(service: ArrService, slug: string): Promise<boolean> {
  return (await readConfiguredSlugs(service, [slug])).has(slug);
}

// The registry list + which of its instances are configured, in exactly two
// queries: the registry row, then one findMany over the default, legacy 4K and
// every registry slug's connection keys. The 4K probe rides on the same query —
// normalizeEntry rejects a registry "4k" entry, so it is never registry-backed
// and always has to be probed.
//
// Exported for a caller that needs BOTH views of one read — the request route
// resolves an explicit slug against the FULL list (an unregistered slug and a
// registered-but-unconfigured one are different 400s) and auto-routes over the
// configured subset; calling getArrInstances + getSyncableArrInstances +
// isInstanceConfigured for that paid the registry read twice and probed the
// chosen slug a third time.
export async function getArrInstancesWithConfigured(
  service: ArrService,
): Promise<{ all: ArrInstanceConfig[]; configured: ReadonlySet<string>; registryReadable: boolean }> {
  const { instances: registry, readable: registryReadable } = await readRegistryChecked(service);
  const configured = await readConfiguredSlugs(service, [
    DEFAULT_ARR_INSTANCE,
    FOURK_ARR_INSTANCE,
    ...registry.map((i) => i.slug),
  ]);
  const all: ArrInstanceConfig[] = [defaultInstanceConfig()];
  if (configured.has(FOURK_ARR_INSTANCE)) all.push(legacyFourKConfig());
  all.push(...registry);
  return { all, configured, registryReadable };
}

// All registered instances for a service, default first, then registry entries in
// admin order. The legacy 4K instance is synthesized (after the default) when it's
// configured but absent from the registry JSON — the back-compat path for installs
// that had a 4K instance before the registry existed.
export async function getArrInstances(service: ArrService): Promise<ArrInstanceConfig[]> {
  return (await getArrInstancesWithConfigured(service)).all;
}

// getArrInstances plus whether the registry Setting could be read. Only for a
// caller that deletes from the REGISTERED set: with `readable` false the named
// list is unknown (a corrupt Setting), so no named instance may be treated as
// de-registered. Every other reader keeps getArrInstances.
export async function getArrInstancesChecked(service: ArrService): Promise<{ instances: ArrInstanceConfig[]; readable: boolean }> {
  const { all, registryReadable } = await getArrInstancesWithConfigured(service);
  return { instances: all, readable: registryReadable };
}

// Only the instances whose connection is actually configured — the set the sync
// orchestrator fans out over. Always includes the default if configured.
export async function getSyncableArrInstances(service: ArrService): Promise<ArrInstanceConfig[]> {
  const { all, configured } = await getArrInstancesWithConfigured(service);
  return all.filter((i) => configured.has(i.slug));
}

// The Setting row a registry save writes: validated, de-duped, serialized.
// The default ("") is never stored (it's synthesized).
//
// PURE, and exported, so a caller that must write the registry INSIDE its own
// transaction (the admin arr-instances route, whose registry save and removal
// cleanup have to commit together) can hand the row to its own tx client without
// re-implementing — or drifting from — this normalization. Mirrors
// buildMediaInstanceRegistryWrite.
export function buildArrInstanceRegistryWrite(
  service: ArrService,
  entries: ArrInstanceConfig[],
): { key: string; value: string } {
  const seen = new Set<string>([DEFAULT_ARR_INSTANCE]);
  const clean: ArrInstanceConfig[] = [];
  for (const e of entries) {
    if (!e || typeof e.slug !== "string") continue;
    if (e.slug === DEFAULT_ARR_INSTANCE || !isValidInstanceSlug(e.slug) || seen.has(e.slug)) continue;
    const norm = normalizeEntry(e);
    if (norm) {
      clean.push(norm);
      seen.add(norm.slug);
    }
  }
  return { key: REGISTRY_KEY[service], value: JSON.stringify(clean) };
}
