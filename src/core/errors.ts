import type { GateFault } from './classify.ts';
import type { HygieneFailure } from './hygiene.ts';

// The command line itself is wrong: nothing was read, so nothing was refused by
// a gate.
export class UsageError extends Error {
  readonly name = 'UsageError';
}

export class PlanInvalidError extends Error {
  readonly name = 'PlanInvalidError';
  readonly reasons: string[];

  constructor(reasons: string[]) {
    super(reasons.join('; '));
    this.reasons = reasons;
  }
}

export class ArgvParseError extends Error {
  readonly name = 'ArgvParseError';
  readonly command: string;

  constructor(command: string, detail: string) {
    super(`argv parse error: ${detail}: ${command}`);
    this.command = command;
  }
}

// ledger: D18 — which of the two locks a refusal is about. The run's guards the
// run's own state; the landing's guards the base branch. They are separate
// files and refuse only their own kind, so a refusal that does not say which
// one it is leaves the operator with nothing to act on.
export type LockKind = 'run' | 'land';

export class LockHeldError extends Error {
  readonly name = 'LockHeldError';
  readonly path: string;
  readonly pid: number;
  readonly lock: LockKind;

  constructor(path: string, pid: number, lock: LockKind) {
    super(`${lock} lock held by pid ${pid} at ${path}`);
    this.path = path;
    this.pid = pid;
    this.lock = lock;
  }
}

// ledger: D16 — `pleach stop` found no run to drain: no lockfile for this
// (repoRoot, source), or the pid it names is dead. Nothing is written when this
// throws — a marker no run will ever read is a trap for the next one.
export class NoRunError extends Error {
  readonly name = 'NoRunError';
  readonly source: string;

  constructor(source: string) {
    super(`no run holds the lock for ${source}`);
    this.source = source;
  }
}

export class IsolateCatastrophicError extends Error {
  readonly name = 'IsolateCatastrophicError';
  readonly ref: string;
  readonly detail: string;

  constructor(ref: string, detail: string) {
    super(`catastrophic isolate failure at ref ${ref}: ${detail}`);
    this.ref = ref;
    this.detail = detail;
  }
}

// The hygiene battery names its own kinds; the gate label carries the kind so
// the operator reads one vocabulary wherever the battery runs — the close's
// ladder and the red-phase seal (D13).
export type GateKind =
  | 'smoke'
  | 'marker'
  | 'red'
  | 'green'
  | 'command'
  | 'setup'
  | 'settle'
  | `hygiene:${HygieneFailure['kind']}`;

export class GateFailedError extends Error {
  readonly name = 'GateFailedError';
  readonly gate: GateKind;
  readonly evidence: string;
  readonly exitCode: number;

  constructor(gate: GateKind, evidence: string, exitCode: number) {
    super(`gate '${gate}' failed`);
    this.gate = gate;
    this.evidence = evidence;
    this.exitCode = exitCode;
  }
}

// ledger: D24 — the verified commit holds a tree its gates never judged: a
// hook changed the index while `git commit` ran. `changed` is the name-status
// diff between the judged tree and the committed one.
export class CommitAlteredError extends Error {
  readonly name = 'CommitAlteredError';
  readonly changed: string;

  constructor(changed: string) {
    super(`a hook changed the verified commit after its gates ran:\n${changed}`);
    this.changed = changed;
  }
}

// ledger: D19 — a gate that never ran a command: the no-shell guard refused
// it, or the exec seam could not spawn it. Distinct from GateFailedError on
// purpose: that one is a red the work can fix and retries; this one names the
// plan or the environment and settles the node on the attempt that found it.
// `output` is what the guard or the seam said — no child ever wrote any.
export class GateCannotRunError extends Error {
  readonly name = 'GateCannotRunError';
  readonly gate: GateKind;
  readonly output: string;
  readonly exitCode: number;
  readonly fault: GateFault;

  constructor(gate: GateKind, output: string, exitCode: number, fault: GateFault) {
    super(`gate '${gate}' cannot run (${fault})`);
    this.gate = gate;
    this.output = output;
    this.exitCode = exitCode;
    this.fault = fault;
  }
}

// The run was halted while this gate ran (D65), so its exit code reports the
// teardown and says nothing about the work.
export class GateHaltedError extends Error {
  readonly name = 'GateHaltedError';
  readonly gate: GateKind;

  constructor(gate: GateKind) {
    super(`gate '${gate}' was halted with the run`);
    this.gate = gate;
  }
}

export class AuditParseError extends Error {
  readonly name = 'AuditParseError';
  readonly raw: string;

  constructor(raw: string) {
    super('failed to parse audit result');
    this.raw = raw;
  }
}

export class WorkerSpawnError extends Error {
  readonly name = 'WorkerSpawnError';
  readonly detail: string;
  // The spawn's own exit code. The loop reads it to name a refusal: umbel exits
  // 126 when the provider's CLI needs a person to sign in (issue #128), and a
  // retry meets the same screen. Every non-zero spawn carries its code here
  // instead of burying it in the message.
  readonly exitCode: number;

  constructor(detail: string, exitCode: number) {
    super(`worker spawn failed: ${detail}`);
    this.detail = detail;
    this.exitCode = exitCode;
  }
}

export class WorkerSeamError extends Error {
  readonly name = 'WorkerSeamError';
  readonly detail: string;

  constructor(detail: string) {
    super(`worker seam error: ${detail}`);
    this.detail = detail;
  }
}

export class RebuildRequiredError extends Error {
  readonly name = 'RebuildRequiredError';
  readonly nodeId: string;

  constructor(nodeId: string) {
    super(`rebuild required for node '${nodeId}': branch ref not found`);
    this.nodeId = nodeId;
  }
}

export class TendTransportError extends Error {
  readonly name = 'TendTransportError';
  readonly modulePath: string;
  readonly detail: string;

  constructor(modulePath: string, detail: string) {
    super(`tend transport error at '${modulePath}': ${detail}`);
    this.modulePath = modulePath;
    this.detail = detail;
  }
}

export class LedgerError extends Error {
  readonly name = 'LedgerError';
  readonly detail: string;

  constructor(detail: string) {
    super(`ledger error: ${detail}`);
    this.detail = detail;
  }
}

// One sink whose landing merge conflicted (ledger B3, issues #116/#175). `ref`
// is the sink's branch, `files` the paths left unmerged.
export interface LandConflict {
  ref: string;
  files: string[];
}

// Landing hit real merge conflicts between sink branches (ledger B3, issue
// #116; issue #175 composes everything it can). The landing worktree was
// disposed; the user's checkout is untouched. `conflicts` holds EVERY sink that
// conflicted, and `stackSha` is the final clean stack's HEAD — the target tip
// plus every sink that merged cleanly — the commit each conflicted node must be
// rebuilt on. The loop pins every conflicting node under refs/pleach/rebuild/<id>
// at that one stack, so the next run rebuilds the whole group at once instead of
// the operator merging by hand.
export class LandConflictError extends Error {
  readonly name = 'LandConflictError';
  readonly conflicts: LandConflict[];
  readonly stackSha: string | null;

  constructor(conflicts: LandConflict[], stackSha: string | null = null) {
    const list = conflicts.map((c) => `${c.ref} in: ${c.files.join(', ')}`).join('; ');
    super(
      `landing conflicts (${list}) — the conflicting nodes are pinned for a rebuild ` +
        `on the landed stack (run 'pleach run <plan>', then land again)`,
    );
    this.conflicts = conflicts;
    this.stackSha = stackSha;
  }
}

// Landing cannot proceed — detached HEAD, unverified nodes, or a refused
// fast-forward (branch moved / overlapping uncommitted changes). Nothing was
// modified.
export class LandBlockedError extends Error {
  readonly name = 'LandBlockedError';
  readonly reason: string;

  constructor(reason: string) {
    super(`cannot land: ${reason}`);
    this.reason = reason;
  }
}

// ledger: D28 — landing's merge failed with no unmerged files: git refused it
// without a conflict. Most often a merge commit's hook (commit-msg,
// pre-merge-commit) said no, the repository's own gate (D21). Distinct from
// LandConflictError, which names conflicted files; `output` is git's words.
export class LandMergeRefusedError extends Error {
  readonly name = 'LandMergeRefusedError';
  readonly ref: string;
  readonly output: string;

  constructor(ref: string, output: string) {
    super(
      `landing ${ref} was refused by the repository (the merge was not a conflict):\n${output.trim()}`,
    );
    this.ref = ref;
    this.output = output;
  }
}

// #12 — every quarantine ref for a node is checked out in some worktree, so
// there is nowhere to commit its evidence. Caught by the quarantine path
// itself, which journals it as `quarantine-failed` and never masks the real
// verdict with it.
export class QuarantineBusyError extends Error {
  readonly name = 'QuarantineBusyError';
  readonly branch: string;

  constructor(branch: string) {
    super(`all quarantine refs for ${branch} are busy`);
    this.branch = branch;
  }
}

// ledger: D17 — `pleach audit` was asked to re-adjudicate a node it cannot
// stand behind: no close on file, a close that was never quarantined, a build
// whose own gates went red, or a quarantined tree that is gone or has moved.
// Nothing is written when this throws: a re-audit that cannot name the tree it
// judged would be a verdict about nothing.
export class AuditRefusedError extends Error {
  readonly name = 'AuditRefusedError';
  readonly nodeId: string;
  readonly reason: string;

  constructor(nodeId: string, reason: string) {
    super(`cannot re-audit '${nodeId}': ${reason}`);
    this.nodeId = nodeId;
    this.reason = reason;
  }
}

export class ConfigError extends Error {
  readonly name = 'ConfigError';
  readonly path: string;
  readonly detail: string;

  constructor(path: string, detail: string) {
    super(`config error at '${path}': ${detail}`);
    this.path = path;
    this.detail = detail;
  }
}

// A cast's `{ fromEnv }` value names an environment variable that is not set
// at spawn (issue #146). Named so the caller can read which cast and which
// variable — never resolved to an empty value, which would send the worker to
// the wrong endpoint silently.
export class CastEnvError extends Error {
  readonly name = 'CastEnvError';
  readonly cast: string;
  readonly variable: string;

  constructor(cast: string, variable: string) {
    super(`cast '${cast}' requires env variable '${variable}', which is not set`);
    this.cast = cast;
    this.variable = variable;
  }
}

// A journal event with no pinned `plotplot.kind` (ledger D15). Unreachable
// while `KINDS` covers every event docs/journal.md documents; a throw rather
// than a default kind precisely because a silent fallback is how a stream
// acquires a fourteenth private kind.
export class JournalEventUnknownError extends Error {
  readonly name = 'JournalEventUnknownError';
  readonly event: string;

  constructor(event: string) {
    super(`no pinned plotplot.kind for journal event '${event}'`);
    this.event = event;
  }
}

// The run's own `run-start` is not in the journal its lines are copied from
// (D21): the file was lost or replaced while the run went on, so no copy can
// hold the run from its start. run-plan journals it, and the run stands.
export class JournalRunMissingError extends Error {
  readonly name = 'JournalRunMissingError';
  readonly path: string;
  readonly runId: string;

  constructor(path: string, runId: string) {
    super(`no run-start for run ${runId} in ${path}: the journal lost this run's start`);
    this.path = path;
    this.runId = runId;
  }
}

// ledger: D26 — a `.git` file that isn't a `gitdir: <path>` worktree pointer
// (corrupted, hand-edited, or written by another tool in a shape pleach
// doesn't parse). Named so the face can catch it by type instead of a bare
// `new Error` reaching the operator unclassified.
export class GitDirUnrecognizedError extends Error {
  readonly name = 'GitDirUnrecognizedError';
  readonly path: string;

  constructor(path: string) {
    super(`unrecognized .git file at ${path} — expected a "gitdir: <path>" pointer`);
    this.path = path;
  }
}

// A redaction run failed: the `plotplot redact` process could not be spawned,
// or it exited non-zero. Fail closed — the caller never falls back to writing
// the input unredacted; it halts the run or refuses it at the face.
export class RedactError extends Error {
  readonly name = 'RedactError';
  readonly bin: string;
  readonly detail: string;

  constructor(bin: string, detail: string) {
    super(`redaction failed ('${bin} redact'): ${detail}`);
    this.bin = bin;
    this.detail = detail;
  }
}

// Redaction is required (no `--no-redact`) and the redactor cannot run: the
// binary is missing or its probe failed. Thrown by the face before the lock is
// taken, so the run refuses (exit 2) naming the install instead of writing
// unredacted text silently.
export class RedactionUnavailableError extends Error {
  readonly name = 'RedactionUnavailableError';
  readonly bin: string;
  readonly detail: string;

  constructor(bin: string, detail: string) {
    super(`redaction is required but '${bin} redact' failed: ${detail}`);
    this.bin = bin;
    this.detail = detail;
  }
}
