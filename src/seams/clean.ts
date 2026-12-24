// The aftermath sweeps (D12): a killed conductor leaves a registered worktree
// and a lock file behind. Locks self-heal on the next run (stale takeover);
// these sweeps let `pleach clean` heal them on demand — deterministically,
// touching ONLY what pleach provably owns. Worker sessions are reaped by the
// face through the runner's `reap` (issue #115), not here. Which quarantine
// branches may go is core/quarantine.ts's to say (D75); this seam lists them and
// removes the ones it is given.
import { readdir, realpath, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { QuarantineBranch } from '../core/quarantine.ts';
import type { ExecFn } from '../loop/deps.ts';
import { gitWith } from './git.ts';
import { resolveCommonGitDir, resolveGitDir } from './gitdir.ts';
import { isAlive, readPid } from './pid-file.ts';
import { worktreeHomeFor } from './worktree-home.ts';

// <git-dir>/pleach-<12 hex>.lock and its landing twin `.lock.land` (D18) —
// dead holder → unlink; live holder → reported, never touched (a live lock
// means a run or a landing may be in flight). The drain marker `.lock.stop`
// is not a lock: it holds no pid, and sweeping it would silently cancel an
// operator's stop. The worker slots and wait files (D79) go by the same rule.
// `dryRun` classifies and reports the same paths, unlinking
// nothing — the face's `--dry-run` lists without changing.
export async function sweepStaleLocks(
  repoRoot: string,
  opts: { dryRun?: boolean } = {},
): Promise<{ removed: string[]; live: string[] }> {
  const gitDir = resolveGitDir(repoRoot);
  const commonDir = resolveCommonGitDir(repoRoot);
  const removed: string[] = [];
  const live: string[] = [];
  // Total: a non-repo (no git dir) simply has nothing to sweep.
  const named = async (dir: string, pattern: RegExp) =>
    (await readdir(dir).catch(() => [] as string[]))
      .filter((name) => pattern.test(name))
      .map((name) => join(dir, name));
  const paths = [
    ...(await named(gitDir, /^pleach-[0-9a-f]{12}\.lock(\.land)?$/)),
    ...(await named(commonDir, /^pleach-slot-.+\.lock$/)),
  ];
  for (const path of paths) {
    const pid = await readPid(path);
    if (pid !== null && isAlive(pid)) {
      live.push(path);
      continue;
    }
    removed.push(path);
  }
  if (!opts.dryRun) {
    for (const path of removed) await unlink(path);
  }
  return { removed: removed.sort(), live: live.sort() };
}

// Worktrees pleach owns: under the per-repo worktree home (issue #174 — the
// current home, outside `.git/`), under <git-dir>/pleach/worktrees/ (the home
// it moved away from), or the legacy mkdtemp shape <os-tmpdir>/pleach-*/wt —
// ANCHORED to the OS temp dir, because a bare /pleach-*/wt suffix would also
// match a human's checkout that happens to live in a directory named
// pleach-something. Removal goes through git (never a bare rm of a checkout);
// the mkdtemp base dir — provably pleach-created by the same match — is
// cleared after. Ends with a prune so entries whose directories vanished (the
// temp reaper) clear too.
// The ownership decision, pure: any own-base prefix, or the legacy mkdtemp
// shape ANCHORED under the OS temp dir. Exported for its unit tests — this
// predicate is the only thing standing between the sweep and a human's
// checkout that happens to live in a directory named pleach-something.
export function ownsWorktree(path: string, ownBases: readonly string[], tmpBase: string): boolean {
  if (ownBases.some((base) => path.startsWith(base))) return true;
  return path.startsWith(tmpBase) && /\/pleach-[^/]+\/wt$/.test(path);
}

export async function sweepOrphanWorktrees(
  exec: ExecFn,
  repoRoot: string,
  opts: { dryRun?: boolean } = {},
): Promise<string[]> {
  // git lists canonical paths (macOS: /private/var/…); canonicalize our side
  // too or the ownership prefix never matches under /var → /private/var.
  const rootReal = await realpath(repoRoot).catch(() => repoRoot);
  // The new per-repo home (outside `.git/`, issue #174) and the old git-dir
  // home both count as pleach's own — a sweep keeps healing leftovers from
  // earlier versions. git lists canonical paths (macOS: /private/var/… for a
  // home that `os.tmpdir()` names /var/…), so the new home is canonicalised the
  // same way before it becomes an ownership prefix.
  const newHomeRaw = await worktreeHomeFor(repoRoot);
  const newHome = await realpath(newHomeRaw).catch(() => newHomeRaw);
  const ownBases = [newHome, join(resolveGitDir(rootReal), 'pleach', 'worktrees')];
  const tmpReal = await realpath(tmpdir()).catch(() => tmpdir());
  const list = await exec(['git', '-C', repoRoot, 'worktree', 'list', '--porcelain'], {
    cwd: repoRoot,
  });
  const paths = list.output
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => l.slice('worktree '.length));

  const removed: string[] = [];
  for (const p of paths) {
    if (!ownsWorktree(p, ownBases, tmpReal)) continue;
    // dryRun lists the owned worktrees without removing them (issue #115's
    // `--dry-run`); the real sweep goes through git, never a bare rm.
    if (opts.dryRun) {
      removed.push(p);
      continue;
    }
    const r = await exec(['git', '-C', repoRoot, 'worktree', 'remove', '--force', p], {
      cwd: repoRoot,
    });
    if (r.exitCode === 0) {
      removed.push(p);
      await rm(dirname(p), { recursive: true, force: true });
    }
  }
  if (!opts.dryRun) {
    await exec(['git', '-C', repoRoot, 'worktree', 'prune'], { cwd: repoRoot });
    // The per-repo directory the sweep emptied is removed, so an empty home
    // does not accumulate one dir per retired repository.
    if ((await readdir(newHome).catch(() => [] as string[])).length === 0) {
      await rm(newHome, { recursive: true, force: true });
    }
  }
  return removed.sort();
}

// Every quarantine branch, with the message its tip carries.
export async function listQuarantines(exec: ExecFn, repoRoot: string): Promise<QuarantineBranch[]> {
  const format = ['refname:short', 'objectname', 'worktreepath', 'contents']
    .map((field) => `%(${field})`)
    .join('%00');
  const git = gitWith(exec);
  const args = ['for-each-ref', `--format=${format}%00%01`, 'refs/heads/quarantine/'];
  const list = await git.must(repoRoot, ...args);
  return list
    .split('\x01')
    .map((record) => record.trimStart().split('\0'))
    .filter((fields) => fields.length > 1)
    .map(([branch = '', sha = '', openAt = '', message = '']) => ({
      branch,
      sha,
      message,
      ...(openAt !== '' ? { openAt } : {}),
    }));
}

// Remove `branch` if it is still at `sha`. The repository's own hooks run, and one
// that refuses is an answer: what git said, or undefined once the branch is gone.
export async function removeBranch(
  exec: ExecFn,
  repoRoot: string,
  { branch, sha }: { branch: string; sha: string },
): Promise<string | undefined> {
  const r = await gitWith(exec).run(repoRoot, 'update-ref', '-d', `refs/heads/${branch}`, sha);
  return r.exitCode === 0 ? undefined : r.output.trim();
}
