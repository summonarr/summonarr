#!/usr/bin/env node
// One-shot migration: encrypt sensitive Setting, Account, and PushSubscription
// rows that were stored plaintext before encryption-at-rest landed.
//
// The Prisma extension at src/lib/prisma.ts encrypts on every Setting and
// Account write going forward, and PushSubscription writes are encrypted at the
// call site — but pre-existing rows on disk stay plaintext until something
// updates them. This script reads each affected row and rewrites it using the
// same AES-256-GCM scheme as src/lib/token-crypto.ts.
//
// Standalone — uses only `pg` (already in the app bundle) and Node's
// built-in `crypto`. No Prisma dependency, so it runs inside the
// standalone Next.js Docker image without runtime tracing concerns.
//
// Usage:
//   docker compose cp scripts/encrypt-existing-settings.mjs summonarr:/app/scripts/
//   docker compose exec -w /app summonarr node scripts/encrypt-existing-settings.mjs
//
// Idempotent — running it twice is harmless.

import { Client } from "pg";
import { existsSync, readFileSync } from "node:fs";
import { createCipheriv, randomBytes } from "node:crypto";

// MUST match SETTINGS_SENSITIVE_KEYS in src/lib/settings-sensitive-keys.ts
// (the canonical source-of-truth that prisma.ts and settings/route.ts both
// import). This file can't import from TS, so the list is duplicated — and it
// HAD drifted: radarr4k/sonarr4k ApiKey+WebhookSecret and apnsRelayKey were all
// missing, so this migration left those rows in PLAINTEXT while the Prisma
// extension treated them as encrypted. Unused entries are harmless (the lookup
// just returns no rows), so err toward listing too many.
const SENSITIVE_KEYS = [
  "plexAdminToken",
  "jellyfinApiKey",
  "vapidPrivateKey",
  "webhookSecret",
  "sonarrWebhookSecret",
  "radarrWebhookSecret",
  "discordBotToken",
  "radarrApiKey",
  "sonarrApiKey",
  "radarr4kApiKey",
  "sonarr4kApiKey",
  "radarr4kWebhookSecret",
  "sonarr4kWebhookSecret",
  "omdbApiKey",
  "mdblistApiKey",
  "ipinfoToken",
  "resendApiKey",
  "smtpPassword",
  "trashGithubToken",
  "apnsRelayKey",
];

// Named Radarr/Sonarr instances are admin-defined at runtime, so their secret
// keys (radarrAnimeApiKey, sonarr4kWebhookSecret, …) cannot be enumerated
// statically. Mirrors ARR_INSTANCE_SECRET_RE in settings-sensitive-keys.ts —
// the same shape gate the Prisma extension uses to decide what to encrypt.
const ARR_INSTANCE_SECRET_RE = /^(radarr|sonarr)([A-Z0-9][A-Za-z0-9]*)?(ApiKey|WebhookSecret)$/;

// Same for named Plex/Jellyfin servers (plexRemoteAdminToken, jellyfinRemoteApiKey, …).
// Mirrors MEDIA_INSTANCE_SECRET_RE in settings-sensitive-keys.ts.
const MEDIA_INSTANCE_SECRET_RE = /^(plex([A-Z0-9][A-Za-z0-9]*)?AdminToken|jellyfin([A-Z0-9][A-Za-z0-9]*)?ApiKey)$/;

const ENC_PREFIX = "enc:v1:";

function getKey() {
  const hex = process.env.TOKEN_ENCRYPTION_KEY;
  if (!hex || !/^[0-9a-f]{64}$/i.test(hex)) {
    throw new Error("TOKEN_ENCRYPTION_KEY missing or malformed (must be 64 hex chars).");
  }
  return Buffer.from(hex, "hex");
}

function encrypt(plaintext, key) {
  // 16-byte IV matches src/lib/token-crypto.ts. Non-canonical for GCM (12 is
  // standard) but functional, and existing encrypted rows on disk use 16.
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ENC_PREFIX + iv.toString("hex") + ":" + tag.toString("hex") + ":" + ct.toString("hex");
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

// >>> swap-column
// Writes one column only while it still holds the value this run read. The app
// is live while this script runs, so a token it rotated or a key an admin saved
// in the meantime must win over our copy of the old value.
async function swapColumn(client, table, keyCol, keyVal, col, next, prev) {
  const r = await client.query(
    `UPDATE "${table}" SET "${col}" = $1 WHERE "${keyCol}" = $2 AND "${col}" = $3`,
    [next, keyVal, prev]
  );
  return r.rowCount === 1;
}
// <<< swap-column

async function main() {
  const key = getKey();

  // Prefer explicit PG* env vars when set (lets the operator override the
  // host without re-encoding the password). Fall back to parsing DATABASE_URL.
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
    // ── Settings ─────────────────────────────────────────────────────────────
    let settingsRewrote = 0;
    let settingsAlreadyEncrypted = 0;
    let settingsEmpty = 0;

    // Union the static list with every Setting row whose KEY SHAPE marks it as a
    // per-instance arr or media-server secret, so admin-defined instances are
    // migrated too.
    const allKeys = await client.query('SELECT key FROM "Setting"');
    const targetKeys = [
      ...new Set([
        ...SENSITIVE_KEYS,
        ...allKeys.rows
          .map((r) => r.key)
          .filter((k) => ARR_INSTANCE_SECRET_RE.test(k) || MEDIA_INSTANCE_SECRET_RE.test(k)),
      ]),
    ];

    for (const skey of targetKeys) {
      const r = await client.query('SELECT value FROM "Setting" WHERE key = $1', [skey]);
      if (r.rowCount === 0) continue;
      const value = r.rows[0].value;
      if (!value) {
        settingsEmpty++;
        continue;
      }
      if (value.startsWith(ENC_PREFIX)) {
        settingsAlreadyEncrypted++;
        continue;
      }
      const ciphertext = encrypt(value, key);
      if (await swapColumn(client, "Setting", "key", skey, "value", ciphertext, value)) {
        settingsRewrote++;
        console.log(`[settings] re-encrypted: ${skey}`);
      } else {
        console.warn(`[settings] changed while this ran, left as is: ${skey}`);
      }
    }

    // ── Account OAuth tokens ─────────────────────────────────────────────────
    let accountsRewrote = 0;
    let accountsClean = 0;
    const acc = await client.query(
      'SELECT id, refresh_token, access_token, id_token FROM "Account"'
    );
    for (const a of acc.rows) {
      let needsRewrite = false;
      let wrote = false;
      for (const col of ["refresh_token", "access_token", "id_token"]) {
        const v = a[col];
        if (v && !v.startsWith(ENC_PREFIX)) {
          needsRewrite = true;
          if (await swapColumn(client, "Account", "id", a.id, col, encrypt(v, key), v)) wrote = true;
          else console.warn(`[account] ${col} changed while this ran, left as is: id=${a.id}`);
        }
      }
      if (!needsRewrite) {
        accountsClean++;
        continue;
      }
      if (!wrote) continue;
      accountsRewrote++;
      console.log(`[account] re-encrypted: id=${a.id}`);
    }

    // ── Push subscription crypto material ────────────────────────────────────
    // PushSubscription columns are encrypted at the call site (the Prisma
    // extension does not cover that table), so rows written before that rollout
    // hold plaintext web-push keys / APNs device tokens. Re-encrypt them with the
    // same scheme; the ENC_PREFIX check keeps it idempotent.
    let pushRewrote = 0;
    let pushClean = 0;
    const push = await client.query(
      'SELECT id, p256dh, auth, "deviceToken" FROM "PushSubscription"'
    );
    for (const s of push.rows) {
      let needsRewrite = false;
      let wrote = false;
      for (const col of ["p256dh", "auth", "deviceToken"]) {
        const v = s[col];
        if (v && !v.startsWith(ENC_PREFIX)) {
          needsRewrite = true;
          if (await swapColumn(client, "PushSubscription", "id", s.id, col, encrypt(v, key), v)) wrote = true;
          else console.warn(`[push] ${col} changed while this ran, left as is: id=${s.id}`);
        }
      }
      if (!needsRewrite) {
        pushClean++;
        continue;
      }
      if (!wrote) continue;
      pushRewrote++;
      console.log(`[push] re-encrypted: id=${s.id}`);
    }

    console.log("");
    console.log("Settings:");
    console.log(`  re-encrypted        ${settingsRewrote}`);
    console.log(`  already encrypted   ${settingsAlreadyEncrypted}`);
    console.log(`  empty / missing     ${settingsEmpty}`);
    console.log("Accounts:");
    console.log(`  re-encrypted        ${accountsRewrote}`);
    console.log(`  already clean       ${accountsClean}`);
    console.log("Push subscriptions:");
    console.log(`  re-encrypted        ${pushRewrote}`);
    console.log(`  already clean       ${pushClean}`);

    if (settingsRewrote === 0 && accountsRewrote === 0 && pushRewrote === 0) {
      console.log("\nNothing to do — every sensitive row is already encrypted at rest.");
    } else {
      console.log("\nDone. All sensitive rows are now encrypted at rest.");
    }
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
