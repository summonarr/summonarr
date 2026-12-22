// Library diff — the pure rules for ordering the Plex/Jellyfin difference lists
// and for saying WHY a title sits on one server only (no I/O; the page feeds it).
//
// Why it exists:
// - The "only on X" lists used to be sorted by a bare localeCompare with no
//   tie-break, so rows of one title on two servers (or two identical titles)
//   swapped places between renders, and the rows that need an admin's attention
//   (a wrong match) were buried among plain misses.
// - On a mirrored setup (both servers read the same files) a title that is on
//   one server only is never random: the other server either holds the SAME
//   file under a different TMDB id, lists the folder with no TMDB id at all, or
//   does not have the file. Telling those apart is the source of the diff.
import { fileName, folderKey, folderYear as folderNameYear, ownFolder, type MatchMediaType } from "./library-match";
import { isMediaFileName } from "./library-paths";

export type DiffSourceKind =
  /** The other server holds this very file/folder, matched to a different TMDB id. */
  | "idMismatch"
  /** The other server lists this folder but the sync dropped it: no TMDB id. */
  | "unmatched"
  /** The other server has nothing at this path: not scanned, not shared, or not synced. */
  | "notOnOther"
  /** The item has no file path, so it cannot be compared with the other server. */
  | "noPath";

export interface DiffSource {
  kind: DiffSourceKind;
  /** idMismatch only: what the other server matched the same file to. */
  otherTmdbId?: number;
  otherTitle?: string | null;
  otherServerInstance?: string;
}

export interface OtherSidePathEntry {
  tmdbId: number;
  mediaType: "MOVIE" | "TV";
  serverInstance: string;
  title: string | null;
}

/**
 * Why `item` is on one server only.
 * - matchKey: the item's relative-path join key (null/"" when it has no usable path)
 * - otherByPath: the OTHER server's rows keyed by the same join key
 * - folder: the item's unmatchedLookupKey (a folder, or a loose file in its folder)
 * - otherUnmatchedFolders: what the other server lists WITHOUT a TMDB id (unmatchedPathKeys)
 */
export function diffSourceFor(
  matchKey: string | null,
  folder: string | null,
  mediaType: "MOVIE" | "TV",
  otherByPath: ReadonlyMap<string, OtherSidePathEntry>,
  otherUnmatchedFolders: ReadonlySet<string>,
): DiffSource {
  if (!matchKey) return { kind: "noPath" };
  const hit = otherByPath.get(matchKey);
  if (hit) {
    return {
      kind: "idMismatch",
      otherTmdbId: hit.tmdbId,
      otherTitle: hit.title,
      otherServerInstance: hit.serverInstance,
    };
  }
  if (folder && otherUnmatchedFolders.has(`${mediaType}:${folder}`)) return { kind: "unmatched" };
  return { kind: "notOnOther" };
}

// "Movies/junk.mkv": a file named inside its folder. A folder name holds no
// "/", so this never equals a plain folder key.
const fileInFolderKey = (folder: string, file: string) => `${folderKey(folder)}/${folderKey(file)}`;

/**
 * What one server lists WITHOUT a TMDB id, as `<mediaType>:<key>`: each item's
 * folder and, for a file, the file in that folder. Look a row up by its
 * unmatchedLookupKey.
 */
export function unmatchedPathKeys(flags: Iterable<{ mediaType: MatchMediaType; folder: string | null; file: string | null }>): Set<string> {
  const out = new Set<string>();
  for (const f of flags) {
    if (!f.folder) continue;
    out.add(`${f.mediaType}:${folderKey(f.folder)}`);
    if (f.file) out.add(`${f.mediaType}:${fileInFolderKey(f.folder, f.file)}`);
  }
  return out;
}

/** The folders that hold the files of two or more movies: a library root, never one title's folder. */
export function sharedMovieFolders(rows: Iterable<{ tmdbId: number; mediaType: MatchMediaType; filePath: string | null }>): Set<string> {
  const holder = new Map<string, number>();
  const shared = new Set<string>();
  for (const r of rows) {
    const folder = r.mediaType === "MOVIE" ? ownFolder(r.filePath, "MOVIE") : null;
    if (!folder) continue;
    const key = folderKey(folder);
    const seen = holder.get(key);
    if (seen === undefined) holder.set(key, r.tmdbId);
    else if (seen !== r.tmdbId) shared.add(key);
  }
  return shared;
}

/**
 * The key an item is looked up by in unmatchedPathKeys: its title folder, or —
 * for a movie lying loose in a library root (no folder left after the mount, or
 * a folder other movies share) — the file itself. By the root folder alone, one
 * unmatched loose file spoke for every movie in the library.
 */
export function unmatchedLookupKey(
  item: { mediaType: MatchMediaType; filePath: string | null },
  matchKey: string | null,
  sharedFolders: ReadonlySet<string>,
): string | null {
  if (!matchKey) return null;
  if (item.mediaType === "TV") return folderKey(matchKey);
  const folder = ownFolder(item.filePath, "MOVIE");
  if (!folder) return null;
  const file = fileName(item.filePath, "MOVIE");
  const loose = file !== null && (!matchKey.includes("/") || sharedFolders.has(folderKey(folder)));
  return loose ? fileInFolderKey(folder, file) : folderKey(folder);
}

export interface DiffSortable {
  tmdbId: number;
  mediaType: "MOVIE" | "TV";
  serverInstance: string;
  title: string | null;
  arrMismatch: boolean;
  diffSource: DiffSource | null;
}

/** A row an admin can act on: the library disagrees with Radarr/Sonarr or with the other server's id. */
export function needsAttention(item: Pick<DiffSortable, "arrMismatch" | "diffSource">): boolean {
  return item.arrMismatch || item.diffSource?.kind === "idMismatch" || item.diffSource?.kind === "unmatched";
}

/**
 * Attention rows first, then titled rows, then by title (numeric, accent- and
 * case-insensitive), with tmdbId / mediaType / serverInstance as the tie-break so
 * the order is the same on every render.
 */
export function makeDiffComparator(collator: Intl.Collator) {
  return (a: DiffSortable, b: DiffSortable): number => {
    const attn = Number(needsAttention(b)) - Number(needsAttention(a));
    if (attn !== 0) return attn;
    const aHas = !!a.title;
    const bHas = !!b.title;
    if (aHas !== bHas) return aHas ? -1 : 1;
    const byTitle = collator.compare(a.title ?? "", b.title ?? "");
    if (byTitle !== 0) return byTitle;
    if (a.tmdbId !== b.tmdbId) return a.tmdbId - b.tmdbId;
    if (a.mediaType !== b.mediaType) return a.mediaType < b.mediaType ? -1 : 1;
    return a.serverInstance < b.serverInstance ? -1 : a.serverInstance > b.serverInstance ? 1 : 0;
  };
}

/** Bad matches: ones Radarr/Sonarr can settle first (they have a Fix), then by path. */
export function makeBadMatchComparator(collator: Intl.Collator) {
  return (
    a: { relativePath: string; arrVerdict: "plex" | "jellyfin" | null },
    b: { relativePath: string; arrVerdict: "plex" | "jellyfin" | null },
  ): number => {
    const fix = Number(b.arrVerdict !== null) - Number(a.arrVerdict !== null);
    if (fix !== 0) return fix;
    const byPath = collator.compare(a.relativePath, b.relativePath);
    return byPath !== 0 ? byPath : a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0;
  };
}

type BadMatchKeys = { plexRatingKey: string | null; jellyfinItemId: string | null };

/** The item key a bad match's side is fixed by; null when the row has none yet (its card says "re-sync to fix"). */
export function badMatchSideKey(m: BadMatchKeys, side: "plex" | "jellyfin"): string | null {
  return (side === "plex" ? m.plexRatingKey : m.jellyfinItemId) || null;
}

/**
 * A bad match the bulk "Fix all" may send: Radarr/Sonarr named the wrong side
 * and the id it belongs to, and that side has its item key — the rule the card
 * applies before it offers a Fix. Without the key fix-match can only answer
 * "re-sync first", so sending it is a predictable failure.
 */
export function fixAllEligible<M extends BadMatchKeys & { arrVerdict: "plex" | "jellyfin" | null; arrTmdbId: number | null }>(
  m: M,
): m is M & { arrVerdict: "plex" | "jellyfin"; arrTmdbId: number } {
  return m.arrVerdict !== null && m.arrTmdbId !== null && badMatchSideKey(m, m.arrVerdict) !== null;
}

type BadMatchFixSide = { tmdbId: number; mediaType: "MOVIE" | "TV"; serverInstance: string };

/**
 * The fix-match request a bad match's WRONG side is fixed by (the bulk Fix
 * all). It names the one copy the conflict is about (`onlyKeys`): the wrong
 * side's row may hold other copies that are correctly matched (guardrail
 * 37/37c), and a plain title-mode fix rematches every copy holding the id.
 * `serverInstance` is omitted for the default server so that body stays as it
 * was; without it on a named server the route would remap the default one.
 */
export function badMatchFixRequest(
  m: BadMatchKeys & { arrVerdict: "plex" | "jellyfin"; arrTmdbId: number; plex: BadMatchFixSide; jellyfin: BadMatchFixSide },
): {
  server: "plex" | "jellyfin"; tmdbId: number; mediaType: "MOVIE" | "TV"; correctTmdbId: number; serverInstance?: string; onlyKeys: string[];
} {
  const side = m.arrVerdict;
  const wrong = m[side];
  const key = badMatchSideKey(m, side);
  return {
    server: side,
    tmdbId: wrong.tmdbId,
    mediaType: wrong.mediaType,
    correctTmdbId: m.arrTmdbId,
    ...(wrong.serverInstance ? { serverInstance: wrong.serverInstance } : {}),
    onlyKeys: key ? [key] : [],
  };
}

export function diffCollator(locale: string): Intl.Collator {
  try {
    return new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
  } catch {
    return new Intl.Collator("en", { numeric: true, sensitivity: "base" });
  }
}

/**
 * The "(YYYY)" in a path's folder names, deepest folder first — Radarr/Sonarr's
 * "Title (2017)" layout, each folder read by the match check's own rule. null
 * when no folder carries one (a file name is not read: "Film.2017.1080p.mkv"
 * years are too often a different number). A show's join key is its bare folder,
 * so the last segment is dropped only when it names a file.
 */
export function folderYear(relativePath: string): number | null {
  const folders = relativePath.replace(/\\/g, "/").split("/").filter(Boolean);
  if (isMediaFileName(folders[folders.length - 1] ?? "")) folders.pop();
  for (let i = folders.length - 1; i >= 0; i--) {
    const year = folderNameYear(folders[i]);
    if (year !== null) return year;
  }
  return null;
}

/**
 * When Radarr/Sonarr can't referee a bad match, the folder's year often can: one
 * side's year fits it and the other's is two or more years off. A hint only —
 * the admin still picks which side to fix. null whenever it isn't clear-cut.
 */
export function suggestWrongSide(
  relativePath: string,
  plexYear: string | null,
  jellyfinYear: string | null,
): { wrong: "plex" | "jellyfin"; year: number } | null {
  const fy = folderYear(relativePath);
  const py = plexYear ? Number.parseInt(plexYear, 10) : NaN;
  const jy = jellyfinYear ? Number.parseInt(jellyfinYear, 10) : NaN;
  if (fy === null || Number.isNaN(py) || Number.isNaN(jy)) return null;
  // parseInt yields integers, so "doesn't fit" is already two or more years off.
  const plexFits = Math.abs(py - fy) <= 1;
  const jellyfinFits = Math.abs(jy - fy) <= 1;
  if (plexFits && !jellyfinFits) return { wrong: "jellyfin", year: fy };
  if (jellyfinFits && !plexFits) return { wrong: "plex", year: fy };
  return null;
}
