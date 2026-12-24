import { shellOperatorRefusal, toArgv } from '../core/argv.ts';
import { GUARD_REFUSED_EXIT, gateFault } from '../core/classify.ts';
import { outputTail } from '../core/evidence.ts';
import type { ConductorDeps, ExecFn, ExecResult } from './deps.ts';

// Running a gate and saying so in the journal. What a red means for the node is
// the ladder's to decide, never this file's.

// pleach's own finding (a marker scan, a hygiene rule, a tampered gate) has no
// exit code of its own: -1 is what its gate records carry.
export const SCAN_EXIT = -1;

// Journals a gate's start, and answers with the function that journals its end
// (issue #63). A refused gate's end carries the tail of what it printed.
// `proof` is what a green gate printed of its proof record, or that it was
// answered from one (D78).
export type CloseGate = (exitCode: number, output?: string, proof?: GateProof) => Promise<void>;

export interface GateProof {
  record?: string;
  fromRecord?: true;
}

export async function openGate(
  journal: ConductorDeps['journal'],
  node: string,
  attempt: number,
  gate: string,
): Promise<CloseGate> {
  await journal.append({ event: 'gate-start', node, attempt, gate });
  const startedAt = Date.now();
  return async (exitCode, output, proof) => {
    await journal.append({
      event: 'gate-end',
      node,
      attempt,
      gate,
      exitCode,
      durationMs: Date.now() - startedAt,
      ...(exitCode !== 0 && output !== undefined ? { outputTail: outputTail(output) } : {}),
      ...proof,
    });
  };
}

// Whether a red says the run was halted while the command ran (D65): the exec
// seam kills the command's whole tree when the signal fires, so the exit code
// reports the teardown and not the work.
export function haltedMidCommand(exitCode: number, signal: AbortSignal | undefined): boolean {
  return exitCode !== 0 && signal?.aborted === true;
}

// Exec a plan-authored command string with the no-shell guard: a bare shell
// operator would be passed as a literal argument and do silently-wrong things
// (the 2026-08-17 canary catch). Guard hits report exitCode -1 with the
// escape hatch named; each gate reads it with gateFault as the plan's (D19).
export async function guardedExec(
  exec: ExecFn,
  command: string,
  opts: { cwd: string; timeoutMs: number; signal?: AbortSignal },
): Promise<ExecResult> {
  const refusal = shellGuardRefusal(command);
  if (refusal !== null) {
    // No child ran, so there is no stdout — pleach's own finding, on `output`.
    return { output: refusal, stdout: '', exitCode: GUARD_REFUSED_EXIT };
  }
  return exec(toArgv(command), opts);
}

// The guard as a question, askable without running anything: why `command`
// cannot be exec'd, or null when it can. A caller that knows a command is
// unrunnable before it provisions anything (a land gate, D18) refuses there
// instead of paying for a worktree first.
export function shellGuardRefusal(command: string): string | null {
  const refusal = shellOperatorRefusal(command);
  return refusal === null ? null : `command ${refusal}`;
}

// The gates that run a command a plan names. `composition` is another node's
// smoke, asked of a rebuilt node that shares a tree with it (D77).
export type CommandGate = 'setup' | 'smoke' | 'composition';

// These gates get ONE gate-only retry in the same
// provisioned worktree before a red becomes worker evidence — the land gate's
// flaky-retry doctrine at node level (D10, decker wave 2): a worker prompted
// to fix a failure that wasn't its fault "fixes" something that isn't broken,
// and good work ages in quarantine. Deterministic scans (marker, hygiene)
// never flake and get no retry; the audit has its own reaudit budget. Nor
// does a gate that never ran (D19): the guard answers from the command string
// and a missing binary stays missing, so running it again learns nothing.
export async function execGateWithRetry(
  deps: ConductorDeps,
  nodeId: string,
  gate: CommandGate,
  command: string,
  opts: { cwd: string; timeoutMs: number; signal?: AbortSignal },
): Promise<TimedExec> {
  // Issue #131: a gate never edits what the next attempt starts from. Record the
  // tree before the gate; every red run is rewound so its writes are not
  // inherited — the D10 gate-only retry runs on the tree as it was before the
  // first run, and a final red leaves the tree clean for the worker retry or
  // the quarantine.
  const before = await deps.isolate.recordTree(opts.cwd);
  const first = await timedExec(deps, command, opts);
  if (first.exitCode === 0 || gateFault(first.exitCode) !== null) return first;
  if (haltedMidCommand(first.exitCode, opts.signal)) {
    await restoreGateWrites(deps, nodeId, gate, opts.cwd, before);
    return first;
  }
  await deps.journal.append({ event: 'gate-retry', node: nodeId, gate });
  await restoreGateWrites(deps, nodeId, gate, opts.cwd, before);
  const retry = await timedExec(deps, command, opts);
  if (retry.exitCode === 0) {
    await deps.journal.append({ event: 'gate-flaky', node: nodeId, gate });
    return retry; // green: a passing gate's writes are still not collected.
  }
  // red: the RETRY run's writes are rewound too, so the worker retry (or the
  // quarantine snapshot) starts from the pre-gate tree.
  await restoreGateWrites(deps, nodeId, gate, opts.cwd, before);
  return retry;
}

// How long the run that answered took, its retry not counted.
export type TimedExec = ExecResult & { durationMs: number };

async function timedExec(
  { exec }: ConductorDeps,
  command: string,
  opts: { cwd: string; timeoutMs: number; signal?: AbortSignal },
): Promise<TimedExec> {
  const startedAt = Date.now();
  const ran = await guardedExec(exec, command, opts);
  return { ...ran, durationMs: Date.now() - startedAt };
}

// Rewind a failed gate's writes and name what was restored (issue #131). The
// journal list is capped — a gate that rewrites a whole map would otherwise
// flood the line — with the real total carried beside it.
const RESTORED_PATHS_CAP = 50;

export async function restoreGateWrites(
  deps: ConductorDeps,
  node: string,
  gate: string,
  cwd: string,
  tree: string,
): Promise<void> {
  const paths = await deps.isolate.restoreTree(cwd, tree);
  if (paths.length === 0) return;
  await deps.journal.append({
    event: 'gate-writes-restored',
    node,
    gate,
    paths: paths.slice(0, RESTORED_PATHS_CAP),
    count: paths.length,
  });
}
