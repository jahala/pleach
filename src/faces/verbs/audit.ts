import { auditNode } from '../../loop/audit-node.ts';
import type { Flags } from '../flags.ts';
import { readPlan } from '../plan-file.ts';
import { pleachVersion } from '../version.ts';
import { assertRedactionReady, depsFromFlags, redactionOf, teardownOnSignal } from '../wiring.ts';

// D17: an unparseable audit relay must cost one auditor turn, not the node it
// failed. The loop owns every refusal (a build that was never green, a tree
// that is gone); the face maps its typed error to exit 1 like any other.
export async function verbAudit(planPath: string, nodeId: string, flags: Flags): Promise<number> {
  const plan = await readPlan(planPath);
  const { deps } = await depsFromFlags(flags);
  await assertRedactionReady(deps, flags);
  const result = await auditNode(plan, nodeId, deps, {
    repoRoot: flags.repoRoot,
    pleachVersion: await pleachVersion(),
    redaction: redactionOf(flags),
    signal: teardownOnSignal(),
    idleMs: flags.idleMs,
    ...(flags.timeoutMs !== undefined ? { defaultTimeoutMs: flags.timeoutMs } : {}),
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  // Only a verified close is success: a re-quarantine settled honestly, but the
  // node is no more verified than it was before.
  return result.status === 'closed' ? 0 : 1;
}
