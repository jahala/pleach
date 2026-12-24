import type { Plan } from '../core/plan.ts';
import { pinnedRed, rebuildRef, type StackRed } from '../core/rebuild.ts';
import { acceptanceOf } from '../core/receipt.ts';
import type { ClosedSet } from './closed-set.ts';
import type { ConductorDeps } from './deps.ts';

// Closed nodes this run must build again, taken out of the closed set before
// anything is scheduled. Three things reopen a close, in this order: its
// acceptance changed (§D), a refused landing pinned it (issue #116, D77), or a
// node it was built on reopened.

// What a pinned node rebuilds on (issue #116): the stack its landing left it out
// of, the branch's tip now when other work has landed since (D71), and the group
// members that share the stack and come before (issue #175).
export interface Rebuild {
  onto: string;
  tip?: string;
  after: string[];
  // The check that was red on the composition, when that is what pinned it (D77).
  red?: StackRed;
}

// `lines` are the journal lines that say what reopened and why. The caller
// writes them after run-start, so the start line stays the run's first and the
// re-dispatch stays inside the run's own journal copy (D21).
export async function reopen(
  plan: Plan,
  deps: ConductorDeps,
  repoRoot: string,
  closed: ClosedSet,
): Promise<{ rebuilds: Map<string, Rebuild>; lines: Record<string, unknown>[] }> {
  const lines = await reopenChanged(plan, deps, closed);
  const { rebuilds, lines: pinned } = await reopenPinned(plan, deps, repoRoot, closed);
  lines.push(...pinned);
  const reopened = new Set(lines.map((l) => l.node as string));
  lines.push(...cascade(plan, closed, reopened));
  return { rebuilds, lines };
}

// The closes a landing may not publish, taken out of the closed set: judged by an
// acceptance the plan has since changed, or built on one that was (D86).
export async function reopenStale(
  plan: Plan,
  deps: ConductorDeps,
  closed: ClosedSet,
): Promise<Record<string, unknown>[]> {
  const lines = await reopenChanged(plan, deps, closed);
  return [...lines, ...cascade(plan, closed, new Set(lines.map((l) => l.node as string)))];
}

// A close was verified against the acceptance recorded in its receipt. When the
// plan's current acceptance differs (a string compare, no pin semantics
// parsed), the old verification proves nothing about the new one. With no
// receipt (a close pleach did not write) there is nothing to compare, and the
// skip stands.
async function reopenChanged(
  plan: Plan,
  deps: ConductorDeps,
  closed: ClosedSet,
): Promise<Record<string, unknown>[]> {
  const lines: Record<string, unknown>[] = [];
  for (const node of plan.nodes) {
    if (!closed.has(node.id)) continue;
    const receipt = await deps.receipts.read(node.id);
    if (receipt === null || receipt.facts.source !== plan.source) continue;
    const current = acceptanceOf(node);
    const recorded = receipt.facts.acceptance;
    if (recorded.smoke === current.smoke && recorded.audit === current.audit) continue;
    closed.delete(node.id);
    lines.push({ event: 'acceptance-changed', node: node.id, recorded, current });
  }
  return lines;
}

// Pinned nodes that share a stack form one group. The run rebuilds it in plan
// order, each member on the stack plus the members rebuilt before it, so one
// run resolves what once took a run and a land per sibling (issue #175).
async function reopenPinned(
  plan: Plan,
  deps: ConductorDeps,
  repoRoot: string,
  closed: ClosedSet,
): Promise<{ rebuilds: Map<string, Rebuild>; lines: Record<string, unknown>[] }> {
  const groups = new Map<string, string[]>();
  for (const { id } of plan.nodes) {
    if (!closed.has(id)) continue;
    const onto = await deps.isolate.refSha(repoRoot, rebuildRef(id));
    if (onto === null) continue;
    groups.set(onto, [...(groups.get(onto) ?? []), id]);
  }
  const rebuilds = new Map<string, Rebuild>();
  const lines: Record<string, unknown>[] = [];
  const past = groups.size > 0 ? await deps.journal.readAll() : [];
  for (const [onto, group] of groups) {
    const tip = await landedSince(deps, repoRoot, onto);
    for (const [i, id] of group.entries()) {
      const after = group.slice(0, i);
      const red = pinnedRed(past, id, onto);
      closed.delete(id);
      rebuilds.set(id, {
        onto,
        after,
        ...(tip !== undefined ? { tip } : {}),
        ...(red !== undefined ? { red } : {}),
      });
      lines.push({
        event: 'land-rebuild',
        node: id,
        onto,
        ...(tip !== undefined ? { tip } : {}),
        ...(after.length > 0 ? { after } : {}),
        ...(red !== undefined ? { command: red.command } : {}),
      });
    }
  }
  return { rebuilds, lines };
}

// The tip of the branch a landing goes onto, when it holds work the refused stack
// does not: another plan landed meanwhile, and a node rebuilt without it would
// only conflict again (D71).
async function landedSince(
  deps: ConductorDeps,
  repoRoot: string,
  onto: string,
): Promise<string | undefined> {
  const tip = await deps.isolate.refSha(repoRoot, 'HEAD');
  if (tip === null || (await deps.isolate.isAncestor(repoRoot, tip, onto))) return undefined;
  return tip;
}

// A closed dependent's verification embedded the old ancestor. Only sinks land,
// so trusting it would land stale work and the re-verified ancestor would never
// reach the target branch.
function cascade(plan: Plan, closed: ClosedSet, reopened: Set<string>): Record<string, unknown>[] {
  const lines: Record<string, unknown>[] = [];
  for (let changed = reopened.size > 0; changed; ) {
    changed = false;
    for (const node of plan.nodes) {
      if (!closed.has(node.id)) continue;
      const via = node.needs.find((d) => reopened.has(d));
      if (via === undefined) continue;
      closed.delete(node.id);
      reopened.add(node.id);
      changed = true;
      lines.push({ event: 'acceptance-cascade', node: node.id, via });
    }
  }
  return lines;
}
