// ledger: D78 — a tree is proven once (jahala/pleach#129). Cites the umbrella's
// contract, plotplot contracts/delivery.md, "What a gate may trust", and holds
// each rule pleach owes: the first gate executes and its record's digest is
// kept; the audit is offered that digest when the execution was long, and its
// auditor judges either way; the land gate is offered the digest a sealed close
// carries; and what was read and not run is said.
//
// Whether a record answers is the verifier's decision (tree, claim, verifier,
// runner, platform). These tests hold what pleach offers and what it reports;
// test/integration/proof-record.test.ts asks the real tend2.
import { describe, expect, test } from 'bun:test';
import { PlanSchema } from '../../src/core/plan.ts';
import { landPlan } from '../../src/loop/land.ts';
import { runPlan } from '../../src/loop/run-plan.ts';
import { type Harness, type HarnessOpts, makeHarness } from './harness.ts';

const OPTS = { repoRoot: '/r', pleachVersion: '0.0.1-test' };
const DIGEST = `sha256:${'ab'.repeat(32)}`;
const VERIFY = 'verify page.html --check 1';
const READ = `tests: 1, from the record of 2026-12-24T10:00:00Z (${DIGEST})`;

const PLAN = PlanSchema.parse({
  goal: 'g',
  source: 's',
  nodes: [
    {
      id: 'a',
      work: { prompt: 'build a' },
      accept: { smoke: VERIFY, audit: { command: `${VERIFY} --audit-egress`, provider: 'codex' } },
    },
  ],
});

const egress = (...reasons: string[]) =>
  `\`\`\`tend-audit-result\n${JSON.stringify({ verdicts: [{ check: 'c1', verdict: 'pass', reasons }] })}\n\`\`\``;

// A verifier that executes, prints its record, and answers from it when offered
// the digest: what tend2 does.
function verifying(over: Partial<HarnessOpts> = {}): {
  h: Harness;
  ran: string[];
  closed: Map<string, string | null>;
} {
  const ran: string[] = [];
  const closed = new Map<string, string | null>();
  const h = makeHarness({
    closed,
    changedByNode: { a: ['a.ts'] },
    execScript: (argv) => {
      const command = argv.join(' ');
      ran.push(command);
      const output = command.includes('--accept-record')
        ? `page.html:c1 stamped — ${READ}\n`
        : `page.html:c1 stamped — tests: 1\n    record: ${DIGEST}\n`;
      return { output, exitCode: 0 };
    },
    ...over,
  });
  return { h, ran, closed };
}

const auditPrompt = (h: Harness): string =>
  h.log.of('send').find((e) => e.detail?.startsWith('audit:'))?.detail ?? '';

const line = (h: Harness, event: string, gate?: string) =>
  h.journal.find((e) => e.event === event && (gate === undefined || e.gate === gate));

describe('the first gate (delivery.md: "always executes")', () => {
  test('is offered nothing, and the digest it printed is journaled and sealed', async () => {
    const { h, ran } = verifying();

    await runPlan(PLAN, h.deps, OPTS);

    expect(ran).toEqual([VERIFY]);
    expect(line(h, 'gate-end', 'smoke')).toMatchObject({ exitCode: 0, record: DIGEST });
    const smoke = h.receipts.get('a')?.facts.gates.find((g) => g.gate === 'smoke');
    expect(smoke?.record).toBe(DIGEST);
  });

  test('that failed keeps no record, whatever it printed', async () => {
    const { h } = verifying({
      execScript: () => ({ output: `record: ${DIGEST}\n`, exitCode: 1 }),
    });

    await runPlan(PLAN, h.deps, OPTS);

    expect(line(h, 'gate-end', 'smoke')).not.toHaveProperty('record');
  });
});

describe('the audit (delivery.md: "Independence stays where it is cheap")', () => {
  test('executes when the recorded execution was short', async () => {
    const { h } = verifying();

    await runPlan(PLAN, h.deps, OPTS);

    expect(auditPrompt(h)).toContain(`${VERIFY} --audit-egress\n`);
    expect(auditPrompt(h)).not.toContain('--accept-record');
    expect(line(h, 'verdict')).not.toHaveProperty('fromRecord');
  });

  test('is offered the digest when it was long; the auditor still judges, and the verdict says what was read', async () => {
    const { h } = verifying({ auditEgress: () => egress(READ) });

    await runPlan(PLAN, h.deps, { ...OPTS, auditReadsFromMs: 0 });

    expect(auditPrompt(h)).toContain(`${VERIFY} --audit-egress --accept-record ${DIGEST}\n`);
    expect(line(h, 'gate-end', 'audit')).toMatchObject({ exitCode: 0, fromRecord: true });
    expect(line(h, 'verdict')).toMatchObject({ status: 'done', fromRecord: ['audit'] });
    // The question a later re-audit is compared with is the plan's own.
    expect(h.receipts.get('a')?.facts.auditCommand).toBe(`${VERIFY} --audit-egress`);
  });

  test('offered a digest the verifier would not take, it executed, and says nothing else', async () => {
    const { h } = verifying({ auditEgress: () => egress('tests: 1') });

    await runPlan(PLAN, h.deps, { ...OPTS, auditReadsFromMs: 0 });

    expect(line(h, 'gate-end', 'audit')).not.toHaveProperty('fromRecord');
    expect(line(h, 'verdict')).not.toHaveProperty('fromRecord');
  });

  test('of another command is never offered it', async () => {
    const { h } = verifying();
    const plan = PlanSchema.parse({
      ...PLAN,
      nodes: [
        {
          ...PLAN.nodes[0],
          accept: { smoke: VERIFY, audit: { command: 'judge a', provider: 'codex' } },
        },
      ],
    });

    await runPlan(plan, h.deps, { ...OPTS, auditReadsFromMs: 0 });

    expect(auditPrompt(h)).not.toContain('--accept-record');
  });
});

describe('the land gate (delivery.md: "reads the record when it is the same tree")', () => {
  async function verified(): Promise<ReturnType<typeof verifying>> {
    const world = verifying();
    await runPlan(PLAN, world.h.deps, OPTS);
    world.closed.set('a', world.h.git.refs.get('node/a') ?? null);
    world.ran.length = 0;
    return world;
  }

  test('offers the digest the close sealed, and says what was read', async () => {
    const { h, ran } = await verified();

    await landPlan(PLAN, h.deps, OPTS);

    expect(ran).toEqual([`${VERIFY} --accept-record ${DIGEST}`]);
    expect(line(h, 'landed')).toMatchObject({ fromRecord: [VERIFY] });
    // The command the journal names is the plan's.
    expect(line(h, 'land-gate')).toMatchObject({ commands: [VERIFY] });
  });

  // "A record the conductor did not see written is never trusted": the digest
  // counts only from a receipt that still hashes to its seal and that the
  // sink's own commit names.
  test('offers nothing from a receipt that was edited after the close', async () => {
    const { h, ran } = await verified();
    const receipt = h.receipts.get('a');
    const smoke = receipt?.facts.gates.find((g) => g.gate === 'smoke');
    if (receipt === undefined || smoke === undefined) throw new TypeError('no smoke was sealed');
    smoke.record = `sha256:${'cd'.repeat(32)}`;

    await landPlan(PLAN, h.deps, OPTS);

    expect(ran).toEqual([VERIFY]);
  });

  test("offers nothing from a receipt the sink's commit does not name", async () => {
    const { h, ran } = await verified();
    for (const ref of [...h.git.commitMessages.keys()]) h.git.commitMessages.set(ref, 'another');

    await landPlan(PLAN, h.deps, OPTS);

    expect(ran).toEqual([VERIFY]);
    expect(line(h, 'landed')).not.toHaveProperty('fromRecord');
  });
});
