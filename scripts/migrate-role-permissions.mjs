#!/usr/bin/env node
// One-shot migration: seed the new User.permissions bitmask from the legacy
// role + autoApprove + quotaExempt columns. Run ONCE per environment, right
// after `prisma db push` adds the `permissions` column (default 0).
//
// Idempotent — only writes rows where permissions = 0 (the default), so a second
// run is a no-op and it won't clobber masks an admin has hand-edited. Users
// deliberately set to permissions = 0 fall back to their role preset at runtime
// (see effectivePermissions in src/lib/permissions.ts), so leaving them 0 is
// safe too — this migration just makes the stored value match the legacy intent.
//
// Standalone — uses only `pg`. No Prisma, no crypto (permissions aren't secret).
// Mirrors scripts/migrate-webhook-secrets.mjs.
//
// Bit values MUST match src/lib/permissions.ts:
//   ADMIN=1, MANAGE_USERS=2, MANAGE_REQUESTS=4, MANAGE_ISSUES=8,
//   REQUEST=16, REQUEST_MOVIE=32, REQUEST_TV=64,
//   AUTO_APPROVE=128, ... QUOTA_UNLIMITED=2048
// Presets: USER = 16|32|64 = 112; ISSUE_ADMIN = 112|8 = 120; ADMIN = 1.
//
// Usage:
//   docker compose cp scripts/migrate-role-permissions.mjs summonarr:/app/scripts/
//   docker compose exec -w /app summonarr node scripts/migrate-role-permissions.mjs

import { Client } from "pg";
import { existsSync, readFileSync } from "node:fs";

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
    // Single atomic UPDATE. Bits are disjoint so `|` (bitwise OR) composes the
    // role preset with the AUTO_APPROVE / QUOTA_UNLIMITED bits.
    const res = await client.query(`
      UPDATE "User"
      SET permissions =
        (CASE role
           WHEN 'ADMIN' THEN 1
           WHEN 'ISSUE_ADMIN' THEN 120
           ELSE 112
         END)
        | (CASE WHEN "autoApprove" THEN 128 ELSE 0 END)
        | (CASE WHEN "quotaExempt" THEN 2048 ELSE 0 END)
      WHERE permissions = 0
    `);

    console.log(`Seeded permissions for ${res.rowCount} user(s).`);
    if (res.rowCount === 0) {
      console.log("Nothing to do — every user already has a non-zero permission mask.");
    } else {
      console.log("Done. Legacy role/autoApprove/quotaExempt have been folded into the bitmask.");
    }
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
