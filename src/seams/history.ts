import type { History } from '../loop/deps.ts';
import { type Git, gitFailed, PLAIN_DIFF } from './git.ts';

// What the repository's history already says. Nothing here writes.

export function historyWith(git: Git): History {
  // stdout of a question whose "no" is a non-zero exit: a ref that resolves to
  // nothing is an answer.
  async function asked(cwd: string, ...args: string[]): Promise<string | null> {
    const r = await git.run(cwd, ...args);
    return r.exitCode === 0 ? r.stdout : null;
  }

  // Every `<patch-id> <sha>` pair of a `git log -p` listing. The id ignores
  // line numbers, so a change keeps it through a rebase; a commit with no diff
  // (a merge, an empty commit) has none.
  async function patchIds(cwd: string, patches: string): Promise<{ id: string; sha: string }[]> {
    const r = await git.feed(cwd, patches, 'patch-id', '--stable');
    if (r.exitCode !== 0) throw gitFailed('git patch-id', cwd, r);
    return lines(r.stdout).map((line) => {
      const [id = '', sha = ''] = line.split(' ');
      return { id, sha };
    });
  }

  const commitMessageOf: History['commitMessageOf'] = (cwd, ref) =>
    asked(cwd, 'show', '-s', '--format=%B', `${ref}^{commit}`);

  return {
    commitMessageOf,

    async refSha(cwd, ref) {
      const sha = await asked(cwd, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`);
      return sha?.trim() || null;
    },

    // `--format=` drops the header, so what is left is the file list and its
    // totals. A commit that changed nothing has none to show.
    async commitStat(cwd, ref) {
      const stat = await asked(cwd, 'show', '--stat', '--format=', `${ref}^{commit}`);
      return stat?.trim() || null;
    },

    async commitTime(cwd, ref) {
      const epoch = Number(await asked(cwd, 'show', '-s', '--format=%ct', `${ref}^{commit}`));
      return Number.isFinite(epoch) && epoch > 0 ? epoch : null;
    },

    // Exit 0 is "is" and 1 "is not". Anything else is git failing, on a sha the
    // branch left unreachable or a broken repository: a resume must not stand on
    // a tip it cannot prove descends from what the close recorded (D17).
    async isAncestor(cwd, ancestor, descendant) {
      const r = await git.run(cwd, 'merge-base', '--is-ancestor', ancestor, descendant);
      return r.exitCode === 0;
    },

    async mergeBase(cwd, a, b) {
      return (await asked(cwd, 'merge-base', a, b))?.trim() ?? null;
    },

    async commitPatchId(cwd, ref) {
      const only = ['-1', '-p', '--format=%H', ...PLAIN_DIFF];
      const patch = await asked(cwd, 'log', ...only, `${ref}^{commit}`);
      if (patch === null) return null;
      return (await patchIds(cwd, patch))[0]?.id ?? null;
    },

    // The landed-history search (issue #105), in one pass. A git failure is an
    // error here: read as "no match", it would report landed work as orphaned.
    async commitsByPatchId(cwd, patchId, sinceEpoch) {
      const range = [`--since=@${sinceEpoch}`, '-p', '--format=%H', ...PLAIN_DIFF, 'HEAD'];
      const log = await git.run(cwd, 'log', ...range);
      if (log.exitCode !== 0) throw gitFailed('git log -p', cwd, log);
      const carriers: { sha: string; message: string }[] = [];
      for (const { id, sha } of await patchIds(cwd, log.stdout)) {
        if (id !== patchId) continue;
        const message = await commitMessageOf(cwd, sha);
        if (message !== null) carriers.push({ sha, message });
      }
      return carriers;
    },

    async localOnlyFacts(repoRoot) {
      const format = '--format=%(refname:short) %(objectname)';
      const listed = lines(await git.must(repoRoot, 'for-each-ref', format, 'refs/heads/node/'));
      const nodeBranches = listed.map((line) => {
        const [name = '', sha = ''] = line.split(' ');
        return { name, sha };
      });
      // Only what no remote holds, so its size is the unpushed work and never
      // the repository's history. One push of a chain's newest node secures
      // every earlier one, exactly as git sees it.
      const tips = [...new Set(nodeBranches.map((branch) => branch.sha))];
      const unpushed =
        tips.length === 0
          ? ''
          : await git.must(repoRoot, 'rev-list', ...tips, '--not', '--remotes');
      return {
        nodeBranches,
        notOnRemote: new Set(lines(unpushed)),
        remotes: lines(await git.must(repoRoot, 'remote')).length,
      };
    },

    async branchUpstream(repoRoot, branch) {
      const name = await asked(repoRoot, 'rev-parse', '--abbrev-ref', `${branch}@{upstream}`);
      if (name === null) return { upstream: null, ahead: 0 };
      const upstream = name.trim();
      const ahead = await git.must(repoRoot, 'rev-list', '--count', `${upstream}..${branch}`);
      return { upstream, ahead: Number(ahead) };
    },
  };
}

function lines(text: string): string[] {
  return text.split('\n').filter((line) => line !== '');
}
