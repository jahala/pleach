// ledger: D79 — one cap on the nodes in flight across every run of a repository
// (issue #178). The pool itself is proven on the real file system in
// test/integration/worker-slots.test.ts; the subject here is the scheduler: it
// launches only with a slot, gives each back, and waits without hanging.
import { describe, expect, test } from 'bun:test';
import type { Plan } from '../../src/core/plan.ts';
import { runPlan } from '../../src/loop/run-plan.ts';
import { type HarnessOpts, makeHarness, makeNode, SlotPool, stop } from './harness.ts';

const planOf = (source: string, ...ids: string[]): Plan => ({
  goal: 'g',
  source,
  maxConcurrency: 4,
  nodes: ids.map((id) => makeNode({ id })),
});

const OPTS = { repoRoot: '/r', maxWorkers: 2 };

// A world whose workers take a few turns of the event loop, so that launches of
// two runs really overlap.
const world = (pool: SlotPool, over: Partial<HarnessOpts> = {}) =>
  makeHarness({
    slots: pool,
    sleepScript: () => Bun.sleep(0),
    waitScript: async () => {
      await Bun.sleep(1);
      return stop();
    },
    ...over,
  });

describe('worker slots (D79)', () => {
  test('a run stays under the repository cap when its own is higher', async () => {
    const pool = new SlotPool();
    const h = world(pool);

    const summary = await runPlan(planOf('s', 'a', 'b', 'c', 'd', 'e'), h.deps, OPTS);

    expect(summary.closed).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(h.maxConcurrentWorkers).toBe(2);
    expect(pool.taken).toBe(0);
  });

  test('two runs share it, and both finish', async () => {
    const pool = new SlotPool();
    const one = world(pool);
    const two = world(pool);

    const [first, second] = await Promise.all([
      runPlan(planOf('one', 'a', 'b', 'c', 'd'), one.deps, OPTS),
      runPlan(planOf('two', 'x', 'y', 'z'), two.deps, OPTS),
    ]);

    expect(first.closed).toHaveLength(4);
    expect(second.closed).toHaveLength(3);
    expect(pool.peak).toBe(2);
    expect(pool.taken).toBe(0);
  });

  test('a run with no slot says so once, and starts when one is free', async () => {
    const pool = new SlotPool();
    pool.taken = 2;
    let polls = 0;
    const h = world(pool, {
      sleepScript: async () => {
        polls += 1;
        if (polls === 3) pool.taken = 0;
      },
    });

    const summary = await runPlan(planOf('s', 'a'), h.deps, OPTS);

    expect(summary.closed).toEqual(['a']);
    const waits = h.journal.filter((e) => e.event === 'worker-slots-full');
    expect(waits).toEqual([expect.objectContaining({ maxWorkers: 2 })]);
    expect(h.journal.findIndex((e) => e.event === 'worker-slots-full')).toBeLessThan(
      h.journal.findIndex((e) => e.event === 'node-start'),
    );
  });

  test('a stop asked for while it waits ends the run', async () => {
    const pool = new SlotPool();
    pool.taken = 2;
    const h = world(pool, {
      sleepScript: async () => {
        h.stop.requested = true;
      },
    });

    const summary = await runPlan(planOf('s', 'a'), h.deps, OPTS);

    expect(summary.skipped).toEqual(['a']);
    expect(pool.taken).toBe(2);
    expect(h.journal.some((e) => e.event === 'run-stopped')).toBe(true);
  });

  test('so does an abort', async () => {
    const pool = new SlotPool();
    pool.taken = 2;
    const abort = new AbortController();
    const h = world(pool, { sleepScript: async () => abort.abort() });

    const summary = await runPlan(planOf('s', 'a'), h.deps, { ...OPTS, signal: abort.signal });

    expect(summary.skipped).toEqual(['a']);
    expect(pool.closed).toBe(1);
  });

  test('a run that cannot go on gives its slots back', async () => {
    const pool = new SlotPool();
    const h = world(pool);
    const append = h.deps.journal.append;
    h.deps.journal.append = (event) =>
      event.event === 'verdict' ? Promise.reject(new TypeError('disk full')) : append(event);

    await expect(runPlan(planOf('s', 'a', 'b'), h.deps, OPTS)).rejects.toThrow('disk full');

    expect(pool.taken).toBe(0);
    expect(pool.closed).toBe(1);
  });

  test('without a cap no pool is opened', async () => {
    const pool = new SlotPool();
    const h = world(pool);

    await runPlan(planOf('s', 'a'), h.deps, { repoRoot: '/r' });

    expect(pool.opened).toBe(0);
  });
});
