import { unreapedSessions } from '../../core/reap.ts';
import { sweepOrphanWorktrees, sweepStaleLocks } from '../../seams/clean.ts';
import { exec } from '../../seams/exec.ts';
import { createJournal } from '../../seams/journal.ts';
import { defaultJournalPath, resolveSeams } from '../config.ts';
import type { Flags } from '../flags.ts';
import { seamsOpts } from '../wiring.ts';

// D12 (bandung P5): sweep a killed run's leavings. Stale locks always clear;
// the session and worktree sweeps refuse while any LIVE lock exists — a run may
// be in flight, and cleaning under it would be the tmux-kill-server lesson
// replayed. The sessions come from the journal (issue #115): every spawn the
// loop recorded without a matching kill is reaped through the runner the same
// way `run` builds it. `--dry-run` lists the same leavings and changes nothing.
export async function verbClean(flags: Flags): Promise<number> {
  const dry = flags.dryRun;
  const { removed, live } = await sweepStaleLocks(flags.repoRoot, { dryRun: dry });
  for (const path of removed) {
    process.stdout.write(`${dry ? 'would remove' : 'removed'} stale lock ${path}\n`);
  }
  if (live.length > 0) {
    for (const path of live) process.stdout.write(`live lock ${path} — a run may be in flight\n`);
    process.stdout.write('worktree sweep refused while a live lock exists\n');
    return 3;
  }

  const journal = createJournal(flags.journal ?? defaultJournalPath(flags.repoRoot));
  const unreaped = unreapedSessions(await journal.readAll());
  if (unreaped.length > 0) {
    const { runner } = await resolveSeams(seamsOpts(flags));
    if (runner.reap === undefined) {
      process.stdout.write('the runner cannot reap worker sessions\n');
    } else if (dry) {
      for (const s of unreaped) {
        process.stdout.write(`would reap worker session ${s.session} (${s.node})\n`);
      }
    } else {
      for (const s of unreaped) {
        const outcome = await runner.reap(s.session);
        process.stdout.write(
          outcome === 'killed'
            ? `killed worker session ${s.session} (${s.node})\n`
            : `worker session ${s.session} already gone (${s.node})\n`,
        );
        await journal.append({
          event: 'worker-reaped',
          node: s.node,
          session: s.session,
          outcome,
        });
      }
    }
  }

  const worktrees = await sweepOrphanWorktrees(exec, flags.repoRoot, { dryRun: dry });
  for (const path of worktrees) {
    process.stdout.write(`${dry ? 'would remove' : 'removed'} orphaned worktree ${path}\n`);
  }
  if (removed.length === 0 && unreaped.length === 0 && worktrees.length === 0) {
    process.stdout.write('nothing to clean\n');
  }
  return 0;
}
