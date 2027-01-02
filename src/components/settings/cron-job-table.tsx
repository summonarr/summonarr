"use client";

import { useState } from "react";
import { Loader2, Play, CheckCircle, XCircle, Clock } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { formatDurationMsLocalized } from "@/lib/format-duration";
import { useHasMounted } from "@/hooks/use-has-mounted";
import { formatRelativeTimeLocalized } from "@/lib/relative-time";
import { useLocale, useT } from "@/components/i18n/i18n-provider";
import { withBasePath } from "@/lib/base-path";
import { CRON_DEGRADED_HEADER, manualRunOutcome } from "@/lib/cron-run-outcome";
import { isProxyErrorAnswer, LONG_RUN_TIMEOUT_MS, timedFetch } from "@/lib/client/fetch-json";

export interface CronJobInfo {
  name: string;
  description: string;
  endpoint: string;
  interval: string;
  lastRun: string | null;
  lastDuration: number | null;
  lastStatus: "ok" | "error" | null;
  /**
   * Runs recorded in the hour before this page was rendered, or null when the
   * ledger holds no history for this target (a job that has only ever reported
   * through the audit-log fallback, or has not run since the history shipped).
   *
   * Computed on the SERVER and passed in as a plain number — never derived from
   * Date.now() during render here, which would be a guardrail-16 hydration bug.
   */
  runsLastHour: number | null;
  /** True when runsLastHour hit the ledger cap, so the true count may be higher. */
  runsLastHourCapped: boolean;
}

// At this many runs in an hour or more, the count is shown in warning colour.
// With default intervals the most frequent job here is Warm Activity, every
// 1800s (2 per hour), so 4 per hour is double that and not normal for any row.
// The count is shown either way — this number only picks the colour.
const RUNS_PER_HOUR_WARN_AT = 4;

// `prev` with `name`'s message set, or removed for null.
function withMessage(prev: Record<string, string>, name: string, message: string | null): Record<string, string> {
  const next = { ...prev };
  if (message) next[name] = message;
  else delete next[name];
  return next;
}

function jsonOrNull(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

// Admin table of the app's scheduled (cron) jobs: when each last ran, whether
// it worked, and a Run button to start one by hand.
export function CronJobTable({ jobs: initialJobs }: { jobs: CronJobInfo[] }) {
  const [jobs, setJobs] = useState(initialJobs);
  const [running, setRunning] = useState<Set<string>>(new Set());
  // Why the last MANUAL run of each job failed. Kept client-side only: the
  // server-rendered rows carry no reason, so scheduled failures show none.
  const [runErrors, setRunErrors] = useState<Record<string, string>>({});
  // Why the last manual Run was skipped (busy lock, unconfigured job), or that
  // it got no answer. Neither is a known run: the row's last run, status and
  // runs/h stay as they were.
  const [skipNotes, setSkipNotes] = useState<Record<string, string>>({});
  const mounted = useHasMounted();
  const t = useT();
  const locale = useLocale();

  // A manual run as the row now shows it. It is recorded in the same run
  // history as a scheduled one, so it is counted here too without a reload.
  // `startedAt` is when the click sent it: the server records the start time.
  function markRun(name: string, status: "ok" | "error", durationMs: number | null, startedAt: string) {
    setJobs((prev) =>
      prev.map((j) =>
        j.name === name
          ? { ...j, lastRun: startedAt, lastDuration: durationMs, lastStatus: status, runsLastHour: (j.runsLastHour ?? 0) + 1 }
          : j,
      ),
    );
  }

  async function handleTriggerJob(endpoint: string, name: string) {
    setRunning((prev) => new Set(prev).add(name));
    // An event handler, never the render path (guardrail 16).
    const startedAt = new Date().toISOString();
    const setRunError = (message: string | null) => setRunErrors((prev) => withMessage(prev, name, message));
    const setSkipNote = (message: string | null) => setSkipNotes((prev) => withMessage(prev, name, message));
    try {
      const res = await timedFetch(withBasePath(endpoint), { method: "POST" }, LONG_RUN_TIMEOUT_MS);
      // A followed redirect is a page in front of the app: the job never ran.
      const text = res.redirected ? "" : await res.text();
      // A proxy's own error page (nginx's 502/504, Cloudflare's 524) means the
      // proxy gave up waiting, not that the job failed: it may still be
      // running, and the server will record how it ends (guardrail 37a).
      if (!res.redirected && isProxyErrorAnswer(res.status, text)) {
        setSkipNote(t("settings.cron.noAnswer"));
        return;
      }
      const parsed = jsonOrNull(text);
      const data = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
      // Real failures come back as a non-2xx status (e.g. upcoming's 502) or
      // as an `error` field on a 200 (a partly failed sync); a skip carries
      // X-Cron-Skipped (see manualRunOutcome).
      const outcome = res.redirected ? "error" : manualRunOutcome(res.status, res.headers, data);
      if (outcome === "skipped") {
        // The server recorded nothing, so neither does the table.
        setSkipNote(
          typeof data.reason === "string" && data.reason
            ? t("settings.cron.skipped", { reason: data.reason })
            : t("settings.cron.skippedNoReason"),
        );
        return;
      }
      setSkipNote(null);
      const succeeded = outcome === "ok";
      setRunError(
        succeeded
          ? null
          : typeof data.error === "string" && data.error
            ? data.error
            : res.ok && res.headers.get(CRON_DEGRADED_HEADER) !== null
              ? t("settings.cron.degraded")
              : t("settings.cron.httpStatus", { status: res.status }),
      );
      markRun(name, succeeded ? "ok" : "error", typeof data.durationMs === "number" ? data.durationMs : null, startedAt);
    } catch {
      // No whole answer (a dropped connection, the client timeout): the job
      // may still be running, so this is not recorded as a failed run.
      setSkipNote(t("settings.cron.noAnswer"));
    } finally {
      setRunning((prev) => {
        const next = new Set(prev);
        next.delete(name);
        return next;
      });
    }
  }

  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-zinc-800 text-left">
            <th scope="col" className="py-2 pr-4 text-xs font-semibold uppercase tracking-wider text-zinc-500">{t("settings.cron.col.job")}</th>
            <th scope="col" className="py-2 pr-4 text-xs font-semibold uppercase tracking-wider text-zinc-500">{t("settings.cron.col.interval")}</th>
            <th scope="col" className="py-2 pr-4 text-xs font-semibold uppercase tracking-wider text-zinc-500">{t("settings.cron.col.lastRun")}</th>
            {/* Duration is the least useful column, so it's hidden on small
                screens to let the rest of the table fit a ~440px phone without
                sideways scrolling. */}
            <th scope="col" className="hidden sm:table-cell py-2 pr-4 text-xs font-semibold uppercase tracking-wider text-zinc-500">{t("settings.cron.col.duration")}</th>
            <th scope="col" className="py-2 pr-4 text-xs font-semibold uppercase tracking-wider text-zinc-500">{t("settings.cron.col.status")}</th>
            <th scope="col" className="py-2 text-xs font-semibold uppercase tracking-wider text-zinc-500"></th>
          </tr>
        </thead>
        <tbody>
          {jobs.map((job) => {
            const isRunning = running.has(job.name);
            return (
              <tr key={job.name} className="border-b border-zinc-800/50 hover:bg-zinc-800/30">
                {/* The row's header cell, so a screen reader announces the job
                    with every cell in its row. */}
                <th scope="row" className="py-3 pr-4 text-left font-normal">
                  <div className="text-zinc-100 font-medium text-xs">{job.name}</div>
                  <div className="text-zinc-500 text-[11px] mt-0.5">{job.description}</div>
                </th>
                <td className="py-3 pr-4 text-zinc-400 text-xs tabular-nums whitespace-nowrap">{job.interval}</td>
                <td className="py-3 pr-4 text-zinc-400 text-xs tabular-nums whitespace-nowrap">
                  {job.lastRun ? (
                    <span title={mounted ? new Date(job.lastRun).toLocaleString(locale) : undefined}>
                      {mounted ? formatRelativeTimeLocalized(job.lastRun, locale) : ""}
                    </span>
                  ) : (
                    <span className="text-zinc-500">{t("settings.cron.never")}</span>
                  )}
                  {/* How OFTEN it ran, not just when. A single "last run" time
                      looks the same whether the job ran once or 400 times in
                      the hour, which once hid a runaway sync loop. */}
                  {job.runsLastHour != null && job.runsLastHour > 1 && (
                    <div
                      className={`text-[11px] mt-0.5 ${
                        job.runsLastHour >= RUNS_PER_HOUR_WARN_AT ? "text-amber-400" : "text-zinc-500"
                      }`}
                      title={
                        job.runsLastHourCapped
                          ? t("settings.cron.runsCappedTitle")
                          : t("settings.cron.runsTitle")
                      }
                    >
                      {t("settings.cron.runsPerHour", { runs: job.runsLastHourCapped ? `${job.runsLastHour}+` : job.runsLastHour })}
                    </div>
                  )}
                </td>
                <td className="hidden sm:table-cell py-3 pr-4 text-zinc-400 text-xs tabular-nums whitespace-nowrap">
                  {job.lastDuration != null ? formatDurationMsLocalized(job.lastDuration, locale) : "—"}
                </td>
                <td className="py-3 pr-4">
                  {job.lastStatus === "ok" && (
                    <span className="flex items-center gap-1 text-green-400 text-xs">
                      <CheckCircle className="w-3.5 h-3.5" /> {t("settings.cron.ok")}
                    </span>
                  )}
                  {job.lastStatus === "error" && (
                    <>
                      <span className="flex items-center gap-1 text-red-400 text-xs" title={runErrors[job.name]}>
                        <XCircle className="w-3.5 h-3.5" /> {t("settings.cron.error")}
                      </span>
                      {runErrors[job.name] && (
                        <div className="text-[11px] text-zinc-500 mt-0.5 max-w-48 break-words">{runErrors[job.name]}</div>
                      )}
                    </>
                  )}
                  {job.lastStatus === null && (
                    <span className="flex items-center gap-1 text-zinc-500 text-xs">
                      <Clock className="w-3.5 h-3.5" /> —
                    </span>
                  )}
                  {skipNotes[job.name] && (
                    <div role="status" className="text-[11px] text-zinc-500 mt-0.5 max-w-48 break-words">{skipNotes[job.name]}</div>
                  )}
                </td>
                <td className="py-3">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={isRunning}
                    // Every row's visible label is the same word, so the
                    // accessible name carries the job.
                    aria-label={isRunning ? t("settings.cron.runningNamed", { name: job.name }) : t("settings.cron.runNamed", { name: job.name })}
                    onClick={() => handleTriggerJob(job.endpoint, job.name)}
                    className="h-9 px-2.5 text-xs border-zinc-700 text-zinc-400 hover:text-zinc-100 gap-1.5"
                  >
                    {isRunning ? (
                      <><Loader2 className="w-3 h-3 animate-spin" /> {t("settings.cron.running")}</>
                    ) : (
                      <><Play className="w-3 h-3" /> {t("settings.cron.run")}</>
                    )}
                  </Button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
