import { createHash } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { getPlexFriendEmails, getPlexMachineId, getPlexUser, PLEX_IDENTITY_TIMEOUT_MS, type PlexServerMembers } from "@/lib/plex";
import { normalizeEmail } from "@/lib/email-normalize";
import { getMediaInstances, type MediaInstanceConfig } from "@/lib/media-instance-registry";
import { getPlexConfig } from "@/lib/plex-config";
import { plexSettingKey, mediaInstanceLabel, type MediaInstanceKey } from "@/lib/media-instances";
import { processSingleton } from "@/lib/process-singleton";

// Per-replica cache of the Plex servers' shared-user allowlist, used to lock out
// users who have been un-shared from every server without waiting for their
// session to expire or their Plex token to be revoked.
//
// Multi-server: every registered Plex instance (getMediaInstances) contributes
// its own machineIdentifier-scoped friend set, cached independently per slug
// with the same TTL / retry-backoff / serve-stale / in-flight-coalescing
// mechanics the single-server version had. The returned Set is the UNION across
// instances — a plex.tv fetch per instance per replica per TTL window covers the
// membership check for every logged-in Plex user, and a session survives as long
// as ANY server still shares with the user (we don't know which server a session
// was signed in against — an accepted trade-off of the union).
//
// Fail-open by design: if no instance is configured or a cold instance's fetch
// fails, getCachedPlexAllowlist() returns null ("no opinion") and
// the caller does NOT lock anyone out. A plex.tv outage must never log out the
// whole user base. When a prior good set exists for an instance it is served
// stale during an outage (continues enforcing the last-known membership)
// instead of falling back to "no opinion". The one way an instance's set
// shrinks to its admin alone: two refreshes in a row in which the server
// identifies itself and plex.tv answers with nobody shared on it (the admin
// unshared the last friend). One such answer is served stale. A COLD instance
// given that same confirmed answer twice in a row, a backoff apart (a server
// shared with nobody), caches its owner-only set rather than staying
// indeterminate — otherwise one private server would poison the union below
// forever. Its first such answer only leaves it indeterminate for one window.
//
// THE partial-failure rule: a configured instance that is INDETERMINATE — cold
// (no prior good set) with its fetch failing, or empty without the server
// identifying itself or an owner to admit — poisons the WHOLE call
// to null. Returning a partial union would let session-refresh mass-revoke
// every user whose only membership is on the down server, the exact failure
// this module exists to prevent. An instance with a STALE set is NOT
// indeterminate (it serves stale into the union, so one server's outage never
// blanks the others), and an UNCONFIGURED instance (missing/blank url or token)
// contributes nothing without poisoning — the old single-server "unconfigured →
// null" survives as "zero configured instances → null".
//
// Per-instance read: getCachedPlexMembersByInstance hands back each
// instance's OWN set from the same caches (same refresh, backoff and
// serve-stale rules, no extra plex.tv traffic), for the per-server question
// "is this person still shared on THIS server" (Admin → Activity → Users),
// which the union answers wrongly on a multi-server install. Display only —
// enforcement stays on the union and its poison rule.
//
// Shape constraint: every DB read in this module's path must be a
// setting.findUnique — getMediaInstances (one findUnique), getPlexConfig (two),
// and the per-instance AdminEmail read below. Do NOT switch to
// getSyncableMediaInstances/isMediaInstanceConfigured (they issue findMany):
// the session-refresh test harness stubs only findUnique, and the
// play-history poller shares the same constraint (guardrail 35).

const ALLOWLIST_TTL_MS = 30 * 60 * 1000; // re-fetch at most every 30 minutes (per instance)
const RETRY_BACKOFF_MS = 5 * 60 * 1000; // after a failed/empty fetch, wait before retrying (per instance)
// A confirming read (getConfirmedPlexAllowlist) accepts a set whose plex.tv
// read STARTED within this window, and starts at most one read per instance per
// window — so a user who really was unshared costs one plex.tv read, not one
// per request. After a failed or empty answer it waits RETRY_BACKOFF_MS like
// every other read: a server that is down is not probed once a minute, and the
// two empty answers that shrink a set (emptyStreak) stay a backoff apart.
const CONFIRM_WINDOW_MS = 60 * 1000;

// Both member key spaces are cached: plex.tv account ids (immutable — matched
// first) and emails (mutable — the legacy fallback key).
type CacheEntry = { ids: Set<string>; emails: Set<string>; fetchedAt: number };

// "ok" — a scoped set was cached (on a cold slug, possibly the owner-only set
// of a server shared with nobody, after its second confirmed-empty answer). "unconfigured" — no url/token for the slug;
// contributes nothing, never poisons. "indeterminate" — configured but the
// fetch failed or came back empty without confirmation; a COLD slug in this
// state poisons the whole call.
type AttemptOutcome = "ok" | "unconfigured" | "indeterminate";

type SlugState = {
  cache: CacheEntry | null;
  lastAttemptAt: number;
  inflight: Promise<AttemptOutcome> | null;
  // Outcome of the most recent settled attempt — what distinguishes a cold
  // unconfigured slug (skip) from a cold failing one (poison) when the cache is
  // empty. An "indeterminate" verdict can be consulted for up to
  // RETRY_BACKOFF_MS (settings aren't re-read inside the window); an
  // "unconfigured" verdict is never older than the current call — the refresh
  // resets lastAttemptAt on that outcome, so every call re-derives it.
  lastOutcome: AttemptOutcome | null;
  // Bumped by expirePlexMembershipCache: a fetch started under an older
  // generation (with the old admin token) settles without touching the cache.
  generation: number;
  // Consecutive CONFIRMED-empty answers (the server identified, plex.tv
  // answered, nobody shared). One is served stale, or on a cold slug leaves it
  // indeterminate (a truncated list must not log everyone out); the second
  // replaces or first sets the cache, so removing the last friend does take
  // effect and a server shared with nobody does get its owner-only set.
  emptyStreak: number;
  // When the plex.tv read that produced `cache` STARTED (0: none, or read with
  // a replaced token). A set says nothing about a share made after this.
  cacheReadStartedAt: number;
  // When the first attempt of the current run of non-"ok" attempts STARTED (0:
  // the latest settled attempt produced a set). While it is set, this
  // instance's set cannot be confirmed — see getConfirmedPlexAllowlist.
  failingSince: number;
};

// Process-wide (guardrail 27a): this module is reached from the proxy, page
// renders and API routes, each a separate server chunk. Per-chunk state meant a
// plex.tv fetch, a TTL and a backoff PER CHUNK, and windows where one chunk
// enforced a membership another had not fetched yet.
const slugStates = processSingleton("plex-membership:slugStates", () => new Map<MediaInstanceKey, SlugState>());

// Memoized composition of the last returned union, keyed on the contributing
// (slug, fetchedAt) pairs — so repeat calls inside a stable window hand back
// the SAME object (the pre-multi-server zero-allocation hot path).
const composed = processSingleton(
  "plex-membership:composed",
  () => ({ value: null as { key: string; members: PlexServerMembers } | null }),
);

type FetchResult = {
  outcome: AttemptOutcome;
  entry?: CacheEntry;
  // Set on an "indeterminate" answer that is really an authoritative empty
  // list: the admin-only set to cache if the empty answer repeats.
  confirmedEmpty?: CacheEntry;
};

async function fetchSlugAllowlist(slug: MediaInstanceKey, hasPriorSet: boolean): Promise<FetchResult> {
  const [{ url, token }, adminEmailRow] = await Promise.all([
    getPlexConfig(slug),
    prisma.setting.findUnique({ where: { key: plexSettingKey(slug, "AdminEmail") } }),
  ]);
  const adminToken = token?.trim();
  const serverUrl = url?.trim();
  // Unconfigured — this instance cannot be verified and doesn't need to be.
  if (!adminToken || !serverUrl) return { outcome: "unconfigured" };
  // normalizeEmail matches the sign-in gate in auth.ts (authorizeWithPlex) so
  // both membership checks share one normalization of the admin-email Setting.
  const adminEmails = (): Set<string> => {
    const emails = new Set<string>();
    if (adminEmailRow?.value) emails.add(normalizeEmail(adminEmailRow.value));
    return emails;
  };
  // The owner is also admitted by their immutable plex.tv account id, read from
  // the admin token itself: the stored AdminEmail goes stale the moment the
  // owner changes their plex.tv address. Best-effort — null leaves the email.
  const adminIds = async (): Promise<Set<string>> => {
    const ids = new Set<string>();
    const ownerId = await getPlexOwnerAccountId(adminToken);
    if (ownerId) ids.add(ownerId);
    return ids;
  };

  // getPlexFriendEmails throws on a non-2xx plex.tv response, on a 200 that is
  // not a user list, and when it can't resolve the server's machineId
  // (startSlugRefresh's catch reads each as "indeterminate"). So an EMPTY
  // answer is plex.tv's real, scoped answer: nobody is shared on this server.
  // (The admin keys are added only after this check, so a server with no
  // friends is never mistaken for one whose friends were read.)
  const members = await getPlexFriendEmails(adminToken, serverUrl);
  if (members.ids.size === 0 && members.emails.size === 0) {
    // The server must identify itself again before an empty answer counts:
    // "nobody is shared" from "the server couldn't be identified".
    if (!(await getPlexMachineId(serverUrl, adminToken, PLEX_IDENTITY_TIMEOUT_MS))) {
      return { outcome: "indeterminate" };
    }
    const ownerOnly: CacheEntry = { ids: await adminIds(), emails: adminEmails(), fetchedAt: Date.now() };
    // Cold: an owner-only set that admits nobody is no answer at all.
    if (!hasPriorSet && ownerOnly.ids.size === 0 && ownerOnly.emails.size === 0) {
      return { outcome: "indeterminate" };
    }
    // Warm or cold, one such answer is only PENDING: the second in a row, a
    // retry backoff later, replaces (or, cold, first sets) the cache
    // (applyFetchResult). A truncated list must not log everyone out, and a
    // restart must not turn one bad answer into a confirmed set that revokes.
    // A cold owner-only server (shared with nobody) still gets its set on that
    // second answer — left indeterminate for good, its poison would switch the
    // un-share sign-out off for EVERY Plex server.
    return { outcome: "indeterminate", confirmedEmpty: ownerOnly };
  }
  for (const email of adminEmails()) members.emails.add(email);
  for (const id of await adminIds()) members.ids.add(id);
  return { outcome: "ok", entry: { ids: members.ids, emails: members.emails, fetchedAt: Date.now() } };
}

// The cache write for one settled attempt. Pure over `state`.
function applyFetchResult(state: SlugState, res: FetchResult): AttemptOutcome {
  if (res.entry) {
    state.cache = res.entry;
    state.emptyStreak = 0;
  } else if (res.confirmedEmpty) {
    state.emptyStreak += 1;
    if (state.emptyStreak >= 2) {
      state.cache = res.confirmedEmpty;
      state.lastOutcome = "ok";
      return "ok";
    }
  } else {
    state.emptyStreak = 0;
  }
  // failed/empty leaves the prior set — serve-stale
  state.lastOutcome = res.outcome;
  return res.outcome;
}

// De-dupe concurrent refreshes of one slug within a replica and back off after
// a failure so a persistent outage doesn't trigger a fetch on every request.
function startSlugRefresh(slug: MediaInstanceKey, state: SlugState, now: number): void {
  state.lastAttemptAt = now;
  const generation = state.generation;
  state.inflight = fetchSlugAllowlist(slug, state.cache !== null)
    .then((res) => {
      // Read with a token that has since been replaced: drop it, so the next
      // call refetches with the new one instead of trusting this for a TTL.
      if (state.generation !== generation) return res.outcome;
      const outcome = applyFetchResult(state, res);
      if (state.cache !== null && (state.cache === res.entry || state.cache === res.confirmedEmpty)) {
        state.cacheReadStartedAt = now;
      }
      // An "unconfigured" verdict must NOT arm the backoff: the attempt cost
      // three findUniques and zero plex.tv traffic (the backoff exists to
      // protect plex.tv), and honoring a cached "unconfigured" skip after the
      // admin finishes configuring the instance would return an ENFORCING
      // partial union missing that server's members — mass-revoking them for
      // the rest of the window, the exact failure this module forbids. With
      // the reset, the next call re-reads the slug's config immediately: still
      // unconfigured → skip again (cheap); newly configured → a real fetch
      // that either completes the union or cold-poisons to null (fail open).
      if (outcome === "unconfigured") state.lastAttemptAt = 0;
      if (outcome === "ok") state.failingSince = 0;
      else if (state.failingSince === 0) state.failingSince = now;
      return outcome;
    })
    .catch((err) => {
      if (state.generation === generation) {
        state.lastOutcome = "indeterminate";
        state.emptyStreak = 0;
        if (state.failingSince === 0) state.failingSince = now;
      }
      console.warn(
        `[plex-membership] allowlist fetch failed for ${mediaInstanceLabel("plex", slug)}:`,
        err instanceof Error ? err.message : String(err),
      );
      return "indeterminate" as const;
    })
    .finally(() => {
      state.inflight = null;
    });
}

// The registered instances with their cache state, every due refresh started
// (not awaited), and slugs that left the registry evicted. Null when the
// registry can't be read — no opinion.
async function consultInstances(now: number): Promise<Array<{ slug: MediaInstanceKey; state: SlugState }> | null> {
  // Which instances exist is re-read per call (one findUnique) — an instance
  // added or removed in the admin settings takes effect on the next check
  // rather than after a TTL. A registry read failure is the same class as a
  // swallowed fetch error: no opinion.
  let instances: MediaInstanceConfig[];
  try {
    instances = await getMediaInstances("plex");
  } catch (err) {
    console.warn(
      "[plex-membership] instance registry read failed; membership check skipped:",
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }

  // Kick off every due refresh before awaiting any of them, so multiple
  // stale/cold instances fetch concurrently. The gate-check-and-start is
  // synchronous per slug, which is what keeps concurrent callers coalesced
  // onto one in-flight fetch.
  const consulted: Array<{ slug: MediaInstanceKey; state: SlugState }> = [];
  for (const { slug } of instances) {
    let state = slugStates.get(slug);
    if (!state) {
      state = { cache: null, lastAttemptAt: 0, inflight: null, lastOutcome: null, generation: 0, emptyStreak: 0, cacheReadStartedAt: 0, failingSince: 0 };
      slugStates.set(slug, state);
    }
    const fresh = state.cache !== null && now - state.cache.fetchedAt < ALLOWLIST_TTL_MS;
    if (!fresh && !state.inflight && now - state.lastAttemptAt >= RETRY_BACKOFF_MS) {
      startSlugRefresh(slug, state, now);
    }
    consulted.push({ slug, state });
  }

  // Evict state for slugs that left the registry — the same idiom
  // reconcileManagerMap uses for its per-slug manager map (plex-events.ts).
  // Without it a remove-then-re-add of the SAME slug pointing at a DIFFERENT
  // server keeps serving the old server's cached member set (and its
  // machineId-scoped emails) until the 30-min TTL expires, enforcing the wrong
  // allowlist for the new server. A pruned slug's in-flight fetch self-catches,
  // so dropping the state can't leak an unhandled rejection.
  const registered = new Set(instances.map((i) => i.slug));
  for (const slug of slugStates.keys()) {
    if (!registered.has(slug)) slugStates.delete(slug);
  }
  return consulted;
}

/**
 * Returns the union of the members (plex.tv account ids + emails) currently
 * shared on every configured Plex instance, or null when membership cannot be
 * determined — nothing configured, the registry unreadable, or ANY configured
 * instance cold with a failing/empty fetch — a partial union would mass-revoke
 * that server's users. A null return means callers MUST fail open — do not lock
 * anyone out.
 *
 * Each instance caches per-replica for ALLOWLIST_TTL_MS. On a cold instance the
 * first caller blocks on its plex.tv fetch so enforcement starts immediately;
 * once a set is cached, an expired entry is served stale into the union while a
 * single background refresh runs, so the hot path never blocks on plex.tv again.
 */
export async function getCachedPlexAllowlist(): Promise<PlexServerMembers | null> {
  const consulted = await consultInstances(Date.now());
  if (!consulted) return null;

  const parts: UnionPart[] = [];
  for (const { slug, state } of consulted) {
    // Block only on a COLD instance, so enforcement begins on the first Plex
    // request after boot. With a stale set in hand, serve it and let the
    // refresh finish in the background.
    if (!state.cache && state.inflight) await state.inflight;

    if (state.cache) {
      // Fresh or stale — either way this instance's last-known membership
      // keeps being enforced. (This also covers a previously-good instance
      // whose settings were later blanked: same retain-the-prior-set rule the
      // single-server version had. Removing the instance from the registry is
      // what stops it contributing.)
      parts.push({ slug, ids: state.cache.ids, emails: state.cache.emails, fetchedAt: state.cache.fetchedAt });
      continue;
    }
    if (state.lastOutcome === "unconfigured") continue;
    // Cold and indeterminate (failed/empty attempt — possibly a recent one
    // still inside its backoff window): this instance's members are unknown,
    // so the whole call is "no opinion". Its inflight (if any) self-catches,
    // so bailing here never leaks an unhandled rejection.
    return null;
  }

  return composeUnion(parts);
}

type UnionPart = { slug: MediaInstanceKey; ids: Set<string>; emails: Set<string>; fetchedAt: number };

function composeUnion(parts: UnionPart[]): PlexServerMembers | null {
  if (parts.length === 0) return null; // zero configured instances
  // Slugs are lowercase-alnum (registry-validated), so ":"/"|" are unambiguous.
  const key = parts.map((p) => `${p.slug}:${p.fetchedAt}`).join("|");
  if (composed.value && composed.value.key === key) return composed.value.members;
  const members: PlexServerMembers =
    parts.length === 1
      ? { ids: parts[0].ids, emails: parts[0].emails } // single instance: hand back the cached Sets themselves, as before
      : {
          ids: new Set(parts.flatMap((p) => [...p.ids])),
          emails: new Set(parts.flatMap((p) => [...p.emails])),
        };
  composed.value = { key, members };
  return members;
}

/**
 * The same union, but only from sets CONFIRMED current: every configured
 * instance's set must come from a plex.tv read that started within
 * CONFIRM_WINDOW_MS and not before `notBefore` (ms; the session's sign-in time,
 * when the live sign-in check last vouched for the user). An instance whose set
 * is older gets ONE awaited read — coalesced with any read in flight, at most
 * one per instance per window, and none inside the retry backoff of a failed or
 * empty answer.
 *
 * An instance that holds a set but CANNOT be re-read (its latest attempt
 * failed, came back empty, or found its settings blanked) contributes that
 * last-known set, exactly as it does to getCachedPlexAllowlist — one server
 * that is down must not switch the un-share lockout off on every other server.
 * The one exception is a session whose sign-in falls between that set's read
 * and the first failed attempt: only then could the set predate a share the
 * live sign-in check vouched for (sign-in cannot vouch through a server it
 * cannot read), and the answer is null — no opinion, the caller fails open.
 * Null too for a cold instance with no set, and for a set that is merely older
 * than this session with no failed attempt to explain it.
 *
 * This is the read a caller makes BEFORE revoking on a miss in
 * getCachedPlexAllowlist: that set can be up to a TTL old (older still while
 * served stale), so it does not know a member shared since it was fetched.
 */
export async function getConfirmedPlexAllowlist(notBefore = 0): Promise<PlexServerMembers | null> {
  const now = Date.now();
  const consulted = await consultInstances(now);
  if (!consulted) return null;

  const confirmed = (state: SlugState): boolean =>
    state.cache !== null &&
    state.cacheReadStartedAt > now - CONFIRM_WINDOW_MS &&
    state.cacheReadStartedAt >= notBefore;

  // Start every needed read before awaiting any (the check-and-start is
  // synchronous per slug, so concurrent callers share one read).
  const pending: Array<Promise<AttemptOutcome>> = [];
  for (const { slug, state } of consulted) {
    if (confirmed(state)) continue;
    const minGap = state.lastOutcome === "indeterminate" ? RETRY_BACKOFF_MS : CONFIRM_WINDOW_MS;
    if (!state.inflight && now - state.lastAttemptAt >= minGap) startSlugRefresh(slug, state, now);
    if (state.inflight) pending.push(state.inflight);
  }
  await Promise.all(pending); // each self-catches

  // Unreadable right now, but its last-known set still answers for this session.
  const lastKnown = (state: SlugState): boolean =>
    state.cache !== null &&
    state.failingSince > 0 &&
    (state.cacheReadStartedAt >= notBefore || notBefore > state.failingSince);

  const parts: UnionPart[] = [];
  for (const { slug, state } of consulted) {
    if (state.cache && (confirmed(state) || lastKnown(state))) {
      parts.push({ slug, ids: state.cache.ids, emails: state.cache.emails, fetchedAt: state.cache.fetchedAt });
      continue;
    }
    if (!state.cache && state.lastOutcome === "unconfigured") continue;
    return null;
  }
  return composeUnion(parts);
}

/**
 * Each registered Plex instance's OWN members (plex.tv account ids + emails),
 * by slug — the per-instance sets getCachedPlexAllowlist unions, read through
 * the same caches (a cold instance's first fetch is awaited, a stale one is
 * served while it refreshes). An instance whose members are unknown
 * (unconfigured, or cold with a failing/empty fetch) is ABSENT: the caller has
 * no answer for that server alone. Null when the registry can't be read. The
 * Sets are the cache's own — read them, never mutate them.
 */
export async function getCachedPlexMembersByInstance(): Promise<Map<MediaInstanceKey, PlexServerMembers> | null> {
  const consulted = await consultInstances(Date.now());
  if (!consulted) return null;
  const out = new Map<MediaInstanceKey, PlexServerMembers>();
  for (const { slug, state } of consulted) {
    if (!state.cache && state.inflight) await state.inflight;
    if (state.cache) out.set(slug, { ids: state.cache.ids, emails: state.cache.emails });
  }
  return out;
}

/**
 * The admin token of `slug` changed (Connect Plex): its cached members were
 * read with the old token. The set is marked expired rather than dropped, so
 * the last-known membership keeps being enforced (served stale) while the next
 * call refetches with the new token at once — no 30-minute TTL wait, and no
 * fail-open window.
 */
export function expirePlexMembershipCache(slug: MediaInstanceKey): void {
  const state = slugStates.get(slug);
  if (!state) return;
  if (state.cache) state.cache = { ...state.cache, fetchedAt: 0 };
  state.lastAttemptAt = 0;
  state.cacheReadStartedAt = 0;
  state.failingSince = 0;
  // A fetch already in flight read the OLD token: its answer is discarded.
  state.generation += 1;
  state.emptyStreak = 0;
}

// ── The server owner's plex.tv account id ───────────────────────────────────
//
// An instance's admin token IS its owner's plex.tv account token, so plex.tv's
// /api/v2/user for that token names the owner by their immutable account id —
// the id sign-in pins to User.plexUserId. Both membership gates (sign-in in
// auth-plex.ts and the session re-check here) admit the owner by it beside the
// stored AdminEmail, which an owner's plex.tv email change makes stale.
//
// Cached per token (keyed by a SHA-256 of it — the token itself is never a key,
// a log line or an error string), process-wide (27a): the id of a token's
// account never changes, so a hit is good for OWNER_ID_TTL_MS. A failed read is
// remembered for OWNER_ID_RETRY_MS, so plex.tv being down costs one request per
// window, and concurrent callers share one read. Null when plex.tv can't say:
// the callers then fall back to the email alone.
const OWNER_ID_TTL_MS = 24 * 60 * 60 * 1000;
const OWNER_ID_RETRY_MS = 5 * 60 * 1000;
const OWNER_ID_MAX_ENTRIES = 64;

type OwnerIdEntry = { id: string | null; at: number; inflight: Promise<string | null> | null };

const ownerIds = processSingleton("plex-membership:ownerIds", () => new Map<string, OwnerIdEntry>());

export async function getPlexOwnerAccountId(adminToken: string): Promise<string | null> {
  const token = adminToken.trim();
  if (!token) return null;
  const key = createHash("sha256").update(token).digest("hex");
  const now = Date.now();
  const entry = ownerIds.get(key);
  if (entry?.inflight) return entry.inflight;
  if (entry && now - entry.at < (entry.id ? OWNER_ID_TTL_MS : OWNER_ID_RETRY_MS)) return entry.id;

  const next: OwnerIdEntry = { id: entry?.id ?? null, at: now, inflight: null };
  next.inflight = getPlexUser(token)
    .then((user) => (/^\d{1,20}$/.test(user.id) && user.id !== "0" ? user.id : null))
    .catch((err: unknown) => {
      console.warn(
        "[plex-membership] the server owner's plex.tv account could not be read:",
        err instanceof Error ? err.message : String(err),
      );
      return null;
    })
    .then((id) => {
      // A failed read keeps the last good id: the account behind a token never
      // changes, so a known id stays right through a plex.tv outage.
      next.id = id ?? next.id;
      next.at = Date.now();
      if (id === null && next.id !== null) next.at = Date.now() - OWNER_ID_TTL_MS + OWNER_ID_RETRY_MS;
      next.inflight = null;
      return next.id;
    });
  ownerIds.delete(key);
  ownerIds.set(key, next);
  while (ownerIds.size > OWNER_ID_MAX_ENTRIES) {
    const oldest = ownerIds.keys().next().value;
    if (oldest === undefined) break;
    ownerIds.delete(oldest);
  }
  return next.inflight;
}
