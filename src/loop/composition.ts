import type { Node, Plan } from '../core/plan.ts';
import type { ClosedSet } from './closed-set.ts';
import type { ConductorDeps } from './deps.ts';
import type { Rebuild } from './redispatch.ts';

// What several nodes' work must satisfy once it shares a tree: the landing's
// stack, and a node rebuilt on one (D77). The combination answers to every
// constituent's own check.

const TIMEOUT_MS = 1_800_000; // per-command wall clock (30m)

export interface TreeCommand {
  command: string;
  timeoutMs: number;
}

// The nodes' commands of one kind, each distinct string once: running the same
// suite twice proves nothing more.
function declared(
  plan: Plan,
  members: readonly { id: string }[],
  commandOf: (node: Node) => string | undefined,
): TreeCommand[] {
  const byCommand = new Map<string, TreeCommand>();
  for (const { id } of members) {
    const node = plan.nodes.find((n) => n.id === id);
    const command = node === undefined ? undefined : commandOf(node);
    if (node === undefined || command === undefined || byCommand.has(command)) continue;
    byCommand.set(command, { command, timeoutMs: node.policy.timeoutMs ?? TIMEOUT_MS });
  }
  return [...byCommand.values()];
}

export const smokesOf = (plan: Plan, members: readonly { id: string }[]) =>
  declared(plan, members, (node) => node.accept.smoke);

export const setupsOf = (plan: Plan, members: readonly { id: string }[]) =>
  declared(plan, members, (node) => node.setup);

// The verified nodes a rebuilt node shares its tree with: those whose commit the
// stack holds, and the group members rebuilt before it. Like a landing, which
// asks the sinks alone, it leaves out any node that another in the tree was
// built on: later work may change what an earlier check was written against.
export async function companionsOf(
  plan: Plan,
  node: Node,
  { onto, tip, after }: Rebuild,
  closed: ClosedSet,
  { isolate }: Pick<ConductorDeps, 'isolate'>,
  repoRoot: string,
): Promise<Node[]> {
  const inTree = new Set([node.id, ...ancestorsOf(plan, node), ...after]);
  for (const { id } of plan.nodes) {
    if (inTree.has(id) || !closed.has(id)) continue;
    const commit = closed.get(id) ?? `node/${id}`;
    for (const stack of tip === undefined ? [onto] : [onto, tip]) {
      if (await isolate.isAncestor(repoRoot, commit, stack)) inTree.add(id);
    }
  }
  const builtOn = new Set(plan.nodes.filter((n) => inTree.has(n.id)).flatMap((n) => n.needs));
  return plan.nodes.filter((n) => n.id !== node.id && inTree.has(n.id) && !builtOn.has(n.id));
}

function ancestorsOf(plan: Plan, node: Node): Set<string> {
  const found = new Set(node.needs);
  for (const id of found) {
    for (const need of plan.nodes.find((n) => n.id === id)?.needs ?? []) found.add(need);
  }
  return found;
}
