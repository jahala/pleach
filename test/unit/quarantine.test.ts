// D75 (issue #179): which quarantine branches a later close has replaced. The
// answer deletes somebody's work, so every doubt keeps the branch.
import { describe, expect, test } from 'bun:test';
import { claimOf, reasonToKeep } from '../../src/core/quarantine.ts';
import { mintReceipt, type Receipt } from '../../src/core/receipt.ts';

const SHA = 'ab12'.repeat(10);
const BRANCH = { branch: 'quarantine/a', sha: SHA, message: '' };

function receipt(status: 'done' | 'failed', attempts: number, over: Partial<Receipt> = {}) {
  const minted = mintReceipt({
    node: 'a',
    source: 'plan.html',
    status,
    attempts,
    provider: 'claude',
    acceptance: {},
    gates: [],
    degraded: [],
    stagedFiles: 1,
    telemetry: {},
    durationMs: 1,
    pleachVersion: '1.0.0',
    redaction: 'off',
  });
  return { ...minted, ...over };
}

const wrote = receipt('failed', 1, { refs: { quarantineSha: SHA } });

describe('a quarantine branch may go', () => {
  test('once the node closed, or a later failure kept a tree of its own', () => {
    expect(reasonToKeep(BRANCH, wrote, receipt('done', 2))).toBeUndefined();
    const newer = receipt('failed', 2, { refs: { quarantineSha: 'cd34'.repeat(10) } });
    expect(reasonToKeep(BRANCH, wrote, newer)).toBeUndefined();
  });
});

describe('a quarantine branch stays', () => {
  test('when pleach has no record of the tree at its tip', () => {
    expect(reasonToKeep(BRANCH, null, receipt('done', 2))).toContain('not a tree pleach recorded');
    const elsewhere = { ...BRANCH, sha: 'ef56'.repeat(10) };
    expect(reasonToKeep(elsewhere, wrote, receipt('done', 2))).toContain('not a tree');
  });

  test("while it is the node's only work", () => {
    expect(reasonToKeep(BRANCH, wrote, wrote)).toContain('latest work');
    expect(reasonToKeep(BRANCH, wrote, receipt('failed', 2))).toContain('kept no tree');
  });

  test('when the later close is another plan’s node of the same name', () => {
    const { facts, ...rest } = receipt('done', 2);
    const other = { ...rest, facts: { ...facts, source: 'other.html' } };
    expect(reasonToKeep(BRANCH, wrote, other)).toContain('other.html');
  });

  test('while somebody has it checked out', () => {
    const open = { ...BRANCH, openAt: '/w/look' };
    expect(reasonToKeep(open, wrote, receipt('done', 2))).toContain('/w/look');
  });
});

test('a branch names its node, with or without the suffix a busy one falls back to', () => {
  const sha256 = 'f'.repeat(64);
  const message = `pleach: a.2 quarantined\n\nreceipt-sha256: ${sha256}\n`;
  const claim = claimOf({ branch: 'quarantine/a.2', sha: SHA, message });
  expect(claim).toEqual({ nodes: ['a.2', 'a'], receiptSha256: sha256 });
});
