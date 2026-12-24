// What `pleach --help` prints.
export const HELP = `pleach — deterministic conductor for DAGs of verified agent work

Usage:
  pleach run <plan.json> [flags]     Execute a plan
  pleach land <plan.json> [flags]    Merge a verified plan's sinks onto the checked-out branch
  pleach audit <plan.json> <node>    Re-run ONLY the cross-provider audit on a quarantined
                                     node whose build was green (--repo-root applies)
  pleach audit-wrap [--check ID] -- CMD [args…]
                                     Run CMD (argv-style, no shell), capture its output, and print
                                     one fenced \`tend-audit-result\` block: verdict pass on exit 0,
                                     fail otherwise, reasons = the exit code plus the last 20 lines
                                     of output. Exits 0 once the block printed (the egress reads the
                                     block, not the exit code) — wrap an ordinary check in it for
                                     accept.audit.command.
  pleach stop <plan.json> [flags]    Drain a running plan: no new nodes launch, in-flight nodes
                                     settle; --now aborts them (SIGINT to the run)
  pleach status <plan.json> [flags]  Print the latest run's state as one JSON object (stdout) plus
                                     a per-node table (stderr). Exit 3 when no run of this source
                                     holds the lock.
  pleach wait <plan.json> [flags]    Block until the run ends (or --node <id> settles), then print
                                     like \`status\`. Exit 0 when every node closed, 1 when any
                                     failed/blocked/partial/aborted/skipped, 124 on --timeout.
  pleach validate <plan.json>        Parse + validate a plan; print the topo order. Refuses
                                     (exit 2) a command string holding a bare shell operator
                                     (&&, |, >, ;): pleach execs without a shell — wrap shell
                                     features: bash -lc '<command>'. \`pleach run\` refuses the
                                     same plan before it takes the lock.
  pleach schema                      Emit the plan contract as JSON Schema (for planners / codegen)
  pleach receipt <node> [flags]      Verify a settled node's close receipt (--repo-root applies)
  pleach clean [flags]               Sweep a killed run's leavings: stale locks, orphaned pleach
                                     worktrees, and the worker sessions its journal names
                                     (--repo-root applies). Refuses the sweep while a LIVE lock
                                     exists — a run may be in flight. --dry-run lists without
                                     changing.
  pleach --help
  pleach --version

Flags (run):
  --repo-root PATH        Git repo the node/<id> branches live in (default: cwd). Worktrees
                          live in the worktree home ($PLEACH_WORKTREE_HOME, else the cache),
                          outside this repo.
  --max-concurrency N     Parallel node cap (default: plan.maxConcurrency, else CPU cores − 2)
  --max-workers N         Cap on nodes in flight across every run of this repository, its linked
                          worktrees included (default: maxWorkers in the config, else no cap).
                          Only runs that have a cap count, so set it in the config.
  --timeout-ms N          Default per-attempt timeout when a node omits policy.timeoutMs (default: 30m)
  --idle-ms N             End a worker's wait after this long with no activity (default: 10m).
                          A wedged worker (an auditor idle on a 404) settles blocked with its
                          tree quarantined instead of riding the attempt clock.
  --provider-backoff-ms N First wait after a provider or network error, or a worker spawn
                          that failed (default: 15000). Five waits, each double the last, run
                          inside the same attempt; a provider error costs an attempt only
                          once they are spent.
  --settle-ms N           After a worker stops, wait until the tree is unchanged for this long
                          before any gate reads it (default: 2000, or $PLEACH_SETTLE_MS; 0 turns
                          it off). A tree still changing after 60 s fails the attempt, naming
                          the paths.
  --fallback-provider NAME
                          Re-cast a node on this provider when an attempt comes back dead —
                          a provider outage, not a red gate. Without it a dead attempt settles
                          the node instead of spending a second attempt on the same outage.
                          A spawn refused for a sign-in (exit 126) re-casts the same way.
                          The audit diversity rule is re-checked against the fallback.
  --fresh                 Ignore quarantine/<id> and build every pending node from its
                          dependencies alone. By default a node that has an unverified tree
                          from an earlier run resumes from it — the work is the worker's own,
                          and every gate re-runs over it because it was never gated.
  --journal PATH          Run journal JSONL (default: <git-dir>/pleach/journal.jsonl)
  --runner NAME           Bundled runner for zero-config runs: 'umbel' (default; interactive
                          CLIs over tmux) or 'direct-cli' (headless \`claude -p\` / \`codex exec\` —
                          no umbel, no tmux, single-turn {prompt} nodes only)
  --umbel-bin PATH        umbel binary (default: $PLEACH_UMBEL_BIN or 'umbel' on PATH)
  --plotplot-bin PATH     plotplot binary for secret redaction (default: $PLEACH_PLOTPLOT_BIN
                          or 'plotplot' on PATH). plotplot redacts agent and gate text before
                          it reaches the journal and the receipts; without it pleach run / land
                          / audit refuse to start (install: cargo install --locked --git
                          https://github.com/jahala/plotplot)
  --no-redact             turn secret redaction off (recorded on run-start and in every
                          receipt's facts, so an unredacted run is always visible)
  --config PATH           pleach.config.ts selecting the runner + ledger
                          (default: <repo-root>/pleach.config.ts if present)
  --tend-module PATH      use the tend ledger via this ingester module ($PLEACH_TEND_MODULE);
                          omit it (with no config) to run standalone on the git ledger (node/<id> branches)
  --allowed-tools LIST    Tool allowlist for claude workers (cannot cover MCP tools)
  --permission-mode MODE  Override the unattended default with an explicit permission mode.
                          Workers spawn unattended (umbel --unattended maps per-provider
                          no-prompt flags; safety is external: disposable worktree + gates +
                          cross-provider audit). Rides claude (any mode) and codex
                          (bypassPermissions only); umbel gives an explicit mode precedence.
  --land                  After a fully-verified close, land the plan (see below); the run
                          summary gains a "land" object, and has none when the landing is
                          refused (exit 1). A red run never lands. The landing
                          flags below shape that landing exactly as they shape \`pleach land\`.
  --only a,b              Run only these named node ids and their unbuilt dependencies
                          (comma-separated); nothing else is scheduled. Closed dependencies
                          are used as bases. A named id not in the plan refuses (exit 2).
                          With --land, the landing's sinks are the named ids (as --sinks).
  --quiet                 Suppress the per-event narration on stderr (one plain line per
                          node event; a worker blocked on you is shouted). The JSONL
                          journal records everything regardless.

Flags (land):
  --repo-root PATH        Git repo whose checked-out branch receives the merge (default: cwd)
  --sinks a,b             Land only these verified node ids (comma-separated) as the landing's
                          sinks, instead of the plan's own. A named node that is not verified
                          refuses the landing by name before anything is built; the composition
                          gate and the publish cover exactly the subset. Without it every plan
                          node must be verified.
  --land-gate CMD         Run CMD on the composed stack after the sinks' smokes and before the
                          publish; a non-zero exit refuses the landing with the output tail on
                          stderr, the repository untouched. Repeatable, run in order. \`{base}\`
                          is replaced by the target branch's tip as it was before the merges,
                          so a gate can ask what this landing changes — e.g. a garden's
                          staleness check: --land-gate 'tend2 gate docs --base {base}'. Exec'd
                          argv-style with no shell (wrap shell features: bash -lc '<command>').

Flags (stop):
  --repo-root PATH        Git repo whose run is drained (default: cwd)
  --now                   Abort the in-flight nodes too: SIGINT to the run's process. Their
                          trees are quarantined as they stand and their receipts written.

Flags (status / wait):
  --repo-root PATH        Git repo the run's journal lives in (default: cwd)
  --journal PATH          Run journal JSONL (default: <git-dir>/pleach/journal.jsonl)
  --node ID               (wait) wait for this node to settle instead of the whole run
  --timeout SECONDS       (wait) give up after this long and exit 124, naming the nodes still
                          pending or running

A node outside a \`--only\` run's scope reads "out-of-scope" in \`pleach status\`
and the wait table — it is not part of that run, so it never counts as skipped
or failed.

Flags (audit-wrap):
  --check ID              The check id the verdict block reports (default: the command text)

Flags (clean):
  --quarantine            Also remove each quarantine/<id> branch a later close of the node
                          has replaced. A branch that stays says why; receipts stay too.
  --dry-run               List what would be swept, without changing anything

Landing: verified work is published as node/<id> branches; \`pleach land\` merges
the plan's sinks onto the branch checked out in --repo-root. It refuses unless
EVERY plan node is verified (with --sinks, unless every named one is). A merge
conflict aborts with the repo untouched and pins every conflicting sink at
refs/pleach/rebuild/<id> — the next \`pleach run\` rebuilds the whole group on the
landed stack and whatever reached the branch since, in plan order (each later
rebuild merges the earlier ones; a worker integrates the sibling's change, the
gates judge it), then \`pleach land\` again. Nodes that merge but fail each other's
smoke are pinned and rebuilt the same way, and the smokes of the work they stand
on must pass too.
A non-fast-forward aborts with the repo untouched.

Resuming is automatic: re-running a plan skips nodes already verified in the
ledger (their node/<id> branch exists) — only unbuilt or previously-failed
nodes execute. The JSON summary's "alreadyVerified" lists what was skipped.

A plan may be edited while it runs: before each launch pleach re-reads the plan
file and applies the change to nodes that have not started (a recast auditor, a
corrected prompt, \`goal\`, \`maxConcurrency\`). A node already started keeps what
it started with; a change to the graph (node ids, \`needs\`, \`source\`) or a plan
that no longer validates is refused, journaled once, and the run carries on
with the plan in force. Nothing already settled is ever re-dispatched.

A 'blocked' node means its worker stopped at a permission/approval prompt. The
session is terminated (nothing to attach to); the prompt text is recorded in
the journal as blockedReason. Fix --permission-mode / --allowed-tools and
re-run. A spawn the provider refused because its CLI needs a person to sign in
(exit 126) settles blocked too: sign in once, outside the conductor, then
re-run. A failed node's uncommitted work is preserved on quarantine/<id> for
inspection (summary field "quarantined"); it is never treated as verified.

A gate that cannot run at all fails its node once, on that attempt: a command
the no-shell guard refuses is the plan's fault, one the environment cannot
spawn (a missing binary, exit 127) is the environment's. No further attempt is
spent and no worker is re-prompted for it; the verdict's detail names which. A
gate that ran and failed still retries the worker with its output.

An auditor's bad relay costs one auditor turn, not the node: when the egress
never parses (or the auditor dies), the node is quarantined with its build's
gates green, and \`pleach audit <plan.json> <node>\` re-adjudicates it — the
quarantined tree is checked out again on the work it was built on, setup
provisions it, and only the audit runs. A pass publishes node/<id>, through the
repository's hooks, and closes; anything else writes a new quarantine receipt. It
refuses (exit 1) a node whose latest close is not a quarantine with a green smoke,
one whose smoke or dependencies changed since, and another plan's node: an audit
verdict over an unproven build proves nothing. A re-audit is one question
answered once — re-auditing the same \`accept.audit.command\` again is refused;
change the command and the re-audit runs.

Exit codes:
  0  every plan node closed (verified) — for \`wait\`, the run ended with every node closed
  1  one or more nodes failed / partial / blocked / skipped (summary on stdout says which)
  2  usage error, unreadable or invalid plan
  3  lock: another conductor holds this (repo, source) — or, for \`stop\`, no run holds it
 124  \`wait\` timed out (--timeout) with nodes still pending or running

Receipts: every close and quarantine mints a sealed receipt (facts frozen at
classify time, sha256 pinned as a receipt-sha256 trailer in the node's commit,
files under <git-dir>/pleach/receipts/ — <node>.<sha256 prefix>.json is that
close's own and <node>.json is whatever closed last, so a node that runs again
keeps both). A verified close also records the commit's stable patch-id and its
close time beside the ref, so after a rebase or squash the work is re-located
on the landed history by patch-id instead of reading off-master. \`pleach
receipt <node>\` re-hashes the latest file, re-derives the status from its
facts, checks the trailer, resolves where the work landed (landedAs, resolvedBy
on the JSON), and lists every close behind it:
PASS (exit 0) · TAMPERED (exit 1) · ORPHANED (exit 2 — the record is honest but
no single commit on the landed history carries the work, e.g. after a squash) ·
UNDERIVABLE (exit 2 — nothing proved either way: no receipt, foreign contract
version, or unresolvable ref).
`;
