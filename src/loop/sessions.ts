import type { ConductorDeps, Worker, WorkerJob } from './deps.ts';

// ── session bookkeeping (#115) ─────────────────────────────────────────────
//
// The loop names every session it spawns and kills so `pleach clean` can reap
// what a crash left alive. A worker without a `session` (a runner that cannot
// name one, e.g. direct-cli) is nothing to record — the journal lines only ever
// carry a session the runner itself supplied.

export async function journalWorkerSpawned(
  deps: ConductorDeps,
  nodeId: string,
  worker: Worker | null,
): Promise<void> {
  if (worker === null || worker.session === undefined) return;
  await deps.journal.append({ event: 'worker-spawned', node: nodeId, session: worker.session });
}

export async function journalWorkerKilled(
  deps: ConductorDeps,
  nodeId: string,
  worker: Worker | null,
): Promise<void> {
  if (worker === null || worker.session === undefined) return;
  await deps.journal.append({ event: 'worker-killed', node: nodeId, session: worker.session });
}

// The deps a node is worked with, where every worker it spawns, builder or
// auditor, is spawned under its name (D74).
export function hiringFor(deps: ConductorDeps, job: WorkerJob): ConductorDeps {
  const { runner } = deps;
  return {
    ...deps,
    // Spawning is all the loop asks of a runner.
    runner: { spawnWorker: (spec) => runner.spawnWorker({ ...spec, job }) },
  };
}
