import { CommitAlteredError } from '../core/errors.ts';
import type { Commits } from '../loop/deps.ts';
import { type Git, gitFailed, NO_HOOKS } from './git.ts';
import type { Worktrees } from './worktrees.ts';

// What pleach writes into the repository's history: commits, branches and refs.

export function commitsWith(git: Git, worktrees: Worktrees): Commits {
  // Commit what is staged and refuse a commit whose tree is not the staged one
  // (D24). The repository's hooks run inside `git commit` (D21) and may change
  // the index there; bytes no gate judged must never be committed as judged.
  // On a difference HEAD goes back to its parent (no hook runs on that, as for
  // the snapshot) and the index keeps what the hook did, for the quarantine.
  async function commitJudged(cwd: string, ...args: string[]): Promise<string> {
    const parent = await git.must(cwd, 'rev-parse', 'HEAD');
    const judged = await git.must(cwd, 'write-tree');
    await git.must(cwd, 'commit', ...args);
    const committed = await git.must(cwd, 'rev-parse', 'HEAD^{tree}');
    if (committed !== judged) {
      const changed = await git.must(cwd, 'diff-tree', '-r', '--name-status', judged, committed);
      await backTo(cwd, parent);
      throw new CommitAlteredError(changed);
    }
    return git.must(cwd, 'rev-parse', 'HEAD');
  }

  const backTo = (cwd: string, parent: string) =>
    git.must(cwd, ...NO_HOOKS, 'update-ref', '--no-deref', 'HEAD', parent);

  // The phase seal (D13): a commit on the worktree's detached HEAD. No branch
  // move — `node/<id>` is published at settle only, so the close commits on top
  // of this one and the history reads base → red → verified. No --allow-empty
  // either: an empty seal would claim a red state that changed nothing.
  async function commit(cwd: string, message: string): Promise<{ sha: string }> {
    return { sha: await commitJudged(cwd, '-m', message) };
  }

  async function commitBranch(
    cwd: string,
    branch: string,
    message: string,
  ): Promise<{ sha: string }> {
    // --allow-empty because a verified command-node may legitimately change nothing
    // (ledger B2 — loop calls this BEFORE emitVerdict)
    const parent = await git.must(cwd, 'rev-parse', 'HEAD');
    const sha = await commitJudged(cwd, '--allow-empty', '-m', message);
    try {
      await worktrees.moveBranch(cwd, branch, sha);
    } catch (err) {
      // Not published, so not committed either: the work is uncommitted again,
      // where the quarantine looks for it (D82).
      await backTo(cwd, parent);
      throw err;
    }
    return { sha };
  }

  // The quarantine (D21): what is staged, kept on `branch` by plumbing alone.
  // A repository's hooks gate what it publishes, never whether pleach keeps the
  // evidence of what failed. write-tree and commit-tree run no hook; moving the
  // branch runs reference-transaction, which can abort it, so that runs with the
  // hooks path pointed at nothing. The detached HEAD stays where it is.
  async function snapshot(cwd: string, branch: string, message: string): Promise<{ sha: string }> {
    const tree = await git.must(cwd, 'write-tree');
    const sha = await git.must(cwd, 'commit-tree', tree, '-p', 'HEAD', '-m', message);
    await worktrees.moveBranch(cwd, branch, sha, NO_HOOKS);
    return { sha };
  }

  async function setRef(cwd: string, ref: string, sha: string): Promise<void> {
    await git.must(cwd, ...NO_HOOKS, 'update-ref', ref, sha);
  }

  async function deleteRef(cwd: string, ref: string): Promise<void> {
    const r = await git.run(cwd, ...NO_HOOKS, 'update-ref', '-d', ref);
    // The pin is consumed exactly once; a ref that is already gone is an answer.
    if (r.exitCode !== 0 && !/unable to resolve|does not exist|not exist/i.test(r.output)) {
      throw gitFailed('git update-ref -d', cwd, r);
    }
  }

  return { commit, commitBranch, snapshot, setRef, deleteRef };
}
