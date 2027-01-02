// The release workflow's Trivy gates read an ignore file generated from
// .github/security-exceptions.json (guardrail 18a), so an approved, dated,
// owned exception covers Trivy as well as `npm run security:gate`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { buildTrivyIgnore, trivyIgnoreLines } from "../scripts/trivy-ignores.mts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const NOW = new Date("2026-12-19T12:00:00Z");

const entry = (id: string, expires: string) => ({
  id,
  package: "some-package",
  owner: "@owner",
  expires,
  reason: "Not reachable at runtime.",
});

function withExceptions(body: unknown, fn: (cwd: string) => void): void {
  const cwd = mkdtempSync(join(tmpdir(), "trivy-ignores-"));
  try {
    mkdirSync(join(cwd, ".github"));
    writeFileSync(join(cwd, ".github/security-exceptions.json"), JSON.stringify(body));
    fn(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test("a live exception is written, an expired one is left out", () => {
  const ids = trivyIgnoreLines(
    [
      entry("GHSA-2222-3333-4444", "2026-12-31"),
      entry("https://github.com/advisories/GHSA-cfgh-jmpq-rvwx", "2026-12-19"),
      entry("GHSA-5555-6666-7777", "2026-12-18"),
    ],
    NOW,
  ).filter((line) => !line.startsWith("#"));
  assert.deepEqual(ids, ["GHSA-2222-3333-4444", "GHSA-cfgh-jmpq-rvwx"]);
});

test("an exception's CVE ids are written beside its GHSA id, since Trivy reports the CVE when there is one", () => {
  const ids = trivyIgnoreLines(
    [
      { ...entry("GHSA-2222-3333-4444", "2026-12-31"), cve: "cve-2026-85091" },
      { ...entry("GHSA-cfgh-jmpq-rvwx", "2026-12-31"), cve: ["CVE-2026-38753", "CVE-2026-85091"] },
      { ...entry("GHSA-5555-6666-7777", "2026-12-18"), cve: "CVE-2026-11111" },
    ],
    NOW,
  ).filter((line) => !line.startsWith("#"));
  assert.deepEqual(ids, ["GHSA-2222-3333-4444", "CVE-2026-85091", "GHSA-cfgh-jmpq-rvwx", "CVE-2026-38753"]);
});

test("a malformed cve is a hard error, not a skipped id", () => {
  for (const cve of ["CVE", "CVE-2026", "GHSA-2222-3333-4444", "", null, 5, ["CVE-2026-85091", "x"], "CVE-2026-85091\nCVE-2026-1"]) {
    withExceptions({ exceptions: [{ ...entry("GHSA-2222-3333-4444", "2027-01-31"), cve }] }, (cwd) => {
      const result = buildTrivyIgnore(cwd, NOW);
      assert.ok("errors" in result, JSON.stringify(cve));
      assert.match(result.errors[0], /"cve" must be a CVE id/);
    });
  }
});

test("the file is built from the exceptions file, and a malformed one fails", () => {
  withExceptions({ exceptions: [entry("ghsa-2222-3333-4444", "2027-01-31"), entry("GHSA-5555-6666-7777", "2026-01-01")] }, (cwd) => {
    const result = buildTrivyIgnore(cwd, NOW);
    assert.ok("text" in result);
    assert.match(result.text, /^GHSA-2222-3333-4444$/m);
    assert.doesNotMatch(result.text, /5555/);
  });
  withExceptions({ exceptions: [{ id: "GHSA-2222-3333-4444" }] }, (cwd) => {
    assert.ok("errors" in buildTrivyIgnore(cwd, NOW));
  });
  withExceptions({ exceptions: [] }, (cwd) => {
    assert.deepEqual(buildTrivyIgnore(cwd, NOW), { text: "" });
  });
});

test("every Trivy step in the publish workflow reads the generated ignore file", () => {
  const wf = readFileSync(join(ROOT, ".github/workflows/docker-publish.yml"), "utf8");
  const steps = wf.split(/\n\s+- name: /).filter((s) => /uses:\s+aquasecurity\/trivy-action@/.test(s));
  assert.equal(steps.length, 3);
  for (const step of steps) {
    assert.match(step, /\n\s+trivyignores: \$\{\{ runner\.temp \}\}\/trivyignore(\n|$)/);
  }
  const jobs = wf.split(/\n  (?=[a-z-]+:\n)/);
  for (const job of jobs.filter((j) => /aquasecurity\/trivy-action@/.test(j))) {
    assert.match(job, /run: node scripts\/trivy-ignores\.mts "\$RUNNER_TEMP\/trivyignore"/);
  }
});

test("no job that can push the image runs Trivy, and tagging waits for the scan", () => {
  const wf = readFileSync(join(ROOT, ".github/workflows/docker-publish.yml"), "utf8");
  const jobs = wf.slice(wf.indexOf("\njobs:\n")).split(/\n  (?=[a-z-]+:\n)/);
  const pushers = jobs.filter((j) => /\n      packages: write\n/.test(j));
  assert.deepEqual(pushers.map((j) => j.slice(0, j.indexOf(":"))), ["build", "merge"]);
  for (const job of pushers) assert.doesNotMatch(job, /aquasecurity\/trivy-action@/);
  const scan = jobs.find((j) => j.startsWith("scan:"));
  assert.ok(scan, "a scan job");
  assert.match(scan, /\n      packages: read\n/);
  assert.match(scan, /\n          TRIVY_PLATFORM: \$\{\{ matrix\.platform \}\}\n/);
  assert.match(jobs.find((j) => j.startsWith("merge:"))!, /\n    needs: \[build, scan\]\n/);
});

test("every Trivy step in the weekly scan workflow reads the generated ignore file", () => {
  const wf = readFileSync(join(ROOT, ".github/workflows/trivy.yml"), "utf8");
  const steps = wf.split(/\n\s+- name: /).filter((s) => /uses:\s+aquasecurity\/trivy-action@/.test(s));
  assert.equal(steps.length, 2);
  for (const step of steps) {
    assert.match(step, /\n\s+trivyignores: \$\{\{ runner\.temp \}\}\/trivyignore(\n|$)/);
  }
  const jobs = wf.split(/\n  (?=[a-z-]+:\n)/).filter((j) => /aquasecurity\/trivy-action@/.test(j));
  assert.equal(jobs.length, 2);
  for (const job of jobs) {
    const gen = job.indexOf('run: node scripts/trivy-ignores.mts "$RUNNER_TEMP/trivyignore"');
    assert.ok(gen > 0, "the job writes the ignore file");
    assert.ok(gen < job.indexOf("aquasecurity/trivy-action@"), "before the scan runs");
  }
});

test("a SARIF scan keeps its severity filter, so a fixable MEDIUM can't fail it", () => {
  // trivy-action unsets the severities for `format: sarif` unless told not to,
  // and the exit code then counts every one of them.
  for (const [file, sarifScans] of [["docker-publish.yml", 1], ["trivy.yml", 2]] as const) {
    const steps = readFileSync(join(ROOT, ".github/workflows", file), "utf8")
      .split(/\n\s+- name: /)
      .filter((s) => /uses:\s+aquasecurity\/trivy-action@/.test(s) && /\n\s+format: sarif\n/.test(s));
    assert.equal(steps.length, sarifScans, file);
    for (const step of steps) {
      assert.match(step, /\n\s+severity: CRITICAL,HIGH\n/, file);
      assert.match(step, /\n\s+limit-severities-for-sarif: true(\n|$)/, file);
    }
  }
});
