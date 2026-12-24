import { GateFailedError, IsolateCatastrophicError, PlanInvalidError } from '../core/errors.ts';
import {
  markerEvidence,
  mergeEvidence,
  outputTail,
  rebuildEvidence,
  resumeEvidence,
  retryEvidence,
} from '../core/evidence.ts';
import type { AuditResult, Node } from '../core/plan.ts';
import { AUDIT_READS_FROM_MS, recordPrinted } from '../core/proof-record.ts';
import { sha256Hex } from '../core/receipt.ts';
import { parseSarif } from '../core/sarif.ts';
import { auditDiversityRefusal, DEFAULT_WORKER_PROVIDER } from '../core/validate.ts';
import { unverifiedVerdict } from '../core/verdicts.ts';
import {
  type Attempt,
  type AttemptEnd,
  abortedAt,
  type Cast,
  commandGateEnd,
  gateRefused,
  type NodeRun,
  type NodeTree,
  type RunNodeOpts,
  type RunNodeResult,
  retryOrFail,
  type SeamLane,
  type Step,
  settle,
} from './attempt.ts';
import { type RecordOffer, runAuditLadder } from './audit-ladder.ts';
import { disposeOrJournal } from './closing.ts';
import { collectDelivery, saidBy, scanHygiene } from './collect.ts';
import type { TreeCommand } from './composition.ts';
import type { ConductorDeps, IsolateStart } from './deps.ts';
import { type CommandGate, execGateWithRetry, openGate, SCAN_EXIT } from './gates.ts';
import type { RunWorkResult } from './run-work.ts';
import { settleGate, workerTurn } from './worker-turn.ts';

// ── run-node: one node, from its tree to a verdict ───────────────────────────
//
// An attempt climbs the ladder: isolate, setup, work, settle, stage and scan,
// smoke, audit. Each rung lets it go on or ends it (AttemptEnd), and only the
// loop here decides what an end means for the next attempt. Every verdict hands
// its live tree back, because an unfinished turn holds work too (D11, D16): the
// caller commits it or quarantines it, then disposes it.
export async function runNode(
  node: Node,
  start: IsolateStart,
  deps: ConductorDeps,
  opts: RunNodeOpts,
): Promise<RunNodeResult> {
  // Resolved-provider diversity preflight (binding prose) — before any spawn.
  const refusal = auditDiversityRefusal(node, node.worker.provider ?? DEFAULT_WORKER_PROVIDER);
  if (refusal !== undefined) throw new PlanInvalidError([refusal]);

  const timeoutMs = node.policy.timeoutMs ?? opts.defaultTimeoutMs;
  const run: NodeRun = { node, deps, opts, timeoutMs };
  let cast: Cast = { provider: node.worker.provider, model: node.worker.model };
  let tree: NodeTree | null = null;
  let evidence: string | undefined;
  for (let number = 1; ; number += 1) {
    const attempt: Attempt = {
      run,
      number,
      cast,
      tree,
      evidence,
      lane: 'isolate',
      facts: { gates: [] },
    };
    let end: AttemptEnd;
    try {
      end = await climb(attempt, start);
    } catch (err) {
      end = surprised(attempt, err);
    }
    tree = attempt.tree;
    if (end.kind === 'settle') return handBack(attempt, end.result);
    if (end.kind === 'recast') {
      cast = { provider: end.provider };
      evidence = undefined;
      if (tree !== null) await disposeOrJournal(deps, tree.iso, node.id);
      tree = null;
    } else {
      evidence = end.evidence;
    }
  }
}

// Every result carries the final attempt's facts, for the receipt to be minted
// from (§D), and the tree, when there is one.
function handBack({ facts, tree }: Attempt, result: RunNodeResult): RunNodeResult {
  return {
    ...facts,
    ...result,
    ...(tree?.redSealedAt !== undefined ? { redSealedAt: tree.redSealedAt } : {}),
    ...(tree !== null ? { iso: tree.iso } : {}),
  };
}

// A surprise the ladder did not name settles the node (D23): the attempt in
// flight counted, the seam's text as the failed gate's tail, and the step that
// picks the work up.
function surprised(attempt: Attempt, err: unknown): AttemptEnd {
  const { run, number, lane, tree, facts } = attempt;
  const message = err instanceof Error ? err.message : String(err);
  const gate = `seam:${lane}`;
  const nextStep = surpriseNextStep(run.node, lane, tree !== null);
  facts.gates.push({ gate, exitCode: -1 });
  return settle(
    unverifiedVerdict(run.node, 'failed', number, { gate: { ran: gate, exitCode: -1 } }),
    {
      gateOutputTail: outputTail(message),
      verdictDetail: `${message} — next: ${nextStep}`,
      nextStep,
    },
  );
}

// What picks a surprised node's work up (D23). A tree whose work and smoke
// were green needs its audit alone; any other kept tree is resumed by a re-run
// (D17); with no tree there is nothing to resume.
function surpriseNextStep(node: Node, lane: SeamLane, kept: boolean): string {
  if (!kept) return 're-run the plan';
  if (lane === 'audit') return `pleach audit <plan.json> ${node.id}`;
  return `re-run the plan: the node resumes from quarantine/${node.id}`;
}

// ── the ladder ───────────────────────────────────────────────────────────────

async function climb(attempt: Attempt, start: IsolateStart): Promise<AttemptEnd> {
  const { node, deps } = attempt.run;
  // A watcher reads the journal as a stream (issue #63). `provider` is resolved,
  // never absent, exactly as the verdict's.
  await deps.journal.append({
    event: 'attempt-start',
    node: node.id,
    attempt: attempt.number,
    provider: attempt.cast.provider ?? DEFAULT_WORKER_PROVIDER,
  });

  const placed = attempt.tree !== null ? null : await isolate(attempt, start);
  if (placed !== null && placed.kind !== 'go') return placed;
  const tree = attempt.tree as NodeTree;
  const evidence = firstWords(attempt, tree, placed !== null);

  attempt.lane = 'setup';
  const setup = await setupGate(attempt, tree);
  if (setup !== null) return setup;

  attempt.lane = 'worker';
  const turn = await workerTurn(attempt, tree, evidence);
  if (turn.kind !== 'go') return turn;
  const result = turn.value;
  const moving = await promptSettle(attempt, tree);
  if (moving !== null) return moving;

  attempt.lane = 'stage';
  const staged = await stageDelivery(attempt, tree, result);
  if (staged.kind !== 'go') return staged;

  attempt.lane = 'smoke';
  const smoke = await smokeGate(attempt, tree);
  if (smoke !== null) return smoke;
  const composition = await compositionGate(attempt, tree);
  if (composition !== null) return composition;

  attempt.lane = 'audit';
  const audit = await auditGate(attempt, tree);
  if (audit.kind !== 'go') return audit;

  return settle({
    node: node.id,
    status: 'done',
    output: audit.value,
    evidence: { diffRef: undefined, filesTouched: staged.value, blockedReason: undefined },
    telemetry: result.telemetry,
    attempts: attempt.number,
  });
}

// Every tree of this node starts from the same refs, so a resumed or rebuilt
// node's fresh tree carries its earlier seal again.
async function isolate(attempt: Attempt, start: IsolateStart): Promise<Step<void>> {
  const { node, deps, opts } = attempt.run;
  try {
    attempt.tree = {
      iso: await deps.isolate.isolate(node, start),
      redSealedAt: opts.resumedFrom?.redSealedAt ?? opts.rebuild?.redSealedAt,
    };
    return { kind: 'go', value: undefined };
  } catch (err) {
    if (!(err instanceof IsolateCatastrophicError)) throw err;
    const refs = [...start.base, ...(start.work !== undefined ? [start.work] : [])];
    const gate = { ran: `isolate ${refs.join(',')}`, exitCode: -1 };
    return settle(unverifiedVerdict(node, 'failed', attempt.number, { gate }));
  }
}

// What the worker is told besides its prompt: why the last attempt failed,
// where a tree it has not seen before came from (D17), and, the first time,
// what its merges left to resolve. A rebuild explains its whole situation
// instead (issue #116).
function firstWords(attempt: Attempt, { iso }: NodeTree, fresh: boolean): string | undefined {
  const { opts } = attempt.run;
  const resumed =
    fresh && opts.resumedFrom !== undefined ? resumeEvidence(opts.resumedFrom) : undefined;
  let merges: string | undefined;
  if (attempt.number === 1 && opts.rebuild !== undefined) {
    merges = rebuildEvidence(opts.rebuild.onto, iso.conflictFiles, opts.rebuild.red);
  } else if (attempt.number === 1 && iso.conflictFiles.length > 0) {
    merges = `Resolve merge conflicts in: ${iso.conflictFiles.join(', ')}`;
  }
  const failed = attempt.evidence !== undefined ? retryEvidence(attempt.evidence) : undefined;
  return mergeEvidence(failed, mergeEvidence(resumed, merges));
}

// Setup is idempotent by contract, so a retry runs it again in the same tree. A
// rebuilt node's tree is set up for the nodes it shares it with too, whose
// checks run in it (D77).
async function setupGate(attempt: Attempt, tree: NodeTree): Promise<AttemptEnd | null> {
  const { node, opts, timeoutMs } = attempt.run;
  const own = node.setup ? [{ command: node.setup, timeoutMs }] : [];
  return plainGates(attempt, tree, 'setup', [...own, ...others(opts.rebuild?.setups, node.setup)]);
}

// The checks of the work a rebuilt node stands with (D77). They passed until its
// work was there, so its own smoke cannot say that the rebuild worked.
async function compositionGate(attempt: Attempt, tree: NodeTree): Promise<AttemptEnd | null> {
  const { node, opts } = attempt.run;
  return plainGates(attempt, tree, 'composition', others(opts.rebuild?.smokes, node.accept.smoke));
}

const others = (commands: readonly TreeCommand[] = [], own: string | undefined) =>
  commands.filter(({ command }) => command !== own);

// Commands judged by their exit code alone. The first red ends the attempt.
async function plainGates(
  attempt: Attempt,
  { iso }: NodeTree,
  gate: CommandGate,
  commands: readonly TreeCommand[],
): Promise<AttemptEnd | null> {
  const { node, deps, opts } = attempt.run;
  for (const { command, timeoutMs } of commands) {
    const close = await openGate(deps.journal, node.id, attempt.number, gate);
    const { output, exitCode } = await execGateWithRetry(deps, node.id, gate, command, {
      cwd: iso.cwd,
      timeoutMs,
      signal: opts.signal,
    });
    await close(exitCode, output);
    attempt.facts.gates.push({ gate, exitCode });
    const end = commandGateEnd(attempt, gate, command, exitCode, output);
    if (end !== null) return end;
  }
  return null;
}

// The {prompt} shape's settle. A {phases} node settled before each of its gates
// inside its turn, and a {command} node has no worker to wait for.
async function promptSettle(attempt: Attempt, tree: NodeTree): Promise<AttemptEnd | null> {
  if (!('prompt' in attempt.run.node.work)) return null;
  try {
    const settled = await settleGate(attempt, tree);
    return settled.kind === 'aborted' ? abortedAt(attempt, 'settle:aborted') : null;
  } catch (err) {
    if (err instanceof GateFailedError) return gateRefused(attempt, err);
    throw err;
  }
}

// Conflict markers (C1), scoped staging (C2: nothing re-stages after this), and
// the hygiene battery over what the builder changed (§E). Answers with the
// delivery.
async function stageDelivery(
  attempt: Attempt,
  { iso }: NodeTree,
  result: RunWorkResult,
): Promise<Step<string[]>> {
  const { node, deps } = attempt.run;
  const { facts, number } = attempt;

  const closeMarker = await openGate(deps.journal, node.id, number, 'marker');
  const markers = await deps.isolate.scanMarkers(iso.cwd);
  const marked = markers.length > 0;
  facts.gates.push({ gate: 'marker', exitCode: marked ? SCAN_EXIT : 0 });
  await closeMarker(marked ? SCAN_EXIT : 0, markerEvidence(markers));
  if (marked) {
    return retryOrFail(attempt, markerEvidence(markers), { ran: 'marker', exitCode: SCAN_EXIT });
  }

  const files = await collectDelivery(deps, node, iso.cwd, result.filesTouched);
  await deps.isolate.stage(iso.cwd, files);
  // The receipt counts what the index holds (D19): a path the worker named but
  // never changed was handed to staging and staged nothing. Counted from the
  // verified base, so what a red phase sealed is in it (D92).
  const delivered = await deps.isolate.changedSince(iso.cwd, iso.base);
  facts.stagedFiles = delivered;

  const closeHygiene = await openGate(deps.journal, node.id, number, 'hygiene');
  const dirty = await scanHygiene(deps, node, iso, files, saidBy(result));
  if (dirty !== null) {
    const gate = `hygiene:${dirty.kind}`;
    facts.gates.push({ gate, exitCode: SCAN_EXIT });
    await closeHygiene(SCAN_EXIT, dirty.evidence);
    const ran = { ran: gate, exitCode: SCAN_EXIT };
    return retryOrFail(attempt, dirty.evidence, ran, dirty.evidence);
  }
  facts.gates.push({ gate: 'hygiene', exitCode: 0 });
  await closeHygiene(0);
  return { kind: 'go', value: delivered };
}

async function smokeGate(attempt: Attempt, { iso }: NodeTree): Promise<AttemptEnd | null> {
  const { node, deps, timeoutMs } = attempt.run;
  const command = node.accept.smoke;
  if (!command) return null;
  const close = await openGate(deps.journal, node.id, attempt.number, 'smoke');
  const ran = await execGateWithRetry(deps, node.id, 'smoke', command, {
    cwd: iso.cwd,
    timeoutMs,
    signal: attempt.run.opts.signal,
  });
  const { output, stdout, exitCode, durationMs } = ran;
  const record = exitCode === 0 ? recordPrinted(stdout) : undefined;
  if (record !== undefined) attempt.facts.proven = { record, durationMs };
  // A findings log outlives the tree (D14). The parse decides, not the exit
  // code: a `weeder check --strict` that fails wrote the log that says why. It
  // is redacted (issue #107) before it is hashed, so the sealed hash and the
  // kept file agree, and no secret it quotes reaches the receipt store.
  const log = parseSarif(stdout) !== null ? await deps.redact.redact(stdout) : undefined;
  attempt.facts.smokeStdout = log;
  attempt.facts.gates.push({
    gate: 'smoke',
    exitCode,
    ...(log !== undefined ? { artifactSha: sha256Hex(log) } : {}),
    ...(record !== undefined ? { record } : {}),
  });
  await close(exitCode, output, record !== undefined ? { record } : {});
  return commandGateEnd(attempt, 'smoke', command, exitCode, output);
}

// The record the audit may read (D78). A short smoke offers none: the audit then
// executes, and a flaky or tampered pass has a second run to get past.
function auditOffer({ run, facts }: Attempt): RecordOffer | undefined {
  const { smoke } = run.node.accept;
  if (smoke === undefined || facts.proven === undefined) return undefined;
  const { record, durationMs } = facts.proven;
  if (durationMs < (run.opts.auditReadsFromMs ?? AUDIT_READS_FROM_MS)) return undefined;
  return { proven: smoke, record };
}

async function auditGate(
  attempt: Attempt,
  { iso }: NodeTree,
): Promise<Step<AuditResult | undefined>> {
  const { node, deps, opts, timeoutMs } = attempt.run;
  const { audit } = node.accept;
  if (audit === undefined) return { kind: 'go', value: undefined };
  const wait = { signal: opts.signal, idleMs: opts.idleMs };
  const ladder = await runAuditLadder(node, iso, deps, timeoutMs, wait, attempt.number, {
    offer: auditOffer(attempt),
  });

  if (ladder.kind === 'tampered') {
    const files = ladder.files.join(', ');
    const ran = `${audit.command} (gate tampered: ${files})`;
    attempt.facts.gates.push({ gate: 'audit-tamper', exitCode: SCAN_EXIT });
    const evidence =
      `You modified the audit gate file(s): ${files}. ` +
      "Revert them to their original content — the audit must run the plan's " +
      'pristine gate, not yours.';
    return retryOrFail(attempt, evidence, { ran, exitCode: SCAN_EXIT }, ran);
  }
  attempt.facts.audit = ladder.records;
  if (ladder.kind === 'pass' && ladder.fromRecord) attempt.facts.fromRecord = ['audit'];
  if (ladder.kind === 'unadjudicated') {
    if (ladder.aborted) return abortedAt(attempt, ladder.gateRan);
    // The build's gates are green and only the audit has no answer, so the
    // auditor's turn is what to spend again, never the build.
    const gate = { ran: ladder.gateRan, exitCode: SCAN_EXIT };
    return settle(unverifiedVerdict(node, 'failed', attempt.number, { gate }), {
      nextStep: `pleach audit <plan.json> ${node.id}`,
    });
  }
  // A failed audit re-prompts a fresh builder in the same tree.
  if (ladder.kind === 'fail') return retryOrFail(attempt, ladder.evidence);
  return { kind: 'go', value: ladder.result };
}
