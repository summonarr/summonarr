import { createPublicKey, verify as cryptoVerify } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { processSingleton } from "@/lib/process-singleton";

// No TTL: the key is read once and kept until /api/settings or a database
// restore drops it. Process-wide (guardrail 27a): those callers live in other
// chunks, and a per-chunk copy would let the interactions route keep verifying
// against a key the database no longer holds. `gen` stops a read that was in
// flight across an invalidation from caching the old key.
const keyState = processSingleton("discord-interactions:publicKey", () => ({
  key: null as string | null,
  gen: 0,
  // "No key configured" is remembered briefly and concurrent reads share one
  // query: the route is public, and an install that never set up the bot would
  // otherwise spend a query per anonymous request.
  missingUntil: 0,
  inFlight: null as Promise<string | null> | null,
}));

/** How long "no key configured" is believed before the Setting is read again. */
export const MISSING_KEY_MEMO_MS = 5_000;

export function invalidatePublicKeyCache() {
  keyState.gen++;
  keyState.key = null;
  keyState.missingUntil = 0;
  // A read from before the invalidation must not answer a call made after it.
  keyState.inFlight = null;
}

export async function prewarmPublicKeyCache(): Promise<void> {
  await getPublicKey();
}

export function getPublicKey(): Promise<string | null> {
  if (keyState.key) return Promise.resolve(keyState.key);
  if (Date.now() < keyState.missingUntil) return Promise.resolve(null);
  if (keyState.inFlight) return keyState.inFlight;
  const gen = keyState.gen;
  const read: Promise<string | null> = prisma.setting
    .findUnique({ where: { key: "discordPublicKey" } })
    .then((pkRow) => {
      const key = pkRow?.value || null;
      if (gen === keyState.gen) {
        if (key) keyState.key = key;
        else keyState.missingUntil = Date.now() + MISSING_KEY_MEMO_MS;
      }
      return key;
    })
    .finally(() => {
      if (keyState.inFlight === read) keyState.inFlight = null;
    });
  keyState.inFlight = read;
  return read;
}

// The header shapes Discord always sends: an Ed25519 signature is 64 bytes of
// hex and the timestamp is a decimal number. Anything else can never verify, so
// the route refuses it before reading the body.
const SIGNATURE_HEX = /^[0-9a-f]{128}$/i;
const TIMESTAMP_DIGITS = /^\d{1,16}$/;

export function signatureHeadersWellFormed(signature: string, timestamp: string): boolean {
  return SIGNATURE_HEX.test(signature) && TIMESTAMP_DIGITS.test(timestamp);
}

export function verifySignature(publicKeyHex: string, signature: string, timestamp: string, body: string): boolean {
  try {
    // Discord sends Ed25519 raw keys; wrap with SPKI DER header so Node's crypto can parse it
    const prefix = Buffer.from("302a300506032b6570032100", "hex");
    const derKey = Buffer.concat([prefix, Buffer.from(publicKeyHex, "hex")]);
    const key = createPublicKey({ key: derKey, format: "der", type: "spki" });
    return cryptoVerify(null, Buffer.from(timestamp + body), key, Buffer.from(signature, "hex"));
  } catch {
    return false;
  }
}
