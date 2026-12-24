# pleach — Engineering Doctrine

Every agent working in this repo reads this file FIRST and conforms to it. Prompts that spawn agents must
reference this file by path. Deviations require a written reason in the PR description.

## What pleach is

pleach is the **deterministic conductor** for verified agent work. It consumes a `Plan` (a DAG of
nodes), runs each node's work in an **isolated detached git worktree** merged from its dependencies'
verified branches, enforces **gates** (smoke commands, conflict-marker checks, cross-provider audits),
emits typed `Verdict`s to a verification **ledger**, and **publishes a `node/<id>` branch only for
verified work** — so garbage cannot propagate down the DAG. It runs **standalone on git + any agent
runner**; tend (the feature ledger) and umbel (the execution boundary) are the batteries-included
reference adapters, not requirements (see [`docs/adapters.md`](docs/adapters.md)).

```
tend     decides what the garden should bear   (ledger of intent; the verified gate)
pleach   interweaves the branches               (this repo — deterministic loop, no agent judgment)
umbel    holds each grower steady               (spawn/send/wait/read/kill over tmux)
agents   the plants                             (stochastic; claude/codex/gemini/opencode)
git+tmux the soil
```

**The prime invariant: agents produce; code decides.** Every canonical decision — close, verify, merge,
retry, status — is deterministic code. Agent output is *report material* (diffs, messages, audit JSON),
parsed and validated, never interpreted. If you find yourself letting an agent's prose decide a branch
of control flow, stop: that's the exact hole this system exists to close.

Authoritative context (read before substantial work):
- `docs/plan.md` — the build plan and work breakdown.
- `docs/contract/plan-schema.md` — the canonical `@agent-contract/plan` text, v1.1.6 (this repo is its home).
- `docs/ledger.md` — the verified defect ledger this design answers. Every ledger ID maps to a required test.

## Non-negotiables

1. **Test first.** No fix or feature without a failing test that demonstrates the need. Every defect-ledger
   item lands as a RED test before its fix. If you can't write the failing test, you don't understand the
   defect yet.
2. **No stubs, no mocks, no TODOs in committed code.** Test doubles policy is precise — see Testing
   doctrine below. Committed `// TODO` or half-implementations are rejected at review.
3. **S.U.P.E.R.**
   - **S**ide effects at the edge — I/O lives in `seams/` and `faces/`; `core/` computes; `loop/` composes
     seams it was *given*.
   - **U**ncoupled logic — dependencies are parameters. A function's signature is its complete contract.
   - **P**ure & total — `core/` functions are deterministic and handle every input; failure is in the
     return type or a typed throw, never a surprise.
   - **E**xplicit data flow — linear pipelines; no mutation chains; no module-level mutable state.
   - **R**eplaceable by value — any `core/` call can be swapped for its return value.
4. **Throw typed errors, catch at the face.** Discriminated `Error` subclasses in `src/core/errors.ts`;
   `faces/` maps them to exit codes. No `Result<T,E>` library. No bare `new Error` outside `core/errors.ts`.
5. **Single schema source.** `src/core/plan.ts` is the only definition of Plan/Node/Verdict/AuditResult;
   the drift test pins it byte-for-byte to `docs/contract/plan-schema.md`. CLI args and any future faces
   derive from the same zod objects via `z.infer` — never re-declare types by hand.
6. **Smallest reasonable change.** Match surrounding style. No speculative abstraction. No
   backwards-compatibility shims — this is greenfield; there is nothing to be compatible with.
7. **Never `rm`** — use `trash` for interactive deletion. Programmatic cleanup of paths *this code
   created* (worktrees, tmp dirs) uses git's own commands or `fs.rm` on paths we provably own.

## Architecture — strict downward dependencies

```
faces/     cli · flags · help · verbs/*        ← argv, exit codes, stdout and stderr; one file per verb
           config · wiring                     ← builds the seams and adapters a run is given
loop/      run-plan → run-node → worker-turn → run-work    ← one plan, one node, one worker turn
           gates · audit-ladder · settle-node  ← what a node must pass, and how it settles
           land · land-gates · land-diagnosis  ← the composed stack, judged again
           deps                                ← the port interfaces
adapters/  umbel · direct-cli · scripted       ← runners
           git · tend                          ← ledgers
seams/     isolate                             ← git, in parts: worktrees, node trees, commits, history, landing
           exec · lock · journal · receipts · redact · clean
core/      plan · validate · classify · errors ← pure, total: the schema, the rules, the decisions
```

- `core/` imports nothing from the other layers. `seams/` and `adapters/` import `core/`; an `adapters/`
  bridge may also use a `seam/` (e.g. the audited `exec`). `loop/` imports `core/` types and receives seam +
  adapter *instances* as a `Deps` parameter (never imports those modules directly — construction happens in
  `faces/`). `faces/` wires everything.
- **Nothing reaches across layers.** A face never calls git; the loop never spawns a process; a seam
  never makes a scheduling decision.
- The port interfaces (`RunnerSeam`, `IsolateSeam`, `ExecFn`, …) live in `loop/deps.ts`, so `seams/` and
  `adapters/` import them **type-only**; that is the one upward edge. `test/unit/architecture.test.ts`
  enforces these rules and the no-bare-`new Error` rule below (D26).

## Stack

- TypeScript strict (`strict: true`; `exactOptionalPropertyTypes` OFF — it breeds conditional-spread
  noise for zero safety here). ES modules, `.ts` extensions in imports.
- Bun runtime + `bun:test`. Node-compatible source (no Bun-only APIs in `core/`).
- Dependencies: `zod` only, until a need is proven in a PR description. No native modules.
- `biome` for lint/format; `bun run check` = typecheck + lint + test and must be green before any merge.
- Substrate requirements (runtime, not dev): `git ≥ 2.38` always. The default `umbelRunner` additionally
  needs `tmux` and the `umbel` binary on your PATH — but the runner is pluggable. `tend` is optional;
  the bundled `gitLedger` needs neither tmux nor tend.

## The contract

This repo is the **canonical home** of `@agent-contract/plan`, at v1.1.6. The schema text lives in
`docs/contract/plan-schema.md`; `src/core/plan.ts` must match it byte-for-byte inside the fenced block
(drift test enforces; same pattern tend uses). tend and umbel vendor from the doc. Changing the schema =
changing the doc + the source + the drift test in ONE commit, with a version note — and a heads-up
recorded in `docs/contract/CHANGES.md` for the other two repos. Any change to the canonical text —
the seam block included — moves the version line in the doc's title with it: `test/unit/plan-version.test.ts`
guards this by failing when the doc differs from its content at the commit that last changed the version
line, unless the version line changed too. The version is semantic from v1.1.5: a minor or a patch never changes how a
receipt derives, so the receipt fence compares the major only, and `test/unit/receipt.test.ts` pins
`deriveCore` to its major.

## Error taxonomy (the classify ladder — `core/classify.ts`)

| Source | kind | Action |
|---|---|---|
| worker `reason: 'dead'` | `dead` | `onDead:'resume'` + a fallback provider that is not the dead one → dispose + re-isolate + fresh worker **on the fallback** (audit diversity re-checked against it); no usable fallback → settle dead with the attempt unspent (D17), else fail |
| worker `reason: 'timeout'` / exec timeout | `retryable` | retry ≤ `maxAttempts`, **reuse tree, re-prompt with evidence** |
| worker `reason: 'provider-error'` | `retryable` | the provider's or the network's fault, not the work's: re-run **inside the same attempt** after a backoff (`--provider-backoff-ms`, 15 s doubling, five waits; D34), reuse tree, re-prompt with the provider's text; only once the waits are spent does it count as a failed attempt, the verdict naming the cause |
| worker `reason: 'input' \| 'idle'` | `blocked` | kill worker, **quarantine the tree** on `quarantine/<id>` (D11 — unfinished is not wrong); Verdict `status:'blocked'`, prompt text in `blockedReason`; no auto-retry — fix the permission mode / allowlist and re-run |
| smoke / command non-zero, marker-gate hit | `retryable` | retry ≤ `maxAttempts`, reuse tree, evidence in re-prompt |
| a gate that cannot run: the no-shell guard's `-1` or the exec seam's `127` (`GateCannotRunError`, `gateFault`) | `terminal` | settle on that attempt — no flaky retry, no re-prompt; `gate.ran` names the command, the verdict's `detail` names the plan or the environment (D19) |
| audit returned fail verdicts | `retryable` | re-prompt the *builder* with the audit `reasons[]` |
| `AuditParseError` (bad audit egress) | `reaudit` | re-run **only the audit worker**, bounded separately (default 2) |
| `aborted` / lockfile held / plan invalid | `terminal` | fail fast, no retry |
| worker `reason: 'file' \| 'pattern'` (a wait for something other than the worker's stop) | `terminal` | the builder's wait never asks for them; named so the table is the runner contract's (`contracts/runner.md`, D23) |
| a worker reason the runner contract does not name | `terminal` | journaled `seam-violation` with the runner's text (D23) |
| unknown error | `terminal` | fail loudly — never default-retry what we can't name |

**Retries always carry evidence.** A re-prompt without the failure's evidence (smoke output tail, audit
reasons, conflict-file list) is a bug, not a retry.

## Concurrency & state invariants

- **One conductor per (repo, source):** `O_EXCL` lockfile with pid; refuse to start if live, replace if
  stale. Test it.
- **Single ingester:** all `LedgerSeam` calls flow through one in-process serial queue, even with parallel
  nodes finishing.
- **Commit before emit:** the `node/<id>` branch + SHA exist *before* tend is told `verified`. The
  durable claim is never made without the artifact.
- **Closed-then-dispose ordering:** `closed.set(id, sha)` and `dispose()` both complete inside the node's
  inflight promise — a dependent can never isolate against a still-live worktree.
- **baseRef resolution chain:** `node/<id>` branch → recorded SHA from `readClosed` → typed error
  ("rebuild required"). Never silently fall back to HEAD.
- **Startup reconciliation:** every closed id must resolve to a commit before the loop starts.
- **Defensive copies:** never mutate what a seam returned.
- **One worktree command at a time:** the isolate seam serialises `git worktree` add, remove and list;
  concurrent ones read each other's half-written admin dirs (D27).
- **Trust boundary (declared):** Plans are trusted input. Even so: `exec` is arg-array only (no `sh -c`
  string interpolation anywhere), and `Node.id` charset is schema-enforced.
  **pleach does not sandbox the worker** (SECURITY.md). A worker runs as the operator's user, and a
  worktree is not a wall: through its `.git` pointer a worker reaches the shared git dir (refs, hooks,
  config, `<git-dir>/pleach/`). Isolating the host is the operator's job. What pleach owns is that a
  worker cannot make unjudged work publish as verified, so every channel that could forge a pass is
  checked where it is used:
  - SHAs of refs pleach created are verified before use; never trust a ref a worker could have moved.
  - The audit gate (SEC4): audit commands live outside worker-writable paths or are integrity-checked
    against the staged set before the auditor spawns, and the auditor's prompt treats repository content
    as untrusted data, never instructions.
  - The verified commit (D24): the repository's hooks run on it (D21), but the committed tree must equal
    the staged tree the gates judged, or nothing publishes.

## Testing doctrine

Output must be pristine to pass — no stray logs, no unhandled-rejection noise. Kill hung runners; never
raise a timeout to "fix" a flake — find the race.

- **Unit (`test/unit`)** — `core/` only. Pure in/out. No fs, no git, no processes.
- **Integration (`test/integration`)** — seams against the REAL substrate: real git repos in tmp dirs
  (isolate, lock), real processes (exec), real `umbel` binary driving its **fake worker binaries**
  (the `fake-claude.sh` pattern vendored in `test/fixtures/`), real `tend` in a tmp garden.
- **Loop tests (`test/loop`)** — `runPlan`/`runNode` with **in-memory seam implementations**. These are
  real, complete implementations of the seam interfaces (deterministic worker, in-memory ledger), not
  mocks of behavior under test — the subject is the *loop's* scheduling/retry/close logic. Anything that
  asserts on a seam internal belongs in integration instead.
- **E2E (`test/e2e`)** — `pleach run` as a process, real git + real umbel + fake worker binaries +
  real tend transport. **No mocks. Ever.**
- **Proof runs** — real claude builds and real codex audits against `examples/`, driven by
  `scripts/proof-run.sh`. Burns subscription; run by hand, never in CI.
- **The ledger is the test plan.** Every item in `docs/ledger.md` names the test that holds it, and
  `test/unit/ledger-doc.test.ts` fails when that file is gone. The cases from the bridge spec (fan-out,
  join-conflict, concurrency invariant, commit-on-verified, dead-retry-re-isolates, phase gates, ingester
  derivation) are all required.

## Working norms

- Branches: `feat/<scope>`, `fix/<scope>`. Commits: `type(scope): subject` (match umbel's history style).
  Lead-dev merges after green `bun run check` + a recorded self-audit pass (re-read the diff as a hostile
  reviewer; the audit note goes in the PR/commit body).
- Work in *this* repo lands on `master` via short-lived branches. Work in **umbel** and
  **tend** is PRs only, never direct pushes; cite the ledger/letter item each PR answers.
- CI (GitHub Actions): typecheck + lint + the test suite on ubuntu. A second job builds umbel at a
  pinned commit and runs the suites that drive the real runner (D25). The suites that also need a tend
  module, the tend2 canary (`scripts/canary.sh`) and proof runs are run by hand, on a machine.
- A workflow builds, tests or publishes this repository's own software, on a change or a request and never
  on a timer (D76). GitHub's terms ask for the first, and a timer nobody reads is a burden with no use.
  `test/integration/workflows.test.ts` holds it.
- Docs: decisions → this file or `docs/plan.md` the moment they're made; agent reports →
  `docs/research/`, which is gitignored and stays local.
- No `console.log` in committed code. The journal seam is the only runtime narrator; stderr only —
  stdout belongs to the face's structured output.

## Agent protocol (for the lead dev spawning subagents)

- Every implementation prompt includes: this file's path, the exact files to touch, the ledger/test IDs
  in scope, and acceptance criteria (`bun run check` green + which RED tests flip).
- Parallelize only across files/modules that don't import each other; one writer per file per wave.
- Agents report: what changed, what's RED→GREEN, what they did NOT do, any doctrine deviation + reason.
- Review of agent output is the lead's job and happens against the diff, not the report.
