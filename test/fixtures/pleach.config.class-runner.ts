// A runner written as a class with private state, and a cast in front of it.
import type { PleachConfig } from '../../src/index.ts';
import type { RunnerSeam, Worker } from '../../src/loop/deps.ts';

class SessionRunner implements RunnerSeam {
  readonly #live = new Set(['pl-one']);

  async spawnWorker(): Promise<Worker> {
    throw new Error('this fixture only reaps');
  }

  async reap(session: string): Promise<'killed' | 'gone'> {
    return this.#live.delete(session) ? 'killed' : 'gone';
  }
}

const config: PleachConfig = {
  runner: new SessionRunner(),
  ledger: { readClosed: async () => new Map(), emitVerdict: async () => ({ closed: false }) },
  casts: { opus: { provider: 'claude' } },
};

export default config;
