import { LandBlockedError } from '../core/errors.ts';
import { rebuildRef, type StackRed } from '../core/rebuild.ts';
import { setupsOf, smokesOf } from './composition.ts';
import { type Landing, provisionStack, runSmokes, type Sink } from './land-gates.ts';

// Which sinks broke a red stack. The policy stays refuse-all; the diagnosis is
// what the operator is told, and what the next run rebuilds (D77).

// A culprit keeps the red of the stack that caught it, never the last one the
// search happened to see (issues #124, #176).
interface Culprit {
  sink: Sink;
  red: StackRed;
}

// What a stack of only some sinks came to, and the commit it was judged at.
interface Probed {
  red: StackRed | null;
  sha: string;
}

type Probe = (sinks: readonly Sink[]) => Promise<Probed>;

// Always throws: a red stack lands nothing, whatever the diagnosis finds.
export async function diagnose(
  landing: Landing,
  sinks: readonly Sink[],
  red: StackRed,
): Promise<never> {
  const { isolate, journal } = landing.deps;
  const probe: Probe = (subset) => probeStack(landing, subset);
  const announce = (testing: readonly Sink[], context: readonly Sink[]) =>
    journal.append({ event: 'land-bisect', testing: idsOf(testing), context: idsOf(context) });

  const culprits = await search(sinks, red, probe, announce);

  // The rest must pass without them, or the diagnosis cannot be trusted: say so
  // instead of naming names. With no rest, the stack is the branch itself.
  const rest = sinks.filter((sink) => !culprits.some((culprit) => culprit.sink === sink));
  const { red: incoherent, sha: stackSha } = await probe(rest);
  if (incoherent !== null) {
    await journal.append({ event: 'land-integrity-failed', ...incoherent });
    throw new LandBlockedError(
      `land gate failed and the diagnosis is incoherent (the culprit-free subset also fails ` +
        `'${incoherent.command}') — nothing lands; see the journal`,
    );
  }

  // Every culprit is pinned at the one stack that passes without them, so the
  // next run rebuilds the group on it, as it does for conflicting sinks (D77).
  for (const { sink, red: caught } of culprits) {
    const pin = rebuildRef(sink.id);
    await isolate.setRef(landing.repoRoot, pin, stackSha);
    await journal.append({
      event: 'land-culprit',
      node: sink.id,
      ...caught,
      stackSha,
      rebuildRef: pin,
    });
  }
  throw new LandBlockedError(
    `land gate failed on the composition — culprit sink(s): ` +
      `${idsOf(culprits.map((culprit) => culprit.sink)).join(', ')} ` +
      `('${red.command}' red on the stack); nothing lands. Each is pinned for a rebuild on ` +
      `the stack that passes without them (run 'pleach run <plan>', then land again)`,
  );
}

const idsOf = (sinks: readonly Sink[]): string[] => sinks.map((sink) => sink.id);

// Halve the candidates until each red is one sink's. Every half is tested on top
// of the sinks already known good, so a break that needs two of them is caught.
async function search(
  sinks: readonly Sink[],
  stackRed: StackRed,
  probe: Probe,
  announce: (testing: readonly Sink[], context: readonly Sink[]) => Promise<void>,
): Promise<Culprit[]> {
  const good: Sink[] = [];
  const culprits: Culprit[] = [];
  // `red` is what narrowed the search to these candidates.
  async function narrow(candidates: readonly Sink[], red: StackRed): Promise<void> {
    const [only, second] = candidates;
    if (only === undefined) return;
    if (second === undefined) {
      culprits.push({ sink: only, red });
      return;
    }
    const middle = Math.ceil(candidates.length / 2);
    const left = candidates.slice(0, middle);
    const right = candidates.slice(middle);
    await announce(left, good);
    const { red: leftRed } = await probe([...good, ...left]);
    if (leftRed === null) {
      good.push(...left);
      return narrow(right, red);
    }
    await narrow(left, leftRed);
    // A culprit on the left does not clear the right.
    const { red: rightRed } = await probe([...good, ...right]);
    if (rightRed === null) good.push(...right);
    else await narrow(right, rightRed);
  }
  await narrow(sinks, stackRed);
  return culprits;
}

// The gate, over a stack of only these sinks: provisioned for them, and asked
// only their own smokes. An absent sink's smoke is red for want of its work, and
// would blame whoever is there.
async function probeStack(landing: Landing, sinks: readonly Sink[]): Promise<Probed> {
  const { deps, plan, repoRoot } = landing;
  const refs = sinks.map((sink) => sink.ref);
  const stack = await deps.isolate.landStack(repoRoot, refs);
  try {
    await provisionStack(landing, stack.cwd, setupsOf(plan, sinks), 'bisect-probe');
    const smokes = smokesOf(plan, sinks);
    return { red: await runSmokes(landing, stack.cwd, smokes, { retry: false }), sha: stack.sha };
  } finally {
    await stack.dispose();
  }
}
