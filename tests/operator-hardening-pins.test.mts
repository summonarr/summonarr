// Operator-side hardening that lives outside src/: the one-shot encryption
// scripts' compare-and-swap writes, the CLI account creator's reserved-domain
// refusal, the smoke test's handling of response bodies and the cron secret,
// the compose health probes, the pre-upgrade dump's retention knob, and the
// publish workflow's token scopes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { RESERVED_EMAIL_DOMAINS, isReservedEmailDomain } from "@/lib/reserved-email.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

function block(src: string, name: string): string {
  const open = `// >>> ${name}\n`;
  const close = `// <<< ${name}\n`;
  const start = src.indexOf(open);
  const end = src.indexOf(close);
  assert.ok(start >= 0 && end > start, `${name} block`);
  return src.slice(start + open.length, end);
}

// ── One-shot encryption scripts ─────────────────────────────────────────────

type Query = { sql: string; params: unknown[] };
type SwapColumn = (
  client: { query: (sql: string, params: unknown[]) => Promise<{ rowCount: number }> },
  table: string,
  keyCol: string,
  keyVal: string,
  col: string,
  next: string,
  prev: string,
) => Promise<boolean>;

for (const rel of ["scripts/encrypt-existing-settings.mjs", "scripts/fix-double-encrypted.mjs"]) {
  test(`${rel} writes a column only while it still holds the value it read`, async () => {
    const src = read(rel);
    const swapColumn = new Function(`${block(src, "swap-column")}\nreturn swapColumn;`)() as SwapColumn;

    // A one-row table that applies the statement's own WHERE.
    const row = { id: "a1", access_token: "old" };
    const seen: Query[] = [];
    const client = {
      query: async (sql: string, params: unknown[]) => {
        seen.push({ sql, params });
        const [next, key, prev] = params as string[];
        const guarded = /AND "access_token" = \$3$/.test(sql);
        const hit = key === row.id && (!guarded || row.access_token === prev);
        if (hit) row.access_token = next;
        return { rowCount: hit ? 1 : 0 };
      },
    };

    assert.equal(await swapColumn(client, "Account", "id", "a1", "access_token", "enc(old)", "old"), true);
    assert.equal(row.access_token, "enc(old)");
    assert.equal(seen[0].sql, 'UPDATE "Account" SET "access_token" = $1 WHERE "id" = $2 AND "access_token" = $3');
    assert.deepEqual(seen[0].params, ["enc(old)", "a1", "old"]);

    // The app rotated the token after the snapshot: the stale copy must lose.
    row.access_token = "enc(rotated)";
    assert.equal(await swapColumn(client, "Account", "id", "a1", "access_token", "enc(old)", "old"), false);
    assert.equal(row.access_token, "enc(rotated)");

    // No write anywhere in the script bypasses it.
    const outside = src.replace(block(src, "swap-column"), "");
    assert.doesNotMatch(outside, /\bUPDATE\s+"/, "every UPDATE goes through swapColumn");
    assert.ok((outside.match(/await swapColumn\(client, /g) ?? []).length >= 2);
  });
}

test("the two scripts carry the same swapColumn", () => {
  assert.equal(
    block(read("scripts/encrypt-existing-settings.mjs"), "swap-column"),
    block(read("scripts/fix-double-encrypted.mjs"), "swap-column"),
  );
});

// ── CLI account creation ────────────────────────────────────────────────────

test("create-user refuses the reserved email domains, with the app's own list", () => {
  const src = read("scripts/create-user.mjs");
  const cli = new Function(
    `${block(src, "reserved-email")}\nreturn { RESERVED_EMAIL_DOMAINS, isReservedEmailDomain };`,
  )() as { RESERVED_EMAIL_DOMAINS: string[]; isReservedEmailDomain: (email: string) => boolean };

  assert.deepEqual(cli.RESERVED_EMAIL_DOMAINS, [...RESERVED_EMAIL_DOMAINS]);
  // The script hands it an already-normalized address.
  for (const email of [
    "jellyfin-abc@jellyfin.local",
    "discord_1@discord.local",
    "deleted-x@deleted.invalid",
    "someone@example.com",
    "x@a.jellyfin.local",
    "jellyfin.local@example.com",
  ]) {
    assert.equal(cli.isReservedEmailDomain(email), isReservedEmailDomain(email), email);
  }
  assert.equal(cli.isReservedEmailDomain("demo@deleted.invalid"), true);

  // Checked on the normalized address, and before anything is hashed or written.
  const normalized = src.indexOf("const email = normalizeEmail(opts.email);");
  const refusal = src.indexOf("if (isReservedEmailDomain(email)) {");
  const hash = src.indexOf("await hashPassword(password)");
  const insert = src.search(/INSERT INTO "User"/);
  assert.ok(normalized >= 0 && refusal > normalized, "refused after normalizeEmail");
  assert.ok(hash > refusal && insert > refusal, "refused before the hash and the INSERT");
  assert.match(src.slice(refusal, refusal + 250), /process\.exit\(1\)/);
});

// ── Smoke test ──────────────────────────────────────────────────────────────

test("smoke-test.sh keeps response bodies out of fixed /tmp paths and prints no part of CRON_SECRET", () => {
  const code = read("scripts/smoke-test.sh")
    .split("\n")
    .filter((l) => !/^\s*#/.test(l))
    .join("\n");
  assert.doesNotMatch(code, /\/tmp\//, "no fixed temp path");
  assert.doesNotMatch(code, /-o\s+(?!\/dev\/null)\S/, "curl bodies go to /dev/null or a variable");
  assert.doesNotMatch(code, /\$\{CRON_SECRET:\d/, "no substring of the secret");
  assert.match(code, /printf "CRON_SECRET:\s+set \(%d chars\)\\n" "\$\{#CRON_SECRET\}"/);
  // The one body that is read is still checked.
  assert.match(code, /printf '%s' "\$revoke_body" \| grep -q "password-required\\\|session-too-old"/);
});

// ── Compose health probes ───────────────────────────────────────────────────

test("both compose files probe health exactly as the image does, with the proxy off", () => {
  const m = read("Dockerfile").match(/HEALTHCHECK [^\n]*\\\n\s+CMD ([^\n]*)\n/);
  assert.ok(m, "Dockerfile HEALTHCHECK command");
  assert.match(m[1], /^wget -q -Y off -T \d+ /);
  // In a compose file `$` is doubled and the command sits in a JSON string.
  const expected = JSON.stringify(m[1].replaceAll("$", () => "$$"));
  for (const f of ["docker-container/docker-compose.yml", "docker-compose.yml"]) {
    const tests = [...read(f).matchAll(/^\s+test: \["CMD-SHELL", (".*")\]$/gm)].map((t) => t[1]);
    const probe = tests.filter((t) => t.includes("/api/health"));
    assert.deepEqual(probe, [expected], `${f}: the app healthcheck`);
  }
});

// ── Pre-upgrade dump knobs ──────────────────────────────────────────────────

test("the pre-upgrade dump's KEEP and TIMEOUT go through _cron_int, so a leading zero falls back instead of breaking retention", () => {
  const entry = read("docker-entrypoint.sh");
  assert.ok(entry.includes('_keep=$(_cron_int "${SUMMONARR_PRE_UPGRADE_DUMP_KEEP:-3}" 3)'));
  assert.ok(entry.includes('_tmo=$(_cron_int "${SUMMONARR_PRE_UPGRADE_DUMP_TIMEOUT:-900}" 900)'));
  assert.doesNotMatch(entry, /case "\$_(keep|tmo)" in/);

  const fn = entry.match(/^_cron_int\(\) \{\n[\s\S]*?\n\}\n/m);
  assert.ok(fn, "_cron_int");
  const keepFor = (value: string): string => {
    const script = `${fn[0]}\n_keep=$(_cron_int "$1" 3)\n[ "$_keep" -lt 1 ] && _keep=1\necho $((_keep + 1))\n`;
    const res = spawnSync("sh", ["-c", script, "sh", value], { encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  assert.equal(keepFor("08"), "4", "invalid octal falls back to the default 3");
  assert.equal(keepFor("010"), "4", "never read as octal 8");
  assert.equal(keepFor("5"), "6");
  assert.equal(keepFor("0"), "2", "the floor of 1 still applies");
  assert.equal(keepFor("abc"), "4");
});

// ── Workflow and Dependabot scopes ──────────────────────────────────────────

test("the publish workflow grants no OIDC or attestation scope while no step uses one", () => {
  const wf = read(".github/workflows/docker-publish.yml");
  const usesAttest = /uses:\s+actions\/attest/.test(wf);
  const code = wf
    .split("\n")
    .filter((l) => !/^\s*#/.test(l))
    .join("\n");
  if (!usesAttest) {
    assert.doesNotMatch(code, /^\s+id-token:\s*write/m);
    assert.doesNotMatch(code, /^\s+attestations:\s*write/m);
  }
  assert.match(code, /^\s+packages: write$/m);
  assert.match(code, /^\s+security-events: write$/m);
});

test("Dependabot watches the images in both compose files", () => {
  const cfg = read(".github/dependabot.yml");
  const start = cfg.indexOf('  - package-ecosystem: "docker-compose"\n');
  assert.ok(start >= 0, "a docker-compose entry");
  const next = cfg.indexOf("\n  - package-ecosystem:", start + 1);
  const entry = cfg.slice(start, next === -1 ? undefined : next);
  assert.match(entry, /\n    directories:\n      - "\/"\n      - "\/docker-container"\n/);
  assert.match(entry, /\n    cooldown:\n      default-days: 7\n/);
  for (const f of ["docker-compose.yml", "docker-container/docker-compose.yml"]) {
    assert.match(read(f), /^\s+image: postgres:/m, `${f} carries the image the entry exists for`);
  }
});
