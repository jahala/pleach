import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { IsolateCatastrophicError } from '../core/errors.ts';
import { type Git, gitFailed } from './git.ts';
import { worktreeHomeFor } from './worktree-home.ts';

// The throwaway worktrees node builds and landings happen in.
export interface Worktrees {
  // A detached worktree at `ref`, in a folder of its own.
  add(repoRoot: string, kind: 'wt' | 'land', ref: string): Promise<Worktree>;
  // Point `branch` at `sha`. Refused ("used by worktree") when a worktree has the
  // branch checked out, or is rebasing or bisecting it: its owner's HEAD would
  // jump to a tree their index and files do not hold (#12, D82).
  moveBranch(cwd: string, branch: string, sha: string, config?: readonly string[]): Promise<void>;
}

export interface Worktree {
  path: string;
  // Idempotent: a worktree already gone is what was asked for.
  dispose(): Promise<void>;
}

export function worktreesWith(git: Git): Worktrees {
  // `git worktree add`, `remove` and `git branch -f` each read every registered
  // worktree's admin dir, and one another command has half-written fails them
  // ("failed to read .git/worktrees/wt/commondir"). A run isolates its ready
  // nodes concurrently, so they run one at a time (D27).
  let tail: Promise<unknown> = Promise.resolve();
  function inTurn(cwd: string, args: readonly string[]) {
    const run = tail.then(() => git.run(cwd, ...args));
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

      const added = await inTurn(repoRoot, ['worktree', 'add', '--detach', path, ref]);
      if (added.exitCode !== 0) {
        // No worktree was registered, so the folder made for it goes too (D62).
        await rm(folder, { recursive: true, force: true });
        throw new IsolateCatastrophicError(ref, `git worktree add failed: ${added.output}`);
      }

      return {
        path,
        async dispose() {
          const r = await inTurn(repoRoot, ['worktree', 'remove', '--force', path]);
          const gone = /is not a working tree|not found/.test(r.output);
          if (r.exitCode !== 0 && !gone) throw gitFailed('git worktree remove', repoRoot, r);
          await rm(folder, { recursive: true, force: true });
        },
      };
    },

    async moveBranch(cwd, branch, sha, config = []) {
      const moved = await inTurn(cwd, [...config, 'branch', '-f', branch, sha]);
      if (moved.exitCode !== 0) throw gitFailed(`git branch -f ${branch}`, cwd, moved);
    },
  };
}

// The paths a merge left unmerged.
export function unmergedPaths(git: Git, cwd: string): Promise<string[]> {
  return git.paths(cwd, 'diff', '-z', '--name-only', '--diff-filter=U');
}
