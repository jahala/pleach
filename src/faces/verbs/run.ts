import { cpus } from 'node:os';
import { missingCastVariable } from '../../core/cast.ts';
import { CastEnvError } from '../../core/errors.ts';
import type { RunSummary } from '../../loop/deps.ts';
import { landPlan, refuseUnlandable } from '../../loop/land.ts';
import { runPlan } from '../../loop/run-plan.ts';
import type { Flags } from '../flags.ts';
import { readPlan } from '../plan-file.ts';
import { pleachBuild } from '../version.ts';
import { assertRedactionReady, depsFromFlags, redactionOf, teardownOnSignal } from '../wiring.ts';
import { landOpts } from './land.ts';

// Pure: map a RunSummary to the process exit code. 0 only when every node closed
// (verified). A 'partial' node — work landed and every gate passed, but tend
// declined to verify-close — is NOT success (the run didn't achieve a verified
// close), so it maps to 1 alongside failed/blocked/skipped. The JSON summary on
// stdout carries the per-bucket breakdown for a caller that must tell them apart.
export function summaryExitCode(summary: RunSummary): number {
  const clean =
    summary.failed.length === 0 &&
    summary.partial.length === 0 &&
    summary.blocked.length === 0 &&
    summary.aborted.length === 0 &&
    summary.skipped.length === 0;
  return clean ? 0 : 1;
}

export async function verbRun(planPath: string, flags: Flags): Promise<number> {
  const plan = await readPlan(planPath);
  const { deps, providers, casts, ...config } = await depsFromFlags(flags);
  const maxWorkers = flags.maxWorkers ?? config.maxWorkers;
  // The redactor must work before the lock is taken and any journal line is
  // written — a run that cannot redact refuses here, not mid-run (issue #107).
  await assertRedactionReady(deps, flags);
  // A cast the plan names that lacks a variable refuses the run here, before
  // the lock and before any node's setup runs (D36).
  const missing = missingCastVariable(
    plan.nodes
      .flatMap((n) => [n.worker.provider, n.accept.audit?.provider])
      .filter((p): p is string => p !== undefined),
    casts ?? {},
    (name) => process.env[name],
  );
  if (missing !== null) throw new CastEnvError(missing.cast, missing.variable);
  const signal = teardownOnSignal();
  if (flags.land) refuseUnlandable(plan, flags);

  // issue #70: the plan is re-read before each launch decision, so a conductor
  // can recast an auditor or correct a prompt on a node that has not started.
  // The loop applies the merge; onPlanReload keeps the merged plan here so a
  // `--land` at the end lands what the run actually executed.
  let currentPlan = plan;
  const summary = await runPlan(plan, deps, {
    repoRoot: flags.repoRoot,
    pleachVersion: await pleachBuild(),
    redaction: redactionOf(flags),
    signal,
    // The contract's conductor default when neither flag nor plan caps it:
    // cores−2, floored at 1 (the loop stays environment-free).
    defaultConcurrency: Math.max(1, cpus().length - 2),
    idleMs: flags.idleMs,
    ...(flags.providerBackoffMs !== undefined
      ? { providerBackoffMs: flags.providerBackoffMs }
      : {}),
    ...(flags.settleMs !== undefined ? { settleMs: flags.settleMs } : {}),
    ...(flags.maxConcurrency !== undefined ? { maxConcurrency: flags.maxConcurrency } : {}),
    ...(maxWorkers !== undefined ? { maxWorkers } : {}),
    ...(flags.timeoutMs !== undefined ? { defaultTimeoutMs: flags.timeoutMs } : {}),
    ...(flags.fallbackProvider !== undefined ? { fallbackProvider: flags.fallbackProvider } : {}),
    ...(flags.fresh ? { fresh: true } : {}),
    ...(flags.only !== undefined ? { only: flags.only } : {}),
    ...(providers !== undefined ? { providers } : {}),
    reloadPlan: async () => readPlan(planPath),
    onPlanReload: (merged) => {
      currentPlan = merged;
    },
  });

  const code = summaryExitCode(summary);
  // --land: a fully-verified close lands in the same invocation; a red run
  // never lands (the summary alone says why).
  if (flags.land && code === 0) {
    try {
      const land = await landPlan(currentPlan, deps, landOpts(flags, signal));
      process.stdout.write(`${JSON.stringify({ ...summary, land })}\n`);
      return 0;
    } catch (err) {
      // The run is done whatever becomes of its landing, so its summary is said
      // before the refusal is (D89).
      process.stdout.write(`${JSON.stringify(summary)}\n`);
      throw err;
    }
  }
  process.stdout.write(`${JSON.stringify(summary)}\n`);
  return code;
}
