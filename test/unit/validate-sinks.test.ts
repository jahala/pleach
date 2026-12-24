// D70 (issue #181): a plan of many separate ends lands features nothing calls.
// Each node's own tests supply the missing piece, so no gate can see it. The
// plan is the one place the gap shows, so `pleach validate` says so.
import { describe, expect, test } from 'bun:test';
import { PlanSchema } from '../../src/core/plan.ts';
import { planWarnings } from '../../src/core/validate.ts';

const node = (id: string, needs: string[] = []) => ({ id, needs, work: { prompt: id } });
const warningsOf = (nodes: unknown[]) =>
  planWarnings(PlanSchema.parse({ goal: 'g', source: 's', nodes }));

describe('planWarnings: many ends and no joining node', () => {
  test('four ends are named, with the joining node that would prove them together', () => {
    const [warning, ...rest] = warningsOf([node('a'), node('b'), node('c'), node('d')]);
    expect(rest).toEqual([]);
    expect(warning).toContain('4 nodes');
    expect(warning).toContain('a, b, c, d');
    expect(warning).toContain('accept.smoke');
  });

  test('a node that joins them all leaves one end and no warning', () => {
    const ids = ['a', 'b', 'c', 'd', 'e'];
    expect(warningsOf([...ids.map((id) => node(id)), node('join', ids)])).toEqual([]);
  });

  test('three separate ends are ordinary', () => {
    expect(warningsOf([node('a'), node('b'), node('c')])).toEqual([]);
    expect(warningsOf([node('a'), node('b'), node('c'), node('d', ['a'])])).toEqual([]);
  });
});
