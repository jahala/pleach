/**
 * E2E: named casts in the config (issue #146).
 *
 * `pleach validate` resolves the config's casts + the runner's providers, so a
 * plan naming a cast is accepted and a typo is refused with the known names —
 * before any spawn. The config imports pleach's own adapters by absolute
 * specifier (the config-relative.test.ts pattern), so no `bun add` is needed
 * and no umbel binary or network is touched: validate never spawns a worker.
 */
import { expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRepo } from '../support/git-repo.ts';

const MAIN = join(import.meta.dir, '../../src/main.ts');
const SRC = join(import.meta.dir, '../../src');

const CONFIG_BODY = `import { umbelRunner } from '${SRC}/adapters/umbel.ts';
import { gitLedger } from '${SRC}/adapters/git.ts';

export default {
  runner: umbelRunner({ bin: 'umbel' }),
  ledger: gitLedger({ repo: '.' }),
  casts: {
    deepseek: {
      provider: 'claude',
      model: 'deepseek-chat',
      env: {
        ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
        ANTHROPIC_AUTH_TOKEN: { fromEnv: 'DEEPSEEK_API_KEY' },
        ANTHROPIC_MODEL: 'deepseek-chat',
      },
    },
    opus: { provider: 'claude', model: 'claude-opus-4-5' },
  },
};
`;

function planBody(provider: string): string {
  return JSON.stringify({
    goal: 'named casts',
    source: 'e2e-casts',
    nodes: [{ id: 'n1', worker: { provider }, work: { prompt: 'build it' } }],
  });
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function validate(
  repo: string,
  provider: string,
  flags = ['--config', 'pleach.config.ts'],
): Promise<RunResult> {
  await writeFile(join(repo, 'plan.json'), planBody(provider));
  const proc = Bun.spawn(['bun', MAIN, 'validate', 'plan.json', ...flags], {
    cwd: repo,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: process.env,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code: code ?? 1, stdout, stderr };
}

test('pleach validate accepts a plan naming a declared cast and refuses a typo', async () => {
  const { path: repo, cleanup } = await createRepo();
  try {
    await writeFile(join(repo, 'pleach.config.ts'), CONFIG_BODY);

    const good = await validate(repo, 'deepseek');
    expect(good.stderr).not.toContain('Cannot find module');
    expect(good.code).toBe(0);
    expect(JSON.parse(good.stdout.trim()).valid).toBe(true);

    const bad = await validate(repo, 'cluade');
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain('cluade');
    expect(bad.stderr).toContain('deepseek');
    expect(bad.stderr).toContain('claude');
  } finally {
    await cleanup();
  }
}, 60_000);

// D73 (issue #156): the refusal read as if the plan were wrong, when the config
// that defines the provider had not been read.
test('a refused provider says which config was read, or how to name one', async () => {
  const { path: repo, cleanup } = await createRepo();
  try {
    const none = await validate(repo, 'deepseek', []);
    expect(none.code).toBe(2);
    expect(none.stderr).toContain('no pleach config was read');
    expect(none.stderr).toContain('--config');

    await writeFile(join(repo, 'pleach.config.ts'), CONFIG_BODY);
    const read = await validate(repo, 'cluade', []);
    expect(read.code).toBe(2);
    expect(read.stderr).toContain('pleach.config.ts');
  } finally {
    await cleanup();
  }
}, 60_000);

// ledger: D36 — a cast's missing variable is refused before the run, not at a
// node's spawn after its setup has already run (fail before spend, D19).
test('pleach run refuses, before anything runs, a plan whose cast needs an unset variable', async () => {
  const { path: repo, cleanup } = await createRepo();
  try {
    await writeFile(join(repo, 'pleach.config.ts'), CONFIG_BODY);
    await writeFile(join(repo, 'plan.json'), planBody('deepseek'));
    const env = { ...process.env };
    delete env.DEEPSEEK_API_KEY;
    const proc = Bun.spawn(
      ['bun', MAIN, 'run', '--no-redact', 'plan.json', '--config', 'pleach.config.ts'],
      {
        cwd: repo,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        env,
      },
    );
    const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    expect(code).toBe(2);
    expect(stderr).toContain('deepseek');
    expect(stderr).toContain('DEEPSEEK_API_KEY');
    expect(await Bun.file(join(repo, '.git', 'pleach', 'journal.jsonl')).exists()).toBe(false);
  } finally {
    await cleanup();
  }
}, 60_000);
