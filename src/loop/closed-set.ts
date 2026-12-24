import { RebuildRequiredError } from '../core/errors.ts';
import type { Node, Plan } from '../core/plan.ts';
import type { ConductorDeps } from './deps.ts';

// What the ledger holds closed, and the commit each close resolves to. A run, a
// landing and a re-audit all stand on verified work through these.

export type ClosedSet = Map<string, string | null>;

// Every transitive ancestor (via needs) of a closed node is also closed — a
// closed integration node contains its steps' work, so its steps need not run.
// Answers with the ids it added, each with the closed node that vouches for it.
export type Implied = ReadonlyMap<string, string>;

export function seedClosure(plan: Plan, closed: ClosedSet): Implied {
  const implied = new Map<string, string>();
  const byId = new Map<string, Node>(plan.nodes.map((n) => [n.id, n]));
  const queue = [...closed.keys()];
  while (queue.length > 0) {
    const id = queue.shift() as string;
    const node = byId.get(id);
    if (!node) continue;
    for (const dep of node.needs) {
      if (!closed.has(dep)) {
        closed.set(dep, null); // seeded — contained in the descendant's commit
        implied.set(dep, implied.get(id) ?? id);
        queue.push(dep);
      }
    }
  }
  return implied;
}

// Resolve a closed id to a usable baseRef: node/<id> branch if present and
// matches the recorded SHA, else the recorded SHA if it resolves, else null
// (→ rebuild required). If the branch exists but points to a different SHA
// than what the conductor recorded, the ref was force-moved (worker attack or
// external push) — throw RebuildRequiredError immediately (C5 verify-before-use).
//
// The ledger never named an implied node, so nothing but the closed node that
// vouches for it says its branch is verified. A branch that node's commit does
// not contain is other work under the same name (D86), and is not usable.
export async function resolveBaseRef(
  deps: ConductorDeps,
  repoRoot: string,
  id: string,
  closed: ClosedSet,
  implied: Implied,
): Promise<{ ref: string; sha: string } | null> {
  const recordedSha = closed.get(id) ?? null;
  const branch = `node/${id}`;
  const branchSha = await deps.isolate.refSha(repoRoot, branch);
  if (branchSha !== null) {
    const voucher = implied.get(id);
    if (voucher !== undefined) {
      const held = closed.get(voucher) ?? `node/${voucher}`;
      if (!(await deps.isolate.isAncestor(repoRoot, branchSha, held))) return null;
    }
    if (recordedSha !== null && branchSha !== recordedSha) {
      await deps.journal.append({
        event: 'sha-mismatch',
        node: id,
        recordedSha,
        foundSha: branchSha,
      });
      throw new RebuildRequiredError(id);
    }
    return { ref: branch, sha: branchSha };
  }
  if (recordedSha !== null && (await deps.isolate.refSha(repoRoot, recordedSha)) !== null) {
    return { ref: recordedSha, sha: recordedSha };
  }
  return null;
}

// The ref each closed id in `ids` resolves to, or the refusal every caller owes
// an operator whose verified work is gone (v1 has no auto-rebuild).
export async function resolveBases(
  deps: ConductorDeps,
  repoRoot: string,
  ids: Iterable<string>,
  closed: ClosedSet,
  implied: Implied,
): Promise<Map<string, string>> {
  const refs = new Map<string, string>();
  for (const id of ids) {
    if (refs.has(id)) continue;
    const resolved = await resolveBaseRef(deps, repoRoot, id, closed, implied);
    if (resolved === null) {
      await deps.journal.append({ event: 'rebuild-required', node: id });
      throw new RebuildRequiredError(id);
    }
    refs.set(id, resolved.ref);
  }
  return refs;
}
