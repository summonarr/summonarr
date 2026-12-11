import { NextResponse } from "next/server";
import { withAdmin } from "@/lib/api-auth";
import { searchImportTargets } from "@/lib/arr-queue-data";
import { importFailure, serviceGate } from "@/lib/arr-queue-http";
import { crossSiteRefusal } from "@/lib/cross-site";
import { tooManyRequests } from "@/lib/http";
import { translatorForRequest } from "@/lib/i18n/server-locale";
import { checkRateLimit } from "@/lib/rate-limit";

// Each search makes the arr query its metadata service; a type-ahead needs far
// fewer than this.
const SEARCH_LIMIT_PER_MIN = 60;

// Admin → Download Queue → Import, "match to…" search (ADMIN): titles the
// INSTANCE HAS (a manual import needs the movie/series in the arr already)
// matching `term`, through the arr's own lookup — at most 25.
export const GET = withAdmin(async (req, _ctx, session) => {
  const t = translatorForRequest(req);
  // The lookup runs upstream: never on a navigation from another site.
  const crossSite = crossSiteRefusal(req, t);
  if (crossSite) return crossSite;
  const params = req.nextUrl.searchParams;
  const target = await serviceGate(params.get("service"), params.get("instance"), t);
  if (target instanceof NextResponse) return target;
  const term = (params.get("term") ?? "").trim();
  if (term.length < 1 || term.length > 100) {
    return NextResponse.json({ error: t("apiAdmin.queue.termInvalid") }, { status: 400 });
  }
  if (!checkRateLimit(`queue-import-targets:${session.user.id}`, SEARCH_LIMIT_PER_MIN, 60_000)) {
    return tooManyRequests(60, t("apiUser.common.tooManyRequestsLater"));
  }
  try {
    return NextResponse.json({ results: await searchImportTargets(target.service, target.instance, term) });
  } catch (err) {
    return importFailure(err, target.service, target.instance, t, "title search");
  }
});
