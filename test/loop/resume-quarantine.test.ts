// ledger: D17 — a re-run resumes from the quarantined tree. An aborted or
// failed node hands its work back on `quarantine/<id>` (D11, D16); today the
// next `pleach run` isolates that node from its dependencies alone, so the
// tree the worker actually wrote is preserved for a human and rebuilt from
// nothing by the conductor (jahala/pleach#91).
//
// Resuming is the one with rules. A quarantined tree was NEVER gated — no
// marker scan, no hygiene, no smoke, no audit ran over it — so the only thing
// trusted about it is that it is the worker's own work. The resumed attempt
// re-runs the whole ladder, and the close records `facts.base` inside the
// sealed envelope, so a close that stood on a quarantine stays distinguishable
// from one that built its own tree forever (the umbrella's receipt predicate
// reads it). The quarantine is the CHECKOUT base — baseRefs[0] — and the
// dependencies merge on top of it exactly as they do for a fresh isolation.
// `--fresh` opts out and leaves today's behaviour untouched.
import { describe, expect, test } from 'bun:test';
import { PlanSchema } from '../../src/core/plan.ts';
import { canonicalJson, mintReceipt, type Receipt, rehash } from '../../src/core/receipt.ts';
import type { RunSummary } from '../../src/loop/deps.ts';
import { runPlan } from '../../src/loop/run-plan.ts';
import { type Harness, type HarnessOpts, makeHarness, stop } from './harness.ts';

const OPTS = { repoRoot: '/r', pleachVersion: '0.0.1-test' };
const SOURCE = 'docs/tend2/nothing-is-lost.tend2.html';
const SMOKE = 'bun test';
const SETUP = 'bun install';
const AUDIT = { command: 'bash git-audit.sh c5', provider: 'codex' };

// The sha `quarantine/x` resolves to — the tree the interrupted attempt left.
const QSHA = 'ab12'.repeat(10);
// A dependency's closed commit, so the merge order is observable.
const ASHA = 'cd34'.repeat(10);

interface Shape {
  // Refs the repo already holds when the run starts.
  refs?: Record<string, string>;
  // The `--fresh` flag: re-isolate, do not resume.
  fresh?: boolean;
  // Conflict markers the resumed tree carries — the gate the quarantine never ran.
  markers?: string[];
  maxAttempts?: number;
}

function nodeSpec(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    work: { prompt: `build ${id}` },
    setup: SETUP,
    accept: { smoke: SMOKE, audit: AUDIT },
    policy: { maxAttempts: 2 },
    ...over,
  };
}

function harnessFor(shape: Shape, extra: HarnessOpts = {}): Harness {
  return makeHarness({
    ...(shape.refs !== undefined ? { refs: shape.refs } : {}),
    ...(shape.markers !== undefined ? { markersByNode: { x: shape.markers } } : {}),
    ...extra,
  });
}

// A single node with no needs: the quarantine is the whole base.
async function runOne(h: Harness, shape: Shape): Promise<RunSummary> {
  return runPlan(
    PlanSchema.parse({
      goal: 'g',
      source: SOURCE,
      nodes: [nodeSpec('x', { policy: { maxAttempts: shape.maxAttempts ?? 2 } })],
    }),
    h.deps,
    { ...OPTS, ...(shape.fresh === true ? { fresh: true } : {}) },
  );
}

// `a` is already verified; `b` needs it and has a quarantine of its own.
async function runDependent(h: Harness, shape: Shape): Promise<RunSummary> {
  return runPlan(
    PlanSchema.parse({
      goal: 'g',
      source: SOURCE,
      nodes: [nodeSpec('a'), nodeSpec('b', { needs: ['a'] })],
    }),
    h.deps,
    { ...OPTS, ...(shape.fresh === true ? { fresh: true } : {}) },
  );
}

// The baseRefs each isolate was asked for, in order — the whole claim about
// where a resumed tree is checked out from and what merges onto it.
function bases(h: Harness): string[][] {
  const seen: string[][] = [];
  const inner = h.deps.isolate.isolate;
  h.deps.isolate.isolate = (node, start) => {
    seen.push([...start.base, ...(start.work !== undefined ? [start.work] : [])]);
    return inner(node, start);
  };
  return seen;
}

// What the builder was actually told, in send order.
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

function gateLadder(h: Harness, node: string): { gate: string; exitCode: number }[] {
  return receiptOf(h, node).facts.gates.map((g) => ({ gate: g.gate, exitCode: g.exitCode }));
}

function refusedLines(h: Harness): Record<string, unknown>[] {
  return h.journal.filter((e) => e.event === 'resume-refused');
}

function resumeLines(h: Harness): Record<string, unknown>[] {
  return h.journal.filter((e) => e.event === 'resumed-from-quarantine');
}

// The sealed facts with the only non-deterministic field flattened: two runs
// that behaved identically produce the same bytes here.
function sealedFacts(h: Harness, node: string): string {
  return canonicalJson({ ...receiptOf(h, node).facts, durationMs: 0 });
}

// A phase list whose FIRST entry is not its red one — the shape a plan takes
// after a phase is inserted ahead of the cycle. An index recorded against the
// old list cannot name this list's red.
const MOVED_PHASES = {
  test: 'runtests',
  phases: [
    { phase: 'impl', prompt: 'implement x' },
    { phase: 'red', prompt: 'write x its failing test' },
    { phase: 'green', prompt: 'confirm x' },
  ],
};

// The phase test command: non-zero the first time (a red must fail), zero the
// second (a green must pass) — one honest cycle. Everything else passes.
function redThenGreen(): (argv: readonly string[]) => { output: string; exitCode: number } {
  let runs = 0;
  return (argv) => {
    if (argv[0] !== 'runtests') return { output: '', exitCode: 0 };
    runs += 1;
    return runs === 1
      ? { output: 'FAIL test/x.test.ts', exitCode: 1 }
      : { output: 'ok 1 x', exitCode: 0 };
  };
}

describe('a re-run resumes from the quarantined tree (D17)', () => {
  test('the quarantine is the checkout base, and the close records it forever', async () => {
    const h = harnessFor({ refs: { 'quarantine/x': QSHA } });
    const seen = bases(h);

    const summary = await runOne(h, {});

    expect(summary.closed).toEqual(['x']);
    // Repo HEAD, then the quarantined tree on top: the verified state comes
    // first, so what the builders added to it can be told apart (D61).
    expect(seen).toEqual([['HEAD', QSHA]]);

    // The operator reads the journal, not the source, to learn that a close
    // stood on work an earlier attempt left behind.
    expect(resumeLines(h)).toHaveLength(1);
    expect(resumeLines(h)[0]).toMatchObject({ node: 'x', sha: QSHA });

    // Sealed INSIDE the envelope: what was judged is a fact of the close.
    const receipt = receiptOf(h, 'x');
    expect(receipt.facts.base).toEqual({ kind: 'quarantine', sha: QSHA });
    expect(rehash(receipt)).toBe(true);
  });

  test('it merges on top of the verified dependencies', async () => {
    const h = harnessFor(
      { refs: { 'node/a': ASHA, 'quarantine/b': QSHA } },
      { closed: new Map([['a', ASHA]]) },
    );
    const seen = bases(h);

    const summary = await runDependent(h, {});

    expect(summary.closed).toEqual(['b']);
    expect(summary.alreadyVerified).toEqual(['a']);
    // The verified dependency first, the quarantine merged onto it — a resumed
    // node stands on the same verified work a fresh one would have.
    expect(seen).toEqual([['node/a', QSHA]]);
    expect(receiptOf(h, 'b').facts.base).toEqual({ kind: 'quarantine', sha: QSHA });
  });

  test('nothing about the quarantine is trusted: the whole ladder runs', async () => {
    const h = harnessFor({ refs: { 'quarantine/x': QSHA } });

    const summary = await runOne(h, {});

    expect(summary.closed).toEqual(['x']);
    // The gates below are the gates of a RESUMED attempt — without this the
    // assertion would hold for a fresh isolation and prove nothing.
    expect(receiptOf(h, 'x').facts.base).toEqual({ kind: 'quarantine', sha: QSHA });
    // Every gate a fresh isolation runs, run over a tree that was never gated.
    expect(gateLadder(h, 'x')).toEqual([
      { gate: 'setup', exitCode: 0 },
      { gate: 'marker', exitCode: 0 },
      { gate: 'hygiene', exitCode: 0 },
      { gate: 'smoke', exitCode: 0 },
    ]);
    // The cross-provider gate is not a formality a resume may skip.
    expect(h.log.count('spawn:audit', 'x')).toBe(1);
    expect(receiptOf(h, 'x').facts.audit).toEqual([{ check: 'c', verdict: 'pass', reasons: [] }]);
  });

  test('a marker the quarantine carried still fails the node', async () => {
    // The gate that was never run over this tree is the gate that catches it:
    // one attempt, so the failure is the marker scan and nothing else.
    const h = harnessFor({ refs: { 'quarantine/x': QSHA }, markers: ['src/f.ts'] });

    const summary = await runOne(h, { maxAttempts: 1 });

    expect(summary.failed).toEqual(['x']);
    expect(h.emitted.find((v) => v.node === 'x')?.evidence.gate).toEqual({
      ran: 'marker',
      exitCode: -1,
    });
    expect(gateLadder(h, 'x')).toEqual([
      { gate: 'setup', exitCode: 0 },
      { gate: 'marker', exitCode: -1 },
    ]);
    // A resumed close is distinguishable whichever way it went.
    expect(receiptOf(h, 'x').facts.base).toEqual({ kind: 'quarantine', sha: QSHA });
  });

  test('a second run resumes from the quarantine the first one wrote', async () => {
    // The whole class in one harness: no seeded ref, no seeded sha. The first
    // run fails its smoke and quarantines the tree it built; the second finds
    // that branch, stands on it, and closes green — which is the only thing a
    // conductor that keeps work can do with it.
    let attemptRun = 1;
    const h = makeHarness({
      // What the interrupted attempt wrote — the tree the quarantine keeps and
      // the stat the next worker is shown.
      changedByNode: { x: ['work.out'] },
      execScript: (argv) =>
        argv.join(' ') === SMOKE
          ? { output: 'FAIL test/x.test.ts\n', exitCode: attemptRun === 1 ? 1 : 0 }
          : { output: '', exitCode: 0 },
    });
    const seen = bases(h);

    const first = await runOne(h, { maxAttempts: 1 });
    expect(first.failed).toEqual(['x']);
    const quarantined = h.git.refs.get('quarantine/x');
    expect(quarantined).toBeDefined();

    attemptRun = 2;
    const second = await runOne(h, { maxAttempts: 1 });

    expect(second.closed).toEqual(['x']);
    // The first run built from HEAD; the second stood on what it left behind.
    expect(seen).toEqual([['HEAD'], ['HEAD', quarantined as string]]);
    expect(resumeLines(h)).toHaveLength(1);
    expect(receiptOf(h, 'x').facts.base).toEqual({
      kind: 'quarantine',
      sha: quarantined as string,
    });
    // And the worker that picked it up was told what was in the tree.
    const prompt = prompts(h, 'x').at(-1) ?? '';
    expect(prompt).toContain(`resuming work interrupted at ${quarantined}`);
    expect(prompt).toContain('work.out');
  });

  test('the first prompt carries the interruption as evidence', async () => {
    const h = harnessFor({ refs: { 'quarantine/x': QSHA } });

    await runOne(h, {});

    const first = prompts(h, 'x')[0] ?? '';
    expect(first).toContain('build x'); // the node's own work, not replaced
    expect(first).toContain('resuming work interrupted at');
    expect(first).toContain(QSHA);
  });
});

// ledger: D38 — a conductor's commit on top of the quarantine is resumed from.
// The interrupted close's own account: it kept the tree at RECORDED, and the
// branch has since moved. What the branch moved TO decides whether the resume
// stands on it (a conductor's commit on top) or refuses it (a rewrite elsewhere).
const RECORDED = '56ef'.repeat(10);
const TIP = '78ab'.repeat(10);
const UNRELATED = '90cd'.repeat(10);

function interruptedReceipt(): Receipt {
  return mintReceipt({
    node: 'x',
    source: SOURCE,
    status: 'aborted',
    attempts: 1,
    provider: 'claude',
    gates: [],
    acceptance: { smoke: SMOKE, audit: AUDIT.command },
    degraded: [],
    stagedFiles: 1,
    telemetry: {},
    durationMs: 1,
    pleachVersion: '0.0.1-test',
    redaction: 'plotplot',
  });
}

describe("a conductor's commit on top of the quarantine is kept (D17)", () => {
  test('the resume stands on the tip and records that it moved', async () => {
    const h = harnessFor(
      { refs: { 'quarantine/x': TIP } },
      {
        receiptsSeed: {
          x: {
            ...interruptedReceipt(),
            refs: { quarantineBranch: 'quarantine/x', quarantineSha: RECORDED },
          },
        },
        isAncestor: (ancestor, descendant) => ancestor === RECORDED && descendant === TIP,
      },
    );
    const seen = bases(h);

    const summary = await runOne(h, {});

    expect(summary.closed).toEqual(['x']);
    // The checkout base is the TIP the conductor left, not the sha the receipt
    // recorded — the fix on top of the quarantined tree is part of the work.
    expect(seen).toEqual([['HEAD', TIP]]);
    // The journal names the tip actually used, and that it moved past the
    // recorded sha, so a conductor-amended resume stays distinguishable.
    expect(resumeLines(h)).toHaveLength(1);
    expect(resumeLines(h)[0]).toMatchObject({ node: 'x', sha: TIP, moved: true });
    // Sealed the same way: the base is the tip, marked moved.
    const receipt = receiptOf(h, 'x');
    expect(receipt.facts.base).toEqual({ kind: 'quarantine', sha: TIP, moved: true });
    expect(rehash(receipt)).toBe(true);
    // And the first prompt names the tip the worker is actually standing in.
    expect(prompts(h, 'x')[0]).toContain(`resuming work interrupted at ${TIP}`);
  });

  test('a quarantine branch reset to an unrelated commit is refused, with the reason journaled', async () => {
    const h = harnessFor(
      { refs: { 'quarantine/x': UNRELATED } },
      {
        receiptsSeed: {
          x: {
            ...interruptedReceipt(),
            refs: { quarantineBranch: 'quarantine/x', quarantineSha: RECORDED },
          },
        },
        isAncestor: () => false,
      },
    );
    const seen = bases(h);

    const summary = await runOne(h, {});

    // The unrelated tip is not the recorded work, so the seed is refused and
    // the node builds from its dependencies as a first run does.
    expect(summary.closed).toEqual(['x']);
    expect(seen).toEqual([['HEAD']]);
    expect(resumeLines(h)).toEqual([]);
    expect(receiptOf(h, 'x').facts.base).toBeUndefined();
    // The refusal says why: the branch moved somewhere the close's tree does
    // not descend into.
    expect(refusedLines(h)).toHaveLength(1);
    expect(refusedLines(h)[0]).toMatchObject({ node: 'x', sha: UNRELATED });
    expect(refusedLines(h)[0].detail).toContain('does not descend');
  });
});

// ledger: D17 / issue #109 — a phased node quarantined after its red seal,
// resumed on the next run, and closed keeps the handback of the attempt that
// closed it. The red seal is recorded as `facts.redSealedAt`, so the resumed
// attempt re-enters the phase ladder after the red one; whatever phases ran,
// the final message the worker handed back outlives the tree.
const HANDBACK = 'Kept the resumed attempt handback.\n\nTried: 2026-09-15 resumed and closed.\n';

describe('a resumed phased node keeps its handback (issue #109)', () => {
  test('quarantined after its red seal, resumed, closed → the handback is journaled and kept', async () => {
    let attempt = 1;
    let testRuns = 0;
    const h = makeHarness({
      changedByNode: { x: ['test/x.test.ts'] },
      waitScript: (_ctx, waitIndex) =>
        stop({
          filesTouched: waitIndex === 0 ? ['test/x.test.ts'] : [],
          finalMessage: HANDBACK,
        }),
      execScript: (argv) => {
        if (argv[0] === 'runtests') {
          testRuns += 1;
          // One honest red/green cycle: the red must fail, the green must pass.
          return testRuns === 1
            ? { output: 'FAIL x: not implemented', exitCode: 1 }
            : { output: 'ok 1 x', exitCode: 0 };
        }
        if (argv[0] === 'weeder') {
          return attempt === 1
            ? { output: 'FAIL smoke', exitCode: 1 }
            : { output: 'ok smoke', exitCode: 0 };
        }
        return { output: '', exitCode: 0 };
      },
    });

    const plan = () =>
      PlanSchema.parse({
        goal: 'g',
        source: SOURCE,
        nodes: [
          {
            id: 'x',
            work: {
              test: 'runtests',
              phases: [
                { phase: 'red', prompt: 'write the failing test' },
                { phase: 'impl', prompt: 'make it pass' },
                { phase: 'green', prompt: 'run the suite' },
              ],
            },
            accept: { smoke: 'weeder check' },
            policy: { maxAttempts: 1 },
          },
        ],
      });

    const first = await runPlan(plan(), h.deps, OPTS);
    expect(first.failed).toEqual(['x']);
    // The red sealed, and the failed tree was quarantined with that seal.
    expect(h.journal.filter((e) => e.event === 'phase-commit')).toHaveLength(1);
    expect(h.git.refs.get('quarantine/x')).toBeDefined();

    attempt = 2;
    const second = await runPlan(plan(), h.deps, OPTS);
    expect(second.closed).toEqual(['x']);

    // The resumed close kept the handback of the attempt that closed it: the
    // impl and green phases that ran, each under its own heading (issue #125).
    expect(h.journal.filter((e) => e.event === 'resumed-from-quarantine')).toHaveLength(1);
    const handbackEvents = h.journal.filter(
      (e) => e.event === 'gate-artifact' && e.gate === 'handback',
    );
    expect(handbackEvents.length).toBeGreaterThan(0);
    const receipt = h.receipts.get('x');
    const path = receipt?.artifacts?.handback;
    expect(path).toBeDefined();
    expect(h.artifacts.get(path as string)).toBe(`## impl\n${HANDBACK}\n## green\n${HANDBACK}`);
  });
});

describe('opting out leaves the first run’s behaviour (D17)', () => {
  test('--fresh re-isolates from the dependencies alone', async () => {
    const h = harnessFor({ refs: { 'quarantine/x': QSHA } });
    const seen = bases(h);

    const summary = await runOne(h, { fresh: true });

    expect(summary.closed).toEqual(['x']);
    expect(seen).toEqual([['HEAD']]); // ROOT_BASE_REF — the quarantine is ignored
    expect(resumeLines(h)).toEqual([]);
    expect(receiptOf(h, 'x').facts.base).toBeUndefined();
    expect(prompts(h, 'x')[0]).toBe('build x'); // no resume evidence
  });

  test('--fresh with dependencies isolates exactly as a first run does', async () => {
    const h = harnessFor(
      { refs: { 'node/a': ASHA, 'quarantine/b': QSHA } },
      { closed: new Map([['a', ASHA]]) },
    );
    const seen = bases(h);

    await runDependent(h, { fresh: true });

    expect(seen).toEqual([['node/a']]);
    expect(receiptOf(h, 'b').facts.base).toBeUndefined();
  });

  test('a quarantine the node has already superseded is refused', async () => {
    // The branch outlives the close that wrote it: this node failed once, then
    // closed verified, and is pending again only because its acceptance moved.
    // Its old failed tree is still on `quarantine/x`, and standing on it would
    // resurrect work its own verified close already replaced.
    const published = mintReceipt({
      node: 'x',
      source: SOURCE,
      status: 'done',
      attempts: 1,
      provider: 'claude',
      gates: [{ gate: 'smoke', exitCode: 0 }],
      acceptance: { smoke: SMOKE, audit: AUDIT.command },
      degraded: [],
      stagedFiles: 1,
      telemetry: {},
      durationMs: 1,
      pleachVersion: '0.0.1-test',
      redaction: 'plotplot',
    });
    const h = harnessFor(
      { refs: { 'quarantine/x': QSHA } },
      { receiptsSeed: { x: { ...published, refs: { diffRef: ASHA } } } },
    );
    const seen = bases(h);

    const summary = await runOne(h, {});

    expect(summary.closed).toEqual(['x']);
    expect(seen).toEqual([['HEAD']]);
    expect(resumeLines(h)).toEqual([]);
    expect(receiptOf(h, 'x').facts.base).toBeUndefined();
    // And the operator can see the branch was found and not used.
    expect(refusedLines(h)).toHaveLength(1);
    expect(refusedLines(h)[0]).toMatchObject({ node: 'x', sha: QSHA });
  });

  test('a seal the plan’s phase list has moved past is refused', async () => {
    // A recorded seal is an index into a list the PLAN owns, and a plan is
    // edited between runs. This one now opens with the impl phase, so the
    // index the interrupted close recorded no longer names the red the tree
    // holds — re-entering after it would skip a phase that never ran. The tree
    // is kept where it is and the node builds fresh, which is the only reading
    // of that quarantine the current list supports.
    const interrupted = mintReceipt({
      node: 'x',
      source: SOURCE,
      status: 'aborted',
      attempts: 1,
      provider: 'claude',
      gates: [],
      redSealedAt: 0,
      acceptance: { smoke: SMOKE, audit: AUDIT.command },
      degraded: [],
      stagedFiles: 1,
      telemetry: {},
      durationMs: 1,
      pleachVersion: '0.0.1-test',
      redaction: 'plotplot',
    });
    const h = harnessFor(
      { refs: { 'quarantine/x': QSHA } },
      {
        receiptsSeed: {
          x: {
            ...interrupted,
            refs: { quarantineBranch: 'quarantine/x', quarantineSha: QSHA },
          },
        },
        changedByNode: { x: ['test/x.test.ts'] },
        execScript: redThenGreen(),
      },
    );
    const seen = bases(h);

    const summary = await runPlan(
      PlanSchema.parse({
        goal: 'g',
        source: SOURCE,
        nodes: [nodeSpec('x', { work: MOVED_PHASES })],
      }),
      h.deps,
      OPTS,
    );

    expect(summary.closed).toEqual(['x']);
    expect(seen).toEqual([['HEAD']]);
    expect(resumeLines(h)).toEqual([]);
    expect(refusedLines(h)).toHaveLength(1);
    expect(refusedLines(h)[0]).toMatchObject({ node: 'x', sha: QSHA });
    expect(receiptOf(h, 'x').facts.base).toBeUndefined();
    // Every phase ran, the one a stale index would have skipped included.
    expect(prompts(h, 'x')).toEqual(['implement x', 'write x its failing test', 'confirm x']);
  });

  test('a node with no quarantine ref is untouched by any of it', async () => {
    const h = harnessFor({});
    const seen = bases(h);

    const summary = await runOne(h, {});

    expect(summary.closed).toEqual(['x']);
    expect(seen).toEqual([['HEAD']]);
    expect(resumeLines(h)).toEqual([]);
    expect(receiptOf(h, 'x').facts.base).toBeUndefined();
  });

  test('--fresh seals byte-identically to a run that never had a quarantine', async () => {
    const fresh = harnessFor({ refs: { 'quarantine/x': QSHA } });
    await runOne(fresh, { fresh: true });

    const plain = harnessFor({});
    await runOne(plain, {});

    expect(sealedFacts(fresh, 'x')).toBe(sealedFacts(plain, 'x'));
  });
});
