import { Prisma } from "@/generated/prisma";
import { prisma, type PrismaTxClient } from "@/lib/prisma";
import { jellyfinSettingKey } from "@/lib/media-instances";
import { isPrismaErrorCode } from "@/lib/prisma-errors";
import { sameServerUrl } from "@/lib/server-url";

// Which Jellyfin server a Summonarr account's Jellyfin identity belongs to
// (guardrail 34e), and the boot backfill that moves pre-34e rows onto the
// binding.
//
// Why a binding at all: `User.jellyfinUserId` is unique across every configured
// Jellyfin server, and sign-in used to accept it from ANY of them. Jellyfin ids
// are server-generated, but whoever runs a second registered server controls
// that server's database, so they could mint a user carrying another server's
// id — an admin's included — and sign in as that account.

// The instance a Jellyfin id was FIRST seen on: the oldest MediaServerUser row
// for it, active or not (a soft-deleted row is still evidence, guardrail 28).
// The library sync and the play-history poller write those rows for every user
// of every configured server, so the genuine server's row predates a twin
// planted on a server added later. Null when no server has reported the id.
export async function jellyfinFirstSeenInstance(jellyfinUserId: string): Promise<string | null> {
  const row = await prisma.mediaServerUser.findFirst({
    where: { source: "jellyfin", sourceUserId: jellyfinUserId },
    orderBy: [{ createdAt: "asc" }, { serverInstance: "asc" }],
    select: { serverInstance: true },
  });
  return row?.serverInstance ?? null;
}

const SYNTHETIC_JELLYFIN_EMAIL_RE = /^jellyfin-([^@\s]+)@jellyfin\.local$/;

// The Jellyfin id inside a `jellyfin-<id>@jellyfin.local` login address, or
// null for anything else.
export function jellyfinIdFromSyntheticEmail(email: string): string | null {
  return SYNTHETIC_JELLYFIN_EMAIL_RE.exec(email)?.[1] ?? null;
}

// Set once the synthetic-email backfill below has run. Read only by it.
export const JELLYFIN_SYNTHETIC_BACKFILL_KEY = "jellyfinSyntheticEmailBackfillAt";

export interface JellyfinIdentityBackfillResult {
  /** Rows given a jellyfinUserId from their synthetic address. */
  boundFromEmail: number;
  /** Synthetic-address rows left alone: they also carry a password, a Plex id or an OIDC binding, or another row already holds the id. */
  skippedFromEmail: number;
  /** Rows given a jellyfinInstance from their first-seen evidence. */
  boundInstance: number;
}

// Boot task (instrumentation.ts), two steps:
//
// 1. ONCE EVER (marker-guarded): rows that still identify as Jellyfin only by
//    the synthetic `jellyfin-<id>@jellyfin.local` address get that id written
//    to jellyfinUserId. Sign-in no longer falls back to the address, because it
//    bound a login to ANY row carrying it — a delegate- or OIDC-created one
//    included. Only rows shaped like a Jellyfin-provisioned account qualify (no
//    password, no Plex id, no OIDC binding); the rest are counted and logged
//    for an admin, never bound.
// 2. EVERY BOOT: rows with a jellyfinUserId but no jellyfinInstance take the
//    instance their id was first seen on. A row with no evidence stays null and
//    adopts the instance of its next sign-in (findOrCreateJellyfinUser).
export async function backfillJellyfinIdentities(): Promise<JellyfinIdentityBackfillResult> {
  const fromEmail = await backfillFromSyntheticEmails();
  return { ...fromEmail, boundInstance: await backfillFirstSeenInstances() };
}

// Step 1. One conditional write per eligible row, in turn: each row takes its
// OWN id, and a P2002 (another row already holds it) skips just that row. It
// runs once ever, behind the marker, so the serial cost is paid one time.
async function backfillFromSyntheticEmails(): Promise<Omit<JellyfinIdentityBackfillResult, "boundInstance">> {
  const result = { boundFromEmail: 0, skippedFromEmail: 0 };
  const marker = await prisma.setting.findUnique({ where: { key: JELLYFIN_SYNTHETIC_BACKFILL_KEY } });
  if (marker?.value) return result;

  const syntheticWhere = { jellyfinUserId: null, email: { endsWith: "@jellyfin.local" } } satisfies Prisma.UserWhereInput;
  const [eligible, ineligible] = await Promise.all([
    prisma.user.findMany({
      where: { ...syntheticWhere, passwordHash: null, plexUserId: null, accounts: { none: { provider: "oidc" } } },
      select: { id: true, email: true },
    }),
    prisma.user.count({
      where: {
        ...syntheticWhere,
        OR: [{ passwordHash: { not: null } }, { plexUserId: { not: null } }, { accounts: { some: { provider: "oidc" } } }],
      },
    }),
  ]);
  result.skippedFromEmail += ineligible;
  for (const row of eligible) {
    const jellyfinUserId = jellyfinIdFromSyntheticEmail(row.email);
    if (!jellyfinUserId) {
      result.skippedFromEmail++;
      continue;
    }
    try {
      // Conditional on the column still being null, so a sign-in that bound
      // the row meanwhile is never overwritten.
      const { count } = await prisma.user.updateMany({
        where: { id: row.id, jellyfinUserId: null },
        data: { jellyfinUserId },
      });
      result.boundFromEmail += count;
    } catch (err) {
      // P2002: another row already holds this id. Leave both for an admin.
      if (isPrismaErrorCode(err, "P2002")) {
        result.skippedFromEmail++;
        continue;
      }
      throw err;
    }
  }
  if (result.skippedFromEmail > 0) {
    console.warn(
      `[jellyfin-identity] ${result.skippedFromEmail} account(s) carry a jellyfin-<id>@jellyfin.local address but were not bound to that Jellyfin id (they also have a password, a Plex id or an OIDC binding, or another account holds the id). That Jellyfin user's sign-in is refused until an admin resolves it.`,
    );
  }
  await prisma.setting.upsert({
    where: { key: JELLYFIN_SYNTHETIC_BACKFILL_KEY },
    create: { key: JELLYFIN_SYNTHETIC_BACKFILL_KEY, value: new Date().toISOString() },
    update: {},
  });
  return result;
}

// The `in` lists below come from the user table, so they are read and written
// in chunks under Postgres's bind-parameter limit (guardrail 23c).
const ID_CHUNK = 5_000;

// Step 2. Every unbound row takes the instance its id was first seen on; one
// conditional write per instance (per chunk), not one per user.
async function backfillFirstSeenInstances(): Promise<number> {
  const unbound = await prisma.user.findMany({
    where: { jellyfinUserId: { not: null }, jellyfinInstance: null },
    select: { id: true, jellyfinUserId: true },
  });
  if (unbound.length === 0) return 0;
  const jellyfinIds = unbound.flatMap((u) => (u.jellyfinUserId ? [u.jellyfinUserId] : []));
  const firstSeen = new Map<string, string>();
  for (let i = 0; i < jellyfinIds.length; i += ID_CHUNK) {
    const evidence = await prisma.mediaServerUser.findMany({
      where: { source: "jellyfin", sourceUserId: { in: jellyfinIds.slice(i, i + ID_CHUNK) } },
      orderBy: [{ createdAt: "asc" }, { serverInstance: "asc" }],
      select: { sourceUserId: true, serverInstance: true },
    });
    for (const row of evidence) {
      if (!firstSeen.has(row.sourceUserId)) firstSeen.set(row.sourceUserId, row.serverInstance);
    }
  }
  const byInstance = new Map<string, string[]>();
  for (const u of unbound) {
    const instance = u.jellyfinUserId ? firstSeen.get(u.jellyfinUserId) : undefined;
    if (instance === undefined) continue;
    const ids = byInstance.get(instance);
    if (ids) ids.push(u.id);
    else byInstance.set(instance, [u.id]);
  }
  let bound = 0;
  for (const [instance, ids] of byInstance) {
    for (let i = 0; i < ids.length; i += ID_CHUNK) {
      const { count } = await prisma.user.updateMany({
        where: { id: { in: ids.slice(i, i + ID_CHUNK) }, jellyfinInstance: null },
        data: { jellyfinInstance: instance },
      });
      bound += count;
    }
  }
  return bound;
}

// ── A slug reused by a DIFFERENT Jellyfin server ────────────────────────────
// The binding above names a slug, and a slug outlives its server: de-register
// "remote", register another server under "remote", and every account bound to
// the first one — and every soft-deleted MediaServerUser row (first-seen
// evidence, guardrail 28) — would read as the new server's. Its operator could
// mint a user carrying a bound account's id (an ADMIN's) and sign in as it.
//
// So each time a slug stops pointing at a server — the server is de-registered
// (media-instances route), or the server Id read at its address changes (an
// address saved that reaches another server, or the sync reading a new Id) —
// the server Id it had (`jellyfin<Slug>ServerId`, stamped by the library sync)
// is appended here with the time. An address edit alone retires nothing: the
// address is compared by string (http→https, a typo fixed, an IP for a
// hostname all differ), so the Ids decide. An identity whose evidence on the slug PREDATES
// such a retirement belongs to the server retired then, and signs in through
// the slug only while the slug's current server Id is that same Id. Re-adding
// the SAME server (or moving it to a new address) therefore keeps working once
// its Id is stamped again; identities first seen after the change are the new
// server's own and are not affected. The record is never deleted: the bindings
// it protects never are either.
//
// What it does NOT prove: a server's Id is public (`/System/Info/Public`, and
// it rides every Swiftfin link), so a hostile server that knows the old Id can
// report it. This stops a different server inheriting the bindings by default;
// it is not a cryptographic identity.
//
// An UNKNOWN Id fails OPEN, on purpose. A retirement is written only with the
// retired server's Id (the stamp, else a live read of its address); when
// neither is known nothing is recorded. An entry without an Id — written by an
// earlier version — names no server, so nothing could ever match it: it
// refused every identity older than it, admins included, forever. Such entries
// are ignored on read. The cost is bounded by the note above: the only server
// that gains from it is one whose operator could report the old Id anyway.

/** The Setting row listing the servers a Jellyfin slug has pointed at before. */
export function jellyfinRetiredServersKey(slug: string): string {
  return `jellyfinRetiredServers:${slug}`;
}

// Retirements kept per slug. Each one is an admin action, so this bounds a
// pathological history, not a real one; an identity older than the oldest kept
// entry is judged by that entry (and refused unless its Id matches).
const MAX_RETIRED_SERVERS = 50;

type RetiredServer = { serverId: string | null; at: string };

// null = unreadable: the caller fails closed (34e: an unreadable value refuses).
function parseRetiredServers(value: string): RetiredServer[] | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return null;
    const out: RetiredServer[] = [];
    for (const entry of parsed) {
      if (entry === null || typeof entry !== "object") return null;
      const { serverId, at } = entry as Record<string, unknown>;
      if ((serverId !== null && typeof serverId !== "string") || typeof at !== "string" || !Number.isFinite(Date.parse(at))) return null;
      out.push({ serverId, at });
    }
    return out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  } catch {
    return null;
  }
}

/**
 * Records that `slug` no longer points at the server `serverId`, in the
 * caller's transaction, one query at a time (guardrail 23c). A null Id records
 * nothing (see above: an unknown server fails open).
 */
export async function recordJellyfinServerRetiredInTx(tx: PrismaTxClient, slug: string, serverId: string | null, now: Date = new Date()): Promise<void> {
  if (!serverId) return;
  const key = jellyfinRetiredServersKey(slug);
  const stored = await tx.setting.findUnique({ where: { key }, select: { value: true } });
  // An unreadable list is replaced by the new entry rather than kept: its
  // entries can't be judged, and the new one is at least true. Identities older
  // than it are then judged by it (refused unless the Id matches). Id-less
  // entries are dropped on the way: they are ignored on read anyway.
  const list = ((stored ? parseRetiredServers(stored.value) : null) ?? []).filter((r) => r.serverId !== null);
  list.push({ serverId, at: now.toISOString() });
  const value = JSON.stringify(list.slice(-MAX_RETIRED_SERVERS));
  await tx.setting.upsert({ where: { key }, create: { key, value }, update: { value } });
}

/**
 * Locks the slug's Jellyfin address row for the rest of the transaction and
 * answers its value ("" when there is none). Every writer of the slug's server
 * Id stamp takes it first — the saves that change the address and the
 * stamper — so a stamp read from one address can never land after a save that
 * moved the slug elsewhere (or the save decide on a stamp about to change).
 */
export async function lockJellyfinUrlInTx(tx: PrismaTxClient, slug: string): Promise<string> {
  const rows = await tx.$queryRaw<Array<{ value: string }>>(
    Prisma.sql`SELECT "value" FROM "Setting" WHERE "key" = ${jellyfinSettingKey(slug, "Url")} FOR UPDATE`,
  );
  return rows[0]?.value ?? "";
}

/**
 * The server Ids read, before the transaction, at a slug's stored address and
 * at the address being saved (null = no usable answer). `from`/`to` are the
 * addresses read; the transaction uses an Id only while they still match.
 */
export type JellyfinAddressProbe = { from: string; to: string; fromId: string | null; toId: string | null };

/**
 * A save changes a slug's Jellyfin address from `storedUrl` (read under
 * lockJellyfinUrlInTx) to `nextUrl`. Settles the server Id stamp in the
 * caller's transaction, BEFORE the address row is written, and answers whether
 * the address needs stamping after the commit:
 *  - the new address's Id is known: a different Id from the old server's
 *    (stamp, else a live read of the old address) retires the old one; the new
 *    Id is stamped in the same transaction. The same Id retires nothing.
 *  - the new address could not be read: the old server's Id is retired and
 *    its stamp deleted (fail closed). The stamp after the commit or the next
 *    sync writes the Id it reads; the same Id admits the old identities again,
 *    another keeps them refused.
 *  - the old server's Id is unknown: nothing is retired (fail open, see above).
 *  - the address cleared: the stamp is kept, and the address saved next is judged
 *    against it by the rules above.
 *  - no address and no stamp: a first save, nothing to retire.
 */
export async function settleJellyfinAddressChangeInTx(
  tx: PrismaTxClient,
  slug: string,
  storedUrl: string,
  nextUrl: string,
  probe: JellyfinAddressProbe | undefined,
  now: Date = new Date(),
): Promise<boolean> {
  if (nextUrl === "") return false;
  if (sameServerUrl(storedUrl, nextUrl)) return false;
  const stampKey = jellyfinSettingKey(slug, "ServerId");
  const stamp = (await tx.setting.findUnique({ where: { key: stampKey }, select: { value: true } }))?.value || null;
  if (storedUrl === "" && stamp === null) return true;
  const fits = probe !== undefined && sameServerUrl(probe.from, storedUrl) && sameServerUrl(probe.to, nextUrl);
  const oldId = stamp ?? (fits ? probe.fromId : null);
  const newId = fits ? probe.toId : null;
  if (newId === null) {
    // The slug may now reach another server, and nothing says which: retire the
    // old one and drop its stamp, so sign-in of the old server's identities
    // fails closed (jellyfinIdentityFromRetiredServer: no current Id refuses)
    // until a read of the new address stamps an Id. When that Id is the old one
    // after all (the address was only briefly unreachable), the retirement
    // names the current server and admits its identities again. An old Id that
    // is unknown retires nothing (no Id-less entry, see above).
    if (oldId !== null) {
      await recordJellyfinServerRetiredInTx(tx, slug, oldId, now);
      if (stamp !== null) await tx.setting.deleteMany({ where: { key: stampKey } });
    }
    return true;
  }
  if (oldId !== null && oldId !== newId) await recordJellyfinServerRetiredInTx(tx, slug, oldId, now);
  if (stamp !== newId) await tx.setting.upsert({ where: { key: stampKey }, create: { key: stampKey, value: newId }, update: { value: newId } });
  return false;
}

/**
 * A de-registered slug: retires the server it pointed at (its stamp, else the
 * Id read live at its stored address before the transaction), BEFORE the stamp
 * is deleted with the slug's other keys. Takes the address row's lock.
 */
export async function retireRemovedJellyfinInTx(tx: PrismaTxClient, slug: string, probe: JellyfinAddressProbe | undefined): Promise<void> {
  // The address row is locked FIRST, as every stamp writer does (the stamper
  // locks it before it touches the stamp or this list): taking the list's row
  // first here would close a lock cycle with a stamp in flight.
  const storedUrl = await lockJellyfinUrlInTx(tx, slug);
  const stamp = (await tx.setting.findUnique({ where: { key: jellyfinSettingKey(slug, "ServerId") }, select: { value: true } }))?.value || null;
  const live = probe !== undefined && storedUrl !== "" && sameServerUrl(probe.from, storedUrl) ? probe.fromId : null;
  await recordJellyfinServerRetiredInTx(tx, slug, stamp ?? live);
}

/**
 * True when a sign-in of `jellyfinUserId` through `instance` rests on evidence
 * or a binding from a server that slug no longer points at (see above): the
 * identity's oldest trace on the slug predates a retirement whose server Id is
 * not the slug's current one, or the current Id is unknown (fail closed; the
 * next library sync stamps it). False with no retirement on record, and for an
 * identity whose only later retirements carry no Id (see above).
 */
export async function jellyfinIdentityFromRetiredServer(
  jellyfinUserId: string,
  instance: string,
  bound: { createdAt?: Date | null; jellyfinInstance: string | null } | null,
): Promise<boolean> {
  const record = await prisma.setting.findUnique({ where: { key: jellyfinRetiredServersKey(instance) }, select: { value: true } });
  if (!record) return false;
  const evidence = await prisma.mediaServerUser.findFirst({
    where: { source: "jellyfin", serverInstance: instance, sourceUserId: jellyfinUserId },
    orderBy: [{ createdAt: "asc" }],
    select: { createdAt: true },
  });
  const traces = [evidence?.createdAt, bound?.jellyfinInstance === instance ? bound.createdAt : undefined]
    .filter((d): d is Date => d instanceof Date && Number.isFinite(d.getTime()))
    .map((d) => d.getTime());
  // A bound row with no readable creation time still predates nothing we can
  // place: judge it by the oldest retirement.
  const boundWithoutTime = bound?.jellyfinInstance === instance && !(bound.createdAt instanceof Date);
  if (traces.length === 0 && !boundWithoutTime) return false;
  const retired = parseRetiredServers(record.value);
  if (retired === null) return true;
  const since = traces.length > 0 ? Math.min(...traces) : Number.NEGATIVE_INFINITY;
  // Id-less entries are skipped: they name no server (see above).
  const era = retired.find((r) => r.serverId !== null && Date.parse(r.at) > since);
  if (!era) return false;
  const current = await prisma.setting.findUnique({ where: { key: jellyfinSettingKey(instance, "ServerId") }, select: { value: true } });
  return !current?.value || current.value !== era.serverId;
}
