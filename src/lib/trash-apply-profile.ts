// Quality profiles → Radarr/Sonarr: each TRaSH profile becomes a full profile
// body (the arr's schema, TRaSH's quality ranking, custom-format scores, the
// language), its missing custom formats applied first.
import { prisma } from "./prisma";
import type { ArrCfg, ArrVariant } from "./arr";
import { v, type Infer } from "./validate";
import { applyCustomFormats } from "./trash-apply-cf";
import {
  arrRead,
  checkedWhole,
  formatArrError,
  indexRemote,
  isRecord,
  NamedIdListSchema,
  recordAllFailed,
  recordApplies,
  RemoteCfListSchema,
  resolveCfg,
  resolveRemoteId,
  storedPayload,
  toArrInstance,
  upsertRemote,
  type ApplyOutcome,
  type RemoteCf,
} from "./trash-apply-common";
import { buildProfileItems, SchemaQualityItemsSchema, type ProfileQualityItem, type SchemaQualityItem } from "./trash-profile-items";
import {
  cfMissingFromProfileWarning,
  cfNotInCatalogWarning,
  moreWarnings,
  QUALITY_PROFILES_UNREADABLE,
  STORED_PAYLOAD_INVALID,
} from "./trash-sync-text";
import { isCustomFormatGroupPayload, isCustomFormatPayload, isQualityProfilePayload, profileScoreSet } from "./trash-validators";
import type { ApplyOptions, ApplyResult, TrashCustomFormatGroup, TrashQualityProfile } from "./trash-types";
import type { TrashService, TrashSpec } from "@/generated/prisma";

interface RemoteFormatItem {
  format: number;
  name: string;
  score: number;
}

type Language = { id: number; name: string };

// The arr's quality profiles: each one's current scores are kept for the
// custom formats a TRaSH profile doesn't manage. `formatItems` stays unknown
// here and is read leniently (currentFormatScores), so an odd entry costs that
// entry's score, never the prefetch.
const RemoteProfileListSchema = v.array(v.object({
  id: v.int(),
  name: v.string(),
  formatItems: v.optional(v.unknown()),
}));
type RemoteProfile = Infer<typeof RemoteProfileListSchema>[number];

// format id → the score the profile holds for it on the arr now.
function currentFormatScores(profile: RemoteProfile | undefined): Map<number, number> {
  const out = new Map<number, number>();
  if (!profile || !Array.isArray(profile.formatItems)) return out;
  for (const item of profile.formatItems) {
    if (!isRecord(item)) continue;
    const { format, score } = item;
    if (typeof format === "number" && Number.isSafeInteger(format) && typeof score === "number" && Number.isFinite(score)) {
      out.set(format, score);
    }
  }
  return out;
}

// At most this many warning lines per profile; the rest are counted.
const MAX_PROFILE_WARNINGS = 10;

// The CF-Groups applied on this instance, their stored payloads validated:
// `applied` the enabled ones, `paused` the ones the admin stopped managing. A
// group lists the profiles it belongs to in quality_profiles.include (profile
// name → profile trash_id); its custom formats score in those profiles though
// the profile's own formatItems never names them (TRaSH's "Unwanted Formats":
// BR-DISK, LQ, 3D, …).
interface InstanceGroups {
  applied: TrashCustomFormatGroup[];
  paused: TrashCustomFormatGroup[];
}

async function readAppliedGroups(service: TrashService, arrInstance: string): Promise<InstanceGroups> {
  const applications = await prisma.trashApplication.findMany({
    where: {
      arrInstance,
      appliedAt: { not: null },
      trashSpec: { service, kind: "CUSTOM_FORMAT_GROUP" },
    },
    include: { trashSpec: true },
  });
  const out: InstanceGroups = { applied: [], paused: [] };
  for (const a of applications) {
    const payload = storedPayload(a.trashSpec, isCustomFormatGroupPayload);
    if (payload) (a.enabled ? out.applied : out.paused).push(payload);
  }
  return out;
}

// The custom formats Summonarr manages on this instance (an enabled
// application with a stored remote id): trash_id, the stored id and the names
// (the spec's and the last pushed) that re-check it against the live list.
interface ManagedCf {
  trashId: string;
  remoteId: number;
  name: string;
  remoteName: string | null;
}

async function readManagedCfs(service: TrashService, arrInstance: string): Promise<ManagedCf[]> {
  const applications = await prisma.trashApplication.findMany({
    where: {
      arrInstance,
      enabled: true,
      remoteId: { not: null },
      trashSpec: { service, kind: "CUSTOM_FORMAT" },
    },
    include: { trashSpec: true },
  });
  const out: ManagedCf[] = [];
  for (const a of applications) {
    if (a.remoteId != null) out.push({ trashId: a.trashSpec.trashId, remoteId: a.remoteId, name: a.trashSpec.name, remoteName: a.remoteName });
  }
  return out;
}

// The live ids of custom formats Summonarr manages on this instance that this
// profile's TRaSH set no longer scores (dropped from the profile upstream, or
// a member of a group that is no longer applied): their old TRaSH score is
// reset to 0 rather than kept for ever. A member of a PAUSED group keeps its
// score, like a paused custom format (resolveCfMapping's `disabled`), and an
// admin's own CF (no application) is never touched.
function retiredRemoteIds(
  managedCfs: readonly ManagedCf[],
  referenced: ReadonlySet<string>,
  keepAsIs: ReadonlySet<string>,
  remoteCfs: readonly RemoteCf[],
): Set<number> {
  const out = new Set<number>();
  if (managedCfs.length === 0) return out;
  const live = indexRemote(remoteCfs);
  for (const m of managedCfs) {
    if (referenced.has(m.trashId) || keepAsIs.has(m.trashId)) continue;
    const liveId = resolveRemoteId(m.remoteId, m.name, live.nameById, live.idByName, m.remoteName);
    if (liveId != null && live.nameById.has(liveId)) out.add(liveId);
  }
  return out;
}

// The member trash_ids of every applied group that includes this profile.
// The group apply pushes every member (required or not) but a paused one, and
// resolveCfMapping drops the paused ones from the profile's managed set.
function groupTrashIdsFor(profileTrashId: string, groups: readonly TrashCustomFormatGroup[]): Set<string> {
  const out = new Set<string>();
  for (const g of groups) {
    const include = g.quality_profiles?.include;
    if (!isRecord(include)) continue;
    if (!Object.values(include).some((tid) => tid === profileTrashId)) continue;
    for (const m of g.custom_formats) out.add(m.trash_id);
  }
  return out;
}

// Remote Radarr/Sonarr state a profile body is built from, read once per batch
// by applyQualityProfiles and shared by every profile in it.
interface ProfileBuildRemotes {
  schema: Record<string, unknown>;
  schemaItems: SchemaQualityItem[];
  remoteLanguages: Language[];
  remoteCfs: RemoteCf[];
}

// The profile schema keeps every key the arr sent (it is the base of the body);
// its quality items are checked in place, for the same reason.
async function readProfileSchema(cfg: ArrCfg): Promise<Pick<ProfileBuildRemotes, "schema" | "schemaItems">> {
  const path = "/api/v3/qualityprofile/schema";
  const schema = await arrRead(cfg, path, v.record(v.unknown()));
  return { schema, schemaItems: checkedWhole(SchemaQualityItemsSchema, schema.items ?? [], `${path} items`) };
}

// Best-effort: without the arr's list, the language falls back to the pseudo-ids below.
function readLanguages(cfg: ArrCfg): Promise<Language[]> {
  return arrRead(cfg, "/api/v3/language", NamedIdListSchema).catch(() => [] as Language[]);
}

async function readProfileRemotes(cfg: ArrCfg): Promise<ProfileBuildRemotes> {
  const [profileSchema, remoteLanguages, remoteCfs] = await Promise.all([
    readProfileSchema(cfg),
    readLanguages(cfg),
    arrRead(cfg, "/api/v3/customformat", RemoteCfListSchema),
  ]);
  return { ...profileSchema, remoteLanguages, remoteCfs };
}

// How the custom formats a profile references map to this instance's ids.
interface CfMapping {
  // trash_id → the live remote id.
  appliedByTrashId: Map<string, number>;
  // Every referenced spec that exists, for its scores.
  specByTrashId: Map<string, TrashSpec>;
  // Specs with no live CF on the instance that an enabled (or absent)
  // application lets the profile apply first.
  toCascade: TrashSpec[];
  // Referenced trash_ids whose application on this instance is disabled.
  disabled: Set<string>;
}

// Resolves referenced CFs to remoteIds for THIS instance. Each Radarr/Sonarr instance assigns
// its own customformat ids, so a profile must map against that instance's applications — mixing in
// another instance's remoteIds would point the profile at the wrong (or non-existent) CFs.
// The live CF list comes BEFORE any stored remoteId is trusted. An arr reset or
// a CF deleted and recreated outside Summonarr leaves a stored id naming
// nothing, or an unrelated CF: scoring by it would give the real CF 0 and the
// unrelated one this CF's score. resolveRemoteId re-checks each id by name; an
// id the live list doesn't carry counts as unapplied and joins the cascade.
// A DISABLED application is the admin's "stop managing this": its live CF is
// still scored, but a profile never pushes it.
async function resolveCfMapping(
  service: TrashService,
  arrInstance: string,
  referenced: ReadonlySet<string>,
  remoteCfs: readonly RemoteCf[],
): Promise<CfMapping> {
  const mapping: CfMapping = { appliedByTrashId: new Map(), specByTrashId: new Map(), toCascade: [], disabled: new Set() };
  if (referenced.size === 0) return mapping;
  const live = indexRemote(remoteCfs);
  const applications = await prisma.trashApplication.findMany({
    where: {
      arrInstance,
      trashSpec: { service, kind: "CUSTOM_FORMAT", trashId: { in: [...referenced] } },
    },
    include: { trashSpec: true },
  });
  // trash_ids an application already decides: applied live, stale, or disabled.
  const decided = new Set<string>();
  for (const a of applications) {
    const trashId = a.trashSpec.trashId;
    mapping.specByTrashId.set(trashId, a.trashSpec);
    if (!a.enabled) mapping.disabled.add(trashId);
    const liveId = a.remoteId == null ? null : resolveRemoteId(a.remoteId, a.trashSpec.name, live.nameById, live.idByName, a.remoteName);
    if (liveId != null && live.nameById.has(liveId)) {
      mapping.appliedByTrashId.set(trashId, liveId);
      decided.add(trashId);
    } else if (!a.enabled) {
      decided.add(trashId);
    } else if (a.remoteId != null) {
      mapping.toCascade.push(a.trashSpec);
      decided.add(trashId);
    }
  }
  // Every referenced CF spec that exists is now in memory: a referenced trashId
  // either rode along on the application read above or is read here. The
  // cascade writes TrashApplication rows and the arr, never TrashSpec.payload,
  // so these rows stay current for the scores.
  const undecided = [...referenced].filter((id) => !decided.has(id));
  if (undecided.length > 0) {
    const missing = await prisma.trashSpec.findMany({
      where: { service, kind: "CUSTOM_FORMAT", trashId: { in: undecided } },
    });
    for (const s of missing) {
      mapping.specByTrashId.set(s.trashId, s);
      mapping.toCascade.push(s);
    }
  }
  return mapping;
}

// Applies the CFs the profile needs but the instance lacks. `applied` is true
// when any landed; `failed` names each one that did not, with its error.
async function cascadeMissingCfs(
  service: TrashService,
  variant: ArrVariant,
  mapping: CfMapping,
  opts: ApplyOptions,
): Promise<{ applied: boolean; failed: string[] }> {
  if (mapping.toCascade.length === 0) return { applied: false, failed: [] };
  const results = await applyCustomFormats(service, mapping.toCascade.map((s) => s.id), variant, opts);
  let applied = false;
  const failed: string[] = [];
  for (const r of results) {
    if (r.ok && r.remoteId != null) {
      mapping.appliedByTrashId.set(r.trashId, r.remoteId);
      applied = true;
    } else if (!r.ok) {
      failed.push(`${r.name}: ${r.error ?? "not applied"}`);
    }
  }
  return { applied, failed };
}

// The profile's warning lines: each cascaded CF that failed, then the
// trash_ids the catalog doesn't carry, capped with a count of the rest.
function profileWarnings(failed: readonly string[], notInCatalog: readonly string[]): string[] {
  const lines = [
    ...failed.map((f) => cfMissingFromProfileWarning(f)),
    ...notInCatalog.map((id) => cfNotInCatalogWarning(id)),
  ];
  if (lines.length <= MAX_PROFILE_WARNINGS) return lines;
  return [...lines.slice(0, MAX_PROFILE_WARNINGS), moreWarnings(lines.length - MAX_PROFILE_WARNINGS)];
}

// Some CFs in Arr embed a trash_id field in their spec metadata — use it to map remote CFs we didn't apply ourselves
function mapEmbeddedTrashIds(remoteCfs: readonly RemoteCf[], appliedByTrashId: Map<string, number>): void {
  for (const cf of remoteCfs) {
    if (!Array.isArray(cf.specifications)) continue;
    for (const spec of cf.specifications) {
      if (!isRecord(spec) || !Array.isArray(spec.fields)) continue;
      for (const field of spec.fields) {
        if (isRecord(field) && field.name === "trash_id" && typeof field.value === "string" && !appliedByTrashId.has(field.value)) {
          appliedByTrashId.set(field.value, cf.id);
        }
      }
    }
  }
}

function ownScore(scores: Record<string, number> | undefined, key: string): number | undefined {
  return scores && Object.hasOwn(scores, key) ? scores[key] : undefined;
}

// A CF's TRaSH score for the profile's score set, else its default, else 0.
function cfScore(spec: TrashSpec | undefined, scoreSet: string): number {
  const scores = spec ? storedPayload(spec, isCustomFormatPayload)?.trash_scores : undefined;
  return ownScore(scores, scoreSet) ?? ownScore(scores, "default") ?? 0;
}

// One formatItems entry per remote CF (the arr reads a missing one as unset).
// Only the CFs this profile's TRaSH set manages (scoreByTrashId) take a TRaSH
// score; a CF Summonarr manages that the set no longer scores (`retired`) is
// reset to 0; every other CF keeps the score the profile holds on the arr now
// (`currentScores`, 0 for a new profile), so an admin's own CF scores survive
// each sync. One reverse index over the managed trash_ids, built once the
// mapping is final, so each remote CF is a single lookup however many the arr
// sends (guardrail 5i). The first managed trash_id mapped to a remote id keeps
// it: stored applications, then the cascade, then trash_id fields.
function buildFormatItems(
  remoteCfs: readonly RemoteCf[],
  appliedByTrashId: Map<string, number>,
  scoreByTrashId: Map<string, number>,
  currentScores: Map<number, number>,
  retired: ReadonlySet<number>,
): RemoteFormatItem[] {
  const trashIdByRemoteId = new Map<number, string>();
  for (const [tid, rid] of appliedByTrashId) {
    if (scoreByTrashId.has(tid) && !trashIdByRemoteId.has(rid)) trashIdByRemoteId.set(rid, tid);
  }
  return remoteCfs.map((cf) => {
    const trashId = trashIdByRemoteId.get(cf.id);
    const managed = trashId === undefined ? undefined : scoreByTrashId.get(trashId);
    const kept = retired.has(cf.id) ? 0 : currentScores.get(cf.id);
    return { format: cf.id, name: cf.name, score: managed ?? kept ?? 0 };
  });
}

// Fallback ids (used only when GET /api/v3/language failed) must match
// Radarr's Language.cs pseudo-languages: Any = -1, Original = -2. Radarr
// stores and compares the id, not the name, so swapping them would silently
// save the OPPOSITE setting ("Any" turns the language filter off entirely).
export function resolveLanguage(wanted: string | null | undefined, remoteLanguages: readonly Language[]): Language | undefined {
  const want = (wanted ?? "").toLowerCase();
  const byName = (name: string) => remoteLanguages.find((l) => l.name.toLowerCase() === name);
  if (want === "original" || want === "") return byName("original") ?? { id: -2, name: "Original" };
  if (want === "any") return byName("any") ?? { id: -1, name: "Any" };
  return byName(want);
}

// The profile body: the arr's schema with TRaSH's values over it. The schema's
// own `id` is dropped so it never names the write's target.
function assembleProfileBody(
  schema: Record<string, unknown>,
  profile: TrashQualityProfile,
  parts: { items: ProfileQualityItem[]; cutoff: number | undefined; formatItems: RemoteFormatItem[]; language: Language | undefined },
): Record<string, unknown> {
  const body: Record<string, unknown> = { ...schema };
  delete body.id;
  body.name = profile.name;
  body.upgradeAllowed = profile.upgradeAllowed ?? true;
  body.minFormatScore = profile.minFormatScore ?? 0;
  body.cutoffFormatScore = profile.cutoffFormatScore ?? 0;
  if (profile.minUpgradeFormatScore != null) body.minUpgradeFormatScore = profile.minUpgradeFormatScore;
  body.items = parts.items;
  body.formatItems = parts.formatItems;
  if (parts.cutoff != null) body.cutoff = parts.cutoff;
  if (parts.language) body.language = parts.language;
  return body;
}

// What one profile body is built from beyond the profile itself.
interface ProfileContext {
  remotes: ProfileBuildRemotes;
  // The applied and paused CF-Groups on this instance (readAppliedGroups).
  groups: InstanceGroups;
  // The custom formats Summonarr manages on this instance (readManagedCfs).
  managedCfs: readonly ManagedCf[];
  // The scores the profile being written holds on the arr now.
  currentScores: Map<number, number>;
}

async function buildProfileBody(
  cfg: ArrCfg,
  service: TrashService,
  profile: TrashQualityProfile,
  variant: ArrVariant,
  ctx: ProfileContext,
  opts: ApplyOptions,
): Promise<{ body: Record<string, unknown>; warnings: string[] }> {
  const { remotes } = ctx;
  const own = new Set<string>(Object.values(profile.formatItems ?? {}));
  const fromGroups = groupTrashIdsFor(profile.trash_id, ctx.groups.applied);
  const referenced = new Set<string>([...own, ...fromGroups]);
  const mapping = await resolveCfMapping(service, toArrInstance(variant), referenced, remotes.remoteCfs);
  // The CF list read above is valid only while the dependency cascade created
  // nothing — a cascade-created CF must land in formatItems, so refetch in that
  // case. The refetch goes back into the shared batch state too: the cascade
  // CREATED custom formats upstream and the DB now records them as applied, so
  // the NEXT profile in the batch computes no cascade and takes the shared
  // list — which without the write-back is the pre-cascade snapshot missing
  // those very CFs. Their formatItems entries would be absent and
  // Radarr/Sonarr would read the scores as unset, silently dropping TRaSH's
  // (often large negative) scores for every profile after the first cascade.
  const cascade = await cascadeMissingCfs(service, variant, mapping, opts);
  if (cascade.applied && !opts.signal?.aborted) {
    remotes.remoteCfs = await arrRead(cfg, "/api/v3/customformat", RemoteCfListSchema);
  }
  mapEmbeddedTrashIds(remotes.remoteCfs, mapping.appliedByTrashId);

  const { items, idByName } = buildProfileItems(remotes.schemaItems, profile.items ?? []);
  const scoreSet = profileScoreSet(profile);
  const scoreByTrashId = new Map<string, number>();
  for (const trashId of referenced) {
    // A group-only CF the admin paused was not pushed by its group: the
    // profile leaves its score as it is, like any CF it doesn't manage.
    if (!own.has(trashId) && mapping.disabled.has(trashId)) continue;
    scoreByTrashId.set(trashId, cfScore(mapping.specByTrashId.get(trashId), scoreSet));
  }
  const notInCatalog = [...referenced].filter((id) => !mapping.specByTrashId.has(id));
  const body = assembleProfileBody(remotes.schema, profile, {
    items,
    cutoff: idByName.get(profile.cutoff ?? ""),
    formatItems: buildFormatItems(
      remotes.remoteCfs,
      mapping.appliedByTrashId,
      scoreByTrashId,
      ctx.currentScores,
      retiredRemoteIds(ctx.managedCfs, referenced, groupTrashIdsFor(profile.trash_id, ctx.groups.paused), remotes.remoteCfs),
    ),
    language: resolveLanguage(profile.language, remotes.remoteLanguages),
  });
  return { body, warnings: profileWarnings(cascade.failed, notInCatalog) };
}

type ProfileSpec = TrashSpec & { applications: Array<{ remoteId: number | null; remoteName: string | null }> };

// One profile's apply; null when the lock's signal stopped it before the write.
async function applyOneProfile(
  cfg: ArrCfg,
  service: TrashService,
  variant: ArrVariant,
  spec: ProfileSpec,
  remoteProfiles: ReturnType<typeof indexRemote<RemoteProfile>>,
  shared: ProfileBuildRemotes | undefined,
  groups: InstanceGroups,
  managedCfs: readonly ManagedCf[],
  opts: ApplyOptions,
): Promise<ApplyOutcome | null> {
  const profile = storedPayload(spec, isQualityProfilePayload);
  if (!profile) return { ok: false, error: STORED_PAYLOAD_INVALID };
  try {
    const remotes = shared ?? await readProfileRemotes(cfg);
    const applied = spec.applications[0];
    const remoteId = resolveRemoteId(
      applied?.remoteId, profile.name, remoteProfiles.nameById, remoteProfiles.idByName, applied?.remoteName,
    );
    const currentScores = currentFormatScores(remoteId ? remoteProfiles.byId.get(remoteId) : undefined);
    const { body, warnings } = await buildProfileBody(cfg, service, profile, variant, { remotes, groups, managedCfs, currentScores }, opts);
    // Never write a profile whose custom-format cascade was cut short.
    if (opts.signal?.aborted) return null;
    return {
      ok: true,
      remoteName: profile.name,
      ...(await upsertRemote(cfg, "/api/v3/qualityprofile", remoteId, body)),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  } catch (err) {
    return { ok: false, error: formatArrError(err) };
  }
}

// Builds each QUALITY_PROFILE body (resolving CF remoteIds + scores for the variant) and PUT/POSTs it to the instance.
export async function applyQualityProfiles(
  service: TrashService,
  specIds: string[],
  variant: ArrVariant = "hd",
  opts: ApplyOptions = {},
): Promise<ApplyResult[]> {
  const arrInstance = toArrInstance(variant);
  const cfg = await resolveCfg(service, variant);
  const specs = await prisma.trashSpec.findMany({
    where: { id: { in: specIds }, service, kind: "QUALITY_PROFILE" },
    include: { applications: { where: { arrInstance } } },
  });
  if (specs.length === 0) return [];

  let remoteProfiles: ReturnType<typeof indexRemote<RemoteProfile>>;
  try {
    remoteProfiles = indexRemote(await arrRead(cfg, "/api/v3/qualityprofile", RemoteProfileListSchema));
  } catch (err) {
    // Can't read existing quality profiles → a blind POST below would duplicate
    // them. Fail the whole batch instead of guessing, and log a warning.
    console.warn("[trash] failed to prefetch remote qualityprofile list:", err instanceof Error ? err.message : err);
    return recordAllFailed(specs, QUALITY_PROFILES_UNREADABLE, arrInstance);
  }

  // Read once per batch (AFTER the prefetch guard above, so the
  // prefetch-failure early return never pays these): schema, languages and the
  // CF list are instance-level state identical for every profile spec.
  // Best-effort — on failure each spec reads its own, and records its own error.
  const shared = await readProfileRemotes(cfg).catch(() => undefined);
  const groups = await readAppliedGroups(service, arrInstance);
  const managedCfs = await readManagedCfs(service, arrInstance);

  const entries: Array<{ spec: ProfileSpec; outcome: ApplyOutcome }> = [];
  for (const spec of specs) {
    if (opts.signal?.aborted) break;
    const outcome = await applyOneProfile(cfg, service, variant, spec, remoteProfiles, shared, groups, managedCfs, opts);
    if (outcome === null) break;
    entries.push({ spec, outcome });
  }
  return recordApplies(entries, arrInstance);
}
