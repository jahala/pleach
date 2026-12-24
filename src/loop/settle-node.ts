import { outputTail } from '../core/evidence.ts';
import { mintReceipt, type Receipt } from '../core/receipt.ts';
import { keepArtifactsOrJournal } from './artifacts.ts';
import type { RunNodeResult } from './attempt.ts';
import {
  type Close,
  clearPin,
  commitVerified,
  disposeOrJournal,
  emitOrJournal,
  factsOf,
  journalVerdict,
  quarantineTree,
  writeReceiptOrJournal,
} from './closing.ts';
import type { Isolation } from './deps.ts';
import { SCAN_EXIT } from './gates.ts';
import { patchRefs } from './receipt-patch.ts';

// ── settle: from a node's result to its place in the run ─────────────────────
//
// Commit before emit, dispose before anyone is told. The scheduler learns how a
// node ended from the value this returns, so a dependent can never see a node as
// closed while its worktree still exists.
export type Settled =
  // Published, and closed at this commit.
  | { as: 'closed'; sha: string }
  // Published with every gate green, but the ledger declined to verify-close it.
  // Nothing broke, so it is no failure to retry; dependents cannot stand on it.
  | { as: 'partial' }
  | { as: 'failed' | 'blocked' | 'aborted'; quarantined: boolean };

export interface NodeClose extends Close {
  repoRoot: string;
}

export async function settleNode(close: NodeClose, ran: RunNodeResult): Promise<Settled> {
  if (ran.verdict.status !== 'done' || ran.iso === undefined) return settleUnverified(close, ran);
  // A done tree is not verified until its commit lands. A refusal settles the
  // node failed through the same path as every other failure: journaled once,
  // the tree kept, the receipt written.
  const receipt = mintReceipt(factsOf(close, ran));
  const commit = await commitVerified(close, ran.iso, receipt, ran.verdict.status);
  if (commit.kind === 'committed') {
    return settlePublished(close, ran, ran.iso, receipt, commit.sha);
  }
  await close.deps.journal.append({
    event: 'gate-fail',
    node: close.node.id,
    gate: commit.gate,
  });
  return settleUnverified(close, refusedOutcome(ran, commit.gate, commit.said));
}

// A done outcome its last gate refused (D21): failed, the refusing gate last in
// the ladder and on the verdict, its output the tail the journal keeps and the
// receipt's pointer hashes. SCAN_EXIT: neither a marker scan nor a refused commit
// hands back an exit code of its own — the hook's is inside its output.
function refusedOutcome(outcome: RunNodeResult, gate: string, output: string): RunNodeResult {
  return {
    ...outcome,
    verdict: {
      ...outcome.verdict,
      status: 'failed',
      evidence: { ...outcome.verdict.evidence, gate: { ran: gate, exitCode: SCAN_EXIT } },
    },
    gates: [...(outcome.gates ?? []), { gate, exitCode: SCAN_EXIT }],
    gateOutputTail: outputTail(output),
  };
}

// Nothing was published. No terminal verdict without an artifact (D11): the
// receipt always writes, and the live tree is kept on quarantine/<id>, a blocked
// or aborted one included, because unfinished is not wrong.
async function settleUnverified(close: NodeClose, outcome: RunNodeResult): Promise<Settled> {
  const { deps, node, plan } = close;
  const { verdict, iso } = outcome;
  const reason = await journalVerdict(close, outcome);
  const as =
    verdict.status === 'blocked' || verdict.status === 'aborted' ? verdict.status : 'failed';
  if (as === 'blocked') {
    // Never empty (issue #106): with no blocking prompt on record, the account's
    // reason says what was observed.
    await deps.journal.append({
      event: 'blocked',
      node: node.id,
      reason: verdict.evidence.blockedReason ?? reason,
    });
  }
  await emitOrJournal(deps, verdict, plan.source);
  const receipt = mintReceipt(factsOf(close, outcome));
  const artifacts = await keepArtifactsOrJournal(deps, node, iso, outcome, receipt);
  let refs: Receipt['refs'];
  if (iso !== undefined) {
    const audited = outcome.audit !== undefined;
    refs = await quarantineTree(deps, plan, node, iso, receipt, { audited });
    await disposeOrJournal(deps, iso, node.id);
  }
  await writeReceiptOrJournal(deps, node.id, {
    ...receipt,
    ...(refs !== undefined ? { refs } : {}),
    ...(artifacts !== undefined ? { artifacts } : {}),
  });
  return { as, quarantined: refs !== undefined };
}

async function settlePublished(
  close: NodeClose,
  outcome: RunNodeResult,
  iso: Isolation,
  receipt: Receipt,
  sha: string,
): Promise<Settled> {
  const { deps, node, plan, repoRoot } = close;
  const { verdict } = outcome;
  await journalVerdict(close, outcome);
  // What re-locates this close on the landed history (issue #105).
  const patch = await patchRefs(deps.isolate, iso.cwd, sha);
  const decision = await emitOrJournal(
    deps,
    { ...verdict, evidence: { ...verdict.evidence, diffRef: sha } },
    plan.source,
  );
  const artifacts = await keepArtifactsOrJournal(deps, node, iso, outcome, receipt);
  await disposeOrJournal(deps, iso, node.id);
  // Written whenever the trailer reached a published commit, even when the
  // ledger declines the close or never took it (D59): the pinned hash must stay
  // resolvable to its facts.
  await writeReceiptOrJournal(deps, node.id, {
    ...receipt,
    refs: { diffRef: sha, ...patch },
    ...(artifacts !== undefined ? { artifacts } : {}),
  });

  // No ledger holds the published commit: the next run builds the node again, so
  // this one does not count it closed.
  if (decision === undefined) return { as: 'failed', quarantined: false };
  // The dual close (A1): the ledger decides a node it audits, and the conductor
  // closes every other, having nothing to ask about it.
  if (node.accept.audit !== undefined && !decision.closed) {
    await deps.journal.append({ event: 'not-closed', node: node.id });
    return { as: 'partial' };
  }
  // degraded[] rides the close event: trust decisions happen at close time, not
  // when somebody reads the receipt (§D).
  await deps.journal.append({
    event: 'closed',
    node: node.id,
    sha,
    ...(receipt.facts.degraded.length > 0 ? { degraded: receipt.facts.degraded } : {}),
  });
  // The rebuild pin is spent exactly here (issue #116); any other end keeps it
  // for the next run.
  if (close.base?.kind === 'land-rebuild') {
    await clearPin(deps, repoRoot, node.id);
    await deps.journal.append({ event: 'land-rebuild-done', node: node.id });
  }
  return { as: 'closed', sha };
}
