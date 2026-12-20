// The Plex and Jellyfin library pickers' selection. Pure so the rules are
// unit-tested; the pickers are client components the test loader can't import.
//
// The stored value is a comma-separated id list, and an empty list means "sync
// every library" (the settings route's CLEARABLE meaning, which each picker
// promises when no box is ticked).

/** The ids in a stored `plexLibraries` / `jellyfinLibraries` value. */
export function parseLibrarySelection(raw: string): string[] {
  return raw.split(",").map((id) => id.trim()).filter(Boolean);
}

/**
 * The selected ids the server still lists, in selection order. An id the
 * server no longer has (a library deleted or recreated, or the URL now points
 * at another server) has no checkbox, so it can't be seen or unticked, yet the
 * sync reads any non-empty list as a strict filter: a list of only such ids
 * synced nothing. Call it only with a list that LOADED — never while loading or
 * after an error, or an outage would wipe the selection. Dropping every id
 * leaves [], which means "every library".
 */
export function reconcileLibrarySelection(selected: Iterable<string>, available: Iterable<string>): string[] {
  const known = new Set(available);
  return [...new Set(selected)].filter((id) => known.has(id));
}

/** The selected ids the server no longer lists, in selection order. */
export function staleLibraryIds(selected: Iterable<string>, available: Iterable<string>): string[] {
  const known = new Set(available);
  return [...new Set(selected)].filter((id) => !known.has(id));
}

/**
 * The selection a picker SAVES. A stale id (a library the server no longer
 * lists) is kept beside any listed one: Plex gives a recreated library a new
 * key, and the sync guard (plex-sync-guard.ts) holds the instance only while
 * the old key is still saved — dropping it would turn "the library came back
 * under a new key" into "the admin deselected it" and let the next sync wipe
 * that type. A stale id matches nothing, so keeping it narrows nothing.
 * Only an ALL-stale selection is dropped, to [] ("every library"): kept, it
 * would filter the sync down to nothing.
 */
export function librarySelectionToSave(selected: Iterable<string>, available: Iterable<string>): string[] {
  const unique = [...new Set(selected)];
  const known = new Set(available);
  return unique.some((id) => known.has(id)) ? unique : [];
}

/** Whether two selections hold the same ids (order is not a change). */
export function sameLibrarySelection(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((id) => right.has(id));
}

/**
 * Whether a picker has something to save: what it would save differs from the
 * stored ids AS STORED. A mixed list keeps its stale ids on save, so those alone
 * never enable Save. An ALL-stale stored list saves as [] ("every library"),
 * which IS a change: the sync reads the stored ids as a strict filter and
 * matches nothing, so Save must clear it. Comparing against the stored list
 * read through `librarySelectionToSave` would collapse it to [] too and lock
 * Save for good.
 */
export function librarySelectionDirty(selected: Iterable<string>, stored: string, available: Iterable<string>): boolean {
  return !sameLibrarySelection(librarySelectionToSave(selected, available), parseLibrarySelection(stored));
}
