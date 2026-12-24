// W1 narration floor: narrateEvent turns journal events into plain-language
// stderr lines — one per event worth a human's glance, null for noise.
// Blocked-on-human is the shout: it must be unmissable and carry the reason.
import { describe, expect, test } from 'bun:test';
import { markerEvidence } from '../../src/core/evidence.ts';
import { narrateEvent } from '../../src/faces/narrate.ts';

describe('narrateEvent (W1 narration floor)', () => {
  test('run-start names the node count and goal', () => {
    const line = narrateEvent({ event: 'run-start', goal: 'build the thing', nodes: 3 });
    expect(line).toContain('3');
    expect(line).toContain('build the thing');
  });

  // D69 (issue #183): the line named the problem and never the file.
  test('a marker refusal names the files that hold the markers', () => {
    const line = narrateEvent({
      event: 'gate-end',
      node: 'api',
      gate: 'markers',
      attempt: 1,
      exitCode: 1,
      durationMs: 3,
      outputTail: markerEvidence(['src/board.ts', 'src/a b.ts']),
    });
    expect(line).toContain('Conflict markers remain in: src/board.ts, src/a b.ts');
  });

  // D72 (issue #86): a resume counts what it will run and names what it will not.
  test('a resumed run says how many nodes it runs and which are already verified', () => {
    const resumed = { event: 'run-start', goal: 'ship it', nodes: 7, alreadyVerified: ['a', 'b'] };
    const line = narrateEvent(resumed);
    expect(line).toContain('running 5 of 7 node(s)');
    expect(line).toContain('already verified: a, b');
    expect(narrateEvent({ ...resumed, alreadyVerified: [] })).toContain('running 7 node(s)');
  });

  test('node-start is a single plain line', () => {
    expect(narrateEvent({ event: 'node-start', node: 'api' })).toContain('api');
  });

  test('blocked is the shout: NEEDS YOU + node + reason', () => {
    const line = narrateEvent({ event: 'blocked', node: 'api', reason: 'permission prompt' });
    expect(line).toContain('NEEDS YOU');
    expect(line).toContain('api');
    expect(line).toContain('permission prompt');
  });

  test('closed reports the local branch and short sha', () => {
    const line = narrateEvent({ event: 'closed', node: 'api', sha: 'abcdef0123456789' });
    expect(line).toContain('node/api');
    expect(line).toContain('abcdef0');
    expect(line).not.toContain('abcdef0123456789');
    // issue #130: a close is a local branch, never "published" (which reads as remote).
    expect(line).toContain('verified on local branch');
    expect(line).not.toContain('published');
  });

  test('not-closed says the branch is local, not published', () => {
    const line = narrateEvent({ event: 'not-closed', node: 'api' });
    expect(line).toContain('local branch written');
    expect(line).not.toContain('published');
  });

  test('verdict phrases terminal failure with attempts', () => {
    const line = narrateEvent({ event: 'verdict', node: 'api', status: 'failed', attempts: 2 });
    expect(line).toContain('api');
    expect(line).toContain('failed');
    expect(line).toContain('2');
  });

  // D19: a node settled where no gate says why (a gate that could not run, an
  // attempt left unspent — D17) carries the reason in `detail`; the operator
  // reading only stderr must see it, not just that the node failed.
  test('verdict carries its detail when the journal line has one', () => {
    const detail =
      'the environment cannot run the gate; fix the environment, no attempt can: ' +
      'Executable not found in $PATH: "nope"';
    const line = narrateEvent({
      event: 'verdict',
      node: 'api',
      status: 'failed',
      attempts: 1,
      detail,
    });
    expect(line).toContain('✗ api: failed after 1 attempt(s)');
    expect(line).toContain(detail);
  });

  test('verdict without a detail is the one line it always was', () => {
    const line = narrateEvent({ event: 'verdict', node: 'api', status: 'failed', attempts: 2 });
    expect(line).toBe('✗ api: failed after 2 attempt(s)');
  });

  // issue #106: a non-progress verdict carries a computed reason and next step;
  // the operator reading only stderr must see the next action, not just that
  // the node failed.
  test('verdict narrates its reason and next step when the line carries them', () => {
    const line = narrateEvent({
      event: 'verdict',
      node: 'api',
      status: 'failed',
      attempts: 1,
      reason: "'false' failed (exit 1)",
      nextStep: 're-run — the node resumes from quarantine/api',
    });
    expect(line).toContain("'false' failed (exit 1)");
    expect(line).toContain('next: re-run — the node resumes from quarantine/api');
  });

  test('quarantined points at the evidence branch', () => {
    const line = narrateEvent({ event: 'quarantined', node: 'api', branch: 'quarantine/api' });
    expect(line).toContain('quarantine/api');
  });

  test('handback-read-failed names the node, the read exit, and that a note stands in', () => {
    const line = narrateEvent({
      event: 'handback-read-failed',
      node: 'api',
      exitCode: 1,
      outputTail: 'no transcript',
    });
    expect(line).toContain('api');
    expect(line).toContain('1');
    expect(line).toContain('note');
  });

  test('run-end summarizes the buckets', () => {
    const line = narrateEvent({
      event: 'run-end',
      closed: ['a', 'b'],
      failed: ['c'],
      skipped: [],
      partial: [],
      blocked: [],
      quarantined: ['c'],
      alreadyVerified: [],
    });
    expect(line).toContain('2');
    expect(line).toContain('1');
  });

  // ledger: D85 — a halted node was in no bucket the line named, so a halted run
  // ended "0 failed · 0 skipped · 0 blocked" and exited 1.
  test('run-end counts the halted nodes and the ones the ledger declined', () => {
    const none = { closed: [], failed: [], skipped: [], blocked: [], alreadyVerified: [] };
    const line = narrateEvent({ event: 'run-end', ...none, aborted: ['a'], partial: ['b', 'c'] });
    expect(line).toContain('1 aborted');
    expect(line).toContain('2 not closed by the ledger');
  });

  test('diagnostic noise stays out of the narration', () => {
    expect(narrateEvent({ event: 'dispose-failed', node: 'x', detail: 'boom' })).toBeNull();
    expect(narrateEvent({ event: 'unknown-future-event' })).toBeNull();
  });

  // issue #63 — the narration floor speaks the gate events as they happen.
  test('a passing gate-end is one line with the duration in seconds', () => {
    const line = narrateEvent({
      event: 'gate-end',
      node: 'api',
      gate: 'smoke',
      attempt: 1,
      exitCode: 0,
      durationMs: 12300,
    });
    expect(line).toBe('▸ api: smoke passed (12.3s)');
  });

  // ledger: D78 — a gate that read a proof record never looks like one that ran.
  test('a gate answered from a proof record says it did not run', () => {
    const line = narrateEvent({
      event: 'gate-end',
      node: 'api',
      gate: 'audit',
      attempt: 1,
      exitCode: 0,
      durationMs: 900,
      fromRecord: true,
    });
    expect(line).toBe('▸ api: audit passed (0.9s, from the proof record, not run again)');
  });

  test('a refused gate-end names the attempt and the tail first line', () => {
    const line = narrateEvent({
      event: 'gate-end',
      node: 'api',
      gate: 'hygiene',
      attempt: 1,
      exitCode: -1,
      durationMs: 50,
      outputTail: 'secret detected in src/x.ts\nsecond line',
    });
    expect(line).toBe('✗ api: hygiene refused (attempt 1)\nsecret detected in src/x.ts');
  });

  test('a refused gate-end with no tail stays one line', () => {
    const line = narrateEvent({
      event: 'gate-end',
      node: 'api',
      gate: 'marker',
      attempt: 2,
      exitCode: -1,
      durationMs: 1,
    });
    expect(line).toBe('✗ api: marker refused (attempt 2)');
  });

  test('audit-check is one short line per check verdict', () => {
    const line = narrateEvent({
      event: 'audit-check',
      node: 'api',
      check: 'c3',
      verdict: 'fail',
    });
    expect(line).toBe('· api: audit c3: fail');
  });

  // issue #177 — a spawn that failed before any work is retried inside the
  // attempt; the operator reading only stderr sees it is waiting, not failed.
  test('spawn-retry says the spawn failed and it is waiting', () => {
    const line = narrateEvent({
      event: 'spawn-retry',
      node: 'api',
      attempt: 1,
      wait: 0,
      waitMs: 15000,
      detail: 'database is locked',
    });
    expect(line).toContain('api');
    expect(line).toContain('spawn failed');
    expect(line).toContain('15000');
  });

  test('attempt-start is narrated only on attempt 2 and up', () => {
    expect(narrateEvent({ event: 'attempt-start', node: 'api', attempt: 1 })).toBeNull();
    expect(narrateEvent({ event: 'attempt-start', node: 'api', attempt: 2 })).toBe(
      '↻ api: attempt 2',
    );
  });

  test('phase-start is narrated only on attempt 2 and up', () => {
    expect(
      narrateEvent({ event: 'phase-start', node: 'api', attempt: 1, phase: 'impl', index: 1 }),
    ).toBeNull();
    expect(
      narrateEvent({ event: 'phase-start', node: 'api', attempt: 2, phase: 'impl', index: 1 }),
    ).toBe('▸ api: phase impl');
  });

  test('gate-start is never narrated — the status verb carries it', () => {
    expect(narrateEvent({ event: 'gate-start', node: 'api', gate: 'smoke' })).toBeNull();
  });
});

// issue #130: a run and a landing say when their work is on no remote.
describe('narrate — local-only work (issue #130)', () => {
  test('run-end with no remote says the repository has no remote', () => {
    const line = narrateEvent({
      event: 'run-end',
      closed: ['a'],
      failed: [],
      skipped: [],
      partial: [],
      blocked: [],
      alreadyVerified: [],
      localOnly: { nodeBranches: ['node/a'], remotes: 0 },
    });
    expect(line).toContain('no remote');
  });

  test('run-end names the verified branches that exist only on this machine', () => {
    const line = narrateEvent({
      event: 'run-end',
      closed: ['a', 'b'],
      failed: [],
      skipped: [],
      partial: [],
      blocked: [],
      alreadyVerified: [],
      localOnly: { nodeBranches: ['node/a', 'node/b'], remotes: 1 },
    });
    expect(line).toContain('2 verified node branch(es) exist only on this machine');
  });

  test('run-end with everything on a remote prints no local-only warning', () => {
    const line = narrateEvent({
      event: 'run-end',
      closed: ['a'],
      failed: [],
      skipped: [],
      partial: [],
      blocked: [],
      alreadyVerified: [],
      localOnly: { nodeBranches: [], remotes: 1 },
    });
    expect(line).not.toContain('only on this machine');
    expect(line).not.toContain('no remote');
  });

  test('landed ahead of its upstream warns to push', () => {
    const line = narrateEvent({
      event: 'landed',
      branch: 'main',
      sha: 'abc',
      nodes: ['a'],
      localOnly: { aheadOfUpstream: 27 },
    });
    expect(line).toContain('landed on');
    expect(line).toContain('27 commit(s) ahead of its upstream');
  });

  test('landed with no upstream warns there is no upstream', () => {
    const line = narrateEvent({
      event: 'landed',
      branch: 'main',
      sha: 'abc',
      nodes: ['a'],
      localOnly: { aheadOfUpstream: null },
    });
    expect(line).toContain('no upstream');
  });

  test('landed up to date with its upstream prints no warning', () => {
    const line = narrateEvent({
      event: 'landed',
      branch: 'main',
      sha: 'abc',
      nodes: ['a'],
      localOnly: { aheadOfUpstream: 0 },
    });
    expect(line).not.toContain('ahead of its upstream');
    expect(line).not.toContain('no upstream');
  });
});

// P6c (bandung): the narration printed the plan's whole goal paragraph on
// every run and land — the first sentence carries the identity; the rest is
// noise repeated twice per cycle.
describe('narrate clamps the goal to its first sentence', () => {
  const PARAGRAPH =
    'Build the tilth core. Then extract the slicer, wire the assembler, and verify the ' +
    'whole pipeline against the corpus with every edge case the map names.';

  test('run-start keeps only the first sentence', () => {
    const line = narrateEvent({ event: 'run-start', goal: PARAGRAPH, nodes: 3 });
    expect(line).toContain('Build the tilth core.');
    expect(line).not.toContain('extract the slicer');
  });

  test('land-start keeps only the first sentence', () => {
    const line = narrateEvent({ event: 'land-start', goal: PARAGRAPH });
    expect(line).toContain('Build the tilth core.');
    expect(line).not.toContain('extract the slicer');
  });

  test('a one-sentence goal passes through whole', () => {
    const line = narrateEvent({ event: 'run-start', goal: 'ship it', nodes: 1 });
    expect(line).toContain('ship it');
  });
});

describe('narration — a refused landing merge (D28)', () => {
  // ledger: D28 — a refusal is narrated as a refusal, never as a conflict.
  test('land-merge-refused names the ref and says it was refused', () => {
    const line = narrateEvent({ event: 'land-merge-refused', ref: 'node/one', outputTail: 'no' });
    expect(line).toContain('node/one');
    expect(line).toContain('refused');
    expect(line).not.toContain('conflict');
  });
});

// issue #124 — a land refusal that ran a command and went red prints that
// command's output tail under the line naming the culprit, so the operator
// reads WHY the gate said no, not just that it did.
describe('narration — a land refusal shows the failing command output', () => {
  test('a culprit line prints the failing smoke output tail', () => {
    const line = narrateEvent({
      event: 'land-culprit',
      node: 'extractor.c12',
      command: "bash -lc 'tend2 verify …'",
      outputTail: 'c0 error — payload drift: file of record is 89800c78681c',
    });
    expect(line).toContain('extractor.c12');
    expect(line).toContain('fails when it lands with the others');
    expect(line).toContain('payload drift');
  });

  test('a culprit line without a tail stays one line', () => {
    const line = narrateEvent({ event: 'land-culprit', node: 'a', command: 'test-a' });
    expect(line).toBe("✗ culprit: a — 'test-a' fails when it lands with the others");
  });

  test('a land setup failure prints the setup command output tail', () => {
    const line = narrateEvent({
      event: 'land-setup-failed',
      command: 'install-deps',
      exitCode: 1,
      outputTail: 'npm ERR! registry down',
    });
    expect(line).toContain('install-deps');
    expect(line).toContain('registry down');
  });

  test('land-integrity-failed prints what the culprit-free stack said (issue #124)', () => {
    const line = narrateEvent({
      event: 'land-integrity-failed',
      outputTail: 'error TS2345: Argument of type string',
    });
    expect(line).toContain('culprit-free stack also fails');
    expect(line).toContain('error TS2345');
  });
});
