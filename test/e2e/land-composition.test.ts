/**
 * E2E: nodes that pass alone and fail together are rebuilt, never merged by hand
 * (issue #176, ledger D77).
 *
 * A caller and the module it calls are built apart, and each passes its own
 * check. Together the caller's check is red, though git merges them cleanly. The
 * landing pins the node that brought the red; the next run rebuilds it on the
 * other's work, told what the check printed; and the caller's check, which is
 * not the rebuilt node's own, decides whether it worked. Real CLI, real git, a
 * scripted runner (test/fixtures/land-composition-scripted.config.ts).
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRepo, gitIn } from '../support/git-repo.ts';

const MAIN = join(import.meta.dir, '../../src/main.ts');
const CONFIG = join(import.meta.dir, '../fixtures/land-composition-scripted.config.ts');

const CALLER_CHECK = `import { existsSync, readFileSync } from 'node:fs';
const read = (f) => readFileSync(f, 'utf8').trim();
if (existsSync('module.txt') && read('caller.txt') !== read('module.txt')) {
  console.log(\`the caller passes \${read('caller.txt')}, the module takes \${read('module.txt')}\`);
  process.exit(1);
}
`;

const PLAN = {
  goal: 'a caller and its module, built apart',
  source: 'e2e-land-composition',
  nodes: [
    {
      id: 'caller',
      work: { prompt: 'write caller.txt with 1' },
      accept: { smoke: 'bun check-caller.mjs' },
    },
    {
      id: 'module',
      work: { prompt: 'write module.txt with 2' },
      accept: { smoke: 'test -f module.txt' },
    },
  ],
};

let repo = '';
let cleanup: () => Promise<void> = () => Promise.resolve();

beforeEach(async () => {
  ({ path: repo, cleanup } = await createRepo());
  await writeFile(join(repo, 'check-caller.mjs'), CALLER_CHECK);
  await gitIn(repo, 'add', 'check-caller.mjs');
  await gitIn(repo, 'commit', '-m', 'the check the caller answers to');
});

afterEach(async () => {
  await cleanup();
});

async function pleach(verb: string, planPath: string) {
  const args = [verb, '--no-redact', planPath, '--config', CONFIG, '--repo-root', repo];
  const proc = Bun.spawn(['bun', MAIN, ...args], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: process.env,
    cwd: repo,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

async function journalLines(): Promise<Record<string, unknown>[]> {
  const raw = await readFile(join(repo, '.git', 'pleach', 'journal.jsonl'), 'utf8');
  return raw
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test('a red composition is pinned, rebuilt on the other work, judged by its check, and lands', async () => {
  const planPath = join(repo, 'plan.json');
  await writeFile(planPath, JSON.stringify(PLAN));
  const before = await gitIn(repo, 'rev-parse', 'HEAD');

  expect((await pleach('run', planPath)).code).toBe(0);

  const refused = await pleach('land', planPath);
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain('the caller passes 1, the module takes 2');
  expect(refused.stderr).toContain('pleach run');
  expect(await gitIn(repo, 'rev-parse', 'HEAD')).toBe(before);
  const culprits = (await journalLines()).filter((e) => e.event === 'land-culprit');
  expect(culprits.map((c) => c.node)).toEqual(['module']);
  const stackSha = culprits[0]?.stackSha as string;
  // The pin is the caller's work on the branch, without the module's.
  expect(await gitIn(repo, 'rev-parse', 'refs/pleach/rebuild/module')).toBe(stackSha);
  expect(await gitIn(repo, 'ls-tree', '--name-only', stackSha)).toBe(
    'caller.txt\ncheck-caller.mjs\ninit.txt',
  );

  const rebuilt = await pleach('run', planPath);
  expect(rebuilt.code).toBe(0);
  expect(JSON.parse(rebuilt.stdout.trim()).closed).toEqual(['module']);
  const lines = await journalLines();
  expect(lines.find((e) => e.event === 'land-rebuild')).toMatchObject({
    node: 'module',
    onto: stackSha,
    command: 'bun check-caller.mjs',
  });
  expect(lines.find((e) => e.event === 'gate-end' && e.gate === 'composition')).toMatchObject({
    node: 'module',
    exitCode: 0,
  });

  const landed = await pleach('land', planPath);
  expect(landed.code).toBe(0);
  expect(await gitIn(repo, 'show', 'HEAD:caller.txt')).toBe('2');
  expect(await gitIn(repo, 'show', 'HEAD:module.txt')).toBe('2');
  expect(await gitIn(repo, 'for-each-ref', 'refs/pleach/rebuild')).toBe('');
});
