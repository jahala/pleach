import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { IsolateCatastrophicError } from '../core/errors.ts';
import { type Git, gitFailed, nulSeparated } from './git.ts';
import { worktreeHomeFor } from './worktree-home.ts';

// The throwaway worktrees node builds and landings happen in.
export interface Worktrees {
  // A detached worktree at `ref`, in a folder of its own.
  add(repoRoot: string, kind: 'wt' | 'land', ref: string): Promise<Worktree>;
  // The worktree that has `branch` checked out, or null.
  holderOf(cwd: string, branch: string): Promise<string | null>;
}

export interface Worktree {
  path: string;
  // Idempotent: a worktree already gone is what was asked for.
  dispose(): Promise<void>;
}

export function worktreesWith(git: Git): Worktrees {
  // `git worktree add`, `remove` and `list` each read every registered
  // worktree's admin dir, and one another command has half-written fails them
  // ("failed to read .git/worktrees/wt/commondir"). A run isolates its ready
  // nodes concurrently, so they run one at a time (D27).
  let tail: Promise<unknown> = Promise.resolve();
  function inTurn(cwd: string, ...args: string[]) {
    const run = tail.then(() => git.run(cwd, 'worktree', ...args));
    tail = run.catch(() => undefined);
    return run;
  }

  return {
    async add(repoRoot, kind, ref) {
      // Outside `.git/` (issue #174): tools like Biome turn their React rules off
      // under it, so a gate there would be weaker than on the branch. mkdtemp
      // gives the unique folder; `git worktree add` wants a path that does not
      // exist yet, so the tree is one level down.
      const home = await worktreeHomeFor(repoRoot);
      await mkdir(home, { recursive: true });
      const folder = await mkdtemp(join(home, `${kind}-`));
      const path = join(folder, 'wt');

      const added = await inTurn(repoRoot, 'add', '--detach', path, ref);
      if (added.exitCode !== 0) {
        // No worktree was registered, so the folder made for it goes too (D62).
        await rm(folder, { recursive: true, force: true });
        throw new IsolateCatastrophicError(ref, `git worktree add failed: ${added.output}`);
      }

      return {
        path,
        async dispose() {
          const r = await inTurn(repoRoot, 'remove', '--force', path);
          const gone = /is not a working tree|not found/.test(r.output);
          if (r.exitCode !== 0 && !gone) throw gitFailed('git worktree remove', repoRoot, r);
          await rm(folder, { recursive: true, force: true });
        },
      };
    },

    async holderOf(cwd, branch) {
      const list = await inTurn(cwd, 'list', '--porcelain', '-z');
      if (list.exitCode !== 0) throw gitFailed('git worktree list', cwd, list);
      // Every attribute ends in NUL, and `worktree` opens each record.
      let path: string | null = null;
      for (const attr of nulSeparated(list.stdout)) {
        if (attr.startsWith('worktree ')) path = attr.slice('worktree '.length);
        else if (attr === `branch refs/heads/${branch}`) return path;
      }
      return null;
    },
  };
}

// The paths a merge left unmerged.
export function unmergedPaths(git: Git, cwd: string): Promise<string[]> {
  return git.paths(cwd, 'diff', '-z', '--name-only', '--diff-filter=U');
}
