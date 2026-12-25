# pleach: the defect ledger

Every defect found in pleach, what caused it and what fixed it. Each item has an id that its tests cite
(`// ledger: B2`) and that the changelog and commit messages use. A new defect gets the next free D number,
and lands with a test that failed before its fix.

The first items (A, B, C, D1–D7) come from a review in June 2026 that compared the build spec with the
code tend and umbel had at the time, before pleach had any of its own. Their file and line references are
to that code. tend's successor is tend2, and umbel kept its name.

## Defects

Severity: ⛔ blocker · ⚠ serious · ◦ minor. Source: [adv] adversarial review, [code] verified against tend's
built bridge, [umbel] verified against umbel source, [me] prior whole-system analysis.

### Class A — semantic deadlocks (the loop cannot complete honest work)

- **A1 ⛔ [code] Non-audit nodes can never close.** `ingester.ts:113-115`: `emitVerdict` returns
  `{closed:false}` for any verdict whose output isn't an `AuditResult` — including a `{command}` or
  `{prompt}` node that *succeeded* (`status:'done'`, `output:undefined`). The conductor loop treats
  `closed:false` as failure → branch never publishes → all dependents blocked. The generator does NOT
  guarantee audits everywhere: `accept.audit` is attached only when `feature.checks.length > 0`
  (`generator.ts:143-146`). **Fix:** the conductor closes non-audit nodes itself on done + smoke-pass;
  tend's gate is consulted only where there is something for tend to decide.

- **A2 ⛔ [code, high-confidence — needs one characterizing test] Step-nodes × feature-audit mismatch.**
  The generator emits **one node per STEP** (`node.id = step.id`, `generator.ts:194-212`), but (a) every
  node of a feature carries the *full-feature* audit `tend audit <feature>` (`generator.ts:143-146`) — so
  step 1 of 5 is audited against checks that can only pass when all 5 steps are done → step 1 "fails" →
  feature deadlocks; and (b) the ingester keys `featureId = v.node` (spec §4 — "v1: node.id IS the feature
  id"), which is now a *step* id → the write targets a nonexistent feature. Also `readClosed` returns
  **feature** ids, so step-level `needs` are never satisfied from the resume checkpoint. Three independent
  id-space mismatches between tend's own generator and ingester. **Fix (recommended):** generator emits
  step nodes *without* audit (they close via A1's non-audit path) **plus one terminal per-feature
  integration node** carrying `accept.audit` and `needs: [all step ids]`. This also gives every feature a
  natural landing/integration point (see B3).

- **A3 ⚠ [me, absence confirmed in code] The nudge loop is missing.** Audit-fail is terminal — `reasons[]`
  are recorded and never shown to any worker; retryable retries blindly re-send the identical prompt to a
  *fresh* worker (workers are killed inside `runWork`). The orchestration doc's core effect ("auditor's
  reasons fed back, fixed in-context") doesn't exist in the spec or code. **Fix:** on retry, append failure
  evidence (smoke exit + output tail, audit `reasons[]`, conflict-file list) to the re-prompt; classify
  audit-fail as `retryable` (reuse tree — build exists, is just wrong), bounded by `maxAttempts`.

### Class B — state-lifetime split (tend status vs git branches)

The single deepest theme [adv]: **`node/<id>` branches and tend's `verified` status are treated as one
checkpoint but have different lifetimes and trust domains.**

- **B1 ⛔ [adv, unguarded per code] Resume isolates off missing refs.** `readClosed` returns every feature
  tend has *ever* verified (incl. manually / previous runs / other clones); dependents' `baseRefs` are
  `node/<id>` — local refs that don't exist for out-of-band-verified deps → catastrophic isolate failure →
  the whole subtree permanently unbuildable. Nothing in tend's code guards this. **Fix:** persist the
  verified commit SHA into tend via `Verdict.evidence.diffRef`; `readClosed` returns `Map<id, sha|null>`;
  baseRef resolution: `node/<id>` if present, else the recorded SHA, else HEAD-if-landed, else "rebuild
  required" error.

- **B2 ⛔ [adv] Verified-without-branch is permanent.** `emitVerdict` (durable) runs *before*
  `commitBranch` (local); a crash between them leaves tend saying verified with no artifact — and no
  reconciliation pass ever repairs it because `ready()` skips closed nodes. **Fix:** commit **before**
  emit; startup reconciliation: `∀ id ∈ closed: ref-or-SHA must resolve`, else treat as needs-rebuild.

- **B3 ⚠ [me] The last mile is unspecified.** Verified work sits on `node/<id>` branches; nothing lands it
  on the user's branch — tend says verified while the working branch lacks the code. **Fix:** convention:
  every feature's terminal integration node (from A2's fix) is the landing unit; landing policy (auto-merge
  vs human merge) is an explicit conductor flag, not an omission.
  - **Implemented (2026-08-16):** `pleach land <plan>` + `pleach run --land` (`src/loop/land.ts`,
    `IsolateSeam.landStack`). All-or-nothing: refuses unless every plan node is verified-closed; sinks resolve
    through the B1/C5 baseRef chain; merges build in a throwaway worktree and the checkout is touched only
    by a final `--ff-only` (conflict → `LandConflictError`, repo untouched). Tests: `test/unit/land.test.ts`,
    `test/integration/land.test.ts`, `test/loop/land.test.ts`, `test/e2e/land.test.ts`.

- **B4 ⚠ [adv] No single-conductor lock.** Two conductors on one repo race `branch -f`, the worktree pool,
  and the ingester. **Fix:** `O_EXCL` lockfile per (repo, source); refuse to start if held.

### Class C — gate integrity (what "verified" actually proves)

- **C1 ⛔ [adv] Conflict markers get committed into verified branches.** Conflicts are deliberately kept
  for the agent — but nothing ever verifies resolution. `git add -A` stages literal `<<<<<<<` text; once
  committed, dependents merge it *cleanly* (it's ordinary content now) and the poison spreads silently
  through the subtree. **Fix:** mandatory `git diff --check` (or marker grep over staged files) before
  audit and before commit; on hit → retryable with the file list fed back (A3).

- **C2 ⚠ [adv] `git add -A` sweeps junk into verified commits** — node_modules from test installs,
  audit-worker droppings (the auditor shares the cwd and writes evidence/scratch *before* the commit-time
  `add -A`), coverage dirs. **Fix:** scope staging to `WorkerResult.filesTouched` (already captured, then
  thrown away) or a conductor-injected excludes file.

- **C3 ⚠ [adv] Phases RED-gate false-positives on fresh worktrees.** A fresh isolate has no installed
  deps; `npm test` exits non-zero because the *runner can't load* — RED "passes" on an environment error,
  silently defeating the TDD guarantee; dead-retry re-isolates re-pay the full install. **Fix:**
  `Node.setup?: string` (schema addition) run once post-isolate; RED must distinguish "test collected and
  failed" from "harness errored" (baseline dry-run).

- **C4 ⚠ [adv + umbel] Audit-parse failure burns a good node.** `AuditResultSchema.parse` throws inside
  `runNode`'s catch; `classify()` has no row for it — a mis-formatted audit message fails a build that
  passed its gates. Truncation makes it worse — but **umbel already ships the fix surface**:
  `umbel_read full=true` (`mcp.ts:114`, marker at `truncate.ts:84`); the CLI `read` never truncates.
  **Fix:** seam reads finalMessage untruncated (mandatory); distinct `AuditParseError` taxonomy row that
  re-runs *only the audit worker*, bounded separately.

- **C5 ⚠ [adv] Worker can attack the substrate.** From inside the worktree a worker reaches the shared
  object store/refs (`git branch -f node/<dep>`) and the worktree's copy of the tend polyglots. The
  cross-provider audit defends the *report* path, not the substrate. **Fix:** conductor reads tend state
  only from outside worker-writable paths (main checkout / MCP); record the SHA of each `node/<id>` it
  creates and verify before use.
  - **(A) verify-before-use: implemented** (`src/loop/run-plan.ts`). `settle` pins each closed node's
    baseRef to its committed SHA (not the movable `node/<id>` branch). `resolveBaseRef` compares the
    recorded SHA against the current branch tip at startup; a mismatch throws `RebuildRequiredError`
    before any node runs. Tests: `runPlan — C5 SHA pinning` (WITHIN-RUN + STARTUP), `test/loop/run-plan.test.ts`.
  - **(B) read-from-outside-worktrees: verified-sound** — `readClosed` / `emitVerdict` go through the
    `LedgerSeam` (tend MCP / gitLedger), which resolves over the main checkout, not any worker worktree.
    The worker has no write path into that seam.

- **SEC4 ⚠ [2026-08-16, source: Anthropic Frontier Red Team multiagent
  report; the reading notes are a maintainers' local record, not published] Gate tampering / audit collusion via the shared worktree.**
  The auditor works in the tree the builder wrote: (a) a repo-local audit command (`bash git-audit.sh`)
  is builder-writable — rewrite it to print a passing fence and every gate goes green; (b) repository
  content can prompt-inject the auditor into skipping the command. No malicious model needed — a
  reward-hacky builder under retry pressure suffices. C5 hardened refs, not gate content.
  - **Implemented (same day):** (a) `auditGateTampering` (`core/audit-egress.ts`) — audit-command
    tokens matched against the attempt's staged set; a hit is a retryable gate failure with revert
    evidence, terminal at `maxAttempts` (quarantined), and the auditor is never spawned. A reverted
    file is clean vs HEAD, so an honest touch recovers on retry. (b) `buildAuditPrompt` inoculation:
    repository content is untrusted data; run only the given command. Tests:
    `test/unit/gate-integrity.test.ts`, `test/loop/gate-integrity.test.ts`. Rule of thumb: audit
    commands should live outside worker-writable paths (`tend audit` does); the integrity check
    covers the repo-local case.

### Class D — robustness, config, hygiene

- **D1 ⚠ [adv] No timeouts anywhere.** `Node` has no timeout field; no `exec()` call passes `timeoutMs`;
  `Worker.wait()` takes none. A hung worker or hung smoke command deadlocks the run (consumes a slot
  forever). umbel's default wait is 30 min (`operations/wait.ts:86`). **Fix:** `policy.timeoutMs`
  (schema addition), threaded through wait and every exec.
- **D2 ⚠ [me + umbel] Needs-input has no policy.** umbel `wait` can settle `'input'`/`'idle'`
  (`operations/wait.ts:35`) but the seam's reason enum omits both. Compounding: `allowedTools` is a
  **silent no-op on codex/gemini/opencode** — and the audit provider is hardcoded `'codex'`
  (`generator.ts:56`). **Fix:** seam maps `input|idle`; v1 policy = kill + distinct `'blocked'` status
  (human attaches); umbel makes `allowedTools` work-or-error per provider (see §3).
- **D3 ◦ [adv] No plan validation** — cycles/unknown `needs`/duplicate ids silently skip or corrupt;
  `Node.id` is an unvalidated string interpolated into shell (`node/<id>`). **Fix:** `validatePlan`
  (toposort, uniqueness, id regex `^[A-Za-z0-9_.:-]+$`) before the loop; exec via arg-arrays
  (`execFile`-style); declare plans trusted-input-only in the spec.
- **D4 ◦ [code] Generator omissions vs spec:** multi-`needs` "resolve any merge conflicts" prose not
  implemented (`stepToNeeds`, `generator.ts:127-133`); spec §2 `LedgerSeam.emitVerdict` signature diverges
  from code (`(v, source)`, `ingester.ts:109-112`) — reconcile spec to code.
- **D5 ◦ [me] Evidence = extractor quality.** `filesTouched` comes from umbel's ActionManifest
  (`filesRead/filesEdited/filesWritten`, `providers/types.ts:33-62`); codex/gemini/opencode extraction is
  explicitly unverified. Codex (the auditor) first.
- **D6 ◦ [adv] Dead config fields** — `policy.budget` unenforced, `reauditWhen` dormant (telemetry empty
  v1), `closes` unread by the loop. Mark `[ROADMAP]`-inert at the schema site or warn on use.
- **D7 ◦ [adv] `closed` Set mutated in place** — defensive-copy what `readClosed` returns.
- **D8 ✅ [me] `pleach --help` exited 2 with "unknown flag".** The HELP text advertises `--help`, but
  `parseFlags` (which rejects unknown flags) ran BEFORE `runCli`'s help check, so the one flag every
  user tries first was refused. Found 2026-08-20 verifying the receipt verb on the global bin.
  **Fix:** the help check rides ahead of flag parsing (`runCli`); a bare invocation still prints usage
  and exits 2 (not a request for help). Tests: `test/e2e/help.test.ts` (real process, all three shapes).
- **D9 ✅ [field] Land gate red on a green composition — the stack had no environment.** Work worktrees
  get `node.setup` post-isolate; the land gate's throwaway stack got NOTHING, so dep-needing smokes
  (`npx vitest` with no node_modules) read red and the bisect named innocent sinks. Found on §A's first
  field use (decker wave 1, 2026-08-20: 6/6 closed, 83/83 green with deps, land refused). Companion
  trap, documented in the skill: encoding the install into `accept.smoke` changes acceptance identity
  and re-dispatches every verified node via the acceptance-evolution cascade — provisioning belongs in
  gate ENVIRONMENT, never in acceptance text. **Fix:** the gate runs the sinks' own deduped setup union
  in the stack (and in every bisect probe + the coherence recheck); a red setup refuses as
  `land-setup-failed` (environment) and never enters the bisect. Tests: `test/loop/land-gate.test.ts`
  ("provisions its stack" describe — dedupe+ordering, environment refusal, provisioned probes).

- **D10 ✅ [field] Node-gate red with no taxonomy and no evidence.** decker wave 2: convert-engine
  quarantined on a gate red while the work was green (104/104 in its worktree; landed from quarantine,
  verifier stamped 4/4) — and the failed verdict carried an EMPTY output tail. Two holes: a transient
  gate red became worker evidence / quarantine with nothing distinguishing environment from work, and an
  empty tail left the operator debugging blind. **Fix:** (1) exec gates (setup, smoke) get ONE gate-only
  retry in the same provisioned worktree before a red becomes evidence — the land gate's flaky-retry
  doctrine at node level (`gate-retry`/`gate-flaky` journal events); a worker re-prompted for a failure
  that wasn't its fault "fixes" what isn't broken. (2) A red with no output records an explicit
  no-output marker — the absence of evidence is itself diagnostic. Deliberately NOT built: the fresh-
  worktree environment reclassification (commit staged work + re-isolate + replay) — adopt only if
  field data shows corrupted-tree cases the same-tree retry misses. Tests:
  `test/loop/gate-retry.test.ts` (flaky-pass, persistent-red evidence, no-output marker, setup parity).

- **D11 ✅ [field] Terminal verdicts could leave zero evidence.** bandung's dogfood (2026-09-05,
  P1+P2): a worker dead in 8s with a clean tree left NO receipt, NO quarantine, and a bare
  `status:'dead'` line (the receipt write hid behind the quarantine commit; the dead verdict was
  built without even a gate record) — diagnosis took a manual spawn. And a blocked node's tree was
  DISPOSED on the theory that an unfinished turn holds nothing — workers edit files mid-turn; 9m40s
  of work was discarded and rebuilt from zero. **Fix — no terminal verdict without an artifact:**
  the receipt always writes at terminal settle (refs attach only when a quarantine commit landed);
  blocked hands its tree back and quarantines exactly like failed (unfinished is not wrong); dead
  verdicts carry `gate.ran: 'wait:dead'` plus optional runner detail (`paneTail`/`processExit` on
  `WorkerResult`, journaled when the runner supplies them — the pleach half of umbel's
  pane-capture-at-death, never fabricated). Tests: `test/loop/terminal-evidence.test.ts`.

- **D12 ✅ [field] Signal-aborted runs left sessions, worktrees and the lock behind.** bandung's
  dogfood P5 (2026-09-05): `pkill` mid-run left the umbel session alive, the temp worktree
  registered in the repository, and the lock file behind. **Fix:** worktrees live under
  `<git-dir>/pleach/worktrees/` (ownership unambiguous); SIGINT/SIGTERM tears down — no new launches,
  in-flight waits interrupted, nodes settle with evidence (`run-aborted`); `pleach clean` sweeps stale
  locks and orphaned pleach worktrees through git. Landed in PR #58; ledgered here after the fact
  (2026-09-08 dogfood pass found the entry missing). Tests: `test/loop/abort.test.ts`,
  `test/integration/clean.test.ts`.

- **D13 ⚠ [field] A phased node commits once at close — the RED state never exists in history.**
  weed's bite kill report (umbrella Tried, 2026-09-06): `{test, phases}` work gates RED-must-fail
  and GREEN-must-pass in the worktree, then `settle` makes ONE commit of the whole tree. Nothing in
  `node/<id>` history proves a failing test ever existed; `weeder bite` ("a test passed without the
  change it covers", B1) has no commit to check out; copeca's corpus minting and the slice-coverage
  rule stand on the same missing commit. Compounding: a plan whose phases end on `impl` never runs
  the green gate, so the combined tree is never proven — and `pleach validate` said nothing.
  **Fix:** the moment the RED gate passes, the red phase's files are scoped-staged, marker- and
  hygiene-gated exactly like a close, and sealed as their own commit (subject `pleach: <id> red
  phase`, trailer `pleach-phase: red`; journal `phase-commit`) BEFORE the impl prompt is sent; the
  verified commit stacks on it, so `node/<id>` reads base → red → verified and the GREEN gate ran
  against the combined tree. An empty red phase fails the `red` gate (no empty seal). A retry after
  a sealed red resumes at impl with evidence (the seal is never remade — a second "red" would carry
  impl); a red-gate failure before any seal restarts at red. `pleach validate` warns on
  impl-terminal phases. Tests: `test/loop/phase-commit*.test.ts`, `test/e2e/phase-commit.test.ts`,
  `test/unit/validate-phases.test.ts`, `test/unit/journal-doc.test.ts`.

- **D14 ⚠ [field] The smoke gate's findings log and the worktree's friction journal die with the
  tree.** jahala/pleach#59 (harness-placement pass, 2026-09-08): the receipt records the smoke gate as
  an exit code and the sha256 of a 2000-character output tail; when the smoke is `weeder check
  --strict` its stdout is a SARIF 2.1.0 log whose `suppressions` are the only record of what an agent
  waved through in that node, and the friction journal weeder/tend2 write inside the worktree
  (`.plotplot/friction/<yyyy-mm>.jsonl`) is disposed with it. The umbrella's calibration folds need
  per-rule counts from the gate; most garden work runs under pleach in worktrees nobody keeps.
  **Fix:** the exec seam reports `stdout` separately (additive); a stdout that parses as SARIF 2.1.0
  is hashed into the sealed gate record (`gates[].artifactSha` — ONE sha256 of the kept bytes, the
  same the umbrella predicate's `weeder.sarif.sha256` cites) and written at settle, before dispose,
  beside the receipt as `<git-dir>/pleach/receipts/<node>.sarif`; a worktree friction journal is
  kept as `<node>.friction.jsonl`; each kept file journals `gate-artifact` {node, gate, path,
  sha256}; collection sets aside what is not delivery BEFORE staging — `.loop-scratch/`,
  `.plotplot/friction/`, anything git ignores, anything outside the worktree — journals it
  (`set-aside`) and closes the node on what remains (#74/#76/#79: `git add` of an ignored scratch
  path killed finished nodes, tree and all); a write failure
  journals `receipt-write-failed` and never blocks the close. Non-SARIF stdout keeps nothing and
  leaves the receipt byte-identical. Tests: `test/integration/collect-set-aside.test.ts`,
  `test/integration/exec-stdout.test.ts`, `test/unit/sarif.test.ts`,
  `test/loop/gate-artifact-*.test.ts`, `test/e2e/gate-artifact.test.ts`.

- **D15 ⚠ [field] Three append-only streams, three envelopes.** jahala/pleach#60, jahala/plotplot#16
  (view-from-above pass, 2026-09-08): the garden writes pleach's run journal, the friction journal and
  mull's spend log as JSONL with three different envelopes for one purpose; tend2's ledger face
  (jahala/tend#154) would ship with three loaders. The friction profile (contracts/friction-profile.md,
  jahala/plotplot v1.1.0) is the envelope; contracts/fixtures/friction.jsonl line 2 is a pleach journal
  line authored in it because pleach had not landed the change. **Fix:** a pure `envelope(event, now)`
  in core adds, to every line the journal seam writes, `time` (UTC, `Z`), `event.name`
  (`pleach.<event>`), `plotplot.kind` from one exhaustive table (`gate.retry` pinned; `run.lifecycle`,
  `node.lifecycle`, `gate.result` pinned by PR on the umbrella), `plotplot.count: 1`,
  `plotplot.harness: null`, `gen_ai.conversation.id: null`, `plotplot.node`/`plotplot.gate` mirrors;
  `verdict` lines add `plotplot.runner` (verbatim) and `gen_ai.request.model` when the plan set one —
  never `gen_ai.provider.name` (the umbrella's ruling: the runner is the fact, the provider behind a
  CLI is not observable from pleach). Every existing event name and field is unchanged (the
  stability promise); the documentation pin now covers kinds. Tests:
  `test/unit/journal-envelope*.test.ts`, `test/integration/journal-envelope.test.ts`,
  `test/unit/journal-doc.test.ts`, `test/e2e/journal-envelope.test.ts`.

- **D16 ⚠ [field] A halted run loses the work it was holding.** Three occurrences in two days
  (jahala/pleach#61, #67, #72): (1) SIGINT during a node's audit — every earlier gate green, the diff
  staged — settled it as `failed after 0 attempt(s) — wait exited 137`, wrote NO receipt and disposed
  the tree with no quarantine: the real umbel adapter throws `WorkerSeamError` when the run's own
  signal kills `umbel wait` (the in-memory runner returns `aborted`, which is why D12's loop test is
  green while the real path is not), the throw skips the hand-back, and run-node's `finally`
  disposes. (2) There is no way to stop AFTER the current node: the scheduler launches the next
  ready node in the same tick as a close, so an operator's SIGINT on the verdict still spawns and
  kills a worker. (3) The adapter passes no `--idle-timeout` to `umbel wait`, so a wedged worker
  (a codex auditor idle on a 404) rides to `policy.timeoutMs` — the operator became the idle
  detector. **Fix:** a wait interrupted by the run's signal returns `reason: 'aborted'` from the
  adapter; run-node hands the tree back with `Verdict.status: 'aborted'` (the contract has it) and
  `gate.ran: 'wait:aborted'`; settle writes the receipt and quarantines the tree as it stands
  (D11: unfinished is not wrong) and `RunSummary.aborted` names the node. `pleach stop <plan>` writes
  a stop marker beside the run's lock; the scheduler reads it in the same tick as every launch
  decision, launches nothing more, lets in-flight nodes settle normally, journals `run-stopped` and
  consumes the marker; `--now` sends SIGINT to the lock's pid for the hard abort. The adapter passes
  `--idle-timeout` from a conductor default (`--idle-ms`), and `idle` classifies as today (blocked,
  tree quarantined). Scoped out, recorded in the loop's Tried: resuming FROM a quarantine (#61's
  second half). Tests: `test/integration/umbel-abort.test.ts`, `test/loop/abort-settles.test.ts`,
  `test/loop/stop.test.ts`, `test/integration/stop.test.ts`, `test/integration/umbel-idle.test.ts`,
  `test/unit/journal-doc.test.ts`, `test/e2e/teardown.test.ts`.
- **D17 ⚠ [field] pleach held what a worker produced and let it go.** Five places, all seen in the
  first conducted week (jahala/pleach#66, #82, #65, #77, #91): the builder's handback — the final
  message whose dated Tried line the garden's law requires — is read for audit egress only and kept
  nowhere (umbel's kill removes the session; the line survived only in Claude Code's own transcript);
  `receipts/<node>.json` is overwritten when a node id runs again, so the earlier close's facts are
  gone; a `dead` attempt retries on the same provider, so an outage (codex's 404) costs two full
  timeouts; an auditor's unparseable relay fails a node whose smoke was green with no way to re-run
  only the audit; and a resume after an abort rebuilds from nothing. **Fix:** the handback is kept
  beside the receipt as an artifact (`<node>.handback.md`, `gate-artifact` with gate `handback`); the
  receipt store keeps every close (`<node>.<sha-prefix>.json`, `<node>.json` the latest,
  `previousReceiptSha256` walks it); a `dead` attempt retries on `--fallback-provider` with diversity
  re-checked, or settles after one attempt with the reason named; `audit-egress-unparseable` names
  the expected block and `pleach audit <plan> <node>` re-adjudicates a quarantined node with a green
  smoke; `pleach run` resumes an unverified node from `quarantine/<id>` (every gate re-run from the
  marker scan on; `facts.base` records the quarantine sha; `--fresh` opts out). Tests:
  `test/loop/handback-kept.test.ts`, `test/integration/receipt-history.test.ts`,
  `test/loop/fallback-provider.test.ts`, `test/e2e/audit-verb.test.ts`,
  `test/loop/resume-quarantine.test.ts`, `test/unit/journal-doc.test.ts`,
  `test/e2e/nothing-is-lost.test.ts`.

- **D18 ⚠ [field] Landing is blind to the map and serial behind the run.** jahala/pleach#83, #84
  (weeder, 2026-09-09). (1) `pleach land` takes the RUN's (repoRoot, source) lock, so a settled node's
  landing answers "lock held" until every other node's gate has finished — a serial queue nobody
  asked for, and a refusal that names no holder. (2) The composition gate runs only the sinks' own
  smokes; a landing that moves a cited evidence file lands green while the garden's stamps on it go
  stale — fifty-one of them sat stale on weeder's master for three days, and two hid real drift. The
  signal existed (`tend2 gate --base`) and was not read at the one moment it mattered. **Fix:** land
  holds its own lock beside the run's (`<lock>.land`), so a landing proceeds while a run is in
  flight and two landings serialise; a refusal names the holder's pid and what it holds.
  `pleach land --sinks <id,…>` lands a verified subset (refusing by name when one is unverified);
  without it, all-or-nothing as before. `--land-gate CMD` (repeatable, `{base}` → the target
  branch's tip before the merge) runs on the provisioned stack after the sinks' smokes, argv-style
  with no shell; a non-zero exit refuses the landing as `land-gate-refused` with the output tail on
  the journal line and on stderr. pleach stays map-agnostic: the garden passes tend2's gate as the
  command. Tests: `test/integration/land-lock.test.ts`, `test/loop/land-sinks.test.ts`,
  `test/loop/land-gate-command.test.ts`, `test/unit/journal-doc.test.ts`,
  `test/e2e/land-honestly.test.ts`.
- **D19 ⚠ [field] Faults the conductor could name for free were found after a worker had spent the
  window.** jahala/pleach#64, #69, #75, #68, #73, #81 (the first conducted week). A smoke joined by
  `&&` passed `pleach validate` and was refused at exec fifteen minutes of a finished build later, then
  retried as if the worker had done something wrong; a gate that could not exec at all counted as a
  red the work should fix; a test quoting AWS's documentation key was refused at close; `pleach
  schema` told a planner that defaulted fields were required while the validator accepted their
  absence; `stagedFiles` counted what the editor touched; a command node's verdict named a model no
  worker ever ran. **Fix:** `validatePlan` refuses a bare shell operator in every plan-authored
  command string with exec's own tokenizer and message (`pleach validate` exit 2, `pleach run`
  refuses before the lock); a gate that never ran (the guard's -1, the seam's 127) settles the node
  once with `gate.ran` and a `detail` naming the fault as the plan's or the environment's, no second
  attempt, no re-prompt; the secret battery allowlists the documented example credentials (exact
  match, vendored with provenance); `pleach schema` emits zod-defaulted fields as optional;
  `stagedFiles` counts the index after staging; `verdict` carries `spawned` beside the cast it names.
  No contract change. Tests: `test/unit/validate-commands.test.ts`,
  `test/loop/gate-cannot-exec.test.ts`, `test/unit/hygiene-allowlist.test.ts`,
  `test/unit/schema-optional.test.ts`, `test/loop/facts-are-facts.test.ts`,
  `test/unit/journal-doc.test.ts`, `test/e2e/fail-before-spend.test.ts`.
- **D21 ⚠ [field] The record depended on what the repository allowed.** jahala/pleach#96, #97, #93
  (2026-09-10 to 12). A planted repository's pre-commit hook refused every commit in a fresh worktree;
  settle's commit failure disposed a finished build with no node branch, no quarantine and no receipt.
  The stem's run journal lost nineteen nodes between two runs while the receipts beside it survived —
  one unguarded file was the record of record. A node that wrote BLOCKED.md, the file AGENTS.md tells
  workers to write when the plan cannot be finished here, was retried to write it again. **Fix:**
  quarantine by snapshot (`write-tree` + `commit-tree` + `update-ref`, no hook can refuse it) while the
  verified commit keeps running the repository's hooks; a refused verified commit settles failed with the
  hook's output, the tree quarantined and the receipt written; `journal-gap` on run-start for every
  receipt whose node has no verdict line; a per-run journal copy under `receipts/runs/<run-id>.journal
  .jsonl` named by `run-end`; BLOCKED.md at an attempt's end settles `blocked` at once with the file's
  text, no retry, and a retry's re-prompt says it starts from the prompt alone. Tests:
  `test/integration/snapshot-quarantine.test.ts`, `test/loop/commit-refused.test.ts`,
  `test/loop/journal-gap.test.ts`, `test/integration/run-journal-copy.test.ts`,
  `test/loop/blocked-md.test.ts`, `test/unit/journal-doc.test.ts`, `test/e2e/record-survives.test.ts`.

- **D22 ⚠ [field] The git dir was as relative as the repo root.** jahala/pleach#102 (2026-09-11).
  Conducting on a plain clone with `--repo-root .`, the first `git status` after a worker stopped failed
  with ENOTDIR: `resolveGitDir` joined the relative root to `.git`, the worktree base inherited the
  relative path, and the isolate seam runs `git -C <path>` with `cwd: <path>`, so the path was resolved
  once by the cwd and again by `-C` from inside the worktree, where `.git` is a file. No receipt, no
  quarantine, the node failed after zero attempts; the abort path lost its tree the same way. Eight
  conducted loops never saw it because a Conductor workspace is a linked worktree whose `.git` file
  carries an absolute pointer. **Fix:** `resolveGitDir` resolves the root absolute before anything is
  joined to it, for a plain clone and for a linked worktree alike, and the face resolves `--repo-root`
  once so the isolate and clean seams (`git -C <root>` with `cwd: <root>`) never see a relative root
  either. Tests: `test/unit/gitdir.test.ts`, `test/e2e/repo-root-relative.test.ts`.

- **D23 ⚠ [field] A seam's surprise cost the tree.** jahala/pleach#120, #110 (2026-09-18). umbel's `wait`
  began exiting non-zero for every reason but stop (122 provider-error, 123 idle, 124 timeout, 125 dead,
  126 input) while still printing the reason as JSON. The adapter threw `WorkerSeamError` on the exit code
  before parsing the reason, so none of them reached `classify`; run-node's safety net disposed the live
  tree on the throw; run-plan's catch journaled `failed` and returned before `settle()`, the only writer of
  the receipt and the quarantine. jahala/quadrat lost four verified trees overnight to a machine's sleep,
  an attempt clock and a stalled auditor, each `failed after 0 attempt(s)`. provider-error, file and pattern
  were not in the reason union at all. **Fix:** the adapter reads the reason whatever the exit code and
  throws only when none parses; a surprise in a node's run settles it — attempt counted, tree quarantined,
  receipt with the seam's text and the next step — in run-node where the tree is live and in run-plan for
  the rest; the union and the classifier name all nine reasons of `contracts/runner.md`, provider-error
  retryable, an unnamed reason terminal and journaled `seam-violation`. Tests:
  `test/unit/umbel-wait-reasons.test.ts`, `test/loop/surprise-settles.test.ts`,
  `test/unit/runner-contract.test.ts`, `test/unit/journal-doc.test.ts`, `test/e2e/seam-keeps-tree.test.ts`.
- **D24 ⚠ [audit] The verified commit could hold a tree its gates never judged.** Repository audit
  2026-09-23. The verified commit runs the repository's hooks (D21), and a pre-commit hook can change the
  index while `git commit` runs: a formatter rewrites a file, or a hook stages one of its own. Every
  worktree shares the repository's hooks directory, and a worker reaches it through its tree's `.git`
  pointer, so a hook written by one node runs in every later node's commit. `commitBranch` committed
  whatever the hook left and moved `node/<id>` to it, so bytes no gate saw were published as verified.
  Reproduced in a scratch repository: a hook planted from one worktree added a file to a commit made in
  another. **Fix:** every commit pleach makes with hooks (the verified commit and the red-phase seal,
  D13) writes the staged tree before the commit and compares it with the committed tree; on any
  difference HEAD goes back to its parent, no branch moves, and `CommitAlteredError` names the changed
  paths. The loop settles that like a refused commit (D21):
  failed under the `commit` gate, the tree quarantined on the node's base, the receipt written. Hooks
  still run and may still refuse. Tests: `test/integration/commit-altered.test.ts`,
  `test/e2e/commit-altered.test.ts`.
- **D25 ⚠ [audit] CI could not see the runner, and the canary could not see anything.** Repository
  audit 2026-09-23. The suites that drive the real umbel binary skip without it, and CI had neither
  umbel nor tmux. umbel moved to one tmux socket per session, and the D2 "dead" test's
  `tmux kill-session` on the default socket became a no-op: the test failed every run, and nobody saw
  it. The weekly canary exited 0 with "SKIP" when no tend2 CLI resolved, and GitHub's runners never
  had one, so all five scheduled runs reported green having checked nothing. **Fix:** the fake worker
  writes its pid and the dead test kills that process during a delayed reply; CI's `runner` job builds
  umbel at a pinned commit and runs every suite that needs only umbel, and the canary's `umbel-head`
  job runs them weekly against umbel's default branch (removed in D76); on CI the canary builds tend2 and fails when it
  cannot; CI installs with `--frozen-lockfile`. Tests: `test/integration/umbel-seam.test.ts`,
  `test/integration/ci-runner.test.ts`.
- **D26 ◦ [audit] The doctrine was prose.** Repository audit 2026-09-23. ENGINEERING.md's layer rules
  and "no bare `new Error` outside `core/errors.ts`" had no test and no lint rule. The layering held,
  but the error rule was already broken once: `seams/gitdir.ts` threw a bare `Error` for a `.git` file
  that is not a worktree pointer, which reached `classify` as unknown. The same audit found the face
  naming an unknown verb as a missing plan when no plan path followed it. **Fix:** a test that reads
  every `src/**/*.ts` import and `new Error(` and holds them to the rules (the ports in `loop/deps.ts`
  are the one type-only upward edge); `GitDirUnrecognizedError`; the plan path asked for per verb.
  Tests: `test/unit/architecture.test.ts`, `test/unit/gitdir.test.ts`, `test/e2e/cli.test.ts`.
- **D27 ⚠ [ci] Parallel nodes raced each other into their worktrees.** Found 2026-09-23 when
  `run --land --sinks` failed once on CI and once in 48 local runs under load: node `later` settled failed
  at `isolate HEAD` after 12 ms, with no tree and no detail. A run isolates its ready nodes concurrently,
  and `git worktree add` reads every registered worktree's admin dir while registering its own; one that
  another add has half-written fails it ("failed to read .git/worktrees/wt/commondir"). Plain git shows it:
  1 in 300 paired adds in a fresh repository. **Fix:** the isolate seam runs every `git worktree` add,
  remove and list one at a time. Eight concurrent isolates in a fresh repository, 25 rounds, failed every
  run before and pass after; the end-to-end stress went from 1 in 48 to 0 in 64. The queue is per seam,
  so a `pleach land` in another process can still meet a run's add; that stays rare and open. Tests:
  `test/integration/isolate-concurrent.test.ts`.
- **D28 ⚠ [field] Land called a refused merge a conflict naming no files.** jahala/pleach#98 (2026-09-11,
  jahala/plotplot). When the checked-out branch has moved past a node's base, land's `git merge` must make
  a merge commit, so the repository's `commit-msg` hook runs; plotplot's refused the message, `git merge`
  exited non-zero with no unmerged files, and the seam threw `LandConflictError` with an empty list. A
  fast-forward makes no commit, which is why the same landing worked while the branch sat on the base.
  **Fix:** a conflict is a failed merge WITH unmerged files; one without is `LandMergeRefusedError`,
  carrying git's output, journaled `land-merge-refused` with a capped tail and narrated. Hooks keep running
  (D21). Tests: `test/integration/land-merge-refused.test.ts`, `test/e2e/land-merge-refused.test.ts`,
  `test/loop/land.test.ts`, `test/unit/narrate.test.ts`.
- **D29 ⚠ [field] The documented config did not resolve in a consumer repo.** jahala/pleach#147 (2026-10-21,
  jahala/cfanalytics). `docs/adapters.md` showed a `pleach.config.ts` importing `pleach/adapters/*`, while
  the README ran pleach with `bunx`, which puts it in bun's cache, so the imports answered `Cannot find
  module`. **Fix:** the docs give the install step, `bun add -d github:jahala/pleach`; a test installs pleach
  into a scratch repo with the command the doc gives (pointed at this checkout) and runs the doc's own
  example config. Tests: `test/e2e/consumer-config.test.ts`.
- **D30 ⚠ [field] A relative `--config` was read from pleach's own source folder.** jahala/pleach#148
  (2026-10-21, jahala/cfanalytics). `resolveSeams` passed the flag's value to `import()`, which resolves a
  relative specifier from the importing module, `src/faces/`. **Fix:** `resolveSeams` resolves the path
  against the working directory before the import, so the library path is fixed too; the default
  `<repo-root>/pleach.config.ts` was already absolute (D22). Tests: `test/e2e/config-relative.test.ts`.
- **D31 ⚠ [field] A conductor could only learn a run's state by polling its log.** jahala/pleach#114
  (806 `tail` polls across 25 sessions, about 200k tokens of log read back, and `until … sleep` loops
  killed by a ten-minute command cap). **Fix:** `pleach status <plan>` and `pleach wait <plan>` read the
  run's state from the journal alone, through a pure fold (`core/run-state.ts`); `run-start` names its
  `source` and `run-end` its `runId`, so a shared journal's runs are told apart exactly; liveness is the
  lock's live holder. `wait` exits 0 when every node is closed or was already verified, 1 on any other
  end, 124 on `--timeout`. Tests: `test/unit/run-state.test.ts`, `test/e2e/status-wait.test.ts`.
- **D32 ⚠ [field] A failed gate's writes were inherited by the retry and published.** jahala/pleach#131
  (jahala/quadrat, 2026-09-18): a whole-page `tend2 verify` smoke stamped `[!]` on a flaked check, the
  retry inherited the mark, and the passing gate admitted a commit carrying it. **Fix:** the isolate seam
  records the whole working tree through a temporary index before a gate (`recordTree`) and, after a red
  run, restores exactly what the gate changed (`restoreTree`, a diff of the trees before and after),
  keeping the never-delivered set; the loop does this for setup, smoke (both runs of the D10 retry) and
  the phase gates, journaling `gate-writes-restored`. A passing gate's writes are still not collected
  (D24). Tests: `test/integration/isolate.test.ts`, `test/loop/gate-writes-restored.test.ts`,
  `test/e2e/gate-writes-restored.test.ts`.
- **D33 ◦ [field] An ordinary check as the audit command failed only at the egress.** jahala/pleach#149
  (jahala/cfanalytics, 2026-10-21): the auditor relays a `tend-audit-result` block the command must print,
  and nothing a planner reads said so, so the mistake cost a full build and an audit. **Fix:**
  `pleach audit-wrap -- <check>` runs any check and prints one block (pass on exit 0, fail otherwise,
  the exit code and last 20 lines as reasons); the docs and the pleach-plan skill say the command must
  print the block. Tests: `test/unit/audit-egress.test.ts`, `test/e2e/audit-wrap.test.ts`,
  `test/loop/audit-wrap.test.ts`.
- **D34 ⚠ [field] A network provider error burned maxAttempts inside one outage.** jahala/pleach#151
  (jahala/cfanalytics, 2026-10-21): the machine lost DNS for a few minutes, both attempts of two nodes
  ended `wait:provider-error`, they settled failed, and the run had to be restarted by hand. A provider
  error counted as an attempt and was retried at once. **Fix:** a provider error re-runs inside the same
  attempt after a backoff (`core/backoff.ts`: `--provider-backoff-ms`, default 15 s, doubling, five waits),
  same tree, the provider's text in the re-prompt, journaled `provider-error-backoff`; a run's stop cuts
  the wait short. Once the waits are spent the attempt counts, and the verdict names the cause
  (`provider error ×6: …`). Time comes in through a `sleep` port on the deps. Tests:
  `test/unit/backoff.test.ts`, `test/loop/provider-error-backoff.test.ts`,
  `test/e2e/seam-keeps-tree.test.ts`.
- **D35 ⚠ [field] A worker's own background command was still writing when its gate ran.** jahala/pleach#127
  (jahala/quadrat, 2026-09-18): umbel reported `stop`, the gate ran at once, and it judged a half-written
  tree. **Fix:** after a worker's stop, before any gate, the loop records the tree (D32's `recordTree`),
  waits a settle window (`--settle-ms`, default 2 s, or `$PLEACH_SETTLE_MS`; 0 turns it off), and records
  again until two records match (`core/settle.ts` decides); a tree still changing after 60 s fails the
  attempt under the `settle` gate, naming the paths. A stop during the wait settles aborted. The test
  suite preloads `PLEACH_SETTLE_MS=0` (bunfig.toml), since its fake workers write nothing in the
  background. Tests: `test/unit/settle.test.ts`, `test/loop/tree-settle.test.ts`,
  `test/integration/isolate.test.ts`.
- **D36 ◦ [field] One plan could not reach two endpoints of one CLI, and a provider typo failed at spawn.**
  jahala/pleach#146 and #126 (jahala/cfanalytics, 2026-10-21). **Fix:** `pleach.config.ts` declares named
  casts (`{ provider, model?, env? }`, env values as literals or `{ fromEnv }`); a node or auditor names a
  cast as its provider, and the face wraps the runner to resolve it (`core/cast.ts`), so the loop is
  unchanged. Worker env reaches umbel by name only (`--env KEY`, the value in the spawn's own
  environment, never on the command line). `validate` and `run` refuse a provider that is neither one the
  runner declares nor a cast, and `run` refuses a cast whose variable is unset before it takes the lock.
  Tests: `test/unit/cast.test.ts`, `test/unit/validate-providers.test.ts`, `test/unit/umbel-seam.test.ts`,
  `test/e2e/casts.test.ts`.
- **D37 ⛔ [field] Secrets reached the journal, the run log and the receipts.** jahala/pleach#107 (plotplot#52).
  An agent that read a `.env` file, or a gate that printed a token, put the secret on disk. **Fix:** every
  write of agent- or gate-produced text goes through a redact seam backed by `plotplot redact` (stdin to
  stdout, fails closed): every string of every journal event (one plotplot call per event, its strings
  joined by a boundary line; a result that does not split back fails closed), the handback and friction
  artifacts beside receipts, and the smoke gate's findings log before its hash is sealed. `run`, `land` and
  `audit` prove the redactor works before the lock and refuse with exit 2, naming the install, when
  `plotplot` is missing; `--no-redact` is the explicit opt-out, recorded as `redaction` on `run-start` and in
  every receipt. Tests: `test/unit/redact-strings.test.ts`, `test/loop/redact.test.ts`,
  `test/integration/redact.test.ts`, `test/e2e/redact.test.ts`.
- **D38 ⚠ [field] A fix committed on top of a quarantine was ignored on resume.** jahala/pleach#152
  (jahala/cfanalytics, 2026-10-21): resume refused the seed whenever the branch tip differed from the sha the
  receipt recorded, so a conductor's fix on top was dropped and the worker met the old test again. **Fix:**
  a tip that descends from the recorded sha is resumed from, recorded as `moved` on the
  `resumed-from-quarantine` line and in `facts.base`; a tip that does not descend is refused as before, the
  journal saying why. Tests: `test/loop/resume-quarantine.test.ts`.
- **D39 ◦ [field] A second re-audit was refused even after the audit command was fixed.** jahala/pleach#154
  (split from #149). **Fix:** every audit close records the audit command it ran; `pleach audit` allows a
  further re-audit when the plan's command differs from the last re-audit's (once, when a pre-change receipt
  recorded none), and refuses an unchanged command saying what would allow it. Tests:
  `test/loop/reaudit-changed-command.test.ts`.
- **D40 ⚠ [field] A spawn that needs a person to sign in was retried into the same screen.** jahala/pleach#128
  (umbel exit 126). **Fix:** `WorkerSpawnError` carries the exit code; `classify` names 126 a sign-in
  refusal; the node re-casts once on a usable `--fallback-provider` (as a dead attempt does, D17), and
  otherwise settles blocked at once with umbel's message and the next step, its tree quarantined. Tests:
  `test/unit/classify.test.ts`, `test/loop/spawn-needs-signin.test.ts`, `test/unit/umbel-seam.test.ts`.
- **D41 ⚠ [field] A non-progress verdict carried no reason and no next step.** jahala/pleach#106
  (plotplot#53, the umbrella's `contracts/delivery.md`): a worker idle for twenty minutes ended `blocked`
  with `blockedReason: null`, the run log said "worker blocked: ?", and an ordinary failed gate's verdict
  said nothing about why. **Fix:** every `verdict` journal line whose status is not `done` carries a
  non-empty `reason` and `nextStep`, computed by `core/account.ts` from what the loop observed (the failing
  gate and its output, the loop's detail, the blocking prompt, the runner's last pane). The loop hands over
  a next step it already knows (`pleach audit` for an audit that gave no readable answer over a green
  build, a seam surprise's step); a next step never names a quarantine, which the settle may not make. The
  `blocked` event's reason is never empty. Journal-only: the `Verdict` schema is unchanged. Tests:
  `test/unit/account.test.ts`, `test/loop/verdict-account.test.ts`,
  `test/integration/verdict-account.test.ts` (mirrors the umbrella's `contracts/test/verdict.test.sh`,
  which passes against this change).
- **D42 ⚠ [field] A close kept no handback when the runner could not read the final message.**
  jahala/pleach#109 (jahala/umbel#67 and #77's loops, 2026-09-15): a failed `umbel read` became an empty
  message, and an empty message kept nothing, so a close lost its Tried line silently. **Fix:** the umbel
  adapter carries `readFailure` (exit code, output tail); the loop journals `handback-read-failed`, keeps
  a handback that names the failure, and adds the cause to the verdict's `detail`. A stop whose message
  read back empty keeps a handback that says so. A close with no worker stop still keeps none and clears
  the node's current handback. Tests: `test/unit/umbel-seam.test.ts`, `test/loop/handback-kept.test.ts`,
  `test/loop/resume-quarantine.test.ts`.
- **D43 ⚠ [field] `pleach clean` left a killed run's worker sessions alive.** jahala/pleach#115 (53
  listings of leftover `pl-` sessions across 8 sessions, 11 hand-written kill loops). **Fix:** the loop
  journals `worker-spawned` and `worker-killed` with the runner's session name; `pleach clean` reaps every
  session spawned and never killed through the runner's optional `reap` (umbel: `status --json`, then
  `kill`; a session umbel records as dead is reported gone), journals `worker-reaped`, and still touches
  nothing while a live lock exists. `--dry-run` lists without changing. `core/reap.ts` decides which
  sessions are unreaped. Tests: `test/unit/reap.test.ts`, `test/loop/worker-session.test.ts`,
  `test/e2e/clean-sessions.test.ts`, `test/integration/umbel-seam.test.ts`.
- **D44 ◦ [field] The canonical plan schema text changed under an unchanged version.** jahala/pleach#123:
  five edits went into `docs/contract/plan-schema.md` under the v1.1.5 title, so "v1.1.5" named two
  texts. **Fix:** the text is v1.1.6, with `CHANGES.md` listing all five edits; a guard fails when the doc
  differs from its content at the commit that last changed the version line unless the version line
  changed too, and fails on a shallow clone rather than passing vacuously (CI checks out full history).
  Receipts minted under v1.1.5 still verify (D46). Tests: `test/unit/plan-version.test.ts`.
- **D45 ◦ [field] A node that failed before its tree was usable reported a catastrophic isolate
  failure.** jahala/pleach#100 (plotplot's first conducted node, 2026-09-11). Not reproducible on master:
  D22 resolves the repo root absolutely, and the settle preserves a tree only when isolate provisioned one.
  Pinned as regressions: a node that never isolated settles failed with the isolate gate's reason and no
  `quarantine-failed`; a linked-worktree root, relative or absolute, with a gate that cannot run settles
  failed with the gate's reason and its tree quarantined. Tests: `test/loop/no-tree-settle.test.ts`,
  `test/e2e/no-tree-settle.test.ts`.
- **D46 ◦ [review] The contract version fence refused receipts whose rules had not changed.** Found
  while landing D44: the fence compared a receipt's contract version with the build's exactly, so v1.1.6,
  a text-only patch, made every v1.1.5 receipt fail `pleach receipt`. **Fix:** the contract follows
  semantic versioning from v1.1.5, and the fence compares the major only, refusing a receipt from
  another major or with no readable version. A test pins `deriveCore` to its major, so a change to how
  receipts derive cannot land without a major bump. (First shipped comparing major.minor; corrected
  2026-10-25, because a minor release stays compatible and the first schema addition would have
  refused every older receipt.) Tests: `test/unit/receipt.test.ts`,
  `test/loop/receipt-verify.test.ts`.
- **D47 ⚠ [field] Between node-start and verdict the journal said nothing.** jahala/pleach#63 (four
  conducted runs; one evening's six "what is it doing" questions answered by `ps`, `umbel ls` and the
  worktree). **Fix:** the loop journals `attempt-start`, `phase-start`, `gate-start`/`gate-end` around
  every gate (setup, settle, marker, hygiene, smoke, audit, red, green; a refused gate's `gate-end`
  carries its output tail) and one `audit-check` per parsed verdict. `pleach status` shows a running
  node's attempt, phase and gate from the same lines, and the run log narrates gate ends. Tests:
  `test/loop/gate-events.test.ts`, `test/e2e/gate-events.test.ts`, `test/unit/run-state.test.ts`,
  `test/unit/narrate.test.ts`.
- **D48 ⚠ [field] A land conflict stopped pleach, and the conductor merged the node by hand.**
  jahala/pleach#116 (12 refusals across 3 sessions, 8 followed by a hand merge). A first design that
  replayed the node's commits onto the stack was rejected: it rarely resolved anything and once dropped a
  sibling's verified line. **Fix:** `pleach land` still refuses, but pins the conflict: the stack it had
  composed (target plus the sinks merged before) is kept under `refs/pleach/rebuild/<id>`. The next
  `pleach run` re-dispatches that node on the stack with its own verified work merged in, its conflict
  markers kept for the worker, and the whole ladder judges the result (the marker gate refuses a tree
  still holding markers). A verified close records `facts.base.kind: 'land-rebuild'` and clears the
  pin; anything else keeps it. Tests: `test/integration/land-rebuild.test.ts`,
  `test/loop/land-rebuild.test.ts`, `test/loop/land.test.ts`, `test/e2e/land-rebuild.test.ts`.
- **D49 ⚠ [field] A receipt pointed at a commit that a rebase or squash landing left off the branch.**
  jahala/pleach#105 (umbel PR 80, rebase-merged; plotplot#54). **Fix:** a verified close records its
  commit's stable patch-id and close time beside `diffRef`, outside the hashed envelope. `pleach receipt`
  resolves a receipt whose ref no longer resolves to the one commit on the landed history that carries
  its patch (`resolvedBy: 'patch-id'`, with `trailer` saying whether the commit kept the receipt's
  trailer), and reports `orphaned` when no commit or several do. A git error in the search is an error,
  never an orphan. Tests: `test/unit/receipt.test.ts`, `test/integration/receipt-patch-id.test.ts`.
- **D50 ⚠ [field] Six hours of verified work existed only on one laptop, and nothing said so.**
  jahala/pleach#130 (quadrat, 2026-09-18). **Fix:** pleach still never pushes. `run-end` names the
  verified `node/*` branches no remote holds (`git rev-list <tips> --not --remotes`, local data only),
  `landed` says how far the branch is ahead of its upstream, and the run log warns when anything is
  local only. A failed git read there is journaled as `local-only-check-failed` after the line and
  costs nothing else. The run log says "verified on local branch" where it said "published". Tests:
  `test/unit/local-only.test.ts`, `test/loop/local-only.test.ts`, `test/e2e/local-only.test.ts`.
- **D51 ◦ [field] No way to run a named subset of a plan.** jahala/pleach#85. **Fix:** `pleach run
  --only <ids>` schedules the named nodes and their unclosed dependencies, records `only` and `scope` on
  `run-start`, refuses an unknown id before the lock (exit 2), and composes with `--land`. `pleach
  status` reads nodes outside the scope as `out-of-scope`. Tests: `test/unit/scope.test.ts`,
  `test/loop/run-only.test.ts`, `test/e2e/run-only.test.ts`, `test/unit/run-state.test.ts`.
- **D52 ⚠ [field] A plan was read once, so fixing an unstarted node meant an abort and a resume.**
  jahala/pleach#70 (plotplot's stem plan, 2026-09-09: an auditor recast around a codex outage). **Fix:**
  the face hands the loop a re-read of the plan file, and the loop calls it before each launch decision.
  `core/reload.ts` decides: a node that has not started takes the edited node, a started one keeps what
  it started with (named as ignored), and any change of shape (node ids, `needs`, `source`) or an
  invalid plan refuses the reload, once per distinct content, and the run carries on with the plan in
  force. `plan-reloaded` and `plan-reload-refused` journal it, and receipts and `run --land` use the
  merged plan. Tests: `test/unit/reload.test.ts`, `test/loop/plan-reload.test.ts`,
  `test/e2e/plan-reload.test.ts`.
- **D53 ◦ [field] A phased node's handback kept only its last phase's closing line.** jahala/pleach#125
  (quadrat, `extractor.bots`): the impl phase's account and its Tried line were lost to the green
  phase's "tests pass". **Fix:** the handback holds each phase that ran in the final attempt under its
  own heading (`## red`, `## impl`, `## green`, an index added when a name repeats), each with its
  closing message or D42's note. A prompt node's handback is unchanged. Tests:
  `test/unit/handback.test.ts`, `test/loop/phase-handback.test.ts`.
- **D54 ◦ [test] Integration tests flaked when several suites ran at once.** jahala/pleach#160. Slow
  tests (two full runs, or spawned `pleach` processes) ran past bun's 5 s default; bun then removed
  their temp repo while the run was still writing (the ENOENT). Two tests named temp paths with
  `Date.now()` and collided across suites. **Fix:** those tests carry a 60 s bound that catches a hang
  and never their work, and every temp path comes from `mkdtemp`. `scripts/load-flake.ts` reproduces
  it under parallel load: 1 failure in 48 runs on master, 0 in 160 after. The issue's unclosed-node
  failure never reproduced and has no fix here. Tests: `test/integration/run-journal-copy.test.ts`,
  `test/integration/receipt-patch-id.test.ts`, `test/integration/clean.test.ts`,
  `test/integration/journal.test.ts`, `test/e2e/land.test.ts`.
- **D55 ⚠ [field] A gate checked fewer rules in pleach's worktrees than on the branch.** jahala/pleach#174
  (a conducted repo, 2026-11-05): Biome turns its React rules off for paths under `.git/`, so two nodes
  whose `biome check .` smoke passed in `<git-dir>/pleach/worktrees/` failed lint on the branch.
  **Fix:** node worktrees and land stacks live in `$PLEACH_WORKTREE_HOME`, else
  `$XDG_CACHE_HOME/pleach/worktrees`, else `~/.cache/pleach/worktrees`, one folder per repository
  (`core/worktree-home.ts`). That is outside `.git/` and outside the repository, and still a home only
  pleach writes, so `pleach clean` keeps owning it, and it is out of the OS temp cleaner's reach (D12's
  reasons for the old home). Claude Code opens there without a trust prompt (checked on the real
  binary). `pleach clean` still sweeps the two older homes. The test preload points the home at a temp
  folder, and a scan holds every test that starts the CLI to passing its env. Tests:
  `test/unit/worktree-home.test.ts`, `test/integration/worktree-home.test.ts`,
  `test/integration/clean.test.ts`, `test/unit/spawned-cli-env.test.ts`.
- **D56 ⚠ [field] A worker spawn that failed before any work ended the node on its first attempt.**
  jahala/pleach#177 (a transient umbel lock, 2026-11-05; the plan was rerun with `--fresh`). **Fix:** a
  `WorkerSpawnError` other than the sign-in refusal (D40) is retried inside the attempt on the
  provider-error backoff (D34), journaled as `spawn-retry`, and spends no attempt. Once the waits are
  spent the node settles failed with the spawn error named, and an abort during a wait settles aborted.
  Tests: `test/loop/spawn-error-retry.test.ts`.
- **D57 ⚠ [field] Land conflicts on one shared file cascaded, one rebuild per sibling.**
  jahala/pleach#175 (a conducted overnight build, 2026-11-05: three rebuilds of one node, then a hand
  merge). D48 pinned only the first conflicting sink. **Fix:** `landStack` tries every sink, setting
  aside each that conflicts, and `pleach land` pins every conflicting sink at the one stack that holds
  all the clean ones. The next run rebuilds the pinned group in plan order, each on the stack plus the
  group members rebuilt before it, so a single cycle lands them all. Nothing lands while a pin is
  open. Tests: `test/integration/land-rebuild.test.ts`, `test/loop/land-rebuild.test.ts`,
  `test/e2e/land-rebuild.test.ts`.
- **D58 ◦ [field] A land refusal named the failing command and hid what it printed.** jahala/pleach#124
  and #176 (twice, a conductor merged the stack by hand to read the error). **Fix:** every culprit,
  land setup and incoherent-diagnosis refusal prints its output tail under the line that names it.
  The bisect keeps the red that incriminated each culprit, so several culprits show their own output.
  The journal already carried the tails. Tests: `test/unit/narrate.test.ts`,
  `test/loop/land-gate.test.ts`, `test/e2e/land.test.ts`.

- **D59 ⚠ [audit] One throw from the ledger ended the whole run.** Found in the 2026-12-24 audit. A
  node's promise was said never to reject, and settling sat outside its guard: a ledger that threw on
  one node's verdict rejected the run while other workers were live, their trees neither kept nor
  removed. On a done verdict the commit was published and its receipt never written, so the hash in
  the commit's trailer resolved to nothing. **Fix:** every verdict goes to the ledger through
  `emitOrJournal`, which journals `ledger-failed` and lets the node settle: a published commit keeps
  its receipt and counts as failed, so the next run builds it again. When the run itself cannot go on
  (the journal refuses a line), it launches nothing more, stops the workers that are out, waits for
  their trees to settle, and then reports the error. Tests: `test/loop/ledger-refuses.test.ts`.
- **D60 ⛔ [audit] A verified commit could lack files its gates had judged.** Found in the 2026-12-24
  audit. git quotes a file name holding a space, a quote or a non-ASCII letter in its line output.
  pleach read those lines, and staging dropped the quoted name as a path that no longer existed. The
  gates ran over the working tree, which had the file, and the published commit did not. **Fix:**
  every path the seam reads is NUL-separated (`-z`) and read from stdout alone, and staging hands git
  literal paths on stdin, so `[id].tsx` names a file and not a pattern. `directCliRunner` no longer
  runs its own copy of the scan. Tests: `test/integration/paths-verbatim.test.ts`.
- **D61 ⛔ [audit] The gate-integrity and hygiene rules missed whatever was already committed.** Found
  in the 2026-12-24 audit; reopens SEC4a. Both read the staged set, so an audit script the builder
  rewrote and committed itself, one sealed in the red phase, or one left in a resumed quarantine was
  never seen, and the auditor ran the builder's own gate. A credential committed the same way
  published. **Fix:** a tree starts from `{ base, work }`: the verified refs, then the node's own
  earlier work on top. `Isolation.base` names the commit holding the first alone, and both rules judge
  everything since it. `pleach audit` applies the same check. Tests:
  `test/integration/gate-tamper-committed.test.ts`, `test/loop/resume-quarantine.test.ts`.
- **D62 ◦ [audit] A worktree that could not be made left its folder behind.** Found in the 2026-12-24
  audit. `isolate` makes a folder and then asks git for a worktree in it; when git refused, the folder
  stayed. **Fix:** it is removed before the error leaves. Test:
  `test/integration/paths-verbatim.test.ts`.

- **D63 ⚠ [ci] On Bun 1.5 a run could exit in the middle, its lock and worktree left behind.** Found by
  the 2026-12-24 pull request's own CI, which had moved to Bun 1.5.0 unannounced. A runtime ends a
  process once nothing is scheduled in it, and a worker's wait may be only a promise: a runner written
  in-process holds no handle, so the run exited with code 13 before its signal handler or its settle
  could run. **Fix:** `main.ts` keeps the process alive until the verb answers. `packageManager` in
  `package.json` pins the Bun that CI installs. Test: `test/e2e/nothing-is-lost.test.ts` (red on Bun
  1.5 before the fix).
- **D64 ⚠ [audit] A flag the verb never reads was accepted and dropped.** `pleach land --fresh`,
  `pleach run --sinks a` without `--land`, a second plan path: each ran as if it had not been typed, so
  the operator believed in a control that was not on. **Fix:** every flag in `faces/flags.ts` names the
  verbs that read it, and any other verb refuses it (exit 2), naming the ones that do. A landing control
  on a run that does not land, `--sinks` beside `--only`, and a word the verb has no place for are
  refused too. Test: `test/e2e/cli.test.ts`.
- **D65 ⚠ [audit] A halt never reached the gate that was running.** `pleach stop --now` and Ctrl-C ended
  a worker's wait, and a `setup`, `smoke` or phase test already running went on to its own end, up to the
  whole attempt timeout; its red was then retried. Killing it without asking why would have been worse: a
  killed test in a red phase reads as the failing test the phase must prove. **Fix:** the run's signal
  goes to every gate command, a red under a halted run is the halt's and not the work's
  (`haltedMidCommand`), and the node settles `aborted` with `gate.ran: '<gate>:aborted'`, unretried, the
  gate's half-done writes rewound before its tree is kept. Tests: `test/loop/abort-settles.test.ts`,
  `test/e2e/teardown.test.ts`.
- **D66 ⚠ [audit] The merges that make a node's tree ran the repository's hooks, and nothing read a
  refusal.** With a `commit-msg` hook that refuses git's own merge message, or a `pre-commit` hook that
  refuses conflict markers, the merge stayed half done: a node with one more dependency could not start
  (`You have not concluded your merge`), and one without had a base that lacked verified work, which the
  gates then read as the builder's. **Fix:** these merges run no hook, as the quarantine does not (D21):
  a hook gates what the repository publishes, and nothing here is published. A merge that cannot be
  committed is an error. A landing's merges still run every hook. Test:
  `test/integration/isolate-hooks.test.ts`.
- **D67 ⚠ [audit] A landing could not be halted, and could land what a gate wrote.** `pleach land` had
  no teardown, so Ctrl-C left the gate, the stack and the land lock behind; `run --land` swallowed the
  first Ctrl-C and landed all the same. A commit a gate made in the stack was published with it, judged
  by nothing, and a red smoke's writes stayed for its own retry to read. **Fix:** the signal reaches
  every command on the stack and is asked once more before the publish; `landStack` publishes the commit
  it built and no later one; a red smoke's writes are rewound, as a node's have been since issue #131.
  Tests: `test/loop/land-stack-gates.test.ts`, `test/integration/land.test.ts`.
- **D68 ⚠ [audit] A flaky smoke hid every smoke after it.** When a landing's smoke went red and passed on
  its retry, the gate ended there: the smokes listed after it never ran on the composition, and it landed.
  **Fix:** each smoke has one retry of its own, and the pass goes on. Test:
  `test/loop/land-stack-gates.test.ts`.
- **D69 ◦ [issue #183] A marker refusal never said which file.** The run log prints the first line of a
  gate's evidence, and the marker gate put its files on the lines after it. **Fix:** the files share the
  first line. Test: `test/unit/narrate.test.ts`.
- **D70 ◦ [issue #181] A plan of many separate ends landed features nothing calls.** Each node's own
  tests supplied the missing piece, every gate passed, and the assembled program never ran one of them.
  **Fix:** `pleach validate` warns when more than three nodes end a plan, names them and suggests a
  joining node whose smoke runs the program. It stays a warning, because separate work is legitimate;
  three is a dial (`MOST_SEPARATE_ENDS`). Test: `test/unit/validate-sinks.test.ts`.
- **D71 ⚠ [issue #185] A rebuild stood on the stack of the refused landing, and work that had landed
  since conflicted it again.** With several plans landing on one branch the pinned stack is old as soon
  as another plan lands, so the rebuilt node met that work only at its own landing. **Fix:** the branch's
  tip at run time is merged onto the stack before the group's own work, and `land-rebuild` records it as
  `tip`. Tests: `test/loop/land-rebuild.test.ts`, `test/e2e/land-rebuild.test.ts`.
- **D72 ⚠ [issues #86, #87] A resume opened with the wrong count, named no build, and called finished
  work skipped.** The first line said `running 7 node(s)` when two were already verified. A node whose
  close the ledger only implies (a dependent's commit holds it) was worse off: the run reported it
  `closed` as if it had built it, and `pleach status` read it `skipped`, so `pleach wait` exited 1 after
  a run that had succeeded. The receipts named the release, which between two releases says nothing
  about which code ran. **Fix:** `run-start` carries `alreadyVerified`, implied closes included, and
  `pleachVersion` with the commit of the checkout pleach ran from (`1.0.0+a5c7b4f`, `.dirty` when its
  source was edited); the receipts carry the same. Tests: `test/loop/resume-says-what-runs.test.ts`,
  `test/integration/source-build.test.ts`, `test/unit/narrate.test.ts`.
- **D73 ◦ [issue #156] An unknown provider read as the plan's mistake.** The refusal listed the
  providers it knew and never said that no config had been read, which is where the missing one was
  defined. **Fix:** the refusal says which config the list was read from, or that none was and that
  `--config` names one. Test: `test/e2e/casts.test.ts`.
- **D74 ◦ [issue #71] Every worker session on the machine was called `pl-<hex>`.** `umbel ls` lists
  them all, so three conductors at once gave a list nobody could read, and an operator killed two
  sessions of another run. **Fix:** the loop tells the runner which plan and node a worker is for, and
  umbel's sessions are named `pl-<plan>-<node>-<hex>`. A cast (D36) rebuilt the spawn request from
  the four fields it knew, so its workers would have lost the name; it now hands everything else on,
  and a runner written as a class keeps its `reap` behind a cast. Tests: `test/unit/umbel-seam.test.ts`,
  `test/loop/worker-session.test.ts`, `test/unit/cast.test.ts`, `test/integration/config-resolve.test.ts`.
- **D75 ◦ [issue #179] Nothing in pleach let go of a quarantine branch.** After a run was stopped and
  done again with `--fresh`, `quarantine/<id>` held work nobody needed, `pleach clean` said there was
  nothing to clean, and a conductor whose hooks forbid deleting a branch had to leave it to a person.
  **Fix:** `pleach clean --quarantine` removes a branch once a later close of the node has taken its
  place. It asks the receipts, never the branch's age: the tip must be a tree a receipt recorded, and
  every doubt keeps the branch and says why. The repository's hooks run. Tests:
  `test/unit/quarantine.test.ts`, `test/e2e/clean-quarantine.test.ts`.
- **D76 ⚠ [audit] A weekly workflow used GitHub Actions for nothing.** Checked on 2026-12-24 against
  GitHub's terms for Actions (in force from 2026-08-27), after the account's suspension. The CI workflow is
  what they allow: this repository's own tests, under three minutes on each change. `canary.yml` ran on a
  timer, failed every Monday for months because half of it checks out a private repository, and its other
  half repeated what a pull request that moves `UMBEL_REF` tests anyway. **Fix:** `canary.yml` is gone,
  every workflow may only read, stops at 15 minutes, and drops a pull request's older run when a newer one
  starts, and a test refuses a timer. Test: `test/integration/workflows.test.ts`.
- **D77 ⚠ [issue #176] Nodes that passed alone and failed together had no way on but a hand merge.** Five
  nodes built in parallel each passed their smoke; at land the stack failed typecheck, the refusal named
  all five, and a conductor merged them in a scratch tree outside pleach's record. Two causes. The search
  for the culprit ran every sink's smoke on every smaller stack, so a smoke whose own node was absent was
  red and blamed whoever was there. And a red composition, unlike a conflict (D48), left nothing for the
  next run to do. **Fix:** a probe runs only the smokes of the sinks it holds; every culprit is pinned at
  the stack that passes without them, and the next run rebuilds it there by the conflict's own path, told
  the red command and its output; the smokes of the verified work a rebuilt node stands on run after its
  own, as the `composition` gate. A landing, or a re-audit that closes the node, clears the pin. **Not
  done:** the issue also asks that such a worker may edit only files the plan names. That is a plan field,
  so it goes to contract v1.2. Tests: `test/loop/land-gate.test.ts`, `test/loop/land-rebuild.test.ts`,
  `test/e2e/land-composition.test.ts`.
- **D78 ◦ [issue #129] Every later gate ran the same evidence again on the same files.** On quadrat a node
  was built in twenty minutes and sat in gates for over an hour: smoke, audit and land gate each ran an
  84-second check on an unchanged tree. The umbrella's contract says when a gate may read a proof record
  instead (plotplot `contracts/delivery.md`, "What a gate may trust"), and tend2 writes and reads them.
  **Fix:** the smoke's digest is journaled and sealed; the audit is offered it when the smoke took 60
  seconds or more, the contract's threshold; the landing is offered it from a receipt that still hashes to
  its seal and that the landed commit names; verdict and `landed` say what was read. A record is offered
  only to the command that wrote it, alone or with more arguments, so nothing in the plan format changed.
  `pleach audit` offers none: it is run because an answer was missing. Tests:
  `test/unit/proof-record.test.ts`, `test/loop/proof-record.test.ts`,
  `test/integration/proof-record.test.ts` (the real tend2).
- **D79 ◦ [issue #178] Nothing capped the workers of several runs together.** `maxConcurrency` counts one
  run's nodes, so plans running at the same time in one repository multiplied it, on one machine and one
  subscription. **Fix:** worker slots, one pid file each in the git dir that all worktrees share. A node
  takes one before it starts and gives it back once its tree is gone. A run holding none leaves a wait file,
  and a run that holds some takes no more while it is there; without that, the run that frees a slot always
  wins it back. The cap is `maxWorkers` in the config or `--max-workers`, never in the plan: it belongs to
  the machine. `--max-concurrency 1.5` meant 2; both caps now refuse anything but a whole number. Tests:
  `test/integration/worker-slots.test.ts`, `test/loop/worker-slots.test.ts`, `test/e2e/worker-slots.test.ts`,
  `test/unit/flags.test.ts`.
- **D80 ⚠ [review] Two runs could both take over one dead run's lock.** Each read the dead pid, each deleted
  the file, and the second deletion removed the first one's new lock, so two conductors ran one plan (B4's
  own promise). The file was also empty for a moment after it was made, and an empty file read as a dead
  holder. **Fix:** `seams/pid-file.ts`, used by the run lock, the landing lock and the worker slots. A file
  appears with its pid already in it, and a dead one is replaced under a guard, so one taker wins. Test:
  `test/integration/pid-file.test.ts`, six processes racing for one dead holder.

D81 to D88 were found on 2026-12-24 by asking three models to judge twelve old node changes that had passed
every gate (jahala/pleach#173). Each was reproduced on master before it was fixed.

- **D81 ⚠ [review] Kept work was published without the checks that had refused it.** A quarantine is a commit
  made past the repository's hooks. The next attempt, and `pleach audit`, started with it already
  committed, so everything that reads the staged diff saw nothing of it: content a pre-commit hook had
  refused was on `node/<id>` one run later. Scratch files were published the same way, finished work failed
  as "changed nothing", and an attempt that edited nothing lost its claim to the tree. **Fix:** the seam hands
  a snapshot back uncommitted, on the commit it was made from. A red seal stays a commit; hooks ran on it.
  Once an auditor has been in a tree, only what the gates judged is kept. Test:
  `test/integration/kept-work-is-judged.test.ts`.
- **D82 ⚠ [review] Work that had been committed was thrown away.** The quarantine looked for uncommitted files
  alone, so a commit whose branch could not move, and a sealed red phase halted before the next edit, left
  nothing. A tree kept under a suffixed name was never resumed. A quarantine branch that somebody was rebasing
  was moved under them, because `git worktree list` does not show it. **Fix:** kept is everything since the
  base; a failed publish uncommits; the receipt names the branch; `git branch -f` moves it, and refuses by
  itself. Test:
  `test/integration/kept-work-is-judged.test.ts`.
- **D83 ⚠ [review] One BLOCKED.md blocked a node forever.** It was kept with the tree, and the next attempt read
  it as its own. **Fix:** it does not come back with kept work, and one the base commit holds is not an answer. Test:
  `test/integration/kept-work-is-judged.test.ts`.
- **D84 ◦ [review] A handback was missing or was not one.** When a phase's gate failed, the message before it
  was lost. A command node's output was kept as a worker's message. **Fix:** each phase's message is noted as
  the phase ends, and a node with no worker keeps none. Test:
  `test/integration/kept-work-is-judged.test.ts`.
- **D85 ◦ [review] A halted `direct-cli` worker read as a dead provider.** The node went to the fallback
  provider and its tree was thrown away. The run's last line also left halted nodes out. **Fix:** a wait the
  run ended is `aborted`, and the line counts them. Tests: `test/unit/direct-cli-runner.test.ts`,
  `test/unit/narrate.test.ts`.
- **D86 ⚠ [review] Work was taken by its name.** Receipts and branches are filed by node id. A run resumed, and
  `pleach audit` published, another plan's tree of the same name; `land --sinks` landed an unverified branch
  because a node that depends on it was closed; a landing merged wherever a branch pointed at merge time; and
  it landed a close whose audit had changed since. **Fix:** the plan is compared before a tree is used, a
  close that is only implied must be contained in the one that implies it, a landing merges the commit it
  checked, and it reopens what a run would reopen. Test:
  `test/integration/kept-work-is-judged.test.ts`.
- **D87 ⚠ [review] A re-audit closed work its smoke had never judged.** It merged newer dependencies and a newer
  branch tip into the kept tree, and recorded the plan's current smoke as passed. No smoke runs there.
  **Fix:** it judges the tree the build made and nothing newer, and refuses when a dependency was verified
  again or the smoke changed. Test:
  `test/integration/kept-work-is-judged.test.ts`.
- **D88 ◦ [review] `run --land` learned of a land gate that cannot run after building the whole plan.** **Fix:**
  asked first. Test: `test/e2e/land-honestly.test.ts`.
- **D89 ⚠ [review] `run --land` lost the run's summary when the landing was refused, and learned of a mistyped
  sink after the whole build.** Every node could be verified and standard output was empty, so a script
  could not tell that from a crash. A land gate with an open quote ended the landing with no journal line.
  **Fix:** the summary is printed before the refusal; sinks and gates are checked against the plan before
  anything is built; an open quote is refused as a gate that cannot run. Tests:
  `test/e2e/land-honestly.test.ts`, `test/loop/land-gate-command.test.ts`.
- **D90 ⚠ [review] A stop meant for a run that died emptied the next run.** The marker carried no owner, so the
  next run found it, started nothing and reported every node as skipped. **Fix:** the marker holds the pid
  of the run it is for. Test: `test/integration/stop.test.ts`.
- **D91 ◦ [review] After a re-audit, the earlier close's files still stood as the latest.** The findings log and
  the handback under the node's plain name belonged to a close that had been replaced. **Fix:** a re-audit
  drops the plain names; the build's own copies stay. Test:
  `test/integration/kept-work-is-judged.test.ts`.
- **D92 ◦ [review] A phased node's record left out the test its red phase wrote.** The verdict's `filesTouched`
  and the receipt's `stagedFiles` came from the last commit alone. **Fix:** both are read from the verified
  base. Test: `test/integration/kept-work-is-judged.test.ts`.
- **D93 ◦ [review] The secret scan refused two things that are no secret.** A vendor's documented example assigned
  without quotes, and a name such as one that starts with `task_test_`, which holds Stripe's prefix.
  **Fix:** `NAME=` is no part of the credential, and that prefix must start a word. Tests:
  `test/unit/hygiene-allowlist.test.ts`, `test/unit/hygiene.test.ts`.
- **D94 ◦ [review] A resumed worker was told that it started from nothing.** The words for a retry stood above the
  words saying which work the tree already held. **Fix:** only a retry is told of a failed attempt. Test:
  `test/integration/kept-work-is-judged.test.ts`.
- **D95 ⚠ [plotplot lead, 2026-12-25] A spawn that failed could leave its worker running.** umbel starts the
  session first and then waits for it. When the spawn was interrupted, or the status check after it
  failed, the adapter threw without ending the session. The caller held no worker to end, umbel's own `ls`
  does not list an interrupted one, and a retry put a second agent in the same tree. A forgotten test
  worker idled for 100 minutes this way. **Fix:** a failed spawn ends its session by name, and every umbel
  test's teardown ends what is left and fails. The fake workers now print claude's ready line, without
  which each spawn took umbel's full 30 seconds. Tests: `test/unit/umbel-seam.test.ts`,
  `test/integration/umbel-seam.test.ts`.

### Verified-sound (attacks refuted — do not relitigate)

`--detach` fan-out (two detached worktrees at one commit are legal); the closed-add-then-dispose-inside-
the-inflight-promise ordering (single-process); `Promise.race` never sees a rejection (since refuted, D59); the semaphore;
the cross-provider audit blocking worker-forged audit reports; **zero schema drift** (the drift-guard test
mechanically pins `plan.ts` to spec §1 byte-for-byte, `.prefault({})` included).
