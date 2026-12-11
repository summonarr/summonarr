import "server-only";
import { processSingleton } from "./process-singleton";

// Bounded-concurrency runners. Several hot paths fan out a large list of async
// work (paged TMDB list fetches, per-item OMDB rating lookups). A bare
// `Promise.all(items.map(fn))` issues every task at once, which can saturate the
// small Prisma connection pool and burst hundreds of requests at upstream APIs
// (TMDB ~50 req/s, OMDB free tier 1k/day). These cap the number of in-flight
// tasks while preserving input order.

/**
 * Run `fn` over `items` with at most `limit` invocations in flight at once.
 * Mirrors `Promise.all`: results preserve input order and the returned promise
 * rejects with the first rejection. Use when each task handles its own errors
 * (or when a rejection should abort the batch): after a rejection no worker
 * claims another item, so the upstream calls and writes stop with the batch.
 * Tasks already in flight still run to completion.
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const n = items.length;
  if (n === 0) return [];
  const workers = Math.max(1, Math.min(Math.floor(limit) || 1, n));
  const results = new Array<R>(n);
  let cursor = 0;
  let failed = false;

  async function run(): Promise<void> {
    // `cursor++` is atomic between awaits on a single-threaded event loop, so no
    // two workers ever claim the same index.
    while (!failed && cursor < n) {
      const i = cursor++;
      try {
        results[i] = await fn(items[i], i);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  }

  await Promise.all(Array.from({ length: workers }, run));
  return results;
}

/**
 * Bounded-concurrency `Promise.allSettled`: at most `limit` tasks in flight,
 * results in input order, never rejects. Drop-in replacement for
 * `Promise.allSettled(items.map(fn))` on large fan-outs.
 */
export async function settleLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  return mapLimit(items, limit, async (item, i): Promise<PromiseSettledResult<R>> => {
    try {
      return { status: "fulfilled", value: await fn(item, i) };
    } catch (reason) {
      return { status: "rejected", reason };
    }
  });
}

/**
 * In-flight request coalescing: concurrent callers passing the same key share
 * ONE execution of `factory` (and its settled value). The key clears when the
 * shared promise settles — this dedups simultaneous work, it is not a memo.
 * List/detail helpers wrap their whole cache-check-then-fetch body in this,
 * keyed on the cache key, so a cold-cache stampede collapses to one upstream
 * fan-out plus one cache write (guardrail 31). One process-wide key namespace:
 * callers key with their cache key (`movie:603:details`, `trakt:popular:tv`),
 * which is already globally unique.
 */
// Process-wide, not per chunk copy of this module (guardrail 27a): callers in
// different server chunks asking for one key must share the one execution.
const inflight = processSingleton("concurrency:inflight", () => new Map<string, Promise<unknown>>());
export function coalesce<T>(key: string, factory: () => Promise<T>): Promise<T> {
  const existing = inflight.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const promise = factory().finally(() => { inflight.delete(key); });
  inflight.set(key, promise);
  return promise;
}
