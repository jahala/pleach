import type { ExecFn, IsolateSeam } from '../loop/deps.ts';
import { commitsWith } from './commits.ts';
import { gitWith } from './git.ts';
import { historyWith } from './history.ts';
import { landingWith } from './land-stack.ts';
import { nodeTrees } from './node-tree.ts';
import { treeRecords } from './tree-record.ts';
import { workingTree } from './working-tree.ts';
import { worktreesWith } from './worktrees.ts';

// The repository as the loop sees it, each part from the file that owns it.
export function createIsolateSeam(exec: ExecFn, repoRoot: string): IsolateSeam {
  const git = gitWith(exec);
  const worktrees = worktreesWith(git);
  return {
    ...nodeTrees(git, worktrees, repoRoot),
    ...workingTree(git),
    ...treeRecords(exec, git),
    ...commitsWith(git, worktrees),
    ...historyWith(git),
    ...landingWith(git, worktrees),
  };
}
