/**
 * Integration tests for src/seams/umbel.ts
 *
 * Drives the REAL umbel binary with vendored fake-claude.sh.
 * No mocks — real tmux, real umbel state, real fake worker.
 *
 * Skip the suite when the binary is absent (loud skip).
 *
 * Env contract for fake-claude.sh (learned from umbel/test/integration/spawn.test.ts):
 *   UMBEL_STATE           — umbel state root (set in exec process env)
 *   UMBEL_CLAUDE_BIN      — injected by umbel when launching; read from umbel process env
 *   FAKE_CLAUDE_JSONL_DIR — where fake-claude writes its .jsonl (worker env via --env)
 *   FAKE_CLAUDE_HOOK      — stop.sh path derived from UMBEL_STATE (worker env via --env)
 *   FAKE_CLAUDE_DELAY     — ms to sleep before responding; explicitly set to 0 to
 *                           prevent tmux global env pollution from prior runs
 *
 * CAUTION: if FAKE_CLAUDE_DELAY is set in the tmux global environment from a prior
 * agent run, umbel spawn.ts will inherit it and pass it to the worker, causing all
 * waits to time out. The workerEnv explicitly sets FAKE_CLAUDE_DELAY=0 to override.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { access, appendFile, mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { createUmbelSeam } from '../../src/adapters/umbel.ts';
import { createUmbelSeam as makeUmbel } from '../../src/adapters/umbel.ts';
import { WorkerSpawnError } from '../../src/core/errors.ts';
import type { ExecFn, ExecResult } from '../../src/loop/deps.ts';
import { exec } from '../../src/seams/exec.ts';
import { createRepo } from '../support/git-repo.ts';
import { closeUmbelState } from '../support/umbel-state.ts';

// ── binary resolution ────────────────────────────────────────────────────────

const UMBEL_BIN = process.env.PLEACH_UMBEL_BIN ?? Bun.which('umbel') ?? '';

const FAKE_CLAUDE = join(import.meta.dir, '../fixtures/fake-claude.sh');

async function binExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

const binPresent = await binExists(UMBEL_BIN);

// ── test-run isolation ───────────────────────────────────────────────────────

const RUN_ID = randomBytes(3).toString('hex');

let stateDir = '';
let jsonlDir = '';

async function setupState(): Promise<void> {
  stateDir = await mkdtemp(join(tmpdir(), 'pleach-umbel-test-'));
  jsonlDir = join(stateDir, 'fake-jsonl');
  await mkdir(jsonlDir, { recursive: true });
}

async function teardownState(): Promise<void> {
  if (stateDir) {
    const closing = stateDir;
    stateDir = '';
    jsonlDir = '';
    await closeUmbelState(UMBEL_BIN, closing);
  }
}

// ── seam factory ─────────────────────────────────────────────────────────────
//
// env:       process-level for every umbel invocation (UMBEL_STATE, UMBEL_CLAUDE_BIN)
// workerEnv: forwarded as --env KEY=VAL to umbel spawn → reaches the worker process

type Seam = ReturnType<typeof createUmbelSeam>;

function makeSeam(
  extra: { allowedTools?: string; permissionMode?: string } = {},
  delayMs = 0,
): Seam {
  return makeUmbel(exec, {
    ...extra,
    bin: UMBEL_BIN,
    env: {
      UMBEL_STATE: stateDir,
      UMBEL_CLAUDE_BIN: FAKE_CLAUDE,
    },
    workerEnv: {
      FAKE_CLAUDE_JSONL_DIR: jsonlDir,
      // FAKE_CLAUDE_HOOK: umbel installs stop.sh at this path
      FAKE_CLAUDE_HOOK: join(stateDir, 'hooks', 'stop.sh'),
      // Explicitly 0 — overrides any FAKE_CLAUDE_DELAY left in tmux global env
      // by a prior test run (umbel spawn.ts copies the full process.env to the
      // worker, which inherits tmux global env if the shell was opened from tmux).
      FAKE_CLAUDE_DELAY: String(delayMs),
    },
  });
}

// The fake worker writes its own pid. It is the one handle that does not depend
// on how umbel names its tmux sockets (D25).
async function workerPid(dir: string, name: string): Promise<number> {
  const pidFile = join(dir, `${name}.pid`);
  for (let attempt = 0; attempt < 50; attempt++) {
    const pid = Number.parseInt(await readFile(pidFile, 'utf8').catch(() => ''), 10);
    if (Number.isFinite(pid)) return pid;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`fake-claude never wrote a pid file at ${pidFile}`);
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function endsSoon(pid: number): Promise<boolean> {
  for (let attempt = 0; attempt < 50 && isRunning(pid); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return !isRunning(pid);
}

// ── suite ────────────────────────────────────────────────────────────────────

describe.skipIf(!binPresent)('umbel seam integration', () => {
  beforeAll(setupState);
  afterAll(teardownState);

  void RUN_ID; // consumed implicitly via session name uniqueness per test

  // issue #115 — any session a test spawns must not outlive it: clean reaps
  // sessions, and a test's own spawns are reaped here so none leak into tmux.
  const spawnedForCleanup: Array<Awaited<ReturnType<Seam['spawnWorker']>>> = [];
  afterEach(async () => {
    for (const worker of spawnedForCleanup) {
      await worker.kill().catch(() => undefined);
    }
    spawnedForCleanup.length = 0;
  });

  // issue #115 — `pleach clean` reaps a session the journal proves this runner
  // spawned: spawn a real session through the adapter, write the journal line,
  // run clean against the real CLI, and assert `umbel ls` no longer lists the
  // session.
  test('clean reaps a session the journal names', async () => {
    const { path: repo, cleanup } = await createRepo();
    try {
      const seam = makeSeam();
      const worker = await seam.spawnWorker({ cwd: repo });
      spawnedForCleanup.push(worker);
      const session = worker.__name;
      // A second session that died before clean ran: umbel keeps its record
      // (status answers, alive false), so clean must call it gone, not killed.
      const dead = await seam.spawnWorker({ cwd: repo });
      spawnedForCleanup.push(dead);
      await dead.kill();

      // The journal names both spawns with no kill — exactly what a crash leaves.
      const journalDir = join(repo, '.git', 'pleach');
      await mkdir(journalDir, { recursive: true });
      await appendFile(
        join(journalDir, 'journal.jsonl'),
        `${JSON.stringify({ event: 'worker-spawned', node: 'n', session })}\n` +
          `${JSON.stringify({ event: 'worker-spawned', node: 'm', session: dead.__name })}\n`,
      );

      const proc = Bun.spawn(
        ['bun', join(import.meta.dir, '../../src/main.ts'), 'clean', '--repo-root', repo],
        {
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
          env: { ...process.env, PLEACH_UMBEL_BIN: UMBEL_BIN, UMBEL_STATE: stateDir },
        },
      );
      const [stdout, , code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);

      expect(code).toBe(0);
      expect(stdout).toContain(`killed worker session ${session} (n)`);
      expect(stdout).toContain(`worker session ${dead.__name} already gone (m)`);

      // The session is no longer alive. Asked through `status --json`, because
      // whether `umbel ls` lists dead sessions differs between umbel versions.
      const status = await exec([UMBEL_BIN, 'status', '--json', session], {
        cwd: repo,
        env: { UMBEL_STATE: stateDir },
      });
      if (status.exitCode === 0) {
        const [record] = JSON.parse(status.output) as Array<{ alive?: boolean }>;
        expect(record?.alive).toBe(false);
      }
    } finally {
      await cleanup();
    }
  }, 60_000);

  // ledger: D2 — happy path: spawn → send → wait → stop, non-empty finalMessage,
  // filesTouched array → kill
  test('happy path: spawn → send → wait(stop) → kill', async () => {
    // allowedTools + permissionMode ride the spawn for claude workers — the
    // real umbel binary validates both flag paths end-to-end. permissionMode
    // bypassPermissions is what actually keeps an autonomous worker from
    // blocking (a curated allowlist can't cover MCP tools).
    const seam = makeSeam({
      allowedTools: 'Read,Write,Edit,Bash',
      permissionMode: 'bypassPermissions',
    });
    let worker: Awaited<ReturnType<Seam['spawnWorker']>> | undefined;
    try {
      worker = await seam.spawnWorker({ cwd: '/tmp' });

      await worker.send('hello from pleach');
      const result = await worker.wait({ timeoutMs: 30_000 });

      expect(result.reason).toBe('stop');
      expect(result.finalMessage.length).toBeGreaterThan(0);
      expect(result.finalMessage).toContain('hello from pleach');
      expect(Array.isArray(result.filesTouched)).toBe(true);
      expect(result.telemetry).toBeDefined();
      // actions --json: the manifest arrives parsed, not as undefined text
      const manifest = result.actions as Record<string, unknown>;
      expect(manifest).toBeDefined();
      expect(typeof manifest.turnCount).toBe('number');
      expect(String(manifest.finalMessage)).toContain('hello from pleach');
    } finally {
      await worker?.kill();
    }
  }, 60_000);

  // ledger: D2 — two-turn happy path: second send/wait reaches turn 2 content.
  // This test confirms the binary-level flow works but does NOT discriminate the
  // sinceMtime threading invariant (fake-claude is deterministic regardless of
  // --since). The unit-level spy test below owns that invariant.
  test('happy-path two-turn flow', async () => {
    const seam = makeSeam();
    let worker: Awaited<ReturnType<Seam['spawnWorker']>> | undefined;
    try {
      worker = await seam.spawnWorker({ cwd: '/tmp' });

      await worker.send('turn one');
      const r1 = await worker.wait({ timeoutMs: 30_000 });
      expect(r1.reason).toBe('stop');
      expect(r1.finalMessage).toContain('turn one');

      await worker.send('turn two');
      const r2 = await worker.wait({ timeoutMs: 30_000 });
      expect(r2.reason).toBe('stop');
      expect(r2.finalMessage).toContain('turn two');
    } finally {
      await worker?.kill();
    }
  }, 90_000);

  // ledger: D2 — timeout: second wait without send returns reason timeout.
  // After the first stop, sinceMtime is set to Date.now(). A second wait with
  // no new send uses that future-ish baseline — the existing stop file's mtime
  // is less than "now", so the condition never triggers → timeout.
  test('timeout: second wait without send returns reason timeout', async () => {
    const seam = makeSeam();
    let worker: Awaited<ReturnType<Seam['spawnWorker']>> | undefined;
    try {
      worker = await seam.spawnWorker({ cwd: '/tmp' });

      await worker.send('hello');
      const r1 = await worker.wait({ timeoutMs: 30_000 });
      expect(r1.reason).toBe('stop');

      // No second send — wait again with a short timeout.
      const r2 = await worker.wait({ timeoutMs: 2_000 });
      expect(r2.reason).toBe('timeout');
      expect(r2.finalMessage).toBe('');
    } finally {
      await worker?.kill();
    }
  }, 60_000);

  // ledger: D2 — dead: spawn, kill the worker process out of band, wait → reason dead.
  test('dead: killing the worker out of band returns reason dead', async () => {
    const seam = makeSeam({}, 20_000);
    let worker: Awaited<ReturnType<Seam['spawnWorker']>> | undefined;
    try {
      worker = await seam.spawnWorker({ cwd: '/tmp' });
      const name = worker.__name;

      const pid = await workerPid(jsonlDir, name);

      // The worker sleeps before it answers, so the kill always lands first.
      await worker.send('a prompt');
      process.kill(pid, 'SIGKILL');

      const result = await worker.wait({ timeoutMs: 30_000 });
      expect(result.reason).toBe('dead');
      expect(result.finalMessage).toBe('');
    } finally {
      // already dead — tolerate non-zero
      await worker?.kill().catch(() => undefined);
    }
  }, 60_000);

  // ledger: D95 — an interrupted `umbel spawn` leaves its worker running, and
  // umbel's `ls` and `status` do not know it. The adapter ends it by name.
  test('an interrupted spawn leaves no worker running', async () => {
    let name = '';
    let pid = 0;
    const interrupting: ExecFn = async (argv, opts) => {
      if (argv[1] !== 'spawn') return exec(argv, opts);
      name = argv[argv.indexOf('--name') + 1] ?? '';
      const stop = new AbortController();
      const spawning = exec(argv, { ...opts, signal: stop.signal });
      pid = await workerPid(jsonlDir, name).finally(() => stop.abort());
      return spawning;
    };
    const seam = makeUmbel(interrupting, {
      bin: UMBEL_BIN,
      env: { UMBEL_STATE: stateDir, UMBEL_CLAUDE_BIN: FAKE_CLAUDE },
      workerEnv: { FAKE_CLAUDE_JSONL_DIR: jsonlDir, FAKE_CLAUDE_NOT_READY: '1' },
    });

    await expect(seam.spawnWorker({ cwd: '/tmp' })).rejects.toBeInstanceOf(WorkerSpawnError);

    expect(pid).toBeGreaterThan(1);
    expect(await endsSoon(pid)).toBe(true);
  }, 60_000);

  // ledger: D95 — the teardown every umbel test uses: a worker a test forgot is
  // ended, and the test hears of it. A folder removed first left workers running
  // with nobody able to name them.
  test('closing the state ends a forgotten worker and fails', async () => {
    const forgotten = await mkdtemp(join(tmpdir(), 'pleach-umbel-forgotten-'));
    const fakeJsonl = join(forgotten, 'fake-jsonl');
    await mkdir(fakeJsonl);
    const seam = makeUmbel(exec, {
      bin: UMBEL_BIN,
      env: { UMBEL_STATE: forgotten, UMBEL_CLAUDE_BIN: FAKE_CLAUDE },
      workerEnv: { FAKE_CLAUDE_JSONL_DIR: fakeJsonl },
    });
    const worker = await seam.spawnWorker({ cwd: '/tmp' });
    const pid = await workerPid(fakeJsonl, worker.__name);
    expect(isRunning(pid)).toBe(true);

    await expect(closeUmbelState(UMBEL_BIN, forgotten)).rejects.toThrow(worker.__name);

    expect(await endsSoon(pid)).toBe(true);
    expect(await binExists(forgotten)).toBe(false);
  }, 60_000);

  // ledger: C4 — spawn failure: nonexistent --cwd → WorkerSpawnError
  test('spawn failure: nonexistent cwd throws WorkerSpawnError', async () => {
    const seam = makeSeam();
    await expect(
      seam.spawnWorker({ cwd: '/nonexistent-pleach-cwd-xyz123' }),
    ).rejects.toBeInstanceOf(WorkerSpawnError);
  }, 15_000);
});

// ── unit: sinceMtime threading (no binary required) ───────────────────────────
//
// ledger: D2 — the race-free invariant: send --json captures sinceMtime; the
// NEXT wait passes --since <that mtime>; after a 'stop' the adapter advances
// sinceMtime to Date.now() so a second wait without a new send times out rather
// than re-triggering on the same stop file.
//
// Uses a spy ExecFn (the sanctioned seam-injection pattern — createUmbelSeam
// takes exec as its first parameter). The spy is a real function, not a mock:
// it implements ExecFn correctly for every verb the adapter calls.
describe('umbel seam — sinceMtime threading (spy exec, no binary)', () => {
  const BIN = '/fake/umbel';
  const CWD = '/tmp/spy-cwd';
  const FIXED_MTIME = 123456789;

  // Build a spy ExecFn that:
  //   - spawn → success (echoes back the --name value so spawnWorker validates)
  //   - send --json → {"sinceMtime": FIXED_MTIME}
  //   - wait --json → {"reason":"stop"}
  //   - read → "spy response"
  //   - actions --json → minimal ActionManifest
  //   - diff → "" (no diff → diff field omitted)
  // All calls are appended to `calls` so assertions can inspect argv.
  function makeSpyExec(calls: Array<readonly string[]>): ExecFn {
    // umbel answers every verb on stdout, so the spy's stdout is its output.
    const said = (output: string): ExecResult => ({ exitCode: 0, output, stdout: output });
    return async (argv): Promise<ExecResult> => {
      calls.push(argv);
      const verb = argv[1]; // argv[0] is BIN
      if (verb === 'spawn') {
        // Extract the --name value (follows '--name' flag)
        const nameIdx = argv.indexOf('--name');
        const name = nameIdx >= 0 ? argv[nameIdx + 1] : 'unknown';
        return said(`spawned: ${name}\n`);
      }
      if (verb === 'send') {
        return said(`{"sinceMtime":${FIXED_MTIME}}\n`);
      }
      if (verb === 'wait') {
        return said('{"reason":"stop"}\n');
      }
      if (verb === 'read') {
        return said('spy response\n');
      }
      if (verb === 'actions') {
        return said(
          '{"turnCount":1,"finalMessage":"spy response","filesEdited":[],"filesWritten":[]}\n',
        );
      }
      if (verb === 'diff') {
        return said('');
      }
      if (verb === 'kill') {
        return said('');
      }
      return said('');
    };
  }

  test('wait argv contains --since <sinceMtime captured from send --json>', async () => {
    const calls: Array<readonly string[]> = [];
    const spyExec = makeSpyExec(calls);
    const seam = makeUmbel(spyExec, { bin: BIN });

    const worker = await seam.spawnWorker({ cwd: CWD });
    await worker.send('hello');
    await worker.wait({ timeoutMs: 5_000 });
    await worker.kill();

    // Find the wait call (verb === 'wait')
    const waitCall = calls.find((a) => a[1] === 'wait');
    expect(waitCall).toBeDefined();

    // --since must appear and its value must equal FIXED_MTIME
    const sinceIdx = (waitCall as readonly string[]).indexOf('--since');
    expect(sinceIdx).toBeGreaterThan(-1);
    expect((waitCall as readonly string[])[sinceIdx + 1]).toBe(String(FIXED_MTIME));
  });

  test('second wait (no new send) uses Date.now()-based sinceMtime, not FIXED_MTIME', async () => {
    // After a stop, sinceMtime is reset to Date.now() — the second wait must
    // NOT carry FIXED_MTIME (it must carry a fresh timestamp >= FIXED_MTIME).
    const calls: Array<readonly string[]> = [];
    const spyExec = makeSpyExec(calls);
    const seam = makeUmbel(spyExec, { bin: BIN });

    const worker = await seam.spawnWorker({ cwd: CWD });
    await worker.send('hello');
    await worker.wait({ timeoutMs: 5_000 }); // first wait: stop → sinceMtime = Date.now()
    await worker.wait({ timeoutMs: 5_000 }); // second wait: must use the Date.now() baseline
    await worker.kill();

    const waitCalls = calls.filter((a) => a[1] === 'wait');
    expect(waitCalls.length).toBe(2);

    const sinceIdx2 = (waitCalls[1] as readonly string[]).indexOf('--since');
    expect(sinceIdx2).toBeGreaterThan(-1);
    const secondSince = Number((waitCalls[1] as readonly string[])[sinceIdx2 + 1]);
    // Must be a real timestamp (> FIXED_MTIME) — not the stale send mtime.
    expect(secondSince).toBeGreaterThan(FIXED_MTIME);
  });
});
