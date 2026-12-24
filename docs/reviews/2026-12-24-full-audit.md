# Full audit, 2026-12-24

Scope: the whole repository and every open GitHub issue, read and changed as the people who will keep it.
Severity marks and D numbers are the ones in [`../ledger.md`](../ledger.md).

## Verdict

pleach is on track: the design is sound, its layers hold, and the main promise (only verified work is
published, and all of it) is now true in the places where this audit found it was not. Most of the code sat
in four files too large to review, which is why those faults had lasted; both the faults and the files are
dealt with, and what is left is new capability.

## Where it stands

| | Before (9b08bf4) | After |
|---|---|---|
| `loop/run-node.ts` | 1754 lines | 340 |
| `loop/run-plan.ts` | 1450 | 339 |
| `faces/cli.ts` | 1157 | 124, and a file for each verb |
| `seams/isolate.ts` | 1005 | 23, and a file for each concern |
| `loop/land.ts` | 540 | 229 |
| Full test suite on this Mac | 224 s | 89 s when it was made parallel |
| Workflow runs that failed on master for reasons outside the code | canary and Dependabot every week, pages twice | causes removed |
| Open issues | 30 | 15 |

CI is green on every merged pull request. The one dependency is `zod`. There is no TODO, stub or FIXME in
`src/` or `scripts/`.

## Findings, ranked

All are CONFIRMED: each has a test that failed before its fix, named in the ledger.

| | What could happen | Where the fix lives |
|---|---|---|
| D61 ⛔ | A builder could rewrite the script that audits it. If it committed the edit itself, made it in the red phase, or left it in a resumed tree, no check saw it, and the auditor ran the builder's own version. A leaked credential passed the same way. | `seams/node-tree.ts`, `seams/working-tree.ts`, `loop/collect.ts`, `loop/audit-ladder.ts` |
| D60 ⛔ | A file whose name holds a space, a quote or an accented letter was tested but left out of the verified commit, without a word. | `seams/working-tree.ts` |
| D59 ⚠ | One error from the ledger ended the whole run, with other workers still live and a published commit without its receipt. | `loop/closing.ts`, `loop/settle-node.ts` |
| D65, D67 ⚠ | A stop did not end the check that was running, and a landing could not be stopped at all. | `loop/gates.ts`, `loop/land.ts` |
| D67 ⚠ | A commit made by a landing's own check was published with the landing, judged by nothing. | `seams/land-stack.ts` |
| D68 ⚠ | A landing check that passed on its second try skipped every check after it. | `loop/land-gates.ts` |
| D66 ⚠ | A repository hook that refuses a merge broke the tree the next node started from. | `seams/node-tree.ts` |
| D71 ⚠ | A node rebuilt after a refused landing could be refused again for the same reason. | `loop/redispatch.ts` |
| D72 ⚠ | After a good resume, `pleach wait` could report failure, and no record said which build of pleach ran. | `loop/run-plan.ts`, `seams/source-commit.ts` |
| D63 ⚠ | On Bun 1.5 a run could exit half-way. | `src/main.ts` |
| D64 ⚠ | A flag that did not apply was ignored, so a person believed in a control that was off. | `faces/flags.ts` |
| D62, D69, D70, D73, D74, D75 ◦ | Leftover folders, unclear messages, unnamed worker sessions, and failed trees nothing would remove. | see the ledger |

Two more came from reading the documents against the code. `docs/adapters.md` called its runner interface
complete and left out five fields. One of them is the signal that tells a runner to stop, so a runner written
from that page would have ignored a stop. And the canary, the end-to-end check with tend2, was red against
today's tend2 for reasons on both sides (#112, jahala/tend#381).

## What is good, and worth protecting

- **Code decides, agents produce.** No path was found where an agent's prose becomes a decision.
- **The layers are real.** `core/` is pure, the loop starts no process, and
  `test/unit/architecture.test.ts` fails when that changes. Splitting five large files moved no behaviour
  across a layer.
- **The tests use real git and real processes.** Nothing that matters is mocked, so the refactor could be
  trusted.
- **The ledger.** Each defect has a cause, a fix and a test, and the test is now checked to exist.
- **Every failure leaves something to read:** a receipt, a kept tree, a journal line and a next step.

## What is left

| Item | Who | Done when |
|---|---|---|
| #176: an integration attempt for nodes that pass alone and fail together | executable now | a landing refused on the combination leads to a rebuild under every gate, with a receipt |
| #129: do not run a check again on an unchanged tree | executable now | a verdict says which gates ran and which read a record, by the rules in the umbrella's `contracts/delivery.md` |
| #178: one worker cap per repository | executable now | two runs at once never exceed the cap together |
| #90 and the v1.2 plan format | needs agreement with tend2 | the change log for the format has the entry and tend2 emits it |
| #111 | waits for jahala/umbel#92 | an auditor's write is refused, and its verdict still recorded |
| #187 | waits for jahala/plotplot#278 | the format is agreed |
| #173, then #117, #167, #170, #171 | an experiment first | the experiment says whether the auditor earns its cost |
| #166, #168, #169, #172 | not planned | a run shows the problem |

PLAUSIBLE, not fixed:

- A node's own `smoke` that runs `git add` or `git commit` inside its tree might get something published that
  no gate judged. The plan's author would have to write that command. A test with such a smoke would settle it.
- `loop/run-plan.ts` and `loop/land.ts` each guard the "only on this machine" notice with a similar few lines.
  It is a small duplication, and merging the two would cost more than it saves.

## Decisions

| Question | If nobody answers |
|---|---|
| Should the experiment in #173 run? It spends subscription time to learn whether the second-provider audit improves results. | It does not run, and the auditor ideas stay parked. |
| Should the ideas from research (#166, #168, #169, #172) stay open? | They stay open, marked P3 and unplanned. |

## Refuted (for calibration)

- "The named-session wrapper breaks a runner written as a class." The loop only ever spawns through it, and
  calls the original object. The real gap was in the cast wrapper, which lost `reap`; that is fixed.
- "The red phase needs a new option for a test that already exists" (#113). Leaving the phase out already
  does it, and tend2 now emits that shape.
- "Files a worker leaves elsewhere under `.plotplot/` should never be delivered" (#112). pleach delivers a new
  one on purpose: hiding it would also hide a loosened gate setting from the diff.
