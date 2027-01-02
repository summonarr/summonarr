#!/usr/bin/env node
// One-shot cleanup: account for any remaining bcrypt (`$2`-prefixed) rows in
// User.passwordHash.
//
// bcrypt support has been removed: src/lib/password-hash.ts verifies only the
// scrypt formats and refuses a `$2` hash like a wrong password, so these
// accounts can NOT sign in and will never be rehashed. They must be reset.
//
// Default mode reports the count and lists affected users. `--nullify` clears
// the column for those users. Recovery is scripts/reset-password.mjs, run by an
// operator with DB access — there is no self-service password-reset flow.
//
// Standalone — uses only `pg`. Mirrors the pattern in
// scripts/migrate-webhook-secrets.mjs.
//
// Usage:
//   docker compose cp scripts/migrate-legacy-passwords.mjs summonarr:/app/scripts/
//   docker compose exec -w /app summonarr node scripts/migrate-legacy-passwords.mjs
//   docker compose exec -w /app summonarr node scripts/migrate-legacy-passwords.mjs --nullify
//
// Idempotent — running it twice is harmless.

import { Client } from "pg";
import { existsSync, readFileSync } from "node:fs";

function parseArgs(argv) {
  const opts = { nullify: false };
  for (const arg of argv) {
    if (arg === "--nullify") opts.nullify = true;
    else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/migrate-legacy-passwords.mjs [--nullify]");
      process.exit(0);
    }
  }
  return opts;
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

function connectionParams() {
  loadPostgresPasswordFile();
  if (process.env.PGHOST && process.env.PGUSER && process.env.PGPASSWORD && process.env.PGDATABASE) {
    return {
      user: process.env.PGUSER,
      password: process.env.PGPASSWORD,
      host: process.env.PGHOST,
      port: process.env.PGPORT ? parseInt(process.env.PGPORT, 10) : 5432,
      database: process.env.PGDATABASE,
    };
  }
  // Bundled Postgres (the docker-container/ compose): docker-entrypoint.sh builds
  // DATABASE_URL from POSTGRES_PASSWORD at startup and ignores any DATABASE_URL in
  // .env — but `docker compose exec` runs a fresh process that never sees that
  // export, so read the database exactly the way the entrypoint does.
  if (process.env.POSTGRES_PASSWORD) {
    return { user: "summonarr", password: process.env.POSTGRES_PASSWORD, host: "postgres", port: 5432, database: "summonarr" };
  }
  if (process.env.DATABASE_URL) {
    // Parsed by hand rather than with pg's URL parser, which rejects the
    // unescaped reserved chars ("/", "=") a hand-written URL can carry. The
    // password is optional so a trust-auth URL (postgres://user@host/db) works.
    const m = process.env.DATABASE_URL.match(
      /^postgres(?:ql)?:\/\/([^:]+)(?::(.+))?@([^:/]+)(?::(\d+))?\/([^?]+)/,
    );
    if (!m) throw new Error("Cannot parse DATABASE_URL");
    const [, rawUser, rawPassword, host, port, database] = m;
    const user = decodeCredential(rawUser);
    const password = decodeCredential(rawPassword);
    const ssl = sslFromUrlQuery(process.env.DATABASE_URL.slice(m[0].length));
    return { user, password, host, port: port ? parseInt(port, 10) : 5432, database, ssl };
  }
  throw new Error("Set POSTGRES_PASSWORD (bundled Postgres), DATABASE_URL, or PGHOST/PGUSER/PGPASSWORD/PGDATABASE");
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const client = new Client(connectionParams());
  await client.connect();
  try {
    // The date columns are `timestamp` without a zone and the app reads them as UTC.
    // In another session zone NOW() stores local wall-clock time, and a cutoff that
    // lands in the future refuses every new sign-in until then.
    await client.query("SET TIME ZONE 'UTC'");
    const { rows } = await client.query(
      `SELECT id, email, role
         FROM "User"
        WHERE "passwordHash" LIKE '$2%'
        ORDER BY role DESC, email ASC`,
    );

    if (rows.length === 0) {
      console.log("No legacy bcrypt passwordHash rows found.");
      return;
    }

    console.log(`Found ${rows.length} user(s) with a legacy bcrypt passwordHash:`);
    for (const r of rows) {
      console.log(`  - ${r.email}  (${r.role})  [id: ${r.id}]`);
    }

    if (!opts.nullify) {
      console.log("");
      console.log("These accounts CANNOT sign in: bcrypt hashes are no longer verified,");
      console.log("so signing in will not rehash them. For each listed user, either:");
      console.log("  1. Run scripts/reset-password.mjs to set a new password, or");
      console.log("  2. Re-run with --nullify to clear passwordHash for these rows, then");
      console.log("     run scripts/reset-password.mjs for any account that still needs");
      console.log("     a local password — there is no in-app reset.");
      process.exitCode = 1;
      return;
    }

    const ids = rows.map((r) => r.id);
    const update = await client.query(
      `UPDATE "User"
          SET "passwordHash" = NULL,
              "passwordChangedAt" = NOW()
        WHERE id = ANY($1::text[])
          AND "passwordHash" LIKE '$2%'`,
      [ids],
    );
    console.log("");
    console.log(`Nullified ${update.rowCount} legacy passwordHash row(s).`);
    console.log("Affected users cannot sign in until you run scripts/reset-password.mjs for each. There is no self-service reset in the app: credentials sign-in rejects a NULL hash, and /api/profile/password refuses to set one (it reads NULL as an SSO account). Run it for at least one ADMIN before signing out.");
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
