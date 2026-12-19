// The hold on a whole-source TVEpisodeCache rewrite, shared by every writer that
// rebuilds a source's namespace from a union of servers: the sync orchestrator
// (sync-orchestrator-libraries.ts) and POST /api/sync/tv-episodes.
import { prisma } from "./prisma";
import { getMediaInstances } from "./media-instance-registry";
import { DEFAULT_MEDIA_INSTANCE } from "./media-instances";
import { warnOnChange } from "./log-dedup";

// TVEpisodeCache has no serverInstance column, so the whole-table rewrite also
// replaces the episodes a REGISTERED-but-unconfigured named server contributed
// (an admin mid-edit, a blanked token) — while its library rows are deliberately
// kept (guardrail 35). Hold the rewrite while such a server still holds library
// rows: its episodes stay until it is reconfigured or de-registered. The same
// predicate as the demote veto (libraryCoverage); the synthesized default ("")
// is excluded for the same reason. A failed read holds too — never rewrite on a
// guess.
//
// `readSlugs` are the servers whose episodes ARE in the union being written.
// `logScope` is the caller's log prefix (guardrail 7).
export async function unconfiguredNamedServerHoldsRows(
  source: "plex" | "jellyfin",
  readSlugs: readonly string[],
  logScope = "sync",
): Promise<boolean> {
  try {
    const read = new Set(readSlugs);
    const registered = await getMediaInstances(source);
    const missing = registered.filter((i) => i.slug !== DEFAULT_MEDIA_INSTANCE && !read.has(i.slug)).map((i) => i.slug);
    if (missing.length === 0) return false;
    const where = { serverInstance: { in: missing } };
    const held = source === "plex"
      ? await prisma.plexLibraryItem.findFirst({ where, select: { tmdbId: true } })
      : await prisma.jellyfinLibraryItem.findFirst({ where, select: { tmdbId: true } });
    if (!held) return false;
    warnOnChange(
      `episode-cache-held:${source}`,
      missing.join(","),
      `[${logScope}] ${source} episode cache not rewritten: ${missing.length} registered server(s) are not configured but still hold library rows, ` +
        "so their episodes would be wiped. Reconfigure or remove them to resume.",
    );
    return true;
  } catch (err) {
    console.warn(`[${logScope}] ${source} episode cache held: could not read the registered servers:`, err instanceof Error ? err.message : String(err));
    return true;
  }
}
