"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { CheckCircle, Loader2, RefreshCw } from "@/components/icons";
import { withBasePath } from "@/lib/base-path";
import { isNoAnswer, jobAnswerError } from "@/lib/client/library-sync";
import { runReplaceFileJob, type ReplaceJobAnswer } from "@/lib/client/replace-file-job";
import { warmShortfall } from "@/lib/client/warm-answer";
import { check, v } from "@/lib/validate";
import { useAsyncAction } from "@/hooks/use-async-action";
import { useT } from "@/components/i18n/i18n-provider";

// One warm route's answer: its counts, or its own error.
const WarmAnswer = v.object({
  fetched: v.optional(v.number()),
  skipped: v.optional(v.number()),
  purged: v.optional(v.number()),
  error: v.optional(v.nullable(v.string())),
});

// Both warms walk every cached title against an upstream API, past a reverse
// proxy's hold, so each runs as a background job polled every 3 s for up to
// 30 minutes (guardrail 37a); running out, or a proxy's own 5xx, is "no
// answer" — the warm may still be running — never a failure.
const WARM_POLL_MS = 3_000;
const WARM_MAX_POLLS = 600;

type SourceLine = { text: string; kind: "ok" | "pending" | "warn" | "error" };

export function RatingsWarmButton() {
  const t = useT();
  // "pending": no answer came from at least one warm (and neither failed).
  // "warn": a warm finished, but some titles failed or a request limit stopped it.
  const [status, setStatus] = useState<"idle" | "loading" | "done" | "pending" | "warn" | "error">("idle");
  const [results, setResults] = useState<{ omdb?: string; mdblist?: string } | null>(null);
  // Unmount aborts both requests; a second click while they run does nothing.
  const action = useAsyncAction();

  // Clears a successful run's result 10s after it lands. An error or a warning
  // stays put, with its styling, until the next run: resetting only the status left
  // the failure text on screen as a neutral status line. A newer run cancels the
  // previous timer, or it could flip "loading" to "idle" mid-run.
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (resetTimer.current) clearTimeout(resetTimer.current); }, []);

  // One source's line: its own error, its counts, or "no answer yet". A start
  // request that got no answer, or a reply that isn't the route's own (e.g. a
  // reverse proxy's error page), is about THAT source only — the other
  // source's real outcome is still shown.
  function sourceLine(answer: ReplaceJobAnswer | "unreached"): SourceLine {
    if (answer === "unreached") return { text: t("settings.form.common.requestFailed"), kind: "error" };
    if (isNoAnswer(answer)) return { text: t("settings.form.cache.noAnswer"), kind: "pending" };
    const error = jobAnswerError(answer);
    if (error) return { text: error, kind: "error" };
    if (answer.status < 200 || answer.status >= 300) return { text: t("settings.form.common.requestFailedHttp", { status: answer.status }), kind: "error" };
    const read = check(WarmAnswer, answer.data);
    const data = read.ok ? read.value : {};
    const counts = (data.purged ?? 0) > 0
      ? t("settings.form.ratingsWarm.summaryPurged", { fetched: data.fetched ?? 0, skipped: data.skipped ?? 0, purged: data.purged ?? 0 })
      : t("settings.form.ratingsWarm.summary", { fetched: data.fetched ?? 0, skipped: data.skipped ?? 0 });
    const missing = warmShortfall(t, answer.data);
    return { text: [counts, ...missing].join(", "), kind: missing.length > 0 ? "warn" : "ok" };
  }

  async function runWarm(force: boolean) {
    if (resetTimer.current) clearTimeout(resetTimer.current);
    setStatus("loading");
    setResults(null);
    // Both at once, each with its own outcome: one source's failure must not
    // blank the other source's result. Leaving the page stops the polls (the
    // warms themselves go on).
    const answers = await action.run("warm", (signal) => {
      const job = (url: string, body: Record<string, unknown>) =>
        runReplaceFileJob(fetch, withBasePath(url), body, {
          intervalMs: WARM_POLL_MS,
          maxPolls: WARM_MAX_POLLS,
          isAlive: () => !signal.aborted,
        }).catch(() => "unreached" as const);
      return Promise.all([job("/api/admin/omdb-warm", {}), job("/api/admin/mdblist-warm", { force })]);
    }, { ifBusy: "skip" });
    // Unmounted (or superseded) mid-poll: nobody is left to tell.
    if (!answers || answers[0] === null || answers[1] === null) return;
    const [omdb, mdblist] = [sourceLine(answers[0]), sourceLine(answers[1])];
    const lines = [omdb, mdblist];
    const next = (["error", "warn", "pending"] as const).find((kind) => lines.some((l) => l.kind === kind)) ?? "done";
    setStatus(next);
    setResults({ omdb: omdb.text, mdblist: mdblist.text });
    if (next === "done") resetTimer.current = setTimeout(() => { setStatus("idle"); setResults(null); }, 10000);
  }

  return (
    <div className="flex items-center gap-3 flex-wrap">
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => runWarm(false)}
        disabled={status === "loading"}
        className="border-zinc-700 text-zinc-300 hover:text-zinc-100 gap-2"
      >
        {status === "loading"
          ? <><Loader2 className="w-4 h-4 animate-spin" />{t("settings.form.activityWarm.warming")}</>
          : <><RefreshCw className="w-4 h-4" />{t("settings.form.ratingsWarm.button")}</>
        }
      </Button>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => runWarm(true)}
        disabled={status === "loading"}
        className="border-zinc-700 text-zinc-400 hover:text-zinc-100 gap-2"
        title={t("settings.form.ratingsWarm.fullSyncTitle")}
      >
        <RefreshCw className="w-4 h-4" />{t("settings.form.ratingsWarm.fullSync")}
      </Button>
      {results && (
        <div role={status === "error" ? "alert" : "status"} aria-live={status === "error" ? "assertive" : "polite"} className={`text-xs ${status === "error" ? "text-red-400" : status === "warn" ? "text-[var(--ds-warning)]" : "text-zinc-400"}`}>
          <div>OMDB: {results.omdb}</div>
          <div>MDBList: {results.mdblist}</div>
        </div>
      )}
      {status === "done" && (
        <CheckCircle className="w-4 h-4 text-green-400" />
      )}
    </div>
  );
}
