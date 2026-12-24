// D72 (issue #87): between two releases the version says nothing about which code
// ran, so a build is named by its commit as well, and only when that is known.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { exec } from '../../src/seams/exec.ts';
import { sourceCommit } from '../../src/seams/source-commit.ts';
import { createRepo, gitIn } from '../support/git-repo.ts';

let repo = '';
let cleanup: () => Promise<void> = () => Promise.resolve();
beforeEach(async () => {
  ({ path: repo, cleanup } = await createRepo());
});
afterEach(() => cleanup());

test('a checkout is named by its commit, and marked once its source is edited', async () => {
  const sha = await gitIn(repo, 'rev-parse', '--short', 'HEAD');
  expect(await sourceCommit(exec, repo)).toBe(sha);
  // Something beside the source, a plan say, does not change what runs.
  await writeFile(join(repo, 'plan.json'), '{}');
  expect(await sourceCommit(exec, repo)).toBe(sha);
  await mkdir(join(repo, 'src'));
  await writeFile(join(repo, 'src', 'main.ts'), '// edited\n');
  expect(await sourceCommit(exec, repo)).toBe(`${sha}.dirty`);
});

test("a copy installed inside another repository never takes that one's commit", async () => {
  const installed = join(repo, 'node_modules', 'pleach');
  await mkdir(installed, { recursive: true });
  expect(await sourceCommit(exec, installed)).toBeNull();
});
