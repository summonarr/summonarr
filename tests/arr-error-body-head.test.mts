// A non-2xx Radarr/Sonarr answer keeps only the head of its body, and the body
// is read only that far: a proxy's multi-megabyte error page is cancelled, not
// downloaded and decoded to be cut afterwards.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readErrorBodyHead } from "../src/lib/arr-client.ts";

const HEAD_CHARS = 64 * 1024;

function endlessBody(chunkBytes: number, fill: number) {
  const state = { pulled: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        state.pulled += chunkBytes;
        controller.enqueue(new Uint8Array(chunkBytes).fill(fill));
      },
      cancel() {
        state.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, state };
}

test("a short error body is answered whole", async () => {
  const res = new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
  assert.equal(await readErrorBodyHead(res), '{"message":"Not Found"}');
});

test("no body answers the empty string", async () => {
  assert.equal(await readErrorBodyHead(new Response(null, { status: 502 })), "");
});

test("a giant error page is read only as far as its head, then cancelled", async () => {
  const { stream, state } = endlessBody(16 * 1024, 0x61);
  const text = await readErrorBodyHead(new Response(stream, { status: 502 }));
  assert.equal(text.length, HEAD_CHARS);
  assert.equal(text, "a".repeat(HEAD_CHARS));
  assert.ok(state.cancelled, "the rest of the body is cancelled");
  assert.ok(state.pulled <= HEAD_CHARS * 4 + 16 * 1024, `read ${state.pulled} bytes of an endless body`);
});

test("a multi-byte body still yields the full head of characters", async () => {
  // "€" is three UTF-8 bytes and one UTF-16 unit: the densest case for the byte bound.
  const euro = new TextEncoder().encode("€".repeat(HEAD_CHARS + 500));
  const text = await readErrorBodyHead(new Response(euro, { status: 500 }));
  assert.equal(text, "€".repeat(HEAD_CHARS));
});

test("a body that fails mid-read answers the status text", async () => {
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.error(new Error("socket reset"));
    },
  });
  assert.equal(await readErrorBodyHead(new Response(stream, { status: 502, statusText: "Bad Gateway" })), "Bad Gateway");
});
