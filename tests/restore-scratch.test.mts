// The boot sweep of restore/upload leftovers (src/lib/restore-scratch.ts): a
// restore or chunked upload killed mid-run left its mkdtemp dir — the restore
// spool is a decrypted copy of the database — in the scratch dir for good.
import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

const {
  sweepStaleRestoreScratch, markScratchDirLive, releaseScratchDir, restoreScratchRoots, RESTORE_SCRATCH_MAX_AGE_MS,
} = await import("../src/lib/restore-scratch.ts");

const DAY = 24 * 60 * 60_000;

async function makeRoot(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "restore-scratch-test-"));
}

// A scratch dir with one file, both dated `ageMs` ago.
async function leftover(root: string, name: string, ageMs: number, now: number): Promise<string> {
  const dir = path.join(root, name);
  await fs.mkdir(dir);
  const file = path.join(dir, name.startsWith("summonarr-upload-") ? "upload.bin" : "statements.bin");
  await fs.writeFile(file, "x");
  const at = new Date(now - ageMs);
  await fs.utimes(file, at, at);
  await fs.utimes(dir, at, at);
  return dir;
}

const exists = (p: string) => fs.access(p).then(() => true, () => false);

test("removes stale restore and upload dirs, keeps fresh ones and anything not ours", async () => {
  const root = await makeRoot();
  const now = Date.now();
  try {
    const staleRestore = await leftover(root, "summonarr-restore-aaa", 2 * DAY, now);
    const staleUpload = await leftover(root, "summonarr-upload-bbb", 2 * DAY, now);
    const fresh = await leftover(root, "summonarr-restore-ccc", 60_000, now);
    const other = await leftover(root, "someone-else-ddd", 2 * DAY, now);
    // A plain FILE with our prefix is not a scratch dir.
    const strayFile = path.join(root, "summonarr-restore-file");
    await fs.writeFile(strayFile, "x");

    const { removed, failed } = await sweepStaleRestoreScratch({ roots: [root], now });
    assert.deepEqual(removed.sort(), [staleRestore, staleUpload].sort());
    assert.deepEqual(failed, []);
    assert.equal(await exists(staleRestore), false);
    assert.equal(await exists(staleUpload), false);
    assert.equal(await exists(fresh), true, "a dir younger than the bound is left");
    assert.equal(await exists(other), true, "only our prefixes are touched");
    assert.equal(await exists(strayFile), true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a recently written file keeps an old dir: the age is the newest entry's, not the dir's own mtime", async () => {
  const root = await makeRoot();
  const now = Date.now();
  try {
    const dir = await leftover(root, "summonarr-upload-eee", 2 * DAY, now);
    // A chunk appended just now moves the file's mtime, not the dir's.
    const at = new Date(now - 1000);
    await fs.utimes(path.join(dir, "upload.bin"), at, at);
    await fs.utimes(dir, new Date(now - 2 * DAY), new Date(now - 2 * DAY));
    const { removed } = await sweepStaleRestoreScratch({ roots: [root], now });
    assert.deepEqual(removed, []);
    assert.equal(await exists(dir), true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a dir marked live by this process is never removed, however old; released, it is", async () => {
  const root = await makeRoot();
  const now = Date.now();
  try {
    const dir = await leftover(root, "summonarr-restore-fff", 2 * DAY, now);
    markScratchDirLive(dir);
    assert.deepEqual((await sweepStaleRestoreScratch({ roots: [root], now })).removed, []);
    assert.equal(await exists(dir), true);
    releaseScratchDir(dir);
    assert.deepEqual((await sweepStaleRestoreScratch({ roots: [root], now })).removed, [dir]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a missing root is skipped, never thrown", async () => {
  const res = await sweepStaleRestoreScratch({ roots: [path.join(os.tmpdir(), "restore-scratch-test-missing-xyz")] });
  assert.deepEqual(res, { removed: [], failed: [] });
});

test("every candidate root is swept, the override included, and the bound is a day", () => {
  const prev = process.env.RESTORE_TMP_DIR;
  try {
    process.env.RESTORE_TMP_DIR = "/srv/restore-tmp";
    assert.deepEqual(restoreScratchRoots(), [path.resolve("/srv/restore-tmp"), path.resolve("/data/temp"), path.resolve(os.tmpdir())]);
    delete process.env.RESTORE_TMP_DIR;
    assert.deepEqual(restoreScratchRoots(), [path.resolve("/data/temp"), path.resolve(os.tmpdir())]);
  } finally {
    if (prev === undefined) delete process.env.RESTORE_TMP_DIR;
    else process.env.RESTORE_TMP_DIR = prev;
  }
  assert.equal(RESTORE_SCRATCH_MAX_AGE_MS, DAY);
});
