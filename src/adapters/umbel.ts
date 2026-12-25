import { WorkerSeamError, WorkerSpawnError } from '../core/errors.ts';
import type { ExecFn, RunnerSeam, Worker, WorkerJob, WorkerResult } from '../loop/deps.ts';
import { exec as defaultExec } from '../seams/exec.ts';

// ── createUmbelSeam ──────────────────────────────────────────────────────────
//
// Drives the umbel binary over ExecFn. Each verb is an arg-array invocation;
// ExecFn never rejects (spawn failure → exitCode 127).
//
// Per-worker sinceMtime threads send→wait correctly (race-free stop detection).

export interface UmbelSeamOpts {
  bin: string;
  // Process-level env for every umbel invocation (UMBEL_STATE etc.).
  env?: Record<string, string>;
  // Extra env vars passed as --env KEY=VAL to umbel spawn — reach the worker.
  // Use for FAKE_CLAUDE_* in tests; production typically leaves this empty.
  workerEnv?: Record<string, string>;
  // Tool allowlist for spawned workers. Claude-only (umbel rejects it for other
  // providers by design). A curated allowlist CANNOT cover MCP tools, so it is
  // not enough to keep an autonomous worker from blocking — see permissionMode.
  allowedTools?: string;
  // Permission/approval mode for workers (e.g. 'bypassPermissions'). The real fix
  // for unattended workers: a curated allowedTools list can't enumerate the MCP
  // tools the environment injects, so the worker blocks on the first prompt. The
  // conductor's safety is external (disposable worktree + cross-provider audit
  // + gates), so bypassing in-worker prompts is correct here. Rides claude (any
  // mode) AND codex ('bypassPermissions' → umbel maps it to codex's
  // --dangerously-bypass-approvals-and-sandbox so an unattended auditor doesn't
  // block on codex's approval prompt). Suppressed for other providers, which
  // umbel rejects. umbel is the enforcing guardrail, not the seam.
  permissionMode?: string;
}

// The concrete return type is structurally compatible with RunnerSeam; the
// inferred type exposes the extra __name field on workers for test access.
export function createUmbelSeam(exec: ExecFn, opts: UmbelSeamOpts) {
  const {
    bin,
    env: seamEnv = {},
    workerEnv: seamWorkerEnv = {},
    allowedTools,
    permissionMode,
  } = opts;

  // Merge seam-level env into every exec call.
  function mergeEnv(extra?: Record<string, string>): Record<string, string> {
    return extra !== undefined ? { ...seamEnv, ...extra } : { ...seamEnv };
  }

  // ── spawnWorker ─────────────────────────────────────────────────────────────

  async function spawnWorker(spec: {
    provider?: string;
    model?: string;
    cwd: string;
    env?: Record<string, string>;
    job?: WorkerJob;
  }): Promise<Worker & { __name: string }> {
    const name = sessionName(spec.job, randomHex(8));

    // Unattended is the default posture (owner ruling, decker run 4): a fleet
    // worker must never be interactively prompted — the needs-a-human lane is
    // for refusals and human checks, not consent clicks. umbel maps the flag
    // to per-provider no-prompt equivalents and FAILS FAST at spawn for a
    // provider that cannot comply (its #57). An umbel too old to know the
    // flag refuses the spawn loudly — the substrate floor is documented.
    const argv: string[] = [bin, 'spawn', '--name', name, '--cwd', spec.cwd, '--unattended'];
    if (spec.provider !== undefined) argv.push('--provider', spec.provider);
    if (spec.model !== undefined) argv.push('--model', spec.model);
    const provider = spec.provider ?? 'claude';
    if (allowedTools !== undefined && provider === 'claude') {
      argv.push('--allowed-tools', allowedTools);
    }
    // permissionMode rides claude (any mode) AND codex ('bypassPermissions' →
    // codex's --dangerously-bypass-approvals-and-sandbox). umbel validates and
    // rejects per-provider; suppressing it elsewhere (gemini) avoids a spawn umbel
    // would reject.
    if (permissionMode !== undefined && (provider === 'claude' || provider === 'codex')) {
      argv.push('--permission-mode', permissionMode);
    }
    // Pass per-worker env vars as --env KEY (bare name) with the value in the
    // spawn process's own env (issue #126): never KEY=VALUE on the command line,
    // where `ps` shows it. umbel reads the bare-name form and forwards KEY from
    // its own environment to the worker. A cast's spec.env joins seamWorkerEnv
    // the same way, the cast's value winning on a key collision.
    const workerEnv: Record<string, string> = { ...seamWorkerEnv, ...(spec.env ?? {}) };
    for (const key of Object.keys(workerEnv)) {
      argv.push('--env', key);
    }

    const worker = createWorker(name, spec.cwd);
    // A failed spawn may still have started a session, and the caller gets no
    // worker to end it with. A retry would then put a second agent in a tree
    // the first is still editing (D95). The spawn's own failure is what the
    // caller must hear, so a kill that breaks too says nothing.
    const failSpawn = async (message: string, exitCode: number): Promise<never> => {
      await worker.kill().catch(() => undefined);
      throw new WorkerSpawnError(message, exitCode);
    };

    const result = await exec(argv, { cwd: spec.cwd, env: mergeEnv(workerEnv) });

    if (result.exitCode !== 0) {
      return failSpawn(
        `umbel spawn exited ${result.exitCode}: ${result.output.trim()}`,
        result.exitCode,
      );
    }

    // stdout: "spawned: <name>\n" — verify the name appears
    if (!result.output.includes(name)) {
      return failSpawn(
        `umbel spawn succeeded but name not found in output: ${result.output.trim()}`,
        result.exitCode,
      );
    }

    // Post-spawn existence probe (decker finding). umbel ≥ its #55 fix
    // verifies the session itself before exiting 0 — but that guarantee is
    // point-in-time and version-dependent: an older umbel on PATH never
    // checks (`tmux new-session -d` exits 0 once the server ACCEPTS the
    // command — nothing lied, nobody checked), and a worker can die between
    // spawn's return and our first send. The probe covers both: fail here as
    // a spawn error, not hours later as a wait-timeout.
    const probe = await exec([bin, 'status', name], { cwd: spec.cwd, env: mergeEnv() });
    if (probe.exitCode !== 0) {
      return failSpawn(
        `umbel spawn reported success but session ${name} does not exist — ` +
          `is a tmux server running for this user? (${probe.output.trim()})`,
        probe.exitCode,
      );
    }

    return worker;
  }

  // ── createWorker ─────────────────────────────────────────────────────────────

  function createWorker(name: string, cwd: string): Worker & { __name: string } {
    // sinceMtime captured from send --json; threaded into the next wait call.
    let sinceMtime: number | undefined;

    // ── send ──────────────────────────────────────────────────────────────────

    async function send(text: string): Promise<void> {
      const result = await exec([bin, 'send', '--json', name, text], { cwd, env: mergeEnv() });

      if (result.exitCode !== 0) {
        throw new WorkerSeamError(`send exited ${result.exitCode}: ${result.output.trim()}`);
      }

      // stdout: {"sinceMtime": N}\n
      let parsed: unknown;
      try {
        parsed = JSON.parse(result.output.trim());
      } catch {
        throw new WorkerSeamError(
          `send --json produced unparseable output: ${result.output.trim()}`,
        );
      }

      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        typeof (parsed as Record<string, unknown>).sinceMtime !== 'number'
      ) {
        throw new WorkerSeamError(`send --json missing sinceMtime field: ${result.output.trim()}`);
      }

      sinceMtime = (parsed as { sinceMtime: number }).sinceMtime;
    }

    // ── wait ──────────────────────────────────────────────────────────────────

    async function wait(waitOpts?: {
      timeoutMs?: number;
      signal?: AbortSignal;
      idleMs?: number;
    }): Promise<WorkerResult> {
      const argv: string[] = [bin, 'wait', '--json'];

      if (sinceMtime !== undefined) {
        argv.push('--since', String(sinceMtime));
      }

      if (waitOpts?.timeoutMs !== undefined) {
        argv.push('--timeout', `${waitOpts.timeoutMs}ms`);
      }

      // The conductor's idle policy (D16). umbel ends a quiet wait with
      // `{"reason":"idle"}` — which already maps to blocked — but only when it
      // is asked to watch; unasked, a wedged worker rides the attempt clock.
      // The number is never invented here: no idleMs, no flag.
      if (waitOpts?.idleMs !== undefined) {
        argv.push('--idle-timeout', `${waitOpts.idleMs}ms`);
      }

      argv.push(name);

      // Give exec headroom beyond umbel's own timeout so ExecFn doesn't race.
      const execTimeout =
        waitOpts?.timeoutMs !== undefined ? waitOpts.timeoutMs + 10_000 : undefined;

      const result = await exec(argv, {
        cwd,
        env: mergeEnv(),
        timeoutMs: execTimeout,
        // Abort interrupts the WAIT only (D12) — teardown commands (kill,
        // dispose) must never ride the signal that triggered them.
        ...(waitOpts?.signal !== undefined ? { signal: waitOpts.signal } : {}),
      });

      // The run's own signal fired: the exec seam SIGKILLed `umbel wait`, so the
      // non-zero exit below reports our teardown, not the worker. This adapter is
      // the only layer that knows its signal fired — it answers `aborted` so the
      // loop hands the tree back instead of reading a stop as a seam failure
      // (ledger D16). Nothing is gathered: read/actions/diff would ride the
      // process tree we just killed. sinceMtime is left as the send set it — no
      // stop was consumed, so a later wait must keep that baseline.
      if (waitOpts?.signal?.aborted === true) {
        return gatherWorkerResult(name, cwd, 'aborted', undefined);
      }

      // stdout: {"reason": "...", "message"?: "..."}\n — printed whatever the
      // exit code (contracts/runner.md, "A non-zero exit with a reason is a
      // result"): 122 provider-error, 123 idle, 124 timeout, 125 dead and 126
      // input exit non-zero and still name their reason. The exit code only
      // matters when no reason parses (ledger D23). stdout alone is parsed so
      // a warning on stderr cannot hide the reason; errors quote both streams.
      let parsed: unknown;
      try {
        parsed = JSON.parse(result.stdout.trim());
      } catch {
        parsed = undefined;
      }

      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        typeof (parsed as Record<string, unknown>).reason !== 'string'
      ) {
        if (result.exitCode !== 0) {
          throw new WorkerSeamError(`wait exited ${result.exitCode}: ${result.output.trim()}`);
        }
        throw new WorkerSeamError(
          parsed === undefined
            ? `wait --json produced unparseable output: ${result.output.trim()}`
            : `wait --json missing reason field: ${result.output.trim()}`,
        );
      }

      const waitJson = parsed as { reason: string; message?: string };
      const reason = waitJson.reason as WorkerResult['reason'];

      // After consuming a stop, mark "now" as the new baseline so a subsequent
      // wait without a new send won't immediately re-trigger on the same stop
      // event (mtime > sinceMtime would be satisfied by the existing stop file).
      // A new send overwrites sinceMtime with the pre-send snapshot.
      sinceMtime = reason === 'stop' ? Date.now() : undefined;

      return gatherWorkerResult(name, cwd, reason, waitJson.message);
    }

    // ── kill ──────────────────────────────────────────────────────────────────

    async function kill(): Promise<void> {
      // Tolerate non-zero — already dead is fine (ledger: kill semantics).
      await exec([bin, 'kill', name], { cwd, env: mergeEnv(), timeoutMs: 10_000 });
    }

    return { send, wait, kill, session: name, __name: name };
  }

  // ── gatherWorkerResult ────────────────────────────────────────────────────
  //
  // Assembles WorkerResult from the wait reason + subsidiary umbel verbs.
  // Only 'stop' warrants the read/actions/diff roundtrips.

  async function gatherWorkerResult(
    name: string,
    cwd: string,
    reason: WorkerResult['reason'],
    message: string | undefined,
  ): Promise<WorkerResult> {
    // Every non-stop reason carries what the runner observed (contracts/runner.md)
    // — a blocking prompt, an idle stall, a provider error, a timeout, a death —
    // and nothing is read or diffed.
    if (reason !== 'stop') {
      return { reason, finalMessage: '', filesTouched: [], message, telemetry: {} };
    }

    // ── stop: read + actions + diff ──────────────────────────────────────────

    // umbel read — last assistant message, untruncated (ledger C4).
    const readResult = await exec([bin, 'read', name], {
      cwd,
      env: mergeEnv(),
      timeoutMs: 30_000,
    });
    const finalMessage = readResult.exitCode === 0 ? readResult.output.trim() : '';
    // A failed read is not an empty message (issue #109): the worker may have
    // spoken and umbel could not hand the transcript back. The exit code and
    // the tail of umbel's own output are carried so the loop can journal the
    // failure and keep a handback that says so — the message is never invented
    // and nothing else stands in for it.
    const readFailure =
      readResult.exitCode === 0
        ? undefined
        : { exitCode: readResult.exitCode, outputTail: readOutputTail(readResult.output) };

    // umbel actions --json — the raw ActionManifest (toolsUsed, files*, errors,
    // finalMessage, turnCount). Unparseable/failed → actions = undefined.
    const actionsResult = await exec([bin, 'actions', '--json', name], {
      cwd,
      env: mergeEnv(),
      timeoutMs: 30_000,
    });
    let actions: unknown;
    if (actionsResult.exitCode === 0) {
      try {
        actions = JSON.parse(actionsResult.output.trim());
      } catch {
        actions = undefined;
      }
    }

    // umbel diff — unified text; include when exit 0, else undefined.
    const diffResult = await exec([bin, 'diff', name], {
      cwd,
      env: mergeEnv(),
      timeoutMs: 30_000,
    });
    const diff =
      diffResult.exitCode === 0 && diffResult.output.trim().length > 0
        ? diffResult.output.trim()
        : undefined;

    // filesTouched: dedup(filesEdited ∪ filesWritten) from the manifest.
    const filesTouched = extractFilesTouched(actions);

    return {
      reason,
      finalMessage,
      actions,
      diff,
      filesTouched,
      ...(readFailure !== undefined ? { readFailure } : {}),
      telemetry: {},
    };
  }

  // ── reap ──────────────────────────────────────────────────────────────────
  //
  // Reap a session this runner spawned (issue #115): `pleach clean` names the
  // sessions the journal proves pleach spawned, and this is how umbel ends them.
  // A `status` that does not answer is a session umbel never knew or forgot.
  // A dead session keeps its record (status answers with `alive: false`), and
  // the kill clears that record from `umbel ls` too; only a session umbel
  // reported alive counts as killed. Non-zero kill is tolerated — the session
  // may have died between the two. umbel finds sessions by name in its state
  // root, so no cwd matters here.

  async function reap(session: string): Promise<'killed' | 'gone'> {
    const status = await exec([bin, 'status', '--json', session], {
      cwd: process.cwd(),
      env: mergeEnv(),
    });
    if (status.exitCode !== 0) return 'gone';
    const alive = reportedAlive(status.output);
    await exec([bin, 'kill', session], { cwd: process.cwd(), env: mergeEnv(), timeoutMs: 10_000 });
    return alive ? 'killed' : 'gone';
  }

  return { spawnWorker, reap, providers: UMBEL_PROVIDERS };
}

// ── helpers ──────────────────────────────────────────────────────────────────

// The provider names umbel can spawn (issue #146) — what validatePlan refuses a
// plan's typos against.
const UMBEL_PROVIDERS = ['claude', 'codex', 'gemini', 'opencode', 'agy'] as const;

// `pl-<plan>-<node>-<random>`: `umbel ls` shows every conductor's workers on the
// machine, so the name says whose each one is (D74). umbel takes at most 63
// characters of [a-z0-9-], so each half has its own share.
const PLAN_SHARE = 22;
const NODE_SHARE = 28;

function sessionName(job: WorkerJob | undefined, random: string): string {
  const file = job?.source.split('/').at(-1) ?? '';
  const plan = slug(file.split('.')[0] ?? '', PLAN_SHARE);
  const node = slug(job?.node ?? '', NODE_SHARE);
  return ['pl', plan, node, random].filter((part) => part !== '').join('-');
}

function slug(text: string, most: number): string {
  const dashed = text.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  return dashed.replace(/^-/, '').slice(0, most).replace(/-$/, '');
}

// The cap on the output tail a failed `umbel read` hands back (issue #109):
// the journal and the kept handback carry it, and journal command output is
// capped (ENGINEERING.md). Matches the 2000-char gate/output tails elsewhere.
const READ_OUTPUT_TAIL = 2000;

function readOutputTail(output: string): string {
  return output.slice(-READ_OUTPUT_TAIL);
}

// `umbel status --json <name>` prints a one-element array; `alive` is its
// liveness. Anything else (unparseable, no `alive` field) is read as alive, so
// a session umbel still answers for is never reported gone on a guess.
function reportedAlive(output: string): boolean {
  try {
    const parsed: unknown = JSON.parse(output);
    const first = Array.isArray(parsed) ? (parsed[0] as unknown) : undefined;
    if (typeof first === 'object' && first !== null && 'alive' in first) {
      return (first as { alive: unknown }).alive !== false;
    }
  } catch {
    // fall through: unreadable status is treated as alive
  }
  return true;
}

function randomHex(nibbles: number): string {
  // nibbles = number of hex chars (each byte = 2 hex chars)
  const bytes = Math.ceil(nibbles / 2);
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, nibbles);
}

function extractFilesTouched(actions: unknown): string[] {
  if (typeof actions !== 'object' || actions === null) return [];
  const a = actions as Record<string, unknown>;
  const edited = Array.isArray(a.filesEdited)
    ? (a.filesEdited as unknown[]).filter((x): x is string => typeof x === 'string')
    : [];
  const written = Array.isArray(a.filesWritten)
    ? (a.filesWritten as unknown[]).filter((x): x is string => typeof x === 'string')
    : [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const f of [...edited, ...written]) {
    if (!seen.has(f)) {
      seen.add(f);
      result.push(f);
    }
  }
  return result;
}

// Public adapter factory for pleach.config.ts — wires the default audited exec.
export function umbelRunner(opts: UmbelSeamOpts): RunnerSeam {
  return createUmbelSeam(defaultExec, opts);
}
