// The SMTP client's reply reader (src/lib/smtp.ts) must cost work in the size
// of a reply, not in size × the number of TCP segments it arrived in: a relay
// (or anyone on a plaintext hop) chooses the segmentation. Counted, never
// timed: the reader's line test is wrapped and its calls tallied.
//
// No OS socket: net.connect is swapped for an in-memory stand-in.
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { EventEmitter } from "node:events";
import { sendMail, type SmtpConfig } from "../src/lib/smtp.ts";

const CONFIG: SmtpConfig = {
  host: "smtp.example.com",
  resolvedAddress: "192.0.2.10",
  port: 2525,
  secure: false,
  requireTLS: false,
  allowPlaintextAuth: true,
};
const MSG = { from: "a@example.com", to: "b@example.com", subject: "s", html: "<p>x</p>" };

// Emits the banner as the given segments once the client listens, then hangs
// up on the client's first command.
class SegmentedSocket extends EventEmitter {
  readonly writes: string[] = [];
  private sent = false;
  private readonly segments: string[];
  constructor(segments: string[]) {
    super();
    this.segments = segments;
  }
  on(eventName: string | symbol, listener: (...args: unknown[]) => void): this {
    super.on(eventName, listener);
    if (eventName === "data" && !this.sent) {
      this.sent = true;
      queueMicrotask(() => {
        for (const seg of this.segments) this.emit("data", Buffer.from(seg, "utf8"));
      });
    }
    return this;
  }
  write(data: string, _enc: string, cb: (err?: Error) => void): boolean {
    this.writes.push(data);
    cb();
    queueMicrotask(() => this.emit("close"));
    return true;
  }
  end(): void {}
  destroy(): void {}
}

async function greet(segments: string[]): Promise<{ writes: string[]; lineTests: number }> {
  const socket = new SegmentedSocket(segments);
  const netMod = net as unknown as Record<"connect", unknown>;
  const realConnect = netMod.connect;
  netMod.connect = (_opts: unknown, cb?: () => void) => {
    if (cb) queueMicrotask(cb);
    return socket;
  };
  const realTest = RegExp.prototype.test;
  let lineTests = 0;
  RegExp.prototype.test = function (this: RegExp, value: string): boolean {
    if (this.source.startsWith("^\\d{3}(?: |$)")) lineTests++;
    return realTest.call(this, value);
  };
  try {
    await sendMail(CONFIG, MSG).catch(() => undefined); // the peer hangs up after the banner
  } finally {
    RegExp.prototype.test = realTest;
    netMod.connect = realConnect;
  }
  return { writes: socket.writes, lineTests };
}

test("a banner trickled one continuation line per segment is scanned once per line", async () => {
  const lines = 3_000;
  const segments = Array.from({ length: lines }, (_, i) => `220-line ${i}\r\n`);
  segments.push("220 ready\r\n");
  const { writes, lineTests } = await greet(segments);
  assert.match(writes[0] ?? "", /^EHLO /, "the banner was read as one complete reply");
  // Rescanning from the start on every segment is ~lines²/2 (4.5 million here).
  assert.ok(lineTests <= lines + 10, `line tests: ${lineTests}`);
});

test("a reply cut mid-line, mid-CRLF and mid-code across segments still completes", async () => {
  const { writes } = await greet(["220-a\r\n22", "0-b\r", "\n2", "20 done\r", "\n"]);
  assert.match(writes[0] ?? "", /^EHLO /);
});

test("a line that only looks final once its CRLF arrives is not skipped", async () => {
  // "220" with no terminator yet is not a line; the resume point must stay on it.
  const { writes } = await greet(["220-a\r\n", "220", " ok", "\r\n"]);
  assert.match(writes[0] ?? "", /^EHLO /);
});
