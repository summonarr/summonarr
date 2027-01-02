#!/usr/bin/env node
// One-shot migration: copy the legacy shared webhookSecret value into the
// per-source webhook secret rows (sonarr/radarr — see TARGET_KEYS below) when
// those rows are not already set. The webhook handlers still fall back to the
// legacy secret, so nothing breaks while operators move to per-source secrets.
//
// Standalone — uses only `pg` and Node's built-in `crypto`. No Prisma. Matches
// the pattern in scripts/encrypt-existing-settings.mjs.
//
// Usage:
//   docker compose cp scripts/migrate-webhook-secrets.mjs summonarr:/app/scripts/
//   docker compose exec -w /app summonarr node scripts/migrate-webhook-secrets.mjs
//
// Idempotent — running it twice is harmless.

import { Client } from "pg";
import { existsSync, readFileSync } from "node:fs";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

// Radarr and Sonarr ONLY. The Plex and Jellyfin webhook handlers were removed
// (guardrail 2 — Plex activity comes from the SSE stream, Jellyfin from the 5s
// poller), so `plexWebhookSecret` / `jellyfinWebhookSecret` have no reader
// anywhere in src/. Seeding them wrote AES ciphertext into keys that are also
// absent from SETTINGS_SENSITIVE_KEYS, so the Prisma extension would never
// decrypt them either — a permanently unreadable row for an endpoint that
// doesn't exist.
const TARGET_KEYS = [
  "sonarrWebhookSecret",
  "radarrWebhookSecret",
];

const ENC_PREFIX = "enc:v1:";

function getKey() {
  const hex = process.env.TOKEN_ENCRYPTION_KEY;
  if (!hex || !/^[0-9a-f]{64}$/i.test(hex)) {
    throw new Error("TOKEN_ENCRYPTION_KEY missing or malformed (must be 64 hex chars).");
  }
  return Buffer.from(hex, "hex");
}

function encrypt(plaintext, key) {
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ENC_PREFIX + iv.toString("hex") + ":" + tag.toString("hex") + ":" + ct.toString("hex");
}

function decrypt(value, key) {
  if (!value.startsWith(ENC_PREFIX)) return value;
  const parts = value.slice(ENC_PREFIX.length).split(":");
  if (parts.length !== 3) throw new Error("Malformed ciphertext");
  const [ivHex, tagHex, ctHex] = parts;
  const iv = Buffer.from(ivHex, "hex");
  const tag = Buffer.from(tagHex, "hex");
  const ct = Buffer.from(ctHex, "hex");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const pt = Buffer.concat([decipher.update(ct), decipher.final()]);
  return pt.toString("utf8");
}

// pg sends `user`/`password` verbatim, so a percent-encoded URL has to be
// decoded here or authentication fails. Percent-encoding is the form Prisma
// requires when the password holds "@", ":" or "/", AND the form
// docker-entrypoint.sh always builds (encodeURIComponent(POSTGRES_PASSWORD)),
// so the in-container DATABASE_URL is encoded too. A lone "%" that isn't a
// valid escape makes decodeURIComponent throw — keep that value as typed.
// Mirrors scripts/reset-password.mjs / scripts/create-user.mjs.
function decodeCredential(value) {
  if (value === undefined) return undefined;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// The TLS settings in DATABASE_URL's query string (`?sslmode=require`, …), read
// by pg's own URL parser so this connects exactly as the app does. Only the query
// goes through it: the credentials are parsed by hand in the DATABASE_URL branch.
// Undefined without any, which leaves pg's PGSSLMODE default in charge.
function sslFromUrlQuery(query) {
  if (!/[?&](?:ssl|uselibpqcompat)/.test(query)) return undefined;
  return new Client({ connectionString: `postgres://localhost/db${query}` }).connectionParameters.ssl;
}

// docker-entrypoint.sh reads the bundled Postgres password from this Docker
// secret when it is mounted (it wins over the env var), and a `docker compose
// exec` process never sees the entrypoint's export — so read it the same way.
const POSTGRES_PASSWORD_FILE = "/run/secrets/postgres_password";
function loadPostgresPasswordFile() {
  if (!existsSync(POSTGRES_PASSWORD_FILE)) return;
  // The entrypoint's `$(cat …)` drops trailing newlines; match it.
  const value = readFileSync(POSTGRES_PASSWORD_FILE, "utf8").replace(/\n+$/, "");
  if (!value) throw new Error(`${POSTGRES_PASSWORD_FILE} is empty`);
  process.env.POSTGRES_PASSWORD = value;
}

async function main() {
  const key = getKey();

  let user, password, host, port, database, ssl;
  loadPostgresPasswordFile();
  if (process.env.PGHOST && process.env.PGUSER && process.env.PGPASSWORD && process.env.PGDATABASE) {
    user = process.env.PGUSER;
    password = process.env.PGPASSWORD;
    host = process.env.PGHOST;
    port = process.env.PGPORT ? parseInt(process.env.PGPORT, 10) : 5432;
    database = process.env.PGDATABASE;
  } else if (process.env.POSTGRES_PASSWORD) {
    // Bundled Postgres (the docker-container/ compose): docker-entrypoint.sh builds
    // DATABASE_URL from POSTGRES_PASSWORD at startup and ignores any DATABASE_URL in
    // .env — but `docker compose exec` runs a fresh process that never sees that
    // export, so read the database exactly the way the entrypoint does.
    user = "summonarr";
    password = process.env.POSTGRES_PASSWORD;
    host = "postgres";
    port = 5432;
    database = "summonarr";
  } else if (process.env.DATABASE_URL) {
    // Parsed by hand rather than with pg's URL parser, which rejects the
    // unescaped reserved chars ("/", "=") a hand-written URL can carry. The
    // password is optional so a trust-auth URL (postgres://user@host/db) works.
    const m = process.env.DATABASE_URL.match(
      /^postgres(?:ql)?:\/\/([^:]+)(?::(.+))?@([^:/]+)(?::(\d+))?\/([^?]+)/,
    );
    if (!m) throw new Error("Cannot parse DATABASE_URL");
    [, user, password, host, port, database] = m;
    user = decodeCredential(user);
    password = decodeCredential(password);
    port = port ? parseInt(port, 10) : 5432;
    ssl = sslFromUrlQuery(process.env.DATABASE_URL.slice(m[0].length));
  } else {
    throw new Error("Set POSTGRES_PASSWORD (bundled Postgres), DATABASE_URL, or PGHOST/PGUSER/PGPASSWORD/PGDATABASE");
  }

  const client = new Client({ user, password, host, port, database, ssl });
  await client.connect();

  try {
    const legacy = await client.query('SELECT value FROM "Setting" WHERE key = $1', ["webhookSecret"]);
    if (legacy.rowCount === 0 || !legacy.rows[0].value) {
      console.log("No legacy webhookSecret row found — nothing to copy.");
      return;
    }
    const legacyValueRaw = legacy.rows[0].value;
    const plaintext = decrypt(legacyValueRaw, key);
    if (!plaintext) {
      console.log("Legacy webhookSecret decrypted to empty string — nothing to copy.");
      return;
    }

    let created = 0;
    let alreadySet = 0;

    for (const tkey of TARGET_KEYS) {
      const existing = await client.query('SELECT value FROM "Setting" WHERE key = $1', [tkey]);
      if (existing.rowCount > 0 && existing.rows[0].value) {
        alreadySet++;
        continue;
      }
      const ciphertext = encrypt(plaintext, key);
      if (existing.rowCount === 0) {
        // "updatedAt" is @updatedAt in the schema — Prisma fills it CLIENT-side, so
        // the column is NOT NULL with no database default. A raw INSERT that omits
        // it aborts with 23502, which made this whole migration a no-op. Every
        // sibling raw Setting insert (see create-user.mjs) passes it explicitly.
        await client.query(
          'INSERT INTO "Setting" (key, value, "updatedAt") VALUES ($1, $2, now() AT TIME ZONE \'UTC\')',
          [tkey, ciphertext]
        );
      } else {
        await client.query(
          'UPDATE "Setting" SET value = $1 WHERE key = $2',
          [ciphertext, tkey]
        );
      }
      created++;
      console.log(`[settings] seeded: ${tkey}`);
    }

    console.log("");
    console.log(`Seeded:        ${created}`);
    console.log(`Already set:   ${alreadySet}`);
    if (created === 0) {
      console.log("\nNothing to do — every per-source webhook secret already has a value.");
    } else {
      console.log("\nDone. Per-source webhook secrets are now populated from the legacy secret.");
    }
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
