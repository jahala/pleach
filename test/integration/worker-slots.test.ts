/**
 * Integration: one pool of worker slots per repository, on the real file system
 * (ledger D79, issue #178). Two pools stand for two `pleach run` processes; the
 * e2e test runs two real ones.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkerSlots } from '../../src/loop/deps.ts';
import { sweepStaleLocks } from '../../src/seams/clean.ts';
import { workerSlots } from '../../src/seams/worker-slots.ts';
import { createRepo, gitIn } from '../support/git-repo.ts';

let repo = '';
let cleanup: () => Promise<void> = () => Promise.resolve();
const pools: WorkerSlots[] = [];

const pool = (cap: number, root = repo): WorkerSlots => {
  const opened = workerSlots(root, cap);
  pools.push(opened);
  return opened;
};
const slotFiles = async () =>
  (await readdir(join(repo, '.git'))).filter((f) => f.startsWith('pleach-slot'));

beforeEach(async () => {
  ({ path: repo, cleanup } = await createRepo());
});

afterEach(async () => {
  for (const opened of pools.splice(0)) await opened.close();
  await cleanup();
});

test('two runs never hold more slots together than the cap', async () => {
  const one = pool(3);
  const two = pool(3);
  expect(await one.take()).not.toBeNull();
  expect(await one.take()).not.toBeNull();
  const third = await two.take();
  expect(third).not.toBeNull();
  expect(await one.take()).toBeNull();
  expect(await two.take()).toBeNull();

  await third?.release();
  expect(await two.take()).not.toBeNull();
});

test('a run in a linked worktree draws from the same pool', async () => {
  const linked = join(tmpdir(), `pleach-linked-${process.pid}-${Bun.randomUUIDv7()}`);
  await gitIn(repo, 'worktree', 'add', '--detach', linked);
  try {
    expect(await pool(1).take()).not.toBeNull();
    expect(await pool(1, linked).take()).toBeNull();
  } finally {
    await gitIn(repo, 'worktree', 'remove', linked);
  }
});

// Without this, a run with many nodes takes back each slot it frees before the
// other run looks again, and the other never starts.
test('a run that holds a slot lets a run with none go first', async () => {
  const busy = pool(2);
  const slot = await busy.take();
  await busy.take();
  const waiting = pool(2);
  expect(await waiting.take()).toBeNull();

  await slot?.release();
  expect(await busy.take()).toBeNull();
  const got = await waiting.take();
  expect(got).not.toBeNull();

  // It has one now, so the pool is open to both again.
  await got?.release();
  expect(await busy.take()).not.toBeNull();
});

test('a run that stops waiting stops holding the others back', async () => {
  const busy = pool(1);
  const slot = await busy.take();
  const waiting = pool(1);
  expect(await waiting.take()).toBeNull();
  await waiting.close();

  await slot?.release();
  expect(await busy.take()).not.toBeNull();
});

test('a dead run holds no slot and is not waited for', async () => {
  const gone = Bun.spawn(['true']);
  await gone.exited;
  await writeFile(join(repo, '.git/pleach-slot-0.lock'), String(gone.pid));
  await writeFile(join(repo, `.git/pleach-slot-wait-${gone.pid}-x.lock`), String(gone.pid));
  expect(await pool(1).take()).not.toBeNull();
});

test('nothing is left when the runs have ended, and clean sweeps what a killed one left', async () => {
  const one = pool(1);
  await one.take();
  await pool(1).take();
  for (const opened of pools.splice(0)) await opened.close();
  expect(await slotFiles()).toEqual([]);

  const gone = Bun.spawn(['true']);
  await gone.exited;
  await writeFile(join(repo, '.git/pleach-slot-4.lock'), String(gone.pid));
  await writeFile(join(repo, `.git/pleach-slot-wait-${gone.pid}-x.lock`), String(gone.pid));
  expect((await sweepStaleLocks(repo)).removed).toHaveLength(2);
  expect(await slotFiles()).toEqual([]);
});
