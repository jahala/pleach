import { partitionDelivery } from '../core/delivery.ts';
import { GateFailedError } from '../core/errors.ts';
import { markerEvidence } from '../core/evidence.ts';
import type { PhaseClosing } from '../core/handback.ts';
import { checkDiffHygiene, type HygieneFailure } from '../core/hygiene.ts';
import type { Node } from '../core/plan.ts';
import type { ConductorDeps, JudgedTree, WorkerResult } from './deps.ts';
import { SCAN_EXIT } from './gates.ts';

// From the worker's tree to the index: what is delivery, the scans over it, and
// the red phase's seal, which runs both before it commits.

// ── the hygiene battery (§E), shared by the close and the seal ───────────────

// Everything the worker said in this attempt: a phased node's closings, one per
// phase, or the one final message. A deletion explained in the red phase is
// explained at the close too.
export function saidBy(result: WorkerResult & { phaseClosings?: PhaseClosing[] }): string {
  return [...(result.phaseClosings ?? []).map((c) => c.message ?? ''), result.finalMessage].join(
    '\n',
  );
}

// The hygiene battery. The empty-diff rule asks what this attempt staged; the
// secrets and deletion rules read everything since the verified base (D61), so
// a credential the worker committed itself is caught before it publishes.
export async function scanHygiene(
  deps: ConductorDeps,
  node: Node,
  tree: JudgedTree,
  stagedFiles: readonly string[],
  finalMessage: string,
): Promise<HygieneFailure | null> {
  return checkDiffHygiene({
    workKind: 'command' in node.work ? 'command' : 'phases' in node.work ? 'phases' : 'prompt',
    stagedFiles,
    diff: await deps.isolate.diffSince(tree.cwd, tree.base),
    numstat: await deps.isolate.numstatSince(tree.cwd, tree.base),
    finalMessage,
  });
}

// ── collection (ledger D14) ──────────────────────────────────────────────────
//
// What a node stages: what the worker reported touching ∪ what the tree shows
// changed, MINUS what is not delivery. The manifest is a report, not a
// promise — it names absolute paths, scratch probes the work order itself
// asked for, and files git ignores; `git add` of any of those exits non-zero,
// and a collection that dies takes the FINISHED node's tree with it
// (jahala/pleach#74, #79 — forty minutes of a build lost). So the pure
// predicate decides what the path alone settles, the seam answers what only
// git's rules can, and the journal names everything set aside. Nothing about
// a set-aside path can fail the node: they are removed, not refused.
export async function collectDelivery(
  deps: ConductorDeps,
  node: Node,
  cwd: string,
  result: WorkerResult,
): Promise<string[]> {
  const changed = await deps.isolate.changedFiles(cwd);
  const { keep, setAside } = partitionDelivery(
    [...new Set([...result.filesTouched, ...changed])],
    cwd,
  );
  // dedup AFTER normalisation: the same file named absolutely by the manifest
  // and relatively by the tree is one delivery, not two.
  const candidates = [...new Set(keep)];
  const ignored = await deps.isolate.ignored(cwd, candidates);
  const aside = [...setAside, ...ignored];
  if (aside.length > 0) {
    await deps.journal.append({ event: 'set-aside', node: node.id, paths: aside });
  }
  return candidates.filter((f) => !ignored.includes(f));
}

// ── the red-phase seal (D13) ─────────────────────────────────────────────────
//
// What the close does, in miniature: the red phase's files (what the worker
// reported touching ∪ what the tree shows changed) are scoped-staged, put
// through the close's own two deterministic scans, and committed on the
// detached HEAD. No branch moves — node/<id> is published at settle only — so
// the close's commit stacks on this one and the history reads base → red →
// verified. The close's own scoped staging then picks up only what changed
// after the seal, HEAD having moved.
//
// The scans are not the close's to run alone: a commit made before them is one
// the close can never take back. Conflict markers sealed into the red state
// mint a history nobody can build (`weeder bite` checks that commit out), and a
// credential sealed there is compromised the moment node/<id> publishes — the
// close would then be gating a leak that is already a parent of the verified
// commit. Both refusals are ladder gate failures (`marker`, `hygiene:<kind>`)
// carrying the evidence and the labels the close records, so they retry in the
// same tree and leave nothing behind.
//
// An EMPTY seal (nothing collected, or nothing the index took) is refused, not
// sealed: a commit of nothing would claim a failing test exists when none was
// written — the exact lie D13 exists to prevent — and `weeder bite` would check
// it out and find the state unchanged.
// The refusal is a `red` gate failure carrying the gate's own exit code, so the
// handleGate → settleRetryable ladder retries it in the same tree, restarting
// at the red phase with the evidence attached to its prompt.
export async function sealRedPhase(
  node: Node,
  tree: JudgedTree,
  deps: ConductorDeps,
  result: WorkerResult,
  exitCode: number,
): Promise<void> {
  const { cwd } = tree;
  const files = await collectDelivery(deps, node, cwd, result);
  if (files.length === 0) throw new GateFailedError('red', EMPTY_RED_EVIDENCE, exitCode);
  const markers = await deps.isolate.scanMarkers(cwd);
  if (markers.length > 0) throw new GateFailedError('marker', markerEvidence(markers), SCAN_EXIT);
  await deps.isolate.stage(cwd, files);
  // A path the worker named but never changed stages nothing (D19): the index,
  // not the report, says whether this phase wrote anything to seal.
  const staged = await deps.isolate.stagedPaths(cwd);
  if (staged.length === 0) throw new GateFailedError('red', EMPTY_RED_EVIDENCE, exitCode);
  const hygiene = await scanHygiene(deps, node, tree, files, result.finalMessage);
  if (hygiene !== null) {
    throw new GateFailedError(`hygiene:${hygiene.kind}`, hygiene.evidence, SCAN_EXIT);
  }
  const { sha } = await deps.isolate.commit(cwd, redPhaseMessage(node));
  await deps.journal.append({
    event: 'phase-commit',
    node: node.id,
    phase: 'red',
    sha,
    files: staged,
  });
}

// The command failing over a tree nothing wrote to is a harness fault — a
// missing runner, a wrong path, an ENOENT — and reads identically to a real red
// from the exit code alone. Name that for the worker; the retry restarts at red.
const EMPTY_RED_EVIDENCE =
  'The red phase changed no file: the test command failed over a tree nothing was written to. ' +
  'A failing command with no test written is a harness error (missing runner, wrong path, ' +
  'command not found), not a red — write the failing test, then let the gate run it.';

// Subject names the node and the phase; the body names the command that went
// red; the trailer is what `weeder bite` reads to find the state to check out.
function redPhaseMessage(node: Node): string {
  const test = 'test' in node.work ? node.work.test : '';
  return `pleach: ${node.id} red phase\n\ntest: ${test}\n\npleach-phase: red`;
}
