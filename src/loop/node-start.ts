import type { Node, Plan } from '../core/plan.ts';
import type { RebuildRun, ResumedFrom } from './attempt.ts';
import type { ClosedSet } from './closed-set.ts';
import { companionsOf, setupsOf, smokesOf } from './composition.ts';
import type { ConductorDeps, IsolateStart } from './deps.ts';
import type { Rebuild } from './redispatch.ts';

// ── where a node's tree starts ───────────────────────────────────────────────

// A node with no needs starts from repo HEAD.
export const ROOT_BASE_REF = 'HEAD';

// Verified work first: the ref of each closed need in order, or repo HEAD for a
// node with none. A resumed node (D17) takes its quarantined tree on top.
export function isolateStart(
  node: Node,
  baseRefs: ReadonlyMap<string, string>,
  work?: string,
): IsolateStart {
  const needs = needRefs(node, baseRefs);
  return {
    base: needs.length === 0 ? [ROOT_BASE_REF] : needs,
    ...(work !== undefined ? { work } : {}),
  };
}

// A rebuilt node (issue #116) starts from the stack commit, then what landed on
// the branch since (D71), then the group members rebuilt before it (issue #175),
// then its needs. A worker node takes
// its own previous branch on top, because its markers are what the worker
// integrates; `--fresh` and a command node build without it.
export function rebuildStart(
  node: Node,
  baseRefs: ReadonlyMap<string, string>,
  { onto, tip, after }: Rebuild,
  fresh: boolean,
): IsolateStart {
  const landed = tip === undefined ? [onto] : [onto, tip];
  return {
    base: [...landed, ...after.map((id) => `node/${id}`), ...needRefs(node, baseRefs)],
    ...(fresh || 'command' in node.work ? {} : { work: `node/${node.id}` }),
  };
}

function needRefs(node: Node, baseRefs: ReadonlyMap<string, string>): string[] {
  return node.needs.map((d) => baseRefs.get(d) ?? `node/${d}`);
}

// The tree an earlier attempt left behind, when this node has one to stand on
// (D17). A pending node is unverified by definition, so its `quarantine/<id>`
// — if it still resolves — is its own interrupted work, and rebuilding from
// nothing throws that away. What is IN the tree is trusted by nobody: it was
// never gated, so the whole ladder runs over it below. Only its provenance is
// recorded — in the journal for the operator, and in the close's sealed facts
// so a resumed close stays distinguishable from a fresh one forever.
// `--fresh` never asks.
export async function resumeFrom(
  plan: Plan,
  node: Node,
  deps: ConductorDeps,
  repoRoot: string,
): Promise<ResumedFrom | undefined> {
  const receipt = await deps.receipts.read(node.id);
  // The branch the close named: a busy `quarantine/<id>` sent it to a suffixed one.
  const branch = receipt?.refs?.quarantineBranch ?? `quarantine/${node.id}`;
  const sha = await deps.isolate.refSha(repoRoot, branch);
  if (sha === null) return undefined;
  // Another plan may have a node of the same name, and its work is not this one's.
  if (receipt !== null && receipt.facts.source !== plan.source) {
    await deps.journal.append({
      event: 'resume-refused',
      node: node.id,
      sha,
      detail: `the kept tree belongs to another plan (${receipt.facts.source})`,
    });
    return undefined;
  }
  // Which tree, though, is a question the gates cannot answer. The branch
  // outlives the close that wrote it: a node that failed, then closed
  // verified on a later run, still has the failed tree sitting on
  // `quarantine/<id>`, and standing on THAT would resurrect work its own
  // verified close already replaced. So the node's latest receipt has to
  // name this very tree — the same rule `pleach audit` applies before it
  // re-adjudicates one. A close that published instead, or kept a different
  // tree, refuses the seed; a node with no receipt at all keeps it, the
  // quarantine being then the only account of the work there is.
  const recorded = receipt?.refs?.quarantineSha;
  // A conductor's commit ON TOP of the quarantined tree is the one exception
  // to "the receipt must name this very tree": the tip descends from the
  // recorded sha, so it IS that work, plus the fix. Standing on the tip keeps
  // the fix; rebuilding from nothing would meet the tree the fix already
  // resolved. A tip that does NOT descend from it — the branch reset to an
  // unrelated commit, or moved elsewhere — is refused exactly as today, and
  // the journal says why.
  let moved = false;
  if (receipt !== null && recorded !== sha) {
    const kept = recorded !== undefined && (await deps.isolate.isAncestor(repoRoot, recorded, sha));
    if (!kept) {
      await deps.journal.append({
        event: 'resume-refused',
        node: node.id,
        sha,
        detail:
          recorded === undefined
            ? "the node's latest close kept a different tree — the quarantine is superseded"
            : 'the quarantine branch moved to a commit that does not descend from the tree its close recorded — not resumed',
      });
      return undefined;
    }
    moved = true;
  }
  // How far through a phased list that tree got (D13), from the same receipt
  // that vouched for it. What a quarantine HOLDS is trusted by no gate, but
  // where the phase ladder left off is not a claim about the work — it is
  // what the tree is, and an attempt re-entering at a phase the tree already
  // sealed can only remake that seal as a lie or over nothing.
  const redSealedAt = receipt?.facts.redSealedAt;
  // The index belongs to the list the PLAN carries now, and a plan is edited
  // between runs. If it no longer names a red phase, the seal it recorded is
  // not this list's, and re-entering after it would skip a phase that never
  // ran — a verified close over a cycle that did not happen. Refuse the seed:
  // the tree stays where it is, and the node builds its own.
  if (redSealedAt !== undefined && !sealsRed(node, redSealedAt)) {
    await deps.journal.append({
      event: 'resume-refused',
      node: node.id,
      sha,
      detail: `the plan's phase ${redSealedAt} is no longer the red the tree sealed — the work list moved`,
    });
    return undefined;
  }
  const stat = await deps.isolate.commitStat(repoRoot, sha);
  await deps.journal.append({
    event: 'resumed-from-quarantine',
    node: node.id,
    sha,
    ...(moved ? { moved: true } : {}),
  });
  return {
    sha,
    ...(moved ? { moved: true } : {}),
    ...(stat !== null ? { stat } : {}),
    ...(redSealedAt !== undefined ? { redSealedAt } : {}),
  };
}

// What a rebuilt node's run is told: why it was pinned, what it answers for
// beside its own work (D77), and the red phase its own verified branch already
// sealed (issue #116), after which a phased node re-enters its work list.
export async function rebuildRun(
  plan: Plan,
  node: Node,
  rebuild: Rebuild,
  closed: ClosedSet,
  deps: ConductorDeps,
  repoRoot: string,
): Promise<RebuildRun> {
  const companions = await companionsOf(plan, node, rebuild, closed, deps, repoRoot);
  const redSealedAt = (await deps.receipts.read(node.id))?.facts.redSealedAt;
  return {
    onto: rebuild.onto,
    setups: setupsOf(plan, companions),
    smokes: smokesOf(plan, companions),
    ...(rebuild.red !== undefined ? { red: rebuild.red } : {}),
    ...(redSealedAt !== undefined && sealsRed(node, redSealedAt) ? { redSealedAt } : {}),
  };
}

// Does the node's work list still call phase `index` a red? The seal a close
// recorded is an index into the list that close ran; only the plan says what
// that index means now.
function sealsRed(node: Node, index: number): boolean {
  return 'phases' in node.work && node.work.phases[index]?.phase === 'red';
}
