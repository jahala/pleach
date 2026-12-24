import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { exec } from '../seams/exec.ts';
import { sourceCommit } from '../seams/source-commit.ts';

const ROOT = new URL('../../', import.meta.url);

// The release, from the package.json shipped beside this source. Unreadable → an
// honest dev marker.
export async function pleachVersion(): Promise<string> {
  try {
    const raw = await readFile(new URL('package.json', ROOT), 'utf8');
    const v = (JSON.parse(raw) as { version?: unknown }).version;
    return typeof v === 'string' ? v : '0.0.0-dev';
  } catch {
    return '0.0.0-dev';
  }
}

// The code that ran, for a run's first line and every receipt (D72): the release
// and, from a checkout, its commit, written as semver build metadata.
export async function pleachBuild(): Promise<string> {
  const [version, commit] = await Promise.all([
    pleachVersion(),
    sourceCommit(exec, fileURLToPath(ROOT)),
  ]);
  return commit === null ? version : `${version}+${commit}`;
}
