import {
  CastEnvError,
  ConfigError,
  LockHeldError,
  NoRunError,
  PlanInvalidError,
  RedactionUnavailableError,
  UsageError,
} from '../core/errors.ts';
import { type Flags, parseArgv, refuseMisplaced, type Verb } from './flags.ts';
import { HELP } from './help.ts';
import { verbAudit } from './verbs/audit.ts';
import { verbAuditWrap } from './verbs/audit-wrap.ts';
import { verbClean } from './verbs/clean.ts';
import { verbLand } from './verbs/land.ts';
import { verbReceipt } from './verbs/receipt.ts';
import { verbRun } from './verbs/run.ts';
import { verbSchema } from './verbs/schema.ts';
import { verbStatus, verbWait } from './verbs/status.ts';
import { verbStop } from './verbs/stop.ts';
import { verbValidate } from './verbs/validate.ts';
import { pleachVersion } from './version.ts';

// ── the verbs ────────────────────────────────────────────────────────────────

type Answer = number | Promise<number>;

interface VerbSpec {
  // The words the verb needs after its name, as the help spells them; 'rest'
  // for a verb that takes every one of them.
  words: readonly string[] | 'rest';
  answer: (words: string[], flags: Flags) => Answer;
}

// A verb over named words: each is present by the time `answer` reads it.
function over<const Words extends readonly string[]>(
  words: Words,
  answer: (words: { [K in keyof Words]: string }, flags: Flags) => Answer,
): VerbSpec {
  return { words, answer: answer as VerbSpec['answer'] };
}

const VERBS: Readonly<Record<Verb, VerbSpec>> = {
  run: over(['<plan.json>'], ([plan], flags) => verbRun(plan, flags)),
  land: over(['<plan.json>'], ([plan], flags) => verbLand(plan, flags)),
  audit: over(['<plan.json>', '<node>'], ([plan, node], flags) => verbAudit(plan, node, flags)),
  'audit-wrap': { words: 'rest', answer: verbAuditWrap },
  validate: over(['<plan.json>'], ([plan], flags) => verbValidate(plan, flags)),
  schema: over([], () => verbSchema()),
  status: over(['<plan.json>'], ([plan], flags) => verbStatus(plan, flags)),
  wait: over(['<plan.json>'], ([plan], flags) => verbWait(plan, flags)),
  stop: over(['<plan.json>'], ([plan], flags) => verbStop(plan, flags)),
  receipt: over(['<node>'], ([node], flags) => verbReceipt(node, flags)),
  clean: over([], (_, flags) => verbClean(flags)),
};

const isVerb = (word: string): word is Verb => Object.hasOwn(VERBS, word);

export async function runCli(argv: readonly string[]): Promise<number> {
  try {
    // Help and version ride ahead of the parse, which refuses an unknown flag:
    // the flags every user and every tool tries first must never be "unknown"
    // (P6a). Only pleach's own words count; after `--`, every word is a wrapped
    // command's, its own --help and --version included.
    const separator = argv.indexOf('--');
    const own = separator === -1 ? argv : argv.slice(0, separator);
    if (own.includes('--help') || own.includes('-h')) {
      process.stdout.write(HELP);
      return 0;
    }
    if (own.includes('--version')) {
      process.stdout.write(`${await pleachVersion()}\n`);
      return 0;
    }

    const line = parseArgv(argv);
    const [verb, ...words] = line.words;
    if (verb === undefined) {
      process.stdout.write(HELP);
      return 2;
    }
    if (!isVerb(verb)) throw new UsageError(`unknown verb '${verb}'`);
    refuseMisplaced(verb, line);
    const { words: needed, answer } = VERBS[verb];
    if (needed !== 'rest') {
      const missing = needed[words.length];
      if (missing !== undefined) throw new UsageError(`${verb}: ${missing} is required`);
      const extra = words[needed.length];
      if (extra !== undefined) throw new UsageError(`${verb}: unexpected argument '${extra}'`);
    }
    return await answer(words, line.flags);
  } catch (err) {
    process.stderr.write(`pleach: ${said(err)}\n`);
    return exitCodeOf(err);
  }
}

// ── what a refusal says, and exits with ──────────────────────────────────────

function said(err: unknown): string {
  if (err instanceof PlanInvalidError) return err.reasons.join('\n  ');
  if (err instanceof RedactionUnavailableError) {
    return [
      err.message,
      'pleach: install plotplot: cargo install --locked --git https://github.com/jahala/plotplot',
      'pleach: or pass --no-redact to run without redaction (recorded in the run and every receipt)',
    ].join('\n');
  }
  return err instanceof Error ? err.message : String(err);
}

function exitCodeOf(err: unknown): number {
  if (
    err instanceof UsageError ||
    err instanceof PlanInvalidError ||
    err instanceof ConfigError ||
    err instanceof CastEnvError ||
    err instanceof RedactionUnavailableError
  ) {
    return 2;
  }
  if (err instanceof LockHeldError || err instanceof NoRunError) return 3;
  return 1;
}
