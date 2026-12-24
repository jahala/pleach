import { createHash } from 'node:crypto';
import { stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LockHeldError, type LockKind, NoRunError } from '../core/errors.ts';
import type { LockHandle, LockSeam } from '../loop/deps.ts';
import { resolveGitDir } from './gitdir.ts';
import { isAlive, readPid, takePidFile } from './pid-file.ts';
import { workerSlots } from './worker-slots.ts';

// ledger: B4 — one pid lockfile per (repoRoot, source); stale-lock takeover.
//
// Lockfile path: <git-dir>/pleach-<sha1(source) first 12 hex>.lock, where
// <git-dir> is <repoRoot>/.git when that is a directory, or the directory a
// linked worktree's `.git` FILE points at (`gitdir: <path>`). Locking stays
// per-checkout either way: same repoRoot → same git dir → same lock.
// What the file holds and how a dead holder is replaced: pid-file.ts.

function lockPath(repoRoot: string, source: string): string {
  const sha = createHash('sha1').update(source).digest('hex').slice(0, 12);
  return join(resolveGitDir(repoRoot), `pleach-${sha}.lock`);
}

// ledger: D18 — the landing's lock, beside the run's and named from it, so the
// pair is found together and cannot drift apart. Two locks because they guard
// different things: the run's state is the run's, the base branch is the
// landing's, and neither writes the other's — a landing that queued behind the
// run's lock would wait on gates it has no stake in.
function landLockPath(repoRoot: string, source: string): string {
  return `${lockPath(repoRoot, source)}.land`;
}

// ledger: D16 — the drain marker, beside the lock of the run it drains, so the
// two are named by the same (repoRoot, source) and cannot drift apart. Nothing
// reads the file's bytes: its presence IS the request, which is what makes the
// scheduler's per-launch read a single cheap stat.
export function stopPath(repoRoot: string, source: string): string {
  return `${lockPath(repoRoot, source)}.stop`;
}

// The pid of the run that holds this (repoRoot, source), or NoRunError. A dead
// pid is not a run: a stale lockfile outlives the process that wrote it (B4),
// and draining it would leave a marker for a run that will never read it.
async function liveHolder(repoRoot: string, source: string): Promise<number> {
  const pid = await readPid(lockPath(repoRoot, source));
  if (pid === null || !isAlive(pid)) throw new NoRunError(source);
  return pid;
}

// Whether a LIVE run holds this (repoRoot, source) — the read-only half of
// liveHolder, without its NoRunError. `pleach status` / `pleach wait` ask this
// to tell `running` (a live holder, no run-end yet) from `interrupted` (the
// lock is gone or its pid is dead) and `none` (no run at all) (#114).
export async function hasLiveHolder(repoRoot: string, source: string): Promise<boolean> {
  const pid = await readPid(lockPath(repoRoot, source));
  return pid !== null && isAlive(pid);
}

// ledger: D16 — write the drain marker for a live run and answer whose it is.
// The bytes are nothing; the file's presence is the whole request, which is what
// lets the scheduler ask for it with a single stat per launch decision.
export async function requestStop(repoRoot: string, source: string): Promise<number> {
  const pid = await liveHolder(repoRoot, source);
  await writeFile(stopPath(repoRoot, source), '', 'utf8');
  return pid;
}

// ledger: D16 — the hard abort (`stop --now`), sent to the pid the lock names.
// Signalling lives here and not in the face for the same reason the marker does:
// the (repoRoot, source) → holder mapping is the lock's, and nothing above the
// seams touches a process.
export async function signalRun(
  repoRoot: string,
  source: string,
  signal: NodeJS.Signals,
): Promise<number> {
  const pid = await liveHolder(repoRoot, source);
  process.kill(pid, signal);
  return pid;
}

async function acquireAt(path: string, lock: LockKind): Promise<LockHandle> {
  const taken = await takePidFile(path);
  if ('holder' in taken) throw new LockHeldError(path, taken.holder, lock);
  return taken;
}

export function createLockSeam(): LockSeam {
  return {
    workerSlots,

    async acquire(repoRoot: string, source: string): Promise<LockHandle> {
      return await acquireAt(lockPath(repoRoot, source), 'run');
    },

    async acquireLand(repoRoot: string, source: string): Promise<LockHandle> {
      return await acquireAt(landLockPath(repoRoot, source), 'land');
    },

    async stopRequested(repoRoot: string, source: string): Promise<boolean> {
      try {
        await stat(stopPath(repoRoot, source));
        return true;
      } catch (err) {
        // Absent is the answer "no drain". Anything else — an unreadable git
        // dir, a permission refusal — is not an answer, and a run must not
        // read it as one: it would keep launching through an operator's stop.
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw err;
      }
    },

    async clearStop(repoRoot: string, source: string): Promise<void> {
      try {
        await unlink(stopPath(repoRoot, source));
      } catch (err) {
        // Idempotent, like the lock's own release: nothing to consume means
        // the drain is already consumed.
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    },
  };
}
