// ledger: D67 — a landing never heard that it was halted. `pleach land` had no
// teardown, so Ctrl-C left the running gate, the stack and the land lock
// behind, and `run --land` swallowed the first Ctrl-C and landed all the same.
// And a red gate's writes stayed in the stack its retry ran in, which every
// node's gate has been rewound from since issue #131.
//
// ledger: D68 — a smoke that passed on its retry ended the gate: the smokes
// after it never ran, and the composition landed without them.
import { describe, expect, test } from 'bun:test';
import { LandBlockedError } from '../../src/core/errors.ts';
import { PlanSchema } from '../../src/core/plan.ts';
import { landPlan } from '../../src/loop/land.ts';
import { makeHarness } from './harness.ts';

const PLAN = PlanSchema.parse({
  goal: 'land',
  source: 's',
  nodes: ['a', 'b'].map((id) => ({
    id,
    work: { command: 'build' },
    setup: 'provision',
    accept: { smoke: 'prove' },
  })),
});
const CLOSED = new Map([
  ['a', 'sha-a'],
  ['b', 'sha-b'],
]);
const REFS = { main: 'sha-main', 'node/a': 'sha-a', 'node/b': 'sha-b' };

describe('a halted landing (D67)', () => {
  for (const at of ['provision', 'prove', 'stamps']) {
    test(`halted while '${at}' runs: refused at once, nothing published or diagnosed`, async () => {
      const controller = new AbortController();
      const h = makeHarness({
        closed: new Map(CLOSED),
        refs: { ...REFS },
        execScript: (argv) => {
          if (argv[0] === at) controller.abort();
          return { output: '', exitCode: 0 };
        },
      });

      const landing = landPlan(PLAN, h.deps, {
        repoRoot: '/r',
        landGates: ['stamps', 'links'],
        signal: controller.signal,
      });

      await expect(landing).rejects.toBeInstanceOf(LandBlockedError);
      const ran = h.log.of('exec').map((e) => e.detail);
      expect(ran.at(-1)).toBe(at);
      expect(h.log.count('land')).toBe(0);
      expect(h.log.count('landStack')).toBe(1);
      expect(h.log.count('landStack-dispose')).toBe(1);
      const last = h.journal.at(-1);
      expect(last?.event).toBe('land-blocked');
      expect(last?.reason).toContain('halted');
    });
  }

  test('halted as the last gate passes: still not published', async () => {
    const controller = new AbortController();
    const h = makeHarness({ closed: new Map(CLOSED), refs: { ...REFS } });
    const { exec } = h.deps;
    h.deps.exec = async (argv, opts) => {
      const ran = await exec(argv, opts);
      if (argv[0] === 'prove') controller.abort();
      return ran;
    };

    const landing = landPlan(PLAN, h.deps, { repoRoot: '/r', signal: controller.signal });

    await expect(landing).rejects.toThrow('halted');
    expect(h.log.count('land')).toBe(0);
  });
});

test('a red gate is rewound before its retry runs (D67)', async () => {
  const seen: boolean[] = [];
  const h = makeHarness({
    closed: new Map(CLOSED),
    refs: { ...REFS },
    execScript: (argv, cwd, git) => {
      if (argv[0] !== 'prove') return { output: '', exitCode: 0 };
      const tree = git.worktree.get(cwd) ?? new Map<string, string>();
      seen.push(tree.has('dropping.txt'));
      tree.set('dropping.txt', 'left by the first run');
      git.worktree.set(cwd, tree);
      return { output: '', exitCode: seen.length === 1 ? 1 : 0 };
    },
  });

  await landPlan(PLAN, h.deps, { repoRoot: '/r' });

  expect(seen).toEqual([false, false]);
});

describe('a flaky smoke on the stack (D68)', () => {
  const TWO = PlanSchema.parse({
    goal: 'land',
    source: 's',
    nodes: ['a', 'b'].map((id) => ({
      id,
      work: { command: 'build' },
      accept: { smoke: `prove-${id}` },
    })),
  });

  // Each smoke answers from its own list of exit codes, then 0.
  function landWith(answers: Record<string, number[]>) {
    const h = makeHarness({
      closed: new Map(CLOSED),
      refs: { ...REFS },
      execScript: (argv) => ({ output: '', exitCode: answers[argv[0] as string]?.shift() ?? 0 }),
    });
    const landing = landPlan(TWO, h.deps, { repoRoot: '/r' });
    return { landing, ran: () => h.log.of('exec').map((e) => e.detail) };
  }

  test('the smokes after it still run', async () => {
    const { landing, ran } = landWith({ 'prove-a': [1] });
    await landing;
    expect(ran()).toEqual(['prove-a', 'prove-a', 'prove-b']);
  });

  test('a red one after it refuses the landing', async () => {
    const { landing } = landWith({ 'prove-a': [1], 'prove-b': Array(9).fill(1) });
    await expect(landing).rejects.toBeInstanceOf(LandBlockedError);
  });

  test('each smoke has a retry of its own', async () => {
    const { landing, ran } = landWith({ 'prove-a': [1], 'prove-b': [1] });
    await landing;
    expect(ran()).toEqual(['prove-a', 'prove-a', 'prove-b', 'prove-b']);
  });
});
