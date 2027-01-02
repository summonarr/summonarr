"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { PRESETS, effectivePermissions, parsePermissions } from "@/lib/permissions";
import { withBasePath } from "@/lib/base-path";
import { fetchJson, jsonInit } from "@/lib/client/fetch-json";
import { useT } from "@/components/i18n/i18n-provider";
import { requestFailureText } from "../request-failure-text";
import { createFieldSave, type FieldSave } from "./field-save";
import { createSavedFields, withoutRefused } from "./saved-fields";
import type { InstanceGrantMap, MediaServerGrants, User } from "./shared";

// The permissions editor's state and saves. Every change works the same way:
// the field shows the new value at once, and its FieldSave (field-save.ts)
// PATCHes it — one field per request, as the route takes it — after any save
// of that field still in flight. A refusal puts the field back to the server's
// value and shows the route's reason, because some refusals are things an
// admin does on purpose and needs explained:
//   • clearing the last permission bit sends a mask of 0, which the route
//     rejects with a sentence explaining what to do instead;
//   • a quota limit of 0 is rejected because 0 already means "unlimited" —
//     the response spells out the real alternatives;
//   • the route allows 20 PATCHes a minute and this editor has up to 18
//     switches, so an admin clicking steadily down the list can hit its 429.
// Changes queue rather than being ignored while a save is out, so no switch
// ever drops a click. The users page is re-read ONCE, when the editor closes
// after something was saved, not after every switch.

export type QuotaField = "movieQuotaLimit" | "movieQuotaDays" | "tvQuotaLimit" | "tvQuotaDays";
export const QUOTA_FIELDS: readonly QuotaField[] = ["movieQuotaLimit", "movieQuotaDays", "tvQuotaLimit", "tvQuotaDays"];
export type QuotaText = Record<QuotaField, string>;

const formatQuota = (value: number | null) => value?.toString() ?? "";

/** A quota field's typed text as the value the route takes: null (cleared), a whole number ≥ 0, or NaN for junk. */
export function parseQuotaText(raw: string): number | null {
  const trimmed = raw.trim();
  // "2.7" is sent as 2 and "-3" as 0; text that is not a number (or too large
  // to be one, 1e400) comes out non-finite.
  return trimmed === "" ? null : Math.max(0, Math.floor(Number(trimmed)));
}

// The fields this editor writes, as the row carries them.
type EditedFields = Pick<
  User,
  "permissions" | "instanceGrants" | "mediaServerGrants" | "maxContentRating" | QuotaField
>;

function editedFields(u: EditedFields): EditedFields {
  return {
    permissions: u.permissions,
    instanceGrants: u.instanceGrants,
    mediaServerGrants: u.mediaServerGrants,
    maxContentRating: u.maxContentRating ?? null,
    movieQuotaLimit: u.movieQuotaLimit ?? null,
    movieQuotaDays: u.movieQuotaDays ?? null,
    tvQuotaLimit: u.tvQuotaLimit ?? null,
    tvQuotaDays: u.tvQuotaDays ?? null,
  };
}

// What the editor saved per user, until the page's re-read shows it: a reopen
// before then starts from these, not from the row's older copy (saved-fields.ts).
const savedByUser = createSavedFields<EditedFields>();

/** The users table was handed these rows: remembered saves they outdate are dropped. */
export function permissionRowsDelivered(users: readonly User[]): void {
  for (const u of users) savedByUser.delivered(u.id, editedFields(u));
}

/** What the server holds for every edited field, in the row's own shapes. */
function savedFields(s: Savers): EditedFields {
  return {
    permissions: s.storedPermissions().toString(),
    instanceGrants: s.instanceGrants.saved,
    mediaServerGrants: s.mediaServerGrants.saved,
    maxContentRating: s.maxContentRating.saved === "" ? null : s.maxContentRating.saved,
    movieQuotaLimit: s.quota.movieQuotaLimit.saved,
    movieQuotaDays: s.quota.movieQuotaDays.saved,
    tvQuotaLimit: s.quota.tvQuotaLimit.saved,
    tvQuotaDays: s.quota.tvQuotaDays.saved,
  };
}

interface Savers {
  permissions: FieldSave<bigint>;
  /** The raw mask the server holds: 0 for a never-seeded account, whose switches show its role's preset. */
  storedPermissions: () => bigint;
  instanceGrants: FieldSave<InstanceGrantMap>;
  mediaServerGrants: FieldSave<MediaServerGrants>;
  maxContentRating: FieldSave<string>;
  quota: Record<QuotaField, FieldSave<number | null>>;
}

interface SaverSetters {
  setPerms: (v: bigint) => void;
  setGrants: (v: InstanceGrantMap) => void;
  setMediaGrants: (v: MediaServerGrants) => void;
  setMaxRating: (v: string) => void;
  setQuota: (update: (q: QuotaText) => QuotaText) => void;
}

// One FieldSave per editable field, starting from what the server holds. A
// refusal puts the shown value back (`revert`); a quota field's text only
// while it still shows the refused value, so newer typing is kept.
function createSavers(u: EditedFields, role: User["role"], send: (body: Record<string, unknown>) => Promise<boolean>, set: SaverSetters): Savers {
  const quotaSave = (field: QuotaField, initial: number | null) =>
    createFieldSave<number | null>({
      initial,
      send: (value) => send({ [field]: value }),
      revert: (sent, saved) =>
        set.setQuota((q) => (q[field] === formatQuota(sent) ? { ...q, [field]: formatQuota(saved) } : q)),
    });
  // The PATCH replaces the whole mask, and this editor's copy can predate
  // another admin's change. Each save names the mask it was built on (what the
  // server last held, as far as this editor knows): the route refuses it when
  // the stored mask has moved on, rather than put back a revoked permission.
  // That is the RAW stored mask; the edits start from the effective one, or the
  // first switch on a never-seeded account (0) would drop its role's preset.
  let stored = parsePermissions(u.permissions);
  const permissions = createFieldSave<bigint>({
    initial: effectivePermissions(role, stored),
    send: async (mask) => {
      const accepted = await send({ permissions: mask.toString(), expectedPermissions: stored.toString() });
      if (accepted) stored = mask;
      return accepted;
    },
    revert: (_sent, saved) => set.setPerms(saved),
  });
  return {
    permissions,
    storedPermissions: () => stored,
    instanceGrants: createFieldSave({
      initial: u.instanceGrants,
      send: (map) => send({ instanceGrants: map }),
      revert: (_sent, saved) => set.setGrants(saved),
    }),
    mediaServerGrants: createFieldSave({
      initial: u.mediaServerGrants,
      send: (map) => send({ mediaServerGrants: map }),
      revert: (_sent, saved) => set.setMediaGrants(saved),
    }),
    maxContentRating: createFieldSave({
      initial: u.maxContentRating ?? "",
      send: (cap) => send({ maxContentRating: cap === "" ? null : cap }),
      revert: (_sent, saved) => set.setMaxRating(saved),
    }),
    quota: {
      movieQuotaLimit: quotaSave("movieQuotaLimit", u.movieQuotaLimit ?? null),
      movieQuotaDays: quotaSave("movieQuotaDays", u.movieQuotaDays ?? null),
      tvQuotaLimit: quotaSave("tvQuotaLimit", u.tvQuotaLimit ?? null),
      tvQuotaDays: quotaSave("tvQuotaDays", u.tvQuotaDays ?? null),
    },
  };
}

export function usePermissionEdits(u: User) {
  const t = useT();
  const router = useRouter();
  // What the server holds for this user: the row, or what this editor saved a
  // moment ago while the row is still the copy from before that save. Every
  // field below starts from it, and so does each FieldSave — never from `u`.
  const [start] = useState<EditedFields>(() => savedByUser.seed(u.id, editedFields(u)));
  const [perms, setPerms] = useState<bigint>(() => effectivePermissions(u.role, parsePermissions(start.permissions)));
  const [grants, setGrants] = useState<InstanceGrantMap>(start.instanceGrants);
  const [mediaGrants, setMediaGrants] = useState<MediaServerGrants>(start.mediaServerGrants);
  const [maxRating, setMaxRating] = useState<string>(start.maxContentRating ?? "");
  const [quota, setQuota] = useState<QuotaText>({
    movieQuotaLimit: formatQuota(start.movieQuotaLimit),
    movieQuotaDays: formatQuota(start.movieQuotaDays),
    tvQuotaLimit: formatQuota(start.tvQuotaLimit),
    tvQuotaDays: formatQuota(start.tvQuotaDays),
  });
  // PATCHes in flight, for the "Saving…" line. A counter, not a boolean: one
  // field's save finishing must not hide another's still out.
  const [pending, setPending] = useState(0);
  const saving = pending > 0;
  // The last refusal and the field it was about: another field's later save
  // must not hide it; only the same field saving clears it.
  const [failure, setFailure] = useState<{ field: string; text: string } | null>(null);
  const error = failure?.text ?? null;
  // Something was saved since the editor opened: the page is re-read on close.
  const savedAny = useRef(false);
  // The permission mask this editor builds on was refused as out of date.
  const staleMask = useRef(false);

  // One PATCH of one field. Resolves true when the server took it; a refusal
  // shows the route's own reason (fetchJson's apiErrorText) or its status.
  async function patch(body: Record<string, unknown>): Promise<boolean> {
    const field = Object.keys(body)[0] ?? "";
    setPending((n) => n + 1);
    const res = await fetchJson(withBasePath(`/api/admin/users/${u.id}`), { init: jsonInit("PATCH", body) });
    setPending((n) => n - 1);
    if (res.ok) {
      savedAny.current = true;
      if (field === "permissions") staleMask.current = false;
      setFailure((f) => (f?.field === field ? null : f));
      return true;
    }
    // The user changed under this editor: closing re-reads the page, so a
    // reopen starts from what the server holds now. Only a permission save
    // names what it was built on, so only that one is refused this way.
    if (res.kind === "http" && res.status === 409) {
      savedAny.current = true;
      if (field === "permissions") staleMask.current = true;
    }
    const text = requestFailureText(res, t, { status: "adminManage.notif.failed", network: "adminManage.users.error.network" });
    if (text !== null) setFailure({ field, text });
    return false;
  }
  const patchRef = useRef(patch);
  useEffect(() => {
    patchRef.current = patch;
  });

  // Built on the first change (never during render) and kept for the editor's
  // lifetime; they reach the newest `patch` (and so the newest translator)
  // through patchRef.
  const saversRef = useRef<Savers | null>(null);
  function savers(): Savers {
    saversRef.current ??= createSavers(start, u.role, (body) => patchRef.current(body), { setPerms, setGrants, setMediaGrants, setMaxRating, setQuota });
    return saversRef.current;
  }

  // Each change builds on the field's LATEST value (the saver's), never on a
  // render's possibly older copy.
  function toggle(bit: bigint) {
    const cur = savers().permissions.value;
    const next = (cur & bit) !== 0n ? cur & ~bit : cur | bit;
    setPerms(next);
    void savers().permissions.set(next);
  }

  function applyPreset() {
    const next = PRESETS[u.role] ?? PRESETS.USER;
    setPerms(next);
    void savers().permissions.set(next);
  }

  function toggleGrant(slug: string, field: "request" | "autoApprove") {
    const cur = savers().instanceGrants.value;
    const next: InstanceGrantMap = { ...cur, [slug]: { ...cur[slug], [field]: !cur[slug]?.[field] } };
    setGrants(next);
    void savers().instanceGrants.set(next);
  }

  // Visibility grant on a RESTRICTED Plex/Jellyfin server. Service-namespaced —
  // the two service maps are written independently so granting plex:remote can
  // never touch a jellyfin instance that happens to share the slug.
  function toggleMediaGrant(service: "plex" | "jellyfin", slug: string) {
    const cur = savers().mediaServerGrants.value;
    const serviceMap = { ...(cur[service] ?? {}) };
    serviceMap[slug] = { view: serviceMap[slug]?.view !== true };
    const next: MediaServerGrants = { ...cur, [service]: serviceMap };
    setMediaGrants(next);
    void savers().mediaServerGrants.set(next);
  }

  function saveMaxRating(value: string) {
    setMaxRating(value);
    void savers().maxContentRating.set(value);
  }

  function setQuotaText(field: QuotaField, text: string) {
    setQuota((q) => ({ ...q, [field]: text }));
  }

  // On blur or Enter. Resolves true when there was nothing to save or the
  // server took it. Tabbing through the inputs sends nothing: an unchanged
  // value is no request (each PATCH writes an audit row and spends the
  // 20-per-minute limit the switches share).
  function saveQuota(field: QuotaField, raw: string): Promise<boolean> {
    const value = parseQuotaText(raw);
    const saver = savers().quota[field];
    if (value !== null && !Number.isFinite(value)) {
      // Not a number: nothing is saved, so say so and put back the field's
      // value rather than leave unsaved text looking committed (and blocking
      // every close after this one).
      setQuota((q) => ({ ...q, [field]: formatQuota(saver.value) }));
      setFailure({ field, text: t("adminManage.perm.quota.invalid") });
      return Promise.resolve(false);
    }
    // Show what is saved: "2.7" is sent as 2 and "-3" as 0.
    setQuota((q) => ({ ...q, [field]: formatQuota(value) }));
    return saver.set(value);
  }

  // Closing unmounts the quota inputs without their onBlur, so a value just
  // typed is saved here first; then every field's saves are waited on. True
  // once all of them landed, and only then is the page re-read. A refusal
  // (a quota limit of 0, a 429, the network) keeps the editor open with its
  // error, instead of failing on a component nobody sees.
  const quotaRef = useRef(quota);
  useEffect(() => {
    quotaRef.current = quota;
  });
  async function flush(): Promise<boolean> {
    const started = QUOTA_FIELDS.map((field) => saveQuota(field, quotaRef.current[field]));
    const { permissions, instanceGrants, mediaServerGrants, maxContentRating } = savers();
    const others = [permissions, instanceGrants, mediaServerGrants, maxContentRating];
    const results = await Promise.all([...started, ...others.map((f) => f.settled())]);
    if (!results.every(Boolean)) return false;
    if (savedAny.current) {
      savedAny.current = false;
      // The row keeps its old copy until the re-read lands; a reopen before
      // then must start from what was just saved.
      const row = editedFields(u);
      const held = savedFields(savers());
      savedByUser.remember(u.id, row, staleMask.current ? withoutRefused(held, row, new Set(["permissions"])) : held);
      router.refresh();
    }
    return true;
  }

  return {
    perms, grants, mediaGrants, maxRating, quota, saving, error,
    toggle, applyPreset, toggleGrant, toggleMediaGrant, saveMaxRating, setQuotaText, saveQuota, flush,
  };
}
