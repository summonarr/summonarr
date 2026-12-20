// In-process delayed follow-up jobs: a timer per job, then a small worker pool
// so a burst of jobs cannot all run at once. Limits are tunable via the
// DELAYED_JOBS_MAX_* env vars; a missing or invalid value uses the default.

import { processSingleton } from "./process-singleton";

const num = (v: string | undefined, d: number) => {
  const n = v ? parseInt(v, 10) : NaN;
  return Number.isFinite(n) && n > 0 ? n : d;
};

const MAX_PENDING     = num(process.env.DELAYED_JOBS_MAX_PENDING, 500);
const MAX_QUEUE       = num(process.env.DELAYED_JOBS_MAX_QUEUE, 100);
const MAX_CONCURRENCY = num(process.env.DELAYED_JOBS_MAX_CONCURRENCY, 4);

// A job's lane. "agent-retry" is the outbound notification agents' retry
// chain (notify-agents.ts): one failing channel retries every event several
// times, so a dead webhook during a busy sync could fill the shared pool and
// crowd out the download checks and other follow-ups. That lane is held to a
// share of each cap, leaving the default lane headroom it can always use.
export type DelayedJobLane = "default" | "agent-retry";

// The agent-retry share of each cap: half the pending timers and half the run
// queue, and every worker but one (so a default job never waits behind agent
// retries for a worker). With a concurrency of 1 there is no worker to spare,
// so the agents keep the one worker and only the timer and queue shares apply.
const AGENT_MAX_PENDING     = Math.max(1, Math.floor(MAX_PENDING / 2));
const AGENT_MAX_QUEUE       = Math.max(1, Math.floor(MAX_QUEUE / 2));
const AGENT_MAX_CONCURRENCY = Math.max(1, MAX_CONCURRENCY - 1);

type Job = { name: string; fn: () => Promise<void>; lane: DelayedJobLane };

// One set of counters for the whole process (guardrail 27a): the caps bound the
// server's follow-up work, not each chunk copy of this module.
const state = processSingleton("delayed-jobs:state", () => ({
  pendingTimers: 0,
  runQueue: [] as Job[],
  activeWorkers: 0,
  agentPendingTimers: 0,
  agentQueue: [] as Job[],
  agentActiveWorkers: 0,
}));

// The next job a free worker takes: the default lane first, then an agent
// retry while the agents are under their worker share.
function nextJob(): Job | undefined {
  if (state.runQueue.length > 0) return state.runQueue.shift();
  if (state.agentQueue.length > 0 && state.agentActiveWorkers < AGENT_MAX_CONCURRENCY) return state.agentQueue.shift();
  return undefined;
}

function pump(): void {
  while (state.activeWorkers < MAX_CONCURRENCY) {
    const job = nextJob();
    if (!job) return;
    state.activeWorkers++;
    if (job.lane === "agent-retry") state.agentActiveWorkers++;
    Promise.resolve()
      .then(() => job.fn())
      .catch((err) => {
        console.error(`[delayed-jobs] job "${job.name}" failed:`, err);
      })
      .finally(() => {
        state.activeWorkers--;
        if (job.lane === "agent-retry") state.agentActiveWorkers--;
        pump();
      });
  }
}

// Whether the lane's run queue is full at fire time. The default lane counts
// both queues against the whole cap; the agents' queue is held to its share,
// so the default lane always keeps the rest.
function queueFull(lane: DelayedJobLane): boolean {
  if (lane === "agent-retry") return state.agentQueue.length >= AGENT_MAX_QUEUE;
  return state.runQueue.length + state.agentQueue.length >= MAX_QUEUE;
}

// Schedules a best-effort job to run after delayMs, then through a bounded worker
// pool. Returns false (dropped) when the pending-timer cap is already reached.
//
// Two drop points, two signals: a schedule-time refusal is the `false` return
// (the caller is still on the stack and can react); a FIRE-time drop happens
// long after the caller got `true`, so it is reported through `opts.onDrop`
// instead — the only way a caller that must record every lost job (the
// notify-agents retry chain) can learn about it. onDrop is best-effort too: it
// is never awaited and a throw inside it cannot poison the pool.
export function scheduleDelayed(
  delayMs: number,
  fn: () => Promise<void>,
  opts: { name: string; onDrop?: () => void; lane?: DelayedJobLane }
): boolean {
  const lane = opts.lane ?? "default";
  if (state.pendingTimers >= MAX_PENDING) {
    console.warn(
      `[delayed-jobs] dropping "${opts.name}": pending cap reached (${MAX_PENDING})`
    );
    return false;
  }
  if (lane === "agent-retry" && state.agentPendingTimers >= AGENT_MAX_PENDING) {
    console.warn(
      `[delayed-jobs] dropping "${opts.name}": agent-retry pending share reached (${AGENT_MAX_PENDING})`
    );
    return false;
  }
  state.pendingTimers++;
  if (lane === "agent-retry") state.agentPendingTimers++;
  // .unref() so pending delayed jobs don't prevent process shutdown
  setTimeout(() => {
    state.pendingTimers--;
    if (lane === "agent-retry") state.agentPendingTimers--;
    if (queueFull(lane)) {
      // A job accepted earlier (caller already got `true`) is being dropped at
      // fire time under queue saturation. These follow-ups are best-effort and
      // self-heal on the next sync tick, but the loss is a real degradation, so
      // surface it at error level rather than as an informational warning.
      console.error(
        `[delayed-jobs] dropping "${opts.name}" at fire time: queue cap reached (${lane === "agent-retry" ? AGENT_MAX_QUEUE : MAX_QUEUE})`
      );
      if (opts.onDrop) {
        try {
          opts.onDrop();
        } catch (err) {
          console.error(`[delayed-jobs] onDrop for "${opts.name}" failed:`, err);
        }
      }
      return;
    }
    const job = { name: opts.name, fn, lane };
    if (lane === "agent-retry") state.agentQueue.push(job);
    else state.runQueue.push(job);
    pump();
  }, delayMs).unref();
  return true;
}
