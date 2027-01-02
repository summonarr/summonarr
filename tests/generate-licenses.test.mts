// THIRD_PARTY_LICENSES.txt carries the notices of what the image ships.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../scripts/generate-licenses.mts", import.meta.url));

test("a package shared by dev and optional production deps is listed, without reading its files", () => {
  const dir = mkdtempSync(join(tmpdir(), "licenses-"));
  try {
    const entry = (flags: object) => ({ version: "1.0.0", license: "MIT", ...flags });
    writeFileSync(join(dir, "package-lock.json"), JSON.stringify({
      packages: {
        "node_modules/prod": entry({}),
        "node_modules/shared": entry({ devOptional: true }),
        "node_modules/dev-only": entry({ dev: true }),
      },
    }));
    // Installed on some platforms only, so its text would make the output OS-dependent.
    mkdirSync(join(dir, "node_modules", "shared"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "shared", "LICENSE"), "ON-DISK TEXT");
    const run = spawnSync(process.execPath, [SCRIPT], { cwd: dir, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const out = readFileSync(join(dir, "THIRD_PARTY_LICENSES.txt"), "utf8");
    assert.match(out, /^prod@1\.0\.0$/m);
    assert.match(out, /^shared@1\.0\.0$/m);
    assert.doesNotMatch(out, /dev-only|ON-DISK TEXT/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
