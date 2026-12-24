# pleach roadmap: what is still open

**You are here (2026-12-24).** v1.0.0 is released, and every defect the ledger lists is fixed
and held by a test. No open issue loses work or lets unjudged work through. What remains is new
capability, and most of it waits for a decision or for another tool. What is already done lives in
[`ledger.md`](ledger.md) and the [changelog](../CHANGELOG.md), not here.

The state of the code itself is in the latest review, [`reviews/`](reviews/).

## Contract v1.2, one round with tend2

A change to the plan format is agreed with tend2 first, so these go together: #90 (effort in the cast)
and the four amendments in [`contract/v1.2-proposal.md`](contract/v1.2-proposal.md).

**What `accept.audit` is for belongs in the same round (#173).** Today the auditor is told to run one command
and copy its answer. In 167 recorded closes it never once refused bad work. So pleach should run the audit command itself.

**A review by a model is a separate thing.** Asked to judge old changes that every gate had passed, Sonnet 5.6
found 4 of 12 known faults, and 32 of its 35 findings held up when another vendor's model scored them. The model
that built the changes, asked in a fresh session, found 5 of 12, mostly the same faults, at eleven times the
list price. So the question matters and the vendor does not. D81 to D94 came from these reviews. Half of the
changes with no known fault had one too. A finding never stops a node: it becomes work once a failing test
reproduces it, and otherwise goes to whoever lands the work, marked as unproven. Still open: one review per
node, or one of the composed change before landing. No reader finds races or interrupted commands, so tests hold those.

## Waiting for something else

- **#111:** an auditor that cannot write needs umbel's read-only mode, jahala/umbel#92.
- **#187:** a verb that runs an agent step's test cases. The folder format it reads is still being agreed in
  jahala/plotplot#278.
- **#117:** an experiment that decides whether an idea is worth building.

## Ideas from research, not planned

#166, #167, #168, #169, #170, #171 and #172. Each is one idea taken from other tools. None answers a problem
seen in a pleach run yet. #167, #170 and #171 change the auditor, so they wait for contract v1.2, and #173's
numbers are what they have to beat.
Half of #168 exists: a node whose checks changed is built again. What it would add is the same for a
changed prompt, which today is skipped as already verified.
