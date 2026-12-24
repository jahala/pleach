import { type GateFault, gateFault } from '../core/classify.ts';
import type { GateCannotRunError, GateFailedError, GateKind } from '../core/errors.ts';
import {
  blockedReasonOf,
  compositionEvidence,
  gateEvidence,
  outputTail,
} from '../core/evidence.ts';
import type { PhaseClosing } from '../core/handback.ts';
import type { Node, Verdict } from '../core/plan.ts';
import type { StackRed } from '../core/rebuild.ts';
import type { AuditRecord, GateRecord } from '../core/receipt.ts';
import { unverifiedVerdict } from '../core/verdicts.ts';
import type { TreeCommand } from './composition.ts';
import type { ConductorDeps, Isolation, WorkerResult } from './deps.ts';
import { type CommandGate, haltedMidCommand } from './gates.ts';

// ── what a node is run with, and what it comes back as ───────────────────────

// The quarantined tree an attempt stands on (D17): the sha it was taken at,
// and the stat of what it holds when the seam could show one. node-start resolves
// it; run-node hands it to the worker that picks the work up.
export interface ResumedFrom {
  sha: string;
  stat?: string;
  // The branch tip moved past the sha its close recorded (a conductor's commit
  // on top of the quarantined tree), so the resume stands on the tip and the
  // close records that it moved. Absent when the tip is exactly what was
  // recorded.
  moved?: boolean;
  // The red phase index that tree already carries a seal for (D13), when the
  // close that kept it recorded one. The resumed attempt re-enters the phase
  // ladder after it: a tree holding the failing test cannot demonstrate it
  // failing again, and re-running that phase would seal a lie — or, over a tree
  // nothing changed in, nothing at all.
  redSealedAt?: number;
}

// A rebuilt node stands on a stack of other nodes' work, and answers for it.
export interface RebuildRun {
  // The stack commit its isolate checks out.
  onto: string;
  // The check that was red on the composition, when that is what pinned it.
  red?: StackRed;
  // The red phase index the rebuilt tree already sealed (its own verified
  // branch carries the seal). A phased node re-enters its work list after it,
  // exactly as a quarantine resume does.
  redSealedAt?: number;
  // What the other nodes in the stack need installed, and the checks of theirs
  // that must pass with this node's.
  setups: TreeCommand[];
  smokes: TreeCommand[];
}

export interface RunNodeOpts {
  defaultTimeoutMs: number;
  // Teardown signal (D12): interrupts worker waits and running gates.
  signal?: AbortSignal;
  // The conductor's idle timeout (D16) — carried into every wait this node
  // makes, the build worker's and the auditor's alike: a wedged worker of
  // either kind ends here rather than at the attempt clock.
  idleMs?: number;
  // The first provider-error wait (D34); each next wait doubles it.
  providerBackoffMs?: number;
  // The settle window after a worker stops (D35); 0 turns the settle off.
  settleMs?: number;
  // How long the smoke must have taken for the audit to be offered its proof
  // record instead of executing again (D78).
  auditReadsFromMs?: number;
  // The run's second cast (D17): who takes over when an attempt comes back
  // `dead`. Conductor-level, never a plan field — which provider stands in for
  // a dead one is the operator's call for this run, not a fact about the node.
  fallbackProvider?: string;
  // The quarantined tree `start.work` names (D17), when this node resumed
  // one. Every attempt that isolates lands inside that work, so the worker is
  // told where it came from before it writes over it. Absent for a fresh build.
  resumedFrom?: ResumedFrom;
  // A node its landing pinned (issue #116, D77). Absent for a fresh build.
  rebuild?: RebuildRun;
  // Called as a build worker spawns (D19) — the cast running this node's work,
  // never the auditor. The verdict line says whether the cast ever ran, and a
  // node that throws has no result to say it with, so the fact leaves here.
  onSpawn?: () => void;
}

export interface RunNodeResult {
  verdict: Verdict;
  // The live isolation, handed to run-plan for the commit-then-dispose
  // (done) or quarantine-then-dispose (terminal failed/dead/blocked/aborted)
  // sequence. Blocked and aborted hand their tree back too (D11, D16) — workers
  // edit files mid-turn, so an unfinished turn is unfinished work, not nothing.
  // Absent only for never-isolated failures.
  iso?: Isolation;
  // What the index held after the final attempt staged (D19) — the receipt's
  // count. Absent when that attempt never reached staging.
  stagedFiles?: string[];
  // What the runner saw at an abnormal end (D11) — passed through to the
  // journal verdict, never fabricated.
  runnerDetail?: { paneTail?: string; processExit?: number };
  // The gates that were answered from a proof record and not run (D78).
  fromRecord?: string[];
  // Last failing gate's output tail (capped) — journal-only diagnostics; the
  // Verdict contract is untouched. The 2026-08-17 canary debug needed a
  // wrapper script to see WHY a command gate failed; never again.
  gateOutputTail?: string;
  // The final attempt's conductor-ladder gate records in run order, and the
  // audit's tri-state records — the receipt's raw facts (§D). A 'skip' audit
  // record means "never adjudicated" (auditor outage, egress exhaustion),
  // distinct from "checked and failed".
  gates?: GateRecord[];
  audit?: AuditRecord[];
  // The smoke gate's stdout, present only when it parsed as a findings log
  // (ledger D14) — the very bytes the final attempt's `artifactSha` hashes,
  // carried so settle can keep them beside the receipt before the tree goes.
  // Journal/settle material only; the Verdict contract is untouched.
  smokeStdout?: string;
  // The final attempt's hand-back: the message the work ended with, verbatim
  // (ledger D17). Read by nobody here — settle keeps it beside the receipt and
  // the session it came from is killed moments later. Journal/settle material
  // only, like smokeStdout; absent when the attempt never got a result.
  handback?: string;
  // The per-phase closing messages of the final attempt's {test, phases} ladder
  // (issue #125), in order — settle assembles the node's handback from them, so
  // the impl phase's message survives beside the last phase's. Absent for
  // {prompt} and {command} work.
  phaseClosings?: PhaseClosing[];
  // The runner could not read the worker's final message at a stop (issue
  // #109), carried like `handback` so settle keeps a handback naming the
  // failure instead of none. Absent when the read succeeded.
  readFailure?: WorkerResult['readFailure'];
  // The final attempt's worker stopped and its read succeeded but returned an
  // empty message (issue #109): the emptiness is named, not lost. Absent for a
  // non-stop end (dead, timeout, …), which keeps nothing either way.
  handbackEmpty?: boolean;
  // The red phase index the tree this attempt hands back has sealed (D13),
  // when it sealed one. Journal/settle material like `handback`: the receipt
  // records it, so an attempt later seeded from that tree re-enters the phase
  // ladder where the tree actually left off instead of where a build starts.
  redSealedAt?: number;
  // Why the node settled where it did, when the reason is a scheduling
  // decision rather than a gate (D17): an attempt left unspent because the
  // provider that would have run it is the one already known dead, or a
  // fallback refused for breaking audit diversity — or a gate that could not
  // run at all, named as the plan's or the environment's fault (D19). Rides
  // the verdict's journal line as `detail`; the Verdict contract is untouched.
  verdictDetail?: string;
  // The step the loop itself already knows picks the work up (issue #106):
  // `pleach audit` when only the audit could not adjudicate a green build, the
  // surprise's own next step (D23). The verdict's account prefers it to one it
  // would have to infer from the status.
  nextStep?: string;
}

// The lanes of a node's ladder, in run order (D23).
export type SeamLane = 'isolate' | 'setup' | 'worker' | 'stage' | 'smoke' | 'audit';

// ── one attempt ──────────────────────────────────────────────────────────────

// What stays the same across a node's attempts.
export interface NodeRun {
  node: Node;
  deps: ConductorDeps;
  opts: RunNodeOpts;
  timeoutMs: number;
}

// Who builds. The plan's cast until the run's fallback takes over (D17), and a
// model pin names a model of the provider it was written for, so it goes too.
export interface Cast {
  provider?: string;
  model?: string;
}

// The live tree an attempt works in. A retry reuses it.
export interface NodeTree {
  iso: Isolation;
  // The phase this tree has sealed a red commit for (D13), if any. It belongs
  // to the tree and not to the node: a retry that reuses the tree re-enters
  // after that phase, and a new tree has whatever seal its start carried.
  redSealedAt?: number;
}

// The receipt's facts (§D), gathered as the attempt goes. Whatever way it ends,
// they ride out with the result.
export type AttemptFacts = Pick<
  RunNodeResult,
  | 'stagedFiles'
  | 'smokeStdout'
  | 'handback'
  | 'readFailure'
  | 'handbackEmpty'
  | 'phaseClosings'
  | 'audit'
  | 'fromRecord'
> & {
  gates: GateRecord[];
  // What the smoke proved, for the audit to be offered (D78): the digest its
  // verifier printed, and how long the execution took.
  proven?: { record: string; durationMs: number };
};

export interface Attempt {
  run: NodeRun;
  number: number;
  cast: Cast;
  // Null until this attempt isolates one, or when it was handed one to reuse.
  tree: NodeTree | null;
  // Why the previous attempt did not settle the node (A3).
  evidence?: string;
  // Where the attempt stands on its ladder, for a surprise to name (D23).
  lane: SeamLane;
  facts: AttemptFacts;
}

// How a step ends an attempt. A step that lets it go on says so with a value.
export type AttemptEnd =
  // The next attempt starts in the same tree, told why.
  | { kind: 'retry'; evidence: string }
  // The next attempt starts on another provider, in a tree of its own.
  | { kind: 'recast'; provider: string }
  | { kind: 'settle'; result: RunNodeResult };

export type Step<T> = { kind: 'go'; value: T } | AttemptEnd;

export function settle(
  verdict: Verdict,
  extra: Omit<RunNodeResult, 'verdict'> = {},
): Extract<AttemptEnd, { kind: 'settle' }> {
  return { kind: 'settle', result: { verdict, ...extra } };
}

export function hasAttemptsLeft({ run, number }: Attempt): boolean {
  return number < run.node.policy.maxAttempts;
}

// A failure a worker can fix: the next attempt is told `evidence`, and the last
// one settles failed. A red with no output keeps an explicit marker (D10): that
// it said nothing is itself diagnostic.
export function retryOrFail(
  attempt: Attempt,
  evidence: string,
  gate?: { ran: string; exitCode: number },
  output?: string,
): AttemptEnd {
  if (hasAttemptsLeft(attempt)) return { kind: 'retry', evidence };
  const { run, number } = attempt;
  return settle(
    unverifiedVerdict(run.node, 'failed', number, gate !== undefined ? { gate } : {}),
    output !== undefined ? { gateOutputTail: outputTail(output) } : {},
  );
}

// A gate that threw its red (the phase ladder's, the command's, the settle's).
export function gateRefused(attempt: Attempt, err: GateFailedError): AttemptEnd {
  return retryOrFail(
    attempt,
    gateEvidence(err.gate, err.exitCode, err.evidence),
    { ran: gateRanLabel(attempt.run.node, err.gate), exitCode: err.exitCode },
    err.evidence,
  );
}

// A command gate's answer: null when it passed.
export function commandGateEnd(
  attempt: Attempt,
  gate: CommandGate,
  command: string,
  exitCode: number,
  output: string,
): AttemptEnd | null {
  if (haltedMidCommand(exitCode, attempt.run.opts.signal)) {
    return abortedAt(attempt, `${gate}:aborted`);
  }
  const fault = gateFault(exitCode);
  if (fault !== null) return cannotRun(attempt, command, exitCode, fault, output);
  if (exitCode === 0) return null;
  const evidence =
    gate === 'composition'
      ? compositionEvidence(command, exitCode, output)
      : gateEvidence(gate, exitCode, output);
  return retryOrFail(attempt, evidence, { ran: command, exitCode }, output);
}

export function gateCannotRun(attempt: Attempt, err: GateCannotRunError): AttemptEnd {
  const ran = gateRanLabel(attempt.run.node, err.gate);
  return cannotRun(attempt, ran, err.exitCode, err.fault, err.output);
}

// A gate that never ran (D19) settles on the attempt that found it: no retry
// changes the command the guard refused or the binary the environment lacks,
// and re-prompting a worker spends its window on a fault it cannot touch. The
// tree goes back for quarantine like any failed node's; `detail` says whose
// fault it is, with what the guard or the exec seam said about it.
function cannotRun(
  { run, number }: Attempt,
  ran: string,
  exitCode: number,
  fault: GateFault,
  output: string,
): AttemptEnd {
  const said = outputTail(output);
  return settle(unverifiedVerdict(run.node, 'failed', number, { gate: { ran, exitCode } }), {
    verdictDetail: `${CANNOT_RUN[fault]}: ${said}`,
    gateOutputTail: said,
  });
}

const CANNOT_RUN: Record<GateFault, string> = {
  plan: "the plan's gate cannot run; fix the plan, no attempt can",
  environment: 'the environment cannot run the gate; fix the environment, no attempt can',
};

// The label recorded in evidence.gate.ran. For command/red/green/setup the
// concrete command string is most useful; fall back to the gate kind.
function gateRanLabel(node: Node, gate: GateKind): string {
  switch (gate) {
    case 'command':
      return 'command' in node.work ? node.work.command : 'command';
    case 'red':
    case 'green':
      return 'test' in node.work ? node.work.test : gate;
    case 'smoke':
      return node.accept.smoke ?? 'smoke';
    case 'setup':
      return node.setup ?? 'setup';
    default:
      return gate;
  }
}

// The run's own signal ended a wait or a gate (D16, D65, issue #127): the node
// did not lose, the run stopped holding it.
export function abortedAt(
  { run, number }: Attempt,
  ran: string,
  extra: Omit<RunNodeResult, 'verdict'> = {},
): AttemptEnd {
  const gate = { ran, exitCode: -1 };
  return settle(unverifiedVerdict(run.node, 'aborted', number, { gate }), extra);
}

// A worker that wrote BLOCKED.md at the root has finished and explained (D21),
// however its attempt then ended — a stop, a red command, a prompt it sat at,
// the clock: no gate runs over the explanation, and no retry asks for it again
// in the very tree that holds it. The tree goes back like every blocked one
// (D11), so the quarantine keeps BLOCKED.md with it. Null when there is none.
export async function blockedByFile(
  { run, number }: Attempt,
  { iso }: NodeTree,
  telemetry: Verdict['telemetry'] = {},
  extra: Pick<RunNodeResult, 'runnerDetail'> = {},
): Promise<AttemptEnd | null> {
  const text = await run.deps.isolate.readBlocked(iso.cwd);
  if (text === null) return null;
  const blockedReason = blockedReasonOf(text);
  return settle(
    unverifiedVerdict(run.node, 'blocked', number, { blockedReason }, telemetry),
    extra,
  );
}
