import { providerBackoff } from '../core/backoff.ts';
import { classify, isWorkerReason, spawnRefusalKind } from '../core/classify.ts';
import {
  GateCannotRunError,
  GateFailedError,
  GateHaltedError,
  WorkerSpawnError,
} from '../core/errors.ts';
import {
  mergeEvidence,
  outputTail,
  providerErrorDetailOf,
  providerErrorEvidence,
  providerMessageTail,
  signInBlockedReason,
  spawnErrorDetailOf,
  tail,
} from '../core/evidence.ts';
import { auditDiversityRefusal, DEFAULT_WORKER_PROVIDER } from '../core/validate.ts';
import { unverifiedVerdict } from '../core/verdicts.ts';
import {
  type Attempt,
  type AttemptEnd,
  abortedAt,
  blockedByFile,
  gateCannotRun,
  gateRefused,
  hasAttemptsLeft,
  type NodeTree,
  type RunNodeResult,
  type Step,
  settle,
} from './attempt.ts';
import { sealRedPhase } from './collect.ts';
import type { Worker } from './deps.ts';
import { openGate, restoreGateWrites } from './gates.ts';
import { type RunWorkResult, runWork } from './run-work.ts';
import { journalWorkerKilled, journalWorkerSpawned } from './sessions.ts';
import { sleptThrough } from './sleep.ts';
import { type SettleOutcome, settleWorkingTree } from './tree-settle.ts';

// One attempt's work: a worker is spawned, does it and is gone by the time this
// returns. What went wrong with the provider is waited out in here, because it
// is no fault of the work's; every other end is a step of the node's ladder.

export async function workerTurn(
  attempt: Attempt,
  tree: NodeTree,
  evidence: string | undefined,
): Promise<Step<RunWorkResult>> {
  // Waits spent in this attempt, on workers that never started (issue #177) and
  // on turns the provider or the network ended (issue #151). core/backoff holds
  // the budget; once it is spent the attempt counts as failed.
  const waits = { spawn: 0, provider: 0 };
  let told = evidence;
  for (;;) {
    const hired = await spawnWorker(attempt, tree, waits);
    if (hired.kind !== 'go') return hired;
    const worked = await work(attempt, tree, hired.value, told);
    if (worked.kind !== 'go') return worked;
    const result = worked.value;
    if (result.reason === 'stop') {
      const blocked = await blockedByFile(attempt, tree, result.telemetry);
      return blocked ?? worked;
    }
    if (result.reason !== 'provider-error') return notStopped(attempt, tree, result);

    const { deps, node, opts } = attempt.run;
    const waitMs = providerBackoff(waits.provider, opts.providerBackoffMs);
    if (waitMs === null) {
      // Named on the journal line, where the operator reads.
      return notStopped(
        attempt,
        tree,
        result,
        providerErrorDetailOf(waits.provider, result.message),
      );
    }
    const message = providerMessageTail(result.message);
    await deps.journal.append({
      event: 'provider-error-backoff',
      node: node.id,
      attempt: attempt.number,
      retry: waits.provider,
      waitMs,
      ...(message !== undefined ? { message } : {}),
    });
    waits.provider += 1;
    // The fresh worker is told why it is being asked again (A3).
    told = mergeEvidence(evidence, providerErrorEvidence(result.message));
    if (!(await sleptThrough(deps.sleep, waitMs, opts.signal))) {
      return abortedAt(attempt, 'wait:aborted');
    }
  }
}

// ── spawning ─────────────────────────────────────────────────────────────────

// The worker for this turn; null for a {command} node, which has none.
async function spawnWorker(
  attempt: Attempt,
  { iso }: NodeTree,
  waits: { spawn: number },
): Promise<Step<Worker | null>> {
  const { deps, node, opts } = attempt.run;
  if ('command' in node.work) return { kind: 'go', value: null };
  for (;;) {
    let worker: Worker;
    try {
      worker = await deps.runner.spawnWorker({ ...attempt.cast, cwd: iso.cwd });
    } catch (err) {
      if (!(err instanceof WorkerSpawnError)) throw err;
      if (spawnRefusalKind(err.exitCode) === 'needs-signin') return needsSignIn(attempt, err);
      const waitMs = providerBackoff(waits.spawn, opts.providerBackoffMs);
      if (waitMs === null) {
        const gate = { ran: 'seam:worker', exitCode: -1 };
        return settle(unverifiedVerdict(node, 'failed', attempt.number, { gate }), {
          gateOutputTail: outputTail(err.message),
          verdictDetail: spawnErrorDetailOf(waits.spawn, err),
        });
      }
      await deps.journal.append({
        event: 'spawn-retry',
        node: node.id,
        attempt: attempt.number,
        wait: waits.spawn,
        waitMs,
        detail: tail(err.detail),
      });
      waits.spawn += 1;
      if (await sleptThrough(deps.sleep, waitMs, opts.signal)) continue;
      return abortedAt(attempt, 'wait:aborted');
    }
    opts.onSpawn?.();
    await journalWorkerSpawned(deps, node.id, worker);
    return { kind: 'go', value: worker };
  }
}

// issue #128 — a spawn refused for a sign-in is the provider's need for a
// person, not the work's. The run's fallback takes over once; with no usable
// one the node settles blocked, never a retry on the provider that needs them.
function needsSignIn(attempt: Attempt, err: WorkerSpawnError): AttemptEnd {
  const provider = attempt.cast.provider ?? DEFAULT_WORKER_PROVIDER;
  const second = secondCast(attempt);
  if (second.kind === 'cast') return { kind: 'recast', provider: second.provider };
  const detail = {
    'not-asked': undefined,
    unnamed: 'no fallback provider; the second attempt would have met the same sign-in screen',
    same: `fallback provider '${provider}' is the provider that needs a sign-in`,
    refused: second.refusal,
  }[second.why];
  const blockedReason = signInBlockedReason(err, provider);
  return settle(
    unverifiedVerdict(attempt.run.node, 'blocked', attempt.number, { blockedReason }),
    detail !== undefined ? { verdictDetail: detail } : {},
  );
}

// Who takes over from a provider that is gone (D17): the run's fallback, when
// the plan allows another attempt, it is another provider, and it is not the
// node's own auditor. That last rule is the audit gate's whole worth, so it is
// checked again here, against the provider that would actually build.
type SecondCast =
  | { kind: 'cast'; provider: string }
  | { kind: 'none'; why: 'not-asked' | 'unnamed' | 'same' | 'refused'; refusal?: string };

function secondCast(attempt: Attempt): SecondCast {
  const { node, opts } = attempt.run;
  if (node.policy.onDead !== 'resume' || !hasAttemptsLeft(attempt)) {
    return { kind: 'none', why: 'not-asked' };
  }
  const provider = opts.fallbackProvider;
  if (provider === undefined) return { kind: 'none', why: 'unnamed' };
  if (provider === (attempt.cast.provider ?? DEFAULT_WORKER_PROVIDER)) {
    return { kind: 'none', why: 'same' };
  }
  const refusal = auditDiversityRefusal(node, provider);
  if (refusal !== undefined) return { kind: 'none', why: 'refused', refusal };
  return { kind: 'cast', provider };
}

// ── working ──────────────────────────────────────────────────────────────────

// Drive the node's work through `worker` and its phase gates, then end the
// session. What it handed back becomes this attempt's facts.
async function work(
  attempt: Attempt,
  tree: NodeTree,
  worker: Worker | null,
  evidence: string | undefined,
): Promise<Step<RunWorkResult>> {
  const { deps, node, opts, timeoutMs } = attempt.run;
  const { iso } = tree;
  const { facts } = attempt;
  facts.phaseClosings = undefined;
  let result: RunWorkResult;
  try {
    result = await runWork(node, worker, deps.exec, iso.cwd, {
      timeoutMs,
      evidence,
      signal: opts.signal,
      idleMs: opts.idleMs,
      redSealedAt: tree.redSealedAt,
      onPhaseStart: async (phase, index) => {
        await deps.journal.append({
          event: 'phase-start',
          node: node.id,
          attempt: attempt.number,
          phase,
          index,
        });
      },
      // Kept as each phase ends: a phase gate that fails throws the result away,
      // and the message before it is what explains the failure (D84).
      onClosing: (closing) => {
        facts.phaseClosings = [...(facts.phaseClosings ?? []), closing];
      },
      openGate: (gate) => openGate(deps.journal, node.id, attempt.number, gate),
      sealRed: async (red, exitCode, phaseIndex) => {
        await sealRedPhase(node, iso, deps, red, exitCode);
        tree.redSealedAt = phaseIndex;
      },
      wroteBlocked: async () => (await deps.isolate.readBlocked(iso)) !== null,
      recordGateTree: () => deps.isolate.recordTree(iso.cwd),
      restoreGateTree: (before, gate) => restoreGateWrites(deps, node.id, gate, iso.cwd, before),
      settleTree: () => settleGate(attempt, tree),
    });
  } catch (err) {
    await endSession(attempt, worker);
    if (err instanceof GateHaltedError) return abortedAt(attempt, `${err.gate}:aborted`);
    if (err instanceof GateCannotRunError) return gateCannotRun(attempt, err);
    if (err instanceof GateFailedError) {
      return (await blockedByFile(attempt, tree)) ?? gateRefused(attempt, err);
    }
    throw err;
  }
  await endSession(attempt, worker);

  // A {command} node has no worker, and its output is no handback (D84).
  facts.handback = worker !== null ? result.finalMessage : undefined;
  facts.readFailure = result.readFailure;
  // A completed stop whose read succeeded but returned nothing is named (issue
  // #109). A non-stop end keeps nothing either way.
  facts.handbackEmpty =
    worker !== null &&
    result.reason === 'stop' &&
    result.finalMessage === '' &&
    result.readFailure === undefined;
  return { kind: 'go', value: result };
}

async function endSession(attempt: Attempt, worker: Worker | null): Promise<void> {
  await worker?.kill();
  await journalWorkerKilled(attempt.run.deps, attempt.run.node.id, worker);
}

// The worker stopped, but its own background command may still be writing the
// tree a gate is about to read (issue #127). Waits for it to go quiet, as a gate
// of its own; throws GateFailedError when it never does.
export async function settleGate(attempt: Attempt, { iso }: NodeTree): Promise<SettleOutcome> {
  const { deps, node, opts } = attempt.run;
  const close = await openGate(deps.journal, node.id, attempt.number, 'settle');
  try {
    const settled = await settleWorkingTree(node.id, iso.cwd, deps, opts.signal, {
      windowMs: opts.settleMs,
    });
    if (settled.kind === 'settled') await close(0);
    return settled;
  } catch (err) {
    if (err instanceof GateFailedError) await close(err.exitCode, err.evidence);
    throw err;
  }
}

// ── a turn that did not end in a stop ────────────────────────────────────────

async function notStopped(
  attempt: Attempt,
  tree: NodeTree,
  result: RunWorkResult,
  providerDetail?: string,
): Promise<AttemptEnd> {
  const { deps, node } = attempt.run;
  // A runner that named nothing ended abnormally without saying how; classify
  // reads that as an abort, and so does the gate string.
  const reason = result.reason ?? 'aborted';
  // The adapter hands over the string the runner printed; one the contract does
  // not name falls to terminal and is recorded (D23).
  if (!isWorkerReason(reason)) {
    await deps.journal.append({
      event: 'seam-violation',
      node: node.id,
      reason,
      detail: 'umbel wait returned a reason contracts/runner.md does not name',
    });
  }
  const klass = classify({ kind: 'worker', reason });
  const saw = sawAtEnd(result);
  // A dead end is about the provider (D17) and an aborted one about the run
  // (D16); every other end left the work's own tree to read.
  if (klass !== 'dead' && reason !== 'aborted') {
    const blocked = await blockedByFile(attempt, tree, result.telemetry, saw);
    if (blocked !== null) return blocked;
  }
  if (klass === 'blocked') {
    const evidence = { blockedReason: result.message };
    return settle(
      unverifiedVerdict(node, 'blocked', attempt.number, evidence, result.telemetry),
      saw,
    );
  }
  if (klass === 'dead') return providerDied(attempt, saw);
  if (reason === 'aborted') return abortedAt(attempt, 'wait:aborted', saw);

  if (klass === 'retryable' && hasAttemptsLeft(attempt)) {
    const ended = `previous attempt ended: ${reason}`;
    return {
      kind: 'retry',
      evidence: result.message !== undefined ? `${ended}\n${result.message}` : ended,
    };
  }
  const gate = { ran: `wait:${reason}`, exitCode: -1 };
  return settle(unverifiedVerdict(node, 'failed', attempt.number, { gate }), {
    ...saw,
    ...(providerDetail !== undefined ? { verdictDetail: providerDetail } : {}),
  });
}

// What the runner saw at an abnormal end, when it could see anything (D11).
function sawAtEnd(result: RunWorkResult): Pick<RunNodeResult, 'runnerDetail'> {
  const { paneTail, processExit } = result;
  if (paneTail === undefined && processExit === undefined) return {};
  return {
    runnerDetail: {
      ...(paneTail !== undefined ? { paneTail } : {}),
      ...(processExit !== undefined ? { processExit } : {}),
    },
  };
}

// A dead attempt says the provider is gone, not that the work is wrong (D17),
// so the next attempt only happens on a different provider. With no usable one
// the attempt that would have re-run the same outage is not spent, and the
// verdict's journal line says so.
function providerDied(attempt: Attempt, saw: Pick<RunNodeResult, 'runnerDetail'>): AttemptEnd {
  const { node, opts } = attempt.run;
  const second = secondCast(attempt);
  if (second.kind === 'cast') return { kind: 'recast', provider: second.provider };
  const fallback = opts.fallbackProvider;
  if (second.why === 'refused') {
    const gate = { ran: `fallback provider '${fallback}': ${second.refusal}`, exitCode: -1 };
    return settle(unverifiedVerdict(node, 'failed', attempt.number, { gate }), {
      verdictDetail: second.refusal,
      ...saw,
    });
  }
  const unspent = {
    'not-asked': undefined,
    unnamed: 'no fallback provider; the second attempt would have spent the same dead provider',
    same: `fallback provider '${fallback}' is the same dead provider`,
  }[second.why];
  // Name the end (D11): a bare 'dead' once took a manual reproduction to read.
  const gate = { ran: 'wait:dead', exitCode: -1 };
  return settle(unverifiedVerdict(node, 'dead', attempt.number, { gate }), {
    ...(unspent !== undefined ? { verdictDetail: unspent } : {}),
    ...saw,
  });
}
