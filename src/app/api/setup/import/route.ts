import { NextRequest, NextResponse } from "next/server";
import { checkRateLimit, getClientIpKey } from "@/lib/rate-limit";
import {
  processBackupImport,
  singleRestoreBody,
  MAX_SINGLE_RESTORE_BODY_BYTES,
} from "@/lib/backup-import";
import { translatorForRequest } from "@/lib/i18n/server-locale";
import { parseKeepSessionsHeader } from "@/lib/upload-chunk-headers";
import { auditSetupImport, importResultResponse, setupRestoreGate } from "@/lib/backup-routes";

export const dynamic = "force-dynamic";

// First-run-only restore. Refuses once any User row exists, so an attacker
// can't post a crafted dump to a live server. The admin route at
// /api/admin/backup/db-import handles every other case. The UI uploads through
// the chunked sibling; both share one gate (backup-routes.ts).
export async function POST(req: NextRequest) {
  const t = translatorForRequest(req);
  if (!checkRateLimit(`setup-import:${getClientIpKey(req.headers)}`, 5, 5 * 60 * 1000)) {
    return NextResponse.json({ error: t("apiAuth.setup.tooManyAttempts") }, { status: 429 });
  }

  // The internet-facing opt-in (403), freshness under advisory lock 43 (409),
  // then the password (503).
  const gate = await setupRestoreGate(t);
  if (gate instanceof NextResponse) return gate;
  if ("closed" in gate) {
    return NextResponse.json(
      { error: t("apiAuth.setup.notFresh") },
      { status: 409 },
    );
  }
  const { password } = gate;

  // One request carries at most MAX_SINGLE_RESTORE_BODY_BYTES: past Next's
  // proxy body limit the body arrives truncated, and fails as a bad password.
  const read = await singleRestoreBody(req);
  if ("refused" in read) {
    return read.refused === "tooLarge"
      ? NextResponse.json(
        { error: t("apiAuth.setup.singleUploadTooLarge", { mb: MAX_SINGLE_RESTORE_BODY_BYTES / (1024 * 1024) }) },
        { status: 413 },
      )
      : NextResponse.json({ error: t("apiAuth.setup.emptyBody") }, { status: 400 });
  }

  const keepSessions = parseKeepSessionsHeader(req.headers);
  const result = await processBackupImport(read.body, password, "setup", { keepSessions });
  if (result.ok) await auditSetupImport(req, result, "setup", keepSessions);
  return importResultResponse(result, t, { chunked: false });
}
