import { computeLocalOnly } from '../core/local-only.ts';
import type { Node, Plan } from '../core/plan.ts';
import type { Redaction } from '../core/redact.ts';
import { computeRunScope, onlyIds } from '../core/scope.ts';
import { validatePlan } from '../core/validate.ts';
import { unverifiedVerdict } from '../core/verdicts.ts';
import type { ResumedFrom, RunNodeResult } from './attempt.ts';
import { type ClosedSet, resolveBases, seedClosure } from './closed-set.ts';
import type { Close } from './closing.ts';
import type { ConductorDeps, RunSummary } from './deps.ts';
import { isolateStart, rebuildRun, rebuildStart, resumeFrom } from './node-start.ts';
import { PlanInForce, type PlanReload } from './plan-in-force.ts';
import { type Rebuild, reopen } from './redispatch.ts';
import { copyRunJournalOrJournal, journalGapsOrJournal } from './run-journal.ts';
import { runNode } from './run-node.ts';
import { hiringFor } from './sessions.ts';
import { type Settled, settleNode } from './settle-node.ts';

// ── run-plan: the scheduler ──────────────────────────────────────────────────
//
// Drives a validated Plan to a RunSummary. Owns the lock, the closed set, and
// which node runs when. What a node's run is belongs to run-node, and what its
// end leaves behind to settle-node.
//
// Concurrency model: a node is ready when everything it needs is closed and it
// has not run; launch up to the cap; race what is in flight. A node's promise
// resolves only after its tree is disposed, and only then does the closed set
// change, so a dependent never isolates against a still-live worktree
// (ENGINEERING.md concurrency invariants).

export interface RunPlanOpts extends PlanReload {
  repoRoot: string;
  maxConcurrency?: number;
  // The nodes in flight across every run of this repository that names a cap
  // (D79). Absent, this run counts only its own.
  maxWorkers?: number;
  // The conductor's fallback when neither the flag nor the plan caps
  // concurrency. The CONTRACT says cores−2 (plan-schema.md) — the face computes
  // that (the loop stays environment-free) and passes it here.
  defaultConcurrency?: number;
  defaultTimeoutMs?: number;
  // Which build of pleach this is, on the run's first line and in every receipt
  // (D72). Absent (tests, embedders) records an honest dev marker.
  pleachVersion?: string;
  // Teardown signal (D12): stop launching, interrupt in-flight waits, settle
  // what's live (workers killed, trees quarantined/disposed), journal why.
  signal?: AbortSignal;
  // The conductor's idle timeout (D16), handed to every worker wait in the
  // run. The face owns the default; a runner that cannot detect idleness
  // ignores it. Absent leaves the attempt clock as the only bound.
  idleMs?: number;
  // The first provider-error wait (D34); each next wait doubles it.
  providerBackoffMs?: number;
  // The settle window after a worker stops (D35); 0 turns the settle off.
  settleMs?: number;
  // The shortest smoke whose proof record the audit may read instead of
  // executing again (D78). The contract's sixty seconds when absent.
  auditReadsFromMs?: number;
  // The run's second cast (D17): the provider a `dead` attempt is re-cast on,
  // audit diversity re-checked against it. Absent, a dead attempt settles the
  // node rather than spending another attempt on the same outage.
  fallbackProvider?: string;
  // `--fresh` (D17): ignore `quarantine/<id>` and isolate every pending node
  // from its dependencies alone. The default is to resume — a tree an earlier
  // attempt left behind is work, and rebuilding from nothing throws it away.
  fresh?: boolean;
  // Which redaction this run wrote under (issue #107): `plotplot`, or `off`
  // when the operator passed `--no-redact`. Recorded on the run-start line and
  // in every receipt's facts, so a run that wrote without redaction is always
  // visible. The face refuses to start before this when the redactor is
  // missing; the loop just records and composes the injected redactor.
  redaction?: Redaction;
  // `--only` (issue #85): run exactly these named nodes and their unclosed
  // transitive dependencies; nothing else is scheduled. The face parses the
  // flag; the loop expands it against the ledger's closed set. Unknown ids
  // refuse (PlanInvalidError) before the lock.
  only?: string[];
}

export const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes (binding prose).
const FALLBACK_CONCURRENCY = 1; // conservative when no cap is supplied.
// How often a run that found no worker slot looks again (D79).
const SLOT_POLL_MS = 1000;

export async function runPlan(
  plan: Plan,
  deps: ConductorDeps,
  opts: RunPlanOpts,
): Promise<RunSummary> {
  validatePlan(plan, opts.providers); // throws PlanInvalidError — the face maps exit 2.
  // issue #85: an unknown `--only` id is a plan-level refusal, raised before
  // the lock is taken — nothing the ledger says can make it schedulable.
  if (opts.only !== undefined) onlyIds(plan, opts.only);

  const lock = await deps.lock.acquire(opts.repoRoot, plan.source);
  try {
    return await runUnderLock(plan, deps, opts);
  } finally {
    await lock.release();
  }
}

async function runUnderLock(
  plan: Plan,
  deps: ConductorDeps,
  opts: RunPlanOpts,
): Promise<RunSummary> {
  // When the run began, RFC 3339 with ':' as '-' so it can name a file: the
  // key its copy of the journal is kept under at run-end (D21).
  const runId = new Date().toISOString().replaceAll(':', '-');
  const redaction = opts.redaction ?? 'plotplot';
  const pleachVersion = opts.pleachVersion ?? '0.0.0-dev';

  // Defensive copy (M3) — never mutate what the seam returned.
  const closed: ClosedSet = new Map(await deps.ledger.readClosed(plan.source));
  const { rebuilds, lines } = await reopen(plan, deps, opts.repoRoot, closed);
  const implied = seedClosure(plan, closed);
  // Before this run closes anything: what it stands on and will not run.
  const verifiedBefore = new Set(closed.keys());

  // The named ids plus their unclosed dependencies (issue #85), from the seeded
  // closed set, so a node some close already contains never runs again.
  const scope =
    opts.only === undefined ? undefined : computeRunScope(plan, opts.only, new Set(closed.keys()));
  const scoped = scope === undefined ? undefined : new Set(scope.scope);
  const inScope = (id: string): boolean => scoped === undefined || scoped.has(id);

  const idsWhere = (holds: (id: string) => boolean): string[] =>
    plan.nodes.map((n) => n.id).filter((id) => inScope(id) && holds(id));
  const alreadyVerified = idsWhere((id) => verifiedBefore.has(id));

  await deps.journal.append({
    event: 'run-start',
    goal: plan.goal,
    source: plan.source,
    nodes: scope?.scope.length ?? plan.nodes.length,
    alreadyVerified,
    runId,
    pleachVersion,
    redaction,
    ...(scope !== undefined ? { only: scope.only, scope: scope.scope } : {}),
  });
  for (const line of lines) await deps.journal.append(line);
  await journalGapsOrJournal(deps);

  // Startup reconciliation (B1/B2): every closed id a pending node depends on
  // must resolve to a commit now, else halt honestly.
  const pending = plan.nodes.filter((n) => !closed.has(n.id) && inScope(n.id));
  const closedNeeds = pending.flatMap((n) => n.needs).filter((d) => closed.has(d));
  const baseRefs = await resolveBases(deps, opts.repoRoot, closedNeeds, closed, implied);

  const plans = new PlanInForce(plan, deps.journal, opts);
  const ended = new Map<string, Exclude<Settled['as'], 'closed'>>();
  const quarantined = new Set<string>();
  const inflight = new Map<string, Promise<void>>();
  const started = new Set<string>(closed.keys());

  // Raised when the run itself cannot go on (D59), so the workers still out are
  // stopped and their trees settle before the error leaves.
  const halt = new AbortController();
  const signal =
    opts.signal === undefined ? halt.signal : AbortSignal.any([opts.signal, halt.signal]);

  // Every need closed, and every group member it rebuilds after (issue #175).
  const isReady = (node: Node): boolean =>
    inScope(node.id) &&
    !started.has(node.id) &&
    [...node.needs, ...(rebuilds.get(node.id)?.after ?? [])].every((d) => closed.has(d));

  // Run one node to its place in `closed` or `ended`. Rejects only when the run
  // itself cannot go on: the journal refused a line.
  async function runOne(node: Node): Promise<void> {
    const hiring = hiringFor(deps, { source: plan.source, node: node.id });
    const verified = { plan: plans.plan, closed, baseRefs };
    const { result, ...stood } = await runFrom(node, rebuilds.get(node.id), verified, hiring, {
      ...opts,
      signal,
    });
    const settled = await settleNode(
      {
        plan: plans.plan,
        node,
        deps,
        repoRoot: opts.repoRoot,
        pleachVersion,
        redaction,
        ...stood,
      },
      result,
    );
    if (settled.as === 'closed') {
      closed.set(node.id, settled.sha);
      baseRefs.set(node.id, settled.sha); // the immutable commit, not the movable branch
      return;
    }
    ended.set(node.id, settled.as);
    if (settled.as !== 'partial' && settled.quarantined) quarantined.add(node.id);
  }

  const slots =
    opts.maxWorkers === undefined
      ? undefined
      : deps.lock.workerSlots(opts.repoRoot, opts.maxWorkers);

  async function schedule(): Promise<void> {
    let saidFull = false;
    for (;;) {
      let full = false;
      // An operator can recast an auditor or correct a prompt on a node that has
      // not started, without an abort (issue #70).
      await plans.refresh(started);
      // An abort stops new launches; what is in flight settles, its waits
      // interrupted by the same signal, so evidence and teardown still happen.
      while (inflight.size < concurrency(plans.plan, opts) && !signal.aborted) {
        const next = plans.plan.nodes.find(isReady);
        if (next === undefined) break;
        // Undefined without a cap, null when the cap leaves none.
        const slot = await slots?.take();
        // The drain (D16) is decided here, in the same tick as the close that
        // made this node ready: that tick is exactly where an operator's
        // `pleach stop` once lost the race and spawned a worker only to kill it
        // (#67). It gates the launch and nothing else.
        if ((await deps.lock.stopRequested(opts.repoRoot, plan.source)) || signal.aborted) {
          await slot?.release();
          break;
        }
        if (slot === null) {
          full = true;
          break;
        }
        started.add(next.id);
        saidFull = false;
        inflight.set(
          next.id,
          runOne(next).finally(async () => {
            inflight.delete(next.id);
            await slot?.release();
          }),
        );
      }
      if (inflight.size === 0 && !full) return;
      // Other runs hold every slot and this one stands still: say so, once.
      if (inflight.size === 0 && !saidFull) {
        saidFull = true;
        await deps.journal.append({ event: 'worker-slots-full', maxWorkers: opts.maxWorkers });
      }
      await Promise.race([...inflight.values(), ...(full ? [deps.sleep(SLOT_POLL_MS)] : [])]);
    }
  }

  try {
    await schedule();
  } catch (err) {
    // Nothing more launches, and no worker or tree is left running behind the
    // error (D59).
    halt.abort();
    await Promise.allSettled(inflight.values());
    throw err;
  } finally {
    await slots?.close();
  }
  if (opts.signal?.aborted === true) {
    await deps.journal.append({ event: 'run-aborted' });
  }
  // One authoritative read at the end, so a stop that landed after the last
  // launch decision is still recorded and still consumed. An unconsumed marker
  // would drain the next run before it started.
  if (await deps.lock.stopRequested(opts.repoRoot, plan.source)) {
    await deps.journal.append({ event: 'run-stopped' });
    await deps.lock.clearStop(opts.repoRoot, plan.source);
  }

  const endedAs = (as: string): string[] =>
    [...ended].filter(([, e]) => e === as).map(([id]) => id);
  const summary: RunSummary = {
    closed: idsWhere((id) => closed.has(id) && !verifiedBefore.has(id)),
    failed: endedAs('failed'),
    partial: endedAs('partial'),
    skipped: idsWhere((id) => !closed.has(id) && !ended.has(id)),
    blocked: endedAs('blocked'),
    aborted: endedAs('aborted'),
    quarantined: [...quarantined],
    alreadyVerified,
  };
  // The run-end names the copy before the copy is made, so the copy holds it.
  const journalCopy = deps.receipts.runJournalPath(runId);
  // issue #130: say what is true about the state this run leaves — which
  // verified node branches are on no remote, and how many remotes there are.
  // The report is an account of the state, never part of the run: a git read
  // that fails here is journaled after run-end and costs nothing else.
  let localOnly: ReturnType<typeof computeLocalOnly> | undefined;
  let localOnlyError: string | undefined;
  try {
    localOnly = computeLocalOnly(await deps.isolate.localOnlyFacts(opts.repoRoot));
  } catch (err) {
    localOnlyError = err instanceof Error ? err.message : String(err);
  }
  await deps.journal.append({
    event: 'run-end',
    runId,
    ...summary,
    journalCopy,
    ...(localOnly !== undefined ? { localOnly } : {}),
  });
  if (localOnlyError !== undefined) {
    await deps.journal.append({ event: 'local-only-check-failed', detail: localOnlyError });
  }
  await copyRunJournalOrJournal(deps, runId, journalCopy);
  return summary;
}

// The flag, then the plan in force, then the face's fallback.
function concurrency(plan: Plan, opts: RunPlanOpts): number {
  return Math.max(
    1,
    opts.maxConcurrency ?? plan.maxConcurrency ?? opts.defaultConcurrency ?? FALLBACK_CONCURRENCY,
  );
}

// The verified work a node may stand on: the plan in force, what is closed in it,
// and the ref of each closed need.
interface Verified {
  plan: Plan;
  closed: ClosedSet;
  baseRefs: ReadonlyMap<string, string>;
}

// Run a node from where its tree starts. A rebuild stands on the stack its pin
// names, never on a quarantine; any other node resumes the tree an earlier
// attempt left, when there is one it may stand on.
async function runFrom(
  node: Node,
  rebuild: Rebuild | undefined,
  { plan, closed, baseRefs }: Verified,
  deps: ConductorDeps,
  opts: RunPlanOpts,
): Promise<{ result: RunNodeResult } & Pick<Close, 'base' | 'durationMs' | 'spawned'>> {
  const fresh = opts.fresh === true;
  const resumed =
    rebuild === undefined && !fresh ? await resumeFrom(plan, node, deps, opts.repoRoot) : undefined;
  const rebuilt =
    rebuild === undefined
      ? undefined
      : await rebuildRun(plan, node, rebuild, closed, deps, opts.repoRoot);
  const start =
    rebuild === undefined
      ? isolateStart(node, baseRefs, resumed?.sha)
      : rebuildStart(node, baseRefs, rebuild, fresh);
  await deps.journal.append({ event: 'node-start', node: node.id });
  const startedAt = Date.now();
  let spawned = false;
  let result: RunNodeResult;
  try {
    result = await runNode(node, start, deps, {
      defaultTimeoutMs: opts.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS,
      signal: opts.signal,
      idleMs: opts.idleMs,
      providerBackoffMs: opts.providerBackoffMs,
      settleMs: opts.settleMs,
      auditReadsFromMs: opts.auditReadsFromMs,
      fallbackProvider: opts.fallbackProvider,
      resumedFrom: resumed,
      rebuild: rebuilt,
      onSpawn: () => {
        spawned = true;
      },
    });
  } catch (err) {
    // runNode settles every surprise that reaches a tree itself (D23). What
    // escapes it is a refusal before the first attempt, which settles like any
    // node that never had a tree.
    result = {
      verdict: unverifiedVerdict(node, 'failed', 0),
      verdictDetail: err instanceof Error ? err.message : String(err),
    };
  }
  return { result, base: baseOf(resumed, rebuild), durationMs: Date.now() - startedAt, spawned };
}

function baseOf(resumed: ResumedFrom | undefined, rebuild: Rebuild | undefined): Close['base'] {
  if (rebuild !== undefined) return { kind: 'land-rebuild', sha: rebuild.onto };
  if (resumed === undefined) return undefined;
  // `moved`: the tip had moved past the recorded sha, with a conductor's commit
  // on top.
  return { kind: 'quarantine', sha: resumed.sha, ...(resumed.moved ? { moved: true } : {}) };
}
