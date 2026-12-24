// D75 (issue #179): a failed node's tree is kept on quarantine/<id>, and nothing
// in pleach ever let go of one. `pleach clean --quarantine` removes a branch once
// a later close of the node holds its place, and only a branch pleach wrote and
// nobody has touched since.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRepo, gitIn } from '../support/git-repo.ts';

const MAIN = join(import.meta.dir, '../../src/main.ts');
const PLAN = {
  // Every node writes a file. All but `red` pass once the repository holds `fixed`.
  goal: 'one node closes on the second run, one never does',
  source: 'e2e-clean-quarantine',
  nodes: ['done', 'moved', 'open', 'held', 'red'].map((id) => ({
    id,
    work: { command: `touch ${id}.txt` },
    accept: { smoke: id === 'red' ? 'test -f never' : 'test -f fixed' },
    policy: { maxAttempts: 1 },
  })),
};

let repo = '';
let elsewhere = '';
let cleanup: () => Promise<void> = () => Promise.resolve();

beforeEach(async () => {
  ({ path: repo, cleanup } = await createRepo());
  elsewhere = await mkdtemp(join(tmpdir(), 'clean-quarantine-'));
  await writeFile(join(elsewhere, 'plan.json'), JSON.stringify(PLAN));
});
afterEach(async () => {
  await rm(elsewhere, { recursive: true, force: true });
  await cleanup();
});

async function pleach(...args: string[]): Promise<{ code: number; stdout: string }> {
  const proc = Bun.spawn(['bun', MAIN, ...args, '--repo-root', repo], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'ignore',
    env: process.env,
  });
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return { code, stdout };
}

const run = () => pleach('run', join(elsewhere, 'plan.json'), '--no-redact', '--fresh');
const branches = async () =>
  (await gitIn(repo, 'branch', '--list', 'quarantine/*', '--format=%(refname:short)')).split('\n');

test('clean --quarantine drops the superseded branches and keeps every other', async () => {
  expect((await run()).code).toBe(1);
  const kept = await gitIn(repo, 'rev-parse', 'quarantine/done');

  // Somebody amended one, another is open in a worktree, a third was pointed away.
  const words = await gitIn(repo, 'log', '-1', '--format=%B', 'quarantine/moved');
  const tree = 'quarantine/moved^{tree}';
  const onTop = await gitIn(repo, 'commit-tree', tree, '-p', 'quarantine/moved', '-m', words);
  await gitIn(repo, 'branch', '-f', 'quarantine/moved', onTop);
  await gitIn(repo, 'worktree', 'add', join(elsewhere, 'look'), 'quarantine/open');
  await gitIn(repo, 'branch', 'quarantine/held', '-f', 'HEAD');
  await gitIn(repo, 'branch', 'quarantine/by-hand', 'HEAD');

  await writeFile(join(repo, 'fixed'), '');
  await gitIn(repo, 'add', 'fixed');
  await gitIn(repo, 'commit', '-m', 'the missing file');
  await run();
  const before = await branches();

  // Without the flag nothing is said or done about them.
  expect((await pleach('clean')).stdout).toBe('nothing to clean\n');

  const dry = await pleach('clean', '--quarantine', '--dry-run');
  expect(dry.stdout).toContain(`would remove quarantine/done (${kept.slice(0, 7)})`);
  expect(await branches()).toEqual(before);

  const real = await pleach('clean', '--quarantine');
  expect(real.code).toBe(0);
  expect(real.stdout).toContain(`removed quarantine/done (${kept.slice(0, 7)})`);
  for (const branch of ['moved', 'open', 'held', 'by-hand', 'red']) {
    expect(real.stdout).toContain(`kept quarantine/${branch}: `);
  }
  expect(await branches()).toEqual(before.filter((branch) => branch !== 'quarantine/done'));

  // The record stays: what was removed, and the receipt of the close it kept.
  const journal = await readFile(join(repo, '.git', 'pleach', 'journal.jsonl'), 'utf8');
  const removed = journal
    .split('\n')
    .filter((line) => line.includes('"quarantine-removed"'))
    .map((line) => JSON.parse(line));
  expect(removed).toMatchObject([{ node: 'done', branch: 'quarantine/done', sha: kept }]);
  expect(await gitIn(repo, 'cat-file', '-t', kept)).toBe('commit');
}, 60_000);
