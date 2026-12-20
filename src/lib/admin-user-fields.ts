// The editable fields of PATCH /api/admin/users/[id], and the delegate SUBSET
// rule that bounds what a non-ADMIN MANAGE_USERS holder may hand out. Pure: the
// route owns the reads, the writes and the audit.
import {
  canAutoApproveInstance,
  canRequestInstance,
  canViewMediaInstance,
  KNOWN_MASK,
  type InstanceAccess,
  type InstanceGrants,
  type MediaServerGrants,
} from "@/lib/permissions";
import { exceedsCap } from "@/lib/content-rating";

// Per-user notification switches. The list is the type: adding one here makes
// it editable through PATCH.
export const USER_NOTIF_KEYS = [
  "notifyOnApproved",
  "notifyOnAvailable",
  "notifyOnDeclined",
  "emailOnApproved",
  "emailOnAvailable",
  "emailOnDeclined",
  "pushOnApproved",
  "pushOnAvailable",
  "pushOnDeclined",
  "notifyOnIssue",
  "notifyOnComment",
  "emailOnComment",
  "pushOnComment",
] as const;
export type UserNotifKey = (typeof USER_NOTIF_KEYS)[number];

// One list for the self-escalation gate and the quota branch, so the two read
// the same fields.
export const USER_QUOTA_FIELDS = ["movieQuotaLimit", "movieQuotaDays", "tvQuotaLimit", "tvQuotaDays"] as const;
export type UserQuotaField = (typeof USER_QUOTA_FIELDS)[number];

// Every field PATCH recognises. Each request edits exactly one.
export const USER_PATCH_FIELDS = [
  "mediaServer",
  "maxContentRating",
  "permissions",
  "instanceGrants",
  "mediaServerGrants",
  ...USER_QUOTA_FIELDS,
  ...USER_NOTIF_KEYS,
  "role",
] as const;
export type UserPatchField = (typeof USER_PATCH_FIELDS)[number];

// `expectedPermissions` rides beside `permissions` (it is not a field of its
// own): the mask the editor's change was built on. The body replaces the whole
// mask, so a change built on a copy from before another admin's edit would put
// back what that edit removed. Absent (an older client, the native app) is
// "no check", as before.
export type ExpectedPermissions = "absent" | "invalid" | "match" | "stale";

export function expectedPermissionsVerdict(stored: bigint, expected: unknown): ExpectedPermissions {
  if (expected === undefined) return "absent";
  if (typeof expected !== "string" || !/^\d{1,40}$/.test(expected)) return "invalid";
  // Compared on the bits an editor can show: it never sees an unknown one.
  return (BigInt(expected) & KNOWN_MASK) === (stored & KNOWN_MASK) ? "match" : "stale";
}

// The recognised fields a body names (JSON has no `undefined`, so a present key
// is a sent one; `null` counts — it is how a field is cleared).
export function presentUserPatchFields(body: object): UserPatchField[] {
  return USER_PATCH_FIELDS.filter((field) => Object.hasOwn(body, field));
}

export function isUserQuotaField(field: string): field is UserQuotaField {
  return (USER_QUOTA_FIELDS as readonly string[]).includes(field);
}

export function isUserNotifKey(field: string): field is UserNotifKey {
  return (USER_NOTIF_KEYS as readonly string[]).includes(field);
}

// The fields that grant privileges to the account they are set on. A delegate
// may not set them on its OWN row (permissions and role carry their own gates).
export function isSelfPrivilegeField(field: UserPatchField): boolean {
  return field === "maxContentRating" || field === "instanceGrants" || field === "mediaServerGrants" || isUserQuotaField(field);
}

// ── Delegate SUBSET rule (non-ADMIN caller) ──────────────────────────────────
// A MANAGE_USERS holder may hand out only what it holds itself. The isSelf gates
// stop a delegate editing its OWN privileges, but a delegate can mint a
// sock-puppet (POST /api/admin/users — it knows the password) or pick an
// accomplice, and the target is then not "self": without these checks it could
// grant that account every non-ADMIN bit (MANAGE_REQUESTS, AUTO_APPROVE,
// QUOTA_UNLIMITED, REQUEST_4K, REQUEST_ON_BEHALF, …), access to a RESTRICTED
// named arr instance, visibility into a RESTRICTED Plex/Jellyfin server, or a
// looser content cap, and sign in as it — the self-grant gate defeated in two
// requests. Each helper answers "does the proposed value exceed the caller's
// own?"; the route answers 403 cannotGrantBeyondOwn when it does. ADMIN callers
// never reach them.

// Every proposed entry is judged as a RESTRICTED instance with no serverAll,
// whatever the registry says today. A grant on an OPEN instance (unrestricted,
// or serverAll) changes nothing now, but it goes live the moment an admin
// restricts that instance — so a delegate could plant access it does not hold
// and wait. The same holds for an unregistered slug, which goes live when an
// admin registers it restricted. A delegate must therefore already hold the
// explicit grant; the registry is not consulted.
//
// The grant is type-agnostic (one autoApprove covers movies AND TV), so the
// caller must be able to auto-approve BOTH types there: a movie-only delegate
// may not hand out TV auto-approval through it.
const AS_RESTRICTED = (slug: string): InstanceAccess => ({ slug, restricted: true, serverAll: false });

// Only what the edit ADDS is judged: an entry, or a flag on one, that the
// target's STORED map does not already hold. The editor always sends the whole
// map back, so judging every entry refused any edit at all — a removal
// included — to a user who already held a grant the delegate lacks (one an
// ADMIN gave them). Keeping or narrowing a grant hands out nothing new. The
// caller passes the stored map read under the grant-write lock, so it is the
// value the write replaces.
export function instanceGrantsBeyondOwn(
  proposed: InstanceGrants,
  callerPerms: bigint,
  callerGrants: InstanceGrants,
  stored: InstanceGrants,
): boolean {
  for (const [slug, g] of Object.entries(proposed)) {
    const had = Object.hasOwn(stored, slug) ? stored[slug] : undefined;
    const addsRequest = g.request === true && had?.request !== true;
    const addsAutoApprove = g.autoApprove === true && had?.autoApprove !== true;
    if (!addsRequest && !addsAutoApprove) continue; // unchanged, narrowed or a no-op entry
    const cfg = AS_RESTRICTED(slug);
    if (addsRequest && !(canRequestInstance(callerPerms, cfg, callerGrants, "MOVIE") || canRequestInstance(callerPerms, cfg, callerGrants, "TV"))) return true;
    if (addsAutoApprove && !(canAutoApproveInstance(callerPerms, cfg, callerGrants, "MOVIE") && canAutoApproveInstance(callerPerms, cfg, callerGrants, "TV"))) return true;
  }
  return false;
}

// Same rule as above: every proposed server is judged as RESTRICTED, so a
// delegate may hand out view only on a server it holds an explicit grant for —
// and, as above, only a view the target's stored map does not already hold is
// judged.
export function mediaServerGrantsBeyondOwn(
  proposed: MediaServerGrants,
  callerPerms: bigint,
  callerGrants: MediaServerGrants,
  stored: MediaServerGrants,
): boolean {
  for (const service of ["plex", "jellyfin"] as const) {
    const storedService = stored[service] ?? {};
    for (const [slug, g] of Object.entries(proposed[service] ?? {})) {
      if (g.view !== true) continue;
      if (Object.hasOwn(storedService, slug) && storedService[slug]?.view === true) continue; // already held
      if (!canViewMediaInstance(callerPerms, { slug, restricted: true }, callerGrants, service)) return true;
    }
  }
  return false;
}

// ── Grants name REGISTERED instances only ────────────────────────────────────
// A grant is keyed by slug and holds no identity of the instance it was made
// for. One stored for a slug nothing registers is dormant until an instance is
// registered under that slug, and then applies to it with nobody granting it.
// The grant edits therefore keep only the slugs registered when they write.

export function onlyRegisteredInstanceGrants(grants: InstanceGrants, registered: ReadonlySet<string>): InstanceGrants {
  const out: InstanceGrants = {};
  for (const [slug, g] of Object.entries(grants)) if (registered.has(slug)) out[slug] = g;
  return out;
}

export function onlyRegisteredMediaServerGrants(
  grants: MediaServerGrants,
  registered: { plex: ReadonlySet<string>; jellyfin: ReadonlySet<string> },
): MediaServerGrants {
  const out: MediaServerGrants = {};
  for (const service of ["plex", "jellyfin"] as const) {
    const kept = Object.entries(grants[service] ?? {}).filter(([slug]) => registered[service].has(slug));
    if (kept.length > 0) out[service] = Object.fromEntries(kept);
  }
  return out;
}

// `null` (no cap) is the loosest value: a capped caller may not clear a cap, and
// may not set one more mature than its own. An uncapped caller may set anything.
export function contentCapBeyondOwn(proposed: string | null, callerCap: string | null): boolean {
  if (callerCap === null) return false;
  if (proposed === null) return true;
  return exceedsCap(proposed, callerCap);
}

// A quota field's stored value. A per-user window of 0 days means the 7-day
// default when the quota is resolved (resolveUserQuota), exactly like no value,
// so it is stored as no value: the row then says what is enforced.
export function storedQuotaValue(field: UserQuotaField, value: number | null): number | null {
  if (value === 0 && (field === "movieQuotaDays" || field === "tvQuotaDays")) return null;
  return value;
}
