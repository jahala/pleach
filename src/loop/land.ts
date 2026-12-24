import {
  LandBlockedError,
  LandConflictError,
  LandMergeRefusedError,
  PlanInvalidError,
  RebuildRequiredError,
} from '../core/errors.ts';
import { tail } from '../core/evidence.ts';
import { aheadOfUpstream } from '../core/local-only.ts';
import type { Plan } from '../core/plan.ts';
import { rebuildRef } from '../core/rebuild.ts';
import { sinkIds, validatePlan } from '../core/validate.ts';
import { resolveBaseRef, seedClosure } from './closed-set.ts';
import { clearPin } from './closing.ts';
import { setupsOf, smokesOf } from './composition.ts';
import type { ConductorDeps } from './deps.ts';
import { diagnose } from './land-diagnosis.ts';
import {
  type Landing,
  provisionStack,
  refuseHalted,
  refuseUnrunnable,
  runOperatorGates,
  runSmokes,
  type Sink,
  sealedRecords,
  unrunnable,
} from './land-gates.ts';
import { reopenStale } from './redispatch.ts';

// ── land: the last mile (ledger B3) ──────────────────────────────────────────
//
// Verified work sits on node/<id> branches; landPlan merges the plan's sinks
// onto the branch checked out in repoRoot. What may land is decided here, what
// the composed stack must pass in land-gates.ts, and which sink broke it in
// land-diagnosis.ts. The git mechanics are the seam's: it builds the merges in a
// throwaway worktree and touches the checkout only by a fast-forward. Holds the
// (repo, source) LAND lock and never the run's (D18), so a landing proceeds
// while the run is still gating other nodes.

export interface LandOpts {
  repoRoot: string;
  // The operator's subset (D18): land exactly these verified ids as the
  // landing's sinks. Absent = the plan's own sinks, all-or-nothing.
  sinks?: string[];
  // The operator's own gates (D18), in order: commands run on the composed
  // stack after the sinks' smokes, with `{base}` substituted. pleach knows
  // nothing about what they check, only what they exit.
  landGates?: string[];
  // Teardown signal (D67): ends the gate that is running, and publishes nothing.
  signal?: AbortSignal;
}

export interface LandSummary {
  branch: string;
  sha: string;
  landed: string[];
}

export async function landPlan(
  plan: Plan,
  deps: ConductorDeps,
  opts: LandOpts,
): Promise<LandSummary> {
  validatePlan(plan); // throws PlanInvalidError — the face maps exit 2.
  const named = sinksToLand(plan, opts.sinks);
  const landGates = opts.landGates ?? [];
  const landing: Landing = { plan, deps, repoRoot: opts.repoRoot, signal: opts.signal };

  const lock = await deps.lock.acquireLand(opts.repoRoot, plan.source);
  try {
    await deps.journal.append({ event: 'land-start', goal: plan.goal, sinks: named });
    await refuseUnrunnable(landing, landGates);
    // Half a plan on the branch would break the promise the node branches keep,
    // so all of it must be verified; a named subset answers for itself alone.
    const scope = opts.sinks === undefined ? plan.nodes.map((node) => node.id) : named;
    const sinks = await verifiedSinks(landing, scope, named);
    let landed: Landed;
    try {
      landed = await gateAndPublish(landing, sinks, landGates);
    } catch (err) {
      await journalRefusal(landing, sinks, err);
      throw err;
    }
    await journalLanded(landing, named, landed);
    // A pin answers one refusal. Left behind, it would rebuild landed work on an
    // old stack.
    for (const id of named) await clearPin(deps, opts.repoRoot, id);
    return { branch: landed.branch, sha: landed.sha, landed: named };
  } finally {
    await lock.release();
  }
}

// ── what may land ────────────────────────────────────────────────────────────

// What the plan and the flags alone say can never land. `run --land` asks before
// it builds anything: hours of work are a dear way to learn of a stray `&&` or a
// mistyped id (D88, D89).
export function refuseUnlandable(plan: Plan, opts: Pick<LandOpts, 'sinks' | 'landGates'>): void {
  sinksToLand(plan, opts.sinks);
  const gate = unrunnable(opts.landGates ?? []);
  if (gate !== null) throw new LandBlockedError(gate.reason);
}

// The operator's named subset (D18) or the plan's own sinks. An id that is no
// node of the plan is refused before the lock: nothing the ledger says can make
// it landable.
function sinksToLand(plan: Plan, named: readonly string[] | undefined): string[] {
  if (named === undefined) return sinkIds(plan);
  const ids = new Set(plan.nodes.map((node) => node.id));
  const unknown = named.filter((id) => !ids.has(id));
  if (unknown.length > 0) {
    throw new PlanInvalidError([`--sinks names node(s) not in the plan: ${unknown.join(', ')}`]);
  }
  return [...new Set(named)];
}

// Each sink with the ref it is merged by, once everything in `scope` is verified.
async function verifiedSinks(
  { plan, deps, repoRoot }: Landing,
  scope: readonly string[],
  named: readonly string[],
): Promise<Sink[]> {
  // Defensive copy (M3), then the same implied-ancestor closure as runPlan.
  const closed = new Map<string, string | null>(await deps.ledger.readClosed(plan.source));
  // A close stands for the acceptance it was judged by. A run builds a node again
  // when that changed, so a landing must not publish the old verdict (D86).
  for (const line of await reopenStale(plan, deps, closed)) await deps.journal.append(line);
  const implied = seedClosure(plan, closed);
  const unverified = scope.filter((id) => !closed.has(id));
  if (unverified.length > 0) {
    await deps.journal.append({ event: 'land-blocked', unverified });
    throw new LandBlockedError(`unverified node(s): ${unverified.join(', ')}`);
  }
  const sinks: Sink[] = [];
  for (const id of named) {
    // A vanished ref is a rebuild, and a force-moved branch is refused (C5).
    const resolved = await resolveBaseRef(deps, repoRoot, id, closed, implied);
    if (resolved === null) {
      await deps.journal.append({ event: 'rebuild-required', node: id });
      throw new RebuildRequiredError(id);
    }
    sinks.push({ id, ...resolved });
  }
  return sinks;
}

// ── the stack ────────────────────────────────────────────────────────────────

// What was published, and the smokes that were read from a proof record and not
// run (D78).
interface Landed {
  branch: string;
  sha: string;
  fromRecord: string[];
}

async function gateAndPublish(
  landing: Landing,
  sinks: readonly Sink[],
  landGates: readonly string[],
): Promise<Landed> {
  const { plan, deps, repoRoot } = landing;
  const smokes = smokesOf(plan, sinks);
  const setups = setupsOf(plan, sinks);
  const records = { sealed: await sealedRecords(landing, sinks), read: [] as string[] };
  const stack = await deps.isolate.landStack(repoRoot, sinks);
  try {
    // Whatever runs on the stack needs it provisioned, the operator's gates as
    // much as the sinks' smokes (D9).
    if (setups.length > 0 && smokes.length + landGates.length > 0) {
      const commands = setups.map((setup) => setup.command);
      await deps.journal.append({ event: 'land-setup', commands });
      await provisionStack(landing, stack.cwd, setups, 'gate');
    }
    if (smokes.length > 0) {
      await deps.journal.append({
        event: 'land-gate',
        commands: smokes.map((smoke) => smoke.command),
        sinks: sinks.map((sink) => sink.id),
      });
      const red = await runSmokes(landing, stack.cwd, smokes, { retry: true, records });
      if (red !== null) await diagnose(landing, sinks, red);
    }
    await runOperatorGates(landing, stack, landGates);
    refuseHalted(landing);
    return { ...(await stack.publish()), fromRecord: records.read };
  } finally {
    await stack.dispose();
  }
}

// ── what the journal keeps ───────────────────────────────────────────────────

// A refused landing must be explainable from the journal alone.
async function journalRefusal(
  { deps, repoRoot }: Landing,
  sinks: readonly Sink[],
  err: unknown,
): Promise<void> {
  if (err instanceof LandConflictError) {
    // Every conflicting sink is pinned at the one stack of the clean ones
    // (issues #116, #175), so the next run rebuilds the whole group on it.
    const { stackSha } = err;
    for (const { ref, files } of err.conflicts) {
      const node = sinks.find((sink) => sink.ref === ref)?.id;
      const pin = node === undefined ? undefined : rebuildRef(node);
      if (pin !== undefined && stackSha !== null) {
        await deps.isolate.setRef(repoRoot, pin, stackSha);
      }
      await deps.journal.append({
        event: 'land-conflict',
        ref,
        files,
        ...(node !== undefined ? { node } : {}),
        ...(pin !== undefined ? { rebuildRef: pin } : {}),
        ...(stackSha !== null ? { stackSha } : {}),
      });
    }
  } else if (err instanceof LandMergeRefusedError) {
    const outputTail = tail(err.output.trim());
    await deps.journal.append({ event: 'land-merge-refused', ref: err.ref, outputTail });
  } else if (err instanceof LandBlockedError) {
    await deps.journal.append({ event: 'land-blocked', reason: err.reason });
  }
}

// The landing, and how far ahead of its upstream it left the branch (issue
// #130), so one on a laptop is never read as secured on a remote. The branch is
// already published, so a git read that fails is journaled and costs nothing
// else.
async function journalLanded(
  { deps, repoRoot }: Landing,
  nodes: readonly string[],
  { branch, sha, fromRecord }: Landed,
): Promise<void> {
  let ahead: number | null | undefined;
  let detail = '';
  try {
    ahead = aheadOfUpstream(await deps.isolate.branchUpstream(repoRoot, branch));
  } catch (err) {
    detail = err instanceof Error ? err.message : String(err);
  }
  await deps.journal.append({
    event: 'landed',
    branch,
    sha,
    nodes,
    ...(fromRecord.length > 0 ? { fromRecord } : {}),
    ...(ahead !== undefined ? { localOnly: { aheadOfUpstream: ahead } } : {}),
  });
  if (ahead === undefined) {
    await deps.journal.append({ event: 'local-only-check-failed', detail });
  }
}
