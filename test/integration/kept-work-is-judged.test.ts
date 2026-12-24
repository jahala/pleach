import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitLedger } from '../../src/adapters/git.ts';
import { PlanSchema, type Verdict } from '../../src/core/plan.ts';
import { auditNode } from '../../src/loop/audit-node.ts';
import type { ConductorDeps, LedgerSeam, RunnerSeam, Worker } from '../../src/loop/deps.ts';
import { landPlan } from '../../src/loop/land.ts';
import { runPlan } from '../../src/loop/run-plan.ts';
import { exec } from '../../src/seams/exec.ts';
import { createIsolateSeam } from '../../src/seams/isolate.ts';
import { makeHarness, stop } from '../loop/harness.ts';
import { createRepo, execLocal, gitIn } from '../support/git-repo.ts';

// ledger: D81, D82, D83, D84, D86, D87, D91, D92, D94 — what pleach keeps from an attempt that
// failed is judged by nobody. Whatever picks it up again, a re-run, a re-audit
// or a landing, must put all of it in front of every check, and must be sure
// whose it is. Real git throughout: the faults were in what git was told.

const PASS = '```tend-audit-result\n{"verdicts":[{"check":"c","verdict":"pass"}]}\n```';
const PROSE = 'the auditor spoke prose, so nothing was adjudicated';
const audit = { command: 'true', provider: 'codex' };

let repo: string;
let elsewhere: string;
let cleanup: () => Promise<void>;

beforeEach(async () => {
  ({ path: repo, cleanup } = await createRepo());
  elsewhere = await mkdtemp(join(tmpdir(), 'pleach-kept-'));
});

afterEach(async () => {
  await cleanup();
  await rm(elsewhere, { recursive: true, force: true });
});

type Build = (cwd: string, turn: number) => Promise<void>;

// A world over the real repository. `build` is the builder, told which of its
// turns this is, counted over the whole test; `auditor.says` is the auditor.
function world(build: Build) {
  const h = makeHarness();
  const auditor = { says: PASS };
  const prompts: string[] = [];
  const verdicts: Verdict[] = [];
  let turns = 0;
  const runner: RunnerSeam = {
    async spawnWorker({ provider, cwd }): Promise<Worker> {
      return {
        send: async (text) => {
          if (provider !== 'codex') prompts.push(text);
        },
        wait: async () => {
          if (provider === 'codex') return stop({ finalMessage: auditor.says });
          await build(cwd, turns);
          turns += 1;
          return stop();
        },
        kill: async () => {},
      };
    },
  };
  const isolate = createIsolateSeam(exec, repo);
  const git = gitLedger({ repo });
  const ledger: LedgerSeam = {
    ...git,
    emitVerdict: (verdict, source) => {
      verdicts.push(verdict);
      return git.emitVerdict(verdict, source);
    },
  };
  const deps: ConductorDeps = { ...h.deps, ledger, isolate, exec, runner };
  const resumes = () => h.journal.map((e) => e.event).filter((e) => /resume/.test(String(e)));
  const { receipts, artifacts } = h;
  return { deps, auditor, receipts, artifacts, prompts, verdicts, resumes };
}

const writes =
  (...names: string[]): Build =>
  async (cwd, turn) => {
    const name = names[turn];
    if (name !== undefined) await writeFile(join(cwd, name), `${name}\n`);
  };

function plan(node: Record<string, unknown> = {}, source = 's') {
  const base = { id: 'n', work: { prompt: 'build' }, policy: { maxAttempts: 1 } };
  return PlanSchema.parse({ goal: 'g', source, nodes: [{ ...base, ...node }] });
}

const phased = {
  test: 'test -f impl.txt',
  phases: [
    { phase: 'red', prompt: 'r' },
    { phase: 'impl', prompt: 'i' },
    { phase: 'green', prompt: 'g' },
  ],
};

const run = (p: ReturnType<typeof plan>, deps: ConductorDeps, over = {}) =>
  runPlan(p, deps, { repoRoot: repo, settleMs: 0, ...over });

const exists = async (ref: string) =>
  (await execLocal(['git', '-C', repo, 'rev-parse', '--verify', '-q', ref], repo)).exitCode === 0;

const filesOf = async (ref: string) =>
  (await gitIn(repo, 'ls-tree', '-r', '--name-only', ref)).split('\n');

// The repository's own gate: refuses a commit that stages a file named bad.txt.
async function refuseBad(): Promise<void> {
  const hook = join(repo, '.git', 'hooks', 'pre-commit');
  await mkdir(join(repo, '.git', 'hooks'), { recursive: true });
  await writeFile(hook, '#!/bin/sh\n! git diff --cached --name-only | grep -q bad.txt\n');
  await chmod(hook, 0o755);
}

describe('kept work comes back uncommitted (D81)', () => {
  test('a re-run does not publish what a hook refused', async () => {
    await refuseBad();
    const { deps } = world(writes('bad.txt', 'fine.txt'));
    await run(plan(), deps);
    const again = await run(plan(), deps);
    expect(again.failed).toEqual(['n']);
    expect(await exists('node/n')).toBe(false);
  });

  test('a re-audit does not publish what a hook refused', async () => {
    await refuseBad();
    const { deps } = world(writes('bad.txt'));
    const p = plan({ accept: { smoke: 'true', audit } });
    await run(p, deps);
    expect((await auditNode(p, 'n', deps, { repoRoot: repo })).status).toBe('quarantined');
    expect(await exists('node/n')).toBe(false);
  });

  test('a re-audit publishes the delivery, and no scratch file kept beside it', async () => {
    const { deps, auditor } = world(async (cwd) => {
      await writeFile(join(cwd, 'work.txt'), 'work\n');
      await mkdir(join(cwd, '.loop-scratch'));
      await writeFile(join(cwd, '.loop-scratch', 'probe.txt'), 'probe\n');
    });
    auditor.says = PROSE;
    const p = plan({ accept: { smoke: 'true', audit } });
    await run(p, deps);
    auditor.says = PASS;
    expect((await auditNode(p, 'n', deps, { repoRoot: repo })).status).toBe('closed');
    expect(await filesOf('node/n')).toEqual(['init.txt', 'work.txt']);
  });

  test('finished work that is resumed closes without a new edit', async () => {
    const { deps } = world(writes('work.txt'));
    await run(plan({ accept: { smoke: 'false' } }), deps);
    const again = await run(plan({ accept: { smoke: 'true' } }), deps);
    expect(again.closed).toEqual(['n']);
    expect(await filesOf('node/n')).toEqual(['init.txt', 'work.txt']);
  });

  test('a resumed attempt that edits nothing leaves the work resumable', async () => {
    const { deps, resumes } = world(writes('work.txt'));
    const p = plan({ accept: { smoke: 'false' } });
    for (let i = 0; i < 3; i += 1) await run(p, deps);
    expect(resumes()).toEqual(['resumed-from-quarantine', 'resumed-from-quarantine']);
    expect(await filesOf('quarantine/n')).toContain('work.txt');
  });

  test('a kept file that .gitignore matches is still seen', async () => {
    await writeFile(join(repo, '.gitignore'), '*.gen\n');
    await gitIn(repo, 'add', '.gitignore');
    await gitIn(repo, 'commit', '-qm', 'ignore');
    const { deps } = world(async (cwd, turn) => {
      if (turn > 0) return;
      await writeFile(join(cwd, 'forced.gen'), 'x\n');
      await gitIn(cwd, 'add', '--force', 'forced.gen');
    });
    await run(plan({ accept: { smoke: 'false' } }), deps);
    await run(plan({ accept: { smoke: 'true' } }), deps);
    expect(await filesOf('node/n')).toContain('forced.gen');
  });
});

describe('work that was committed is kept too (D82)', () => {
  test('a commit whose branch cannot move', async () => {
    await gitIn(repo, 'branch', 'node/n');
    await gitIn(repo, 'worktree', 'add', '-q', join(elsewhere, 'open'), 'node/n');
    const { deps } = world(writes('work.txt'));
    const summary = await run(plan(), deps);
    expect(summary.quarantined).toEqual(['n']);
    expect(await filesOf('quarantine/n')).toContain('work.txt');
  });

  test('a sealed red phase, when the run is halted before the next edit', async () => {
    const halt = new AbortController();
    const { deps } = world(async (cwd, turn) => {
      if (turn === 0) await writeFile(join(cwd, 'failing.test'), 'x\n');
      else halt.abort();
    });
    const summary = await run(plan({ work: phased }), deps, { signal: halt.signal });
    expect(summary.aborted).toEqual(['n']);
    expect(await filesOf('quarantine/n')).toContain('failing.test');
  });

  test('the newest tree is resumed when a busy branch sent it to another name', async () => {
    const { deps, resumes } = world(writes('one.txt', 'two.txt', 'three.txt'));
    const p = plan({ accept: { smoke: 'false' } });
    await run(p, deps);
    await gitIn(repo, 'worktree', 'add', '-q', join(elsewhere, 'open'), 'quarantine/n');
    await run(p, deps);
    await run(p, deps);
    expect(resumes()).toEqual(['resumed-from-quarantine', 'resumed-from-quarantine']);
    expect(await filesOf('quarantine/n.2')).toEqual([
      'init.txt',
      'one.txt',
      'three.txt',
      'two.txt',
    ]);
  });

  test('a quarantine branch somebody is rebasing is not moved', async () => {
    await gitIn(repo, 'checkout', '-q', '-b', 'quarantine/n');
    await writeFile(join(repo, 'init.txt'), 'theirs\n');
    await gitIn(repo, 'commit', '-qam', 'theirs');
    await gitIn(repo, 'checkout', '-q', '-');
    await writeFile(join(repo, 'init.txt'), 'ours\n');
    await gitIn(repo, 'commit', '-qam', 'ours');
    const open = join(elsewhere, 'open');
    await gitIn(repo, 'worktree', 'add', '-q', open, 'quarantine/n');
    const onto = await gitIn(repo, 'rev-parse', 'HEAD');
    const rebase = await execLocal(['git', '-C', open, 'rebase', onto], open);
    expect(rebase.exitCode).not.toBe(0); // it stopped on the conflict
    const before = await gitIn(repo, 'rev-parse', 'quarantine/n');
    const { deps } = world(async () => {});
    const tree = await deps.isolate.isolate(plan().nodes[0] as never, { base: ['HEAD'] });
    try {
      await expect(deps.isolate.snapshot(tree.cwd, 'quarantine/n', 'x')).rejects.toThrow(
        /used by worktree/,
      );
    } finally {
      await tree.dispose();
    }
    expect(await gitIn(repo, 'rev-parse', 'quarantine/n')).toBe(before);
  });
});

describe('BLOCKED.md answers for the attempt that wrote it (D83)', () => {
  test('a resumed attempt is not blocked by the last one', async () => {
    const { deps } = world(writes('BLOCKED.md', 'work.txt'));
    expect((await run(plan(), deps)).blocked).toEqual(['n']);
    expect((await run(plan(), deps)).closed).toEqual(['n']);
    expect(await filesOf('node/n')).toEqual(['init.txt', 'work.txt']);
  });

  test('one the repository carries blocks nobody', async () => {
    await writeFile(join(repo, 'BLOCKED.md'), 'how we use this file\n');
    await gitIn(repo, 'add', 'BLOCKED.md');
    await gitIn(repo, 'commit', '-qm', 'doc');
    const { deps } = world(writes('work.txt'));
    expect((await run(plan(), deps)).closed).toEqual(['n']);
  });
});

describe('a handback is what a worker said (D84)', () => {
  test('the message of a phase whose gate failed is kept', async () => {
    const { deps, receipts } = world(writes('a.txt', 'b.txt', 'c.txt'));
    await run(plan({ work: phased }), deps);
    expect(receipts.get('n')?.derived).toBe('quarantined');
    expect(receipts.get('n')?.artifacts?.handback).toBeDefined();
  });

  test('a command node hands back nothing', async () => {
    const { deps, receipts } = world(async () => {});
    await run(plan({ work: { command: 'echo output' } }), deps);
    expect(receipts.get('n')?.artifacts?.handback).toBeUndefined();
  });
});

describe("another plan's node of the same name (D86)", () => {
  test('its kept tree is not resumed', async () => {
    const { deps } = world(writes('theirs.txt', 'mine.txt'));
    await run(plan({ accept: { smoke: 'false' } }, 'theirs'), deps);
    await run(plan({}, 'mine'), deps);
    expect(await filesOf('node/n')).toEqual(['init.txt', 'mine.txt']);
  });

  test('its kept tree is not re-audited', async () => {
    const { deps, auditor } = world(writes('theirs.txt'));
    const node = { accept: { smoke: 'true', audit } };
    auditor.says = PROSE;
    await run(plan(node, 'theirs'), deps);
    auditor.says = PASS;
    await expect(
      auditNode(plan(node, 'mine'), 'n', deps, { repoRoot: repo }),
    ).rejects.toMatchObject({ name: 'AuditRefusedError' });
  });
});

describe('a landing publishes what was verified (D86)', () => {
  test('not a close whose audit changed since', async () => {
    const { deps } = world(writes('work.txt'));
    await run(plan({ accept: { smoke: 'true' } }), deps);
    const changed = plan({ accept: { smoke: 'true', audit } });
    await expect(landPlan(changed, deps, { repoRoot: repo })).rejects.toMatchObject({
      name: 'LandBlockedError',
    });
  });

  test('not a close built on one whose audit changed since', async () => {
    const { deps } = world(writes('dep.txt', 'work.txt'));
    const both = (accept: object) =>
      PlanSchema.parse({
        goal: 'g',
        source: 's',
        nodes: [
          { id: 'dep', work: { prompt: 'd' }, accept },
          { id: 'n', needs: ['dep'], work: { prompt: 'n' } },
        ],
      });
    expect((await run(both({}), deps)).closed).toEqual(['dep', 'n']);
    await expect(landPlan(both({ audit }), deps, { repoRoot: repo })).rejects.toMatchObject({
      name: 'LandBlockedError',
    });
  });

  test('not a branch that only shares its name with an implied close', async () => {
    const { deps } = world(writes('work.txt'));
    await run(plan(), deps);
    await gitIn(repo, 'checkout', '-q', '-b', 'node/early');
    await writeFile(join(repo, 'unverified.txt'), 'x\n');
    await gitIn(repo, 'add', 'unverified.txt');
    await gitIn(repo, 'commit', '-qm', 'nobody verified this');
    await gitIn(repo, 'checkout', '-q', '-');
    const grown = PlanSchema.parse({
      goal: 'g',
      source: 's',
      nodes: [
        { id: 'early', work: { prompt: 'x' } },
        { id: 'n', needs: ['early'], work: { prompt: 'build' } },
      ],
    });
    await expect(landPlan(grown, deps, { repoRoot: repo, sinks: ['early'] })).rejects.toMatchObject(
      { name: 'RebuildRequiredError' },
    );
    expect(await filesOf('HEAD')).toEqual(['init.txt']);
  });

  test('the commit that was checked, when its branch moves before the merge', async () => {
    const { deps } = world(writes('work.txt'));
    await run(plan(), deps);
    const verified = await gitIn(repo, 'rev-parse', 'node/n');
    const { landStack } = deps.isolate;
    const moved: ConductorDeps['isolate']['landStack'] = async (root, refs) => {
      const late = await gitIn(repo, 'commit-tree', 'HEAD^{tree}', '-p', verified, '-m', 'late');
      await gitIn(repo, 'branch', '-f', 'node/n', late);
      return landStack(root, refs);
    };
    const landing = { ...deps, isolate: { ...deps.isolate, landStack: moved } };
    const { sha } = await landPlan(plan(), landing, { repoRoot: repo });
    expect(sha).toBe(verified);
  });
});

describe('a re-audit closes only what the build proved (D87)', () => {
  test('not under a smoke that never ran on it', async () => {
    const { deps, auditor } = world(writes('work.txt'));
    auditor.says = PROSE;
    await run(plan({ accept: { smoke: 'true', audit } }), deps);
    auditor.says = PASS;
    const changed = plan({ accept: { smoke: 'false', audit } });
    await expect(auditNode(changed, 'n', deps, { repoRoot: repo })).rejects.toMatchObject({
      name: 'AuditRefusedError',
      reason: expect.stringContaining('smoke changed'),
    });
  });

  test('not over a dependency that was verified again since', async () => {
    const both = (smoke: string) =>
      PlanSchema.parse({
        goal: 'g',
        source: 's',
        nodes: [
          { id: 'dep', work: { prompt: 'd' }, accept: { smoke }, policy: { maxAttempts: 1 } },
          {
            id: 'n',
            needs: ['dep'],
            work: { prompt: 'n' },
            accept: { smoke: 'test ! -f breaks.txt', audit },
            policy: { maxAttempts: 1 },
          },
        ],
      });
    const { deps, auditor } = world(writes('dep.txt', 'work.txt', 'breaks.txt'));
    auditor.says = PROSE;
    await run(both('true'), deps);
    await run(both('test -f breaks.txt'), deps, { only: ['dep'] });
    auditor.says = PASS;
    await expect(
      auditNode(both('test -f breaks.txt'), 'n', deps, { repoRoot: repo }),
    ).rejects.toMatchObject({ reason: expect.stringContaining('verified again') });
  });

  test('without the commits its branch gained since', async () => {
    const { deps, auditor } = world(writes('work.txt'));
    const p = plan({ accept: { smoke: 'true', audit } });
    auditor.says = PROSE;
    await run(p, deps);
    await writeFile(join(repo, 'later.txt'), 'x\n');
    await gitIn(repo, 'add', 'later.txt');
    await gitIn(repo, 'commit', '-qm', 'later');
    auditor.says = PASS;
    expect((await auditNode(p, 'n', deps, { repoRoot: repo })).status).toBe('closed');
    expect(await filesOf('node/n')).toEqual(['init.txt', 'work.txt']);
  });
});

describe('a close says what is its own', () => {
  test.each([
    ['closes', PASS],
    ['refuses', PROSE],
  ])('a re-audit that %s leaves no earlier artifact as the latest (D91)', async (_, second) => {
    const { deps, auditor, artifacts } = world(writes('work.txt'));
    auditor.says = PROSE;
    const p = plan({ accept: { smoke: 'true', audit } });
    await run(p, deps);
    const latest = () => [...artifacts.keys()].filter((path) => path.endsWith('/n.handback.md'));
    expect(latest()).toHaveLength(1);
    auditor.says = second;
    await auditNode(p, 'n', deps, { repoRoot: repo });
    expect(latest()).toEqual([]);
    // The build's own copy stays, under the name its receipt gives.
    expect([...artifacts.keys()].filter((path) => path.endsWith('.handback.md'))).toHaveLength(1);
  });

  test('a phased node counts the test its red phase sealed (D92)', async () => {
    const { deps, receipts, verdicts } = world(writes('red.test.txt', 'impl.txt'));
    expect((await run(plan({ work: phased }), deps)).closed).toEqual(['n']);
    expect(receipts.get('n')?.facts.stagedFiles).toBe(2);
    expect(verdicts.at(-1)?.evidence.filesTouched.sort()).toEqual(['impl.txt', 'red.test.txt']);
  });

  test('a resumed worker is told of the work, and not that it starts from nothing (D94)', async () => {
    const { deps, prompts } = world(writes('work.txt', 'more.txt'));
    await run(plan({ accept: { smoke: 'false' } }), deps);
    await run(plan({ accept: { smoke: 'true' } }), deps);
    expect(prompts.at(-1)).toContain('resuming work interrupted at');
    expect(prompts.at(-1)).not.toContain('previous attempt');
  });

  test('a retried worker is told why the last attempt failed (D94)', async () => {
    const { deps, prompts } = world(writes('work.txt', 'more.txt'));
    const p = plan({ accept: { smoke: 'test -f more.txt' }, policy: { maxAttempts: 2 } });
    expect((await run(p, deps)).closed).toEqual(['n']);
    expect(prompts.at(-1)).toContain('previous attempt failed');
    expect(prompts.at(-1)).toContain('did not survive');
  });
});
