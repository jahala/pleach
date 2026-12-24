import type { WorkerSpawnError } from './errors.ts';
import type { AuditResult } from './plan.ts';
import type { StackRed } from './rebuild.ts';

// What a node's next worker is told, and what the journal keeps of what a gate,
// a provider or a worker said. Text in, text out.

// The most of any one output pleach carries, read from its end.
const TAIL_CAP = 2000;

export function tail(text: string): string {
  return text.slice(-TAIL_CAP);
}

const NO_OUTPUT_MARKER =
  '(gate produced no output — the command died before printing, was killed, or never spawned)';

// A gate's output, capped from the end; no output is named, never left blank.
export function outputTail(output: string): string {
  return output.length === 0 ? NO_OUTPUT_MARKER : tail(output);
}

// ── what the next prompt says ────────────────────────────────────────────────

export function gateEvidence(gate: string, exitCode: number, output: string): string {
  return `Gate '${gate}' failed (exit ${exitCode}). Output tail:\n${outputTail(output)}`;
}

// The files share the first line, because that line is all the run log prints.
export function markerEvidence(markers: readonly string[]): string {
  return `Conflict markers remain in: ${markers.join(', ')}\nResolve the conflict markers.`;
}

export function auditFailEvidence(failing: AuditResult['verdicts']): string {
  const lines = failing.map(
    (v) =>
      `- check '${v.check}' FAILED: ${v.reasons.length > 0 ? v.reasons.join('; ') : '(no reasons given)'}`,
  );
  return `The cross-provider audit returned failing verdicts. Fix these:\n${lines.join('\n')}`;
}

export function mergeEvidence(a: string | undefined, b: string | undefined): string | undefined {
  if (a && b) return `${a}\n\n${b}`;
  return a ?? b;
}

// Why a retry is asked for. Each attempt is a fresh worker, so it also says what
// this one starts from: a note sent to the previous attempt went with that
// worker (D21). A resumed or a first attempt follows no failure, and is not told
// of one (D94).
export function retryEvidence(evidence: string): string {
  return (
    'The previous attempt failed; fix this and continue. This attempt starts from the prompt and ' +
    `this evidence alone; notes sent to a previous attempt did not survive it.\n${evidence}`
  );
}

// What the tree already holds, for the worker that just landed in it (D17).
// The work is a worker's own, interrupted before any gate ran over it, and the
// next one is about to continue inside it — so it is told where the tree came
// from and what is in it. A quarantine the seam could show no stat for says
// only where it came from; nothing here is invented.
export function resumeEvidence(resumed: { sha: string; stat?: string }): string {
  const from = `resuming work interrupted at ${resumed.sha}`;
  return resumed.stat === undefined ? from : `${from}:\n${resumed.stat}`;
}

// A check of the work a rebuilt node stands with. The worker never saw it in its
// own task, so it is named and said whose it is (D77).
export function compositionEvidence(command: string, exitCode: number, output: string): string {
  return (
    `Your own check passed, but '${command}' did not (exit ${exitCode}). It is the check of ` +
    `work this tree already holds, and both must pass. Output tail:\n${outputTail(output)}`
  );
}

// The first prompt of a rebuilt node: it was verified, and the landing refused
// it, for a conflict with its siblings' work (issue #116) or for a check that
// `red` names, which passes until this node's work is there (D77). The tree is
// the stack without it, with its own verified work merged on top. The worker
// integrates the two and the whole ladder judges the result.
export function rebuildEvidence(
  onto: string,
  files: readonly string[],
  red: StackRed | undefined,
): string {
  const why =
    red === undefined
      ? 'This node was verified, but its work conflicts with work that has landed since.'
      : `This node was verified alone, but '${red.command}' fails once its work is combined ` +
        "with the other nodes'.";
  const markers =
    files.length > 0
      ? `Conflict markers are in: ${files.join(', ')}. Resolve them so both sides' intent holds`
      : 'The merge left no conflict markers. Change what the two sides need to work together';
  const said = red === undefined ? '' : `\nWhat '${red.command}' printed:\n${red.outputTail}`;
  return (
    `${why} The tree is the landed stack (${onto}) with your verified work merged on top. ` +
    `${markers}, then finish the task.${said}`
  );
}

// ── provider and spawn errors (issues #151, #177) ────────────────────────────

// The provider's message, capped from the end like a gate's output tail, or
// undefined when the runner handed over nothing to name. The one line that
// says WHY the provider or the network failed, kept so the journal reads it
// without the worker transcript.
export function providerMessageTail(message: string | undefined): string | undefined {
  if (message === undefined || message.length === 0) return undefined;
  return tail(message);
}

// The verdict's journal detail once the backoff budget is spent: how many
// provider errors the attempt survived, and what the last one said.
export function providerErrorDetailOf(waits: number, message: string | undefined): string {
  const said = providerMessageTail(message);
  return `provider error ×${waits + 1}${said !== undefined ? `: ${said}` : ''}`;
}

// The re-prompt a provider-error re-run carries (A3): the fresh worker is told
// why it is being asked again, so a retry never starts blind. The framing
// matches every other retry's evidence — the work did not fail, but the attempt
// to run it did.
export function providerErrorEvidence(message: string | undefined): string {
  return message !== undefined
    ? `previous attempt ended: provider-error\n${message}`
    : 'previous attempt ended: provider-error';
}

// The verdict's journal detail once the spawn backoff budget is spent: how many
// spawns failed before any work, and what the last one said.
export function spawnErrorDetailOf(waits: number, err: WorkerSpawnError): string {
  return `worker spawn failed ${waits + 1} times: ${tail(err.detail)}`;
}

// ── BLOCKED.md (D21) ─────────────────────────────────────────────────────────

const BLOCKED_REASON_CAP = 4000;
const EMPTY_BLOCKED_MARKER = '(BLOCKED.md is empty — the worker wrote no explanation)';

// BLOCKED.md's text as the verdict's reason (D21). Unlike a gate log, it is
// prose read from the top, so the opening is kept; an empty file is named,
// never left blank.
export function blockedReasonOf(text: string): string {
  return text.trim().length === 0 ? EMPTY_BLOCKED_MARKER : text.slice(0, BLOCKED_REASON_CAP);
}

// The reason a blocked verdict carries: umbel's own message, then the one next
// step that is a person's to take — sign in once, outside the conductor, where
// a sign-in can actually happen.
export function signInBlockedReason(err: WorkerSpawnError, provider: string): string {
  return `${err.detail.trim()}\nSign in to ${provider} once, outside the conductor, then re-run.`;
}
