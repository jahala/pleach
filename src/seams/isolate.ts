import type { Dirent } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { isNeverDelivery } from '../core/delivery.ts';
import {
  CommitAlteredError,
  IsolateCatastrophicError,
  LandBlockedError,
  type LandConflict,
  LandConflictError,
  LandMergeRefusedError,
} from '../core/errors.ts';
import type { BranchUpstream, LocalOnlyFacts, LocalOnlyNodeBranch } from '../core/local-only.ts';
import type { Node } from '../core/plan.ts';
import type { ExecFn, IsolateSeam, IsolateStart, Isolation } from '../loop/deps.ts';
import { worktreeHomeFor } from './worktree-home.ts';

// Where the friction ledger writes inside a worktree, as path segments
// (docs/plans/friction-ledger.md §5).
const FRICTION_DIR = ['.plotplot', 'friction'];
// What the work order tells a worker to write at the repo root when the plan
// cannot be finished here (D21).
const BLOCKED_FILE = 'BLOCKED.md';

// ── helpers ─────────────────────────────────────────────────────────────────

async function git(
  exec: ExecFn,
  cwd: string,
  ...args: string[]
): Promise<{ output: string; stdout: string; exitCode: number }> {
  return exec(['git', '-C', cwd, ...args], { cwd });
}

// `git` with an env override — recordTree points GIT_INDEX_FILE at a throwaway
// index so the real one is never touched (issue #131).
async function gitEnv(
  exec: ExecFn,
  cwd: string,
  env: Record<string, string>,
  ...args: string[]
): Promise<{ output: string; exitCode: number }> {
  return exec(['git', '-C', cwd, ...args], { cwd, env });
}

// `git` with `input` fed to stdin — the patch-id seam pipes a diff through it.
async function gitInput(
  exec: ExecFn,
  cwd: string,
  input: string,
  ...args: string[]
): Promise<{ output: string; stdout: string; exitCode: number }> {
  return exec(['git', '-C', cwd, ...args], { cwd, input });
}

async function gitMust(exec: ExecFn, cwd: string, ...args: string[]): Promise<string> {
  const r = await git(exec, cwd, ...args);
  if (r.exitCode !== 0) {
    throw new IsolateCatastrophicError(
      `git ${args.join(' ')}`,
      `exited ${r.exitCode} in ${cwd}:\n${r.output}`,
    );
  }
  return r.output.trim();
}

// Is anything at `path`, a dangling symlink included?
async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

// The records of a `-z` listing. git quotes a path holding a space, a quote or
// a non-ASCII letter in its line output, and a quoted name matches no file
// (D60), so every path this seam reads comes back NUL-separated. stdout alone:
// a warning on stderr is not a path.
function nulSeparated(stdout: string): string[] {
  return stdout.split('\0').filter((field) => field !== '');
}

async function gitPaths(exec: ExecFn, cwd: string, ...args: string[]): Promise<string[]> {
  const r = await git(exec, cwd, ...args);
  if (r.exitCode !== 0) {
    throw new IsolateCatastrophicError(
      `git ${args.join(' ')}`,
      `exited ${r.exitCode} in ${cwd}:\n${r.output}`,
    );
  }
  return nulSeparated(r.stdout);
}

// ── createIsolateSeam ────────────────────────────────────────────────────────

export function createIsolateSeam(exec: ExecFn, repoRoot: string): IsolateSeam {
  // `git worktree add`, `remove` and `list` each read every registered
  // worktree's admin dir, and one another command has half-written fails them
  // ("failed to read .git/worktrees/wt/commondir"). A run isolates its ready
  // nodes concurrently, so this seam runs them one at a time (D27).
  let worktreeTail: Promise<unknown> = Promise.resolve();
  function worktreeGit(cwd: string, ...args: string[]) {
    const run = worktreeTail.then(() => git(exec, cwd, 'worktree', ...args));
    worktreeTail = run.catch(() => undefined);
    return run;
  }

  async function worktreeBase(root: string): Promise<string> {
    // Node worktrees and land stacks live OUTSIDE `.git/` (issue #174): tools
    // like Biome turn their React rules off under `.git/`, so a tree under
    // <git-dir>/pleach/worktrees/ would get a weaker gate than the branch. The
    // home is one per-repo directory under $PLEACH_WORKTREE_HOME (or the cache).
    const base = await worktreeHomeFor(root);
    await mkdir(base, { recursive: true });
    return base;
  }

  // ── isolate ─────────────────────────────────────────────────────────────

  async function isolate(_node: Node, start: IsolateStart): Promise<Isolation> {
    const [checkout, ...merged] = start.base;
    if (checkout === undefined) {
      throw new IsolateCatastrophicError('', 'base must not be empty');
    }

    // Worktrees live under the per-repo worktree home, outside `.git/` (issue
    // #174) — findable by `pleach clean`, and never in the OS temp reaper's
    // shadow. mkdtemp gives the unique base; git worktree add needs a
    // non-existent sub-path.
    const tmpBase = await mkdtemp(join(await worktreeBase(repoRoot), 'wt-'));

    // git worktree add --detach uses the path we give it; mkdtemp already
    // created the dir, so we need a sub-path that doesn't exist yet.
    const worktreePath = join(tmpBase, 'wt');

    const addResult = await worktreeGit(repoRoot, 'add', '--detach', worktreePath, checkout);

    if (addResult.exitCode !== 0) {
      // No worktree was registered, so the folder made for it goes too (D62).
      await rm(tmpBase, { recursive: true, force: true });
      throw new IsolateCatastrophicError(checkout, `git worktree add failed: ${addResult.output}`);
    }

    // dispose helper (idempotent)
    const dispose = async (): Promise<void> => {
      const r = await worktreeGit(repoRoot, 'remove', '--force', worktreePath);
      // "is not a working tree" or "not found" are acceptable — already removed
      if (r.exitCode !== 0) {
        if (!r.output.includes('is not a working tree') && !r.output.includes('not found')) {
          throw new IsolateCatastrophicError(
            'git worktree remove',
            `exited ${r.exitCode}: ${r.output.trim()}`,
          );
        }
      }
      // pleach created tmpBase via mkdtemp — we own it and must clean it up.
      // fs.rm is correct here per engineering doctrine: "Programmatic cleanup of
      // paths this code created uses git's own commands or fs.rm on paths we
      // provably own."
      await rm(tmpBase, { recursive: true, force: true });
    };

    const conflictFiles: string[] = [];

    const mergeRef = async (ref: string): Promise<void> => {
      // Verify ref resolves (ledger B1)
      const verifyResult = await git(
        exec,
        worktreePath,
        'rev-parse',
        '--verify',
        '--quiet',
        `${ref}^{commit}`,
      );

      if (verifyResult.exitCode !== 0) {
        await dispose();
        throw new IsolateCatastrophicError(
          ref,
          `ref does not point to a commit: ${verifyResult.output}`,
        );
      }

      const mergeResult = await git(exec, worktreePath, 'merge', '--no-edit', ref);

      if (mergeResult.exitCode === 0) {
        // Clean merge — no action needed
        return;
      }

      if (mergeResult.exitCode === 1) {
        // Conflict merge (exit 1) — check if this is actually a conflict
        // vs something catastrophic like unrelated histories
        const catastrophicPhrases = ['unrelated histories', 'does not point to a commit'];
        const isCatastrophic = catastrophicPhrases.some((p) =>
          mergeResult.output.toLowerCase().includes(p.toLowerCase()),
        );

        if (isCatastrophic) {
          await git(exec, worktreePath, 'merge', '--abort');
          await dispose();
          throw new IsolateCatastrophicError(ref, mergeResult.output.trim());
        }

        // Collect conflicted paths
        const newConflicts = await unmergedPaths(worktreePath);
        for (const f of newConflicts) {
          if (!conflictFiles.includes(f)) conflictFiles.push(f);
        }

        // Commit the conflicted state with markers so subsequent merges can proceed
        // (ledger B3/C1 rationale: cannot continue a multi-ref chain with an
        // unconcluded merge; markers stay in committed files; the scanMarkers gate
        // catches them before any verified branch is published)
        //
        // Use -u (update tracked files only), not -A. The worktree is freshly
        // created from a clean commit and a failed merge, so conflict markers
        // land exclusively in already-tracked files. -u stages exactly those
        // modifications without pulling in any untracked files that may exist
        // in the worktree (e.g. from a prior iteration of the loop). This is
        // scoped staging consistent with ledger S1/C2 doctrine.
        await git(exec, worktreePath, 'add', '-u');
        await git(
          exec,
          worktreePath,
          'commit',
          '--no-edit',
          '-m',
          `merge ${ref} (conflicts kept as markers)`,
        );
        return;
      }

      // exit >1: catastrophic
      // Try to abort any in-progress merge
      await git(exec, worktreePath, 'merge', '--abort');
      await dispose();
      throw new IsolateCatastrophicError(
        ref,
        `git merge exited ${mergeResult.exitCode}: ${mergeResult.output.trim()}`,
      );
    };

    for (const ref of merged) await mergeRef(ref);
    // The verified state this node was given, before any builder's work is on
    // it: what every "did the builder change this" question compares with (D61).
    const base = await gitMust(exec, worktreePath, 'rev-parse', 'HEAD');
    if (start.work !== undefined) await mergeRef(start.work);

    return {
      cwd: worktreePath,
      base,
      conflictFiles,
      dispose,
    };
  }

  // The paths a merge left unmerged.
  function unmergedPaths(cwd: string): Promise<string[]> {
    return gitPaths(exec, cwd, 'diff', '-z', '--name-only', '--diff-filter=U');
  }

  // ── scanMarkers ──────────────────────────────────────────────────────────

  async function scanMarkers(cwd: string): Promise<string[]> {
    // git grep -l --untracked -E '^(<{7}|={7}|>{7})'
    // Exit 1 = no matches (clean) — that's success.
    // Exit 0 = matches found.
    // Exit >1 = error.
    const r = await git(exec, cwd, 'grep', '-lz', '--untracked', '-E', '^(<{7}|={7}|>{7})');

    if (r.exitCode === 1) {
      // No matches — clean
      return [];
    }

    if (r.exitCode === 0) return nulSeparated(r.stdout);

    // exit >1: git itself failed. A gate that cannot run must fail CLOSED —
    // reporting "clean" here would let conflict markers reach a verified
    // branch (ledger C1).
    throw new IsolateCatastrophicError('git grep', `exited ${r.exitCode} in ${cwd}:\n${r.output}`);
  }

  // ── ignored ──────────────────────────────────────────────────────────────

  async function ignored(cwd: string, paths: readonly string[]): Promise<string[]> {
    if (paths.length === 0) return [];
    // The index is consulted deliberately (NOT --no-index): a TRACKED file
    // that matches an ignore rule stages fine, so a change to it IS delivery
    // and must never be set aside. The answer is the caller's own paths — only
    // what they named can be set aside.
    const r = await gitInput(exec, cwd, paths.join('\0'), 'check-ignore', '-z', '--stdin');
    // Exit 1 = no path is ignored: check-ignore's documented "no match", not a
    // failure. Anything else is git itself failing and must not pass silently
    // — reporting "nothing ignored" would hand the ignored path to `git add`.
    if (r.exitCode === 1) return [];
    if (r.exitCode !== 0) {
      throw new IsolateCatastrophicError(
        'git check-ignore',
        `exited ${r.exitCode} in ${cwd}:\n${r.output}`,
      );
    }
    const reported = new Set(nulSeparated(r.stdout));
    return paths.filter((p) => reported.has(p));
  }

  // ── readFriction ─────────────────────────────────────────────────────────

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

  // ── readBlocked ──────────────────────────────────────────────────────────

  async function readBlocked(cwd: string): Promise<string | null> {
    try {
      return await readFile(join(cwd, BLOCKED_FILE), 'utf8');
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

  // ── stage ────────────────────────────────────────────────────────────────

  async function stage(cwd: string, files: readonly string[]): Promise<void> {
    if (files.length === 0) return;
    // Scoped to exactly the given paths (ledger S1). Workers legitimately
    // create-and-delete probe files (toolchain smoke checks); a pathspec that
    // matches neither the worktree NOR the index has nothing to stage and
    // must not fail the whole collection (a tracked file deleted by the
    // worker still matches the index, so its deletion stages normally).
    const known = await gitPaths(
      exec,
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
    const add = await gitInput(
      exec,
      cwd,
      keep.join('\0'),
      '--literal-pathspecs',
      'add',
      '-A',
      '--pathspec-from-file=-',
      '--pathspec-file-nul',
    );
    if (add.exitCode !== 0) {
      throw new IsolateCatastrophicError(
        'git add',
        `exited ${add.exitCode} in ${cwd}:\n${add.output}`,
      );
    }
  }

  // ── changedFiles ─────────────────────────────────────────────────────────

  async function changedFiles(cwd: string): Promise<string[]> {
    // --porcelain=v1 -z: "XY path", and a rename's old name as its own field
    // after the new one. Untracked
    // ignored files are excluded by default — junk that .gitignore names can
    // never enter the staging set this way (ledger S1/C2).
    // --untracked-files=all because the default collapses a directory git has
    // never seen to "dir/" and stops naming what is inside it. This list is
    // the staged set: it is what the red seal journals (D13), what the receipt
    // counts, and what auditGateTampering matches the audit command's tokens
    // against — a path that never appears individually is a path no per-file
    // check can see, so a worker's file lands unnamed simply for being in a
    // new directory.
    const fields = await gitPaths(
      exec,
      cwd,
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
    );
    const files = new Set<string>();
    for (let i = 0; i < fields.length; i += 1) {
      const field = fields[i] as string;
      files.add(field.slice(3));
      if (/^(?:[RC]|.[RC])/.test(field)) i += 1; // skip the old name
    }
    return [...files];
  }

  // ── recordTree / restoreTree (issue #131) ────────────────────────────────

  // The whole working tree as a git tree object, written through a THROWAWAY
  // index: `git add -A` into an empty index is exactly the tree the working
  // directory holds right now — tracked and untracked alike, `.gitignore`
  // respected. The real index and staging are never touched; the temp index
  // file is removed. A gate that fails leaves its writes here, and the loop
  // hands the sha to `restoreTree` before the next attempt starts.
  async function recordTree(cwd: string): Promise<string> {
    const tmp = await mkdtemp(join(tmpdir(), 'pleach-index-'));
    const index = join(tmp, 'index');
    try {
      const env = { GIT_INDEX_FILE: index };
      const add = await gitEnv(exec, cwd, env, 'add', '-A');
      if (add.exitCode !== 0) {
        throw new IsolateCatastrophicError(
          'git add -A',
          `exited ${add.exitCode} in ${cwd}:\n${add.output}`,
        );
      }
      const tree = await gitEnv(exec, cwd, env, 'write-tree');
      if (tree.exitCode !== 0) {
        throw new IsolateCatastrophicError(
          'git write-tree',
          `exited ${tree.exitCode} in ${cwd}:\n${tree.output}`,
        );
      }
      return tree.output.trim();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  // Rewind the working tree to a tree `recordTree` recorded (D32): record it
  // again, and the two trees' difference is the gate's writes. Paths the gate
  // changed or deleted are restored from the recorded tree (worktree only, the
  // index is never touched); paths it created are removed. The never-delivered
  // set (`.loop-scratch`, `.plotplot/friction`) is the gate's own writing
  // surface and is kept, since settle collects the friction journal (D14).
  // Returns the paths restored or removed.
  async function restoreTree(cwd: string, tree: string): Promise<string[]> {
    // The tree as the gate left it, recorded the same way, so the difference
    // is exactly the gate's: a worker's untracked file the gate never touched
    // is the same blob in both and is neither restored nor named (D32).
    const after = await recordTree(cwd);
    if (after === tree) return [];
    const diff = await gitMust(
      exec,
      cwd,
      'diff-tree',
      '-r',
      '-z',
      '--no-renames',
      '--name-status',
      tree,
      after,
    );
    const fields = diff.split('\0').filter((f) => f !== '');
    const toRestore: string[] = [];
    const toRemove: string[] = [];
    for (let k = 0; k + 1 < fields.length; k += 2) {
      const status = fields[k] as string;
      const path = fields[k + 1] as string;
      if (isNeverDelivery(path)) continue;
      // A: the gate created it. M, D, T: the recorded tree holds it.
      if (status === 'A') toRemove.push(path);
      else toRestore.push(path);
    }

    if (toRestore.length > 0) {
      await gitMust(
        exec,
        cwd,
        '--literal-pathspecs',
        'restore',
        '--source',
        tree,
        '--worktree',
        '--',
        ...toRestore,
      );
    }
    for (const p of toRemove) {
      await rm(join(cwd, p), { force: true });
    }
    return [...toRestore, ...toRemove];
  }

  // ── treeDiffPaths (issue #127) ────────────────────────────────────────────

  // The paths that differ between two trees `recordTree` recorded, read-only —
  // the real index and the working tree are both untouched. The settle loop
  // names what is still changing when its bound is hit; never-delivered paths
  // (`.loop-scratch`, `.plotplot/friction`) are excluded, like restoreTree.
  async function treeDiffPaths(cwd: string, a: string, b: string): Promise<string[]> {
    if (a === b) return [];
    const diff = await gitMust(
      exec,
      cwd,
      'diff-tree',
      '-r',
      '-z',
      '--no-renames',
      '--name-status',
      a,
      b,
    );
    const fields = diff.split('\0').filter((f) => f !== '');
    const paths: string[] = [];
    for (let k = 0; k + 1 < fields.length; k += 2) {
      const path = fields[k + 1] as string;
      if (isNeverDelivery(path)) continue;
      paths.push(path);
    }
    return paths;
  }

  // ── stagedDiff / stagedNumstat (the hygiene gate's raw material, §E) ────

  // Everything the node's builders changed: the index against the verified
  // state the tree was made from (D61). A commit of the worker's own, a red
  // seal and an earlier attempt's tree are all inside it, where a diff against
  // HEAD shows none of them.
  async function changedSince(cwd: string, base: string): Promise<string[]> {
    return gitPaths(exec, cwd, 'diff', '--cached', '-z', '--name-only', '--no-renames', base);
  }

  async function diffSince(cwd: string, base: string): Promise<string> {
    // Plain text whatever the operator's git config says: a coloured line, an
    // external differ or another prefix would each hide an added line from the
    // battery that reads this.
    const r = await git(
      exec,
      cwd,
      '-c',
      'core.quotePath=false',
      'diff',
      '--cached',
      '--no-color',
      '--no-ext-diff',
      '--no-textconv',
      '--src-prefix=a/',
      '--dst-prefix=b/',
      base,
    );
    if (r.exitCode !== 0) {
      throw new IsolateCatastrophicError('git diff --cached', `exited ${r.exitCode}: ${r.output}`);
    }
    return r.stdout;
  }

  async function numstatSince(
    cwd: string,
    base: string,
  ): Promise<{ file: string; added: number; deleted: number }[]> {
    const fields = await gitPaths(exec, cwd, 'diff', '--cached', '-z', '--numstat', base);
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

  // ── stagedPaths (what the receipt counts, D19) ──────────────────────────

  async function stagedPaths(cwd: string): Promise<string[]> {
    // A git that cannot read the index must fail CLOSED — "nothing staged"
    // would be a fact nobody observed.
    return gitPaths(exec, cwd, 'diff', '--cached', '-z', '--name-only');
  }

  // ── commit ───────────────────────────────────────────────────────────────

  // Commit what is staged and refuse a commit whose tree is not the staged one
  // (D24). The repository's hooks run inside `git commit` (D21) and may change
  // the index there; bytes no gate judged must never be committed as judged.
  // On a difference HEAD goes back to its parent (no hook runs on that, as for
  // the snapshot) and the index keeps what the hook did, for the quarantine.
  async function commitJudged(cwd: string, ...args: string[]): Promise<string> {
    const parent = await gitMust(exec, cwd, 'rev-parse', 'HEAD');
    const judged = await gitMust(exec, cwd, 'write-tree');
    await gitMust(exec, cwd, 'commit', ...args);
    const committed = await gitMust(exec, cwd, 'rev-parse', 'HEAD^{tree}');
    if (committed !== judged) {
      const changed = await gitMust(
        exec,
        cwd,
        'diff-tree',
        '-r',
        '--name-status',
        judged,
        committed,
      );
      await gitMust(
        exec,
        cwd,
        '-c',
        'core.hooksPath=/dev/null',
        'update-ref',
        '--no-deref',
        'HEAD',
        parent,
      );
      throw new CommitAlteredError(changed);
    }
    return gitMust(exec, cwd, 'rev-parse', 'HEAD');
  }

  // The phase seal (D13): a commit on the worktree's detached HEAD. No branch
  // move — `node/<id>` is published at settle only, so the close commits on top
  // of this one and the history reads base → red → verified. No --allow-empty
  // either: an empty seal would claim a red state that changed nothing.
  async function commit(cwd: string, message: string): Promise<{ sha: string }> {
    return { sha: await commitJudged(cwd, '-m', message) };
  }

  // ── commitBranch ─────────────────────────────────────────────────────────

  async function commitBranch(
    cwd: string,
    branch: string,
    message: string,
  ): Promise<{ sha: string }> {
    // --allow-empty because a verified command-node may legitimately change nothing
    // (ledger B2 — loop calls this BEFORE emitVerdict)
    const sha = await commitJudged(cwd, '--allow-empty', '-m', message);
    await gitMust(exec, cwd, 'branch', '-f', branch, sha);
    return { sha };
  }

  // ── snapshot ─────────────────────────────────────────────────────────────

  // The quarantine (D21): what is staged, kept on `branch` by plumbing alone.
  // A repository's hooks gate what it publishes, never whether pleach keeps the
  // evidence of what failed. write-tree and commit-tree run no hook;
  // update-ref runs reference-transaction, which can abort it, so it runs with
  // the hooks path pointed at nothing. The detached HEAD stays where it is.
  async function snapshot(cwd: string, branch: string, message: string): Promise<{ sha: string }> {
    // update-ref moves a branch another worktree has checked out; `git branch
    // -f` refuses that and so must this — the owner's HEAD would jump to a tree
    // their index and files do not hold (#12). Same words as git's refusal, so
    // the caller's busy-branch fallback reads both alike.
    const holder = await checkedOutAt(cwd, branch);
    if (holder !== null) {
      throw new IsolateCatastrophicError(
        branch,
        `cannot force update the branch '${branch}' used by worktree at '${holder}'`,
      );
    }
    const tree = await gitMust(exec, cwd, 'write-tree');
    const sha = await gitMust(exec, cwd, 'commit-tree', tree, '-p', 'HEAD', '-m', message);
    await gitMust(
      exec,
      cwd,
      '-c',
      'core.hooksPath=/dev/null',
      'update-ref',
      `refs/heads/${branch}`,
      sha,
    );
    return { sha };
  }

  // The worktree that has `branch` checked out, or null. -z keeps any path
  // intact: every attribute ends in NUL, and `worktree` opens each record.
  async function checkedOutAt(cwd: string, branch: string): Promise<string | null> {
    const list = await worktreeGit(cwd, 'list', '--porcelain', '-z');
    if (list.exitCode !== 0) {
      throw new IsolateCatastrophicError(
        'git worktree list',
        `exited ${list.exitCode} in ${cwd}:\n${list.output}`,
      );
    }
    let path: string | null = null;
    for (const attr of list.output.split('\0')) {
      if (attr.startsWith('worktree ')) path = attr.slice('worktree '.length);
      else if (attr === `branch refs/heads/${branch}`) return path;
    }
    return null;
  }

  // ── refSha ───────────────────────────────────────────────────────────────

  async function refSha(cwd: string, ref: string): Promise<string | null> {
    const r = await git(exec, cwd, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`);
    if (r.exitCode !== 0) return null;
    return r.output.trim() || null;
  }

  // ── the rebuild pin (issue #116) ──────────────────────────────────────────
  // The stack commit a land conflict refused against, kept alive under
  // refs/pleach/ so the throwaway worktree can be disposed without losing it.
  // Written through `update-ref` with no hook running, the way snapshot keeps a
  // quarantine — a hook gates what publishes, never what pleach keeps.

  async function setRef(cwd: string, ref: string, sha: string): Promise<void> {
    await gitMust(exec, cwd, '-c', 'core.hooksPath=/dev/null', 'update-ref', ref, sha);
  }

  async function deleteRef(cwd: string, ref: string): Promise<void> {
    const r = await git(exec, cwd, '-c', 'core.hooksPath=/dev/null', 'update-ref', '-d', ref);
    // The pin is consumed exactly once; a ref that is already gone is an answer.
    if (r.exitCode !== 0 && !/unable to resolve|does not exist|not exist/i.test(r.output)) {
      throw new IsolateCatastrophicError(
        'git update-ref -d',
        `exited ${r.exitCode} in ${cwd}:\n${r.output}`,
      );
    }
  }

  async function commitMessageOf(cwd: string, ref: string): Promise<string | null> {
    const r = await git(exec, cwd, 'show', '-s', '--format=%B', `${ref}^{commit}`);
    if (r.exitCode !== 0) return null;
    return r.output;
  }

  // What `ref` introduced, as git's own --stat summary (`--format=` drops the
  // header, so the output is the file list and its totals and nothing else).
  // A ref that doesn't resolve and a commit that changed nothing are the same
  // answer here — null, "there is no stat to show" — because the caller (the
  // resume evidence, D17) has something to say either way.
  async function commitStat(cwd: string, ref: string): Promise<string | null> {
    const r = await git(exec, cwd, 'show', '--stat', '--format=', `${ref}^{commit}`);
    if (r.exitCode !== 0) return null;
    return r.output.trim() || null;
  }

  // Is `ancestor` an ancestor of (or equal to) `descendant` (D17)? Exit 0 is
  // "is", 1 is "is not", and anything else is git failing — a recorded
  // quarantine sha the branch has since moved past and left unreachable, or a
  // broken repository. Both are "not an ancestor" to the caller: the resume
  // must not stand on a tip it cannot prove descends from what the close
  // recorded.
  async function isAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
    const r = await git(exec, cwd, 'merge-base', '--is-ancestor', ancestor, descendant);
    return r.exitCode === 0;
  }

  // The stable patch-id of a commit (issue #105): `git log -1 -p --format=%H`
  // gives the commit's diff prefixed by its object name, and `git patch-id
  // --stable` reads that through stdin. A commit that introduces no diff (a
  // merge, an empty commit) has no patch-id — null. The patch-id ignores line
  // numbers, so the same change keeps its id after a rebase.
  async function commitPatchId(cwd: string, ref: string): Promise<string | null> {
    const patch = await git(exec, cwd, 'log', '-1', '-p', '--format=%H', `${ref}^{commit}`);
    if (patch.exitCode !== 0) return null;
    const id = await gitInput(exec, cwd, patch.output, 'patch-id', '--stable');
    if (id.exitCode !== 0) return null;
    return id.output.trim().split(/\s+/)[0] || null;
  }

  async function commitTime(cwd: string, ref: string): Promise<number | null> {
    const r = await git(exec, cwd, 'show', '-s', '--format=%ct', `${ref}^{commit}`);
    if (r.exitCode !== 0) return null;
    const epoch = Number(r.output.trim());
    return Number.isFinite(epoch) && epoch > 0 ? epoch : null;
  }

  // The landed-history search (issue #105): every commit on HEAD at or after
  // `sinceEpoch`, with its stable patch-id, in one pass through `git patch-id`.
  // Commits whose patch-id equals `patchId` come back with their messages so
  // the caller can decide (trailer present → landed; absent → orphaned).
  async function commitsByPatchId(
    cwd: string,
    patchId: string,
    sinceEpoch: number,
  ): Promise<{ sha: string; message: string }[]> {
    // A git failure here is an error, never "no commit carries the work":
    // reading it as zero matches would report a landed receipt as orphaned.
    const log = await git(exec, cwd, 'log', `--since=@${sinceEpoch}`, '-p', '--format=%H', 'HEAD');
    if (log.exitCode !== 0) {
      throw new IsolateCatastrophicError('git log -p', `exited ${log.exitCode}: ${log.output}`);
    }
    const id = await gitInput(exec, cwd, log.output, 'patch-id', '--stable');
    if (id.exitCode !== 0) {
      throw new IsolateCatastrophicError('git patch-id', `exited ${id.exitCode}: ${id.output}`);
    }
    const matches: string[] = [];
    for (const line of id.output.split('\n')) {
      const [pid, sha] = line.trim().split(/\s+/);
      if (pid === patchId && sha !== undefined && sha.length > 0) matches.push(sha);
    }
    const out: { sha: string; message: string }[] = [];
    for (const sha of matches) {
      const message = await commitMessageOf(cwd, sha);
      if (message !== null) out.push({ sha, message });
    }
    return out;
  }

  // ── land ─────────────────────────────────────────────────────────────────

  async function landStack(
    landRepoRoot: string,
    refs: readonly string[],
  ): Promise<import('../loop/deps.ts').LandStack> {
    // The branch the user has checked out — landing target. Detached → refuse.
    const br = await git(exec, landRepoRoot, 'symbolic-ref', '--short', '-q', 'HEAD');
    if (br.exitCode !== 0) {
      throw new LandBlockedError('repo HEAD is detached — check out a branch to land onto');
    }
    const branch = br.output.trim();

    // Build the merges in a throwaway detached worktree at the branch tip
    // (same isolation model as node builds); the checkout is untouched until
    // the final fast-forward.
    const tmpBase = await mkdtemp(join(await worktreeBase(landRepoRoot), 'land-'));
    const worktreePath = join(tmpBase, 'wt');
    const add = await worktreeGit(landRepoRoot, 'add', '--detach', worktreePath, branch);
    if (add.exitCode !== 0) {
      await rm(tmpBase, { recursive: true, force: true });
      throw new IsolateCatastrophicError(branch, `git worktree add failed: ${add.output}`);
    }
    const dispose = async (): Promise<void> => {
      const r = await worktreeGit(landRepoRoot, 'remove', '--force', worktreePath);
      if (r.exitCode !== 0) {
        if (!r.output.includes('is not a working tree') && !r.output.includes('not found')) {
          throw new IsolateCatastrophicError(
            'git worktree remove',
            `exited ${r.exitCode}: ${r.output.trim()}`,
          );
        }
      }
      await rm(tmpBase, { recursive: true, force: true });
    };

    try {
      // The tip the stack is built on, read before the first merge: what a
      // land gate's `{base}` resolves to, and the only moment it is knowable.
      const baseSha = await gitMust(exec, worktreePath, 'rev-parse', 'HEAD');

      // issue #175: land composes everything it can. A conflicting merge is
      // aborted and recorded, then the remaining sinks still merge, so every
      // clean sink lands and only the conflicts refuse. Nothing here is
      // published — the conflicts abort the whole landing below.
      const conflicts: LandConflict[] = [];
      for (const ref of refs) {
        const verify = await git(
          exec,
          worktreePath,
          'rev-parse',
          '--verify',
          '--quiet',
          `${ref}^{commit}`,
        );
        if (verify.exitCode !== 0) {
          throw new IsolateCatastrophicError(ref, `ref does not point to a commit`);
        }
        const merge = await git(exec, worktreePath, 'merge', '-m', `pleach: land ${ref}`, ref);
        if (merge.exitCode !== 0) {
          // A conflict must NEVER land — collect the files, abort, record it
          // (the marker-keeping path of isolate() is for node builds only).
          const files = await unmergedPaths(worktreePath);
          await git(exec, worktreePath, 'merge', '--abort');
          if (files.length === 0) {
            // No unmerged files: git refused the merge without a conflict. Most
            // often a merge commit's hook (commit-msg, pre-merge-commit) said
            // no, which is the repository's own gate (D21); git's output names
            // the cause either way (D28).
            throw new LandMergeRefusedError(ref, merge.output);
          }
          conflicts.push({ ref, files });
        }
      }
      if (conflicts.length > 0) {
        // The stack the conflicts are pinned at: the target tip plus every sink
        // that merged cleanly (every conflicting merge was aborted). One commit
        // for the whole group, so the next run rebuilds them all against it.
        const stackSha = await gitMust(exec, worktreePath, 'rev-parse', 'HEAD');
        throw new LandConflictError(conflicts, stackSha);
      }
      // The stack is built and unpublished; the loop gates it in `cwd`, then
      // publishes or disposes. Publish is the ONLY touch on the user's
      // checkout — refused when the branch moved mid-land or uncommitted
      // changes overlap; fail closed, explain.
      return {
        cwd: worktreePath,
        baseSha,
        publish: async (): Promise<{ branch: string; sha: string }> => {
          const tip = await gitMust(exec, worktreePath, 'rev-parse', 'HEAD');
          const ff = await git(exec, landRepoRoot, 'merge', '--ff-only', tip);
          if (ff.exitCode !== 0) {
            throw new LandBlockedError(`fast-forward of '${branch}' refused: ${ff.output.trim()}`);
          }
          return { branch, sha: tip };
        },
        dispose,
      };
    } catch (err) {
      // Building the stack failed — nothing to hand back; clean up here.
      await dispose();
      throw err;
    }
  }

  // ── localOnly / branchUpstream (issue #130) ──────────────────────────────

  // The facts core/local-only.ts computes from, read over local git only (no
  // network). The node/* branches (short name + tip SHA), the commits only
  // they reach (`git rev-list <tips> --not --remotes`, one call), and the
  // remote count. A node branch's tip
  // that is reachable from a remote ref is on that remote; one push of a
  // chain's newest node secures every earlier one, exactly as git sees it.
  async function localOnlyFacts(repoRoot: string): Promise<LocalOnlyFacts> {
    const nodeRefs = await git(
      exec,
      repoRoot,
      'for-each-ref',
      '--format=%(refname:short)%00%(objectname)',
      'refs/heads/node/',
    );
    if (nodeRefs.exitCode !== 0) {
      throw new IsolateCatastrophicError(
        'git for-each-ref refs/heads/node/',
        `exited ${nodeRefs.exitCode}: ${nodeRefs.output}`,
      );
    }
    const nodeBranches: LocalOnlyNodeBranch[] = [];
    for (const line of nodeRefs.output.split('\n')) {
      if (line === '') continue;
      const [name, sha] = line.split('\0');
      if (name === undefined || sha === undefined || name === '' || sha === '') continue;
      nodeBranches.push({ name, sha });
    }

    // Only what no remote holds: the commits reachable from the node tips and
    // from no remote-tracking ref. Its size is the unpushed work, never the
    // repository's history, however many commits the remotes carry.
    let notOnRemote = new Set<string>();
    if (nodeBranches.length > 0) {
      const tips = [...new Set(nodeBranches.map((b) => b.sha))];
      const reach = await git(exec, repoRoot, 'rev-list', ...tips, '--not', '--remotes');
      if (reach.exitCode !== 0) {
        throw new IsolateCatastrophicError(
          'git rev-list --not --remotes',
          `exited ${reach.exitCode}: ${reach.output}`,
        );
      }
      notOnRemote = new Set(reach.output.split('\n').filter((l) => l !== ''));
    }

    const remotes = await git(exec, repoRoot, 'remote');
    if (remotes.exitCode !== 0) {
      throw new IsolateCatastrophicError(
        'git remote',
        `exited ${remotes.exitCode}: ${remotes.output}`,
      );
    }
    const remoteNames = remotes.output.split('\n').filter((l) => l !== '');

    return { nodeBranches, notOnRemote, remotes: remoteNames.length };
  }

  // A branch's upstream and how many commits ahead of it the branch is. A
  // branch with no upstream is the honest `{ upstream: null, ahead: 0 }` — the
  // pure function maps it to `null`, never a number invented for a branch that
  // tracks nothing.
  async function branchUpstream(repoRoot: string, branch: string): Promise<BranchUpstream> {
    const upstream = await git(exec, repoRoot, 'rev-parse', '--abbrev-ref', `${branch}@{upstream}`);
    if (upstream.exitCode !== 0) return { upstream: null, ahead: 0 };
    const name = upstream.output.trim();
    const count = await git(exec, repoRoot, 'rev-list', '--count', `${name}..${branch}`);
    if (count.exitCode !== 0) {
      throw new IsolateCatastrophicError(
        'git rev-list --count',
        `exited ${count.exitCode}: ${count.output}`,
      );
    }
    const ahead = Number(count.output.trim());
    return { upstream: name, ahead: Number.isFinite(ahead) ? ahead : 0 };
  }

  return {
    isolate,
    scanMarkers,
    ignored,
    readFriction,
    readBlocked,
    stage,
    changedSince,
    diffSince,
    numstatSince,
    stagedPaths,
    changedFiles,
    recordTree,
    restoreTree,
    treeDiffPaths,
    commit,
    commitBranch,
    snapshot,
    refSha,
    setRef,
    deleteRef,
    commitMessageOf,
    commitStat,
    isAncestor,
    commitPatchId,
    commitTime,
    commitsByPatchId,
    landStack,
    localOnlyFacts,
    branchUpstream,
  };
}
