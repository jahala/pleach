import { claimOf, type QuarantineBranch, reasonToKeep } from '../../core/quarantine.ts';
import { unreapedSessions } from '../../core/reap.ts';
import type { JournalSeam, ReceiptStore } from '../../loop/deps.ts';
import {
  listQuarantines,
  removeBranch,
  sweepOrphanWorktrees,
  sweepStaleLocks,
} from '../../seams/clean.ts';
import { exec } from '../../seams/exec.ts';
import { createJournal } from '../../seams/journal.ts';
import { defaultJournalPath, receiptDeps, resolveSeams } from '../config.ts';
import type { Flags } from '../flags.ts';
import { seamsOpts } from '../wiring.ts';

const say = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

// D12 (bandung P5): sweep a killed run's leavings. Stale locks always clear;
// every other sweep refuses while any LIVE lock exists — a run may be in flight,
// and cleaning under it would be the tmux-kill-server lesson replayed.
// `--dry-run` lists the same leavings and changes nothing.
export async function verbClean(flags: Flags): Promise<number> {
  const dryRun = flags.dryRun;
  const { removed, live } = await sweepStaleLocks(flags.repoRoot, { dryRun });
  for (const path of removed) say(`${dryRun ? 'would remove' : 'removed'} stale lock ${path}`);
  if (live.length > 0) {
    for (const path of live) say(`live lock ${path} — a run may be in flight`);
    say('worktree sweep refused while a live lock exists');
    return 3;
  }

  const journal = createJournal(flags.journal ?? defaultJournalPath(flags.repoRoot));
  const sessions = await sweepSessions(flags, journal);

  const worktrees = await sweepOrphanWorktrees(exec, flags.repoRoot, { dryRun });
  for (const path of worktrees) {
    say(`${dryRun ? 'would remove' : 'removed'} orphaned worktree ${path}`);
  }

  const quarantines = flags.quarantine ? await sweepQuarantines(flags, journal) : 0;
  if (removed.length + sessions + worktrees.length + quarantines === 0) say('nothing to clean');
  return 0;
}

// The sessions come from the journal (issue #115): every spawn the loop recorded
// without a matching kill is reaped through the runner, built the way `run`
// builds it. Answers with how many there were.
async function sweepSessions(flags: Flags, journal: JournalSeam): Promise<number> {
  const unreaped = unreapedSessions(await journal.readAll());
  if (unreaped.length === 0) return 0;
  const { runner } = await resolveSeams(seamsOpts(flags));
  if (runner.reap === undefined) {
    say('the runner cannot reap worker sessions');
    return unreaped.length;
  }
  for (const { session, node } of unreaped) {
    if (flags.dryRun) {
      say(`would reap worker session ${session} (${node})`);
      continue;
    }
    const outcome = await runner.reap(session);
    say(
      outcome === 'killed'
        ? `killed worker session ${session} (${node})`
        : `worker session ${session} already gone (${node})`,
    );
    await journal.append({ event: 'worker-reaped', node, session, outcome });
  }
  return unreaped.length;
}

// The branches a later close has replaced (D75). Every branch that stays says
// why, and the sha of each that goes is printed and journaled, so `git branch
// <name> <sha>` brings it back. The receipts stay. Answers with how many
// quarantine branches there were.
async function sweepQuarantines(flags: Flags, journal: JournalSeam): Promise<number> {
  const { receipts } = receiptDeps(flags.repoRoot);
  const found = await listQuarantines(exec, flags.repoRoot);
  for (const kept of found) {
    const { branch, sha } = kept;
    const { node, reason } = await judge(kept, receipts);
    if (reason !== undefined) {
      say(`kept ${branch}: ${reason}`);
      continue;
    }
    if (flags.dryRun) {
      say(`would remove ${branch} (${sha.slice(0, 7)})`);
      continue;
    }
    const refusal = await removeBranch(exec, flags.repoRoot, kept);
    if (refusal !== undefined) {
      say(`kept ${branch}: git refused to remove it: ${refusal}`);
      continue;
    }
    await journal.append({ event: 'quarantine-removed', node, branch, sha });
    say(`removed ${branch} (${sha.slice(0, 7)})`);
  }
  return found.length;
}

// Whose branch it is, and why it must stay if it must.
async function judge(
  kept: QuarantineBranch,
  receipts: ReceiptStore,
): Promise<{ node?: string; reason: string | undefined }> {
  const { nodes, receiptSha256 } = claimOf(kept);
  for (const node of receiptSha256 === undefined ? [] : nodes) {
    const wrote = await receipts.readAt(node, receiptSha256 as string);
    if (wrote !== null) {
      return { node, reason: reasonToKeep(kept, wrote, await receipts.read(node)) };
    }
  }
  return { reason: reasonToKeep(kept, null, null) };
}
