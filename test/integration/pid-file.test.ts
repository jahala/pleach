/**
 * Integration: one holder per pid file, however many ask at once (ledger D80).
 *
 * Every pleach lock and every worker slot is a file that holds its holder's pid.
 * A dead holder's file is taken over, and several processes can find the same
 * dead holder in the same moment.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { takePidFile } from '../../src/seams/pid-file.ts';

const TAKER = join(import.meta.dir, '../fixtures/take-pid-file.ts');

let dir = '';
let path = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pleach-pid-file-'));
  path = join(dir, 'pleach-x.lock');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

// A pid that existed and is gone.
async function deadPid(): Promise<number> {
  const proc = Bun.spawn(['true']);
  await proc.exited;
  return proc.pid;
}

test('of several processes that find one dead holder, one takes its place', async () => {
  for (let round = 0; round < 10; round += 1) {
    await writeFile(path, String(await deadPid()));
    const go = join(dir, `go-${round}`);
    const takers = Array.from({ length: 6 }, () =>
      Bun.spawn(['bun', TAKER, path, go], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' }),
    );
    const readers = takers.map((t) => t.stdout.getReader());
    const said = async (i: number) => new TextDecoder().decode((await readers[i]?.read())?.value);
    // Each says it is ready, then all of them are let go by one file.
    for (const i of takers.keys()) expect(await said(i)).toBe('ready\n');
    await writeFile(go, '');
    const answers = await Promise.all(takers.map((_, i) => said(i)));

    expect(answers.filter((a) => a === 'taken\n')).toHaveLength(1);
    const winner = takers[answers.indexOf('taken\n')];
    expect(await readFile(path, 'utf8')).toBe(String(winner?.pid));

    for (const taker of takers) taker.stdin.end();
    await Promise.all(takers.map((t) => t.exited));
    await rm(path);
  }
});

test('a live holder keeps it, and the refusal names the holder', async () => {
  await writeFile(path, String(process.pid));
  expect(await takePidFile(path)).toEqual({ holder: process.pid });
});

test('release gives it back, and nothing else is left in the folder', async () => {
  const first = await takePidFile(path);
  if (!('release' in first)) throw new TypeError('the file was free');
  await first.release();
  await first.release();
  expect(await readdir(dir)).toEqual([]);
});

test('a takeover whose process died in the middle does not hold the file for ever', async () => {
  const dead = String(await deadPid());
  await writeFile(path, dead);
  await writeFile(`${path}.takeover`, dead);
  const taken = await takePidFile(path);
  expect('release' in taken).toBe(true);
  expect(await readdir(dir)).toEqual(['pleach-x.lock']);
});
