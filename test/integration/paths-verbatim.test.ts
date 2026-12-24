import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Node } from '../../src/core/plan.ts';
import { exec } from '../../src/seams/exec.ts';
import { createIsolateSeam } from '../../src/seams/isolate.ts';
import { worktreeHomeFor } from '../../src/seams/worktree-home.ts';

// ledger: D60 — git quotes a path holding a space, a quote or a non-ASCII
// letter unless it is asked with -z. A quoted name matches no file, so staging
// dropped it: the gates passed over the worktree that held the file, and the
// verified commit went out without it.
// ledger: D62 — an isolate whose checkout fails leaves nothing behind.

const NAMES = ['plain.txt', 'my file.txt', 'blåbær.txt', 'say "hi".txt', 'dir with space/ø.txt'];

let root: string;
let repo: string;
const node = { id: 'n' } as unknown as Node;

async function git(...args: string[]): Promise<string> {
  const r = await exec(['git', '-C', repo, ...args], { cwd: repo });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.output}`);
  return r.stdout;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pleach-paths-'));
  repo = join(root, 'repo');
  await mkdir(repo);
  await git('init', '-q', '-b', 'main');
  await git('config', 'user.name', 'pleach test');
  await git('config', 'user.email', 'test@example.invalid');
  await writeFile(join(repo, 'base.txt'), 'base\n');
  await git('add', 'base.txt');
  await git('commit', '-q', '-m', 'base');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('paths come back from git as they are on disk', () => {
  test('every file a worker writes reaches the published commit', async () => {
    const seam = createIsolateSeam(exec, repo);
    const iso = await seam.isolate(node, { base: ['HEAD'] });
    try {
      await mkdir(join(iso.cwd, 'dir with space'));
      for (const name of NAMES) await writeFile(join(iso.cwd, name), 'x\n');

      const changed = await seam.changedFiles(iso.cwd);
      expect([...changed].sort()).toEqual([...NAMES].sort());

      await seam.stage(iso.cwd, changed);
      expect([...(await seam.stagedPaths(iso.cwd))].sort()).toEqual([...NAMES].sort());
      expect((await seam.numstatSince(iso.cwd, iso.base)).map((n) => n.file).sort()).toEqual(
        [...NAMES].sort(),
      );

      const { sha } = await seam.commitBranch(iso.cwd, 'node/n', 'close');
      const tree = (await git('ls-tree', '-r', '-z', '--name-only', sha)).split('\0');
      expect(tree.filter((p) => p !== '').sort()).toEqual(['base.txt', ...NAMES].sort());
    } finally {
      await iso.dispose();
    }
  });

  test('a renamed file is reported under its new name, and its old one is gone', async () => {
    const seam = createIsolateSeam(exec, repo);
    const iso = await seam.isolate(node, { base: ['HEAD'] });
    try {
      await exec(['git', 'mv', 'base.txt', 'a -> b.txt'], { cwd: iso.cwd });
      const changed = await seam.changedFiles(iso.cwd);
      expect(changed).toContain('a -> b.txt');
      await seam.stage(iso.cwd, changed);
      const { sha } = await seam.commitBranch(iso.cwd, 'node/n', 'close');
      expect((await git('ls-tree', '-r', '-z', '--name-only', sha)).split('\0')).toEqual([
        'a -> b.txt',
        '',
      ]);
    } finally {
      await iso.dispose();
    }
  });

  test('conflict markers and ignore rules name such files too', async () => {
    const seam = createIsolateSeam(exec, repo);
    const iso = await seam.isolate(node, { base: ['HEAD'] });
    try {
      await writeFile(join(iso.cwd, 'blå bær.txt'), `${'<'.repeat(7)} ours\n`);
      expect(await seam.scanMarkers(iso.cwd)).toEqual(['blå bær.txt']);
      await writeFile(join(iso.cwd, '.gitignore'), '*.log\n');
      expect(await seam.ignored(iso.cwd, ['say "ø".log', 'kept.txt'])).toEqual(['say "ø".log']);
    } finally {
      await iso.dispose();
    }
  });
});

test('a checkout that fails leaves no folder in the worktree home', async () => {
  const seam = createIsolateSeam(exec, repo);
  await expect(seam.isolate(node, { base: ['no-such-ref'] })).rejects.toThrow('no-such-ref');
  expect(await readdir(await worktreeHomeFor(repo))).toEqual([]);
});
