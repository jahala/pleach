import type { Dirent } from 'node:fs';
import { lstat, readdir, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { IsolateCatastrophicError } from '../core/errors.ts';
import type { JudgedTree, WorkingTree } from '../loop/deps.ts';
import { type Git, gitFailed, nulSeparated, PLAIN_DIFF } from './git.ts';

// What a node's builder left in its tree, and staging it.

// Where the friction ledger writes inside a worktree, as path segments
// (docs/plans/friction-ledger.md §5).
const FRICTION_DIR = ['.plotplot', 'friction'];
// What the work order tells a worker to write at the repo root when the plan
// cannot be finished here (D21).
const BLOCKED_FILE = 'BLOCKED.md';

// Is anything at `path`, a dangling symlink included?
async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

// BLOCKED.md as commit `ref` holds it, or null.
async function blockedAt(git: Git, cwd: string, ref: string): Promise<string | null> {
  const r = await git.run(cwd, 'show', `${ref}:${BLOCKED_FILE}`);
  return r.exitCode === 0 ? r.stdout : null;
}

// An earlier attempt's BLOCKED.md is that attempt's answer. Left in the tree the
// next one starts from, it blocked every later attempt with the old reason (D83).
export async function forgetBlocked(git: Git, cwd: string, ref: string): Promise<void> {
  if ((await blockedAt(git, cwd, ref)) === null) {
    await rm(join(cwd, BLOCKED_FILE), { force: true });
  } else {
    await git.must(cwd, 'checkout', ref, '--', BLOCKED_FILE);
  }
}

export function workingTree(git: Git): WorkingTree {
  async function changedFiles(cwd: string): Promise<string[]> {
    // --porcelain=v1 -z: "XY path", and a rename's old name as its own field
    // after the new one. Ignored files are left out by default, so junk that
    // .gitignore names never enters the staging set (ledger S1/C2).
    // --untracked-files=all because the default names a new directory as "dir/"
    // and nothing inside it, and a path never named alone is a path no per-file
    // check can see.
    const fields = await git.paths(cwd, 'status', '--porcelain=v1', '-z', '--untracked-files=all');
    const files = new Set<string>();
    for (let i = 0; i < fields.length; i += 1) {
      const field = fields[i] as string;
      files.add(field.slice(3));
      if (/^(?:[RC]|.[RC])/.test(field)) i += 1; // skip the old name
    }
    return [...files];
  }

  async function ignored(cwd: string, paths: readonly string[]): Promise<string[]> {
    if (paths.length === 0) return [];
    // The index is consulted deliberately (NOT --no-index): a TRACKED file
    // that matches an ignore rule stages fine, so a change to it IS delivery
    // and must never be set aside. The answer is the caller's own paths — only
    // what they named can be set aside.
    const r = await git.feed(cwd, paths.join('\0'), 'check-ignore', '-z', '--stdin');
    // Exit 1 = no path is ignored: check-ignore's documented "no match", not a
    // failure. Anything else is git itself failing and must not pass silently
    // — reporting "nothing ignored" would hand the ignored path to `git add`.
    if (r.exitCode === 1) return [];
    if (r.exitCode !== 0) throw gitFailed('git check-ignore', cwd, r);
    const reported = new Set(nulSeparated(r.stdout));
    return paths.filter((p) => reported.has(p));
  }

  async function stage(cwd: string, files: readonly string[]): Promise<void> {
    if (files.length === 0) return;
    // Scoped to exactly the given paths (ledger S1). Workers legitimately
    // create-and-delete probe files (toolchain smoke checks); a pathspec that
    // matches neither the worktree NOR the index has nothing to stage and
    // must not fail the whole collection (a tracked file deleted by the
    // worker still matches the index, so its deletion stages normally).
    const known = await git.paths(
      cwd,
      'ls-files',
      '-z',
      '--others',
      '--exclude-standard',
      '--cached',
    );
    const inTree = new Set(known);
    const keep: string[] = [];
    for (const file of files) {
      // A path git does not list by that name may still be there: a directory,
      // or an absolute path.
      if (inTree.has(file) || (await exists(resolve(cwd, file)))) keep.push(file);
    }
    if (keep.length === 0) return;
    // Named on stdin and read literally: `[id].tsx` is a file, not a pattern,
    // and no number of files outgrows an argument list.
    const add = await git.feed(
      cwd,
      keep.join('\0'),
      '--literal-pathspecs',
      'add',
      '-A',
      '--pathspec-from-file=-',
      '--pathspec-file-nul',
    );
    if (add.exitCode !== 0) throw gitFailed('git add', cwd, add);
  }

  async function stagedPaths(cwd: string): Promise<string[]> {
    // A git that cannot read the index must fail CLOSED — "nothing staged"
    // would be a fact nobody observed.
    return git.paths(cwd, 'diff', '--cached', '-z', '--name-only');
  }

  // Everything the node's builders changed: the index against the verified
  // state the tree was made from (D61). A commit of the worker's own, a red
  // seal and an earlier attempt's tree are all inside it, where a diff against
  // HEAD shows none of them.
  async function changedSince(cwd: string, base: string): Promise<string[]> {
    return git.paths(cwd, 'diff', '--cached', '-z', '--name-only', '--no-renames', base);
  }

  async function diffSince(cwd: string, base: string): Promise<string> {
    const unquoted = ['-c', 'core.quotePath=false'];
    const r = await git.run(cwd, ...unquoted, 'diff', '--cached', ...PLAIN_DIFF, base);
    if (r.exitCode !== 0) throw gitFailed('git diff --cached', cwd, r);
    return r.stdout;
  }

  async function numstatSince(
    cwd: string,
    base: string,
  ): Promise<{ file: string; added: number; deleted: number }[]> {
    const fields = await git.paths(cwd, 'diff', '--cached', '-z', '--numstat', base);
    const out: { file: string; added: number; deleted: number }[] = [];
    for (let i = 0; i < fields.length; i += 1) {
      const [added, deleted, ...name] = (fields[i] as string).split('\t');
      let file = name.join('\t');
      // A rename leaves the name empty and gives the old and the new one as the
      // next two fields.
      if (file === '') {
        file = fields[i + 2] as string;
        i += 2;
      }
      // Binary files report '-': skip — the text detectors have nothing to read.
      if (added === '-' || deleted === '-') continue;
      out.push({ file, added: Number(added), deleted: Number(deleted) });
    }
    return out;
  }

  async function scanMarkers(cwd: string): Promise<string[]> {
    const r = await git.run(cwd, 'grep', '-lz', '--untracked', '-E', '^(<{7}|={7}|>{7})');
    if (r.exitCode === 0) return nulSeparated(r.stdout);
    if (r.exitCode === 1) return []; // git grep's "no match"
    // git itself failed. A gate that cannot run fails closed: "clean" here would
    // let markers reach a verified branch (C1).
    throw gitFailed('git grep', cwd, r);
  }

  async function readFriction(cwd: string): Promise<string | null> {
    const dir = join(cwd, ...FRICTION_DIR);
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      // No `.plotplot/friction/` is the common case — most trees never see a
      // friction ledger. Absence is an answer, not a failure.
      return null;
    }
    // Month files only, and only the ones directly here: the ledger keeps its
    // cursor under `state/` and its rollup in `hotspots.json`, and neither is
    // the journal. Filename order IS chronological order for `<yyyy-mm>`.
    const months = entries
      .filter((e) => e.isFile() && e.name.endsWith('.jsonl'))
      .map((e) => e.name)
      .sort();
    if (months.length === 0) return null;
    const text = await Promise.all(months.map((name) => readFile(join(dir, name), 'utf8')));
    return text.join('');
  }

  async function readBlocked({ cwd, base }: JudgedTree): Promise<string | null> {
    try {
      const text = await readFile(join(cwd, BLOCKED_FILE), 'utf8');
      // One the repository itself carries says nothing about this node.
      return text === (await blockedAt(git, cwd, base)) ? null : text;
    } catch (err) {
      // No file at the root — or a directory by that name — is the common
      // answer: the worker did not say it was blocked.
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'EISDIR') return null;
      throw new IsolateCatastrophicError(
        `read ${BLOCKED_FILE}`,
        `${err instanceof Error ? err.message : String(err)} in ${cwd}`,
      );
    }
  }

  return {
    changedFiles,
    ignored,
    stage,
    stagedPaths,
    changedSince,
    diffSince,
    numstatSince,
    scanMarkers,
    readFriction,
    readBlocked,
  };
}
