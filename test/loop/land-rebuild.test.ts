// issue #116 — a land conflict pins the node and the next run rebuilds it on
// the landed stack. loop tests over the in-memory seams: the scheduler's
// invalidation, the isolation base, the first prompt, and the ref lifecycle.
//
// The rebuild is the lead's rejected-cherry-pick alternative: the node is
// re-dispatched on the landed stack with its own verified branch merged on top
// (markers kept), so a worker integrates the sibling's change and the whole
// gate ladder judges the result. The journal says `land-rebuild { node, onto }`
// when the pin is consumed and `land-rebuild-done { node }` when the rebuilt
// node publishes; the ref is kept on any other verdict.
import { describe, expect, test } from 'bun:test';
import { PlanSchema } from '../../src/core/plan.ts';
import type { Receipt } from '../../src/core/receipt.ts';
import { auditNode } from '../../src/loop/audit-node.ts';
import { runPlan } from '../../src/loop/run-plan.ts';
import { type Harness, makeHarness } from './harness.ts';

const OPTS = { repoRoot: '/r', pleachVersion: '0.0.1-test' };
const SOURCE = 'docs/tend2/land-rebuild.tend2.html';

// The stack commit the conflict was pinned at (the target tip plus the sinks
// landed before the conflicting one), and the node's own prior verified sha.
const STACK = 'ab12'.repeat(10);
const OLD = 'cd34'.repeat(10);

// The baseRefs each isolate was asked for, in order — the whole claim about
// where a rebuilt tree is checked out from and what merges onto it.
function bases(h: Harness): string[][] {
  const seen: string[][] = [];
  const inner = h.deps.isolate.isolate;
  h.deps.isolate.isolate = (node, start) => {
    seen.push([...start.base, ...(start.work !== undefined ? [start.work] : [])]);
    return inner(node, start);
  };
  return seen;
}

function prompts(h: Harness, node: string): string[] {
  return h.log
    .of('send')
    .filter((e) => e.node === node && (e.detail ?? '').startsWith('build:'))
    .map((e) => (e.detail as string).slice('build:'.length));
}

function receiptOf(h: Harness, node: string): Receipt {
  const receipt = h.receipts.get(node);
  if (receipt === undefined) throw new TypeError(`node '${node}' wrote no receipt`);
  return receipt;
}

function rebuildLines(h: Harness): Record<string, unknown>[] {
  return h.journal.filter((e) => e.event === 'land-rebuild');
}

function rebuildDoneLines(h: Harness): Record<string, unknown>[] {
  return h.journal.filter((e) => e.event === 'land-rebuild-done');
}

describe('a land conflict is rebuilt on the landed stack (issue #116)', () => {
  test('the pinned node re-dispatches on the stack, its own branch merged last', async () => {
    const h = makeHarness({
      closed: new Map([['b', OLD]]),
      refs: { 'refs/pleach/rebuild/b': STACK, 'node/b': OLD },
      conflicts: { b: ['shared.txt'] },
      changedByNode: { b: ['shared.txt'] },
    });
    const seen = bases(h);

    const summary = await runPlan(
      PlanSchema.parse({
        goal: 'g',
        source: SOURCE,
        nodes: [{ id: 'b', work: { prompt: 'build b' } }],
      }),
      h.deps,
      OPTS,
    );

    expect(summary.closed).toEqual(['b']);
    // baseRefs[0] is the stack; the node's own verified branch merges on top
    // (a worker node integrates its own prior work against the sibling's).
    expect(seen).toEqual([[STACK, 'node/b']]);

    // The pin is consumed and cleared on publish.
    expect(rebuildLines(h)).toHaveLength(1);
    expect(rebuildLines(h)[0]).toMatchObject({ node: 'b', onto: STACK });
    expect(rebuildDoneLines(h)).toHaveLength(1);
    expect(rebuildDoneLines(h)[0]).toMatchObject({ node: 'b' });
    expect(h.git.refs.has('refs/pleach/rebuild/b')).toBe(false);

    // The close's receipt records the provenance.
    expect(receiptOf(h, 'b').facts.base).toEqual({ kind: 'land-rebuild', sha: STACK });

    // The first prompt tells the worker what it is standing in.
    const first = prompts(h, 'b')[0] ?? '';
    expect(first).toContain('build b');
    expect(first).toContain('conflicts with work that has landed since');
    expect(first).toContain('shared.txt');
  });

  test('a rebuilt node whose worker leaves the markers fails the marker gate and keeps the ref', async () => {
    const h = makeHarness({
      closed: new Map([['b', OLD]]),
      refs: { 'refs/pleach/rebuild/b': STACK, 'node/b': OLD },
      conflicts: { b: ['shared.txt'] },
      changedByNode: { b: ['shared.txt'] },
      markersByNode: { b: ['shared.txt'] },
    });

    const summary = await runPlan(
      PlanSchema.parse({
        goal: 'g',
        source: SOURCE,
        nodes: [{ id: 'b', work: { prompt: 'build b' }, policy: { maxAttempts: 1 } }],
      }),
      h.deps,
      OPTS,
    );

    expect(summary.failed).toEqual(['b']);
    expect(h.emitted.find((v) => v.node === 'b')?.evidence.gate).toEqual({
      ran: 'marker',
      exitCode: -1,
    });
    // On any other verdict the ref is kept, so the next run tries again.
    expect(rebuildDoneLines(h)).toHaveLength(0);
    expect(h.git.refs.get('refs/pleach/rebuild/b')).toBe(STACK);
    // The failed close still records what it stood on.
    expect(receiptOf(h, 'b').facts.base).toEqual({ kind: 'land-rebuild', sha: STACK });
  });

  test('a {command} sink pinned by a conflict reruns its command on the stack, no own branch', async () => {
    const h = makeHarness({
      closed: new Map([['b', OLD]]),
      refs: { 'refs/pleach/rebuild/b': STACK },
      changedByNode: { b: ['b.txt'] },
    });
    const seen = bases(h);

    const summary = await runPlan(
      PlanSchema.parse({
        goal: 'g',
        source: SOURCE,
        nodes: [{ id: 'b', work: { command: 'bash -lc "echo b > b.txt"' } }],
      }),
      h.deps,
      OPTS,
    );

    expect(summary.closed).toEqual(['b']);
    // A {command} node does not merge its old branch: it reruns on the stack.
    expect(seen).toEqual([[STACK]]);
    // The command actually ran (the exec seam saw it).
    expect(h.log.of('exec').some((e) => (e.detail ?? '').includes('bash'))).toBe(true);
    expect(rebuildDoneLines(h)).toHaveLength(1);
    expect(h.git.refs.has('refs/pleach/rebuild/b')).toBe(false);
    expect(receiptOf(h, 'b').facts.base).toEqual({ kind: 'land-rebuild', sha: STACK });
  });

  test('--fresh still builds on the stack, but skips merging the old branch', async () => {
    const h = makeHarness({
      closed: new Map([['b', OLD]]),
      refs: { 'refs/pleach/rebuild/b': STACK, 'node/b': OLD },
      changedByNode: { b: ['shared.txt'] },
    });
    const seen = bases(h);

    await runPlan(
      PlanSchema.parse({
        goal: 'g',
        source: SOURCE,
        nodes: [{ id: 'b', work: { prompt: 'build b' } }],
      }),
      h.deps,
      { ...OPTS, fresh: true },
    );

    expect(seen).toEqual([[STACK]]);
  });

  // issue #175 — two pinned nodes at one stack rebuild as a group, in plan
  // order: the second waits for the first and merges its rebuilt branch before
  // its own old work, so one run resolves what used to take two.
  test('two pinned nodes at one stack rebuild in plan order, the second on the first rebuilt branch', async () => {
    const h = makeHarness({
      closed: new Map([
        ['b', OLD],
        ['c', OLD],
      ]),
      refs: {
        'refs/pleach/rebuild/b': STACK,
        'refs/pleach/rebuild/c': STACK,
        'node/b': OLD,
        'node/c': OLD,
      },
      changedByNode: { b: ['shared.txt'], c: ['shared.txt'] },
    });
    const seen = bases(h);

    const summary = await runPlan(
      PlanSchema.parse({
        goal: 'g',
        source: SOURCE,
        nodes: [
          { id: 'b', work: { prompt: 'build b' } },
          { id: 'c', work: { prompt: 'build c' } },
        ],
      }),
      h.deps,
      OPTS,
    );

    expect(summary.closed).toEqual(['b', 'c']);
    // b rebuilds first on the stack with its own branch; c rebuilds after, on
    // the stack plus b's rebuilt node/b, then its own node/c.
    expect(seen).toEqual([
      [STACK, 'node/b'],
      [STACK, 'node/b', 'node/c'],
    ]);

    // The implied order is journaled once per group member.
    expect(rebuildLines(h)).toMatchObject([
      { node: 'b', onto: STACK },
      { node: 'c', onto: STACK, after: ['b'] },
    ]);
    expect(rebuildDoneLines(h)).toHaveLength(2);
    expect(h.git.refs.has('refs/pleach/rebuild/b')).toBe(false);
    expect(h.git.refs.has('refs/pleach/rebuild/c')).toBe(false);
  });

  // D71 (issue #185): another plan landed on the branch after the refusal. On the
  // recorded stack alone the rebuilt node would meet that work only at land, and
  // conflict again.
  test('work that landed since the refusal is merged under every rebuilt node', async () => {
    const TIP = 'ef56'.repeat(10);
    const h = makeHarness({
      closed: new Map([
        ['b', OLD],
        ['c', OLD],
      ]),
      refs: {
        HEAD: TIP,
        'refs/pleach/rebuild/b': STACK,
        'refs/pleach/rebuild/c': STACK,
        'node/b': OLD,
        'node/c': OLD,
      },
      changedByNode: { b: ['shared.txt'], c: ['shared.txt'] },
    });
    const seen = bases(h);

    await runPlan(
      PlanSchema.parse({
        goal: 'g',
        source: SOURCE,
        nodes: [
          { id: 'b', work: { prompt: 'build b' } },
          { id: 'c', work: { prompt: 'build c' } },
        ],
      }),
      h.deps,
      OPTS,
    );

    expect(seen).toEqual([
      [STACK, TIP, 'node/b'],
      [STACK, TIP, 'node/b', 'node/c'],
    ]);
    expect(rebuildLines(h)).toMatchObject([
      { node: 'b', onto: STACK, tip: TIP },
      { node: 'c', onto: STACK, tip: TIP, after: ['b'] },
    ]);
  });

  test('a branch that has not moved since the refusal is already in the stack', async () => {
    const h = makeHarness({
      closed: new Map([['b', OLD]]),
      refs: { HEAD: OLD, 'refs/pleach/rebuild/b': STACK, 'node/b': OLD },
      changedByNode: { b: ['shared.txt'] },
      isAncestor: (ancestor, descendant) => ancestor === OLD && descendant === STACK,
    });
    const seen = bases(h);

    await runPlan(
      PlanSchema.parse({
        goal: 'g',
        source: SOURCE,
        nodes: [{ id: 'b', work: { prompt: 'build b' } }],
      }),
      h.deps,
      OPTS,
    );

    expect(seen).toEqual([[STACK, 'node/b']]);
    expect(rebuildLines(h)[0]).not.toHaveProperty('tip');
  });

  // If the first group member fails, the second is skipped like any node whose
  // dependency failed — and its pin is kept for the next run.
  test('when the first group member fails, the second is skipped and its pin is kept', async () => {
    const h = makeHarness({
      closed: new Map([
        ['b', OLD],
        ['c', OLD],
      ]),
      refs: {
        'refs/pleach/rebuild/b': STACK,
        'refs/pleach/rebuild/c': STACK,
        'node/b': OLD,
        'node/c': OLD,
      },
      conflicts: { b: ['shared.txt'] },
      changedByNode: { b: ['shared.txt'], c: ['shared.txt'] },
      markersByNode: { b: ['shared.txt'] },
    });
    const seen = bases(h);

    const summary = await runPlan(
      PlanSchema.parse({
        goal: 'g',
        source: SOURCE,
        nodes: [
          { id: 'b', work: { prompt: 'build b' }, policy: { maxAttempts: 1 } },
          { id: 'c', work: { prompt: 'build c' } },
        ],
      }),
      h.deps,
      OPTS,
    );

    expect(summary.failed).toEqual(['b']);
    expect(summary.skipped).toEqual(['c']);
    // c never isolated — it waited for b, which failed.
    expect(seen).toEqual([[STACK, 'node/b']]);
    // b's failed close keeps its own pin; c's is untouched.
    expect(h.git.refs.get('refs/pleach/rebuild/b')).toBe(STACK);
    expect(h.git.refs.get('refs/pleach/rebuild/c')).toBe(STACK);
    expect(rebuildDoneLines(h)).toHaveLength(0);
  });
});

// ── D77 (issue #176): rebuilt because the composition was red ────────────────
// Every node passed its own smoke, so its own smoke cannot say the rebuild
// worked. The checks that decide are those of the work it must live with.
describe('a red composition is rebuilt under every smoke in the batch (D77)', () => {
  const RED = {
    event: 'land-culprit',
    node: 'b',
    command: 'smoke-a',
    outputTail: 'Expected 2 arguments, but got 1',
    stackSha: STACK,
    rebuildRef: 'refs/pleach/rebuild/b',
  };
  const node = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    work: { prompt: `build ${id}` },
    accept: { smoke: `smoke-${id}` },
    ...over,
  });
  const planOf = (...nodes: Record<string, unknown>[]) =>
    PlanSchema.parse({ goal: 'g', source: SOURCE, nodes });

  // `inStack` is closed and in the stack; `pinned` waits at it.
  function pinnedHarness(
    inStack: string[],
    pinned: string[],
    exec: (command: string, runs: number) => { output: string; exitCode: number } = () => ({
      output: '',
      exitCode: 0,
    }),
  ) {
    const runs: string[] = [];
    const refs: Record<string, string> = {};
    for (const id of [...inStack, ...pinned]) refs[`node/${id}`] = `sha-${id}`;
    for (const id of pinned) refs[`refs/pleach/rebuild/${id}`] = STACK;
    const h = makeHarness({
      closed: new Map([...inStack, ...pinned].map((id) => [id, `sha-${id}`])),
      refs,
      changedByNode: Object.fromEntries(pinned.map((id) => [id, [`${id}.txt`]])),
      isAncestor: (ancestor, descendant) =>
        descendant === STACK && inStack.some((id) => ancestor === `sha-${id}`),
      execScript: (argv) => {
        const command = argv.join(' ');
        runs.push(command);
        return exec(command, runs.filter((r) => r === command).length);
      },
    });
    return { h, runs };
  }

  test('the first prompt says which check was red and what it printed', async () => {
    const { h } = pinnedHarness(['a'], ['b']);
    h.journal.push(RED);

    const summary = await runPlan(planOf(node('a'), node('b')), h.deps, OPTS);

    expect(summary.closed).toEqual(['b']);
    const first = prompts(h, 'b')[0] ?? '';
    expect(first).toContain('build b');
    expect(first).toContain("'smoke-a'");
    expect(first).toContain('Expected 2 arguments, but got 1');
    expect(first).not.toContain('conflicts with work');
    expect(rebuildLines(h)[0]).toMatchObject({ node: 'b', onto: STACK, command: 'smoke-a' });
  });

  test('a red from an older refusal is not told to a rebuild on another stack', async () => {
    const { h } = pinnedHarness(['a'], ['b']);
    h.journal.push({ ...RED, stackSha: OLD });

    await runPlan(planOf(node('a'), node('b')), h.deps, OPTS);

    expect(prompts(h, 'b')[0]).not.toContain('Expected 2 arguments');
    expect(rebuildLines(h)[0]).not.toHaveProperty('command');
  });

  test("the smokes of the work in the stack judge the rebuild, and a red is the worker's to fix", async () => {
    const { h, runs } = pinnedHarness(['a'], ['b'], (command, run) =>
      command === 'smoke-a' && run <= 2
        ? { output: 'a is still broken', exitCode: 1 }
        : { output: '', exitCode: 0 },
    );

    const summary = await runPlan(planOf(node('a'), node('b')), h.deps, OPTS);

    expect(summary.closed).toEqual(['b']);
    // red, red again on the gate's own retry, then green for the second worker.
    expect(runs).toEqual(['smoke-b', 'smoke-a', 'smoke-a', 'smoke-b', 'smoke-a']);
    expect(prompts(h, 'b')[1]).toContain('a is still broken');
    expect(receiptOf(h, 'b').facts.gates).toContainEqual({ gate: 'composition', exitCode: 0 });
  });

  test('a rebuild that never satisfies them is not verified, and keeps its pin', async () => {
    const { h } = pinnedHarness(['a'], ['b'], (command) =>
      command === 'smoke-a' ? { output: 'broken', exitCode: 1 } : { output: '', exitCode: 0 },
    );

    const summary = await runPlan(
      planOf(node('a'), node('b', { policy: { maxAttempts: 1 } })),
      h.deps,
      OPTS,
    );

    expect(summary.failed).toEqual(['b']);
    expect(h.emitted.find((v) => v.node === 'b')?.evidence.gate).toEqual({
      ran: 'smoke-a',
      exitCode: 1,
    });
    expect(h.git.refs.get('refs/pleach/rebuild/b')).toBe(STACK);
  });

  test('a later group member answers for the earlier ones too', async () => {
    const { h, runs } = pinnedHarness(['a'], ['b', 'c']);

    const summary = await runPlan(planOf(node('a'), node('b'), node('c')), h.deps, OPTS);

    expect(summary.closed).toEqual(['b', 'c']);
    expect(runs).toEqual(['smoke-b', 'smoke-a', 'smoke-c', 'smoke-a', 'smoke-b']);
  });

  // A landing asks only the sinks: a node built on another may change what that
  // one's own check was written against.
  test('work the plan built further on is not asked again', async () => {
    const { h, runs } = pinnedHarness(['early', 'a', 'mine'], ['b']);

    await runPlan(
      planOf(
        node('early'),
        node('a', { needs: ['early'] }),
        node('mine'),
        node('b', { needs: ['mine'] }),
      ),
      h.deps,
      OPTS,
    );

    expect(runs).toEqual(['smoke-b', 'smoke-a']);
  });

  test('their setups run first, and a check two nodes share runs once', async () => {
    const { h, runs } = pinnedHarness(['a', 'x'], ['b']);

    await runPlan(
      planOf(
        node('a', { setup: 'install', accept: { smoke: 'suite' } }),
        node('x', { setup: 'fetch-models', accept: { smoke: 'smoke-x' } }),
        node('b', { setup: 'install', accept: { smoke: 'suite' } }),
      ),
      h.deps,
      OPTS,
    );

    expect(runs).toEqual(['install', 'fetch-models', 'suite', 'smoke-x']);
  });

  // The rebuild stood, and only its auditor had no answer: `pleach audit`
  // publishes that same tree, so nothing is left to rebuild.
  test('a re-audit that closes the rebuild clears its pin', async () => {
    const plan = planOf(
      node('b', {
        accept: { smoke: 'smoke-b', audit: { command: 'audit b', provider: 'codex' } },
      }),
    );
    let egress = 'prose, not a verdict';
    const h = makeHarness({
      closed: new Map([['b', OLD]]),
      refs: { 'refs/pleach/rebuild/b': STACK, 'node/b': OLD },
      changedByNode: { b: ['b.txt'] },
      auditEgress: () => egress,
    });
    expect((await runPlan(plan, h.deps, OPTS)).quarantined).toEqual(['b']);
    expect(h.git.refs.get('refs/pleach/rebuild/b')).toBe(STACK);

    egress = '```tend-audit-result\n{"verdicts":[{"check":"c","verdict":"pass"}]}\n```';
    expect((await auditNode(plan, 'b', h.deps, OPTS)).status).toBe('closed');

    expect(h.git.refs.has('refs/pleach/rebuild/b')).toBe(false);
    expect(rebuildDoneLines(h)).toHaveLength(1);
  });

  test('an ordinary build answers for itself alone', async () => {
    const { h, runs } = pinnedHarness(['a'], []);

    await runPlan(planOf(node('a'), node('b')), h.deps, OPTS);

    expect(runs).toEqual(['smoke-b']);
  });
});
