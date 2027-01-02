// The account scripts stamp `timestamp` (no zone) columns with NOW(), which the
// app reads as UTC. On a Postgres whose default zone is ahead of UTC the
// password cutoffs landed hours in the future and refused every new sign-in, so
// each script fixes its session to UTC before it touches a row. Each one runs
// here for real, against a stand-in `pg` that records its queries.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const FAKE_PG = `
import { appendFileSync } from "node:fs";
export class Client {
  async connect() {}
  async end() {}
  async query(sql) {
    appendFileSync(process.env.QUERY_LOG, JSON.stringify(sql) + "\\n");
    const row = { id: "u1", email: "a@example.com", role: "ADMIN", permissions: "1" };
    return /"User"/.test(sql) ? { rows: [row], rowCount: 1 } : { rows: [], rowCount: 0 };
  }
}
`;

function queriesOf(script: string, args: string[]): string[] {
  const dir = mkdtempSync(join(tmpdir(), "cli-utc-"));
  try {
    const pg = join(dir, "node_modules", "pg");
    mkdirSync(pg, { recursive: true });
    writeFileSync(join(pg, "package.json"), JSON.stringify({ name: "pg", type: "module", exports: "./index.js" }));
    writeFileSync(join(pg, "index.js"), FAKE_PG);
    copyFileSync(fileURLToPath(new URL(`../scripts/${script}`, import.meta.url)), join(dir, script));
    const log = join(dir, "queries.log");
    writeFileSync(log, "");
    const run = spawnSync(process.execPath, [join(dir, script), ...args], {
      env: { PATH: process.env.PATH ?? "", DATABASE_URL: "postgres://u:p@localhost/db", QUERY_LOG: log } as unknown as NodeJS.ProcessEnv,
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    return readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const PASSWORD = "a-long-enough-password";
const SCRIPTS: Array<[string, string[]]> = [
  ["reset-password.mjs", ["a@example.com", PASSWORD]],
  ["create-user.mjs", ["a@example.com", PASSWORD]],
  ["migrate-legacy-passwords.mjs", ["--nullify"]],
];
for (const [script, args] of SCRIPTS) {
  test(`${script} sets its database session to UTC before anything it stamps with NOW()`, () => {
    const queries = queriesOf(script, args);
    const stamped = queries.findIndex((q) => /\bnow\(\)/i.test(q));
    const zone = queries.indexOf("SET TIME ZONE 'UTC'");
    assert.ok(stamped > 0, "the script stamps a time");
    assert.ok(zone >= 0 && zone < stamped, `queries: ${queries.join(" | ")}`);
  });
}
