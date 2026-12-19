import { NextResponse } from "next/server";
import { withAuth } from "@/lib/api-auth";
import { maintenanceGuard } from "@/lib/maintenance";
import { parsePageParam } from "@/lib/pagination";
import { readJsonCapped } from "@/lib/body-size";
import { prisma } from "@/lib/prisma";
import type { Prisma } from "@/generated/prisma";
import { checkRateLimit } from "@/lib/rate-limit";
import { sanitizeOptional } from "@/lib/sanitize";
import { isTmdbIdInRange } from "@/lib/tmdb-id";
import { translatorForRequest } from "@/lib/i18n/server-locale";
import { isPrismaErrorCode } from "@/lib/prisma-errors";
import { tmdbImagePathOrNull } from "@/lib/tmdb-image-path";

const PAGE_SIZE = 60;
const SELECT = { tmdbId: true, mediaType: true, title: true, posterPath: true, createdAt: true } as const;

// GET — the caller's own "not interested" list (newest first).
export const GET = withAuth(async (req, _ctx, session) => {
  const t = translatorForRequest(req);
  if (!checkRateLimit(`hidden-list:${session.user.id}`, 60, 60_000)) {
    return NextResponse.json({ error: t("apiUser.common.tooManyRequests") }, { status: 429 });
  }

  const sp = req.nextUrl.searchParams;
  const page = parsePageParam(sp);

  const where: Prisma.HiddenItemWhereInput = { userId: session.user.id };
  const [items, total] = await Promise.all([
    prisma.hiddenItem.findMany({
      where,
      select: SELECT,
      // The id breaks createdAt ties, so a page boundary is stable.
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
    }),
    prisma.hiddenItem.count({ where }),
  ]);

  return NextResponse.json({ items, total, page, pageSize: PAGE_SIZE });
});

// POST — hide { tmdbId, mediaType }. title/posterPath are optional (the card/detail
// already has them); we do NOT verify against TMDB so a "not interested" tap is
// instant and never fails on an upstream outage.
export const POST = withAuth(async (req, _ctx, session) => {
  const t = translatorForRequest(req);
  // A personal write: refused during maintenance like the watchlist's. GET
  // stays open.
  const maint = await maintenanceGuard(session);
  if (maint) return maint;
  if (!checkRateLimit(`hidden:${session.user.id}`, 60, 60_000)) {
    return NextResponse.json({ error: t("apiUser.common.tooManyRequestsLater") }, { status: 429 });
  }

  const parsed = await readJsonCapped<{ tmdbId?: number; mediaType?: string; title?: string; posterPath?: unknown }>(req, 16384);
  if (parsed instanceof NextResponse) return parsed;
  const { tmdbId, mediaType } = parsed;

  if (!tmdbId || !mediaType) {
    return NextResponse.json({ error: t("apiUser.common.tmdbIdMediaTypeRequired") }, { status: 400 });
  }
  if (!Number.isInteger(tmdbId) || tmdbId <= 0) {
    return NextResponse.json({ error: t("apiUser.common.tmdbIdPositive") }, { status: 400 });
  }
  if (!isTmdbIdInRange(tmdbId)) {
    return NextResponse.json({ error: t("apiUser.common.tmdbIdOutOfRange") }, { status: 400 });
  }
  if (mediaType !== "MOVIE" && mediaType !== "TV") {
    return NextResponse.json({ error: t("apiUser.common.mediaTypeInvalid") }, { status: 400 });
  }

  const title = (sanitizeOptional(parsed.title) ?? "").slice(0, 500);
  // Concatenated into image.tmdb.org URLs when the list renders: anything but a
  // plain TMDB path ("/abc.jpg") is dropped rather than stored.
  const posterPath = tmdbImagePathOrNull(parsed.posterPath);

  try {
    const item = await prisma.hiddenItem.create({
      data: { tmdbId, mediaType, title, posterPath, userId: session.user.id },
      select: SELECT,
    });
    return NextResponse.json(item, { status: 201 });
  } catch (err) {
    if (isPrismaErrorCode(err, "P2002")) {
      return NextResponse.json({ error: t("apiUser.hidden.alreadyHidden") }, { status: 409 });
    }
    throw err;
  }
});

// DELETE — un-hide ?tmdbId=&mediaType=. deleteMany so a missing row is an
// idempotent no-op success (toggle-off).
export const DELETE = withAuth(async (req, _ctx, session) => {
  const t = translatorForRequest(req);
  // A personal write: refused during maintenance like the watchlist's. GET
  // stays open.
  const maint = await maintenanceGuard(session);
  if (maint) return maint;
  if (!checkRateLimit(`hidden-del:${session.user.id}`, 60, 60_000)) {
    return NextResponse.json({ error: t("apiUser.common.tooManyRequests") }, { status: 429 });
  }

  const sp = req.nextUrl.searchParams;
  const tmdbId = Number(sp.get("tmdbId"));
  const mediaType = sp.get("mediaType");
  if (!Number.isInteger(tmdbId) || tmdbId <= 0) {
    return NextResponse.json({ error: t("apiUser.common.tmdbIdPositive") }, { status: 400 });
  }
  if (!isTmdbIdInRange(tmdbId)) {
    return NextResponse.json({ error: t("apiUser.common.tmdbIdOutOfRange") }, { status: 400 });
  }
  if (mediaType !== "MOVIE" && mediaType !== "TV") {
    return NextResponse.json({ error: t("apiUser.common.mediaTypeInvalid") }, { status: 400 });
  }

  await prisma.hiddenItem.deleteMany({ where: { userId: session.user.id, tmdbId, mediaType } });
  return NextResponse.json({ ok: true });
});
