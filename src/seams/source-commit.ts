import type { ExecFn } from '../loop/deps.ts';
import { gitWith } from './git.ts';

// What decides how pleach behaves. An edit anywhere else runs the same build.
const RUNS = ['src', 'package.json', 'bun.lock'];

// The commit pleach's own source is checked out at, `.dirty` once that source is
// edited, or null when `root` is no checkout of its own: an installed copy sits
// inside somebody else's repository, and that commit would name the wrong code.
export async function sourceCommit(exec: ExecFn, root: string): Promise<string | null> {
  const git = gitWith(exec);
  const [inside, head] = await Promise.all([
    git.run(root, 'rev-parse', '--show-prefix'),
    git.run(root, 'rev-parse', '--short', 'HEAD'),
  ]);
  const isTop = inside.exitCode === 0 && inside.stdout.trim() === '';
  if (!isTop || head.exitCode !== 0) return null;
  const edits = await git.run(root, 'status', '--porcelain', '--', ...RUNS);
  const clean = edits.exitCode === 0 && edits.stdout === '';
  return `${head.stdout.trim()}${clean ? '' : '.dirty'}`;
}
