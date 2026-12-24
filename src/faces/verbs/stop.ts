import { requestStop, signalRun } from '../../seams/lock.ts';
import type { Flags } from '../flags.ts';
import { readPlan } from '../plan-file.ts';

// D16: drain a running plan. The marker goes beside the run's lock — through the
// seam, which owns that path and the pid it names — so the run's very next
// launch decision sees it: nothing more starts, in-flight nodes settle. --now
// adds the hard abort on top, which is the aborted path (receipt + quarantine),
// not a kill. The face never signals by itself.
export async function verbStop(planPath: string, flags: Flags): Promise<number> {
  const { source } = await readPlan(planPath);
  const pid = await requestStop(flags.repoRoot, source);
  process.stdout.write(
    `stop requested for '${source}' — run pid ${pid} launches no more nodes; in-flight nodes settle\n`,
  );
  if (flags.now) {
    await signalRun(flags.repoRoot, source, 'SIGINT');
    process.stdout.write(`SIGINT sent to run pid ${pid} — in-flight nodes abort\n`);
  }
  return 0;
}
