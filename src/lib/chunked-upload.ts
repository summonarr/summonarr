// Client-side helper for the two chunked-restore endpoints
// (/api/setup/import-chunk and /api/admin/backup/db-import-chunk). Each
// chunk stays under the routes' 20 MiB MAX_CHUNK_BYTES (and next.config.ts
// proxyClientMaxBodySize above it); 16MB is the default and leaves headroom
// while keeping the chunk count bounded for typical 100MB–500MB dumps.

import type { Translator } from "./i18n/translate";
import { randomUuid } from "./random-id";
import { isGatewayStatus } from "./gateway-status";
import { abortableSleep } from "./abortable-sleep";
import { jobIdOf, pollJob } from "./client/job-poll";

export const DEFAULT_CHUNK_SIZE = 16 * 1024 * 1024;

export type ChunkedUploadProgress = {
  uploaded: number;
  total: number;
  phase: "upload" | "import";
};

// An error outcome carries a CODE, never English prose: the caller translates
// it (chunkedUploadErrorMessage). `error` is set only for text that is already
// fit to show, the server's own (translated) refusal.
export type ChunkedUploadErrorCode =
  | "server"
  | "chunkFailed"
  | "nonJson"
  | "noCompletion"
  | "empty"
  | "network"
  | "cancelled"
  // The restore job's poll got 401 after the import started: a committed
  // restore deletes every session, the admin's own included.
  | "signedOut"
  // The restore job's poll never got an answer (or the server forgot the job).
  | "lostTrack"
  // The restore job ended in a 5xx with no message of its own.
  | "importFailed";

export type ChunkedUploadError = {
  kind: "error";
  status: number | null;
  code: ChunkedUploadErrorCode;
  error?: string;
  chunk?: number;
  total?: number;
};

export type ChunkedUploadOutcome =
  | { kind: "complete"; ok: boolean; data: Record<string, unknown> }
  | ChunkedUploadError;

// The text to show for an error outcome. The keys live in the `shared` area,
// which every client is sent (guardrail 40b): the setup page and the admin
// backup page both show these.
export function chunkedUploadErrorMessage(outcome: ChunkedUploadError, t: Translator): string {
  if (outcome.error) return outcome.error;
  switch (outcome.code) {
    case "chunkFailed":
      return t("shared.upload.chunkFailed", {
        chunk: outcome.chunk ?? 0,
        total: outcome.total ?? 0,
        status: outcome.status ?? 0,
      });
    case "nonJson":
      return t("shared.upload.nonJson");
    case "noCompletion":
      return t("shared.upload.noCompletion");
    case "empty":
      return t("shared.upload.empty");
    case "cancelled":
      return t("shared.upload.cancelled");
    case "signedOut":
      return t("shared.upload.signedOut");
    case "lostTrack":
      return t("shared.upload.lostTrack");
    case "importFailed":
      return t("shared.upload.importFailed");
    case "server":
    case "network":
      return t("shared.upload.network");
  }
}


// Non-final chunks are retried after a transient failure — the network
// dropped, the per-chunk timeout fired, or a proxy answered 502/503/504 with
// no JSON — waiting these delays in turn. The FINAL chunk is never retried or
// timed out: it starts the destructive TRUNCATE+INSERT on the server, which
// must not run twice. It carries RESTORE_ASYNC_HEADER, so the server answers
// 202 { job } at once and runs the restore in the background (the
// guardrail-37a pattern): held open, a reverse proxy cut the request at
// ~60–100 s and the page reported "Part N of N failed" for a restore that went
// on to commit. The uploader then polls GET ?job= until the restore's own
// answer arrives.
const RETRY_DELAYS_MS = [1_000, 3_000, 10_000];
// Generous on purpose: a 16 MB chunk over a slow uplink takes minutes, and the
// server's idle window between chunks is 10 minutes.
const CHUNK_TIMEOUT_MS = 5 * 60 * 1000;

/** Sent on the final chunk: answer 202 { job } and restore in the background. */
export const RESTORE_ASYNC_HEADER = "X-Restore-Async";
// The restore's poll: every 3 s for up to six hours (a multi-GB restore runs
// over an hour). While the restore holds its tables a poll can wait on the
// database (the session check reads one of them) and time out, so failed polls
// are tolerated for the whole window rather than the usual handful.
const RESTORE_POLL_INTERVAL_MS = 3_000;
const RESTORE_MAX_POLLS = (6 * 60 * 60 * 1000) / RESTORE_POLL_INTERVAL_MS;

function isJson(res: Response): boolean {
  return !!res.headers.get("content-type")?.includes("application/json");
}

// The caller's signal plus a per-attempt timeout. AbortSignal.any/timeout are
// avoided for older browsers.
function attemptSignal(outer: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; done: () => void } {
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort(outer?.reason);
  if (outer?.aborted) ctrl.abort(outer.reason);
  else outer?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => ctrl.abort(new Error("Chunk upload timed out")), timeoutMs);
  return {
    signal: ctrl.signal,
    done: () => {
      clearTimeout(timer);
      outer?.removeEventListener("abort", onAbort);
    },
  };
}

type ChunkRequest = {
  endpoint: string;
  uploadId: string;
  index: number;
  totalChunks: number;
  fileSize: number;
  body: Blob;
  // Extra request headers sent with every chunk (the setup restore's
  // X-Restore-Keep-Sessions).
  extraHeaders?: Record<string, string>;
};

function sendChunk(req: ChunkRequest, signal: AbortSignal | undefined): Promise<Response> {
  return fetch(req.endpoint, {
    method: "POST",
    headers: {
      ...req.extraHeaders,
      "Content-Type": "application/octet-stream",
      "X-Upload-Id": req.uploadId,
      "X-Chunk-Index": String(req.index),
      "X-Chunk-Total": String(req.totalChunks),
      "X-File-Size": String(req.fileSize),
      ...(req.index === req.totalChunks - 1 ? { [RESTORE_ASYNC_HEADER]: "true" } : {}),
    },
    body: req.body,
    signal,
  });
}

// A reverse proxy's own error page, not the route's answer: nginx's 502–504 or
// Cloudflare's 520–527.
function isProxyErrorPage(res: Response): boolean {
  return !isJson(res) && (isGatewayStatus(res.status) || (res.status >= 520 && res.status <= 527));
}

// How one chunk's sending ended: the server's answer (with its body, when the
// landed check already read it), "landed" when a retried chunk turns out to
// have arrived already, or "aborted" by the caller. Throws when the network
// failed past the retries.
type ChunkSendResult =
  | { kind: "answer"; res: Response; parsed?: Record<string, unknown> }
  | { kind: "landed" }
  | { kind: "aborted" };

async function sendChunkWithRetry(
  req: ChunkRequest,
  opts: { isLast: boolean; signal?: AbortSignal; retryDelaysMs: readonly number[]; chunkTimeoutMs: number },
): Promise<ChunkSendResult> {
  const { isLast, signal, retryDelaysMs, chunkTimeoutMs } = opts;
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) return { kind: "aborted" };
    const canRetry = !isLast && attempt < retryDelaysMs.length;
    let res: Response;
    try {
      if (isLast) {
        res = await sendChunk(req, signal);
      } else {
        const a = attemptSignal(signal, chunkTimeoutMs);
        try {
          res = await sendChunk(req, a.signal);
        } finally {
          a.done();
        }
      }
    } catch (err) {
      if (signal?.aborted) return { kind: "aborted" };
      if (!canRetry) throw err;
      await abortableSleep(retryDelaysMs[attempt], signal);
      continue;
    }
    if (canRetry && isProxyErrorPage(res)) {
      await abortableSleep(retryDelaysMs[attempt], signal);
      continue;
    }
    // A retried chunk the server already holds: the attempt that "failed"
    // landed before its answer was lost, so the server now expects the next one.
    if (attempt > 0 && res.status === 409 && !res.redirected && isJson(res)) {
      const parsed = await jsonObject(res);
      if (parsed.expected === req.index + 1) return { kind: "landed" };
      return { kind: "answer", res, parsed };
    }
    return { kind: "answer", res };
  }
}

// A JSON object answer, or {} for anything else (null, an array, a scalar, bad JSON).
async function jsonObject(res: Response): Promise<Record<string, unknown>> {
  const value: unknown = await res.json().catch(() => null);
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

// One chunk's answer: the upload's outcome when it ends here, null to go on.
async function chunkAnswerOutcome(
  res: Response,
  parsed: Record<string, unknown> | undefined,
  index: number,
  totalChunks: number,
): Promise<ChunkedUploadOutcome | null> {
  // Still a gateway error after the retries (or on the final chunk, which
  // is never retried): name it, rather than the redirect explanation below.
  if (isProxyErrorPage(res)) {
    return { kind: "error", status: res.status, code: "chunkFailed", chunk: index + 1, total: totalChunks };
  }
  // A redirect (auth gate, etc.) returns 200 + HTML after fetch follows
  // it; res.json() then silently falls back to {} and the loop would run
  // to completion with no `complete` flag. Catch that explicitly.
  if (res.redirected || !isJson(res)) {
    return { kind: "error", status: res.status, code: "nonJson" };
  }
  const data = parsed ?? (await jsonObject(res));
  if (!res.ok) {
    return typeof data.error === "string" && data.error
      ? { kind: "error", status: res.status, code: "server", error: data.error }
      : { kind: "error", status: res.status, code: "chunkFailed", chunk: index + 1, total: totalChunks };
  }
  if (data.complete) return { kind: "complete", ok: data.ok === true, data };
  return null;
}

// The restore job's answer as the upload's outcome. Status 0 is no answer. The
// admin uploader polls a capability route (jobEndpoint) that needs no session,
// so a committed restore's sign-out no longer hides its answer; a 401 can only
// come from a session-gated poll, and still reads as "restored, sign in again".
function restoreAnswerOutcome(status: number, data: unknown): ChunkedUploadOutcome {
  const body = typeof data === "object" && data !== null && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
  if (status === 0) return { kind: "error", status: null, code: "lostTrack" };
  if (status === 401) return { kind: "error", status, code: "signedOut" };
  if (status >= 200 && status < 300 && body.complete) return { kind: "complete", ok: body.ok === true, data: body };
  if (typeof body.error === "string" && body.error) return { kind: "error", status, code: "server", error: body.error };
  return { kind: "error", status, code: status >= 500 ? "importFailed" : "lostTrack" };
}

async function awaitRestoreJob(opts: {
  pollEndpoint: string;
  uploadId: string;
  jobId: string;
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
}): Promise<ChunkedUploadOutcome | "aborted"> {
  const { pollEndpoint, uploadId, jobId, signal } = opts;
  const sep = pollEndpoint.includes("?") ? "&" : "?";
  // The upload id is the job's owner: the status read is bound to it, sent as a
  // header so it stays out of URLs and access logs.
  // A 502/503/504 is never the restore's own answer (every one carries
  // `complete`, and none of them is a gateway status), so it is a poll that
  // failed on the way and is retried: a proxy timing out, or the session
  // check's JSON 503 while the restore holds the tables it reads.
  const fetchWithUpload: typeof fetch = async (input, init) => {
    const res = await fetch(input, { ...init, headers: { "X-Upload-Id": uploadId } });
    if (isGatewayStatus(res.status)) throw new Error(`restore poll answered ${res.status}`);
    return res;
  };
  const answer = await pollJob(fetchWithUpload, `${pollEndpoint}${sep}job=${encodeURIComponent(jobId)}`, {
    intervalMs: RESTORE_POLL_INTERVAL_MS,
    maxPolls: RESTORE_MAX_POLLS,
    failLimit: RESTORE_MAX_POLLS,
    sleep: opts.sleep,
    isAlive: () => !signal?.aborted,
  });
  if (!answer) return "aborted";
  return restoreAnswerOutcome(answer.status, answer.data);
}

export async function uploadInChunks(opts: {
  file: File;
  endpoint: string;
  chunkSize?: number;
  onProgress?: (p: ChunkedUploadProgress) => void;
  // Aborting stops the upload and cancels the server session. Once the final
  // chunk is in flight the server is already restoring; aborting then only
  // stops waiting for the answer.
  signal?: AbortSignal;
  // Headers added to every chunk's request.
  extraHeaders?: Record<string, string>;
  // Where the background restore's answer is polled (GET ?job=, X-Upload-Id),
  // when not the upload endpoint itself. The admin restore polls
  // /api/backup/restore-job: the restore signs every session out, so a
  // session-gated poll would never read the summary it waits for.
  jobEndpoint?: string;
  // Tuning seams (tests): the waits before each retry, and the per-chunk timeout.
  retryDelaysMs?: readonly number[];
  chunkTimeoutMs?: number;
  // Test seam: the wait between the restore job's polls.
  pollSleep?: (ms: number) => Promise<void>;
}): Promise<ChunkedUploadOutcome> {
  const {
    file,
    endpoint,
    chunkSize = DEFAULT_CHUNK_SIZE,
    onProgress,
    signal,
    extraHeaders,
    jobEndpoint,
    retryDelaysMs = RETRY_DELAYS_MS,
    chunkTimeoutMs = CHUNK_TIMEOUT_MS,
  } = opts;
  // Nothing to send: no session is opened, so there is nothing to cancel.
  if (file.size === 0) return { kind: "error", status: null, code: "empty" };

  const uploadId = randomUuid();
  const totalChunks = Math.ceil(file.size / chunkSize);
  onProgress?.({ uploaded: 0, total: file.size, phase: "upload" });

  const cancel = () => {
    fetch(endpoint, { method: "DELETE", headers: { "X-Upload-Id": uploadId } }).catch(() => {});
  };
  const aborted = (): ChunkedUploadOutcome => {
    cancel();
    return { kind: "error", status: null, code: "cancelled" };
  };

  try {
    for (let index = 0; index < totalChunks; index++) {
      const start = index * chunkSize;
      const end = Math.min(start + chunkSize, file.size);
      const isLast = index === totalChunks - 1;
      // fetch reports no upload progress, and the final request is both the
      // last bytes and the whole restore, so it reads as "restoring" from the
      // moment it is sent.
      if (isLast) onProgress?.({ uploaded: file.size, total: file.size, phase: "import" });

      const req: ChunkRequest = { endpoint, uploadId, index, totalChunks, fileSize: file.size, body: file.slice(start, end), extraHeaders };
      const sent = await sendChunkWithRetry(req, { isLast, signal, retryDelaysMs, chunkTimeoutMs });
      if (sent.kind === "aborted") return aborted();
      if (sent.kind === "answer" && isLast && sent.res.status === 202 && !sent.res.redirected && isJson(sent.res)) {
        // The restore started in the background. From here the server owns
        // it: Cancel only stops waiting (the session is importing, so the
        // DELETE leaves it alone), and nothing here cancels on a failed poll.
        const jobId = jobIdOf(await jsonObject(sent.res));
        if (!jobId) return { kind: "error", status: 202, code: "nonJson" };
        const done = await awaitRestoreJob({ pollEndpoint: jobEndpoint ?? endpoint, uploadId, jobId, signal, sleep: opts.pollSleep });
        return done === "aborted" ? { kind: "error", status: null, code: "cancelled" } : done;
      }
      if (sent.kind === "answer") {
        const outcome = await chunkAnswerOutcome(sent.res, sent.parsed, index, totalChunks);
        if (outcome) {
          if (outcome.kind === "error") cancel();
          return outcome;
        }
      }
      onProgress?.({ uploaded: end, total: file.size, phase: "upload" });
    }
    cancel();
    return { kind: "error", status: null, code: "noCompletion" };
  } catch {
    if (signal?.aborted) return aborted();
    cancel();
    return { kind: "error", status: null, code: "network" };
  }
}
