import { shellOperatorRefusal } from './argv.ts';
import { ArgvParseError, PlanInvalidError } from './errors.ts';
import type { Node, Plan } from './plan.ts';

export const DEFAULT_WORKER_PROVIDER = 'claude';

// The providers a plan may name, and where that list came from, in the words a
// refusal ends with: a name missing here may be in a config nobody read (D73).
export interface KnownProviders {
  names: readonly string[];
  from: string;
}

export function validatePlan(
  plan: Plan,
  providers?: KnownProviders,
): { order: string[]; waves: string[][] } {
  const reasons: string[] = [];

  if (plan.nodes.length === 0) {
    throw new PlanInvalidError(['plan has no nodes']);
  }

  // Check for duplicate ids
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const node of plan.nodes) {
    if (seen.has(node.id)) {
      duplicates.add(node.id);
    }
    seen.add(node.id);
  }
  for (const id of duplicates) {
    reasons.push(`duplicate node id: '${id}'`);
  }

  const idSet = new Set(plan.nodes.map((n) => n.id));

  // Check for unknown needs references
  for (const node of plan.nodes) {
    for (const dep of node.needs) {
      if (!idSet.has(dep)) {
        reasons.push(`node '${node.id}' needs unknown id: '${dep}'`);
      }
    }
  }

  // Check model-diversity rule
  for (const node of plan.nodes) {
    const refusal = auditDiversityRefusal(node, node.worker.provider ?? DEFAULT_WORKER_PROVIDER);
    if (refusal !== undefined) reasons.push(refusal);
  }

  // Provider gate (issue #146): the face passes the runner's providers plus the
  // config's cast names; a node or audit naming neither is refused with the
  // known names listed, so a typo fails at validate, not at spawn. Without a
  // list (the scripted runner names none) nothing is refused.
  if (providers !== undefined) {
    const refuse = (node: Node, seat: 'worker' | 'audit', name: string | undefined) => {
      if (name === undefined || providers.names.includes(name)) return;
      const known = `known: ${providers.names.join(', ')}; ${providers.from}`;
      reasons.push(`node '${node.id}': unknown ${seat} provider '${name}' (${known})`);
    };
    for (const node of plan.nodes) {
      refuse(node, 'worker', node.worker.provider ?? DEFAULT_WORKER_PROVIDER);
      refuse(node, 'audit', node.accept.audit?.provider);
    }
  }

  // Every plan-authored command string is exec'd without a shell; one the exec
  // guard would refuse is the plan's fault, knowable before a worker spends
  // anything (ledger D19). accept.audit.command is relayed to the auditor's
  // shell by contract, so it is not checked.
  for (const node of plan.nodes) {
    for (const [field, command] of execCommands(node)) {
      const fault = commandFault(command);
      if (fault !== null) reasons.push(`node '${node.id}': ${field} ${fault}`);
    }
  }

  // If structural errors exist before toposort, throw now (toposort requires clean graph)
  if (reasons.length > 0) {
    throw new PlanInvalidError(reasons);
  }

  // Kahn's algorithm toposort — detect cycles
  const inDegree = new Map<string, number>();
  const adjacency = new Map<string, string[]>();

  for (const node of plan.nodes) {
    if (!inDegree.has(node.id)) inDegree.set(node.id, 0);
    if (!adjacency.has(node.id)) adjacency.set(node.id, []);
  }

  for (const node of plan.nodes) {
    for (const dep of node.needs) {
      // dep → node (dep must come before node)
      const successors = adjacency.get(dep) ?? [];
      successors.push(node.id);
      adjacency.set(dep, successors);
      inDegree.set(node.id, (inDegree.get(node.id) ?? 0) + 1);
    }
  }

  // Parallel execution batches, computed on a copy of inDegree so the order
  // toposort below stays byte-identical.
  const waves = computeWaves(plan, adjacency, inDegree);

  const queue: string[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) queue.push(id);
  }

  const order: string[] = [];
  while (queue.length > 0) {
    // length check above guarantees shift() is defined
    const id = queue.shift() as string;
    order.push(id);
    for (const successor of adjacency.get(id) ?? []) {
      const newDeg = (inDegree.get(successor) ?? 0) - 1;
      inDegree.set(successor, newDeg);
      if (newDeg === 0) queue.push(successor);
    }
  }

  if (order.length !== plan.nodes.length) {
    throw new PlanInvalidError(['dependency cycle detected in plan nodes']);
  }

  return { order, waves };
}

// The command strings pleach itself execs for a node, labelled by field.
function execCommands(node: Node): [string, string][] {
  const commands: [string, string][] = [];
  if ('command' in node.work) commands.push(['work.command', node.work.command]);
  if ('test' in node.work) commands.push(['work.test', node.work.test]);
  if (node.setup !== undefined) commands.push(['setup', node.setup]);
  if (node.accept.smoke !== undefined) commands.push(['accept.smoke', node.accept.smoke]);
  return commands;
}

// Why exec would refuse `command`, or null when it would run it.
function commandFault(command: string): string | null {
  try {
    return shellOperatorRefusal(command);
  } catch (err) {
    if (err instanceof ArgvParseError) return `cannot be tokenised: ${err.message}`;
    throw err;
  }
}

// Level-order Kahn: each wave is the set of nodes whose dependencies are all
// satisfied at that step, so a wave's nodes can run concurrently. Operates on a
// copy of inDegree; within-wave order follows plan.nodes for stability.
function computeWaves(
  plan: Plan,
  adjacency: Map<string, string[]>,
  inDegree: Map<string, number>,
): string[][] {
  const waves: string[][] = [];
  const remaining = new Set(plan.nodes.map((n) => n.id));
  const deg = new Map(inDegree);
  while (remaining.size > 0) {
    const wave = plan.nodes
      .filter((n) => remaining.has(n.id) && (deg.get(n.id) ?? 0) === 0)
      .map((n) => n.id);
    if (wave.length === 0) break; // cyclic graph — validatePlan's order check throws
    for (const id of wave) {
      remaining.delete(id);
      for (const succ of adjacency.get(id) ?? []) {
        deg.set(succ, (deg.get(succ) ?? 0) - 1);
      }
    }
    waves.push(wave);
  }
  return waves;
}

// The nodes no other plan node depends on, in plan order. Each node's tree is
// merged from its deps' verified branches, so the sinks contain the whole
// plan's work — they are what `pleach land` merges (ledger B3). Pure.
export function sinkIds(plan: Plan): string[] {
  const needed = new Set<string>();
  for (const node of plan.nodes) {
    for (const dep of node.needs) needed.add(dep);
  }
  return plan.nodes.filter((n) => !needed.has(n.id)).map((n) => n.id);
}

export interface NodeSummary {
  id: string;
  work: 'command' | 'prompt' | 'phases';
  gates: string[];
}

// A per-node display projection for `pleach validate`: the work discriminant
// and the gates a node declares (setup, smoke, audit:<provider>). Pure.
export function nodeSummaries(plan: Plan): NodeSummary[] {
  return plan.nodes.map((node) => {
    let work: NodeSummary['work'] = 'prompt';
    if ('command' in node.work) work = 'command';
    else if ('phases' in node.work) work = 'phases';
    const gates: string[] = [];
    if (node.setup) gates.push('setup');
    if (node.accept.smoke) gates.push('smoke');
    if (node.accept.audit) gates.push(`audit:${node.accept.audit.provider}`);
    return { id: node.id, work, gates };
  });
}

// What is legal and still likely a mistake: `pleach validate` names each one and
// exits 0. Pure.
export function planWarnings(plan: Plan): string[] {
  return [...implEndings(plan), ...unjoinedEnds(plan)];
}

// A phased node's GREEN gate is what proves the combined tree (base + red +
// impl) passes the test. Phases that end on 'impl' never reach it, so the node
// would close on a failing-test gate alone (ledger D13).
function implEndings(plan: Plan): string[] {
  return plan.nodes
    .filter((n) => 'phases' in n.work && n.work.phases.at(-1)?.phase === 'impl')
    .map(
      (n) =>
        `node '${n.id}': phases end on impl — the green gate never runs, the combined tree is never proven`,
    );
}

// More separate ends than this reads as features nobody joined. It is a dial:
// raise it if plans of truly separate work keep meeting the warning.
const MOST_SEPARATE_ENDS = 3;

// A node whose tests supply a missing piece themselves passes its gates while
// the program never calls it (ledger D70). Only a node built on all of them can
// run the assembled program.
function unjoinedEnds(plan: Plan): string[] {
  const ends = sinkIds(plan);
  if (ends.length <= MOST_SEPARATE_ENDS) return [];
  return [
    `${ends.length} nodes end the plan and no node joins them: ${ends.join(', ')}. ` +
      'Each is proven alone, so a feature nothing calls would still land. ' +
      'If they belong to one program, add a node that needs them all, with an accept.smoke that runs it',
  ];
}

// The audit diversity rule (binding prose), against the provider that will
// build: an auditor may never be the builder. The loop asks again before a
// fallback takes over, because the rule is about who ran, not about what the
// plan said. The refusal, or undefined when the rule holds.
export function auditDiversityRefusal(node: Node, provider: string): string | undefined {
  if (node.accept.audit?.provider !== provider) return undefined;
  return `node '${node.id}': audit provider '${provider}' must differ from the build provider (model diversity rule)`;
}
