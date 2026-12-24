import { describe, expect, test } from 'bun:test';
import type { Plan } from '../../src/core/plan.ts';
import type { WorkerResult } from '../../src/loop/deps.ts';
import { runPlan } from '../../src/loop/run-plan.ts';
import { makeHarness, makeNode, stop } from './harness.ts';

// ledger: D59 — a ledger that throws settles its node; it never ends the run.
// A node's promise must not reject: one that does takes the scheduler with it
// while the other nodes' workers and worktrees are still live.

function planOf(...nodes: Plan['nodes']): Plan {
  return { source: 'feat', goal: 'g', nodes } as unknown as Plan;
}

describe('a ledger that throws', () => {
  test('on a failed verdict: the run ends normally and the node keeps its receipt', async () => {
    const h = makeHarness({
      waitScript: (ctx) => (ctx.node === 'bad' ? stop({ reason: 'dead' }) : stop()),
      emitDecision: (v) => {
        if (v.status !== 'done') throw new Error('ledger offline');
        return { closed: true };
      },
    });
    const summary = await runPlan(
      planOf(makeNode({ id: 'bad' }), makeNode({ id: 'good' })),
      h.deps,
      {
        repoRoot: '/r',
        maxConcurrency: 2,
      },
    );
    expect(summary.failed).toEqual(['bad']);
    expect(summary.closed).toEqual(['good']);
    expect(h.receipts.get('bad')).toBeDefined();
    expect(h.log.count('dispose', 'bad')).toBe(1);
    expect(h.journal.filter((e) => e.event === 'ledger-failed')).toEqual([
      { event: 'ledger-failed', node: 'bad', status: 'dead', detail: 'ledger offline' },
    ]);
  });

  test('on a done verdict: the node fails, its published commit keeps a receipt, the run ends', async () => {
    const h = makeHarness({
      emitDecision: () => {
        throw new Error('ledger offline');
      },
    });
    const summary = await runPlan(planOf(makeNode({ id: 'a' })), h.deps, { repoRoot: '/r' });
    expect(summary.failed).toEqual(['a']);
    expect(summary.closed).toEqual([]);
    // The commit's trailer pins a receipt hash, so the receipt must resolve.
    const message = h.git.commitMessages.get('node/a') ?? '';
    const sha = h.receipts.get('a')?.sha256;
    expect(sha).toBeDefined();
    expect(message).toContain(`receipt-sha256: ${sha}`);
    expect(h.journal.at(-1)?.event).toBe('run-end');
  });
});

// ledger: D59 — when the run itself cannot go on, nothing is left running.
test('a journal that stops taking lines ends the run after every other tree settled', async () => {
  const h = makeHarness({
    // 'slow' never answers; the harness ends its wait when the run aborts.
    waitScript: (ctx) =>
      ctx.node === 'bad' ? stop({ reason: 'dead' }) : new Promise<WorkerResult>(() => {}),
  });
  const append = h.deps.journal.append;
  h.deps.journal.append = async (event) => {
    if (event.event === 'verdict' && event.node === 'bad') throw new Error('disk full');
    await append(event);
  };
  const run = runPlan(planOf(makeNode({ id: 'bad' }), makeNode({ id: 'slow' })), h.deps, {
    repoRoot: '/r',
    maxConcurrency: 2,
  });
  await expect(run).rejects.toThrow('disk full');
  expect(h.log.count('dispose', 'slow')).toBe(1);
  expect(h.receipts.get('slow')?.facts.status).toBe('aborted');
});
