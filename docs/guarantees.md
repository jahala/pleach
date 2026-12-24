# What pleach guarantees when things go wrong

A conductor is judged by its bad days. This is what happens to your work in each
one. Every behaviour here maps to an item in [`ledger.md`](ledger.md) and lands as
a failing test before its fix.

The short version: **work is never silently lost, and a verdict is never invented.**
A node that cannot finish keeps its tree on `quarantine/<id>` and writes a receipt.

## Every non-progress verdict names a reason and a next step

A verdict that settled away from `done` — `failed`, `dead`, `timeout`, `rejected`,
`aborted` or `blocked` — carries a non-empty `reason` and a non-empty `nextStep` on its
journal line, both derived from what the loop observed: the phase that stalled, the runner's
last status, the tail of the worker's output, the claim that could not be evaluated. When the
facts are thin they say what is known (the status, the attempts, "the runner reported no
reason"), never `?` and never null. The `blocked` event's `reason` is never empty for the
same rule: a worker that ended without a recorded prompt is accounted for, not left blank.

## Secrets are redacted before they reach disk

Agent- and gate-produced text reaches pleach's records in three places: the run
journal, the run log, and the artifacts kept beside a receipt (a worker's handback,
a findings log, the tree's friction journal). A secret in any of it — a worker that
echoes a `.env` value, a gate that prints a token — must never reach disk.

pleach redacts all of it through `plotplot redact` (the one shared implementation
the plotplot stem ships) before a single byte is written. Every journal line's string
values are redacted before the line is serialised, and the handback and friction
journal are redacted before they are hashed and kept; a findings log is redacted
before its hash is sealed onto the gate record, so the sealed hash and the kept file
always agree.

Redaction is fail-closed. `pleach run`, `pleach land` and `pleach audit` prove the
redactor works before they take the lock; a missing `plotplot` refuses the run (exit
2) naming the install — `cargo install --locked --git https://github.com/jahala/plotplot`
— never a silent write of unredacted text.

`--no-redact` is the explicit opt-out for a machine without plotplot. It is recorded
on the `run-start` line and in every receipt's facts (`redaction: 'off'`), so a run
that wrote without redaction is always visible. `--plotplot-bin PATH` (or
`$PLEACH_PLOTPLOT_BIN`) selects the binary.

## Landing

Landing is deterministic and fail-closed. It refuses unless every plan node is
verified, builds the merges in a throwaway worktree, and touches your checkout only
via a final fast-forward. A conflict aborts with the repo untouched.

A conflict is never merged by hand. pleach pins every conflicting sink: it writes
`refs/pleach/rebuild/<id>` for each, all at the one final clean stack commit (the
target tip plus every sink that merged cleanly) and journals one `land-conflict`
line per sink with the node, that stack commit and the files. The next `pleach
run` rebuilds the whole group on that stack, in plan order. Work that landed on the
branch after the refusal, from another plan say, is merged onto the stack first, so
the rebuilt node meets it in front of a worker and not at the next landing. Each later
rebuild merges the earlier ones' newly rebuilt `node/<id>` branches, then its own
verified branch on top with the conflict markers in the tree — so a worker
integrates the sibling's change and the whole gate ladder judges the result. The
close records `facts.base.kind: 'land-rebuild'`, and on publish the pin is
cleared with `land-rebuild-done`; any other verdict keeps the pin for the next
run.

Nodes that pass alone can still fail together: git merges them, and a smoke goes red on
the stack. The landing finds the sinks that bring the red by building smaller stacks,
each asked only the smokes of the sinks in it, and pins them at the stack that passes
without them (`land-culprit`, with the command and its output). The next `pleach run`
rebuilds them there by the same path as a conflict, and the first prompt says which
command failed and what it printed. The worker may change any file, a sibling's too.

A rebuilt node answers for more than itself. After its own smoke, the smokes of the
verified work it stands on run in its tree, as the `composition` gate, with their setups
before them. Work that a later node in the tree was built on is left out, as it is at a
landing. A red goes back to the worker like any other. An operator's `--land-gate` pins
nobody: it judges the landing as a whole and names no node.

Nothing is published that a gate did not judge: the commit that lands is the one
the gates ran on, and a landing halted with Ctrl-C ends its gate, removes its stack and
lands nothing. A landing clears the pins of the nodes it landed.

It holds a lock of its own beside the run's, so it never queues behind gates it has
no stake in. Settled work lands while the run is still building the rest, two
landings serialise, and a refusal names the pid holding the lock and which lock it is.

`--sinks a,b` lands a named subset instead of the plan's own sinks. A node named
there that is not verified refuses the landing before anything is built.

`--land-gate CMD` runs on the composed stack after the sinks' smokes and before the
publish, argv-style with no shell. `{base}` is replaced by the target branch's tip
as it stood before the merges, so a gate can ask what this landing changes. That is
what makes a map's staleness check runnable at the one moment it matters. This repo's
own garden lands behind tend2's gate:

```sh
pleach land plan.json \
  --land-gate "tend2 gate docs/tend2 --base {base} --runner 'bun test {evidence}'"
```

A non-zero exit refuses the landing as `land-gate-refused`, with the command's output
tail on stderr and the repository untouched. The sinks' own smokes are the same
deal: when one goes red on the composition, the refusal names the culprit sink and
prints that smoke's output tail on stderr (one tail per culprit), and a setup that
fails prints its output the same way — the operator reads why the gate said no, not
only that it did. Both flags shape `pleach run --land` too:
the landing a run performs is the same landing.

## Work that exists only on this machine is named

pleach never pushes — the conductor pushes. A verified `node/<id>` branch and a landed
branch are local until someone pushes them, so pleach says which are on no remote. Work
never sits stranded on the one laptop without a word.

At `run-end` the journal line gains `localOnly: { nodeBranches: [...], remotes: N }`: the
verified `node/*` branches whose tip no remote-tracking ref contains, and how many remotes
the repository has. A run that leaves any of it on no remote prints one stderr line —
`⚠ N verified node branch(es) exist only on this machine — push them to keep the work` —
and a repository with no remote is told it has none.

After `land` the `landed` line gains `localOnly: { aheadOfUpstream: N | null }`: how many
commits the branch is ahead of its upstream, or `null` when it has no upstream. The stderr
warning says the same. When everything is on a remote, pleach prints nothing — the state
is secured, and silence is the good news.

The answer is read from local git only (`git for-each-ref` against the refs and
`git rev-list` against the remote-tracking refs), with no network call, so it is safe to
read while a plan runs.

## An auditor's bad relay never costs the node

When the auditor's reply carries no readable result, or the auditor dies, the node is
quarantined with its build's gates green. `pleach audit plan.json <node>` re-adjudicates
it: the quarantined tree is checked out again with its dependencies merged as a run
merges them, setup provisions it, and only the audit runs.

A pass publishes `node/<id>`. Anything else writes a new quarantine receipt, and the
receipt of every close before it is still on file. It refuses a node whose latest close
is not a quarantine with a green smoke, because an audit verdict over an unproven build
proves nothing.

A re-audit is one question answered once: after a re-audit closes, asking `pleach audit`
again for the same `accept.audit.command` is refused (the command is unchanged). Change the
command and the re-audit is a different audit, so it runs. Every audit close records the
command it ran; a close from before that record existed has no command to compare, and the
next re-audit is allowed once — the close it writes then records the command.

## A tree is proven once

The smoke, the audit and the land gate often run the same evidence on the same files. When
the smoke's verifier writes a proof record, as `tend2 verify` does, pleach passes the record on
and the later gate may read it (D78). The rules are the umbrella's, in plotplot's
`contracts/delivery.md`, "What a gate may trust":

- The smoke always executes. The digest it printed is journaled and sealed in the receipt.
- The audit is offered the digest only when the smoke took a minute or more. After a shorter
  one it executes again. The auditor gives its verdict either way.
- The land gate is offered the digest from the sealed receipt that the landed commit names.
- pleach only offers. The verifier reads the record when the tree, the claim, the verifier, the
  runner and the platform are all the same, and executes when anything differs.
- What was read is never reported as run: `fromRecord` on the verdict and on `landed` names it.

A record is offered only to the command that wrote it, alone or with more arguments after it, so
write the audit command as the smoke plus its own flags. `tend2 emit-plan` does. A smoke that
proves several claims prints several records, and a verifier takes one, so then every gate
executes.

## A provider outage is paid once

An attempt that comes back `dead` never got a working session, which is an outage rather
than a red gate. Re-running it on the same provider buys the same outage twice.

`--fallback-provider NAME` re-casts the node on another provider, with the cross-provider
audit's diversity rule re-checked against it. Without a usable fallback the node settles
after the one attempt with its remaining attempts unspent, and the verdict's `detail`
names why.

A provider error is different: the session worked, then the provider or the network failed
(a 5xx, a rate limit, a lost DNS lookup). The node waits and runs again inside the same
attempt, on the same tree, with the provider's words in the prompt: 15 s, then doubling, five
waits in all (`--provider-backoff-ms` sets the first). Only when the waits are spent does the
error cost an attempt, and the verdict's `detail` names the cause.

A spawn that fails before any work started is the same shape: the runner could not start a
worker at all (a transient lock, a listing that failed), so nothing ran and nothing is spent.
The node waits and re-spawns inside the same attempt on the same backoff; a spawn error never
costs an attempt. Only when the waits are spent does the node settle failed, the verdict's
`detail` naming how many spawns failed and why, and its `nextStep` pointing at the runner.

## A spawn that needs a person settles blocked

The runner refuses a worker whose provider CLI opens on its sign-in screen. umbel exits 126
(`contracts/runner.md` pins it as the code and class of the wait reason `input`), and pleach
settles the node `blocked` at once with umbel's message and "sign in to `<provider>` once,
outside the conductor, then re-run" as the next step. The tree is kept on `quarantine/<id>`.
It is never retried on that provider, because a retry meets the same sign-in screen.

`--fallback-provider` re-casts the refusal once, audit diversity re-checked, exactly as it
re-casts a `dead` attempt; only when no usable fallback exists does the node settle blocked.

## A worker's background work is waited for

A worker can end its turn while a command it started is still writing. Before any gate reads
the tree, pleach waits until the tree has not changed for one settle window (2 s;
`--settle-ms`, or `$PLEACH_SETTLE_MS`, where 0 turns it off). A tree still changing after
60 s fails the attempt under the `settle` gate, naming the paths, and the worker is asked to
finish or stop its background work.

## A fault in the plan is refused before a worker costs anything

pleach execs every command string argv-style with no shell. `pleach validate` refuses
(exit 2) a plan whose `work.command`, `work.test`, `setup` or `accept.smoke` holds a bare
shell operator such as `&&`, `|` or `>`, naming the node, the field, and the escape hatch:
`bash -lc '<command>'`. `pleach run` refuses the same plan before it takes the lock.

## A plan may be edited while it runs

`pleach run` re-reads the plan file before each launch decision, so a conductor can recast an
auditor or correct a prompt on a node that has not started without aborting the run and resuming.
A change applies only to nodes that have not started: a started node keeps the node it started
with, and its change is ignored and named. `goal` and `maxConcurrency` take the new values. The
applied change is journaled as `plan-reloaded` with the applied and ignored node ids.

The plan's shape is load-bearing and never changes mid-run: the same node ids in the same order,
the same `needs` for each, and the same `source`. Any move — an id added, removed or reordered, a
changed `needs` or `source` — refuses the whole reload, journaled as `plan-reload-refused` once,
and the run carries on with the plan in force. A re-read that fails (the file deleted, broken
JSON, a plan that no longer validates) refuses the same way, naming its error. A reload never
re-dispatches a node the run has already settled; the acceptance-evolution rule at run start (a
verified node whose acceptance changed is re-dispatched) is unchanged.

## A gate that cannot run fails its node once

A gate that cannot run is a fault of the plan or of the environment, never of the work, and
the node fails once either way. The no-shell guard's refusal is the plan's; a command the
environment cannot spawn (a missing binary, exit 127) is the environment's. The verdict's
`detail` names which, in the words the loop itself uses: `plan` when the plan's gate cannot
run, `environment` when the environment cannot run the gate. No further attempt is spent and
no worker is re-prompted. A gate that ran and failed is different: that still retries the
worker with its output.

## Several runs share one cap

`maxConcurrency` counts the nodes of one run, so three plans running at once can start three times
that many workers on one machine and one subscription. `maxWorkers` in `pleach.config.ts`, or
`--max-workers N`, counts the nodes in flight across every run of the repository (D79). Runs
started from its linked worktrees count too. `maxConcurrency` still holds within each run.

A node holds one slot from its start until its tree is gone, gates included. A run that finds none
waits, says so, and looks again every second; `pleach stop` and Ctrl-C end the wait. A run with no
slot at all goes before one that has some, so a long plan cannot shut a short one out. When a run
is killed, the next one takes over its slots.

Only runs that have a cap count, so set it in the config, where every run reads it. Runs with
different caps each keep to their own number. A landing takes no slot.

## Halting a run never loses a node's work

`pleach stop plan.json` drains. The scheduler reads the stop marker in the same tick as
its next launch decision, so nothing further starts and the in-flight nodes settle normally.

`--now` adds the hard abort, the same as Ctrl-C on the run: it ends the running worker or gate
instead of waiting it out. A second Ctrl-C kills pleach at once, with nothing tidied. An interrupted node settles `aborted`, its receipt written and
its worktree kept on `quarantine/<id>`, never counted as a failure.

A wedged worker never rides the attempt clock either: `--idle-ms` (default 10m) ends a wait
that has gone quiet, and the node settles blocked with its tree kept the same way.

## The next run picks that work up

A pending node whose `quarantine/<id>` still resolves is isolated from it. The quarantine is
the checkout base and its dependencies merge onto it as they always do. The worker's first
prompt names the sha it is resuming and what the tree holds.

A commit on top of the quarantine is kept. When the branch tip descends from the sha the
close recorded (`git merge-base --is-ancestor`), the resume stands on that tip — a
conductor's fix on the quarantined tree is part of the work, and the close records
`facts.base.moved` so it stays distinguishable. A branch that was reset to an unrelated
commit, or moved elsewhere, is ignored exactly as if it did not descend: the node builds from
its dependencies, and the journal says why.

Nothing about that tree is trusted. It was never gated, so the whole ladder runs over it,
from the marker scan through smoke and the cross-provider audit. The close records
`facts.base`, so a resumed close stays distinguishable from a fresh one forever.

`--fresh` refuses the seed and builds every pending node from its dependencies alone.

## A hook that refuses a verified commit keeps the work

The verified commit on `node/<id>` runs your repository's hooks, because a hook is the
repository's own gate. A refused commit is a gate verdict like any other: the node settles
`failed` under the `commit` gate, with the hook's output as the output tail in the journal
and hashed into the receipt. The tree is kept on `quarantine/<id>`, and that quarantine is a
snapshot (`write-tree`, `commit-tree`, `update-ref`), so no hook runs on it and no hook can
refuse it.

A hook may refuse the verified commit, but if it changes what the commit holds (a formatter
rewriting a file, or a hook staging one of its own), the commit is no longer the tree its gates
judged. pleach compares the two, and when a hook changes anything the node settles `failed`
under the `commit` gate, with the changed paths as the output tail. `node/<id>` never moves. The
tree is kept on `quarantine/<id>`, standing on the node's base, and the receipt is written. Run
a formatter as part of the node's work or its smoke, where the gates see its output.

## A seam's surprise keeps the work

The runner's reason is read from its output whatever its exit code, so a timeout, a provider
error or an idle worker settles the way the runner contract classifies it.

Anything else a seam throws mid-node settles the node `failed` under the gate `seam:<lane>`,
with the seam's text as the output tail and the attempt counted. The tree is kept on
`quarantine/<id>` and the receipt is written. The verdict's `nextStep` names the concrete
action: `pleach audit plan.json <node>` when only the audit threw, otherwise a re-run, which
resumes from the quarantine.

## A lost journal is reported

The journal at `<git-dir>/pleach/journal.jsonl` is one file, and the receipts beside it are
kept per close. Right after `run-start`, every node whose latest receipt has no `verdict` line
in the journal is journaled as `journal-gap`, so a journal that lost lines says so the next
time anyone runs. Right after `run-end`, the run's lines from its `run-start` through its
`run-end` are copied to `<git-dir>/pleach/receipts/runs/<runId>.journal.jsonl`, and the
`run-end` line names that file as `journalCopy`. The record can be rebuilt from what is kept
beside the receipts.

## A worker's handback is kept, or its absence is named

The worker's final message carries its dated Tried line, and the close keeps it beside the
receipt. A phased node (red/impl/green) keeps every phase that ran in its final attempt, in
order, each under its own heading (`## red`, `## impl`, `## green`): the substance of that work —
what was built, what was scoped out, the Tried line — is said at the end of the impl phase, so
the last phase's closing line alone cannot hold it. When the runner cannot read a message
(`umbel read` fails), the close keeps a handback that says so, with the runner's exit code and
output. The journal records `handback-read-failed`, and the verdict's `detail` names the missing
handback. A message that read back empty is kept as a note saying it was empty. pleach never puts
other words in the worker's place.

## A worker that writes BLOCKED.md has finished

A worker that cannot finish the plan in its tree writes `BLOCKED.md` at the tree's root: what
it tried, what stopped it, what a fix needs.

pleach reads that file when the attempt ends, before any gate runs, however the attempt ended:
a stop, a command that exits non-zero, a worker left at its prompt, or one out of time. Only a
provider that died or a run that halted keeps its own verdict.

The node settles `blocked` at once, with the file's text as the verdict's `blockedReason` and
the tree kept on `quarantine/<id>`, `BLOCKED.md` included. There is no retry, because a retry
would only ask the worker to explain again.

## A killed run's sessions are reaped

Every worker the loop spawns is journaled as `worker-spawned { node, session }` and, when the loop
kills it, `worker-killed { node, session }`. A run that dies mid-flight leaves the spawn without the
kill, and that session keeps burning a subscription seat and a tmux pane.

`pleach clean` reads the journal, and for each session it spawned and never killed it asks the runner
to reap it: umbel checks the session, then kills it. It prints `killed worker session <name> (<node>)`
or `worker session <name> already gone (<node>)`, and journals `worker-reaped` so the next clean does
not ask again. A runner that cannot name its sessions (for example `direct-cli`) is told so, and
clean continues with the rest.

The order is unchanged: stale locks first; while any live lock exists a run may be in flight, so
clean touches nothing else and exits 3. `--dry-run` lists what it would act on, and changes nothing.

A failed node's tree is never removed unasked. `pleach clean --quarantine` also goes through the
`quarantine/<id>` branches and removes each one whose place a later close of the same node has taken:
the node closed, or failed again and kept a newer tree. It removes only a branch pleach wrote and
nobody has moved since, never one that is checked out, and prints why each other branch stays. The
sha of a removed branch is printed and journaled, and every receipt is kept.

## A receipt survives a rebase or squash, or says it is orphaned

A verified close's receipt points at the `node/<id>` commit by sha. A repository
that lands by rebase gives that commit a new sha; one that lands by squash folds
several nodes' changes into one commit. When the `node/<id>` branch is then
deleted, the recorded sha no longer resolves and the receipt would read
UNDERIVABLE even though the work is on the branch.

So a verified close also records the commit's stable patch-id (`git patch-id
--stable` over its diff — it ignores line numbers, so the same change keeps its
id through a rebase) and its committer time, beside the ref and outside the
hashed envelope. `pleach receipt` then resolves the work to the commit on the
landed history that carries the patch, searching only commits newer than the
close. Exactly one commit carrying the patch passes with `resolvedBy:
'patch-id'` and the landed sha, and `trailer` says whether that commit also
carries the receipt's trailer (a squash or a rewritten message drops it). No
commit, or several, is ORPHANED with the reason, never a guessed commit. A git
error during the search is reported as an error, never as an orphan. A receipt
written before this change has no patch-id and verifies exactly as it did.

## Two operational facts

**Worktrees live outside `.git/`.** A gate must check the same rules wherever it
runs, and tools treat paths under `.git/` differently — Biome turns its React rules off
there, so a node whose smoke passed in a worktree under the git dir could fail on the
branch. Node worktrees and land stacks therefore live under
`$PLEACH_WORKTREE_HOME` when it is set, else `$XDG_CACHE_HOME/pleach/worktrees`, else
`~/.cache/pleach/worktrees` — one directory per repository, named
`<repo-basename>-<first 12 hex of sha256 of the git dir's realpath>`. `pleach clean`
still sweeps the older homes (`<git-dir>/pleach/worktrees/…` and the legacy OS-temp
`pleach-*/wt`) so leftovers from earlier versions keep getting cleaned up.
A worktree there is a checkout of its own. It finds no `node_modules` of the main checkout by
walking up the folders, so a node whose gates need packages installs them in its `setup`.

**Claude Code workers need the repo trusted.** Trust follows the main checkout
(`~/.claude.json`) rather than the worktree, and pleach's temporary worktrees inherit it. An
untrusted repo makes every worker hit the trust dialog.

**Hand-landing a quarantine is outside the ledger, by design.** If you review
`quarantine/<id>`, merge it yourself and verify it out-of-band, no `node/<id>` branch exists.
The map is the ledger, and the expected follow-up is re-emission; an emitter that drops
fully-stamped work, like tend2's, makes that a no-op. A gates-rerunning `land --from-quarantine`
verb is deliberately unbuilt until field use shows the manual path failing.
