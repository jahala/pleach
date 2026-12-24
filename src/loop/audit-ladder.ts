import {
  auditGateTampering,
  buildAuditPrompt,
  EXPECTED_EGRESS,
  extractAuditJson,
} from '../core/audit-egress.ts';
import { classify } from '../core/classify.ts';
import { AuditParseError } from '../core/errors.ts';
import { auditFailEvidence, tail } from '../core/evidence.ts';
import { type AuditResult, AuditResultSchema, type Node } from '../core/plan.ts';
import { offerRecord, saysFromRecord } from '../core/proof-record.ts';
import type { AuditRecord } from '../core/receipt.ts';
import type { ConductorDeps, JudgedTree, WorkerResult } from './deps.ts';
import { openGate } from './gates.ts';
import { journalWorkerKilled, journalWorkerSpawned } from './sessions.ts';

const REAUDIT_BUDGET = 2;

// The audit ladder: the SEC4a gate-integrity rule, then the auditor itself
// bounded by the reaudit budget. The node ladder runs it as its last gate and
// `pleach audit` runs it alone over a quarantined tree (D17) — one ladder, two
// callers, so a re-adjudication is judged by exactly what the run judged it by.
// What the callers differ on is what to DO with the answer: run-node retries
// what a retry can fix, the verb closes or re-quarantines what it was handed.
export type AuditLadderOutcome =
  // The gate names a file this attempt delivered: the plan's check is not the
  // plan's anymore, so no auditor is spawned at all.
  | { kind: 'tampered'; files: string[] }
  // `fromRecord`: the verifier answered a claim from a proof record (D78).
  | { kind: 'pass'; result: AuditResult; records: AuditRecord[]; fromRecord: boolean }
  | { kind: 'fail'; evidence: string; records: AuditRecord[] }
  // The auditor never adjudicated: its egress never parsed within the budget,
  // or it died, timed out, or was cut off mid-wait. `gateRan` names which for
  // the verdict's gate record; `aborted` marks the run's own signal (D16).
  | { kind: 'unadjudicated'; records: AuditRecord[]; gateRan: string; aborted: boolean };

// The proof record the audit may be answered from (D78), and the command whose
// execution wrote it.
export interface RecordOffer {
  proven: string;
  record: string;
}

export async function runAuditLadder(
  node: Node,
  tree: JudgedTree,
  deps: ConductorDeps,
  timeoutMs: number,
  wait: { signal?: AbortSignal; idleMs?: number },
  attempt: number,
  { offer }: { offer?: RecordOffer } = {},
): Promise<AuditLadderOutcome> {
  // node.accept.audit is defined by the caller's guard.
  const audit = node.accept.audit as NonNullable<Node['accept']['audit']>;

  // The audit is a gate like any other (issue #63): the journal carries its
  // start and end around the whole ladder, with the per-check verdicts beside.
  const closeGate = await openGate(deps.journal, node.id, attempt, 'audit');

  // SEC4a — refuse to run a gate the builder rewrote. A repo-local audit
  // script the worker touched is not the plan's gate anymore. Checked against
  // everything that changed since the verified state the tree was made from
  // (D61), so an edit the worker committed itself, one sealed in the red phase
  // and one an earlier attempt left are all seen, and a reverted file is clean.
  // v1.1.5 selfIntegrity: the audit command carries its own fitness-function
  // pin (scoreboard-normalized) and an out-of-tree binary — the phase-2 hub
  // collision's fix. Declared → the token rule stands down; the audit itself
  // refuses real tampering ("base is stale"). Undeclared commands keep the
  // strict rule.
  const tampered = audit.selfIntegrity
    ? []
    : auditGateTampering(audit.command, await deps.isolate.changedSince(tree.cwd, tree.base));
  if (tampered.length > 0) {
    await closeGate(-1, `${audit.command} (gate tampered: ${tampered.join(', ')})`);
    return { kind: 'tampered', files: tampered };
  }

  const command =
    offer === undefined ? audit.command : offerRecord(audit.command, offer.proven, offer.record);
  const outcome = await runAudit(node, command, tree.cwd, deps, timeoutMs, wait);
  // Never adjudicated — the receipt records skip, not fail (§D).
  if (outcome.kind === 'parse-exhausted') {
    await closeGate(-1);
    return {
      kind: 'unadjudicated',
      records: [neverAdjudicated('audit egress unparseable after reaudit budget')],
      gateRan: `${audit.command} (egress unparseable)`,
      aborted: false,
    };
  }
  // The auditor died / timed out / was held at a prompt — it never returned a
  // verdict. Distinct from a fail verdict; the reason is recorded as such.
  if (outcome.kind === 'worker-fault') {
    await closeGate(-1);
    return {
      kind: 'unadjudicated',
      records: [neverAdjudicated(`auditor ${outcome.reason}`)],
      gateRan: `${audit.command} (auditor ${outcome.reason})`,
      aborted: outcome.reason === 'aborted',
    };
  }
  // One audit-check per parsed verdict, as it happens (issue #63) — the same
  // tri-state the receipt relays, on the journal's live channel.
  for (const v of outcome.result.verdicts) {
    await deps.journal.append({
      event: 'audit-check',
      node: node.id,
      attempt,
      check: v.check,
      verdict: v.verdict,
    });
  }
  const records: AuditRecord[] = outcome.result.verdicts.map((v) => ({
    check: v.check,
    verdict: v.verdict,
    reasons: v.reasons,
  }));
  if (outcome.kind === 'fail') {
    await closeGate(-1, outcome.evidence);
    return { kind: 'fail', evidence: outcome.evidence, records };
  }
  const fromRecord = records.some((r) => r.reasons.some(saysFromRecord));
  await closeGate(0, undefined, fromRecord ? { fromRecord } : {});
  return { kind: 'pass', result: outcome.result, records, fromRecord };
}

function neverAdjudicated(why: string): AuditRecord {
  return { check: '(audit)', verdict: 'skip', reasons: [`${why} — never adjudicated`] };
}

type AuditOutcome =
  | { kind: 'pass'; result: AuditResult }
  // fail carries the parsed result too — the receipt relays verdicts verbatim (§D).
  | { kind: 'fail'; evidence: string; result: AuditResult }
  | { kind: 'worker-fault'; reason: string; message?: string }
  | { kind: 'parse-exhausted' };

async function runAudit(
  node: Node,
  command: string,
  cwd: string,
  deps: ConductorDeps,
  timeoutMs: number,
  wait: { signal?: AbortSignal; idleMs?: number },
): Promise<AuditOutcome> {
  // node.accept.audit is defined by the caller's guard.
  const audit = node.accept.audit as NonNullable<Node['accept']['audit']>;

  for (let reaudit = 0; reaudit < REAUDIT_BUDGET; reaudit += 1) {
    const worker = await deps.runner.spawnWorker({
      provider: audit.provider,
      model: audit.model,
      cwd,
    });
    await journalWorkerSpawned(deps, node.id, worker);
    let res: WorkerResult;
    try {
      await worker.send(buildAuditPrompt(command));
      res = await worker.wait({ timeoutMs, signal: wait.signal, idleMs: wait.idleMs });
    } finally {
      await worker.kill();
      await journalWorkerKilled(deps, node.id, worker);
    }

    // A non-stop auditor produced no verdict to read — it died, timed out, or
    // is held at a prompt. Feeding '' to the JSON parser would mis-label this
    // as bad egress; surface it honestly so the journal records WHY.
    if (res.reason !== 'stop') {
      return { kind: 'worker-fault', reason: res.reason ?? 'aborted', message: res.message };
    }

    let parsed: AuditResult;
    try {
      const raw = extractAuditJson(res.finalMessage);
      parsed = AuditResultSchema.parse(raw);
    } catch (err) {
      // Zod failure or AuditParseError → reaudit (bad egress), bounded.
      if (classify({ kind: 'error', error: asError(err) }) === 'reaudit') {
        // #13: the raw auditor message is the ONE artifact that diagnoses an
        // egress failure — keep it (capped) or debug blind, as the phase-2
        // hub rerun proved.
        await deps.journal.append({
          event: 'audit-egress-unparseable',
          node: node.id,
          reaudit,
          expected: EXPECTED_EGRESS,
          egress: tail(res.finalMessage),
        });
        continue;
      }
      // A non-reaudit error from parsing is unexpected; rethrow honestly.
      throw err;
    }

    const failing = parsed.verdicts.filter((v) => v.verdict === 'fail');
    if (failing.length > 0) {
      return { kind: 'fail', evidence: auditFailEvidence(failing), result: parsed };
    }
    return { kind: 'pass', result: parsed };
  }
  return { kind: 'parse-exhausted' };
}

function asError(err: unknown): Error {
  return err instanceof Error ? err : new AuditParseError(String(err));
}
