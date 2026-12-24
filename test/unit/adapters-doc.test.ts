import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

// docs/adapters.md prints the two interfaces a person implements to bring their
// own runner or ledger, and says each is "the full interface". It had lost three
// fields of WorkerResult. The code is the truth: the doc must print the same
// members, comments aside.

const DOC = readFileSync(new URL('../../docs/adapters.md', import.meta.url), 'utf8');
const DEPS = readFileSync(new URL('../../src/loop/deps.ts', import.meta.url), 'utf8');

/** One exported interface's text without its comments, one member per line. */
function members(source: string, name: string): string[] {
  const start = source.indexOf(`export interface ${name} {`);
  if (start === -1) return [];
  return source
    .slice(start, source.indexOf('\n}', start))
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, '').trim())
    .filter((line) => line !== '');
}

describe('docs/adapters.md prints the ports as the code has them', () => {
  for (const name of ['WorkerJob', 'RunnerSeam', 'Worker', 'WorkerResult', 'LedgerSeam']) {
    test(name, () => {
      expect(members(DEPS, name).length).toBeGreaterThan(1);
      expect(members(DOC, name)).toEqual(members(DEPS, name));
    });
  }
});
