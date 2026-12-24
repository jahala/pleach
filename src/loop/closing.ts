import { account } from '../core/account.ts';
import { GateFailedError, IsolateCatastrophicError, QuarantineBusyError } from '../core/errors.ts';
import { tail } from '../core/evidence.ts';
import type { Node, Plan, Verdict } from '../core/plan.ts';
import { rebuildRef } from '../core/rebuild.ts';
import {
  acceptanceOf,
  computeDegraded,
  type GateRecord,
  type MintFacts,
  type Receipt,
  sha256Hex,
} from '../core/receipt.ts';
import type { Redaction } from '../core/redact.ts';
import { DEFAULT_WORKER_PROVIDER } from '../core/validate.ts';
import type { RunNodeResult } from './attempt.ts';
import type { ConductorDeps, Isolation } from './deps.ts';
import { SCAN_EXIT } from './gates.ts';

// ── closing: what every settled node gets ────────────────────────────────────
//
// Its verdict line, its receipt's facts, its evidence kept and its tree gone
// are the same work wherever the verdict came from, so a run's settle and
// `pleach audit`'s re-adjudication (D17) share them. Nothing here may fail a
// close: what goes wrong is journaled, and the verdict stands.

// A node that has landed or closed owes no rebuild. Says whether one was owed.
export async function clearPin(
  { isolate }: Pick<ConductorDeps, 'isolate'>,
  repoRoot: string,
  id: string,
): Promise<boolean> {
  const pin = rebuildRef(id);
  if ((await isolate.refSha(repoRoot, pin)) === null) return false;
  await isolate.deleteRef(repoRoot, pin);
  return true;
}

export interface Close {
  plan: Plan;
  node: Node;
  deps: ConductorDeps;
  durationMs: number;
  // Whether the cast ever ran this node's work, on any attempt (D19). It rides
  // the verdict line beside `provider`, which names the cast either way.
  spawned: boolean;
  // What this close stood on when it did not build its tree from verified work
  // alone: a quarantine (D17) or a landed stack (issue #116). Sealed inside the
  // envelope, so such a close is told from a fresh one for as long as the
  // receipt exists.
  base?: MintFacts['base'];
  pleachVersion: string;
  redaction: Redaction;
}

// The verdict's journal line: the full diagnostic shape, because a failed run
// must be explainable from the journal alone. Returns the reason it gave.
export async function journalVerdict(
  close: Close,
  outcome: RunNodeResult,
  // The tree this verdict judged, when it re-judges one (D17).
  judged?: MintFacts['base'],
): Promise<string | undefined> {
  const { deps, node } = close;
  const { verdict } = outcome;
  const detail = detailOf(outcome);
  // Every non-progress verdict carries a reason and a next step, computed
  // from what the loop observed (issue #106): the operator reads the journal,
  // not a disposed worktree or a dead session.
  const accounting =
    verdict.status === 'done'
      ? undefined
      : account({
          status: verdict.status,
          attempts: verdict.attempts,
          provider: node.worker.provider ?? DEFAULT_WORKER_PROVIDER,
          ...(verdict.evidence.gate !== undefined ? { gate: verdict.evidence.gate } : {}),
          ...(outcome.gateOutputTail !== undefined
            ? { gateOutputTail: outcome.gateOutputTail }
            : {}),
          ...(verdict.evidence.blockedReason !== undefined
            ? { blockedReason: verdict.evidence.blockedReason }
            : {}),
          ...(outcome.verdictDetail !== undefined ? { detail: outcome.verdictDetail } : {}),
          ...(outcome.nextStep !== undefined ? { nextStep: outcome.nextStep } : {}),
          ...(outcome.runnerDetail?.paneTail !== undefined
            ? { paneTail: outcome.runnerDetail.paneTail }
            : {}),
          ...(outcome.runnerDetail?.processExit !== undefined
            ? { processExit: outcome.runnerDetail.processExit }
            : {}),
        });
  await deps.journal.append({
    event: 'verdict',
    node: node.id,
    status: verdict.status,
    attempts: verdict.attempts,
    // The cost feed (#18): worker-reported telemetry + wall clock, so the
    // casting ledger can compute cost-per-verified-claim from the journal
    // alone. Journal-only enrichment — the Verdict contract is untouched.
    telemetry: verdict.telemetry,
    durationMs: close.durationMs,
    // The casting join (G1): who did this work, resolved — 'counted, never
    // attributed' was tend2's ledger's first finding; this closes it.
    provider: node.worker.provider ?? DEFAULT_WORKER_PROVIDER,
    ...(node.worker.model !== undefined ? { model: node.worker.model } : {}),
    spawned: close.spawned,
    ...(verdict.evidence.gate
      ? {
          gate: {
            ...verdict.evidence.gate,
            // Journal-only diagnostics (contract untouched): the failing
            // gate's actual output, so nobody debugs a red gate blind.
            ...(outcome.gateOutputTail !== undefined ? { outputTail: outcome.gateOutputTail } : {}),
          },
        }
      : {}),
    ...(verdict.evidence.blockedReason ? { blockedReason: verdict.evidence.blockedReason } : {}),
    ...(detail !== undefined ? { detail } : {}),
    ...(judged !== undefined ? { base: judged } : {}),
    // The gates that read a proof record; every other gate executed (D78).
    ...(outcome.fromRecord !== undefined ? { fromRecord: outcome.fromRecord } : {}),
    // What the runner saw at an abnormal end (D11) — capped, never fabricated.
    ...(outcome.runnerDetail?.paneTail !== undefined
      ? { paneTail: tail(outcome.runnerDetail.paneTail) }
      : {}),
    ...(outcome.runnerDetail?.processExit !== undefined
      ? { processExit: outcome.runnerDetail.processExit }
      : {}),
    ...(accounting !== undefined
      ? { reason: accounting.reason, nextStep: accounting.nextStep }
      : {}),
  });
  return accounting?.reason;
}

// The `detail` a verdict line carries when the handback could not be read,
// merged with the detail the node already settled with (D17/D19) into one
// field — the parallel reason/nextStep work on the same line keeps the merge
// to a single spread of `detail`.
function detailOf(outcome: RunNodeResult): string | undefined {
  const read = outcome.readFailure;
  const missing =
    read === undefined
      ? undefined
      : `the handback is missing: the runner could not read the worker's final message (read exited ${read.exitCode})`;
  if (missing === undefined) return outcome.verdictDetail;
  if (outcome.verdictDetail === undefined) return missing;
  return `${outcome.verdictDetail}\n${missing}`;
}

// Receipt facts from what settle already holds — frozen at classify time.
export function factsOf(close: Close, outcome: RunNodeResult): MintFacts {
  const { plan, node } = close;
  const { verdict } = outcome;
  return {
    node: node.id,
    source: plan.source,
    status: verdict.status,
    attempts: verdict.attempts,
    provider: node.worker.provider ?? DEFAULT_WORKER_PROVIDER,
    ...(node.worker.model !== undefined ? { model: node.worker.model } : {}),
    gates: gatesWithTailSha(outcome),
    ...(outcome.audit !== undefined ? { audit: outcome.audit } : {}),
    ...(close.base !== undefined ? { base: close.base } : {}),
    // Where the phase ladder left off in the tree this close held (D13) — the
    // one thing a later attempt seeded from that tree needs from this one.
    ...(outcome.redSealedAt !== undefined ? { redSealedAt: outcome.redSealedAt } : {}),
    acceptance: acceptanceOf(node),
    ...(node.accept.audit !== undefined ? { auditCommand: node.accept.audit.command } : {}),
    degraded: computeDegraded(node),
    stagedFiles: outcome.stagedFiles?.length ?? 0,
    telemetry: verdict.telemetry,
    durationMs: close.durationMs,
    pleachVersion: close.pleachVersion,
    redaction: close.redaction,
  };
}

// The journal keeps the failing gate's verbatim output tail; the sealed
// receipt keeps a hash pointer to it, attached to the last red gate record.
function gatesWithTailSha(outcome: RunNodeResult): GateRecord[] {
  const gates = outcome.gates ?? [];
  const said = outcome.gateOutputTail;
  if (said === undefined) return gates;
  const lastRed = [...gates].reverse().find((g) => g.exitCode !== 0);
  if (lastRed === undefined) return gates;
  return gates.map((g) => (g === lastRed ? { ...g, outputTailSha: sha256Hex(said) } : g));
}

// The verified commit and the gate in front of it (D21): markers an auditor left
// after the in-node scan, then the repository's own hooks, which gate what
// pleach publishes. The facts seal before the commit exists (§D), so its SHA
// never lives inside the hashed envelope: the hash rides in the commit's
// trailer, and git binds the two. `how` says what verified it.
export async function commitVerified(
  { deps, node, plan, base }: Close,
  iso: Isolation,
  receipt: Receipt,
  how: string,
): Promise<{ kind: 'committed'; sha: string } | { kind: 'refused'; gate: string; said: string }> {
  const about = [`source: ${plan.source}`, `goal: ${plan.goal}`];
  if (base !== undefined) about.push(`base: ${base.kind} ${base.sha}`);
  try {
    const markers = await deps.isolate.scanMarkers(iso.cwd);
    if (markers.length > 0) throw new GateFailedError('marker', markers.join('\n'), SCAN_EXIT);
    const { sha } = await deps.isolate.commitBranch(
      iso.cwd,
      `node/${node.id}`,
      `pleach: ${node.id} verified (${how})\n\n${about.join('\n')}\n\nreceipt-sha256: ${receipt.sha256}`,
    );
    return { kind: 'committed', sha };
  } catch (err) {
    const gate = err instanceof GateFailedError ? err.gate : 'commit';
    return { kind: 'refused', gate, said: refusal(err) };
  }
}

// What a refusal said, in its own words: a gate's evidence, or git's — the exit
// code, the tree and the hook's output — without the ref it was attempting,
// which carries the whole commit message.
function refusal(err: unknown): string {
  if (err instanceof GateFailedError) return err.evidence;
  if (err instanceof IsolateCatastrophicError) return err.detail;
  return err instanceof Error ? err.message : String(err);
}

// Tell the ledger, or say in the journal that it would not hear (D59). The
// ledger is somebody else's process: a throw from it is a fact about this one
// verdict, never a reason to end the run. Undefined means it holds nothing.
export async function emitOrJournal(
  deps: ConductorDeps,
  verdict: Verdict,
  source: string,
): Promise<{ closed: boolean } | undefined> {
  try {
    return await deps.ledger.emitVerdict(verdict, source);
  } catch (err) {
    await deps.journal.append({
      event: 'ledger-failed',
      node: verdict.node,
      status: verdict.status,
      detail: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

// A receipt-file write failure must never fail a settled node — the trailer is
// already pinned in git; journal the miss and continue. A node that closes
// again keeps both records (D17): the store files every close under its own
// hash, and the new one points back at the receipt it replaced as the latest.
export async function writeReceiptOrJournal(
  deps: ConductorDeps,
  nodeId: string,
  incoming: Receipt,
): Promise<void> {
  try {
    const prior = await deps.receipts.read(nodeId);
    const receipt: Receipt =
      prior !== null && prior.sha256 !== incoming.sha256
        ? { ...incoming, refs: { ...incoming.refs, previousReceiptSha256: prior.sha256 } }
        : incoming;
    await deps.receipts.write(nodeId, receipt);
    await deps.journal.append({
      event: 'receipt',
      node: nodeId,
      sha256: receipt.sha256,
      derived: receipt.derived,
      degraded: receipt.facts.degraded,
    });
  } catch (err) {
    await deps.journal.append({
      event: 'receipt-write-failed',
      node: nodeId,
      detail: err instanceof Error ? err.message : String(err),
    });
  }
}

// Failed work is evidence, not garbage: snapshot the tree's changes to
// quarantine/<id> — never node/<id>, nothing was verified — so the operator can
// inspect what the agent actually wrote instead of debugging from a 2000-char
// output tail. A snapshot runs no hook (D21): the repository's hooks gate what
// it publishes, never what pleach keeps. Best-effort: a quarantine failure
// journals and never masks the real verdict. An untouched tree
// quarantines nothing, and one is untouched only when it is clean AND still at
// its base: a sealed red phase, or a commit of the worker's own, is work too
// (D82).
// Once an auditor has been in the tree, the index is what the gates judged and
// anything beside it is somebody's droppings, so the index alone is kept (D81).
// Returns the quarantine refs when a snapshot landed, undefined otherwise — the
// caller writes the receipt either way.
export async function quarantineTree(
  deps: ConductorDeps,
  plan: Plan,
  node: Node,
  iso: Isolation,
  receipt: Receipt,
  { audited }: { audited: boolean },
): Promise<Receipt['refs']> {
  try {
    const beside = audited ? [] : await deps.isolate.changedFiles(iso.cwd);
    if (beside.length > 0) await deps.isolate.stage(iso.cwd, beside);
    if ((await deps.isolate.changedSince(iso.cwd, iso.base)).length === 0) return undefined;
    // #12: the quarantine branch may be checked out in a human's worktree
    // (the owner inspecting the last failure). A busy-branch refusal falls
    // back to a suffixed ref — evidence must never evaporate over ref
    // hygiene. Other errors go to the honest quarantine-failed path.
    const base = `quarantine/${node.id}`;
    const message = `pleach: ${node.id} quarantined\n\nsource: ${plan.source}\ngoal: ${plan.goal}\n\nreceipt-sha256: ${receipt.sha256}`;
    let landedBranch: string | null = null;
    let sha = '';
    for (const branch of [base, `${base}.2`, `${base}.3`, `${base}.4`]) {
      try {
        ({ sha } = await deps.isolate.snapshot(iso.cwd, branch, message));
        landedBranch = branch;
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes('used by worktree')) throw err;
      }
    }
    if (landedBranch === null) throw new QuarantineBusyError(base);
    await deps.journal.append({ event: 'quarantined', node: node.id, branch: landedBranch, sha });
    return { quarantineBranch: landedBranch, quarantineSha: sha };
  } catch (err) {
    await deps.journal.append({
      event: 'quarantine-failed',
      node: node.id,
      detail: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

// Node promises NEVER reject. A dispose() failure must not propagate — the work
// is already committed and the verdict emitted. Journal it and continue so the
// run summary reflects the correct closed/failed state.
export async function disposeOrJournal(
  deps: ConductorDeps,
  iso: Isolation,
  nodeId: string,
): Promise<void> {
  try {
    await iso.dispose();
  } catch (err) {
    await deps.journal.append({
      event: 'dispose-failed',
      node: nodeId,
      detail: err instanceof Error ? err.message : String(err),
    });
  }
}
