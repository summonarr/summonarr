// The helpers both poller passes share (src/lib/session-poll-shared.ts).
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.TOKEN_ENCRYPTION_KEY ??= "ab".repeat(32);
process.env.DATABASE_URL ??= "postgresql://unit:unit@127.0.0.1:9/never_connects";

const { progressPercentOf, posterOf, continuingUpdateFields } = await import("../src/lib/session-poll-shared.ts");

test("progressPercentOf is 0 for an unknown duration and a plain ratio otherwise", () => {
  assert.equal(progressPercentOf(500, 0), 0);
  assert.equal(progressPercentOf(250, 1000), 25);
});

test("posterOf answers only for a resolved title the tick looked up", () => {
  const posters = new Map<string, string | null>([["7:MOVIE", "/p.jpg"], ["8:TV", null]]);
  assert.equal(posterOf(posters, 7, "MOVIE"), "/p.jpg");
  assert.equal(posterOf(posters, 8, "TV"), null);
  assert.equal(posterOf(posters, 7, "TV"), null);
  assert.equal(posterOf(posters, null, "MOVIE"), null);
  assert.equal(posterOf(posters, 7, null), null);
});

test("continuingUpdateFields writes each field only when it has something to say", () => {
  const none = continuingUpdateFields({ existing: { durationMs: 5n }, increment: 0n, durationMs: 100, tmdbId: null, mediaType: null, posterPath: null });
  assert.deepEqual(none, {});
  const all = continuingUpdateFields({ existing: { durationMs: 0n }, increment: 5000n, durationMs: 100, tmdbId: 7, mediaType: "MOVIE", posterPath: "/p.jpg" });
  assert.deepEqual(all, { playtimeMs: { increment: 5000n }, durationMs: 100n, tmdbId: 7, mediaType: "MOVIE", posterPath: "/p.jpg" });
  const noDuration = continuingUpdateFields({ existing: { durationMs: 0n }, increment: 0n, durationMs: 0, tmdbId: null, mediaType: null, posterPath: null });
  assert.deepEqual(noDuration, {}, "a zero duration is never backfilled");
});

// ── bounded per-tick work (guardrails 7b, 31) ───────────────────────────────

const { writeEachSession, capPolledSessions, MAX_POLLED_SESSIONS, SESSION_WRITE_CONCURRENCY } =
  await import("../src/lib/session-poll-shared.ts");
const { resetLogDedup } = await import("../src/lib/log-dedup.ts");

test("writeEachSession runs at most SESSION_WRITE_CONCURRENCY writes at once, calls them in item order, and skips a failure", async () => {
  assert.ok(SESSION_WRITE_CONCURRENCY >= 1 && SESSION_WRITE_CONCURRENCY <= 4, "below the max:5 pool");
  const items = Array.from({ length: 40 }, (_, i) => i);
  const calls: number[] = [];
  let inFlight = 0;
  let peak = 0;
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    const out = await writeEachSession(items, String, async (i) => {
      calls.push(i); // the synchronous prefix
      inFlight++;
      peak = Math.max(peak, inFlight);
      // Uneven delays so a later write can finish before an earlier one.
      await new Promise<void>((r) => setTimeout(r, (i * 7) % 5));
      inFlight--;
      if (i === 13) throw new Error("boom");
      return i * 2;
    });
    assert.deepEqual(calls, items, "each write starts in item order (the Jellyfin fallback-row claim relies on it)");
    assert.ok(peak <= SESSION_WRITE_CONCURRENCY, `peak ${peak} writes in flight`);
    assert.equal(out[13], "skipped", "a failed write is skipped, not fatal");
    assert.deepEqual(out.filter((_, i) => i !== 13), items.filter((i) => i !== 13).map((i) => i * 2), "results keep item order");
  } finally {
    console.warn = origWarn;
  }
});

test("capPolledSessions keeps the first MAX_POLLED_SESSIONS, marks the tick truncated, and warns once per change", () => {
  resetLogDedup();
  const warned: string[] = [];
  const origWarn = console.warn;
  console.warn = (...a: unknown[]) => { warned.push(a.map(String).join(" ")); };
  try {
    const exact = Array.from({ length: MAX_POLLED_SESSIONS }, (_, i) => i);
    const fit = capPolledSessions("plex", "", exact);
    assert.equal(fit.truncated, false);
    assert.equal(fit.sessions.length, MAX_POLLED_SESSIONS);
    assert.equal(warned.length, 0, "a list within the cap says nothing");

    const big = Array.from({ length: 200_000 }, (_, i) => i);
    const cut = capPolledSessions("plex", "", big);
    assert.equal(cut.truncated, true);
    assert.deepEqual(cut.sessions, big.slice(0, MAX_POLLED_SESSIONS));
    capPolledSessions("plex", "", big);
    assert.equal(warned.length, 1, "an unchanged truncation warns once (guardrail 7b)");
    assert.match(warned[0], /^\[play-history\] /);

    capPolledSessions("jellyfin", "", big);
    assert.equal(warned.length, 2, "each source and instance warns for itself");

    capPolledSessions("plex", "", exact); // cleared …
    capPolledSessions("plex", "", big); // … and back
    assert.equal(warned.length, 3, "a truncation that comes back warns again");
  } finally {
    console.warn = origWarn;
    resetLogDedup();
  }
});
