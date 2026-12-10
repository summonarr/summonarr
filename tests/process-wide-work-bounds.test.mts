// Turbopack compiles a lib module into every server chunk that imports it, so
// module-level state is per chunk (src/lib/process-singleton.ts). Two bounds
// that must hold for the whole server are pinned here with a cache-busted
// second import, the unit-test stand-in for a second chunk:
//   - coalesce (src/lib/concurrency.ts): callers in different chunks asking for
//     one key share one execution;
//   - the delayed-job worker pool (src/lib/delayed-jobs.ts): its concurrency
//     cap counts every chunk's jobs together.
import { test } from "node:test";
import assert from "node:assert/strict";

type Concurrency = typeof import("../src/lib/concurrency.ts");
type DelayedJobs = typeof import("../src/lib/delayed-jobs.ts");

// A second copy of a module: the query string defeats the module cache.
async function copyOf<T>(file: string, chunk: string): Promise<T> {
  return (await import(`../src/lib/${file}?chunk=${chunk}`)) as T;
}

const tick = (ms = 0) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("coalesce shares one execution across two copies of the module", async () => {
  const a = await copyOf<Concurrency>("concurrency.ts", "page");
  const b = await copyOf<Concurrency>("concurrency.ts", "route");
  assert.notEqual(a.coalesce, b.coalesce, "the two imports must be separate module instances");

  let runs = 0;
  // One gate for every run, so a second execution fails the count below
  // instead of leaving the first caller waiting forever.
  let release!: (value: string) => void;
  const gate = new Promise<string>((resolve) => { release = resolve; });
  const factory = () => {
    runs++;
    return gate;
  };
  const first = a.coalesce("process-wide-test:key", factory);
  const second = b.coalesce("process-wide-test:key", factory);
  release("done");
  assert.deepEqual(await Promise.all([first, second]), ["done", "done"]);
  assert.equal(runs, 1);

  // Settled: the key is free again, in either copy.
  const third = b.coalesce("process-wide-test:key", async () => "again");
  assert.equal(await third, "again");
});

test("the delayed-job concurrency cap counts both copies' jobs together", async () => {
  process.env.DELAYED_JOBS_MAX_CONCURRENCY = "2";
  delete process.env.DELAYED_JOBS_MAX_PENDING;
  delete process.env.DELAYED_JOBS_MAX_QUEUE;
  const a = await copyOf<DelayedJobs>("delayed-jobs.ts", "page");
  const b = await copyOf<DelayedJobs>("delayed-jobs.ts", "route");
  assert.notEqual(a.scheduleDelayed, b.scheduleDelayed);

  let running = 0;
  let peak = 0;
  let finished = 0;
  const releases: Array<() => void> = [];
  const job = () =>
    new Promise<void>((resolve) => {
      running++;
      peak = Math.max(peak, running);
      releases.push(() => {
        running--;
        finished++;
        resolve();
      });
    });

  for (let i = 0; i < 3; i++) {
    assert.equal(a.scheduleDelayed(0, job, { name: `page-${i}` }), true);
    assert.equal(b.scheduleDelayed(0, job, { name: `route-${i}` }), true);
  }
  await tick(20);
  assert.equal(running, 2, "two workers for the process, not two per copy");

  while (finished < 6) {
    const next = releases.shift();
    if (next) next();
    await tick(5);
  }
  assert.equal(peak, 2);
});
