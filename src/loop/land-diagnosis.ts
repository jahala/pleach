import { LandBlockedError } from '../core/errors.ts';
import {
  type Landing,
  provisionStack,
  runSmokes,
  type Sink,
  type StackRed,
  setupsOf,
  smokesOf,
} from './land-gates.ts';

// Which sinks broke a red stack. The policy stays refuse-all; the diagnosis is
// what the operator is told.

// A culprit keeps the red of the stack that caught it, never the last one the
// search happened to see (issues #124, #176).
interface Culprit {
  sink: Sink;
  red: StackRed;
}

type Probe = (sinks: readonly Sink[]) => Promise<StackRed | null>;

// Always throws: a red stack lands nothing, whatever the diagnosis finds.
export async function diagnose(
  landing: Landing,
  sinks: readonly Sink[],
  red: StackRed,
): Promise<never> {
  const { journal } = landing.deps;
  const smokes = smokesOf(landing.plan, sinks);
  const probe: Probe = (subset) => probeStack(landing, subset, smokes);
  const announce = (testing: readonly Sink[], context: readonly Sink[]) =>
    journal.append({ event: 'land-bisect', testing: idsOf(testing), context: idsOf(context) });

  const culprits = await search(sinks, red, probe, announce);

  // The rest must pass without them, or the diagnosis cannot be trusted: say so
  // instead of naming names. One sink alone has no rest.
  const rest = sinks.filter((sink) => !culprits.some((culprit) => culprit.sink === sink));
  const incoherent = rest.length === 0 ? null : await probe(rest);
  if (incoherent !== null) {
    await journal.append({ event: 'land-integrity-failed', ...incoherent });
    throw new LandBlockedError(
      `land gate failed and the diagnosis is incoherent (the culprit-free subset also fails ` +
        `'${incoherent.command}') — nothing lands; see the journal`,
    );
  }

  for (const culprit of culprits) {
    await journal.append({
      event: 'land-culprit',
      node: culprit.sink.id,
      command: culprit.red.command,
      outputTail: culprit.red.outputTail,
    });
  }
  throw new LandBlockedError(
    `land gate failed on the composition — culprit sink(s): ` +
      `${idsOf(culprits.map((culprit) => culprit.sink)).join(', ')} ` +
      `('${red.command}' red on the stack); nothing lands`,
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
    const leftRed = await probe([...good, ...left]);
    if (leftRed === null) {
      good.push(...left);
      return narrow(right, red);
    }
    await narrow(left, leftRed);
    // A culprit on the left does not clear the right.
    const rightRed = await probe([...good, ...right]);
    if (rightRed === null) good.push(...right);
    else await narrow(right, rightRed);
  }
  await narrow(sinks, stackRed);
  return culprits;
}

// The gate, over a stack of only these sinks, provisioned for them alone.
async function probeStack(
  landing: Landing,
  sinks: readonly Sink[],
  smokes: ReturnType<typeof smokesOf>,
): Promise<StackRed | null> {
  const { deps, plan, repoRoot } = landing;
  const refs = sinks.map((sink) => sink.ref);
  const stack = await deps.isolate.landStack(repoRoot, refs);
  try {
    await provisionStack(landing, stack.cwd, setupsOf(plan, sinks), 'bisect-probe');
    return await runSmokes(landing, stack.cwd, smokes, { retry: false });
  } finally {
    await stack.dispose();
  }
}
