import { NextResponse } from "next/server";
import { withAuth } from "@/lib/api-auth";
import { prisma } from "@/lib/prisma";
import { fetchUnifiedRatings } from "@/lib/omdb-availability";
import { checkRateLimit } from "@/lib/rate-limit";
import { tooManyRequests } from "@/lib/http";
import { isTmdbIdInRange } from "@/lib/tmdb-id";
import { translatorForRequest } from "@/lib/i18n/server-locale";
import { coldLookupAdmitter } from "@/lib/ratings-cold-budget";

// GET /api/ratings?id=&type= — external ratings for a single title. MDBList is
// tried first (richer field set); OMDB is the fallback whenever MDBList can't
// serve the item — no key configured, a genuine miss, or a quota lockout — the
// same policy as the batch path (attachRatingsUnified). The payload always
// follows the MdblistRatings shape; an OMDB hit fills the fields it lacks with
// null.
export const GET = withAuth(async (req, _ctx, session) => {
  const t = translatorForRequest(req);
  if (!checkRateLimit(`ratings:${session.user.id}`, 60, 60_000)) {
    return tooManyRequests(60, t("apiUser.common.tooManyRequestsLater"));
  }

  const { searchParams } = req.nextUrl;
  const id = searchParams.get("id");
  const type = searchParams.get("type");

  if (!id || !type || (type !== "movie" && type !== "tv")) {
    return NextResponse.json({ error: t("apiUser.ratings.invalidIdType") }, { status: 400 });
  }

  const numericId = Number(id);
  if (!Number.isFinite(numericId) || numericId <= 0 || !isTmdbIdInRange(numericId)) {
    return NextResponse.json({ error: t("apiUser.common.idPositive") }, { status: 400 });
  }

  // TTL bucketing: fetchUnifiedRatings keys its ratings-cache TTLs off the
  // release date — passing none pinned every title this route warmed into the
  // 30-day back-catalog bucket, fresh releases included. The core row's
  // releaseYear (one cheap PK read) is precise enough for the age buckets. A
  // title with no core row (a new release not stored yet), no usable year, or
  // a failed read gets today's date — the shortest bucket — exactly as the
  // batch route does, so an unverified date can only make the shared row
  // refresh sooner.
  const core = await prisma.tmdbMediaCore
    .findUnique({
      where: { tmdbId_mediaType: { tmdbId: numericId, mediaType: type === "movie" ? "MOVIE" : "TV" } },
      select: { releaseYear: true },
    })
    .catch((err: unknown) => {
      // Ratings still resolve without it; the cache TTL bucket falls back to
      // the shortest one.
      console.warn("[ratings] release year read failed:", err instanceof Error ? err.message : err);
      return null;
    });
  const year = core?.releaseYear;
  const releaseDate = year && /^\d{4}$/.test(year) ? `${year}-01-01` : new Date().toISOString().slice(0, 10);

  // A cold title draws on the user's cold-lookup budget (shared with the batch
  // route and the page lists); past it the answer is whatever is cached.
  const result = await fetchUnifiedRatings(numericId, type, releaseDate, undefined, {
    admitCold: coldLookupAdmitter(session.user.id),
  });
  if (result.found && result.data) return NextResponse.json(result.data);

  return NextResponse.json(null);
});
