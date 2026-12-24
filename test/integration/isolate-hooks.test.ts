// ledger: D66 — the merges that make a node's tree ran the repository's hooks,
// and a refusal went unread. A conflict's markers are committed on purpose, and
// a hook that refuses markers left them uncommitted; a hook that refuses a
// merge message left a clean dependency merge uncommitted, so the tree's base
// lacked verified work and every gate read that work as the builder's. A hook
// gates what the repository publishes (D21), and these merges are never that.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Node } from '../../src/core/plan.ts';
import type { Isolation } from '../../src/loop/deps.ts';
import { exec } from '../../src/seams/exec.ts';
import { createIsolateSeam } from '../../src/seams/isolate.ts';
import { createRepo, gitIn } from '../support/git-repo.ts';

const NODE = { id: 'x' } as Node;

let repo = '';
let cleanup: () => Promise<void> = () => Promise.resolve();
let made: Isolation | undefined;

async function branchWith(branch: string, file: string, text: string): Promise<void> {
  await gitIn(repo, 'switch', '-q', '-c', branch, 'trunk');
  await writeFile(join(repo, file), text);
  await gitIn(repo, 'add', file);
  await gitIn(repo, 'commit', '-q', '-m', branch);
  await gitIn(repo, 'switch', '-q', 'trunk');
}

async function refuseWith(hook: string): Promise<void> {
  const path = join(repo, '.git', 'hooks', hook);
  await writeFile(path, '#!/bin/sh\necho "refused" >&2\nexit 1\n');
  await chmod(path, 0o755);
}

beforeEach(async () => {
  ({ path: repo, cleanup } = await createRepo());
  await gitIn(repo, 'branch', '-M', 'trunk');
});

afterEach(async () => {
  await made?.dispose();
  made = undefined;
  await cleanup();
});

for (const hook of ['pre-commit', 'commit-msg', 'pre-merge-commit']) {
  test(`${hook} refuses everything: clean dependency merges are in the base all the same`, async () => {
    await branchWith('node/a', 'a.txt', 'a\n');
    await branchWith('node/b', 'b.txt', 'b\n');
    await branchWith('node/c', 'c.txt', 'c\n');
    await refuseWith(hook);

    made = await createIsolateSeam(exec, repo).isolate(NODE, {
      base: ['node/a', 'node/b', 'node/c'],
    });

    expect(made.conflictFiles).toEqual([]);
    const held = await gitIn(made.cwd, 'ls-tree', '--name-only', made.base);
    expect(held.split('\n')).toEqual(['a.txt', 'b.txt', 'c.txt', 'init.txt']);
    expect(await gitIn(made.cwd, 'status', '--porcelain')).toBe('');
  });

  test(`${hook} refuses everything: a conflict is still committed with its markers`, async () => {
    await branchWith('node/a', 'shared.txt', 'from a\n');
    await branchWith('node/b', 'shared.txt', 'from b\n');
    await branchWith('node/c', 'c.txt', 'c\n');
    await refuseWith(hook);

    made = await createIsolateSeam(exec, repo).isolate(NODE, {
      base: ['node/a', 'node/b', 'node/c'],
    });

    expect(made.conflictFiles).toEqual(['shared.txt']);
    expect(await gitIn(made.cwd, 'show', `${made.base}:shared.txt`)).toContain('<<<<<<<');
    expect(await gitIn(made.cwd, 'show', `${made.base}:c.txt`)).toBe('c');
    expect(await gitIn(made.cwd, 'status', '--porcelain')).toBe('');
  });
}
