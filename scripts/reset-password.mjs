#!/usr/bin/env node
// Force-reset a local-credentials user's password from the host or container.
// Useful when a local admin is locked out (forgotten password, OAuth-only
// account that needs a fallback, recovery after a botched provider config).
//
// Updates User.passwordHash with a fresh scrypt hash and sets passwordChangedAt
// to NOW(), which invalidates every existing JWT for that user — they will
// have to sign in again on every device.
//
// Standalone — uses only `pg` and node:crypto. Mirrors the scrypt parameters
// in src/lib/password-hash.ts; keep them in sync.
//
// Usage (the script ships inside the image at /app/scripts/reset-password.mjs):
//   docker compose exec -w /app summonarr \
//     node scripts/reset-password.mjs user@example.com 'new-password'
//
//   # Or against the host DB:
//   DATABASE_URL=postgres://... node scripts/reset-password.mjs user@example.com 'new-password'
//
//   # Promote to ADMIN at the same time (no-op if already ADMIN):
//   docker compose exec -w /app summonarr \
//     node scripts/reset-password.mjs user@example.com 'new-password' --admin
//
//   # Also remove the account's two-factor authentication — the break-glass for
//   # a lost authenticator AND lost recovery codes with no other admin to do an
//   # in-app reset. A plain password reset deliberately leaves 2FA in place:
//   docker compose exec -w /app summonarr \
//     node scripts/reset-password.mjs user@example.com 'new-password' --reset-mfa
//
//   # Read the password from stdin instead of argv (avoids shell history):
//   echo -n 'new-password' | docker compose exec -T -w /app summonarr \
//     node scripts/reset-password.mjs user@example.com --stdin

import { Client } from "pg";
import { existsSync, readFileSync } from "node:fs";
import { scrypt as scryptCb, randomBytes } from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(scryptCb);

// >>> password-hash — mirrors hashPassword() in src/lib/password-hash.ts: the
// scrypt:2 format at OWASP's N=2^17, r=8, p=1. tests/password-hash.test.mts runs
// this block and checks its output with the app's own verifyPassword/needsRehash,
// so a drifted copy fails the suite instead of writing a hash sign-in rejects.
const SCRYPT_LN = 17; // N = 2^17
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_SALT_BYTES = 16;
// Node refuses a derivation whose memory (~128·N·r) reaches maxmem.
const SCRYPT_MAXMEM = 2 * 128 * 2 ** SCRYPT_LN * SCRYPT_R;

async function hashPassword(password) {
  const salt = randomBytes(SCRYPT_SALT_BYTES);
  const key = await scrypt(password, salt, SCRYPT_KEYLEN, {
    N: 2 ** SCRYPT_LN,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return `scrypt:2:${SCRYPT_LN}:${SCRYPT_R}:${SCRYPT_P}:${salt.toString("base64")}:${key.toString("base64")}`;
}
// <<< password-hash

function usage(code = 0) {
  console.log(
    "Usage: node scripts/reset-password.mjs <email> <new-password> [--admin] [--reset-mfa]\n" +
      "       node scripts/reset-password.mjs <email> --stdin [--admin] [--reset-mfa]",
  );
  process.exit(code);
}

function parseArgs(argv) {
  const opts = { email: null, password: null, fromStdin: false, promote: false, resetMfa: false };
  const positional = [];
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") usage(0);
    else if (arg === "--stdin") opts.fromStdin = true;
    else if (arg === "--admin") opts.promote = true;
    else if (arg === "--reset-mfa") opts.resetMfa = true;
    else positional.push(arg);
  }
  if (positional.length === 0) usage(1);
  opts.email = positional[0];
  if (!opts.fromStdin) {
    if (positional.length < 2) usage(1);
    opts.password = positional[1];
  }
  return opts;
}

async function readStdin() {
  return await new Promise((resolve, reject) => {
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      buf += chunk;
    });
    process.stdin.on("end", () => resolve(buf.replace(/\r?\n$/, "")));
    process.stdin.on("error", reject);
  });
}

// pg sends `user`/`password` verbatim, so a percent-encoded URL (the form
// Prisma requires when the password holds "@", ":" or "/") has to be decoded
// here or authentication fails. A lone "%" that isn't a valid escape makes
// decodeURIComponent throw — keep that value as typed.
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
    const [, user, password, host, port, database] = m;
    return {
      user: decodeCredential(user),
      password: decodeCredential(password),
      host,
      port: port ? parseInt(port, 10) : 5432,
      database,
      ssl: sslFromUrlQuery(process.env.DATABASE_URL.slice(m[0].length)),
    };
  }
  throw new Error("Set POSTGRES_PASSWORD (bundled Postgres), DATABASE_URL, or PGHOST/PGUSER/PGPASSWORD/PGDATABASE");
}

// The same floor the app enforces at registration, password change and admin
// create — a break-glass reset must not be the one way to set a weaker password.
// Mirrors MIN_PASSWORD_LENGTH in src/lib/password-policy.ts (this script ships
// standalone, with no app imports).
const MIN_PASSWORD_LENGTH = 12;

// The ADMIN superbit (Permission.ADMIN in src/lib/permissions.ts), as the
// decimal the BIGINT column takes. --admin sets it WITH the role, as the app's
// role change does — a role without its bitmask is a half-promoted account.
const ADMIN_PERMISSIONS = "1";

async function hasColumn(client, table, column) {
  const { rows } = await client.query(
    `SELECT 1 FROM information_schema.columns WHERE table_name = $1 AND column_name = $2`,
    [table, column],
  );
  return rows.length > 0;
}

async function hasTable(client, table) {
  const { rows } = await client.query(`SELECT to_regclass($1) AS t`, [`public."${table}"`]);
  return rows[0]?.t != null;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const password = opts.fromStdin ? await readStdin() : opts.password;
  if (!password || password.length < MIN_PASSWORD_LENGTH) {
    console.error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
    process.exit(1);
  }

  const hash = await hashPassword(password);
  const client = new Client(connectionParams());
  await client.connect();
  try {
    // The date columns are `timestamp` without a zone and the app reads them as UTC.
    // In another session zone NOW() stores local wall-clock time, and a cutoff that
    // lands in the future refuses every new sign-in until then.
    await client.query("SET TIME ZONE 'UTC'");
    await client.query("BEGIN");
    // The same invalidation the in-app password change performs (guardrail
    // 6g): both cutoffs move to now, so every session token minted before
    // dies on its next request — native (never-expiring) ones included.
    const sql = opts.promote
      ? `UPDATE "User"
            SET "passwordHash" = $1,
                "passwordChangedAt" = NOW(),
                "sessionsRevokedAt" = NOW(),
                role = 'ADMIN',
                permissions = $3::bigint
          WHERE LOWER(email) = LOWER($2)
        RETURNING id, email, role`
      : `UPDATE "User"
            SET "passwordHash" = $1,
                "passwordChangedAt" = NOW(),
                "sessionsRevokedAt" = NOW()
          WHERE LOWER(email) = LOWER($2)
        RETURNING id, email, role`;
    const { rows } = await client.query(sql, opts.promote ? [hash, opts.email, ADMIN_PERMISSIONS] : [hash, opts.email]);
    if (rows.length === 0) {
      await client.query("ROLLBACK");
      console.error(`No user found with email ${opts.email}.`);
      process.exit(2);
    }
    // LOWER(email) is not unique: a legacy database can hold rows that differ
    // only by case. All of them would take the new password (and the promotion),
    // but only one would lose its sessions and footholds below. Refuse instead,
    // before anything commits.
    if (rows.length > 1) {
      await client.query("ROLLBACK");
      console.error(
        `${rows.length} users match ${opts.email} case-insensitively (ids: ${rows.map((r) => r.id).join(", ")}). ` +
          "Nothing was changed. Rename or remove the duplicates so the address names one account, then retry.",
      );
      process.exit(3);
    }
    const u = rows[0];
    // ...and what the in-app change removes alongside the sessions: the device
    // rows, the calendar feed URL (a bearer credential), push registrations,
    // pending Discord link/merge codes and a pending notification-email
    // verification a session holder could have planted. Each is probed first so
    // the break-glass still works on a database whose schema predates it.
    if (await hasTable(client, "AuthSession")) {
      await client.query(`DELETE FROM "AuthSession" WHERE "userId" = $1`, [u.id]);
    }
    if (await hasColumn(client, "User", "calendarTokenHash")) {
      await client.query(
        `UPDATE "User" SET "calendarTokenHash" = NULL, "calendarTokenCreatedAt" = NULL WHERE id = $1`,
        [u.id],
      );
    }
    for (const table of ["PushSubscription", "DiscordLinkToken", "DiscordMergeCode"]) {
      if (await hasTable(client, table)) {
        await client.query(`DELETE FROM "${table}" WHERE "userId" = $1`, [u.id]);
      }
    }
    // The verification link's row is keyed by identifier, not userId
    // ("notif-email:<userId>:<email>", src/lib/notification-email-verify.ts), and
    // its confirm route is public: left unexpired, it binds the holder's address
    // and the owner's security mail goes there. A prefix compare, not LIKE, so a
    // `_` or `%` in the id can't act as a wildcard.
    if (await hasTable(client, "VerificationToken")) {
      await client.query(`DELETE FROM "VerificationToken" WHERE left(identifier, length($1)) = $1`, [
        `notif-email:${u.id}:`,
      ]);
    }
    if (opts.resetMfa) {
      // Same write set as the in-app admin reset (deleteAllMfaInTx in
      // src/lib/mfa/mfa-store.ts): authenticator secret, passkeys, recovery codes.
      for (const table of ["UserTotp", "WebAuthnCredential", "MfaRecoveryCode"]) {
        await client.query(`DELETE FROM "${table}" WHERE "userId" = $1`, [u.id]);
      }
      // ...and the persistent code lockout (clearMfaLockoutInTx). Probed first so
      // the break-glass still works on a database whose schema predates it.
      if (await hasColumn(client, "User", "mfaLockedUntil")) {
        await client.query(
          `UPDATE "User" SET "mfaFailedAttempts" = 0, "mfaLockoutCount" = 0, "mfaLockedUntil" = NULL WHERE id = $1`,
          [u.id],
        );
      }
    }
    await client.query("COMMIT");
    console.log(
      `Password reset for ${u.email} (${u.role}) [id: ${u.id}]. All existing sessions invalidated.` +
        (opts.resetMfa ? " Two-factor authentication removed." : ""),
    );
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
