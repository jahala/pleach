import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { WorkerSlots } from '../loop/deps.ts';
import { resolveCommonGitDir } from './gitdir.ts';
import { isAlive, type PidFile, readPid, takePidFile } from './pid-file.ts';

// ledger: D79 — the worker slots every run of one repository draws from, as pid
// files `pleach-slot-<n>.lock`, n below the cap. They live in the git dir the
// repository's worktrees share, so runs started from different checkouts of it
// count together. A run that dies leaves files of a dead pid, which the next
// taker takes over.
//
// A run that holds a slot would win every race for the next one: it knows the
// moment it frees one, while a run with none only looks now and then. So a run
// with none leaves a wait file, and a run that holds a slot takes no other while
// a live wait file of another run is there.

const SLOT = 'pleach-slot-';
const WAIT = `${SLOT}wait-`;

export function workerSlots(repoRoot: string, cap: number): WorkerSlots {
  const dir = resolveCommonGitDir(repoRoot);
  const waitName = `${WAIT}${process.pid}-${Bun.randomUUIDv7()}.lock`;
  const held = new Set<PidFile>();
  let waiting: PidFile | undefined;

  async function othersWait(): Promise<boolean> {
    for (const name of await readdir(dir)) {
      if (!name.startsWith(WAIT) || !name.endsWith('.lock') || name === waitName) continue;
      const pid = await readPid(join(dir, name));
      if (pid !== null && isAlive(pid)) return true;
    }
    return false;
  }

  async function stopWaiting(): Promise<void> {
    await waiting?.release();
    waiting = undefined;
  }

  return {
    async take() {
      if (held.size > 0 && (await othersWait())) return null;
      for (let n = 0; n < cap; n += 1) {
        const slot = await takePidFile(join(dir, `${SLOT}${n}.lock`));
        if (!('release' in slot)) continue;
        held.add(slot);
        await stopWaiting();
        return {
          async release() {
            if (held.delete(slot)) await slot.release();
          },
        };
      }
      if (held.size === 0 && waiting === undefined) {
        const file = await takePidFile(join(dir, waitName));
        if ('release' in file) waiting = file;
      }
      return null;
    },

    async close() {
      await stopWaiting();
      for (const slot of held) await slot.release();
      held.clear();
    },
  };
}
