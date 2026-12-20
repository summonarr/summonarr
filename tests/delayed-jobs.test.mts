// Unit tests for the delayed-job scheduler (src/lib/delayed-jobs.ts) — the
// bounded, best-effort timer + worker pool behind post-sync follow-ups. Its
// safety properties are the caps: DELAYED_JOBS_MAX_PENDING rejects at schedule
// time (caller gets `false`), DELAYED_JOBS_MAX_QUEUE drops at fire time (the
// caller already got `true` — the loss is logged at error level), and
// DELAYED_JOBS_MAX_CONCURRENCY bounds simultaneous workers. Invalid knob
// values (garbage, zero, negative, unset) must fall back to the defaults
// (500/100/4), and a failing job must release its worker slot instead of
// poisoning the pool. The knobs are read once at module evaluation, so each
// configuration is exercised via a cache-busted dynamic re-import (`?bust=N`),
// mirroring sse-emitter.test.mts.
import { test } from "node:test";
import assert from "node:assert/strict";

type DelayedJobsModule = typeof import("../src/lib/delayed-jobs.ts");

let bust = 0;
async function loadWithEnv(knobs: {
  pending?: string;
  queue?: string;
  concurrency?: string;
}): Promise<DelayedJobsModule> {
  const set = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  set("DELAYED_JOBS_MAX_PENDING", knobs.pending);
  set("DELAYED_JOBS_MAX_QUEUE", knobs.queue);
  set("DELAYED_JOBS_MAX_CONCURRENCY", knobs.concurrency);
  bust += 1;
  return (await import(`../src/lib/delayed-jobs.ts?bust=${bust}`)) as DelayedJobsModule;
}

// Silences and records console.warn/console.error so cap-drop messages can be
// asserted exactly (they carry the effective cap value — the only way to
// observe what the knob parsed to).
function capture(method: "warn" | "error"): { messages: string[]; restore: () => void } {
  const original = console[method];
  const messages: string[] = [];
  console[method] = (...args: unknown[]) => {
    messages.push(args.map(String).join(" "));
  };
  return {
    messages,
    restore: () => {
      console[method] = original;
    },
  };
}

// A manually-opened latch: jobs awaiting it stay "running" and hold their
// worker slot until the test releases them.
function gate(): { promise: Promise<void>; open: () => void } {
  let release: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, open: () => release?.() };
}

function waitFor(cond: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const timer = setInterval(() => {
      if (cond()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() > deadline) {
        clearInterval(timer);
        reject(new Error(`timed out waiting for ${what}`));
      }
    }, 2);
  });
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Instance with tiny, explicitly-valid knobs: pending 2, queue 1, concurrency 1.
const small = await loadWithEnv({ pending: "2", queue: "1", concurrency: "1" });
// Instance where every knob is invalid a different way: garbage, zero, negative
// — all three must fall back to the defaults (500 / 100 / 4).
const defaults = await loadWithEnv({ pending: "abc", queue: "0", concurrency: "-4" });
// Instance pinning parseInt semantics: "1.9" truncates to 1.
const fractional = await loadWithEnv({ pending: "1.9", queue: "10", concurrency: "2" });
// Instance with the knobs entirely unset (the undefined branch of the parser).
const unset = await loadWithEnv({});

test("pending cap: admits exactly MAX_PENDING timers, rejects the overflow at schedule time", async () => {
  const warn = capture("warn");
  let ran = 0;
  const fn = async () => {
    ran += 1;
  };
  try {
    assert.equal(small.scheduleDelayed(1, fn, { name: "p1" }), true);
    assert.equal(small.scheduleDelayed(1, fn, { name: "p2" }), true);
    // Third outstanding timer exceeds the cap of 2 → rejected synchronously.
    assert.equal(small.scheduleDelayed(1, fn, { name: "p3" }), false);
    assert.equal(warn.messages.length, 1);
    assert.match(warn.messages[0], /\[delayed-jobs\] dropping "p3": pending cap reached \(2\)/);
    await waitFor(() => ran === 2, "the two admitted jobs to run");
    // A fired timer frees its pending slot: capacity is restored.
    assert.equal(small.scheduleDelayed(1, fn, { name: "p4" }), true);
    await waitFor(() => ran === 3, "the post-drain job to run");
    assert.equal(ran, 3); // the rejected job never executed
    assert.equal(warn.messages.length, 1); // and warned exactly once
  } finally {
    warn.restore();
  }
});

test("concurrency cap of 1 serializes: the second job waits until the first releases its worker", async () => {
  const g = gate();
  let started = 0;
  let finished = 0;
  const fn = async () => {
    started += 1;
    await g.promise;
    finished += 1;
  };
  assert.equal(small.scheduleDelayed(1, fn, { name: "c1" }), true);
  assert.equal(small.scheduleDelayed(1, fn, { name: "c2" }), true);
  await waitFor(() => started === 1, "the first worker to start");
  await sleep(30); // give a broken pool the chance to (wrongly) start the second
  assert.equal(started, 1); // exactly one concurrent worker
  g.open();
  await waitFor(() => finished === 2, "both jobs to finish");
  assert.equal(started, 2);
});

test("queue cap: a job admitted at schedule time (true) is dropped at fire time when the queue is full", async () => {
  const err = capture("error");
  const g = gate();
  let started = 0;
  let finished = 0;
  let overflowRan = false;
  const blocker = async () => {
    started += 1;
    await g.promise;
    finished += 1;
  };
  try {
    assert.equal(small.scheduleDelayed(1, blocker, { name: "q-active" }), true);
    await waitFor(() => started === 1, "the blocking job to occupy the worker");
    assert.equal(small.scheduleDelayed(1, blocker, { name: "q-queued" }), true);
    await sleep(30); // its timer fires → it now fills the 1-slot queue
    // Admission still succeeds — the pending-timer cap is the only schedule-time
    // check. The drop happens later, at fire time.
    assert.equal(
      small.scheduleDelayed(1, async () => {
        overflowRan = true;
      }, { name: "q-overflow" }),
      true,
    );
    await waitFor(() => err.messages.length === 1, "the fire-time drop to be logged");
    assert.match(
      err.messages[0],
      /\[delayed-jobs\] dropping "q-overflow" at fire time: queue cap reached \(1\)/,
    );
    g.open();
    await waitFor(() => finished === 2, "the two surviving jobs to finish");
    await sleep(30);
    assert.equal(overflowRan, false); // dropped for good — best-effort, no retry
    assert.equal(started, 2);
  } finally {
    err.restore();
  }
});

test("a failing job is logged with its name and releases its worker slot for the next job", async () => {
  const err = capture("error");
  let survivorRan = false;
  // Throws synchronously: the Promise.resolve().then wrapper must still route
  // it to the catch instead of letting it escape the pump.
  const boom = (): Promise<void> => {
    throw new Error("kaboom");
  };
  try {
    assert.equal(small.scheduleDelayed(1, boom, { name: "explodes" }), true);
    assert.equal(
      small.scheduleDelayed(1, async () => {
        survivorRan = true;
      }, { name: "survivor" }),
      true,
    );
    // Concurrency is 1: the survivor can only run if the failed job's .finally
    // decremented activeWorkers and re-pumped.
    await waitFor(() => survivorRan, "the job after the failure to run");
    assert.equal(err.messages.length, 1);
    assert.match(err.messages[0], /\[delayed-jobs\] job "explodes" failed:.*kaboom/);
  } finally {
    err.restore();
  }
});

test("invalid knobs fall back to defaults: unparseable MAX_PENDING becomes 500", async () => {
  const warn = capture("warn");
  let ran = 0;
  const fn = async () => {
    ran += 1;
  };
  try {
    for (let i = 0; i < 500; i++) {
      assert.equal(defaults.scheduleDelayed(1, fn, { name: `bulk-${i}` }), true);
    }
    // The 501st outstanding timer is rejected — pinning the default exactly.
    assert.equal(defaults.scheduleDelayed(1, fn, { name: "bulk-overflow" }), false);
    assert.equal(warn.messages.length, 1);
    assert.match(warn.messages[0], /pending cap reached \(500\)/);
    await waitFor(() => ran === 500, "all 500 admitted jobs to drain");
    assert.equal(ran, 500);
  } finally {
    warn.restore();
  }
});

test("invalid knobs fall back to defaults: zero queue → 100 slots, negative concurrency → 4 workers", async () => {
  const err = capture("error");
  const g = gate();
  let started = 0;
  let finished = 0;
  const fn = async () => {
    started += 1;
    await g.promise;
    finished += 1;
  };
  try {
    // 105 gate-blocked jobs: 4 occupy the default worker pool, 100 fill the
    // default queue, and the 105th is dropped at fire time.
    for (let i = 0; i < 105; i++) {
      assert.equal(defaults.scheduleDelayed(1, fn, { name: `flood-${i}` }), true);
    }
    await waitFor(() => err.messages.length === 1, "the queue-cap drop to be logged");
    assert.match(err.messages[0], /dropping "flood-104" at fire time: queue cap reached \(100\)/);
    assert.equal(started, 4); // default concurrency, not the configured -4
    g.open();
    await waitFor(() => finished === 104, "the 104 surviving jobs to drain");
    assert.equal(started, 104); // 105 admitted, exactly 1 dropped
    assert.equal(err.messages.length, 1);
  } finally {
    err.restore();
  }
});

test("parseInt semantics: MAX_PENDING of '1.9' truncates to a cap of 1", async () => {
  const warn = capture("warn");
  let ran = 0;
  const fn = async () => {
    ran += 1;
  };
  try {
    assert.equal(fractional.scheduleDelayed(1, fn, { name: "f1" }), true);
    assert.equal(fractional.scheduleDelayed(1, fn, { name: "f2" }), false);
    assert.match(warn.messages[0], /pending cap reached \(1\)/);
    await waitFor(() => ran === 1, "the admitted job to run");
    assert.equal(fractional.scheduleDelayed(1, fn, { name: "f3" }), true);
    await waitFor(() => ran === 2, "the follow-up job to run");
  } finally {
    warn.restore();
  }
});

// ── onDrop: the fire-time drop signal ──────────────────────────────────────
// A schedule-time refusal is the `false` return — the caller is still on the
// stack. A FIRE-time drop happens long after the caller got `true`, so it is
// reported through opts.onDrop (the notify-agents retry chain records it as the
// delivery's final failure — guardrail 14c). Pinned both ways: it fires exactly
// once per fire-time drop and never for a refusal, and a throwing hook is
// logged by name without poisoning the pool.

test("onDrop fires exactly once for a job dropped at FIRE time, and never for a schedule-time refusal", async () => {
  const err = capture("error");
  const warn = capture("warn");
  const g = gate();
  let started = 0;
  let finished = 0;
  const blocker = async () => {
    started += 1;
    await g.promise;
    finished += 1;
  };
  const drops: Record<string, number> = { "d-fire": 0, "d-fire-2": 0, "d-refused": 0 };
  const hook = (name: string) => () => {
    drops[name] += 1;
  };
  try {
    assert.equal(small.scheduleDelayed(1, blocker, { name: "d-active" }), true);
    await waitFor(() => started === 1, "the blocking job to occupy the worker");
    assert.equal(small.scheduleDelayed(1, blocker, { name: "d-queued" }), true);
    await sleep(30); // fired → fills the 1-slot queue; pending is back to 0
    // Two admitted (pending cap 2) — both will be dropped at fire time.
    assert.equal(small.scheduleDelayed(1, async () => {}, { name: "d-fire", onDrop: hook("d-fire") }), true);
    assert.equal(small.scheduleDelayed(1, async () => {}, { name: "d-fire-2", onDrop: hook("d-fire-2") }), true);
    // The third is refused synchronously: `false` IS the signal, onDrop stays silent.
    assert.equal(small.scheduleDelayed(1, async () => {}, { name: "d-refused", onDrop: hook("d-refused") }), false);
    assert.match(warn.messages.at(-1) ?? "", /dropping "d-refused": pending cap reached \(2\)/);
    await waitFor(() => err.messages.filter((m) => m.includes("at fire time")).length === 2, "both fire-time drops to be logged");
    assert.deepEqual(drops, { "d-fire": 1, "d-fire-2": 1, "d-refused": 0 });
    g.open();
    await waitFor(() => finished === 2, "the two surviving jobs to finish");
    await sleep(30);
    assert.deepEqual(drops, { "d-fire": 1, "d-fire-2": 1, "d-refused": 0 }, "onDrop is once per drop, never re-fired");
  } finally {
    err.restore();
    warn.restore();
  }
});

test("a throwing onDrop is logged with the job's name and the pool keeps running", async () => {
  const err = capture("error");
  const g = gate();
  let started = 0;
  let finished = 0;
  const blocker = async () => {
    started += 1;
    await g.promise;
    finished += 1;
  };
  let survivorRan = false;
  try {
    assert.equal(small.scheduleDelayed(1, blocker, { name: "b-active" }), true);
    await waitFor(() => started === 1, "the blocking job to occupy the worker");
    assert.equal(small.scheduleDelayed(1, blocker, { name: "b-queued" }), true);
    await sleep(30);
    assert.equal(
      small.scheduleDelayed(1, async () => {}, {
        name: "b-boom",
        onDrop: () => {
          throw new Error("drop-hook kaboom");
        },
      }),
      true,
    );
    await waitFor(() => err.messages.some((m) => m.includes('onDrop for "b-boom" failed')), "the hook failure to be logged");
    assert.match(err.messages.find((m) => m.includes("onDrop for"))!, /\[delayed-jobs\] onDrop for "b-boom" failed:.*drop-hook kaboom/);
    g.open();
    await waitFor(() => finished === 2, "the two surviving jobs to finish");
    assert.equal(small.scheduleDelayed(1, async () => {
      survivorRan = true;
    }, { name: "b-after" }), true);
    await waitFor(() => survivorRan, "a job scheduled after the throwing hook to run");
  } finally {
    err.restore();
  }
});

test("unset knobs use the defaults: 4 concurrent workers", async () => {
  const g = gate();
  let started = 0;
  let finished = 0;
  const fn = async () => {
    started += 1;
    await g.promise;
    finished += 1;
  };
  for (let i = 0; i < 6; i++) {
    assert.equal(unset.scheduleDelayed(1, fn, { name: `u-${i}` }), true);
  }
  await waitFor(() => started === 4, "the default-sized worker pool to fill");
  await sleep(30); // a >4 pool would have started the queued jobs by now
  assert.equal(started, 4);
  g.open();
  await waitFor(() => finished === 6, "all six jobs to finish");
  assert.equal(started, 6);
});

// ── the agent-retry lane: its own share of every cap ───────────────────────
// The notify-agents retry chain runs in the "agent-retry" lane so a failing
// channel's retries can't crowd the download checks and other follow-ups out
// of the shared pool. With pending 10 / queue 4 / concurrency 2 the agents get
// 5 timers, 2 queue slots and 1 worker; the default lane keeps the rest.
const laned = await loadWithEnv({ pending: "10", queue: "4", concurrency: "2" });

test("agent retries hold at most every worker but one: a default job still starts beside them", async () => {
  const g = gate();
  let agentStarted = 0;
  let agentFinished = 0;
  let defaultRan = false;
  const agentJob = async () => {
    agentStarted += 1;
    await g.promise;
    agentFinished += 1;
  };
  for (let i = 0; i < 3; i++) {
    assert.equal(laned.scheduleDelayed(1, agentJob, { name: `agent-${i}`, lane: "agent-retry" }), true);
  }
  await waitFor(() => agentStarted === 1, "one agent retry to start");
  await sleep(30); // a pool without the share would have started a second one
  assert.equal(agentStarted, 1, "agent retries take at most concurrency - 1 workers");
  assert.equal(laned.scheduleDelayed(1, async () => {
    defaultRan = true;
  }, { name: "download-check" }), true);
  await waitFor(() => defaultRan, "the default job to run on the free worker while agents wait");
  assert.equal(agentStarted, 1);
  g.open();
  await waitFor(() => agentFinished === 3, "the agent retries to drain");
});

test("agent retries are held to their share of the pending timers; the default lane keeps the rest", async () => {
  const warn = capture("warn");
  let ran = 0;
  const fn = async () => {
    ran += 1;
  };
  try {
    for (let i = 0; i < 5; i++) {
      assert.equal(laned.scheduleDelayed(50, fn, { name: `ap-${i}`, lane: "agent-retry" }), true);
    }
    assert.equal(laned.scheduleDelayed(50, fn, { name: "ap-over", lane: "agent-retry" }), false);
    assert.match(warn.messages.at(-1) ?? "", /dropping "ap-over": agent-retry pending share reached \(5\)/);
    for (let i = 0; i < 5; i++) {
      assert.equal(laned.scheduleDelayed(50, fn, { name: `dp-${i}` }), true, "the default lane keeps its half");
    }
    await waitFor(() => ran === 10, "every admitted job to run");
  } finally {
    warn.restore();
  }
});

test("agent retries are held to their share of the run queue; a default job still queues", async () => {
  const err = capture("error");
  const g = gate();
  let started = 0;
  const blocker = async () => {
    started += 1;
    await g.promise;
  };
  const drops: string[] = [];
  let defaultRan = false;
  try {
    // Fill both workers with default jobs, then queue agent retries.
    assert.equal(laned.scheduleDelayed(1, blocker, { name: "w-1" }), true);
    assert.equal(laned.scheduleDelayed(1, blocker, { name: "w-2" }), true);
    await waitFor(() => started === 2, "both workers busy");
    for (let i = 0; i < 3; i++) {
      assert.equal(laned.scheduleDelayed(1, async () => {}, { name: `aq-${i}`, lane: "agent-retry", onDrop: () => drops.push(`aq-${i}`) }), true);
    }
    await waitFor(() => drops.length === 1, "the third agent retry to be dropped at fire time");
    assert.deepEqual(drops, ["aq-2"]);
    assert.match(err.messages.at(-1) ?? "", /dropping "aq-2" at fire time: queue cap reached \(2\)/);
    assert.equal(laned.scheduleDelayed(1, async () => {
      defaultRan = true;
    }, { name: "dq" }), true);
    await sleep(30);
    assert.equal(err.messages.length, 1, "the default job was queued, not dropped");
    g.open();
    await waitFor(() => defaultRan, "the default job to run");
  } finally {
    err.restore();
  }
});
