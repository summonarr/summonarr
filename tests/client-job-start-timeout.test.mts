// The request that STARTS a background job (replace-file-job.ts,
// release-search-job.ts, through job-poll.ts's startJobRequest) ends on its
// own. Every status poll was already bounded; the start was not, so a
// connection that was accepted and never answered left the promise pending and
// the button busy until a reload. Past its deadline the start now answers
// status 0 ("no answer, it may still be running"), while a real network
// failure still rejects as a bare fetch would.
import { test } from "node:test";
import assert from "node:assert/strict";

const { runReplaceFileJob } = await import("../src/lib/client/replace-file-job.ts");
const { runReleaseSearchJob } = await import("../src/lib/client/release-search-job.ts");
const { runLibrarySyncs } = await import("../src/lib/client/library-sync.ts");
const { startJobRequest, START_REQUEST_TIMEOUT_MS } = await import("../src/lib/client/job-poll.ts");

// A server that accepts the request and never answers: settles only when the
// request's own signal aborts, as a real fetch does.
function stalled() {
  const signals: Array<AbortSignal | null | undefined> = [];
  const fetchFn = ((_input: RequestInfo | URL, init?: RequestInit) => {
    signals.push(init?.signal);
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")));
    });
  }) as typeof fetch;
  return { fetchFn, signals };
}

test("a replace whose start request is never answered ends as 'no answer' instead of hanging", async () => {
  const s = stalled();
  const answer = await runReplaceFileJob(s.fetchFn, "/api/issues/i1/files", { fileIds: [1] }, { startTimeoutMs: 20 });
  assert.deepEqual(answer, { status: 0, data: null });
  assert.ok(s.signals[0] instanceof AbortSignal, "the start request carries a deadline");
});

test("a release search whose first request is never answered ends as 'no answer'", async () => {
  const s = stalled();
  const answer = await runReleaseSearchJob(s.fetchFn, "/api/issues/i1/releases?instance=", { startTimeoutMs: 20 });
  assert.deepEqual(answer, { status: 0, data: null });
  assert.ok(s.signals[0] instanceof AbortSignal);
});

test("a network failure on the start still rejects; only the deadline reads as no answer", async () => {
  const failing = (async () => {
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  await assert.rejects(runReplaceFileJob(failing, "/x", {}, { startTimeoutMs: 1_000 }), /fetch failed/);
  await assert.rejects(runReleaseSearchJob(failing, "/x", { startTimeoutMs: 1_000 }), /fetch failed/);
});

test("an answered start is returned with its status and body, and the default deadline outlasts a proxy's hold", async () => {
  const ok = (async () => new Response(JSON.stringify({ job: "abc" }), { status: 202 })) as typeof fetch;
  assert.deepEqual(await startJobRequest(ok, "/x", {}, null), { status: 202, data: { job: "abc" } });
  const html = (async () => new Response("<html>", { status: 502 })) as typeof fetch;
  assert.deepEqual(await startJobRequest(html, "/x", {}, {}), { status: 502, data: {} }, "a body that is not JSON reads as the fallback");
  assert.ok(START_REQUEST_TIMEOUT_MS >= 60_000);
});

test("a start answered by a sign-in page (a 2xx that isn't JSON, or came through a redirect) is no answer, never a finished run", async () => {
  const loginPage = (async () => new Response("<html>Sign in</html>", { status: 200, headers: { "content-type": "text/html" } })) as typeof fetch;
  const redirected = (async () => {
    const res = new Response(JSON.stringify({ ok: true }), { status: 200 });
    Object.defineProperty(res, "redirected", { value: true });
    return res;
  }) as typeof fetch;
  for (const fetchFn of [loginPage, redirected]) {
    assert.equal(await startJobRequest(fetchFn, "/x", {}, {}), null);
    assert.deepEqual(await runReplaceFileJob(fetchFn, "/x", {}), { status: 0, data: null });
    assert.deepEqual(await runReleaseSearchJob(fetchFn, "/x"), { status: 0, data: null });
  }
  const runs = await runLibrarySyncs([{ service: "plex", slug: "", name: "Plex" }], { fetchFn: loginPage, url: () => "/x" });
  assert.equal(runs?.[0].outcome.kind, "noAnswer", "a Resync that never reached the server is not '0 items synced'");
});

test("a start whose status line arrived but whose body stalls past the deadline is no answer, not that status", async () => {
  const stalledBody = ((_input: RequestInfo | URL, init?: RequestInit) =>
    Promise.resolve({
      status: 202,
      json: () =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    } as unknown as Response)) as typeof fetch;
  assert.equal(await startJobRequest(stalledBody, "/x", {}, {}, 20), null);
  assert.deepEqual(await runReplaceFileJob(stalledBody, "/x", {}, { startTimeoutMs: 20 }), { status: 0, data: null });
});
