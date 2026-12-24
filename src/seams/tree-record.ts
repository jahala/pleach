import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isNeverDelivery } from '../core/delivery.ts';
import type { ExecFn, TreeRecords } from '../loop/deps.ts';
import { type Git, gitFailed, gitWith } from './git.ts';

// A whole working tree written down as a git tree object, so what a gate did to
// it can be named and undone (issue #131). The real index is never touched.

export function treeRecords(exec: ExecFn, git: Git): TreeRecords {
  // `git add -A` into an empty throwaway index is exactly the tree the folder
  // holds now: tracked and untracked alike, `.gitignore` respected.
  async function recordTree(cwd: string): Promise<string> {
    const folder = await mkdtemp(join(tmpdir(), 'pleach-index-'));
    try {
      const aside = gitWith(exec, { GIT_INDEX_FILE: join(folder, 'index') });
      await aside.must(cwd, 'add', '-A');
      return await aside.must(cwd, 'write-tree');
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }

  // What differs between two recorded trees. The never-delivered set
  // (`.loop-scratch`, `.plotplot/friction`) is a gate's own writing surface, and
  // settle collects the friction journal from it (D14), so it never counts.
  async function changesBetween(
    cwd: string,
    from: string,
    to: string,
  ): Promise<{ path: string; created: boolean }[]> {
    if (from === to) return [];
    const range = ['--no-renames', '--name-status', from, to];
    const fields = await git.paths(cwd, 'diff-tree', '-r', '-z', ...range);
    const changes: { path: string; created: boolean }[] = [];
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const path = fields[i + 1] as string;
      if (!isNeverDelivery(path)) changes.push({ path, created: fields[i] === 'A' });
    }
    return changes;
  }

  return {
    recordTree,

    async treeDiffPaths(cwd, a, b) {
      return (await changesBetween(cwd, a, b)).map((change) => change.path);
    },

    // Recorded again first, so the difference is exactly the gate's: a worker's
    // untracked file the gate never touched is the same blob in both (D32).
    async restoreTree(cwd, tree) {
      const changes = await changesBetween(cwd, tree, await recordTree(cwd));
      const lost = changes.filter((change) => !change.created).map((change) => change.path);
      const created = changes.filter((change) => change.created).map((change) => change.path);
      if (lost.length > 0) {
        const named = ['--pathspec-from-file=-', '--pathspec-file-nul'];
        const restore = ['restore', '--source', tree, '--worktree', ...named];
        const r = await git.feed(cwd, lost.join('\0'), '--literal-pathspecs', ...restore);
        if (r.exitCode !== 0) throw gitFailed('git restore', cwd, r);
      }
      for (const path of created) await rm(join(cwd, path), { force: true });
      return [...lost, ...created];
    },
  };
}
