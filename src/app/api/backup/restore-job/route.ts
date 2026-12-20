import { NextRequest } from "next/server";
import { restoreJobResponse } from "@/lib/import-session";
import { translatorForRequest } from "@/lib/i18n/server-locale";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// GET ?job= (X-Upload-Id): an admin background restore's answer, read by
// capability rather than by session — 202 while it runs, then exactly what the
// synchronous final chunk of /api/admin/backup/db-import-chunk answers.
//
// A committed restore deletes every session, the admin's own included, so a
// session-gated poll could never read the answer it was waiting for (the
// summary and the "re-enter your secrets" warning). The job id (128 random
// bits, handed only to the uploader in the 202) and the upload id it was
// started under (a random UUID only the uploader holds) are the capability;
// another upload's id reads 404, as an unknown job does. The answer is the one
// the uploader's own synchronous request would have received, and it lives 10
// minutes after the restore ends (release-search-jobs.ts). The read is a map
// lookup: no DB, no upstream. Public to the proxy by this exact path
// (proxy-paths.ts); the setup twin is GET /api/setup/import-chunk.
export async function GET(req: NextRequest) {
  const t = translatorForRequest(req);
  return restoreJobResponse("admin", req, t, {
    missingUploadId: "apiAdmin.backup.missingUploadId",
    gone: "apiAdmin.backup.restoreJobGone",
  });
}
