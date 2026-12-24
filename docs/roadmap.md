# pleach roadmap: what is still open

**You are here (2026-12-24).** v1.0.0 is released, and every defect the ledger lists (D1–D75) is fixed
and held by a test. No open issue loses work or lets unjudged work through. What remains is new
capability, and most of it waits for a decision or for another tool. What is already done lives in
[`ledger.md`](ledger.md) and the [changelog](../CHANGELOG.md), not here.

The state of the code itself is in the latest review, [`reviews/`](reviews/).

## Next, in this order

| Issue | What it gives | Why here |
|---|---|---|
| #176 | Nodes that pass alone and fail together get an integration attempt, recorded as its own node, instead of a hand merge. | The last place where pleach hands its own job back to a person. |
| #129 | A gate that already ran on an unchanged tree is not run again. | Slow checks run at least four times per node today. What it needs from tend2 is there (`verify --accept-record`). |
| #178 | One cap on workers for every run in a repository. | Matters once several plans run at the same time, which is already common here. |

**#176** touches `loop/land.ts`, `loop/land-diagnosis.ts` and `core/rebuild.ts`. A landing already names the
nodes that fail together, and a conflicting node is already rebuilt on the composed stack (D48, D57). The
work is to hand the nodes that fail together to one worker, on that stack, the same way.

**#129** touches `loop/gates.ts`, `loop/audit-ladder.ts` and `loop/land-gates.ts`. The danger is reuse that
hides a failure. The rules are written in the umbrella's `contracts/delivery.md`, "What a gate may trust".

**#178** touches `seams/lock.ts` and the scheduler in `loop/run-plan.ts`.

## Contract v1.2, one round with tend2

A change to the plan format is agreed with tend2 first, so these go together: #90 (effort in the cast)
and the four amendments in [`contract/v1.2-proposal.md`](contract/v1.2-proposal.md).

## Waiting for something else

- **#111:** an auditor that cannot write needs umbel's read-only mode, jahala/umbel#92.
- **#187:** a verb that runs an agent step's test cases. The folder format it reads is still being agreed in
  jahala/plotplot#278.
- **#117, #173:** experiments that decide whether an idea is worth building. #173 asks whether the auditor
  improves results at all, so it should come before any of the auditor ideas below.

## Ideas from research, not planned

#166, #167, #168, #169, #170, #171 and #172. Each is one idea taken from other tools. None answers a problem
seen in a pleach run yet, and #167, #170 and #171 change the auditor, so they wait for #173.
