import { link, readFile, rename, unlink, writeFile } from 'node:fs/promises';

// A file that says which process holds something: a run's lock (B4), a
// landing's (D18), a worker slot (D79). It exists with its holder's pid inside
// or not at all, and a dead holder's file is taken over by exactly one of those
// who find it (D80).
//
// Taking it:
//   1. link() a file that already holds our pid to the path. It fails when the
//      path exists, so nobody ever reads a file that has no pid yet.
//   2. The path exists and its holder lives: it is held.
//   3. The holder is dead: take `<path>.takeover` the same way, look again, and
//      rename our file over the dead one. The path is never missing meanwhile, so
//      a newcomer cannot slip in, and a second finder sees the new holder.
//
// What is left: a guard whose own process died in step 3 is simply deleted, so
// several finders of a dead holder AND a dead guard can still collide.

export interface PidFile {
  release(): Promise<void>;
}

// Ours, or who has it. 0 stands for a holder that let go or changed while we
// looked, so there is nobody left to name.
export type TakenOrHeld = PidFile | { holder: number };

// A holder can only leave between two looks so many times by chance.
const LOOKS = 5;

export async function takePidFile(path: string): Promise<TakenOrHeld> {
  const own = `${path}.${process.pid}-${Bun.randomUUIDv7()}`;
  await writeFile(own, String(process.pid), 'utf8');
  try {
    for (let look = 0; look < LOOKS; look += 1) {
      if (await linked(own, path)) return pidFile(path);
      const holder = await readPid(path);
      if (holder !== null && isAlive(holder)) return { holder };
      const taken = await takeOver(own, path);
      if (taken !== null) return taken;
    }
    return { holder: 0 };
  } finally {
    await forget(own);
  }
}

// Null when there was nothing to take over after all: look again.
async function takeOver(own: string, path: string): Promise<TakenOrHeld | null> {
  const guard = `${path}.takeover`;
  if (!(await linked(own, guard))) {
    const other = await readPid(guard);
    if (other !== null && isAlive(other)) return { holder: other };
    await forget(guard); // its process died between two file operations
    return null;
  }
  try {
    const text = await readText(path);
    if (text === null) return null;
    const holder = pidIn(text);
    if (holder !== null && isAlive(holder)) return { holder };
    await rename(own, path);
    return pidFile(path);
  } finally {
    await forget(guard);
  }
}

async function linked(own: string, path: string): Promise<boolean> {
  try {
    await link(own, path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
}

function pidFile(path: string): PidFile {
  return { release: () => forget(path) };
}

async function forget(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (err) {
    // Gone already is what was asked for.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    // Let go of between two looks: no text is the answer, and the caller looks again.
    return null;
  }
}

function pidIn(text: string): number | null {
  const pid = Number(text.trim());
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

export async function readPid(path: string): Promise<number | null> {
  const text = await readText(path);
  return text === null ? null : pidIn(text);
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    // No throw → process exists (we may not have permission, but it's live)
    return true;
  } catch (err) {
    // ESRCH → no such process → stale
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false;
    // EPERM → process exists but we can't signal it → live
    return true;
  }
}
