import { NoRunError, UsageError } from '../../core/errors.ts';
import type { Plan } from '../../core/plan.ts';
import {
  foldRunState,
  type NodeRunState,
  type NodeStatus,
  type RunState,
} from '../../core/run-state.ts';
import { createJournal } from '../../seams/journal.ts';
import { hasLiveHolder } from '../../seams/lock.ts';
import { defaultJournalPath } from '../config.ts';
import type { Flags } from '../flags.ts';
import { readPlan } from '../plan-file.ts';

// ── status / wait (issue #114) ──────────────────────────────────────────────
//
// The journal is the only source of run state; `status` folds it once and
// `wait` re-folds it until the run ends. Both print the same one-object JSON on
// stdout (for agents to parse) and a short per-node table on stderr. Liveness
// comes from the lock seam: a started-but-unended run is `running` only while
// the (repo, source) lock has a live holder, else `interrupted`.

type RunLevel = 'none' | 'starting' | 'running' | 'interrupted' | 'ended';

const WAIT_INTERVAL_MS = 500;

function runLevel(state: RunState, live: boolean): RunLevel {
  if (state.ended) return 'ended';
  if (!state.started) return live ? 'starting' : 'none';
  return live ? 'running' : 'interrupted';
}

// The lock is read BEFORE the journal: run-end is written before the lock is
// released, so a released lock followed by a journal read can never miss a
// just-written run-end and misread a finished run as interrupted.
async function readRunState(
  plan: Plan,
  flags: Flags,
): Promise<{ state: RunState; level: RunLevel }> {
  const live = await hasLiveHolder(flags.repoRoot, plan.source);
  const journal = createJournal(flags.journal ?? defaultJournalPath(flags.repoRoot));
  const state = foldRunState(
    await journal.readAll(),
    plan.source,
    plan.nodes.map((n) => n.id),
  );
  return { state, level: runLevel(state, live) };
}

interface StatusReport {
  started: boolean;
  ended: boolean;
  run: RunLevel;
  runId?: string;
  nodes: Record<string, NodeRunState>;
}

function statusReport(state: RunState, level: RunLevel): StatusReport {
  return {
    started: state.started,
    ended: state.ended,
    run: level,
    ...(state.runId !== undefined ? { runId: state.runId } : {}),
    nodes: state.nodes,
  };
}

function renderTable(plan: Plan, state: RunState, level: RunLevel): string {
  const ids = plan.nodes.map((n) => n.id);
  // A running node's place on its ladder (issue #63): attempt, phase and gate
  // read from the journal, so a watcher sees what the node is doing, not just
  // that it is running.
  const progressOf = (n: NodeRunState): string =>
    [
      n.attempt === undefined ? '' : `attempt ${n.attempt}`,
      n.phase === undefined ? '' : `phase ${n.phase}`,
      n.gate === undefined ? '' : `gate ${n.gate}`,
    ]
      .filter((part) => part !== '')
      .join(' · ');
  const rows: string[][] = ids.map((id) => {
    const n = state.nodes[id] ?? { status: 'pending' as const };
    return [
      id,
      n.status,
      n.attempts === undefined ? '' : String(n.attempts),
      n.durationMs === undefined ? '' : String(n.durationMs),
      n.status === 'running' ? progressOf(n) : '',
    ];
  });
  const header = ['node', 'status', 'attempts', 'duration(ms)', 'progress'];
  const all = [header, ...rows];
  const widths = [0, 1, 2, 3, 4].map((c) => Math.max(...all.map((r) => (r[c] ?? '').length)));
  const line = (r: string[]): string =>
    r
      .map((cell, c) => cell.padEnd(widths[c] ?? 0))
      .join('  ')
      .trimEnd();
  return [`pleach: ${plan.source} — ${level}`, ...all.map(line)].join('\n');
}

function isTerminal(status: NodeStatus | undefined): boolean {
  return (
    status === 'closed' ||
    status === 'verified' ||
    status === 'failed' ||
    status === 'blocked' ||
    status === 'partial' ||
    status === 'aborted' ||
    // A node outside a `--only` run's scope will never settle — waiting on it
    // returns at once rather than blocking until a close that cannot come.
    status === 'out-of-scope'
  );
}

// Closed in this run or verified before it: both are verified work. An
// out-of-scope node is neither — it is not part of the run at all, so it does
// not weigh against a clean wait.
const settledGreen = (status: NodeStatus | undefined): boolean =>
  status === 'closed' || status === 'verified' || status === 'out-of-scope';

function waitExitCode(state: RunState, node?: string): number {
  if (node !== undefined) return settledGreen(state.nodes[node]?.status) ? 0 : 1;
  return Object.values(state.nodes).every((n) => settledGreen(n.status)) ? 0 : 1;
}

export async function verbStatus(planPath: string, flags: Flags): Promise<number> {
  const plan = await readPlan(planPath);
  const { state, level } = await readRunState(plan, flags);
  if (level === 'none') throw new NoRunError(plan.source);
  process.stdout.write(`${JSON.stringify(statusReport(state, level))}\n`);
  process.stderr.write(`${renderTable(plan, state, level)}\n`);
  return 0;
}

export async function verbWait(planPath: string, flags: Flags): Promise<number> {
  const plan = await readPlan(planPath);
  const nodeIds = plan.nodes.map((n) => n.id);
  if (flags.node !== undefined && !nodeIds.includes(flags.node)) {
    throw new UsageError(`wait: node '${flags.node}' is not in the plan`);
  }
  const timeoutMs = flags.timeoutSeconds !== undefined ? flags.timeoutSeconds * 1000 : undefined;
  const startedAt = Date.now();

  for (;;) {
    const { state, level } = await readRunState(plan, flags);
    if (level === 'none') throw new NoRunError(plan.source);
    // Started but no live holder: the run died (or threw before run-end) and
    // no run-end is coming — waiting would never observe one.
    if (level === 'interrupted') {
      process.stderr.write(
        `pleach: run for '${plan.source}' is interrupted — it started but no live lock holder remains\n`,
      );
      return 3;
    }
    const done =
      flags.node !== undefined
        ? isTerminal(state.nodes[flags.node]?.status) || state.ended
        : state.ended;
    if (done) {
      const code = waitExitCode(state, flags.node);
      process.stdout.write(`${JSON.stringify(statusReport(state, level))}\n`);
      process.stderr.write(`${renderTable(plan, state, level)}\n`);
      return code;
    }
    if (timeoutMs !== undefined && Date.now() - startedAt >= timeoutMs) {
      const pending = nodeIds.filter((id) => {
        const s = state.nodes[id]?.status;
        return s === 'pending' || s === 'running';
      });
      process.stderr.write(
        `pleach: wait timed out after ${flags.timeoutSeconds}s — still pending or running: ${pending.join(', ')}\n`,
      );
      return 124;
    }
    await new Promise((r) => setTimeout(r, WAIT_INTERVAL_MS));
  }
}
