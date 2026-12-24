import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RunnerSeam } from 'pleach';
import { gitLedger } from 'pleach/adapters/git';
import type { PleachConfig } from 'pleach/config';

// Issue #178: a cap for the whole repository, set where every run of it reads
// it. The runner is real and deterministic: each worker writes one file, named
// by its prompt.

const runner: RunnerSeam = {
  async spawnWorker(spec) {
    let file = '';
    return {
      async send(text: string) {
        file = /write (\S+\.txt)/.exec(text)?.[1] ?? 'unnamed.txt';
      },
      async wait() {
        await writeFile(join(spec.cwd, file), 'built\n');
        return { finalMessage: file, filesTouched: [file], reason: 'stop', telemetry: {} };
      },
      kill: () => Promise.resolve(),
    };
  },
};

export default { runner, ledger: gitLedger(), maxWorkers: 2 } satisfies PleachConfig;
