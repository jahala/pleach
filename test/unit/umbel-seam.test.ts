/**
 * Unit tests for src/seams/umbel.ts — spawn argv construction.
 *
 * Subject: createUmbelSeam.spawnWorker builds the umbel `spawn` argv. The ExecFn
 * here is a real, observable recorder (not a mock) — it captures every argv and
 * returns a well-formed spawn response. Per ENGINEERING.md, an in-memory seam
 * dependency is allowed when the subject is the argv-construction logic itself.
 *
 * Focus: per-provider passthrough of --allowed-tools and --permission-mode.
 *   - --allowed-tools is claude-only (umbel rejects it elsewhere).
 *   - --permission-mode rides claude (any mode) AND codex ('bypassPermissions' →
 *     codex's --dangerously-bypass-approvals-and-sandbox). Without it an
 *     unattended codex auditor blocks on codex's command-approval prompt.
 *   - gemini gets neither (umbel rejects both → would fail the spawn).
 */
import { describe, expect, test } from 'bun:test';
import { createUmbelSeam } from '../../src/adapters/umbel.ts';
import { WorkerSpawnError } from '../../src/core/errors.ts';
import type { ExecFn } from '../../src/loop/deps.ts';

// A real ExecFn that records every argv and returns a spawn-shaped success.
// umbel spawn's stdout must contain the --name value (the seam verifies it).
function makeRecordingExec(): { exec: ExecFn; calls: string[][] } {
  const calls: string[][] = [];
  const exec: ExecFn = async (argv) => {
    const a = [...argv];
    calls.push(a);
    const nameIdx = a.indexOf('--name');
    const name = nameIdx >= 0 ? (a[nameIdx + 1] ?? '') : '';
    const output = `spawned: ${name}\n`;
    return { exitCode: 0, output, stdout: output };
  };
  return { exec, calls };
}

function spawnArgv(calls: string[][]): string[] {
  const argv = calls.find((a) => a.includes('spawn'));
  if (argv === undefined) throw new Error('no spawn invocation recorded');
  return argv;
}

function flagValue(argv: string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
}

describe('createUmbelSeam.spawnWorker — permissionMode / allowedTools passthrough', () => {
  test('codex worker rides --permission-mode bypassPermissions (the unattended bypass)', async () => {
    const { exec, calls } = makeRecordingExec();
    const seam = createUmbelSeam(exec, { bin: 'umbel', permissionMode: 'bypassPermissions' });
    await seam.spawnWorker({ provider: 'codex', cwd: '/tmp' });
    expect(flagValue(spawnArgv(calls), '--permission-mode')).toBe('bypassPermissions');
  });

  test('codex worker does NOT ride --allowed-tools (claude-only; umbel rejects it)', async () => {
    const { exec, calls } = makeRecordingExec();
    const seam = createUmbelSeam(exec, {
      bin: 'umbel',
      allowedTools: 'Read,Bash',
      permissionMode: 'bypassPermissions',
    });
    await seam.spawnWorker({ provider: 'codex', cwd: '/tmp' });
    expect(spawnArgv(calls)).not.toContain('--allowed-tools');
  });

  test('claude worker rides both --allowed-tools and --permission-mode', async () => {
    const { exec, calls } = makeRecordingExec();
    const seam = createUmbelSeam(exec, {
      bin: 'umbel',
      allowedTools: 'Read,Bash',
      permissionMode: 'bypassPermissions',
    });
    await seam.spawnWorker({ provider: 'claude', cwd: '/tmp' });
    const argv = spawnArgv(calls);
    expect(flagValue(argv, '--allowed-tools')).toBe('Read,Bash');
    expect(flagValue(argv, '--permission-mode')).toBe('bypassPermissions');
  });

  test('gemini worker rides neither (umbel rejects both → spawn would fail)', async () => {
    const { exec, calls } = makeRecordingExec();
    const seam = createUmbelSeam(exec, {
      bin: 'umbel',
      allowedTools: 'Read,Bash',
      permissionMode: 'bypassPermissions',
    });
    await seam.spawnWorker({ provider: 'gemini', cwd: '/tmp' });
    const argv = spawnArgv(calls);
    expect(argv).not.toContain('--permission-mode');
    expect(argv).not.toContain('--allowed-tools');
  });
});

// ── the spawn-void (decker finding, 2026-08-20) ──────────────────────────────
// umbel spawn can exit 0 and echo the name while no tmux session materializes
// (e.g. launched under nohup with no tmux server bootable). Untreated, that
// surfaces hours later as a misleading wait-timeout with zero worker output.
// The seam must probe session existence right after spawn and fail FAST.
describe('createUmbelSeam.spawnWorker — post-spawn existence probe', () => {
  test('spawn that reports success but leaves no session fails fast as a spawn failure', async () => {
    const calls: string[][] = [];
    const exec: ExecFn = async (argv) => {
      const a = [...argv];
      calls.push(a);
      if (a.includes('spawn')) {
        const name = a[a.indexOf('--name') + 1] ?? '';
        const output = `spawned: ${name}\n`;
        return { exitCode: 0, output, stdout: output };
      }
      // the status probe: session never materialized
      const output = 'umbel: Session not found\n';
      return { exitCode: 1, output, stdout: output };
    };
    const seam = createUmbelSeam(exec, { bin: 'umbel' });

    expect(seam.spawnWorker({ cwd: '/tmp' })).rejects.toThrow(
      /spawn reported success but session .* does not exist.*tmux/,
    );
  });

  test('the probe rides every spawn: umbel status <name> follows umbel spawn', async () => {
    const { exec, calls } = makeRecordingExec();
    const seam = createUmbelSeam(exec, { bin: 'umbel' });
    const worker = await seam.spawnWorker({ cwd: '/tmp' });

    const spawnIdx = calls.findIndex((a) => a.includes('spawn'));
    const statusIdx = calls.findIndex((a) => a[1] === 'status');
    expect(statusIdx).toBeGreaterThan(spawnIdx);
    expect(calls[statusIdx]?.[2]).toBe(worker.__name);
  });
});

// ── a spawn that fails ends what it started (D95) ───────────────────────────
// The caller of a failed spawn holds no worker, so nobody else can end the
// session. A retry would put a second agent in the tree the first still edits.
describe('createUmbelSeam.spawnWorker: a failed spawn leaves no worker', () => {
  // Answers `spawn` and `status` as told and records the names that were killed.
  function makeFailingExec(answers: {
    spawn: (name: string) => { exitCode: number; output: string };
    status?: { exitCode: number; output: string };
    kill?: () => never;
  }): { exec: ExecFn; spawned: string[]; killed: string[] } {
    const spawned: string[] = [];
    const killed: string[] = [];
    const exec: ExecFn = async (argv) => {
      const a = [...argv];
      let answer = { exitCode: 0, output: '' };
      if (a[1] === 'spawn') {
        const name = flagValue(a, '--name') ?? '';
        spawned.push(name);
        answer = answers.spawn(name);
      } else if (a[1] === 'status') {
        answer = answers.status ?? answer;
      } else if (a[1] === 'kill') {
        killed.push(a[2] ?? '');
        answers.kill?.();
      }
      return { ...answer, stdout: answer.output };
    };
    return { exec, spawned, killed };
  }

  test('a status check that fails after a good spawn kills the session', async () => {
    const { exec, spawned, killed } = makeFailingExec({
      spawn: (name) => ({ exitCode: 0, output: `spawned: ${name}\n` }),
      status: { exitCode: 1, output: 'umbel: tmux did not answer\n' },
    });
    const seam = createUmbelSeam(exec, { bin: 'umbel' });

    await expect(seam.spawnWorker({ cwd: '/tmp' })).rejects.toBeInstanceOf(WorkerSpawnError);
    expect(spawned).toHaveLength(1);
    expect(killed).toEqual(spawned);
  });

  test('a spawn that fails or does not name its session is killed by name', async () => {
    for (const answer of [
      { exitCode: 1, output: 'umbel: tmux failure\n' },
      { exitCode: 0, output: 'spawned: something-else\n' },
    ]) {
      const { exec, spawned, killed } = makeFailingExec({ spawn: () => answer });
      const seam = createUmbelSeam(exec, { bin: 'umbel' });

      await expect(seam.spawnWorker({ cwd: '/tmp' })).rejects.toBeInstanceOf(WorkerSpawnError);
      expect(killed).toEqual(spawned);
    }
  });

  test('a kill that breaks does not hide why the spawn failed', async () => {
    const { exec } = makeFailingExec({
      spawn: () => ({ exitCode: 126, output: 'umbel: sign in first\n' }),
      kill: () => {
        throw new RangeError('kill broke');
      },
    });
    const seam = createUmbelSeam(exec, { bin: 'umbel' });

    await expect(seam.spawnWorker({ cwd: '/tmp' })).rejects.toThrow(/exited 126.*sign in first/);
  });
});

// ── a session says whose it is (D74, issue #71) ─────────────────────────────
// `umbel ls` lists every conductor's workers on the machine. A bare `pl-<hex>`
// got another run's sessions killed by hand.
describe('createUmbelSeam.spawnWorker: the session name', () => {
  async function nameFor(job?: { source: string; node: string }): Promise<string> {
    const { exec, calls } = makeRecordingExec();
    await createUmbelSeam(exec, { bin: 'umbel' }).spawnWorker({ cwd: '/tmp', job });
    return flagValue(spawnArgv(calls), '--name') ?? '';
  }

  test('carries the plan and the node', async () => {
    const job = { source: 'docs/tend2/Pleach-Core.tend2.html', node: 'ga.E2E_1' };
    expect(await nameFor(job)).toMatch(/^pl-pleach-core-ga-e2e-1-[0-9a-f]{8}$/);
  });

  test('stays a name umbel accepts, whatever the plan is called', async () => {
    const accepted = /^[a-z0-9][a-z0-9-]{0,62}$/; // umbel's src/core/id.ts
    const long = await nameFor({ source: `plans/${'p'.repeat(90)}.json`, node: 'n'.repeat(90) });
    expect(long).toMatch(accepted);
    // Neither half may crowd the other out.
    expect(long).toContain('ppp');
    expect(long).toContain('nnn');
    expect(await nameFor({ source: 'gård/日本.html', node: 'a' })).toMatch(/^pl-a-[0-9a-f]{8}$/);
    expect(await nameFor()).toMatch(/^pl-[0-9a-f]{8}$/);
  });
});

// ── unattended by default (owner ruling, decker run 4) ──────────────────────
// A fleet worker must never be interactively prompted — the needs-a-human lane
// is for refusals and human checks, not consent clicks. umbel#57 maps
// --unattended to per-provider no-prompt flags and fails fast at spawn for a
// provider that cannot comply; pleach's posture: every spawn is unattended,
// an EXPLICIT permissionMode still rides (umbel gives it precedence).
describe('createUmbelSeam.spawnWorker — unattended posture', () => {
  test('every spawn rides --unattended, whatever the provider', async () => {
    for (const provider of [undefined, 'claude', 'codex', 'gemini', 'opencode']) {
      const { exec, calls } = makeRecordingExec();
      const seam = createUmbelSeam(exec, { bin: 'umbel' });
      await seam.spawnWorker({ ...(provider ? { provider } : {}), cwd: '/tmp' });
      expect(spawnArgv(calls)).toContain('--unattended');
    }
  });

  test('an explicit permissionMode still rides for claude/codex — umbel gives it precedence', async () => {
    const { exec, calls } = makeRecordingExec();
    const seam = createUmbelSeam(exec, { bin: 'umbel', permissionMode: 'acceptEdits' });
    await seam.spawnWorker({ provider: 'claude', cwd: '/tmp' });
    const argv = spawnArgv(calls);
    expect(argv).toContain('--unattended');
    expect(flagValue(argv, '--permission-mode')).toBe('acceptEdits');
  });

  test('gemini keeps permission-mode suppressed (umbel rejects it) but is unattended', async () => {
    const { exec, calls } = makeRecordingExec();
    const seam = createUmbelSeam(exec, { bin: 'umbel', permissionMode: 'bypassPermissions' });
    await seam.spawnWorker({ provider: 'gemini', cwd: '/tmp' });
    const argv = spawnArgv(calls);
    expect(argv).toContain('--unattended');
    expect(argv).not.toContain('--permission-mode');
  });
});

// ── the idle timeout (ledger D16) ────────────────────────────────────────────
// A wedged worker must end at an idle timeout the conductor chooses, not at the
// attempt clock. `Worker.wait`'s idleMs is that choice; the adapter's whole job
// is to hand it to umbel as `--idle-timeout <n>ms`. No idleMs, no flag — the
// adapter invents no default, because the policy is the conductor's.
describe('createUmbelSeam.wait — --idle-timeout passthrough', () => {
  // A real ExecFn that records every argv and answers each verb in its own
  // shape: spawn echoes the name, status succeeds, send hands back a
  // sinceMtime, wait reports a finished turn.
  function makeVerbExec(): { exec: ExecFn; calls: string[][] } {
    const calls: string[][] = [];
    const exec: ExecFn = async (argv) => {
      const a = [...argv];
      calls.push(a);
      const ok = (output: string) => ({ exitCode: 0, output, stdout: output });
      if (a.includes('spawn')) return ok(`spawned: ${a[a.indexOf('--name') + 1] ?? ''}\n`);
      if (a[1] === 'send') return ok('{"sinceMtime":17}\n');
      if (a[1] === 'wait') return ok('{"reason":"idle"}\n');
      return ok('');
    };
    return { exec, calls };
  }

  function waitArgv(calls: string[][]): string[] {
    const argv = calls.find((a) => a[1] === 'wait');
    if (argv === undefined) throw new Error('no wait invocation recorded');
    return argv;
  }

  test('idleMs rides as --idle-timeout in milliseconds', async () => {
    const { exec, calls } = makeVerbExec();
    const seam = createUmbelSeam(exec, { bin: 'umbel' });
    const worker = await seam.spawnWorker({ cwd: '/tmp' });
    await worker.send('do the thing');
    await worker.wait({ timeoutMs: 60_000, idleMs: 600_000 });
    expect(flagValue(waitArgv(calls), '--idle-timeout')).toBe('600000ms');
  });

  test('no idleMs, no --idle-timeout — the adapter invents no default', async () => {
    const { exec, calls } = makeVerbExec();
    const seam = createUmbelSeam(exec, { bin: 'umbel' });
    const worker = await seam.spawnWorker({ cwd: '/tmp' });
    await worker.send('do the thing');
    await worker.wait({ timeoutMs: 60_000 });
    expect(waitArgv(calls)).not.toContain('--idle-timeout');
  });
});

// ── env passes by name only (issue #126, #146) ──────────────────────────────
// A worker env var's value must never appear on the umbel command line, where
// `ps` shows it. The adapter passes `--env KEY` (the bare name umbel already
// supports) and puts the value in the spawn process's own env. Seam-level
// workerEnv and a cast's spec.env ride the same path.
describe('createUmbelSeam.spawnWorker — env passes by name only', () => {
  interface RecordedCall {
    argv: string[];
    env?: Record<string, string>;
  }

  function makeEnvRecordingExec(): { exec: ExecFn; calls: RecordedCall[] } {
    const calls: RecordedCall[] = [];
    const exec: ExecFn = async (argv, opts) => {
      const a = [...argv];
      calls.push({ argv: a, env: opts.env });
      const nameIdx = a.indexOf('--name');
      const name = nameIdx >= 0 ? (a[nameIdx + 1] ?? '') : '';
      const output = `spawned: ${name}\n`;
      return { exitCode: 0, output, stdout: output };
    };
    return { exec, calls };
  }

  function spawnCall(calls: RecordedCall[]): RecordedCall {
    const call = calls.find((c) => c.argv.includes('spawn'));
    if (call === undefined) throw new Error('no spawn invocation recorded');
    return call;
  }

  test('a cast env value rides --env KEY (bare name), the value in the spawn env only', async () => {
    const { exec, calls } = makeEnvRecordingExec();
    const seam = createUmbelSeam(exec, { bin: 'umbel' });
    await seam.spawnWorker({
      provider: 'claude',
      cwd: '/tmp',
      env: { ANTHROPIC_AUTH_TOKEN: 'sk-secret-123' },
    });

    const argv = spawnCall(calls).argv;
    expect(argv).toContain('--env');
    expect(argv).toContain('ANTHROPIC_AUTH_TOKEN');
    // The value must never ride the command line.
    expect(argv).not.toContain('sk-secret-123');
    expect(argv.join(' ')).not.toContain('sk-secret-123');
    // It is in the spawn process env instead.
    expect(spawnCall(calls).env?.ANTHROPIC_AUTH_TOKEN).toBe('sk-secret-123');
  });

  test('seam-level workerEnv rides --env KEY too, never KEY=VALUE (issue #126)', async () => {
    const { exec, calls } = makeEnvRecordingExec();
    const seam = createUmbelSeam(exec, {
      bin: 'umbel',
      workerEnv: { FAKE_CLAUDE_JSONL_DIR: '/tmp/secret-dir-456' },
    });
    await seam.spawnWorker({ cwd: '/tmp' });

    const argv = spawnCall(calls).argv;
    expect(argv).toContain('--env');
    expect(argv).toContain('FAKE_CLAUDE_JSONL_DIR');
    expect(argv).not.toContain('/tmp/secret-dir-456');
    expect(argv.join(' ')).not.toContain('/tmp/secret-dir-456');
    expect(spawnCall(calls).env?.FAKE_CLAUDE_JSONL_DIR).toBe('/tmp/secret-dir-456');
  });

  test('a cast env key overrides the same seam workerEnv key in the spawn env', async () => {
    const { exec, calls } = makeEnvRecordingExec();
    const seam = createUmbelSeam(exec, {
      bin: 'umbel',
      workerEnv: { ANTHROPIC_AUTH_TOKEN: 'seam-value' },
    });
    await seam.spawnWorker({
      provider: 'claude',
      cwd: '/tmp',
      env: { ANTHROPIC_AUTH_TOKEN: 'cast-value' },
    });

    const call = spawnCall(calls);
    expect(call.argv.filter((a) => a === 'ANTHROPIC_AUTH_TOKEN')).toHaveLength(1);
    expect(call.env?.ANTHROPIC_AUTH_TOKEN).toBe('cast-value');
  });
});

// ── a stop whose read fails (issue #109) ─────────────────────────────────────
// `umbel read` exits non-zero: the worker's final message could not be read. It
// must not be treated as an empty message — the read failure is carried as
// `readFailure` {exitCode, outputTail}, `finalMessage` stays '', and nothing
// else stands in for the message.
describe('createUmbelSeam.wait — a stop whose read fails (issue #109)', () => {
  // A real ExecFn that answers each verb: spawn echoes the name, status reports
  // the session, send hands back a sinceMtime, wait reports a finished turn,
  // and read exits non-zero with umbel's own error on stderr.
  function makeExec(readExitCode: number, readOutput: string): ExecFn {
    return async (argv) => {
      const a = [...argv];
      const ok = (output: string) => ({ exitCode: 0, output, stdout: output });
      if (a.includes('spawn')) return ok(`spawned: ${a[a.indexOf('--name') + 1] ?? ''}\n`);
      if (a[1] === 'status') return ok('running\n');
      if (a[1] === 'send') return ok('{"sinceMtime":17}\n');
      if (a[1] === 'wait') return ok('{"reason":"stop"}\n');
      if (a[1] === 'read')
        return { exitCode: readExitCode, output: readOutput, stdout: readOutput };
      if (a[1] === 'actions') return ok('{"filesEdited":[],"filesWritten":[]}\n');
      if (a[1] === 'diff') return ok('');
      return ok('');
    };
  }

  test('a non-zero read exit carries readFailure with the exit code and output, finalMessage empty', async () => {
    const output = 'umbel: no transcript: the final entry is not on disk yet\n';
    const seam = createUmbelSeam(makeExec(1, output), { bin: 'umbel' });
    const worker = await seam.spawnWorker({ cwd: '/tmp' });
    await worker.send('do the work');
    const result = await worker.wait();

    expect(result.reason).toBe('stop');
    expect(result.finalMessage).toBe('');
    expect(result.readFailure).toEqual({ exitCode: 1, outputTail: output });
  });
});

// ── a spawn that needs a person (issue #128) ────────────────────────────────
// umbel refuses a worker whose CLI opens on its sign-in screen by exiting 126
// (umbel#105; contracts/runner.md). The adapter carries that exit code on the
// WorkerSpawnError it throws, so the loop can name the refusal and settle the
// node blocked instead of retrying into the same screen.
describe('createUmbelSeam.spawnWorker — a spawn refused for a sign-in', () => {
  test('a spawn that exits 126 yields a WorkerSpawnError carrying exitCode 126', async () => {
    const exec: ExecFn = async () => {
      const output = 'umbel: claude needs you to sign in before it can work\n';
      return { exitCode: 126, output, stdout: output };
    };
    const seam = createUmbelSeam(exec, { bin: 'umbel' });

    let caught: unknown;
    try {
      await seam.spawnWorker({ provider: 'claude', cwd: '/tmp' });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(WorkerSpawnError);
    expect((caught as WorkerSpawnError).exitCode).toBe(126);
  });
});
