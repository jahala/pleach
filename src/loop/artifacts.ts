import { assemblePhaseHandback, EMPTY_HANDBACK, readFailedHandback } from '../core/handback.ts';
import type { Node } from '../core/plan.ts';
import { type Receipt, sha256Hex } from '../core/receipt.ts';
import type { RunNodeResult } from './attempt.ts';
import type { ArtifactKind, ConductorDeps, Isolation } from './deps.ts';

// ── what a close keeps beside its receipt ────────────────────────────────────

// A gate's findings log and the tree's own friction journal (D14), and the
// message the work handed back (D17), all outlive the tree. Each is kept
// beside the receipt BEFORE dispose: keeping is part of settling a live
// tree, not of the bookkeeping after it, so nothing that has to be read from
// the worktree can be lost to ordering, and nothing is kept for a session
// that has already been killed.
// Returns what the receipt file should name, outside its envelope; a gate
// that printed something else, a tree with no journal in it, and a worker
// that said nothing keep nothing. A write failure journals `receipt-write-failed` and the close
// proceeds, exactly like the receipt file's own write: the seal is already
// pinned in the commit trailer.
export async function keepArtifactsOrJournal(
  deps: ConductorDeps,
  node: Node,
  iso: Isolation | undefined,
  outcome: RunNodeResult,
  receipt: Receipt,
): Promise<Receipt['artifacts']> {
  // The gate's own findings log: kept only when the gate sealed a hash for
  // it, and hashed by nobody here — one sha256, minted with the facts and
  // answered by the file.
  const sealed = receipt.facts.gates.find((g) => g.gate === 'smoke')?.artifactSha;
  const stdout = outcome.smokeStdout;
  const sarif = await keepOrJournal(deps, node, 'smoke', 'sarif', receipt.sha256, async () =>
    stdout === undefined || sealed === undefined ? null : { bytes: stdout, sha256: sealed },
  );
  // The tree's own record (D14): no gate produced it, so nothing sealed it —
  // it is read here, the last moment the worktree exists, and hashed over
  // the bytes kept. Collection has already set the directory aside, so what
  // is kept is exactly what no commit carries. The bytes are redacted (issue
  // #107) before they are hashed and written, so the friction journal can
  // never leak a secret the weeder/tend2 recorded.
  const friction = await keepOrJournal(
    deps,
    node,
    'friction',
    'friction',
    receipt.sha256,
    async () => {
      const text = iso === undefined ? null : await deps.isolate.readFriction(iso.cwd);
      if (text === null) return null;
      const bytes = await deps.redact.redact(text);
      return { bytes, sha256: sha256Hex(bytes) };
    },
  );
  // What the worker said when it handed the work back (D17) — the message
  // whose dated Tried line the garden's law asks for, which until now
  // survived only in the provider's own transcript. Kept verbatim and read
  // by nobody: agents produce, code decides. Every close whose attempt ran a
  // worker to a stop keeps a handback: the message verbatim, a note when the
  // runner could not read it (issue #109), or a note when the message read
  // back empty — none of those is ever silently lost. Redacted (issue #107)
  // before it is hashed and written — a secret the worker echoed in its
  // handback never reaches the receipt store.
  if (outcome.readFailure !== undefined) {
    await deps.journal.append({
      event: 'handback-read-failed',
      node: node.id,
      exitCode: outcome.readFailure.exitCode,
      outputTail: outcome.readFailure.outputTail,
    });
  }
  const handback = await keepOrJournal(
    deps,
    node,
    'handback',
    'handback',
    receipt.sha256,
    async () => {
      const text = handbackText(node, outcome);
      if (text === undefined) return null;
      const bytes = await deps.redact.redact(text);
      return { bytes, sha256: sha256Hex(bytes) };
    },
  );
  if (sarif === undefined && friction === undefined && handback === undefined) return undefined;
  return {
    ...(sarif !== undefined ? { sarif } : {}),
    ...(friction !== undefined ? { friction } : {}),
    ...(handback !== undefined ? { handback } : {}),
  };
}

// One artifact, kept or accounted for: nothing to keep returns undefined
// quietly, and a read or write that fails is a journal line, never a failed
// close — nor a reason to lose the other artifact.
async function keepOrJournal(
  deps: ConductorDeps,
  node: Node,
  gate: 'smoke' | 'friction' | 'handback',
  kind: ArtifactKind,
  receiptSha256: string,
  read: () => Promise<{ bytes: string; sha256: string } | null>,
): Promise<string | undefined> {
  try {
    const artifact = await read();
    // Nothing to keep, so nothing of this kind may sit beside the receipt
    // as the node's latest. A node closes more than once — §D acceptance
    // evolution re-dispatches one whose gate changed, which is exactly when
    // a gate that printed a findings log is replaced by one that prints none.
    // Left alone, the earlier close's log would be read as this close's by
    // whoever counts its findings. It keeps its own name (D17); what it
    // loses is the claim to be current.
    if (artifact === null) {
      await deps.receipts.discardArtifact(node.id, kind, receiptSha256);
      return undefined;
    }
    const path = await deps.receipts.writeArtifact(node.id, kind, artifact.bytes, receiptSha256);
    await deps.journal.append({
      event: 'gate-artifact',
      node: node.id,
      gate,
      path,
      sha256: artifact.sha256,
    });
    return path;
  } catch (err) {
    await deps.journal.append({
      event: 'receipt-write-failed',
      node: node.id,
      detail: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

// What a close keeps as its handback. A {prompt} node keeps the worker's
// message verbatim, a note when the runner could not read it, a note when the
// message was empty, or nothing when no worker handed the work back at all. A
// {test, phases} node keeps every phase that ran in its final attempt, in
// order, each under its own heading (issue #125) — the substance of a phased
// node is said at the end of its impl phase, so the last phase's line alone
// cannot hold it. The message is never invented — the notes name the failure or
// the emptiness, never stand in for the words.
function handbackText(node: Node, outcome: RunNodeResult): string | undefined {
  if ('phases' in node.work) {
    if (outcome.phaseClosings === undefined || outcome.phaseClosings.length === 0) return undefined;
    return assemblePhaseHandback(outcome.phaseClosings);
  }
  if (outcome.readFailure !== undefined) return readFailedHandback(outcome.readFailure);
  if (outcome.handback !== undefined && outcome.handback !== '') return outcome.handback;
  if (outcome.handbackEmpty === true) return EMPTY_HANDBACK;
  return undefined;
}
