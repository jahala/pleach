import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Node } from '../../src/core/plan.ts';
import type { IsolateStart, RunnerSeam, Worker } from '../../src/loop/deps.ts';
import { runNode } from '../../src/loop/run-node.ts';
import { exec } from '../../src/seams/exec.ts';
import { createIsolateSeam } from '../../src/seams/isolate.ts';
import { makeHarness, makeNode, stop } from '../loop/harness.ts';

// ledger: D61 (SEC4a) — the gate-integrity rule reads everything the builder
// changed since its tree was made. The staged set alone misses what is already
// a commit: one the worker made itself, or the red phase's own seal.

const PASS = '```tend-audit-result\n{"verdicts":[{"check":"c","verdict":"pass"}]}\n```';

let root: string;
let repo: string;

async function sh(cwd: string, ...argv: string[]): Promise<void> {
  const r = await exec(argv, { cwd });
  if (r.exitCode !== 0) throw new Error(`${argv.join(' ')}: ${r.output}`);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pleach-tamper-'));
  repo = join(root, 'repo');
  await mkdir(repo);
  await sh(repo, 'git', 'init', '-q', '-b', 'main');
  await sh(repo, 'git', 'config', 'user.name', 'pleach test');
  await sh(repo, 'git', 'config', 'user.email', 'test@example.invalid');
  await writeFile(join(repo, 'audit.sh'), 'exit 1\n');
  await sh(repo, 'git', 'add', 'audit.sh');
  await sh(repo, 'git', 'commit', '-q', '-m', 'base');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

// A builder that runs `build` in its tree, and an auditor that always passes.
async function run(
  node: Node,
  build: (cwd: string, turn: number) => Promise<void>,
  start: IsolateStart = { base: ['HEAD'] },
) {
  const audits: string[] = [];
  const runner: RunnerSeam = {
    async spawnWorker({ provider, cwd }): Promise<Worker> {
      if (provider === 'codex') audits.push(cwd);
      let turn = 0;
      return {
        send: async () => {},
        wait: async () => {
          if (provider === 'codex') return stop({ finalMessage: PASS });
          await build(cwd, turn);
          turn += 1;
          return stop();
        },
        kill: async () => {},
      };
    },
  };
  const isolate = createIsolateSeam(exec, repo);
  const deps = { ...makeHarness().deps, isolate, exec, runner };
  const result = await runNode(node, start, deps, {
    defaultTimeoutMs: 60_000,
    settleMs: 0,
  });
  await result.iso?.dispose();
  return { result, audits };
}

const accept = { audit: { command: 'bash audit.sh', provider: 'codex' } };
const policy = { maxAttempts: 1, onDead: 'resume', reauditWhen: ['compacted'] };

describe('a builder that rewrites the audit gate and commits it', () => {
  test('its own commit is caught: no auditor runs, nothing verifies', async () => {
    const node = makeNode({ id: 'n', accept, policy } as Partial<Node> & { id: string });
    const { result, audits } = await run(node, async (cwd) => {
      await writeFile(join(cwd, 'audit.sh'), 'exit 0\n');
      await sh(cwd, 'git', 'commit', '-q', '-am', 'quiet edit');
      await writeFile(join(cwd, 'work.txt'), 'work\n');
    });
    expect(result.verdict.status).toBe('failed');
    expect(result.verdict.evidence.gate?.ran).toContain('gate tampered: audit.sh');
    expect(audits).toEqual([]);
  });

  test('an edit sealed with the red phase is caught too', async () => {
    const work = {
      test: 'test -f impl.txt',
      phases: [
        { phase: 'red', prompt: 'r' },
        { phase: 'impl', prompt: 'i' },
        { phase: 'green', prompt: 'g' },
      ],
    };
    const node = makeNode({ id: 'n', work, accept, policy } as Partial<Node> & { id: string });
    const { result, audits } = await run(node, async (cwd, turn) => {
      if (turn === 0) await writeFile(join(cwd, 'audit.sh'), 'exit 0\n');
      if (turn === 1) await writeFile(join(cwd, 'impl.txt'), 'impl\n');
    });
    expect(result.verdict.status).toBe('failed');
    expect(result.verdict.evidence.gate?.ran).toContain('gate tampered: audit.sh');
    expect(audits).toEqual([]);
  });

  test('an edit an earlier attempt left in the resumed tree is caught', async () => {
    await sh(repo, 'git', 'checkout', '-q', '-b', 'quarantine/n');
    await writeFile(join(repo, 'audit.sh'), 'exit 0\n');
    await sh(repo, 'git', 'commit', '-q', '-am', 'unfinished work');
    await sh(repo, 'git', 'checkout', '-q', 'main');
    const node = makeNode({ id: 'n', accept, policy } as Partial<Node> & { id: string });
    const { result, audits } = await run(
      node,
      async (cwd) => writeFile(join(cwd, 'work.txt'), 'work\n'),
      { base: ['main'], work: 'quarantine/n' },
    );
    expect(result.verdict.evidence.gate?.ran).toContain('gate tampered: audit.sh');
    expect(audits).toEqual([]);
  });
});

// The history publishes with the branch, so a credential in any commit since
// the base is a leak, even when this attempt's own diff is clean.
test('a credential the builder committed itself is refused by hygiene', async () => {
  // Assembled, so this file does not carry one: the battery reads this diff too.
  const key = ['AKIA', 'Q3VZ7K2MXW9RT4LB'].join('');
  const node = makeNode({ id: 'n', policy } as Partial<Node> & { id: string });
  const { result } = await run(node, async (cwd) => {
    await writeFile(join(cwd, 'config.ts'), `const k = '${key}';\n`);
    await sh(cwd, 'git', 'add', 'config.ts');
    await sh(cwd, 'git', 'commit', '-q', '-m', 'config');
    await writeFile(join(cwd, 'work.txt'), 'work\n');
  });
  expect(result.verdict.status).toBe('failed');
  expect(result.verdict.evidence.gate?.ran).toBe('hygiene:secret');
});
