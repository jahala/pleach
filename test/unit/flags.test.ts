import { describe, expect, test } from 'bun:test';
import { parseArgv } from '../../src/faces/flags.ts';

// A cap counts nodes, so half of one is a mistake to name (issue #178).
describe('the caps are whole numbers', () => {
  for (const flag of ['--max-concurrency', '--max-workers']) {
    test(`${flag} takes 3 and refuses 0, 1.5 and a word`, () => {
      const { flags } = parseArgv(['run', 'plan.json', flag, '3']);
      expect(flags.maxConcurrency ?? flags.maxWorkers).toBe(3);
      for (const value of ['0', '1.5', 'many']) {
        expect(() => parseArgv(['run', 'plan.json', flag, value])).toThrow(
          `${flag} must be a whole number, 1 or more`,
        );
      }
    });
  }
});
