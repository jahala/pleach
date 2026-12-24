import type { Node, Verdict } from './plan.ts';

// The verdict of a node that settled without passing. It delivered nothing, so
// it names no files; the gate or the reason that ended it is its evidence.
export function unverifiedVerdict(
  node: Node,
  status: Exclude<Verdict['status'], 'done'>,
  attempts: number,
  evidence: Pick<Verdict['evidence'], 'gate' | 'blockedReason'> = {},
  telemetry: Verdict['telemetry'] = {},
): Verdict {
  return {
    node: node.id,
    status,
    output: undefined,
    evidence: { filesTouched: [], ...evidence },
    telemetry,
    attempts,
  };
}
