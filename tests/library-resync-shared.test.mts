// The tail both per-source Resync routes share: when the orchestrator's
// success stamp is earned, and the audit row + answer body.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
process.env.NEXTAUTH_SECRET = "library-resync-shared-secret-0123456";

const { stampsOrchestratorSuccess, finishResync } = await import("../src/lib/library-resync.ts");
const { CRON_DEGRADED_HEADER } = await import("../src/lib/cron-run-outcome.ts");

test("only a full replace of the lone default server earns the orchestrator's success stamp", () => {
  const ok = { instance: "", recentOnly: false, registeredServers: 1 };
  assert.equal(stampsOrchestratorSuccess(ok), true);
  assert.equal(stampsOrchestratorSuccess({ ...ok, registeredServers: 0 }), true);
  assert.equal(stampsOrchestratorSuccess({ ...ok, instance: "remote" }), false);
  assert.equal(stampsOrchestratorSuccess({ ...ok, recentOnly: true }), false);
  assert.equal(stampsOrchestratorSuccess({ ...ok, registeredServers: 2 }), false);
});

test("finishResync answers the scanned counts and the full flag", async () => {
  const res = finishResync("plex", { trigger: "cron", userId: null, userName: "system" } as never, {
    movies: 3, tv: 2, checked: 5, marked: 1, recentOnly: true,
  });
  assert.deepEqual(await res.json(), { scanned: { movies: 3, tv: 2 }, checked: 5, marked: 1, full: false });
});

test("both Resync routes finish through the shared helpers, not their own copies", () => {
  for (const src of ["src/app/api/sync/plex/route.ts", "src/app/api/sync/jellyfin/route.ts"]) {
    const text = readFileSync(new URL(`../${src}`, import.meta.url), "utf8");
    assert.match(text, /finishResync\(/, `${src} finishes through finishResync`);
    assert.match(text, /stampResyncSuccess\(/, `${src} stamps through stampResyncSuccess`);
    assert.doesNotMatch(text, /LIBRARY_SYNC/, `${src} writes no audit row of its own`);
  }
});

// ── runResyncHoldingLock: when the caller is answered ────────────────────────
{
  const { Client } = await import("pg");
  const { runResyncHoldingLock } = await import("../src/lib/library-resync.ts");
  const calls: string[] = [];
  const pgProto = Client.prototype as unknown as {
    connect: () => Promise<void>;
    query: (t: string) => Promise<{ rows: unknown[] }>;
    end: () => Promise<void>;
  };
  pgProto.connect = async () => {};
  pgProto.query = async (text) => {
    if (text.includes("pg_try_advisory_lock")) return { rows: [{ acquired: true }] };
    if (text.includes("pg_advisory_unlock")) calls.push("unlock");
    return { rows: [] };
  };
  pgProto.end = async () => {};

  // A run whose held work finishes only when `finish` is called.
  const runWith = (answer?: "early" | "onRelease") => {
    let finish!: () => void;
    const heldWork = new Promise<void>((r) => { finish = r; });
    const answered = runResyncHoldingLock(
      4242,
      async (_signal, hold) => { hold(heldWork); return Response.json({ ok: true }); },
      () => Response.json({ skipped: true }),
      answer,
    ).then((res) => { calls.push("answered"); return res; });
    return { answered, finish };
  };
  const settle = () => new Promise((r) => setTimeout(r, 20));

  test("by default the caller is answered while the held work still keeps the lock", async () => {
    calls.length = 0;
    const { answered, finish } = runWith();
    await answered;
    assert.deepEqual(calls, ["answered"]);
    finish();
    await settle();
    assert.deepEqual(calls, ["answered", "unlock"]);
  });

  test("a background job is answered only once the lock is released, so the next server's request can take it", async () => {
    calls.length = 0;
    const { answered, finish } = runWith("onRelease");
    await settle();
    assert.deepEqual(calls, [], "answered while the held work still had the lock");
    finish();
    const res = await answered;
    assert.deepEqual(calls, ["unlock", "answered"]);
    assert.deepEqual(await res.json(), { ok: true });
  });

  test("a background job whose held work outruns the lock reports the built answer, degraded, once the lock is released", async () => {
    calls.length = 0;
    let finish!: () => void;
    const heldWork = new Promise<void>((r) => { finish = r; });
    let answer: Response | undefined;
    const settled = runResyncHoldingLock(
      4243,
      async (_signal, hold) => { hold(heldWork); return Response.json({ scanned: { movies: 3, tv: 1 } }); },
      () => Response.json({ skipped: true }),
      "onRelease",
      { timeoutMs: 10, settleGraceMs: 5_000 },
    ).then(
      (res) => { answer = res; calls.push("answered"); },
      (err: unknown) => { calls.push(`failed:${(err as Error).name}`); },
    );
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(calls, [], "the job reported while the lock was still held");
    finish();
    await settled;
    assert.deepEqual(calls, ["unlock", "answered"]);
    assert.equal(answer!.status, 200);
    assert.equal(answer!.headers.get(CRON_DEGRADED_HEADER), "episode-cache-cut-short", "the run ledger must record it degraded");
    assert.deepEqual(await answer!.json(), { scanned: { movies: 3, tv: 1 }, episodeCacheCutShort: true });
  });

  test("a background job that times out before its answer is built still fails, once the lock is released", async () => {
    calls.length = 0;
    let finish!: () => void;
    const stuck = new Promise<void>((r) => { finish = r; });
    const settled = runResyncHoldingLock(
      4244,
      async () => { await stuck; return Response.json({ ok: true }); },
      () => Response.json({ skipped: true }),
      "onRelease",
      { timeoutMs: 10, settleGraceMs: 5_000 },
    ).then(
      () => { calls.push("answered"); },
      (err: unknown) => { calls.push(`failed:${(err as Error).name}`); },
    );
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(calls, [], "the job reported its timeout while the lock was still held");
    finish();
    await settled;
    assert.deepEqual(calls, ["unlock", "failed:AdvisoryLockTimeoutError"]);
  });

  test("the orchestrator's background job settles a lock timeout as a wind-down only once the lock is released", async () => {
    const { windDownOnLockTimeout } = await import("../src/lib/library-sync-jobs.ts");
    const { withAdvisoryLock } = await import("../src/lib/advisory-lock.ts");
    calls.length = 0;
    let finish!: () => void;
    const stuck = new Promise<void>((r) => { finish = r; });
    let answer: Response | undefined;
    const settled = windDownOnLockTimeout(
      withAdvisoryLock(4245, async () => { await stuck; return Response.json({ marked: 1 }); }, () => Response.json({ skipped: true }), { timeoutMs: 10, settleGraceMs: 5_000 }),
      () => Response.json({ windDown: true, error: "stopped" }),
    ).then((res) => { answer = res; calls.push("answered"); }, (err: unknown) => { calls.push(`failed:${(err as Error).name}`); });
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(calls, [], "the job settled while the run still held the lock");
    finish();
    await settled;
    assert.deepEqual(calls, ["unlock", "answered"]);
    assert.deepEqual(await answer!.json(), { windDown: true, error: "stopped" });
    // syncJobNote reads it as the run's wind-down, not "Sync failed (500)".
    const { syncJobNote } = await import("../src/components/admin/sync-summary.ts");
    const note = syncJobNote({ status: 200, data: { windDown: true, error: "stopped" } }, ((k: string) => k) as never);
    assert.deepEqual([note.text, note.isError], ["stopped", true]);
  });

  test("windDownOnLockTimeout passes any other failure on unchanged", async () => {
    const { windDownOnLockTimeout } = await import("../src/lib/library-sync-jobs.ts");
    await assert.rejects(windDownOnLockTimeout(Promise.reject(new Error("boom")), () => Response.json({})), /boom/);
  });

  test("the orchestrator route's background job runs through windDownOnLockTimeout; the synchronous run does not", () => {
    const src = readFileSync(new URL("../src/app/api/sync/route.ts", import.meta.url), "utf8");
    assert.match(src, /startLibraryJob\(actor\.userId, "sync-full", runAsJob\)/);
    assert.match(src, /const runAsJob = [^\n]*windDownOnLockTimeout\(locked\(\)/);
    assert.match(src, /const run = \(\) => withCronRunRecording\("sync:full", locked\);/);
  });

  test("both Resync routes run their background job to the lock's release", () => {
    for (const svc of ["plex", "jellyfin"]) {
      const src = readFileSync(new URL(`../src/app/api/sync/${svc}/route.ts`, import.meta.url), "utf8");
      assert.match(src, /startLibraryJob\([^\n]*\(\) => run\("onRelease"\)\)/, `${svc} job answers early`);
    }
  });
}
