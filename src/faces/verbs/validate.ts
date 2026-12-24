import type { Plan } from '../../core/plan.ts';
import {
  type KnownProviders,
  nodeSummaries,
  planWarnings,
  validatePlan,
} from '../../core/validate.ts';
import { resolveSeams } from '../config.ts';
import type { Flags } from '../flags.ts';
import { readPlan } from '../plan-file.ts';
import { seamsOpts } from '../wiring.ts';

// Pure: the whole `pleach validate` report — the JSON line for stdout, a line
// per plan warning for stderr, and the exit code. Warnings are advice about a
// valid plan (ledger D13), so the code stays 0 whether or not any fired; only a
// PlanInvalidError (thrown out of here) changes it, at the face's catch.
export function validateReport(
  plan: Plan,
  providers?: KnownProviders,
): { code: number; stdout: string; stderr: string } {
  const { order, waves } = validatePlan(plan, providers);
  const warnings = planWarnings(plan);
  const summary = { valid: true, order, waves, nodes: nodeSummaries(plan), warnings };
  return {
    code: 0,
    stdout: `${JSON.stringify(summary)}\n`,
    stderr: warnings.map((w) => `pleach: warning: ${w}\n`).join(''),
  };
}

export async function verbValidate(planPath: string, flags: Flags): Promise<number> {
  const plan = await readPlan(planPath);
  // The provider gate (issue #146) needs the runner's providers plus the
  // config's cast names — resolved here, before the report, so a typo is
  // refused by `pleach validate` rather than at spawn.
  const { providers } = await resolveSeams(seamsOpts(flags));
  const { code, stdout, stderr } = validateReport(plan, providers);
  process.stdout.write(stdout);
  if (stderr !== '') process.stderr.write(stderr);
  return code;
}
