import type { Cast } from '../core/cast.ts';
import { RedactionUnavailableError } from '../core/errors.ts';
import type { Redaction } from '../core/redact.ts';
import type { KnownProviders } from '../core/validate.ts';
import type { ConductorDeps } from '../loop/deps.ts';
import { buildDeps, type ResolveSeamsOpts, resolveSeams } from './config.ts';
import type { Flags } from './flags.ts';
import { narrateEvent } from './narrate.ts';

// From the flags a verb was given to the seams it runs on.

export function seamsOpts(flags: Flags): ResolveSeamsOpts {
  return {
    repoRoot: flags.repoRoot,
    umbelBin: flags.umbelBin,
    ...(flags.permissionMode !== undefined ? { permissionMode: flags.permissionMode } : {}),
    ...(flags.config !== undefined ? { config: flags.config } : {}),
    ...(flags.allowedTools !== undefined ? { allowedTools: flags.allowedTools } : {}),
    ...(flags.tendModule !== undefined ? { tendModule: flags.tendModule } : {}),
    ...(flags.runnerKind !== undefined ? { runnerKind: flags.runnerKind } : {}),
  };
}

export async function depsFromFlags(flags: Flags): Promise<{
  deps: ConductorDeps;
  providers?: KnownProviders;
  casts?: Record<string, Cast>;
  maxWorkers?: number;
}> {
  const { runner, ledger, providers, casts, maxWorkers } = await resolveSeams(seamsOpts(flags));
  const deps = buildDeps({
    repoRoot: flags.repoRoot,
    runner,
    ledger,
    redaction: redactionOf(flags),
    plotplotBin: flags.plotplotBin,
    ...(flags.journal !== undefined ? { journal: flags.journal } : {}),
    // The narration floor: every journal event a human should glance at gets
    // one plain stderr line; --quiet silences it (the journal file remains).
    ...(flags.quiet
      ? {}
      : {
          narrate: (event: Record<string, unknown>) => {
            const line = narrateEvent(event);
            if (line !== null) process.stderr.write(`${line}\n`);
          },
        }),
  });
  return {
    deps,
    providers,
    ...(casts !== undefined ? { casts } : {}),
    ...(maxWorkers !== undefined ? { maxWorkers } : {}),
  };
}

// The redaction this run writes under: the explicit `--no-redact` opt-out, or
// plotplot otherwise. Recorded on the run-start line and in every receipt.
export function redactionOf(flags: Flags): Redaction {
  return flags.noRedact ? 'off' : 'plotplot';
}

// Fail closed at the face (issue #107): before the lock is taken — before any
// journal line is written — prove the redactor works by redacting a known
// string. A missing or broken `plotplot` refuses the run (exit 2) naming the
// install; it never starts and writes unredacted text.
export async function assertRedactionReady(deps: ConductorDeps, flags: Flags): Promise<void> {
  if (flags.noRedact) return;
  try {
    await deps.redact.redact('pleach redaction probe');
  } catch (err) {
    throw new RedactionUnavailableError(
      flags.plotplotBin,
      err instanceof Error ? err.message : String(err),
    );
  }
}

// D12: SIGINT/SIGTERM tear the work down instead of orphaning it — workers
// killed, trees quarantined/disposed, lock released, journal says why. A second
// signal falls through to the default handler (immediate death).
export function teardownOnSignal(): AbortSignal {
  const teardown = new AbortController();
  const onSignal = (sig: string) => {
    process.stderr.write(`pleach: ${sig} — halting, tearing down\n`);
    teardown.abort();
  };
  process.once('SIGINT', () => onSignal('SIGINT'));
  process.once('SIGTERM', () => onSignal('SIGTERM'));
  return teardown.signal;
}
