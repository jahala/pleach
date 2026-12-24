import type { Plan } from '../core/plan.ts';
import { mergeReloadedPlan, planFingerprint } from '../core/reload.ts';
import type { KnownProviders } from '../core/validate.ts';
import type { ConductorDeps } from './deps.ts';

export interface PlanReload {
  // The face's re-read of the file the run started from, called before each
  // launch decision (issue #70). The loop never touches the filesystem itself.
  // Absent, the plan the run started with holds for all of it.
  reloadPlan?: () => Promise<Plan>;
  // Called with the merged plan each time a reload applies, so the face can land
  // against what the run executed.
  onPlanReload?: (plan: Plan) => void;
  // The providers the runner can spawn plus the config's casts (issue #146), so a
  // typo refuses the run before any spawn. Absent, none is refused.
  providers?: KnownProviders;
}

// The plan a run is following, replaced by each edit it applies (issue #70). The
// shape (node ids, needs, source) is invariant, so what is keyed by id stays
// valid; only the content of nodes that have not started, the goal and the
// concurrency cap move. A reload that changes nothing writes nothing, and a
// refused one is journaled once per distinct content.
export class PlanInForce {
  private applied: string;
  private refused: string | undefined;

  constructor(
    public plan: Plan,
    private readonly journal: ConductorDeps['journal'],
    private readonly opts: PlanReload,
  ) {
    this.applied = planFingerprint(plan);
  }

  async refresh(started: ReadonlySet<string>): Promise<void> {
    if (this.opts.reloadPlan === undefined) return;
    let reloaded: Plan;
    try {
      reloaded = await this.opts.reloadPlan();
    } catch (err) {
      // File gone, broken JSON, schema error: refused with the error's message.
      const detail = err instanceof Error ? err.message : String(err);
      await this.refuse(`throw:${detail}`, detail);
      return;
    }
    const fingerprint = planFingerprint(reloaded);
    if (fingerprint === this.applied) return;
    const decision = mergeReloadedPlan(this.plan, reloaded, started, this.opts.providers);
    if (decision.kind === 'refused') {
      await this.refuse(fingerprint, decision.detail);
      return;
    }
    await this.journal.append({
      event: 'plan-reloaded',
      applied: decision.applied,
      ignored: decision.ignored,
    });
    this.plan = decision.plan;
    this.applied = fingerprint;
    this.opts.onPlanReload?.(this.plan);
  }

  private async refuse(key: string, detail: string): Promise<void> {
    if (key === this.refused) return;
    this.refused = key;
    await this.journal.append({ event: 'plan-reload-refused', detail });
  }
}
