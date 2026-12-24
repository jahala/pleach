/**
 * E2E: two runs of one repository share one cap (issue #178, ledger D79).
 *
 * Two plans run at the same time as two real processes, one from the repository
 * and one from a linked worktree of it. Each node's smoke notes when it starts
 * and ends in one file, and from that the most nodes in flight at once is read.
 * Real CLI, real git, a scripted runner (test/fixtures/worker-slots.config.ts).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRepo, gitIn } from '../support/git-repo.ts';

const MAIN = join(import.meta.dir, '../../src/main.ts');
const CONFIG = join(import.meta.dir, '../fixtures/worker-slots.config.ts');

let repo = '';
let linked = '';
let notes = '';
let cleanup: () => Promise<void> = () => Promise.resolve();

beforeEach(async () => {
  ({ path: repo, cleanup } = await createRepo());
  // Inside the git dir, so the repository's own cleanup takes them along.
  const scratch = join(repo, '.git', 'scratch');
  await mkdir(scratch);
  linked = join(scratch, 'linked');
  notes = join(scratch, 'notes');
  await gitIn(repo, 'worktree', 'add', '--detach', linked);
});

afterEach(async () => {
  await cleanup();
});

async function run(source: string, root: string, ...flags: string[]) {
  const node = (id: string) => ({
    id: `${source}-${id}`,
    work: { prompt: `write ${source}-${id}.txt` },
    accept: { smoke: `bash -c 'echo + >> "${notes}"; sleep 0.3; echo - >> "${notes}"'` },
  });
  const plan = join(repo, '.git', 'scratch', `${source}.json`);
  await writeFile(
    plan,
    JSON.stringify({ goal: 'g', source, maxConcurrency: 3, nodes: ['a', 'b', 'c'].map(node) }),
  );
  const args = ['run', '--no-redact', plan, '--config', CONFIG, '--repo-root', root, ...flags];
  const proc = Bun.spawn(['bun', MAIN, ...args], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: process.env,
    cwd: root,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

async function mostAtOnce(): Promise<{ peak: number; ran: number }> {
  let now = 0;
  let peak = 0;
  let ran = 0;
  for (const note of (await readFile(notes, 'utf8')).trim().split('\n')) {
    now += note === '+' ? 1 : -1;
    ran += note === '+' ? 1 : 0;
    peak = Math.max(peak, now);
  }
  return { peak, ran };
}

const slotFiles = async () =>
  (await readdir(join(repo, '.git'))).filter((name) => name.startsWith('pleach-slot-'));

describe('one cap for every run of a repository (D79)', () => {
  test('the config sets it, and a linked worktree counts too', async () => {
    const [one, two] = await Promise.all([run('one', repo), run('two', linked)]);

    expect([one.code, two.code], `${one.stderr}\n${two.stderr}`).toEqual([0, 0]);
    const { peak, ran } = await mostAtOnce();
    expect(ran).toBe(6);
    expect(peak).toBeLessThanOrEqual(2);
    expect(await slotFiles()).toEqual([]);
  });

  test('the flag wins over the config', async () => {
    const [one, two] = await Promise.all([
      run('one', repo, '--max-workers', '1'),
      run('two', linked, '--max-workers', '1'),
    ]);

    expect([one.code, two.code], `${one.stderr}\n${two.stderr}`).toEqual([0, 0]);
    expect(await mostAtOnce()).toEqual({ peak: 1, ran: 6 });
  });
});
