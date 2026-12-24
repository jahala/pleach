// D72 (issues #86, #87): the first line of a run says what it will do and which
// build of pleach does it. A resume used to open with the plan's whole size, and
// the ancestors a close implies were reported as closed by a run that never
// touched them.
import { describe, expect, test } from 'bun:test';
import { PlanSchema } from '../../src/core/plan.ts';
import { foldRunState } from '../../src/core/run-state.ts';
import { runPlan } from '../../src/loop/run-plan.ts';
import { makeHarness } from './harness.ts';

const SOURCE = 'docs/tend2/resume.tend2.html';
const SHA = 'cd34'.repeat(10);
const PLAN = PlanSchema.parse({
  goal: 'g',
  source: SOURCE,
  nodes: [
    { id: 'a', work: { prompt: 'a' } },
    { id: 'b', needs: ['a'], work: { prompt: 'b' } },
    { id: 'c', work: { prompt: 'c' } },
  ],
});

// The ledger names b alone; b's commit holds a's work, so a never runs either.
function resumed() {
  return makeHarness({ closed: new Map([['b', SHA]]), changedByNode: { c: ['c.txt'] } });
}

describe('a resumed run', () => {
  test('names every node it will not run, on its first line and in its summary', async () => {
    const h = resumed();
    const summary = await runPlan(PLAN, h.deps, { repoRoot: '/r' });

    const start = h.journal.find((e) => e.event === 'run-start');
    expect(start).toMatchObject({ nodes: 3, alreadyVerified: ['a', 'b'] });
    expect(summary.closed).toEqual(['c']);
    expect(summary.alreadyVerified).toEqual(['a', 'b']);
  });

  test('is read by `pleach status` as finished, with nothing skipped', async () => {
    const h = resumed();
    await runPlan(PLAN, h.deps, { repoRoot: '/r' });

    const atStart = h.journal.slice(0, h.journal.findIndex((e) => e.event === 'run-start') + 1);
    const ids = PLAN.nodes.map((n) => n.id);
    const statuses = (lines: typeof h.journal) => {
      const { nodes } = foldRunState(lines, SOURCE, ids);
      return ids.map((id) => nodes[id]?.status);
    };
    expect(statuses(atStart)).toEqual(['verified', 'verified', 'pending']);
    expect(statuses(h.journal)).toEqual(['verified', 'verified', 'closed']);
  });
});

test('the run and its receipts name the build that made them', async () => {
  const h = resumed();
  await runPlan(PLAN, h.deps, { repoRoot: '/r', pleachVersion: '1.0.0+a5c7b4f' });
  expect(h.journal.find((e) => e.event === 'run-start')?.pleachVersion).toBe('1.0.0+a5c7b4f');
  expect(h.receipts.get('c')?.facts.pleachVersion).toBe('1.0.0+a5c7b4f');
});
