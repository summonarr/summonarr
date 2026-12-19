import { NextRequest, NextResponse } from "next/server";
import { getCronActor } from "@/lib/cron-auth";
import { CRON_DEGRADED_HEADER, cronSkippedResponse, withCronRunRecording } from "@/lib/cron-history";
import { withAdvisoryLock, SYNC_ORCHESTRATOR_LOCK_ID } from "@/lib/advisory-lock";
import { readJsonCappedOr } from "@/lib/body-size";
import { translatorForRequest } from "@/lib/i18n/server-locale";
import { libraryJobResponse, startLibraryJob, wantsBackgroundRun, windDownOnLockTimeout } from "@/lib/library-sync-jobs";
import { runSyncOrchestrator } from "@/lib/sync-orchestrator";

// SYNC_ORCHESTRATOR_LOCK_ID (2000, advisory-lock.ts) — distinct from every other cron's id.
// An advisory lock is a Postgres-held named mutex. Held for the entire orchestrator run so a
// second concurrent invocation (admin "Resync" while the cron POST is mid-flight) returns
// immediately with skipped=true rather than racing the shared-state writes (notifiedAvailable
// CAS, library tables, MediaRequest status updates).

// The only field read is `async`; the run itself never reads the body (always a full replace).
const SYNC_BODY_MAX_BYTES = 1024;

export async function POST(request: NextRequest) {
  const t = translatorForRequest(request);
  const actor = await getCronActor(request);
  if (!actor) {
    return NextResponse.json({ error: t("apiAdmin.common.forbidden") }, { status: 403 });
  }

  const locked = () => withAdvisoryLock(
    SYNC_ORCHESTRATOR_LOCK_ID,
    (signal: AbortSignal) => runSyncOrchestrator(actor, t, signal),
    // X-Cron-Skipped keeps a busy answer out of the sync:full ledger (no run
    // happened). Same 200 and body: internal-trigger reads `skipped: true`.
    () => cronSkippedResponse("sync already running"),
  );
  const run = () => withCronRunRecording("sync:full", locked);
  // The background job's run. On the lock's timeout withAdvisoryLock throws at
  // once while the run still holds the lock and winds down at its next phase
  // boundary (guardrail 41): the job settles only once the lock is released,
  // and answers the run's wind-down — not a 500 while the run is still going.
  const runAsJob = () => withCronRunRecording("sync:full", () => windDownOnLockTimeout(locked(), () => NextResponse.json(
    { windDown: true, error: t("apiAdmin.sync.windDown") },
    // Degraded, so withCronRunRecording records it red — as the orchestrator's own wind-down answer.
    { headers: { [CRON_DEGRADED_HEADER]: "wind-down" } },
  )));

  // An admin's { async: true } runs in the background and is polled with GET
  // ?job= (library-sync-jobs.ts): a whole orchestrator run outlasts a reverse
  // proxy's hold, and the browser read the proxy's 502 as a failed sync. A
  // missing or malformed body is the synchronous run; cron and internal
  // triggers never have their body read at all.
  if (actor.trigger === "admin") {
    const body = await readJsonCappedOr<unknown>(request, SYNC_BODY_MAX_BYTES, {});
    if (body instanceof NextResponse) return body;
    if (wantsBackgroundRun(body)) return startLibraryJob(actor.userId, "sync-full", runAsJob);
  }
  return run();
}

// The background sync's answer, for the admin who started it.
export async function GET(request: NextRequest) {
  const t = translatorForRequest(request);
  const actor = await getCronActor(request);
  if (!actor || actor.trigger !== "admin") {
    return NextResponse.json({ error: t("apiAdmin.common.forbidden") }, { status: 403 });
  }
  return libraryJobResponse(actor.userId, request.nextUrl.searchParams.get("job") ?? "", t);
}
