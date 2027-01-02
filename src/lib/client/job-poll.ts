// The one counted `?job=` poll loop behind every background job the browser
// waits on (the guardrail-37a pattern): an issue's Replace file and the other
// runReplaceFileJob callers, the release searches (release-search-job.ts), the
// title manager's file delete and Arr System's provider tests and saves. Each
// caller keeps its own interval and poll budget; the loop and the rule for a
// failed poll are shared, so a fix to one reaches all of them.
//
// COUNTED, one poll at a time from each answer — never setInterval, never a
// clock (guardrail 16's lesson in arr-command-status.ts). A 202 is "still
// running". A poll that failed on the WAY — the fetch threw, a 4xx or 5xx
// whose body is not JSON (a reverse proxy's own page: nginx's 502/504, a
// Cloudflare 520–524, its 403 challenge or 429 page, a proxy's HTML 401), or
// a 2xx that is not JSON or came through a redirect
// (a forward-auth proxy's login page, once its session ran out) — is not the
// job's answer (guardrail 37a): it is
// retried, and `failLimit` of them in a row end the wait as "no answer"
// (status 0), exactly like running out of polls. The job keeps running on the
// server either way, so neither is ever reported as its failure. Every answer
// of the job itself is JSON — the route's 404 "gone", its own 502/503/504, the
// JSON `null` 500 a thrown job answers with — and is returned as it came. One
// JSON answer is NOT the job's: proxy.ts's 503 for a session it could not check,
// told apart by its header and counted as a failed poll like the others.
import { JOB_MAX_FAILED_POLLS } from "../arr-system";
import { SESSION_UNAVAILABLE_HEADER } from "../gateway-status";
import { requestTimeoutSignal } from "./plex-redirect-auth";

export interface JobPollAnswer {
  /** The job's own answer's status; 0 when none came (out of polls, or too many failed polls in a row). */
  status: number;
  /** Its JSON body, or null when it had none. */
  data: unknown;
}

export interface JobPollOptions {
  /** Waits between polls; a test passes an immediate one. */
  sleep?: (ms: number) => Promise<void>;
  /** False once the caller is gone (superseded, unmounted): the loop stops and answers null. */
  isAlive?: () => boolean;
  /** Called before each wait with the polls made so far. */
  onPoll?: (polls: number) => void;
  intervalMs: number;
  maxPolls: number;
  /** Failed polls in a row before giving up as "no answer"; JOB_MAX_FAILED_POLLS by default. */
  failLimit?: number;
  /**
   * Why a status-0 answer came, for a caller that words the two apart:
   * "unreachable" (failLimit failed polls in a row) or "outOfPolls" (the job
   * was still running at maxPolls). Called once, just before that answer.
   */
  onGiveUp?: (reason: "unreachable" | "outOfPolls") => void;
}

// One status read must end on its own: a half-open socket or a stalled proxy would
// otherwise hang the loop before it reaches its poll or failure limits.
export const POLL_REQUEST_TIMEOUT_MS = 30_000;
// The request that STARTS a job is bounded too (it answers 202 at once): left
// open on a stalled connection it never settled, and the button stayed busy
// until a reload. A reverse proxy gives up on one request at about this point.
export const START_REQUEST_TIMEOUT_MS = 60_000;

/**
 * Send a job's start request under a deadline and read its JSON body. Null
 * when no answer of the route came — the deadline passed, or a 2xx that is not
 * the route's own (notOurOk) — so the job may or may not have started. Any
 * other failure rejects, as a bare fetch would.
 */
export async function startJobRequest(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  fallback: unknown,
  timeoutMs: number = START_REQUEST_TIMEOUT_MS,
): Promise<{ status: number; data: unknown } | null> {
  const deadline = requestTimeoutSignal(timeoutMs);
  try {
    const res = await fetchFn(url, { ...init, signal: deadline });
    let data: unknown = fallback;
    let isJson = false;
    try {
      data = await res.json();
      isJson = true;
    } catch {
      // Not JSON: the fallback stands in for the body.
    }
    // A body cut by the deadline is no answer either, never the fallback
    // wearing the status line that did arrive.
    if (deadline.aborted) return null;
    // Read as the job's answer, a sign-in page was a finished run of nothing.
    if (notOurOk(res, isJson)) return null;
    return { status: res.status, data };
  } catch (err) {
    if (deadline.aborted) return null;
    throw err;
  }
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * A poll that never reached the job: no answer at all, or a 4xx/5xx that is
 * not JSON. Every refusal of the job routes is JSON, so an HTML 401, 403 or
 * 429 came from something in front of them.
 */
export function failedOnTheWay(status: number, isJson: boolean): boolean {
  return status === 0 || (status >= 400 && !isJson);
}

/**
 * A 2xx no route of ours sent: not JSON, or reached through a redirect (a
 * forward-auth proxy's sign-in page, once its session ran out).
 */
function notOurOk(res: Response, isJson: boolean): boolean {
  return res.status >= 200 && res.status < 300 && (!isJson || res.redirected);
}

/** The job id a 202 names, or null. */
export function jobIdOf(data: unknown): string | null {
  const job = data && typeof data === "object" ? (data as { job?: unknown }).job : undefined;
  return typeof job === "string" && job !== "" ? job : null;
}

// One poll: the answer, and whether it can be the job's own. Never throws.
async function pollOnce(
  fetchFn: typeof fetch,
  pollUrl: string,
): Promise<{ status: number; data: unknown; reachedJob: boolean }> {
  let res: Response;
  try {
    // requestTimeoutSignal, not a bare AbortSignal.timeout: a browser without
    // it (Safari before 16) threw here, and every poll read as "never arrived".
    res = await fetchFn(pollUrl, { signal: requestTimeoutSignal(POLL_REQUEST_TIMEOUT_MS) });
  } catch {
    // The poll never arrived (or timed out): status 0, a failure on the way.
    return { status: 0, data: null, reachedJob: false };
  }
  if (res.status === 202) return { status: 202, data: null, reachedJob: true };
  // The proxy could not check the session, so the job route was never asked.
  if (res.status === 503 && res.headers.has(SESSION_UNAVAILABLE_HEADER)) return { status: 503, data: null, reachedJob: false };
  let data: unknown = null;
  let isJson = false;
  try {
    data = await res.json();
    isJson = true;
  } catch {
    // Not JSON: no route of ours answered it.
  }
  return { status: res.status, data, reachedJob: !notOurOk(res, isJson) && !failedOnTheWay(res.status, isJson) };
}

/**
 * Poll `pollUrl` until the job answers. Resolves with that answer (status 0,
 * data null = none came), or null once `isAlive` turned false.
 */
export async function pollJob(fetchFn: typeof fetch, pollUrl: string, opts: JobPollOptions): Promise<JobPollAnswer | null> {
  const sleep = opts.sleep ?? wait;
  const alive = opts.isAlive ?? (() => true);
  const failLimit = opts.failLimit ?? JOB_MAX_FAILED_POLLS;
  let failures = 0;
  for (let polls = 0; polls < opts.maxPolls; polls++) {
    opts.onPoll?.(polls);
    await sleep(opts.intervalMs);
    if (!alive()) return null;
    const answer = await pollOnce(fetchFn, pollUrl);
    if (!alive()) return null;
    if (answer.status === 202) {
      failures = 0;
      continue;
    }
    if (!answer.reachedJob) {
      if (++failures >= failLimit) {
        opts.onGiveUp?.("unreachable");
        return { status: 0, data: null };
      }
      continue;
    }
    return { status: answer.status, data: answer.data };
  }
  opts.onGiveUp?.("outOfPolls");
  return { status: 0, data: null };
}
