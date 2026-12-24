import {
  IsolateCatastrophicError,
  LandBlockedError,
  type LandConflict,
  LandConflictError,
  LandMergeRefusedError,
} from '../core/errors.ts';
import type { Landing, LandRef, LandStack } from '../loop/deps.ts';
import type { Git } from './git.ts';
import { unmergedPaths, type Worktrees } from './worktrees.ts';

// The merge of a plan's sinks onto the branch the owner has checked out, built
// where the owner's files are not. Only `publish` touches the checkout.
export function landingWith(git: Git, worktrees: Worktrees): Landing {
  return {
    async landStack(repoRoot, refs): Promise<LandStack> {
      const head = await git.run(repoRoot, 'symbolic-ref', '--short', '-q', 'HEAD');
      if (head.exitCode !== 0) {
        throw new LandBlockedError('repo HEAD is detached — check out a branch to land onto');
      }
      const branch = head.stdout.trim();
      const tree = await worktrees.add(repoRoot, 'land', branch);
      try {
        // Read before the first merge: what a land gate's `{base}` resolves to,
        // and the only moment it is knowable.
        const baseSha = await git.must(tree.path, 'rev-parse', 'HEAD');
        const sha = await stack(git, tree.path, refs);
        return {
          cwd: tree.path,
          baseSha,
          sha,
          dispose: tree.dispose,
          // Refused when the branch moved meanwhile, or when uncommitted changes
          // overlap; the checkout is then exactly as it was.
          async publish() {
            const ff = await git.run(repoRoot, 'merge', '--ff-only', sha);
            if (ff.exitCode !== 0) {
              throw new LandBlockedError(
                `fast-forward of '${branch}' refused: ${ff.output.trim()}`,
              );
            }
            return { branch, sha };
          },
        };
      } catch (err) {
        await tree.dispose();
        throw err;
      }
    },
  };
}

// Merge every sink that merges, so one refusal names every conflict (issue
// #175). A conflict never lands: it is aborted, and pinned at the stack of the
// clean ones for the next run to rebuild the whole group against.
async function stack(git: Git, cwd: string, refs: readonly LandRef[]): Promise<string> {
  const conflicts: LandConflict[] = [];
  for (const { ref, sha } of refs) {
    const known = await git.run(cwd, 'rev-parse', '--verify', '--quiet', `${sha}^{commit}`);
    if (known.exitCode !== 0) {
      throw new IsolateCatastrophicError(ref, 'ref does not point to a commit');
    }
    const merge = await git.run(cwd, 'merge', '-m', `pleach: land ${ref}`, sha);
    if (merge.exitCode === 0) continue;
    const files = await unmergedPaths(git, cwd);
    await git.run(cwd, 'merge', '--abort');
    // Refused without a conflict: most often a merge commit's hook (commit-msg,
    // pre-merge-commit) said no, which is the repository's own gate (D21). git's
    // output names the cause either way (D28).
    if (files.length === 0) throw new LandMergeRefusedError(ref, merge.output);
    conflicts.push({ ref, files });
  }
  // What the gates are about to judge, and the only commit that may land: one a
  // gate adds to the stack was judged by nothing (D67).
  const sha = await git.must(cwd, 'rev-parse', 'HEAD');
  if (conflicts.length > 0) throw new LandConflictError(conflicts, sha);
  return sha;
}
