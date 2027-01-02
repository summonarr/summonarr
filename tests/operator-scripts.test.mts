// Review 2026-09, package P13 — the one-shot operator scripts under scripts/.
//
// The scripts are top-level programs (they connect to Postgres on import), so
// nothing here imports them. Instead each pin reads the script SOURCE, lifts
// the exact DATABASE_URL regex and the `decodeCredential` helper out of it, and
// exercises those in isolation. That is enough to catch the two ways the
// defects come back: a script dropping the decode (a percent-encoded password
// reaches pg verbatim and auth fails) or reverting to the required-password
// regex (a trust-auth URL is rejected as unparseable).
//
//   f7 / f11 — seven scripts parsed DATABASE_URL and handed the still
//              percent-encoded user/password straight to `new Client(...)`.
//              Prisma REQUIRES percent-encoding when the password holds "@",
//              ":" or "/", and docker-entrypoint.sh always builds the URL with
//              encodeURIComponent(POSTGRES_PASSWORD), so this failed on every
//              non-trivial password. create-user/reset-password had already
//              been fixed (64f5b2b); the siblings had not.
//   f8       — fix-double-encrypted.mjs counted EVERY non-enc:v1: Setting row
//              as "legacy plaintext", so a fully-migrated deployment was still
//              told to run encrypt-existing-settings.mjs (which then found
//              nothing). The count is now scoped to the keys the Prisma
//              extension actually encrypts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

import {
  SETTINGS_SENSITIVE_KEYS,
  isSensitiveSettingKey,
} from "@/lib/settings-sensitive-keys.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const SCRIPTS = [
  "scripts/encrypt-existing-settings.mjs",
  "scripts/fix-double-encrypted.mjs",
  "scripts/migrate-legacy-passwords.mjs",
  "scripts/migrate-role-permissions.mjs",
  "scripts/migrate-is4k-to-arrinstance.mjs",
  "scripts/migrate-media-server-instance.mjs",
  "scripts/migrate-webhook-secrets.mjs",
  // The two scripts the fix was copied FROM — pinned too so the nine parsers
  // can't drift apart again.
  "scripts/create-user.mjs",
  "scripts/reset-password.mjs",
];

function source(rel: string): string {
  return readFileSync(join(ROOT, rel), "utf8");
}

function extractUrlRegex(rel: string, src: string): RegExp {
  const m = src.match(/DATABASE_URL\.match\(\s*\/(.+)\/,?\s*\);/);
  assert.ok(m, `${rel}: DATABASE_URL regex not found`);
  return new RegExp(m[1]);
}

function extractDecodeCredential(rel: string, src: string): (v: string | undefined) => string | undefined {
  const m = src.match(/function decodeCredential\(value\) \{[\s\S]*?\n\}/);
  assert.ok(m, `${rel}: decodeCredential helper not found`);
  // The helper is self-contained (decodeURIComponent + try/catch), so lifting
  // it into a Function is exactly the code the script runs.
  return new Function(`${m[0]}; return decodeCredential;`)();
}

test("f7/f11: every operator script decodes percent-encoded DATABASE_URL credentials before handing them to pg", () => {
  for (const rel of SCRIPTS) {
    const src = source(rel);
    const re = extractUrlRegex(rel, src);
    const decode = extractDecodeCredential(rel, src);

    // The form Prisma requires (and the entrypoint emits) for a password
    // holding "@" and "/".
    const m = "postgresql://summ%40narr:p%40ss%2Fword@db:5433/summonarr?schema=public".match(re);
    assert.ok(m, `${rel}: percent-encoded URL must parse`);
    assert.equal(decode(m[1]), "summ@narr", `${rel}: user must be decoded`);
    assert.equal(decode(m[2]), "p@ss/word", `${rel}: password must be decoded`);
    assert.equal(m[3], "db");
    assert.equal(m[4], "5433");
    assert.equal(m[5], "summonarr");

    // A lone "%" that is not a valid escape is kept as typed, not thrown on.
    assert.equal(decode("p%zzword"), "p%zzword", `${rel}: invalid escape passes through`);
    assert.equal(decode(undefined), undefined, `${rel}: undefined passes through`);

    // The parsed groups must actually be ROUTED through the helper — a helper
    // that exists but is never applied is the same bug.
    assert.match(
      src,
      /user = decodeCredential\((?:user|rawUser|m\[1\])\)|user: decodeCredential\((?:user|rawUser|m\[1\])\)/,
      `${rel}: user is not passed through decodeCredential`,
    );
    assert.match(
      src,
      /password = decodeCredential\((?:password|rawPassword|m\[2\])\)|password: decodeCredential\((?:password|rawPassword|m\[2\])\)/,
      `${rel}: password is not passed through decodeCredential`,
    );
  }
});

test("f11: a password-less trust-auth DATABASE_URL parses in every operator script", () => {
  for (const rel of SCRIPTS) {
    const src = source(rel);
    const re = extractUrlRegex(rel, src);
    const decode = extractDecodeCredential(rel, src);
    const m = "postgres://summonarr@localhost/summonarr".match(re);
    assert.ok(m, `${rel}: trust-auth URL (no password) must parse`);
    assert.equal(decode(m[1]), "summonarr");
    assert.equal(m[2], undefined, `${rel}: absent password must be undefined, not ""`);
    assert.equal(decode(m[2]), undefined);
    assert.equal(m[3], "localhost");
    assert.equal(m[5], "summonarr");
  }
});

// `docker compose exec` gets the container's configured env, never the
// DATABASE_URL docker-entrypoint.sh exports at startup — so the scripts' own
// usage line (`docker compose exec -w /app summonarr node scripts/…`) read the
// .env DATABASE_URL the entrypoint ignores (often localhost) and died with
// ECONNREFUSED 127.0.0.1:5432 on a production run. With POSTGRES_PASSWORD set
// they now connect exactly as the entrypoint does; explicit PG* still wins.
test("every operator script connects to the bundled Postgres the way the entrypoint does", () => {
  const entrypoint = source("docker-entrypoint.sh");
  assert.match(entrypoint, /export DATABASE_URL="postgresql:\/\/summonarr:\$\{ENCODED_PASSWORD\}@postgres:5432\/summonarr"/);
  for (const rel of SCRIPTS) {
    const src = source(rel);
    assert.match(
      src,
      /user = "summonarr";\s*password = process\.env\.POSTGRES_PASSWORD;\s*host = "postgres";\s*port = 5432;\s*database = "summonarr";|return \{ user: "summonarr", password: process\.env\.POSTGRES_PASSWORD, host: "postgres", port: 5432, database: "summonarr" \};/,
      `${rel}: no bundled-Postgres branch matching the entrypoint`,
    );
    const pg = src.indexOf("process.env.PGHOST && process.env.PGUSER");
    const bundled = src.indexOf("if (process.env.POSTGRES_PASSWORD)");
    const url = src.indexOf("if (process.env.DATABASE_URL)");
    assert.ok(pg >= 0 && bundled >= 0 && url >= 0, `${rel}: connection branches not found`);
    assert.ok(pg < bundled, `${rel}: explicit PG* vars must still win`);
    assert.ok(bundled < url, `${rel}: the .env DATABASE_URL the entrypoint ignores must not win over POSTGRES_PASSWORD`);
  }
});

// The bundled Postgres password can be a Docker secret instead of an env var
// (it otherwise shows in `docker inspect`). The entrypoint reads
// /run/secrets/postgres_password; a `docker compose exec` script never sees
// that export, so each script reads the same file, the same way, before it
// picks a connection branch — PG* > POSTGRES_PASSWORD > DATABASE_URL unchanged.
function extractPasswordFileLoader(rel: string, src: string): (file: string, env: Record<string, string | undefined>) => void {
  const m = src.match(/function loadPostgresPasswordFile\(\) \{[\s\S]*?\n\}/);
  assert.ok(m, `${rel}: loadPostgresPasswordFile not found`);
  return (file, env) =>
    new Function("existsSync", "readFileSync", "POSTGRES_PASSWORD_FILE", "process", `${m[0]}; loadPostgresPasswordFile();`)(
      existsSync, readFileSync, file, { env },
    );
}

test("every operator script reads the postgres_password secret before choosing a connection", () => {
  const dir = mkdtempSync(join(tmpdir(), "summonarr-pgsecret-"));
  try {
    const file = join(dir, "postgres_password");
    for (const rel of SCRIPTS) {
      const src = source(rel);
      assert.match(src, /^import \{ existsSync, readFileSync \} from "node:fs";$/m, rel);
      assert.match(src, /const POSTGRES_PASSWORD_FILE = "\/run\/secrets\/postgres_password";/, `${rel}: the entrypoint's path`);
      const call = src.indexOf("  loadPostgresPasswordFile();\n");
      const pg = src.indexOf("process.env.PGHOST && process.env.PGUSER");
      assert.ok(call > 0 && call < pg, `${rel}: the file must be read before the connection branches`);
      assert.doesNotMatch(src.slice(call, pg), /\n(?:async )?function /, `${rel}: …in the same function`);

      const load = extractPasswordFileLoader(rel, src);
      // Mounted: wins over the env var, trailing newlines dropped like `$(cat …)`.
      writeFileSync(file, "p@ss/word\n\n");
      const env: Record<string, string | undefined> = { POSTGRES_PASSWORD: "from-env" };
      load(file, env);
      assert.equal(env.POSTGRES_PASSWORD, "p@ss/word", rel);
      // Empty: refused, as the entrypoint refuses to boot on it.
      writeFileSync(file, "\n");
      assert.throws(() => load(file, {}), /is empty/, rel);
      // Not mounted: the env var stands.
      rmSync(file);
      const untouched: Record<string, string | undefined> = { POSTGRES_PASSWORD: "from-env" };
      load(file, untouched);
      assert.equal(untouched.POSTGRES_PASSWORD, "from-env", rel);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("f7: the stale 'entrypoint does not escape' comment is gone — the entrypoint DOES percent-encode", () => {
  const src = source("scripts/encrypt-existing-settings.mjs");
  assert.doesNotMatch(src, /entrypoint's URL doesn't escape/);
  const entrypoint = source("docker-entrypoint.sh");
  assert.match(entrypoint, /encodeURIComponent\(process\.env\.POSTGRES_PASSWORD\)/);
});

// ── f8 ─────────────────────────────────────────────────────────────────────

function extractKeyList(rel: string, src: string): string[] {
  const m = src.match(/const SENSITIVE_KEYS = \[([\s\S]*?)\];/);
  assert.ok(m, `${rel}: SENSITIVE_KEYS not found`);
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}

function extractRegexConst(rel: string, src: string, name: string): RegExp {
  const m = src.match(new RegExp(`const ${name} = /(.+)/;`));
  assert.ok(m, `${rel}: ${name} not found`);
  return new RegExp(m[1]);
}

const PREDICATE_SAMPLES = [
  // sensitive
  "plexAdminToken",
  "jellyfinApiKey",
  "radarrApiKey",
  "sonarr4kWebhookSecret",
  "radarrAnimeApiKey",
  "sonarrAnimeWebhookSecret",
  "plexRemoteAdminToken",
  "jellyfinRemoteApiKey",
  "apnsRelayKey",
  // plaintext by design
  "radarrUrl",
  "radarrAnimeUrl",
  "radarrAnimeRootFolder",
  "jellyfinUrl",
  "plexServerUrl",
  "plexRemoteServerUrl",
  "jellyfinRemoteServerUrl",
  "plexRemoteLibraries",
  "setup_completed_at",
  "cron:lastRun:sync:full",
  "feature.integration.push",
];

for (const rel of ["scripts/fix-double-encrypted.mjs", "scripts/encrypt-existing-settings.mjs"]) {
  test(`f8: ${rel} sensitivity predicate matches isSensitiveSettingKey exactly`, () => {
    const src = source(rel);
    assert.deepEqual(extractKeyList(rel, src), [...SETTINGS_SENSITIVE_KEYS]);
    const arr = extractRegexConst(rel, src, "ARR_INSTANCE_SECRET_RE");
    const media = extractRegexConst(rel, src, "MEDIA_INSTANCE_SECRET_RE");
    const keys = new Set(extractKeyList(rel, src));
    for (const key of PREDICATE_SAMPLES) {
      const scriptSays = keys.has(key) || arr.test(key) || media.test(key);
      assert.equal(scriptSays, isSensitiveSettingKey(key), `${rel}: disagrees with isSensitiveSettingKey on ${key}`);
    }
  });
}

test("f8: fix-double-encrypted's 'legacy plaintext' count is scoped to encryptable keys", () => {
  const src = source("scripts/fix-double-encrypted.mjs");
  // The literal holds an escaped '' (value <> \'\'), so match through to NOT LIKE $1.
  const m = src.match(/'SELECT COUNT\(\*\)::int AS n FROM "Setting" WHERE (.+?value NOT LIKE \$1)'/);
  assert.ok(m, "plaintext count query not found");
  const where = m[1];
  assert.match(where, /key = ANY\(\$2::text\[\]\)/, "static key list must gate the count");
  assert.match(where, /key ~ \$3/, "arr instance regex must gate the count");
  assert.match(where, /key ~ \$4/, "media instance regex must gate the count");
  assert.match(where, /value NOT LIKE \$1/);
  // And the params line actually supplies those four in that order.
  assert.match(
    src,
    /\[ENC_PREFIX \+ "%", SENSITIVE_KEYS, ARR_INSTANCE_SECRET_RE\.source, MEDIA_INSTANCE_SECRET_RE\.source\]/,
  );
});

test("f8: encrypt-existing-settings also targets per-instance media-server secrets", () => {
  const src = source("scripts/encrypt-existing-settings.mjs");
  assert.match(
    src,
    /ARR_INSTANCE_SECRET_RE\.test\(k\) \|\| MEDIA_INSTANCE_SECRET_RE\.test\(k\)/,
    "targetKeys must union both shape gates",
  );
});

test("migrate-legacy-passwords never tells the operator a bcrypt account can sign in to fix itself", async () => {
  // The app verifies only scrypt: a `$2` hash is refused like a wrong password
  // and never rehashed, so the only recovery is an operator reset.
  const { verifyPassword } = await import("../src/lib/password-hash.ts");
  assert.equal(await verifyPassword("password", "$2b$10$abcdefghijklmnopqrstuuJ0bZ4m1rN1a1m6n0Gf7p3sRk9QxVq2"), false);
  const src = source("scripts/migrate-legacy-passwords.mjs");
  assert.doesNotMatch(src, /sign in once|auto-rehash/i, "no sign-in-to-migrate advice");
  assert.doesNotMatch(src, /bcryptjs/, "no advice about a dependency that is gone");
  assert.match(src, /CANNOT sign in/);
  assert.match(src, /reset-password\.mjs/);
});

// The app hands the whole DATABASE_URL to pg, `?sslmode=…` included. A script
// that dropped the query connected in plaintext, which a Postgres that requires
// TLS refuses.
test("every operator script takes its TLS settings from DATABASE_URL's query, as the app does", () => {
  const appSsl = (url: string): unknown =>
    (new Client({ connectionString: url }) as unknown as { connectionParameters: { ssl: unknown } }).connectionParameters.ssl;
  for (const rel of SCRIPTS) {
    const src = source(rel);
    const re = extractUrlRegex(rel, src);
    const helper = src.match(/function sslFromUrlQuery\(query\) \{[\s\S]*?\n\}/);
    assert.ok(helper, `${rel}: sslFromUrlQuery not found`);
    const ssl = new Function("Client", `${helper[0]}; return sslFromUrlQuery;`)(Client) as (q: string) => unknown;
    for (const query of ["?sslmode=require", "?schema=public&sslmode=no-verify", "?sslmode=disable", "?sslmode=require&uselibpqcompat=true"]) {
      // A hand-written password may hold a "?": only what follows the database name is the query.
      const m = `postgres://u:p?sslmode=x@db/summonarr${query}`.match(re);
      assert.ok(m, rel);
      const rest = `postgres://u:p?sslmode=x@db/summonarr${query}`.slice(m[0].length);
      assert.equal(rest, query, rel);
      assert.deepEqual(ssl(rest), appSsl(`postgres://u:p@db/summonarr${query}`), `${rel} ${query}`);
    }
    assert.equal(ssl(""), undefined, rel);
    assert.equal(ssl("?schema=public"), undefined, `${rel}: PGSSLMODE stays in charge`);
    // Read, then routed into the connection.
    assert.match(src, /ssl(?: =|:) sslFromUrlQuery\(process\.env\.DATABASE_URL\.slice\(m\[0\]\.length\)\)/, rel);
    assert.match(src, /new Client\(\{ user, password, host, port, database, ssl \}\)|new Client\(connectionParams\(\)\)/, rel);
  }
});
