import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { exec } from '../../src/seams/exec.ts';

/**
 * End every worker still alive under an umbel state folder, remove the folder,
 * and fail if there was one: a test must end what it starts.
 *
 * The order matters. umbel finds its sessions through this folder, so a folder
 * removed first leaves its workers running with nobody able to name them. The
 * names come from the folder and not from `umbel ls`, which does not list a
 * worker whose spawn was interrupted. When a kill fails, the folder stays and
 * the error says where it is.
 */
export async function closeUmbelState(bin: string, stateDir: string): Promise<void> {
  const names = await readdir(join(stateDir, 'sessions')).catch(() => []);
  let left: string[] = [];
  if (names.length > 0) {
    const kill = await exec([bin, 'kill', '--json', ...names], {
      cwd: '/tmp',
      env: { UMBEL_STATE: stateDir },
      timeoutMs: 30_000,
    });
    const settled = ['killed', 'already-dead', 'not-found'];
    let outcomes: Array<{ name: string; outcome: string }> = [];
    try {
      outcomes = JSON.parse(kill.stdout);
    } catch {
      // Reported below: no outcome was read for any name.
    }
    if (outcomes.filter((o) => settled.includes(o.outcome)).length !== names.length) {
      throw new Error(`umbel kill exited ${kill.exitCode} on ${stateDir}: ${kill.output.trim()}`);
    }
    left = outcomes.filter((o) => o.outcome === 'killed').map((o) => o.name);
  }
  await rm(stateDir, { recursive: true, force: true });
  if (left.length > 0) throw new Error(`the test left umbel workers alive: ${left.join(', ')}`);
}
