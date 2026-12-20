// Where a restore stages the uploaded dump and its validated statements.
//
// The shipped compose files mount /tmp as a 128 MB RAM tmpfs, which a large
// backup overflows (ENOSPC), and existing installs keep their old compose
// file. So pick the writable candidate with the most free space instead of
// assuming /tmp: RESTORE_TMP_DIR (explicit override), /data/temp (a subfolder of
// the image's writable app dir, on the container's disk), then the OS temp dir.
import { promises as fs, constants, type Dirent } from "node:fs";
import os from "node:os";
import path from "node:path";
import { processSingleton } from "@/lib/process-singleton";

// The default candidates, in preference order (RESTORE_TMP_DIR overrides them).
const DEFAULT_SCRATCH_ROOTS = (): string[] => ["/data/temp", os.tmpdir()];

export async function restoreScratchDir(): Promise<string> {
  const override = process.env.RESTORE_TMP_DIR?.trim();
  if (override) return override;

  let best = os.tmpdir();
  let bestFree = -1;
  for (const dir of DEFAULT_SCRATCH_ROOTS()) {
    try {
      if (dir !== os.tmpdir()) await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      await fs.access(dir, constants.W_OK);
      const st = await fs.statfs(dir);
      const free = st.bavail * st.bsize;
      if (free > bestFree) {
        best = dir;
        bestFree = free;
      }
    } catch {
      // missing or not writable — try the next candidate
    }
  }
  return best;
}

// ── Leftover sweep ──────────────────────────────────────────────────────────
//
// A restore's validated statements (summonarr-restore-*/statements.bin) and a
// chunked upload's assembled dump (summonarr-upload-*/upload.bin) are removed
// on every exit path a running process takes, but a process killed mid-restore
// (an upgrade, an OOM kill, a host reboot) takes no exit path: the directory —
// a decrypted copy of the whole database for the restore spool — stayed in the
// scratch dir for good. The boot sweep removes those once they are stale.

/** The names the restore and the chunked upload give their mkdtemp dirs. */
export const RESTORE_SCRATCH_PREFIXES = ["summonarr-restore-", "summonarr-upload-"] as const;

/**
 * A leftover is removed only once nothing in it has changed for this long.
 * Far past the upload's 10-minute idle window and any restore's run; the
 * live-dir registry below is what protects this process's own work.
 */
export const RESTORE_SCRATCH_MAX_AGE_MS = 24 * 60 * 60_000;

// Directories a restore or upload in THIS process is using. Process-wide
// (guardrail 27a): the spool and the upload session live in other chunks.
const liveDirs = processSingleton("restore-scratch:live-dirs", () => new Set<string>());

/** Marks a scratch dir as in use; the sweep never removes it until released. */
export function markScratchDirLive(dir: string): void {
  liveDirs.add(path.resolve(dir));
}

/** Releases a dir marked by markScratchDirLive (call after removing it). */
export function releaseScratchDir(dir: string): void {
  liveDirs.delete(path.resolve(dir));
}

/** Every root a restore may have used: the override, if set, plus the defaults. */
export function restoreScratchRoots(): string[] {
  const override = process.env.RESTORE_TMP_DIR?.trim();
  const roots = override ? [override, ...DEFAULT_SCRATCH_ROOTS()] : DEFAULT_SCRATCH_ROOTS();
  return Array.from(new Set(roots.map((r) => path.resolve(r))));
}

// The newest mtime of the dir and its direct entries: a file written inside
// does not move the directory's own mtime.
async function newestMtimeMs(dir: string): Promise<number> {
  let newest = (await fs.lstat(dir)).mtimeMs;
  for (const name of await fs.readdir(dir)) {
    try {
      newest = Math.max(newest, (await fs.lstat(path.join(dir, name))).mtimeMs);
    } catch {
      // vanished meanwhile — nothing to date it by
    }
  }
  return newest;
}

/**
 * Remove stale restore/upload leftovers from every scratch root. Best-effort:
 * a root that is missing or unreadable is skipped, and a dir that can't be
 * removed is reported in `failed`, never thrown. Only real directories carrying
 * one of the two prefixes are touched (a symlink is never followed or removed).
 */
export async function sweepStaleRestoreScratch(opts: {
  roots?: string[];
  now?: number;
  maxAgeMs?: number;
} = {}): Promise<{ removed: string[]; failed: string[] }> {
  const roots = opts.roots ?? restoreScratchRoots();
  const cutoff = (opts.now ?? Date.now()) - (opts.maxAgeMs ?? RESTORE_SCRATCH_MAX_AGE_MS);
  const removed: string[] = [];
  const failed: string[] = [];
  for (const root of roots) {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(root, { withFileTypes: true });
    } catch {
      continue; // missing or unreadable root
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (!RESTORE_SCRATCH_PREFIXES.some((p) => entry.name.startsWith(p))) continue;
      const dir = path.resolve(root, entry.name);
      if (liveDirs.has(dir)) continue;
      try {
        if ((await newestMtimeMs(dir)) > cutoff) continue;
        await fs.rm(dir, { recursive: true, force: true });
        removed.push(dir);
      } catch {
        failed.push(dir);
      }
    }
  }
  return { removed, failed };
}
