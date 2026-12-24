import { IsolateCatastrophicError } from '../core/errors.ts';
import type { IsolateStart, Isolation, NodeTrees } from '../loop/deps.ts';
import { type Git, NO_HOOKS } from './git.ts';
import { forgetBlocked } from './working-tree.ts';
import { unmergedPaths, type Worktrees } from './worktrees.ts';

// The tree a node is built in: its verified inputs merged, then its own earlier
// work on top.
export function nodeTrees(git: Git, worktrees: Worktrees, repoRoot: string): NodeTrees {
  return {
    async isolate(_node, start: IsolateStart): Promise<Isolation> {
      const [checkout, ...merged] = start.base;
      if (checkout === undefined) {
        throw new IsolateCatastrophicError('', 'base must not be empty');
      }
      const tree = await worktrees.add(repoRoot, 'wt', checkout);
      try {
        const conflicts = new Set<string>();
        const merge = async (ref: string) => {
          for (const path of await mergeKeepingConflicts(git, tree.path, ref)) conflicts.add(path);
        };
        for (const ref of merged) await merge(ref);
        // The verified state this node was given, before any builder's work is
        // on it: what every "did the builder change this" question compares with
        // (D61).
        const base = await git.must(tree.path, 'rev-parse', 'HEAD');
        if (start.work !== undefined) {
          const kept = await newestSnapshot(git, tree.path, base, start.work);
          if (kept === null) {
            await merge(start.work);
          } else {
            await merge(`${kept}^`);
            const under = await git.must(tree.path, 'rev-parse', 'HEAD');
            await merge(start.work);
            await uncommit(git, tree.path, under);
          }
        }
        return { cwd: tree.path, base, conflictFiles: [...conflicts], dispose: tree.dispose };
      } catch (err) {
        await tree.dispose();
        throw err;
      }
    },
  };
}

// The newest quarantine snapshot in `base..work`, or null. pleach writes it past
// the repository's hooks (D21), so it is the one commit in there nobody judged; a
// red seal, a worker's own commit and a verified close all went through them.
async function newestSnapshot(
  git: Git,
  cwd: string,
  base: string,
  work: string,
): Promise<string | null> {
  const newest = ['log', '-1', '--format=%H', '--grep=^pleach: .* quarantined$'];
  const r = await git.run(cwd, ...newest, `${base}..${work}`);
  // A ref that does not resolve is the merge's to refuse, by name.
  return r.exitCode === 0 && r.stdout.trim() !== '' ? r.stdout.trim() : null;
}

// Hand kept work back as what it was when it was kept: changes nobody committed
// (D81). Left in a commit it was invisible to everything that reads the staged
// diff, the repository's hooks first, so content a hook had refused was published
// by the next attempt. Its files stay in the tree and only HEAD and the index go
// back to `under`.
async function uncommit(git: Git, cwd: string, under: string): Promise<void> {
  await git.must(cwd, ...NO_HOOKS, 'update-ref', '--no-deref', 'HEAD', under);
  await git.must(cwd, 'read-tree', under);
  await forgetBlocked(git, cwd, under);
  // Named to the index without their content, so a kept file that .gitignore
  // matches still shows as changed. The tree is fresh: it holds nothing else.
  await git.must(cwd, 'add', '--intent-to-add', '--force', '.');
}

// Merge `ref` and commit whatever comes of it, so the next merge starts from a
// concluded one. A conflict is committed with its markers (B3/C1) and its paths
// returned: the worker resolves them, and the marker gate refuses to publish any
// that are left. No hook runs (D66): nothing here is published, and a hook that
// refused would leave the merge half done.
async function mergeKeepingConflicts(git: Git, cwd: string, ref: string): Promise<string[]> {
  const known = await git.run(cwd, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`);
  if (known.exitCode !== 0) {
    throw new IsolateCatastrophicError(ref, `ref does not point to a commit: ${known.output}`);
  }
  const merge = await git.run(cwd, ...NO_HOOKS, 'merge', '--no-edit', ref);
  if (merge.exitCode === 0) return [];
  const conflicts = await unmergedPaths(git, cwd);
  // git refused without a conflict: unrelated histories, a broken repository.
  if (conflicts.length === 0) {
    throw new IsolateCatastrophicError(
      ref,
      `git merge exited ${merge.exitCode}: ${merge.output.trim()}`,
    );
  }
  // -u: a failed merge leaves its markers in tracked files only.
  await git.must(cwd, 'add', '-u');
  const message = `merge ${ref} (conflicts kept as markers)`;
  await git.must(cwd, ...NO_HOOKS, 'commit', '--no-edit', '-m', message);
  return conflicts;
}
