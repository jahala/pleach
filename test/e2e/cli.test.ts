/**
 * E2E: `pleach run` / `pleach validate` as a real process.
 *
 * The full stack, no mocks: real git repo (a copy of the proof project), real
 * umbel binary driving the fake-claude fixture over tmux, real tend ingester
 * module (missoula source) as the ledger transport. Three nodes: a prompt node
 * (worker turn + smoke), a command node engineered to FAIL ONCE (exercises the
 * retry ladder), and a dependent command node (exercises close→baseRef flow).
 *
 * Gated loudly on the umbel binary + missoula module being present.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRepo, execLocal } from '../support/git-repo.ts';
import { closeUmbelState } from '../support/umbel-state.ts';

const PLEACH_MAIN = join(import.meta.dir, '../../src/main.ts');
const PROOF_PROJECT = join(import.meta.dir, '../../examples/proof/project');
const PROOF_PLAN = join(import.meta.dir, '../../examples/proof/plan.json');
const FAKE_CLAUDE = join(import.meta.dir, '../fixtures/fake-claude.sh');
const UMBEL_BIN = process.env.PLEACH_UMBEL_BIN ?? '';
const TEND_MODULE = process.env.PLEACH_TEND_MODULE ?? '';
const MISSOULA_FILES = TEND_MODULE.replace('bridge/ingester.ts', 'files.js');

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

const fullStack = (await exists(UMBEL_BIN)) && (await exists(TEND_MODULE.replace('.js', '.ts')));

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function pleach(args: string[], env: Record<string, string> = {}): Promise<RunResult> {
  const proc = Bun.spawn(['bun', PLEACH_MAIN, ...args], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, ...env },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code: code ?? 1, stdout, stderr };
}

async function git(repo: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn(['git', '-C', repo, ...args], { stdout: 'pipe', stderr: 'pipe' });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  return out.trim();
}

// ── ungated: validate + usage errors ─────────────────────────────────────────

describe('pleach CLI — validate and usage', () => {
  test('validate on the proof plan: exit 0, topo order ends with the integration node', async () => {
    const r = await pleach(['validate', PROOF_PLAN]);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout.trim()) as { valid: boolean; order: string[] };
    expect(out.valid).toBe(true);
    expect(out.order[out.order.length - 1]).toBe('wordcount');
  });

  test('invalid plan JSON → exit 2', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'pleach-badplan-'));
    try {
      const bad = join(tmp, 'bad.json');
      await writeFile(bad, '{"goal": "x"}'); // missing source/nodes
      const r = await pleach(['validate', bad]);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('pleach:');
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test('unknown verb → exit 2; no args → help + exit 2', async () => {
    const r1 = await pleach(['frobnicate', 'x.json']);
    expect(r1.code).toBe(2);
    const r2 = await pleach([]);
    expect(r2.code).toBe(2);
    expect(r2.stdout).toContain('pleach');
  });

  // ledger: D26 — an unknown verb with no plan path was reported as a missing plan.
  test('unknown verb with no plan path still names the verb as unknown, not the missing plan', async () => {
    const r = await pleach(['frobnicate']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("unknown verb 'frobnicate'");
    expect(r.stderr).not.toContain('plan.json');
  });

  // ledger: D64 — a flag the verb never reads was accepted and dropped, so the
  // operator believed a control was on that did nothing.
  test('a flag the verb does not read is refused, naming the verbs that do', async () => {
    const r = await pleach(['land', PROOF_PLAN, '--fresh']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("land does not take --fresh (it belongs to 'run')");
  });

  test('a landing control on a run that does not land is refused', async () => {
    const r = await pleach(['run', PROOF_PLAN, '--sinks', 'wordcount']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('--sinks shapes a landing: pass --land too');
  });

  test('--only and --sinks together are refused: each names what lands', async () => {
    const both = ['--land', '--only', 'wordcount', '--sinks', 'slugify'];
    const r = await pleach(['run', PROOF_PLAN, ...both]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('--only already names what lands: drop --sinks');
  });

  test('a word the verb has no place for is refused', async () => {
    const r = await pleach(['validate', PROOF_PLAN, 'second.json']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("validate: unexpected argument 'second.json'");
  });
});

// ── full stack ────────────────────────────────────────────────────────────────

describe.skipIf(!fullStack)('pleach run — full stack e2e', () => {
  let repo = '';
  let state = '';
  let jsonl = '';

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'pleach-e2e-repo-'));
    state = await mkdtemp(join(tmpdir(), 'pleach-e2e-state-'));
    jsonl = join(state, 'jsonl');
    await mkdir(jsonl, { recursive: true });

    await cp(PROOF_PROJECT, repo, { recursive: true });
    // The flaky-once command: fails on the first attempt, passes on the retry.
    await writeFile(
      join(repo, 'flaky.sh'),
      '#!/usr/bin/env bash\nif [ -f .sentinel ]; then exit 0; fi\ntouch .sentinel\necho "first attempt fails deliberately" >&2\nexit 1\n',
    );
    await git(repo, 'init', '-q');
    await git(repo, 'config', 'user.email', 'e2e@pleach');
    await git(repo, 'config', 'user.name', 'pleach-e2e');
    await git(repo, 'add', '-A');
    await git(repo, 'commit', '-q', '-m', 'init');

    // Seed the catalog the ingester's readClosed requires (mirrors missoula's
    // own test fixtures — writeCatalog is the real writer).
    const missoula = (await import(MISSOULA_FILES)) as {
      writeCatalog: (catalog: unknown, root: string) => Promise<void>;
    };
    await missoula.writeCatalog(
      {
        schema_version: '1',
        project_id: 'pleach-e2e',
        status: 'draft',
        features: [{ id: 'wordcount', title: 'Wordcount Library', status: 'in-progress' }],
      },
      repo,
    );

    const plan = {
      goal: 'e2e: one worker turn + one flaky command + one dependent',
      source: repo,
      nodes: [
        {
          id: 'e1',
          work: { prompt: 'Reply with a short acknowledgement.' },
          accept: { smoke: 'bun test' },
        },
        { id: 'e2', work: { command: 'bash flaky.sh' } },
        { id: 'e3', needs: ['e1', 'e2'], work: { command: 'bun test' } },
      ],
    };
    await writeFile(join(repo, 'plan-e2e.json'), JSON.stringify(plan, null, 2));
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
    await closeUmbelState(UMBEL_BIN, state);
  });

  test('three nodes close; retry happened; node branches published', async () => {
    const r = await pleach(
      [
        'run',
        '--no-redact',
        join(repo, 'plan-e2e.json'),
        '--repo-root',
        repo,
        '--max-concurrency',
        '2',
        '--timeout-ms',
        '60000',
        '--umbel-bin',
        UMBEL_BIN,
        '--tend-module',
        TEND_MODULE,
      ],
      {
        UMBEL_STATE: state,
        UMBEL_CLAUDE_BIN: FAKE_CLAUDE,
        FAKE_CLAUDE_HOOK: join(state, 'hooks', 'stop.sh'),
        FAKE_CLAUDE_JSONL_DIR: jsonl,
        FAKE_CLAUDE_DELAY: '0',
      },
    );

    expect(r.stderr).toContain('pleach: running 3 nodes');
    const summary = JSON.parse(r.stdout.trim()) as {
      closed: string[];
      failed: string[];
      skipped: string[];
      blocked: string[];
    };
    expect(summary.failed).toEqual([]);
    expect(summary.blocked).toEqual([]);
    expect(summary.skipped).toEqual([]);
    expect(summary.closed.sort()).toEqual(['e1', 'e2', 'e3']);
    expect(r.code).toBe(0);

    // Verified branches exist and point at commits.
    for (const id of ['e1', 'e2', 'e3']) {
      const sha = await git(repo, 'rev-parse', '--verify', `node/${id}`);
      expect(sha.length).toBe(40);
    }

    // The retry is in the journal: a gate-fail for e2's command, then closed.
    const journal = await readFile(join(repo, '.git', 'pleach', 'journal.jsonl'), 'utf8');
    const events = journal
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const e2Closed = events.some((e) => e.event === 'closed' && e.node === 'e2');
    expect(e2Closed).toBe(true);
    // The retry is proven by hard evidence: flaky.sh fails its FIRST run and
    // creates .sentinel; only a second attempt can exit 0 — so a closed e2
    // whose commit contains .sentinel means the retry ladder ran.
    const sentinelCommitted = await git(repo, 'show', 'node/e2', '--stat');
    expect(sentinelCommitted).toContain('.sentinel');
  }, 180_000);
});

// D12 (bandung P5): a killed run leaves a registered worktree and a lock —
// `pleach clean` sweeps what pleach provably owns, and refuses the worktree
// sweep while any live lock suggests a run in flight.
describe('pleach clean — e2e', () => {
  test('sweeps a stale lock and an orphaned worktree; reports both; exits 0', async () => {
    const { path: repo, cleanup } = await createRepo();
    try {
      const gitDir = join(repo, '.git');
      await writeFile(join(gitDir, 'pleach-aaaaaaaaaaaa.lock'), '999999', 'utf8');
      const orphanBase = join(gitDir, 'pleach', 'worktrees', 'wt-orphan');
      await mkdir(orphanBase, { recursive: true });
      await execLocal(
        ['git', '-C', repo, 'worktree', 'add', '--detach', join(orphanBase, 'wt'), 'HEAD'],
        repo,
      );

      const r = await pleach(['clean', '--repo-root', repo]);

      expect(r.code).toBe(0);
      expect(r.stdout).toContain('lock');
      expect(r.stdout).toContain('worktree');
      const list = (await execLocal(['git', '-C', repo, 'worktree', 'list'], repo)).output;
      expect(list).not.toContain('wt-orphan');
    } finally {
      await cleanup();
    }
  });

  test('refuses the worktree sweep while a live lock exists — exits 3', async () => {
    const { path: repo, cleanup } = await createRepo();
    try {
      const gitDir = join(repo, '.git');
      await writeFile(join(gitDir, 'pleach-bbbbbbbbbbbb.lock'), String(process.pid), 'utf8');
      const orphanBase = join(gitDir, 'pleach', 'worktrees', 'wt-live');
      await mkdir(orphanBase, { recursive: true });
      await execLocal(
        ['git', '-C', repo, 'worktree', 'add', '--detach', join(orphanBase, 'wt'), 'HEAD'],
        repo,
      );

      const r = await pleach(['clean', '--repo-root', repo]);

      expect(r.code).toBe(3);
      const list = (await execLocal(['git', '-C', repo, 'worktree', 'list'], repo)).output;
      expect(list).toContain('wt-live'); // untouched — a run may be in flight
    } finally {
      await cleanup();
    }
  });
});
