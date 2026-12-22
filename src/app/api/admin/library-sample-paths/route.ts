import { NextResponse } from "next/server";
import { withAdmin } from "@/lib/api-auth";
import { prisma } from "@/lib/prisma";
import { DEFAULT_MEDIA_INSTANCE } from "@/lib/media-instances";
import { commonPathPrefix, stripMountPoint, tvShowFolderPath } from "@/lib/library-paths";

const SAMPLE_COUNT = 6;

// Evenly-spaced sample of mount-relative paths (up to SAMPLE_COUNT) so the UI
// shows a representative spread rather than just the first few.
function pickSamples(paths: string[], mountPoint: string): string[] {
  const relative = paths.flatMap((p) => stripMountPoint(p, mountPoint) || []);
  if (relative.length <= SAMPLE_COUNT) return relative;
  const indices = Array.from({ length: SAMPLE_COUNT }, (_, i) =>
    Math.round((i / (SAMPLE_COUNT - 1)) * (relative.length - 1))
  );
  return [...new Set(indices)].map((i) => relative[i]);
}

// Sample of distinct show folders rather than per-episode paths, so the TV
// preview lists shows instead of many files from one show. Each sample keeps
// every folder above the show ("tv/Show A", not "Show A"): the server keys a
// show on the first segment left AFTER the strip prefix, so a preview of the
// first segment alone could never show what a "tv/" prefix does.
function pickTvShowSamples(paths: string[], mountPoint: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const path of paths) {
    const showFolder = tvShowFolderPath(stripMountPoint(path, mountPoint) ?? "");
    if (showFolder && !seen.has(showFolder)) {
      seen.add(showFolder);
      result.push(showFolder);
      if (result.length >= SAMPLE_COUNT) break;
    }
  }
  return result;
}

export const GET = withAdmin(async (_req, _ctx, _session) => {
  // Scoped to the DEFAULT server instance, which is the one the shared
  // plex/jellyfin{Movie,Tv}PathStripPrefix Settings this preview accompanies
  // apply to. Mixing instances would hand commonPathPrefix two unrelated
  // bind-mount roots (/plexmedia/… and /mnt/nas/video/…), collapsing the
  // inferred mount to "" — the admin would then be shown full absolute paths
  // as if that were the default server's mount while typing a prefix against
  // it. A per-instance selector for this preview is a later, additive change.
  // Ordered, so the same library previews the same mount point and samples on
  // every call (an unordered take returns an arbitrary 500).
  const scope = { serverInstance: DEFAULT_MEDIA_INSTANCE, filePath: { not: null } } as const;
  const [plexMovieRows, plexTvRows, jellyfinMovieRows, jellyfinTvRows] = await Promise.all([
    prisma.plexLibraryItem.findMany({ where: { ...scope, mediaType: "MOVIE" }, select: { filePath: true }, orderBy: { tmdbId: "asc" }, take: 500 }),
    prisma.plexLibraryItem.findMany({ where: { ...scope, mediaType: "TV" },    select: { filePath: true }, orderBy: { tmdbId: "asc" }, take: 500 }),
    prisma.jellyfinLibraryItem.findMany({ where: { ...scope, mediaType: "MOVIE" }, select: { filePath: true }, orderBy: { tmdbId: "asc" }, take: 500 }),
    prisma.jellyfinLibraryItem.findMany({ where: { ...scope, mediaType: "TV" },    select: { filePath: true }, orderBy: { tmdbId: "asc" }, take: 500 }),
  ]);

  const plexMoviePaths    = plexMovieRows.map((r) => r.filePath!);
  const plexTvPaths       = plexTvRows.map((r) => r.filePath!);
  const jellyfinMoviePaths = jellyfinMovieRows.map((r) => r.filePath!);
  const jellyfinTvPaths   = jellyfinTvRows.map((r) => r.filePath!);

  const plexMovieMount    = commonPathPrefix(plexMoviePaths);
  const plexTvMount       = commonPathPrefix(plexTvPaths);
  const jellyfinMovieMount = commonPathPrefix(jellyfinMoviePaths);
  const jellyfinTvMount   = commonPathPrefix(jellyfinTvPaths);

  return NextResponse.json({
    plex: {
      movie: { mountPoint: plexMovieMount,    samples: pickSamples(plexMoviePaths,    plexMovieMount)    },
      tv:    { mountPoint: plexTvMount,       samples: pickTvShowSamples(plexTvPaths, plexTvMount)       },
    },
    jellyfin: {
      movie: { mountPoint: jellyfinMovieMount, samples: pickSamples(jellyfinMoviePaths, jellyfinMovieMount) },
      tv:    { mountPoint: jellyfinTvMount,    samples: pickSamples(jellyfinTvPaths,    jellyfinTvMount)    },
    },
  });
});
