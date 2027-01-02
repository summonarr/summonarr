#!/usr/bin/env node
// Add the new `serverInstance String` slug column across all five affected
// models (multi-server Plex/Jellyfin support). Every existing row lands on ""
// (the default server) via the column default — there is no legacy
// discriminator to interpret, unlike the is4k→arrInstance migration.
//
// ────────────────────────────────────────────────────────────────────────────
// DOCKER USERS DO NOT NEED THIS — the container entrypoint runs the identical
// migration automatically before every `prisma db push`. This script is only
// for NON-Docker / manual `prisma db push` deployments.
// ────────────────────────────────────────────────────────────────────────────
//
// The migration is NON-DESTRUCTIVE and purely additive: `prisma db push` only
// has to swap the PK/unique keys onto an already-populated column, which lands
// as the auto-safe "unique constraint" / "primary key will be changed"
// warnings, never a destructive column drop. If you push first, db push fails
// LOUDLY on a key collision (23505) and leaves the DB untouched — no silent
// data loss — then run this and retry the push.
//
// Idempotent — a table that already has the column is skipped. Safe to re-run.
//
// Standalone — uses only `pg`. No Prisma, no crypto (serverInstance is not
// secret). Mirrors scripts/migrate-is4k-to-arrinstance.mjs.
//
// Usage (non-Docker):
//   node scripts/migrate-media-server-instance.mjs   # then: prisma db push

import { Client } from "pg";
import { existsSync, readFileSync } from "node:fs";

// Every model that gained the serverInstance discriminator.
const TABLES = [
  "PlexLibraryItem",
  "JellyfinLibraryItem",
  "MediaServerUser",
  "PlayHistory",
  "ActiveSession",
];

async function columnExists(client, table, column) {
  const res = await client.query(
    `SELECT 1 FROM information_schema.columns WHERE table_name = $1 AND column_name = $2`,
    [table, column],
  );
  return res.rowCount > 0;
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
    for (const table of TABLES) {
      const hasServerInstance = await columnExists(client, table, "serverInstance");
      if (hasServerInstance) {
        console.log(`[${table}] serverInstance already present — nothing to do`);
        continue;
      }
      await client.query(
        `ALTER TABLE "${table}" ADD COLUMN "serverInstance" TEXT NOT NULL DEFAULT ''`,
      );
      console.log(`[${table}] added serverInstance column (every existing row defaults to the "" server)`);
    }

    console.log(
      "\nDone. serverInstance is populated. Now run `prisma db push` (or redeploy) to swap the keys onto it.",
    );
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
