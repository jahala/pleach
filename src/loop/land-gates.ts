import { LandBlockedError } from '../core/errors.ts';
import { tail } from '../core/evidence.ts';
import type { Plan } from '../core/plan.ts';
import { offerRecord, saysFromRecord } from '../core/proof-record.ts';
import type { StackRed } from '../core/rebuild.ts';
import { rehash } from '../core/receipt.ts';
import type { TreeCommand } from './composition.ts';
import type { ConductorDeps, ExecResult, LandRef, LandStack } from './deps.ts';
import { guardedExec, haltedMidCommand, shellGuardRefusal } from './gates.ts';

// ── the land gate (§A: verify the composition, refuse all) ───────────────────
//
// Nodes verify on their own trees. The landed COMBINATION of sinks is gated
// here, in the throwaway stack, before the fast-forward that publishes it.

const OPERATOR_GATE_TIMEOUT_MS = 1_800_000; // per-command wall clock (30m)

export interface Landing {
  plan: Plan;
  deps: ConductorDeps;
  repoRoot: string;
  signal?: AbortSignal;
}

// A node this landing merges.
export interface Sink extends LandRef {
  id: string;
}

// ── halting ──────────────────────────────────────────────────────────────────

// Nothing is published once the landing is halted (D67), and a red gate the halt
// killed is never read as the composition's.
export function refuseHalted({ signal }: Landing): void {
  if (signal?.aborted) {
    throw new LandBlockedError('the landing was halted before it was published; nothing lands');
  }
}

async function runInStack(
  landing: Landing,
  cwd: string,
  { command, timeoutMs }: TreeCommand,
): Promise<ExecResult> {
  const { deps, signal } = landing;
  const ran = await guardedExec(deps.exec, command, { cwd, timeoutMs, signal });
  if (haltedMidCommand(ran.exitCode, signal)) refuseHalted(landing);
  return ran;
}

// ── running them ─────────────────────────────────────────────────────────────

// Provision a stack with its sinks' setups (D9): a smoke assumed its node's
// setup had run. A red here is the ENVIRONMENT's and not the composition's, so
// it refuses without ever naming a culprit.
export async function provisionStack(
  landing: Landing,
  cwd: string,
  setups: readonly TreeCommand[],
  context: 'gate' | 'bisect-probe',
): Promise<void> {
  for (const setup of setups) {
    const { output, exitCode } = await runInStack(landing, cwd, setup);
    if (exitCode === 0) continue;
    const { command } = setup;
    await landing.deps.journal.append({
      event: 'land-setup-failed',
      command,
      exitCode,
      outputTail: tail(output),
    });
    throw new LandBlockedError(
      `land ${context} setup failed ('${command}' exited ${exitCode}) — an environment ` +
        `failure, not a composition failure; no culprit named, nothing lands`,
    );
  }
}

// The proof records a landing may be answered from (D78): the digest each smoke's
// close sealed, by command, and the commands that were in the end read, not run.
export interface Records {
  sealed: ReadonlyMap<string, string>;
  read: string[];
}

// A digest counts only from a receipt that hashes to its own seal and that the
// commit being landed names: the conductor saw that record written. Whether the
// stack is still the tree it proves is the verifier's to say.
export async function sealedRecords(
  { plan, deps, repoRoot }: Landing,
  sinks: readonly Sink[],
): Promise<Map<string, string>> {
  const sealed = new Map<string, string>();
  for (const { id, ref } of sinks) {
    const smoke = plan.nodes.find((node) => node.id === id)?.accept.smoke;
    const receipt = await deps.receipts.read(id);
    if (smoke === undefined || receipt === null || !rehash(receipt)) continue;
    const message = await deps.isolate.commitMessageOf(repoRoot, ref);
    if (!message?.includes(`receipt-sha256: ${receipt.sha256}`)) continue;
    const { gates, acceptance } = receipt.facts;
    const record = gates.find((gate) => gate.gate === 'smoke')?.record;
    if (record !== undefined && acceptance.smoke === smoke) sealed.set(smoke, record);
  }
  return sealed;
}

// Run every smoke in the stack; the first that stays red stops the pass. With
// `retry`, each gets one more run, so no sink is blamed for a flaky suite; a
// probe is a diagnosis already and gives none. A smoke may write to the stack (a
// verifier stamps its page), but what a red one wrote is rewound, so nothing it
// left behind can colour the next run (issue #131).
export async function runSmokes(
  landing: Landing,
  cwd: string,
  smokes: readonly TreeCommand[],
  { retry, records }: { retry: boolean; records?: Records },
): Promise<StackRed | null> {
  const { isolate, journal } = landing.deps;
  for (const smoke of smokes) {
    const { command } = smoke;
    const before = await isolate.recordTree(cwd);
    const attempt = async (): Promise<StackRed | null> => {
      const record = records?.sealed.get(command);
      const offered = record === undefined ? command : offerRecord(command, command, record);
      const { output, exitCode } = await runInStack(landing, cwd, { ...smoke, command: offered });
      if (exitCode === 0) {
        if (record !== undefined && saysFromRecord(output)) records?.read.push(command);
        return null;
      }
      await isolate.restoreTree(cwd, before);
      return { command, outputTail: tail(output) };
    };
    let red = await attempt();
    if (red !== null && retry) {
      await journal.append({ event: 'land-gate-retry', command });
      red = await attempt();
    }
    if (red !== null) return red;
  }
  return null;
}

// ── the operator's gates (D18) ───────────────────────────────────────────────
//
// `--land-gate CMD` asks what the plan cannot: whether the landing as a whole is
// right for this repository. It runs after every sink's smoke has passed on the
// stack, argv-style with no shell like any plan-authored command. A red one is
// the answer: no retry, and no culprit sink to look for.

// What the command cannot learn from inside the stack: the target branch's tip
// before these merges, so it can ask what the landing changes. Substituted
// before the argv split; a sha is one word, so the split is the same.
const BASE_TOKEN = '{base}';

async function refuseGate(
  { deps }: Landing,
  red: { command: string; exitCode: number; outputTail: string },
  reason: string,
): Promise<never> {
  await deps.journal.append({
    event: 'land-gate-refused',
    command: red.command,
    exitCode: red.exitCode,
    outputTail: red.outputTail,
  });
  throw new LandBlockedError(reason);
}

// Whether a gate can run at all is in its command string (SEC1), so it is asked
// before a stack is merged and provisioned for it.
export async function refuseUnrunnable(
  landing: Landing,
  commands: readonly string[],
): Promise<void> {
  const found = unrunnable(commands);
  if (found === null) return;
  const { command, refusal, reason } = found;
  await refuseGate(landing, { command, exitCode: -1, outputTail: refusal }, reason);
}

// The first gate that cannot run, and why. `run --land` asks before it builds
// anything: hours of work are a dear way to learn of a stray `&&` (D88).
export function unrunnable(
  commands: readonly string[],
): { command: string; refusal: string; reason: string } | null {
  for (const command of commands) {
    const refusal = shellGuardRefusal(command);
    if (refusal === null) continue;
    return { command, refusal, reason: `land gate '${command}' cannot be run: ${refusal}` };
  }
  return null;
}

export async function runOperatorGates(
  landing: Landing,
  stack: LandStack,
  commands: readonly string[],
): Promise<void> {
  for (const authored of commands) {
    // The journal gets the substituted command: nobody can re-run `{base}`.
    const command = authored.replaceAll(BASE_TOKEN, stack.baseSha);
    const gate = { command, timeoutMs: OPERATOR_GATE_TIMEOUT_MS };
    const { output, exitCode } = await runInStack(landing, stack.cwd, gate);
    if (exitCode === 0) continue;
    await refuseGate(
      landing,
      { command, exitCode, outputTail: tail(output) },
      `land gate refused the landing: '${command}' exited ${exitCode}; nothing lands`,
    );
  }
}
