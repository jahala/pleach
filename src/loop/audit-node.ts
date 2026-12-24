import { AuditRefusedError, IsolateCatastrophicError } from '../core/errors.ts';
import { outputTail } from '../core/evidence.ts';
import type { Node, Plan } from '../core/plan.ts';
import { type GateRecord, mintReceipt, type Receipt } from '../core/receipt.ts';
import type { Redaction } from '../core/redact.ts';
import { validatePlan } from '../core/validate.ts';
import { unverifiedVerdict } from '../core/verdicts.ts';
import { keepArtifactsOrJournal } from './artifacts.ts';
import type { RunNodeResult } from './attempt.ts';
import { runAuditLadder } from './audit-ladder.ts';
import { type ClosedSet, resolveBases, seedClosure } from './closed-set.ts';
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
import { collectDelivery } from './collect.ts';
import type { ConductorDeps, IsolateStart, Isolation } from './deps.ts';
import { execGateWithRetry, haltedMidCommand, SCAN_EXIT } from './gates.ts';
import { isolateStart, ROOT_BASE_REF } from './node-start.ts';
import { patchRefs } from './receipt-patch.ts';
import { DEFAULT_TIMEOUT_MS } from './run-plan.ts';
import { hiringFor } from './sessions.ts';

// ── audit-node: re-adjudicating a quarantined close (ledger D17) ─────────────
//
// An auditor that hands back something the egress parser cannot read fails a
// node whose build was green: the smoke passed, the diff was clean, and the
// tree is sitting on quarantine/<id>. Until now the only way on was to build
// the whole node again — a relay defect charged as a full node.
//
// `pleach audit <plan> <node>` re-runs the audit and nothing else. The
// quarantined tree is checked out again (dependencies merged exactly as a run
// merges them), setup provisions it, and the SAME ladder run-node uses for its
// last gate judges it. A pass publishes node/<id>; anything else writes a new
// quarantine receipt. Either close is a record of its own, linked to the one it
// followed, and `facts.base` names the tree it judged — so a re-adjudicated
// close is distinguishable from a fresh one forever.
//
// What it will not do is re-adjudicate a build that was never green: the
// preconditions are refusals (typed, exit 1), because an audit verdict over an
// unproven tree is precisely the garbage the gates exist to stop.
//
// Composes injected seams only; holds the (repo, source) conductor lock.

export interface AuditNodeOpts {
  repoRoot: string;
  // Wall clock for the setup gate and the auditor's wait; the node's own
  // policy.timeoutMs wins where it has one, exactly as in a run.
  defaultTimeoutMs?: number;
  idleMs?: number;
  // Teardown signal (D12/D16): an auditor cut off mid-wait settles aborted with
  // its tree kept, rather than leaving a worktree behind.
  signal?: AbortSignal;
  pleachVersion?: string;
  // Which redaction this close wrote under (issue #107), recorded in the
  // receipt's facts exactly as a run records it.
  redaction?: Redaction;
}

export interface AuditNodeResult {
  node: string;
  // 'closed' — the audit passed, node/<id> is published, the ledger closed it.
  // 'partial' — it passed and published, and the ledger declined the close.
  // 'quarantined' — it did not pass; nothing is published.
  status: 'closed' | 'partial' | 'quarantined';
  // The published commit, when the close made one.
  sha?: string;
  // This close's own receipt hash — where its record is filed. Absent when the
  // close never got far enough to write one (nothing committed, nothing pinned).
  receipt?: string;
}

export async function auditNode(
  plan: Plan,
  nodeId: string,
  deps: ConductorDeps,
  opts: AuditNodeOpts,
): Promise<AuditNodeResult> {
  validatePlan(plan); // throws PlanInvalidError — the face maps exit 2.

  const node = plan.nodes.find((n) => n.id === nodeId);
  if (node === undefined) {
    throw new AuditRefusedError(nodeId, 'no node with that id in this plan');
  }
  if (node.accept.audit === undefined) {
    throw new AuditRefusedError(nodeId, 'the node declares no audit — there is no gate to re-run');
  }

  const lock = await deps.lock.acquire(opts.repoRoot, plan.source);
  try {
    return await auditUnderLock(plan, node, deps, opts);
  } finally {
    await lock.release();
  }
}

async function auditUnderLock(
  plan: Plan,
  node: Node,
  deps: ConductorDeps,
  opts: AuditNodeOpts,
): Promise<AuditNodeResult> {
  const seed = await seedFrom(plan, node, deps, opts.repoRoot);
  const start = await auditStart(plan, node, deps, opts.repoRoot, seed.sha);
  const timeoutMs = node.policy.timeoutMs ?? opts.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;

  await deps.journal.append({ event: 'node-start', node: node.id });
  const startedAt = Date.now();

  let iso: Isolation;
  try {
    iso = await deps.isolate.isolate(node, start);
  } catch (err) {
    if (err instanceof IsolateCatastrophicError) {
      throw new AuditRefusedError(
        node.id,
        `the quarantined tree could not be checked out again: ${err.detail}`,
      );
    }
    throw err;
  }

  // From here a live worktree is held, so every path out of it — a close, a
  // refusal, a throw from the auditor's own seam — goes through one dispose,
  // after the close has finished with the tree (#74).
  try {
    // What the build delivered, staged before setup or an auditor writes here.
    await deps.isolate.stage(iso.cwd, await collectDelivery(deps, node, iso.cwd, []));
    const hiring = hiringFor(deps, { source: plan.source, node: node.id });
    const outcome = await adjudicate(node, iso, hiring, opts, timeoutMs);
    // What the tree being judged got through of a phased work list (D13), as the
    // close that kept it recorded — carried, never recomputed.
    outcome.redSealedAt = seed.redSealedAt;
    const close: Close = {
      plan,
      node,
      deps,
      durationMs: Date.now() - startedAt,
      // Setup and the auditor ran, never the cast (D19): the work judged here
      // came from a build this close is not about.
      spawned: false,
      base: { kind: 'quarantine', sha: seed.sha },
      pleachVersion: opts.pleachVersion ?? '0.0.0-dev',
      redaction: opts.redaction ?? 'plotplot',
    };
    return outcome.verdict.status === 'done'
      ? await publishClose(close, iso, outcome, opts.repoRoot)
      : await quarantineClose(close, iso, outcome);
  } finally {
    await disposeOrJournal(deps, iso, node.id);
  }
}

// One adjudication, spent once: the build's attempts are the build receipt's,
// and `facts.base` links this close back to them.
const ATTEMPTS = 1;

// Setup, then the audit ladder and only it, over the tree a build handed over.
// The answer has the shape a build's result has, so it closes by the same rules.
// It touched no file: the delivery is the build's, already committed.
async function adjudicate(
  node: Node,
  iso: Isolation,
  deps: ConductorDeps,
  opts: AuditNodeOpts,
  timeoutMs: number,
): Promise<RunNodeResult> {
  // A dependency that moved since the build can conflict with the quarantined
  // tree. Resolving a merge is work, and work belongs to a run — refuse before
  // an auditor turn is spent on a tree full of markers. The quarantine stands.
  if (iso.conflictFiles.length > 0) {
    throw new AuditRefusedError(
      node.id,
      `merging the quarantined tree onto its verified base conflicts in: ${iso.conflictFiles.join(', ')} — re-run the node`,
    );
  }

  const gates: GateRecord[] = [];
  const refused = (
    gate?: { ran: string; exitCode: number },
    status: 'failed' | 'aborted' = 'failed',
  ): Pick<RunNodeResult, 'verdict' | 'gates'> => ({
    verdict: unverifiedVerdict(node, status, ATTEMPTS, gate !== undefined ? { gate } : {}),
    gates,
  });

  // The tree is new, so what the audit command needs installed in it is no more
  // installed than it would be for a run's first attempt.
  if (node.setup) {
    const { output, exitCode } = await execGateWithRetry(deps, node.id, 'setup', node.setup, {
      cwd: iso.cwd,
      timeoutMs,
      signal: opts.signal,
    });
    gates.push({ gate: 'setup', exitCode });
    if (haltedMidCommand(exitCode, opts.signal)) {
      return refused({ ran: 'setup:aborted', exitCode: SCAN_EXIT }, 'aborted');
    }
    if (exitCode !== 0) {
      return { ...refused({ ran: node.setup, exitCode }), gateOutputTail: outputTail(output) };
    }
  }

  const audit = node.accept.audit as NonNullable<Node['accept']['audit']>;
  const wait = { signal: opts.signal, idleMs: opts.idleMs };
  const ladder = await runAuditLadder(node, iso, deps, timeoutMs, wait, ATTEMPTS);
  if (ladder.kind === 'tampered') {
    const ran = `${audit.command} (gate tampered: ${ladder.files.join(', ')})`;
    gates.push({ gate: 'audit-tamper', exitCode: SCAN_EXIT });
    return refused({ ran, exitCode: SCAN_EXIT });
  }
  // The auditor never spoke: its egress never parsed, or it died, timed out, or
  // the run's own signal cut it off (that last one is an abort).
  if (ladder.kind === 'unadjudicated') {
    const gate = { ran: ladder.gateRan, exitCode: SCAN_EXIT };
    return { ...refused(gate, ladder.aborted ? 'aborted' : 'failed'), audit: ladder.records };
  }
  // Checked and refused: the verdicts carry the reasons, so no gate record
  // speaks for them (the receipt relays them verbatim — §D).
  if (ladder.kind === 'fail') return { ...refused(), audit: ladder.records };
  return {
    verdict: {
      node: node.id,
      status: 'done',
      output: ladder.result,
      evidence: { filesTouched: [] },
      telemetry: {},
      attempts: ATTEMPTS,
    },
    gates,
    audit: ladder.records,
  };
}

// ── the close that stands on a quarantine ────────────────────────────────────

// A pass: commit-before-emit (B2). node/<id> and its SHA exist before the
// ledger is told anything, and the receipt's hash rides in the commit's trailer.
async function publishClose(
  close: Close,
  iso: Isolation,
  outcome: RunNodeResult,
  repoRoot: string,
): Promise<AuditNodeResult> {
  const { deps, node, plan } = close;
  await journalVerdict(close, outcome, close.base);

  const receipt = mintReceipt(factsOf(close, outcome));
  // The index holds the tree the build handed over, judged and now verified, and
  // never the auditor's own droppings. The commit runs the repository's hooks
  // over it, as the build's own would have.
  const commit = await commitVerified(close, iso, receipt, 're-audited');
  if (commit.kind === 'refused') {
    // Nothing was published, so nothing pins this receipt and none is written
    // (a receipt whose hash no history carries proves nothing). The tree the
    // re-audit judged is still on its quarantine branch, exactly as it was.
    await deps.journal.append({ event: 'gate-fail', node: node.id, gate: commit.gate });
    await emitOrJournal(deps, unverifiedVerdict(node, 'failed', ATTEMPTS), plan.source);
    return { node: node.id, status: 'quarantined' };
  }
  const { sha } = commit;

  const { verdict } = outcome;
  const decision = await emitOrJournal(
    deps,
    { ...verdict, evidence: { ...verdict.evidence, diffRef: sha } },
    plan.source,
  );
  // Published, so the receipt its trailer pins is written whatever the ledger
  // said (D59).
  const patch = await patchRefs(deps.isolate, iso.cwd, sha);
  await dropEarlierArtifacts(close, outcome, receipt);
  await writeReceiptOrJournal(deps, node.id, { ...receipt, refs: { diffRef: sha, ...patch } });

  if (decision?.closed) {
    await deps.journal.append({
      event: 'closed',
      node: node.id,
      sha,
      ...(receipt.facts.degraded.length > 0 ? { degraded: receipt.facts.degraded } : {}),
    });
    // The tree a rebuild left for its auditor holds the stack it was pinned at,
    // so this close answers the pin as the rebuild's own would have.
    if (await clearPin(deps, repoRoot, node.id)) {
      await deps.journal.append({ event: 'land-rebuild-done', node: node.id });
    }
    return { node: node.id, status: 'closed', sha, receipt: receipt.sha256 };
  }
  // Published and gated green, but the ledger declined to verify-close it —
  // 'partial', exactly as in a run: nothing broke, it is simply not verified.
  await deps.journal.append({ event: 'not-closed', node: node.id });
  return { node: node.id, status: 'partial', sha, receipt: receipt.sha256 };
}

// Anything else: the tree was judged and refused. The verdict is the record and
// the tree it judged earns a commit of its own on quarantine/<id> — even when
// the re-audit changed nothing in it, because a refusal with no artifact is a
// terminal verdict nobody can resolve back to what it judged (D11).
async function quarantineClose(
  close: Close,
  iso: Isolation,
  outcome: RunNodeResult,
): Promise<AuditNodeResult> {
  const { deps, node, plan } = close;
  await journalVerdict(close, outcome, close.base);
  const receipt = mintReceipt(factsOf(close, outcome));
  const refs = await quarantineTree(deps, plan, node, iso, receipt, { audited: true });
  await dropEarlierArtifacts(close, outcome, receipt);
  await writeReceiptOrJournal(deps, node.id, {
    ...receipt,
    ...(refs !== undefined ? { refs } : {}),
  });
  return { node: node.id, status: 'quarantined', receipt: receipt.sha256 };
}

// A re-audit runs no smoke and no worker, so it has nothing to keep. What the
// build kept stays under the build's own name and is no longer the latest (D91).
async function dropEarlierArtifacts(
  { deps, node }: Close,
  outcome: RunNodeResult,
  receipt: Receipt,
): Promise<void> {
  await keepArtifactsOrJournal(deps, node, undefined, outcome, receipt);
}

// ── what the verb stands on ──────────────────────────────────────────────────

// The close that quarantined the tree this run is about to judge. Every refusal
// here is a fact about that close, read before anything is spawned or written:
// a re-audit changes no state until the auditor has spoken.
async function seedFrom(
  plan: Plan,
  node: Node,
  deps: ConductorDeps,
  repoRoot: string,
): Promise<{ branch: string; sha: string; redSealedAt?: number }> {
  const receipt = await deps.receipts.read(node.id);
  if (receipt === null) {
    throw new AuditRefusedError(
      node.id,
      'no close receipt on file — nothing says its build was green',
    );
  }
  // Receipts and quarantines are filed by node id, and two plans may share one.
  if (receipt.facts.source !== plan.source) {
    throw new AuditRefusedError(
      node.id,
      `its latest close belongs to another plan (${receipt.facts.source})`,
    );
  }
  if (receipt.derived !== 'quarantined') {
    throw new AuditRefusedError(
      node.id,
      `its latest close derived '${receipt.derived}' — only a quarantine is left to re-adjudicate`,
    );
  }
  // The close this makes records the plan's acceptance, and a re-audit runs no
  // smoke: a changed one would be recorded as passed by work it never judged.
  if (receipt.facts.acceptance.smoke !== node.accept.smoke) {
    throw new AuditRefusedError(
      node.id,
      "the plan's smoke changed since its build — re-run the node, so the new one judges it",
    );
  }
  // The build must have been green: a re-audit adjudicates work, it never
  // excuses a red gate. The smoke is the gate that says the build stands, and
  // no smoke recorded is no such claim.
  const smoke = receipt.facts.gates.find((g) => g.gate === 'smoke');
  if (smoke === undefined || smoke.exitCode !== 0) {
    if (receipt.facts.base === undefined) {
      throw new AuditRefusedError(
        node.id,
        'its latest close records no green smoke — an audit verdict over an unproven build proves nothing',
      );
    }
    // Its latest close was itself a re-audit, which runs no smoke of its own.
    // The only thing that changes the question is the audit command: re-asking
    // the same one forever is the loop the refusal exists to stop, but a
    // changed command is a different audit and is allowed through.
    const current = node.accept.audit?.command;
    const recorded = receipt.facts.auditCommand;
    if (recorded !== undefined && recorded === current) {
      throw new AuditRefusedError(
        node.id,
        `its latest close was a re-audit of the same audit command (${current}) — change the plan's accept.audit.command to re-audit it again`,
      );
    }
    // recorded === undefined: the previous re-audit predates command recording,
    // so there is nothing to compare against — allow the re-audit once, and the
    // close it writes records the command for the next comparison. recorded !==
    // current: a genuinely different audit, allowed.
  }
  // The other half of SEC4a: an auditor was already admitted to this exact
  // tree, which is what audit records mean — the gate-integrity check passed on
  // it before that auditor was spawned. A close that never reached the audit (a
  // rewritten gate, an interrupted build) is not one to re-adjudicate.
  if (receipt.facts.audit === undefined) {
    throw new AuditRefusedError(
      node.id,
      'its latest close never reached the audit — re-run the node instead',
    );
  }
  const branch = receipt.refs?.quarantineBranch;
  const recorded = receipt.refs?.quarantineSha;
  if (branch === undefined || recorded === undefined) {
    throw new AuditRefusedError(
      node.id,
      'its latest close kept no tree — there is nothing to seed from',
    );
  }
  // C5 verify-before-use: a worker can reach shared refs from inside a
  // worktree, so a quarantine ref is only usable while it still points where
  // the close that wrote it said it did.
  const sha = await deps.isolate.refSha(repoRoot, branch);
  if (sha === null) {
    throw new AuditRefusedError(
      node.id,
      `${branch} does not resolve — the quarantined tree is gone`,
    );
  }
  if (sha !== recorded) {
    throw new AuditRefusedError(node.id, `${branch} has moved since the close that wrote it`);
  }
  // This close judges the tree that close held, so what that tree got through
  // of a phased list (D13) is still true of it — and stays on the record, for
  // the run that resumes this quarantine if the audit refuses it.
  const { redSealedAt } = receipt.facts;
  return { branch, sha, ...(redSealedAt !== undefined ? { redSealedAt } : {}) };
}

// The verified work the build stood on, with the quarantined tree on top, and
// nothing newer: no smoke runs here, so a dependency or a branch tip that moved
// since would be published under a check that never saw it (D87). Dependencies
// resolve through the same B1/C5 chain as a run's, and one that no longer
// resolves refuses as it does there.
async function auditStart(
  plan: Plan,
  node: Node,
  deps: ConductorDeps,
  repoRoot: string,
  quarantineSha: string,
): Promise<IsolateStart> {
  const closed: ClosedSet = new Map(await deps.ledger.readClosed(plan.source));
  const implied = seedClosure(plan, closed);
  const refs = await resolveBases(deps, repoRoot, node.needs, closed, implied);
  for (const [need, ref] of refs) {
    if (await deps.isolate.isAncestor(repoRoot, ref, quarantineSha)) continue;
    throw new AuditRefusedError(
      node.id,
      `'${need}' was verified again since this node was built on it — re-run the node`,
    );
  }
  if (node.needs.length > 0) return isolateStart(node, refs, quarantineSha);
  const base = await deps.isolate.mergeBase(repoRoot, ROOT_BASE_REF, quarantineSha);
  if (base === null) {
    throw new AuditRefusedError(
      node.id,
      'the kept tree shares no history with this branch — re-run the node',
    );
  }
  return { base: [base], work: quarantineSha };
}
