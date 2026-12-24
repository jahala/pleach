import { type LandOpts, landPlan } from '../../loop/land.ts';
import type { Flags } from '../flags.ts';
import { readPlan } from '../plan-file.ts';
import { assertRedactionReady, depsFromFlags, teardownOnSignal } from '../wiring.ts';

// Every control a landing has, read in ONE place: `pleach land` and `run
// --land` perform the same landing, so they take the same options. Built from
// the flags rather than spelled out at each call site — a control one path
// reads and the other silently drops is a landing that says one thing and does
// another, which is the failure D18 exists to end.
export function landOpts(flags: Flags, signal: AbortSignal): LandOpts {
  // `run --only <ids> --land` lands the named ids as its sinks, exactly as
  // `land --sinks <ids>` would (issue #85) — `--only` is the stronger subset.
  return {
    repoRoot: flags.repoRoot,
    sinks: flags.only ?? flags.sinks,
    landGates: flags.landGates,
    signal,
  };
}

export async function verbLand(planPath: string, flags: Flags): Promise<number> {
  const plan = await readPlan(planPath);
  const { deps } = await depsFromFlags(flags);
  await assertRedactionReady(deps, flags);
  const land = await landPlan(plan, deps, landOpts(flags, teardownOnSignal()));
  process.stderr.write(`pleach: landed ${land.landed.join(', ')} on '${land.branch}'\n`);
  process.stdout.write(`${JSON.stringify(land)}\n`);
  return 0;
}
