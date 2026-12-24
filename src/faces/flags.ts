import { resolve } from 'node:path';
import { UsageError } from '../core/errors.ts';

export const VERB_NAMES = [
  'run',
  'land',
  'audit',
  'audit-wrap',
  'validate',
  'schema',
  'status',
  'wait',
  'stop',
  'receipt',
  'clean',
] as const;
export type Verb = (typeof VERB_NAMES)[number];

export interface Flags {
  repoRoot: string;
  maxConcurrency?: number;
  maxWorkers?: number;
  timeoutMs?: number;
  idleMs: number;
  providerBackoffMs?: number;
  settleMs?: number;
  fallbackProvider?: string;
  journal?: string;
  umbelBin: string;
  plotplotBin: string;
  noRedact: boolean;
  tendModule?: string;
  allowedTools?: string;
  permissionMode?: string;
  config?: string;
  fresh: boolean;
  land: boolean;
  sinks?: string[];
  only?: string[];
  landGates: string[];
  now: boolean;
  quiet: boolean;
  dryRun: boolean;
  quarantine: boolean;
  node?: string;
  timeoutSeconds?: number;
  runnerKind?: 'umbel' | 'direct-cli';
  check?: string;
}

// The conductor's idle policy (D16): a worker quiet this long has stopped
// working, whatever its attempt clock says. Ten minutes is long enough for a
// slow tool call and short enough that nobody watches a wedged worker for half
// an hour. Per-run override: --idle-ms.
const DEFAULT_IDLE_MS = 10 * 60 * 1000;

function defaults(): Flags {
  const settle = process.env.PLEACH_SETTLE_MS;
  const tend = process.env.PLEACH_TEND_MODULE;
  return {
    repoRoot: process.cwd(),
    idleMs: DEFAULT_IDLE_MS,
    umbelBin: process.env.PLEACH_UMBEL_BIN ?? 'umbel',
    plotplotBin: process.env.PLEACH_PLOTPLOT_BIN ?? 'plotplot',
    noRedact: false,
    ...(settle !== undefined ? { settleMs: zeroOrMore(settle, '$PLEACH_SETTLE_MS') } : {}),
    ...(tend !== undefined ? { tendModule: tend } : {}),
    fresh: false,
    land: false,
    landGates: [],
    now: false,
    quiet: false,
    dryRun: false,
    quarantine: false,
  };
}

// ── reading a value ──────────────────────────────────────────────────────────

function positive(value: string, name: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new UsageError(`${name} must be a positive number`);
  return n;
}

function wholePositive(value: string, name: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    throw new UsageError(`${name} must be a whole number, 1 or more`);
  }
  return n;
}

// A wait in milliseconds where 0 means something: it turns the settle window off.
function zeroOrMore(value: string, name: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new UsageError(`${name} must be 0 or more`);
  return n;
}

function nodeIds(value: string, name: string): string[] {
  const ids = value
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  if (ids.length === 0) throw new UsageError(`${name} requires at least one node id`);
  return ids;
}

function runnerKind(value: string, name: string): 'umbel' | 'direct-cli' {
  if (value !== 'umbel' && value !== 'direct-cli') {
    throw new UsageError(`${name} must be 'umbel' or 'direct-cli', got '${value}'`);
  }
  return value;
}

// ── the flags ────────────────────────────────────────────────────────────────

// The verbs that read a flag, and what the flag sets. A flag given to any other
// verb is refused (D64): accepted and ignored, it would leave the operator
// believing in a control that is not on.
type FlagSpec = { verbs: readonly Verb[] } & (
  | { set: (flags: Flags) => void }
  | { take: (flags: Flags, value: string, name: string) => void }
);

const BUILDS: readonly Verb[] = ['run', 'land', 'audit'];
const WIRES_A_RUNNER: readonly Verb[] = [...BUILDS, 'validate', 'clean'];
const READS_THE_JOURNAL: readonly Verb[] = [...BUILDS, 'status', 'wait', 'clean'];

export const FLAGS: Readonly<Record<string, FlagSpec>> = {
  '--repo-root': {
    verbs: VERB_NAMES.filter((verb) => verb !== 'schema' && verb !== 'audit-wrap'),
    // Resolved once here so no seam ever sees a relative root: the isolate
    // and clean seams run `git -C <root>` with `cwd: <root>`, which resolves
    // a relative path twice (ledger D22).
    take: (flags, value) => {
      flags.repoRoot = resolve(value);
    },
  },

  // What a run does with its nodes.
  '--max-concurrency': {
    verbs: ['run'],
    take: (flags, value, name) => {
      flags.maxConcurrency = wholePositive(value, name);
    },
  },
  '--max-workers': {
    verbs: ['run'],
    take: (flags, value, name) => {
      flags.maxWorkers = wholePositive(value, name);
    },
  },
  '--timeout-ms': {
    verbs: ['run', 'audit'],
    take: (flags, value, name) => {
      flags.timeoutMs = positive(value, name);
    },
  },
  '--idle-ms': {
    verbs: ['run', 'audit'],
    take: (flags, value, name) => {
      flags.idleMs = positive(value, name);
    },
  },
  '--provider-backoff-ms': {
    verbs: ['run'],
    take: (flags, value, name) => {
      flags.providerBackoffMs = positive(value, name);
    },
  },
  '--settle-ms': {
    verbs: ['run'],
    take: (flags, value, name) => {
      flags.settleMs = zeroOrMore(value, name);
    },
  },
  '--fallback-provider': {
    verbs: ['run'],
    take: (flags, value) => {
      flags.fallbackProvider = value;
    },
  },
  '--fresh': {
    verbs: ['run'],
    set: (flags) => {
      flags.fresh = true;
    },
  },
  '--only': {
    verbs: ['run'],
    take: (flags, value, name) => {
      flags.only = nodeIds(value, name);
    },
  },
  '--land': {
    verbs: ['run'],
    set: (flags) => {
      flags.land = true;
    },
  },

  // What a landing takes in, and what may refuse it.
  '--sinks': {
    verbs: ['run', 'land'],
    take: (flags, value, name) => {
      flags.sinks = nodeIds(value, name);
    },
  },
  '--land-gate': {
    verbs: ['run', 'land'],
    take: (flags, value) => {
      flags.landGates.push(value);
    },
  },

  // The runner and the ledger.
  '--runner': {
    verbs: WIRES_A_RUNNER,
    take: (flags, value, name) => {
      flags.runnerKind = runnerKind(value, name);
    },
  },
  '--umbel-bin': {
    verbs: WIRES_A_RUNNER,
    take: (flags, value) => {
      flags.umbelBin = value;
    },
  },
  '--config': {
    verbs: WIRES_A_RUNNER,
    take: (flags, value) => {
      flags.config = value;
    },
  },
  '--tend-module': {
    verbs: WIRES_A_RUNNER,
    take: (flags, value) => {
      flags.tendModule = value;
    },
  },
  '--allowed-tools': {
    verbs: WIRES_A_RUNNER,
    take: (flags, value) => {
      flags.allowedTools = value;
    },
  },
  '--permission-mode': {
    verbs: WIRES_A_RUNNER,
    take: (flags, value) => {
      flags.permissionMode = value;
    },
  },

  // What is written down, and what is shown.
  '--journal': {
    verbs: READS_THE_JOURNAL,
    take: (flags, value) => {
      flags.journal = value;
    },
  },
  '--plotplot-bin': {
    verbs: BUILDS,
    take: (flags, value) => {
      flags.plotplotBin = value;
    },
  },
  '--no-redact': {
    verbs: BUILDS,
    set: (flags) => {
      flags.noRedact = true;
    },
  },
  '--quiet': {
    verbs: BUILDS,
    set: (flags) => {
      flags.quiet = true;
    },
  },

  // One verb's own.
  '--node': {
    verbs: ['wait'],
    take: (flags, value) => {
      flags.node = value;
    },
  },
  '--timeout': {
    verbs: ['wait'],
    take: (flags, value, name) => {
      flags.timeoutSeconds = positive(value, name);
    },
  },
  '--now': {
    verbs: ['stop'],
    set: (flags) => {
      flags.now = true;
    },
  },
  '--dry-run': {
    verbs: ['clean'],
    set: (flags) => {
      flags.dryRun = true;
    },
  },
  '--quarantine': {
    verbs: ['clean'],
    set: (flags) => {
      flags.quarantine = true;
    },
  },
  '--check': {
    verbs: ['audit-wrap'],
    take: (flags, value) => {
      flags.check = value;
    },
  },
};

// ── argv ─────────────────────────────────────────────────────────────────────

export interface CommandLine {
  words: string[];
  flags: Flags;
  // The names of the flags given, for `refuseMisplaced`.
  given: ReadonlySet<string>;
}

export function parseArgv(argv: readonly string[]): CommandLine {
  const words: string[] = [];
  const flags = defaults();
  const given = new Set<string>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    // Everything after `--` is a wrapped command (audit-wrap), its own flags
    // included.
    if (arg === '--') {
      words.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith('--')) {
      words.push(arg);
      continue;
    }
    const spec = Object.hasOwn(FLAGS, arg) ? FLAGS[arg] : undefined;
    if (spec === undefined) throw new UsageError(`unknown flag '${arg}'`);
    given.add(arg);
    if ('set' in spec) {
      spec.set(flags);
      continue;
    }
    i += 1;
    const value = argv[i];
    if (value === undefined) throw new UsageError(`${arg} requires a value`);
    spec.take(flags, value, arg);
  }
  return { words, flags, given };
}

// Refuse what the verb would drop without a word (D64).
export function refuseMisplaced(verb: Verb, { flags, given }: CommandLine): void {
  for (const name of given) {
    const verbs = FLAGS[name]?.verbs ?? [];
    if (!verbs.includes(verb)) {
      const owners = verbs.map((owner) => `'${owner}'`).join(', ');
      throw new UsageError(`${verb} does not take ${name} (it belongs to ${owners})`);
    }
  }
  if (verb !== 'run') return;
  for (const name of ['--sinks', '--land-gate']) {
    if (given.has(name) && !flags.land) {
      throw new UsageError(`${name} shapes a landing: pass --land too`);
    }
  }
  if (given.has('--only') && given.has('--sinks')) {
    throw new UsageError('--only already names what lands: drop --sinks');
  }
}
