import { IsolateCatastrophicError } from '../core/errors.ts';
import type { ExecFn, ExecResult } from '../loop/deps.ts';

// git, run in one place: argv only, and stdout read apart from stderr, where a
// warning would otherwise join a sha or a path.
export interface Git {
  // Whatever git answered; the caller reads the exit code.
  run(cwd: string, ...args: string[]): Promise<ExecResult>;
  // `run` with `input` on stdin.
  feed(cwd: string, input: string, ...args: string[]): Promise<ExecResult>;
  // `run`, where any failure is a broken repository. Answers with stdout, trimmed.
  must(cwd: string, ...args: string[]): Promise<string>;
  // `must` for a `-z` listing. git quotes a path holding a space, a quote or a
  // non-ASCII letter in its line output, and a quoted name matches no file
  // (D60), so every list of paths is read NUL-separated.
  paths(cwd: string, ...args: string[]): Promise<string[]>;
}

export function gitWith(exec: ExecFn, env?: Record<string, string>): Git {
  const withEnv = env !== undefined ? { env } : {};
  const run: Git['run'] = (cwd, ...args) => exec(['git', '-C', cwd, ...args], { cwd, ...withEnv });
  const checked = async (cwd: string, args: string[]): Promise<string> => {
    const r = await run(cwd, ...args);
    if (r.exitCode !== 0) throw gitFailed(`git ${args.join(' ')}`, cwd, r);
    return r.stdout;
  };
  return {
    run,
    feed: (cwd, input, ...args) => exec(['git', '-C', cwd, ...args], { cwd, input, ...withEnv }),
    must: async (cwd, ...args) => (await checked(cwd, args)).trim(),
    paths: async (cwd, ...args) => nulSeparated(await checked(cwd, args)),
  };
}

export function nulSeparated(stdout: string): string[] {
  return stdout.split('\0').filter((field) => field !== '');
}

export function gitFailed(what: string, cwd: string, r: ExecResult): IsolateCatastrophicError {
  return new IsolateCatastrophicError(what, `exited ${r.exitCode} in ${cwd}:\n${r.output}`);
}

// A diff as plain text whatever the operator's git config says: a colour, an
// external differ or another prefix would each change what its reader sees.
export const PLAIN_DIFF = [
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--src-prefix=a/',
  '--dst-prefix=b/',
] as const;

// For what pleach keeps or prepares, as opposed to what it publishes: a
// repository's hooks gate the second and have no say in the first (D21).
export const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null'] as const;
