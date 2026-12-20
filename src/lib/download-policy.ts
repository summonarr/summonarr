import { prisma, type PrismaTxClient } from "./prisma";
import { getJellyfinAllUsers, setJellyfinDownloadPolicy } from "./jellyfin";
import { getJellyfinConfig } from "./jellyfin-config";
import { normalizeEmail } from "./email-normalize";
import { type MediaInstanceKey, DEFAULT_MEDIA_INSTANCE, mediaInstanceLabel } from "./media-instances";
import { getSyncableMediaInstances, registeredSlugsForUpdateInTx } from "./media-instance-registry";
import { offboardJellyfinIdentities } from "./jellyfin-offboarding";
import { processSingleton } from "./process-singleton";
import { emailLinkAllowed } from "./play-history-identity";
import { BATCH_TX_TIMEOUT } from "./batch-write";

interface PolicySyncResult {
  source: string;
  upserted: number;
  enforced: number;
  errors: number;
}

// One instance's sync, plus what the offboarding pass (jellyfin-offboarding.ts)
// needs from it: whether the server gave an opinion at all (a failed or empty
// /Users fetch gives none). The identities it turned inactive are marked
// offboardPending by the same write that turns them inactive, so a throw later
// in the run (or a restart) can't lose one.
interface InstanceSyncOutcome {
  result: PolicySyncResult;
  noOpinion: boolean;
}

// Pure guard for the Jellyfin user reconcile (soft-delete of departed users).
// getJellyfinAllUsers only throws on a non-2xx, so a 200 with a truncated/
// subset list (reduced API-key elevation, transient quirk) would wrongly
// mass-deactivate everyone absent. The guard measures what the reconcile would
// actually DO: `absentCount` is the active rows of this instance whose user is
// missing from the fetch — exactly the rows the reconcile would turn inactive.
// Comparing the fetch's size with the active rows instead let a truncated list
// through whenever it was padded by users that are no deactivation's business:
// disabled users (they are already inactive rows, but count in the fetch) and
// brand-new users (no row yet). Safe only when the fetch is non-empty and the
// departures stay within PRUNE_MAX_SHRINK, or there is nothing active to lose.
// Exported for unit tests.
export const PRUNE_MAX_SHRINK = 2; // tolerate small genuine departures per run
export function isSafeToReconcileJellyfinUsers(fetchedCount: number, priorActiveCount: number, absentCount: number): boolean {
  return fetchedCount > 0 && (priorActiveCount === 0 || absentCount <= PRUNE_MAX_SHRINK);
}

// Escape hatch for the guard above. A genuinely shrinking server (3+ real
// departures in one window) trips the shrink refusal — and because the ONLY
// writer of `active: false` is the reconcile the refusal skips, the departed
// rows stayed active forever and the warn fired every run with no remediation
// path. A degraded fetch, by contrast, is transient noise. Split the two by
// persistence: once the SAME fetched user-id set has been refused
// RECONCILE_CONFIRM_RUNS consecutive runs AND first seen at least
// RECONCILE_CONFIRM_MIN_MS ago, accept it as the server's real state and
// reconcile anyway. Both, because runs alone measure nothing: the sync is
// triggered by the cron AND by an admin, so three runs can land minutes apart
// inside one degraded spell. In-memory per replica (the ledger idiom of
// guardrail 27) — a restart just restarts the count.
export const RECONCILE_CONFIRM_RUNS = 3;
export const RECONCILE_CONFIRM_MIN_MS = 3 * 60 * 60 * 1000;
// Process-wide (guardrail 27a): the orchestrator's sync and the standalone cron
// reach this from different route bundles, and per-chunk copies would split the
// count.
const refusedReconciles = processSingleton(
  "download-policy:refusedReconciles",
  () => new Map<MediaInstanceKey, { signature: string; runs: number; firstSeenAt: number }>(),
);

// The per-user write's transaction options. Its first statement waits on the
// registry row's lock, and a media-instances save holds that row for up to
// BATCH_TX_TIMEOUT (30 s). Under Prisma's defaults (2 s to get a connection,
// 5 s for the whole transaction) every changed user in that window failed
// with P2028. The timeout outlasts a save's hold with room for the writes; the
// wait for a connection matches resolveMediaServerUser's.
export const JELLYFIN_USER_WRITE_TX_OPTIONS = { maxWait: 10_000, timeout: BATCH_TX_TIMEOUT + 15_000 } as const;

// Whether a NAMED instance is still registered, read under the registry row's
// lock inside the caller's transaction (stillRegisteredInTx's rule in
// server-watch-history-data.ts). A removal writes that row first and soft-
// deletes the instance's MediaServerUser rows in the same transaction, so a
// write ordered after it here sees the slug gone instead of leaving an active
// row behind on a server that no longer exists (guardrails 28, 35). The default
// instance has no registry entry.
async function stillRegisteredInTx(tx: PrismaTxClient, instance: MediaInstanceKey): Promise<boolean> {
  if (instance === DEFAULT_MEDIA_INSTANCE) return true;
  return (await registeredSlugsForUpdateInTx(tx, "jellyfin")).has(instance);
}

/**
 * Fetches all users from each configured media server, upserts them into
 * MediaServerUser, and re-enforces any download restrictions set in Summonarr.
 *
 * Plex is intentionally not enforced — the Plex sharing API does not expose a
 * working remote toggle for `allowSync`. Plex users are still upserted by the
 * library/account sync paths so they appear in the admin Users page; download
 * permissions on Plex must be managed in Plex itself.
 *
 * - New Jellyfin users (downloadsEnabled IS NULL): seeded from the server's current value.
 * - Known users with downloadsEnabled = false: policy is pushed to the server even
 *   if someone re-enabled it directly in Jellyfin.
 * - Admins (isServerAdmin = true) are never touched by enforcement.
 * - A user removed from the server, or disabled on it, is marked inactive, and
 *   once that identity is gone from every configured server the Summonarr
 *   account it signs in as is signed out (jellyfin-offboarding.ts).
 */
// `signal` is the caller's lock (guardrail 41): a lost lock stops the pass
// between users and between instances, and skips the reconcile and the
// offboarding pass, which would otherwise mark users departed and sign
// accounts out on a run no lock covers any more. The pass RETURNS what it did,
// never throws.
export async function syncDownloadPolicies(signal?: AbortSignal): Promise<PolicySyncResult[]> {
  const results: PolicySyncResult[] = [];

  const [instances, autoDisableRow] = await Promise.all([
    getSyncableMediaInstances("jellyfin"),
    prisma.setting.findUnique({ where: { key: "downloadAutoDisableNew" } }),
  ]);

  // When true, new users that appear for the first time are seeded with
  // downloadsEnabled=false instead of inheriting the server's current value.
  // Users already in the DB with downloadsEnabled=true are never touched.
  const autoDisableNew = autoDisableRow?.value === "true";

  // Sequential, not fan-out: the instance count is admin-configured and small
  // (never library-scaled), so guardrail 31's bounded-concurrency concern
  // doesn't apply — a straightforward loop keeps this simple and avoids two
  // instances' full user-syncs interleaving their own internal work.
  const noOpinion: MediaInstanceKey[] = [];
  for (const instance of instances) {
    if (signal?.aborted) return results;
    const cfg = await getJellyfinConfig(instance.slug);
    if (!cfg.url || !cfg.apiKey) continue; // defensive; getSyncableMediaInstances already filters to configured ones
    try {
      const outcome = await syncJellyfinPolicies(instance.slug, cfg.url, cfg.apiKey, autoDisableNew, signal);
      results.push(outcome.result);
      if (outcome.noOpinion) noOpinion.push(instance.slug);
    } catch (err) {
      console.warn(`[download-policy] Jellyfin sync task failed for instance "${instance.slug}":`, err instanceof Error ? err.message : String(err));
      // Surface the task-level failure to the caller's error total so the cron
      // run is recorded as not-ok instead of silently reporting green.
      results.push({ source: mediaInstanceLabel("jellyfin", instance.slug), upserted: 0, enforced: 0, errors: 1 });
      // Whatever it wrote before throwing, this server's answer is not one the
      // offboarding pass can lean on this run.
      noOpinion.push(instance.slug);
    }
  }

  if (signal?.aborted) return results;

  // After EVERY instance has synced, so "gone from every configured server" is
  // judged on this run's rows (guardrail 35). Never throws out of the sync.
  try {
    const offboard = await offboardJellyfinIdentities({ noOpinion });
    if (offboard.errors > 0) {
      results.push({ source: "jellyfin-offboarding", upserted: 0, enforced: 0, errors: offboard.errors });
    }
  } catch (err) {
    console.warn("[download-policy] Jellyfin offboarding pass failed:", err instanceof Error ? err.message : String(err));
    results.push({ source: "jellyfin-offboarding", upserted: 0, enforced: 0, errors: 1 });
  }

  return results;
}

type JellyfinUser = Awaited<ReturnType<typeof getJellyfinAllUsers>>[number];
type ExistingJellyfinRow = {
  sourceUserId: string;
  username: string;
  email: string | null;
  isServerAdmin: boolean;
  userId: string | null;
  downloadsEnabled: boolean | null;
  active: boolean;
  manualUserLink: boolean;
};
type LinkCandidate = { id: string; email: string; mediaServer: string | null; jellyfinUserId: string | null; createdByDelegate: boolean };

// The Summonarr accounts a run's users may be attributed to, looked up by
// subject id and by email.
interface LinkIndex {
  byEmail: Map<string, LinkCandidate>;
  bySubject: Map<string, LinkCandidate>;
}

// Batch-load all existing records and all potentially-linked Summonarr accounts
// in two queries instead of 2×N individual lookups. Both sides of the join
// normalize before comparing so Jellyfin's raw email (which may differ in
// case from the local user's lowercase-stored email) still matches.
async function loadJellyfinSyncState(instance: MediaInstanceKey, users: readonly JellyfinUser[]): Promise<{ existingRows: ExistingJellyfinRow[]; links: LinkIndex }> {
  const [existingRows, linkedUsers] = await Promise.all([
    prisma.mediaServerUser.findMany({
      where: { source: "jellyfin", serverInstance: instance },
      select: { sourceUserId: true, username: true, email: true, isServerAdmin: true, userId: true, downloadsEnabled: true, active: true, manualUserLink: true },
    }),
    prisma.user.findMany({
      where: {
        OR: [
          // Jellyfin's user id is what sign-in pins to User.jellyfinUserId, so it
          // is the authoritative link. Email alone misses every Jellyfin account
          // with no email set on the server (Jellyfin doesn't require one) and
          // every Summonarr row carrying the synthetic jellyfin-<id>@jellyfin.local
          // login address — those users would never be attributed at all.
          { jellyfinUserId: { in: users.map((u) => u.id) } },
          { email: { in: users.flatMap((u) => (u.email ? [normalizeEmail(u.email)] : [])) } },
        ],
      },
      select: { id: true, email: true, mediaServer: true, jellyfinUserId: true, createdByDelegate: true },
    }),
  ]);
  return {
    existingRows,
    links: {
      byEmail: new Map(linkedUsers.map((u) => [u.email, u])),
      bySubject: new Map(linkedUsers.flatMap((u) => (u.jellyfinUserId ? [[u.jellyfinUserId, u] as const] : []))),
    },
  };
}

// Subject id first, email second. A subject match needs no mediaServer guard —
// jellyfinUserId is unique and only Jellyfin sign-in writes it, so there is no
// cross-provider collision to defend against (unlike an email match, which
// could be a Plex-pinned user who happens to share the address). The email
// match follows the poller's rule (emailLinkAllowed): never an account a
// MANAGE_USERS delegate created (guardrail 34d).
function resolveLinkedAccount(u: JellyfinUser, links: LinkIndex): string | null {
  const linkedBySub = links.bySubject.get(u.id) ?? null;
  if (linkedBySub) return linkedBySub.id;
  const linkedByEmail = u.email ? (links.byEmail.get(normalizeEmail(u.email)) ?? null) : null;
  return linkedByEmail && emailLinkAllowed(linkedByEmail, "jellyfin") ? linkedByEmail.id : null;
}

// Whether the upsert below would change nothing on an existing row — every
// tracked field already holds what this run would write. Then no write is made.
function jellyfinRowCurrent(
  existing: ExistingJellyfinRow,
  u: JellyfinUser,
  next: { active: boolean; userId: string | null },
): boolean {
  return existing.downloadsEnabled !== null
    && existing.username === u.name
    && (!u.email || existing.email === u.email)
    && existing.isServerAdmin === u.isAdmin
    && existing.active === next.active
    && (next.userId === null || existing.userId === next.userId);
}

// One server user: upsert its row (attribution, admin flag, active, the seeded
// download policy), mark a new departure as pending offboarding, and push a
// disabled download policy the server has drifted from.
async function syncJellyfinUser(
  ctx: { instance: MediaInstanceKey; baseUrl: string; apiKey: string; autoDisableNew: boolean; links: LinkIndex; result: PolicySyncResult },
  u: JellyfinUser,
  existing: ExistingJellyfinRow | null,
): Promise<"synced" | "removed"> {
  const { instance, result } = ctx;
  // An admin set this row's account binding by hand — automatic resolution
  // must not overwrite it on the next hourly run. This run-start read is only
  // the fast path: a pin can commit while the run is going, so the binding is
  // written by the conditional update below, never by the upsert.
  const userId = existing?.manualUserLink ? null : resolveLinkedAccount(u, ctx.links);

  // For new/unsynced users: auto-disable if the setting is on, otherwise seed from server.
  // For existing users with an explicit value: keep it (honors manual flips to true).
  const defaultForNew = ctx.autoDisableNew ? false : u.downloadsEnabled;
  const downloadsEnabled = existing?.downloadsEnabled ?? defaultForNew;
  // A user DISABLED on the server is as gone as a removed one: Jellyfin
  // refuses their sign-in, so the row is inactive like a departed user's
  // (guardrail 28 — soft, never deleted). Unlike a departure this is the
  // server's explicit answer, not an absence, so the shrink guard
  // doesn't apply. Re-enabling them on the server re-activates the row.
  const active = !u.isDisabled;
  // Newly inactive — an active row, or one seen for the first time already
  // disabled. A row that was already inactive was offboarded on that run.
  // Decided before the write below, from the row as this run first read it.
  const newlyInactive = !active && existing?.active !== false;

  if (!existing || !jellyfinRowCurrent(existing, u, { active, userId })) {
    // One transaction per changed row, under the registry row's lock: a server
    // removed while this run was going must not get an active row back (its
    // removal soft-deleted every row it had). Statements awaited in turn (23c).
    const written = await prisma.$transaction(async (tx) => {
      if (!(await stillRegisteredInTx(tx, instance))) return false;
      await tx.mediaServerUser.upsert({
        where: { source_serverInstance_sourceUserId: { source: "jellyfin", serverInstance: instance, sourceUserId: u.id } },
        create: {
          source: "jellyfin",
          serverInstance: instance,
          sourceUserId: u.id,
          username: u.name,
          email: u.email ?? null,
          isServerAdmin: u.isAdmin,
          downloadsEnabled,
          active,
          // Pending in the SAME write as the inactive flag (guardrail 6j): the
          // next run reads this row as already inactive and would never report
          // the departure again, so the mark must not be a separate step.
          offboardPending: newlyInactive,
          ...(userId ? { userId } : {}),
        },
        update: {
          username: u.name,
          ...(u.email ? { email: u.email } : {}),
          isServerAdmin: u.isAdmin,
          active, // re-activate a returning (or re-enabled) user
          // A new departure is pending. Nothing else touches the mark here: a
          // returning user is decided "still a member" by the offboarding pass,
          // which clears it.
          ...(newlyInactive ? { offboardPending: true } : {}),
          // Write server value only when we have no admin-set value yet (null).
          ...(existing === null || existing.downloadsEnabled === null ? { downloadsEnabled } : {}),
        },
      });
      // The automatic binding, written only while the row is still unpinned AT
      // WRITE TIME (guardrail 34): Postgres re-checks `manualUserLink = false`
      // against the latest committed row, so an admin's pin that landed after
      // this run read the rows is never overwritten. A row the upsert just
      // created already carries it.
      if (userId && existing && existing.userId !== userId) {
        await tx.mediaServerUser.updateMany({
          where: { source: "jellyfin", serverInstance: instance, sourceUserId: u.id, manualUserLink: false },
          data: { userId },
        });
      }
      return true;
    }, JELLYFIN_USER_WRITE_TX_OPTIONS);
    // The server was removed meanwhile: nothing written, nothing pushed.
    if (!written) return "removed";
  }
  result.upserted++;

  // Push only on DRIFT — u.downloadsEnabled is the server's CURRENT value
  // from the same /Users fetch this run already made (absent Policy coerces
  // to true, so only an explicit server-side false skips). Pushing when the
  // server already reports disabled was a no-op that still paid the 2-call
  // read-modify-write and re-opened its clobber window (the POST writes the
  // FULL policy object, so a concurrent Jellyfin-dashboard edit of any
  // field between our GET and POST is overwritten with the stale snapshot).
  if (!u.isAdmin && downloadsEnabled === false && u.downloadsEnabled !== false) {
    try {
      await setJellyfinDownloadPolicy(ctx.baseUrl, ctx.apiKey, u.id, false);
      result.enforced++;
    } catch (err) {
      console.warn(`[download-policy] Jellyfin enforce failed for ${u.name}:`, err instanceof Error ? err.message : String(err));
      result.errors++;
    }
  }
  return "synced";
}

// Whether this run may mark absent users inactive: the fetch looks complete, or
// the same shrunken set has now been seen RECONCILE_CONFIRM_RUNS runs in a row
// over at least RECONCILE_CONFIRM_MIN_MS.
function reconcileAllowed(
  instance: MediaInstanceKey,
  users: readonly JellyfinUser[],
  priorActiveCount: number,
  absentCount: number,
): boolean {
  if (isSafeToReconcileJellyfinUsers(users.length, priorActiveCount, absentCount)) {
    refusedReconciles.delete(instance);
    return true;
  }
  if (users.length === 0) return false;
  // Confirmation counter (see RECONCILE_CONFIRM_RUNS): a degraded fetch is
  // transient; a real mass departure repeats the IDENTICAL user-id set run
  // after run. Only the same signature accumulates — any variation resets,
  // first-seen time included.
  const signature = users.map((u) => u.id).sort().join(",");
  const prior = refusedReconciles.get(instance);
  const now = Date.now();
  const same = prior?.signature === signature;
  const runs = same ? prior.runs + 1 : 1;
  const firstSeenAt = same ? prior.firstSeenAt : now;
  if (runs >= RECONCILE_CONFIRM_RUNS && now - firstSeenAt >= RECONCILE_CONFIRM_MIN_MS) {
    console.warn(
      `[download-policy] Jellyfin user shrink for instance "${instance}" confirmed across ${runs} runs (fetched ${users.length}, ${absentCount} of ${priorActiveCount} active rows absent) — accepting it as the server's real state and reconciling`,
    );
    // The counter is cleared AFTER the reconcile write succeeds (guardrail
    // 27: ledger after the write it stands for) — clearing here would re-arm
    // the full countdown whenever the write itself throws.
    return true;
  }
  refusedReconciles.set(instance, { signature, runs, firstSeenAt });
  console.warn(
    `[download-policy] Skipping Jellyfin user reconcile for instance "${instance}": ${absentCount} of ${priorActiveCount} active users are missing from a fetch of ${users.length} — refusing to mass-deactivate on a possibly-degraded response (${runs}/${RECONCILE_CONFIRM_RUNS} identical observations)`,
  );
  return false;
}

// Mark users no longer on the Jellyfin server as inactive (soft-delete). We
// NEVER hard-delete a MediaServerUser — PlayHistory + ActiveSession FK it and
// play history must survive the user's removal (the live poller is the only
// writer; no backfill cron exists). isSafeToReconcileJellyfinUsers (above)
// guards against a degraded (truncated but 200) fetch mass-deactivating
// everyone absent.
async function reconcileDepartedJellyfinUsers(
  instance: MediaInstanceKey,
  users: readonly JellyfinUser[],
  existingRows: readonly ExistingJellyfinRow[],
): Promise<void> {
  const currentIds = users.map((u) => u.id);
  const fetched = new Set(currentIds);
  const activeRows = existingRows.filter((r) => r.active);
  // Exactly the rows the updateMany below would turn inactive.
  const absentCount = activeRows.filter((r) => !fetched.has(r.sourceUserId)).length;
  if (!reconcileAllowed(instance, users, activeRows.length, absentCount)) return;
  // Scoped by serverInstance — load-bearing (guardrail 28). Without this, a
  // user who exists only on a DIFFERENT Jellyfin server would look "absent"
  // from THIS instance's fetch and get incorrectly soft-deleted, destroying
  // their attribution to play history that survives on the other server.
  await prisma.mediaServerUser.updateMany({
    where: { source: "jellyfin", serverInstance: instance, sourceUserId: { notIn: currentIds }, active: true },
    // offboardPending rides the same statement (guardrail 6j): the departure is
    // durable the moment the row turns inactive, whatever happens to this run.
    data: { active: false, offboardPending: true },
  });
  // Only now is the confirmed-shrink observation consumed: a failed write
  // above keeps the counter, so the next hourly run reconciles immediately
  // instead of restarting the countdown behind a log line that already
  // claimed "reconciling".
  refusedReconciles.delete(instance);
}

async function syncJellyfinPolicies(
  instance: MediaInstanceKey,
  baseUrl: string,
  apiKey: string,
  autoDisableNew: boolean,
  signal?: AbortSignal,
): Promise<InstanceSyncOutcome> {
  const result: PolicySyncResult = { source: mediaInstanceLabel("jellyfin", instance), upserted: 0, enforced: 0, errors: 0 };

  let users: JellyfinUser[];
  try {
    users = await getJellyfinAllUsers(baseUrl, apiKey);
  } catch (err) {
    console.warn("[download-policy] Jellyfin user fetch failed:", err instanceof Error ? err.message : String(err));
    // Count the fetch failure so the cron run is recorded as not-ok rather than
    // reporting zero errors on a sync that never actually ran.
    result.errors++;
    return { result, noOpinion: true };
  }

  const { existingRows, links } = await loadJellyfinSyncState(instance, users);
  const existingMap = new Map(existingRows.map((r) => [r.sourceUserId, r]));
  const ctx = { instance, baseUrl, apiKey, autoDisableNew, links, result };
  for (const u of users) {
    // A lost lock stops the pass between users (guardrail 41): nothing more is
    // written, the reconcile is skipped, and the server counts as having given
    // no opinion this run. Each user's write is whole on its own, and the next
    // run picks up where this one stopped.
    if (signal?.aborted) return { result, noOpinion: true };
    try {
      // A server removed while the run was going stops its pass like a lost
      // lock: no more writes, no reconcile, and no opinion for offboarding.
      if ((await syncJellyfinUser(ctx, u, existingMap.get(u.id) ?? null)) === "removed") return { result, noOpinion: true };
    } catch (err) {
      console.warn(`[download-policy] Jellyfin upsert failed for ${u.name}:`, err instanceof Error ? err.message : String(err));
      result.errors++;
    }
  }

  if (signal?.aborted) return { result, noOpinion: true };
  await reconcileDepartedJellyfinUsers(instance, users, existingRows);
  return { result, noOpinion: users.length === 0 };
}

/**
 * What a single-user push did. "nothing-to-push" is a row with no policy to
 * send (a Plex row, a server admin, no stored policy, a row that is gone);
 * "not-configured" is a Jellyfin row whose own server has no URL or API key —
 * the stored policy never reached a server, so the caller must not report it
 * as applied.
 */
export type UserPolicyPush = "pushed" | "nothing-to-push" | "not-configured";

/**
 * Push a single user's download policy to their media server immediately.
 * Called by the per-user toggle API route. Jellyfin only — Plex is unsupported.
 */
export async function enforceUserDownloadPolicy(mediaServerUserId: string): Promise<UserPolicyPush> {
  const record = await prisma.mediaServerUser.findUnique({
    where: { id: mediaServerUserId },
    select: { source: true, serverInstance: true, sourceUserId: true, downloadsEnabled: true, isServerAdmin: true, username: true },
  });

  if (!record || record.isServerAdmin || record.downloadsEnabled === null) return "nothing-to-push";
  if (record.source !== "jellyfin") return "nothing-to-push";

  // Resolve THIS row's own server, not always the default — a toggle on a
  // named-instance user must push to that instance, never instance "".
  const { url, apiKey } = await getJellyfinConfig(record.serverInstance);
  if (!url || !apiKey) return "not-configured";
  await setJellyfinDownloadPolicy(url, apiKey, record.sourceUserId, record.downloadsEnabled);
  return "pushed";
}
