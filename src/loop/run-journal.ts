import type { ConductorDeps } from './deps.ts';

// The receipts witness the journal (D21). A close is written twice, as a
// sealed receipt and as a `verdict` line, and the one file that is not
// guarded can be lost; each latest close with no verdict line is journaled as
// a gap, so the loss shows the next time anyone runs. The check reports and
// never decides, so a check that cannot run is journaled and the run goes on.
export async function journalGapsOrJournal(deps: ConductorDeps): Promise<void> {
  try {
    const [latest, recorded] = await Promise.all([
      deps.receipts.list(),
      deps.journal.verdictNodes(),
    ]);
    for (const { node, sha256, closedAt } of latest) {
      if (recorded.has(node)) continue;
      await deps.journal.append({ event: 'journal-gap', node, receiptSha256: sha256, closedAt });
    }
  } catch (err) {
    await deps.journal.append({
      event: 'journal-gap-check-failed',
      detail: err instanceof Error ? err.message : String(err),
    });
  }
}

// Every run leaves a copy of its own lines beside the receipts (D21): the
// journal is one file that can be lost, and the receipts are kept. Like the
// gap check, the copy reports and never decides, so a copy that cannot be
// made — the journal lost this run's start, the store refused the write — is
// journaled after run-end and the run's summary stands.
export async function copyRunJournalOrJournal(
  deps: ConductorDeps,
  runId: string,
  journalCopy: string,
): Promise<void> {
  try {
    await deps.receipts.writeRunJournal(runId, await deps.journal.linesSince(runId));
  } catch (err) {
    await deps.journal.append({
      event: 'journal-copy-failed',
      journalCopy,
      detail: err instanceof Error ? err.message : String(err),
    });
  }
}
