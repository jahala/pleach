import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// The changelog says every ledger id maps to a test, and the ledger names the
// file. Renaming or removing that file must not leave the item pointing at
// nothing. The items before D8 are a review of the build spec, written before
// pleach had code of its own.

const ROOT = new URL('../../', import.meta.url).pathname;
const LEDGER = readFileSync(join(ROOT, 'docs/ledger.md'), 'utf8');
const FIRST = 8;

const items = LEDGER.split(/\n(?=- \*\*D\d+ |#{2,3} )/).flatMap((text) => {
  const id = Number(/^- \*\*D(\d+) /.exec(text)?.[1]);
  return id >= FIRST ? [{ id: `D${id}`, text }] : [];
});

/** The test files of this repository an item names. */
function named(text: string): string[] {
  return text.match(/\btest\/(?:unit|loop|integration|e2e|umbel)\/[\w./-]+\.(?:ts|sh)/g) ?? [];
}

describe('docs/ledger.md', () => {
  test('every id is used once', () => {
    const ids = items.map(({ id }) => id);
    expect(ids.length).toBeGreaterThan(60);
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
  });

  test('every item names a test, and the file is there', () => {
    const untested = items.filter(({ text }) => named(text).length === 0).map(({ id }) => id);
    const gone = items.flatMap(({ id, text }) =>
      named(text)
        .filter((path) => !existsSync(join(ROOT, path)))
        .map((path) => `${id}: ${path}`),
    );
    expect({ untested, gone }).toEqual({ untested: [], gone: [] });
  });
});
