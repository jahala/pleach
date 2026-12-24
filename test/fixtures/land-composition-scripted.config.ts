import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RunnerSeam, WorkerResult } from 'pleach';
import { gitLedger } from 'pleach/adapters/git';
import type { PleachConfig } from 'pleach/config';

// Issue #176: a real, deterministic RunnerSeam with no LLM, no keys and no
// network. Each worker writes the one file its prompt names. Told that the
// caller and the module disagree, a worker makes the caller agree: the change a
// rebuilt node must make in a file its sibling wrote.

const DISAGREE = /the caller passes \d+, the module takes (\d+)/;

function runner(): RunnerSeam {
  return {
    async spawnWorker(spec) {
      let prompt = '';
      return {
        async send(text: string) {
          prompt = text;
        },
        async wait(): Promise<WorkerResult> {
          const takes = DISAGREE.exec(prompt)?.[1];
          const [, file, count] = /write (\w+\.txt) with (\d+)/.exec(prompt) ?? [];
          if (file === undefined || count === undefined) throw new TypeError('no file to write');
          const [path, text] = takes === undefined ? [file, count] : ['caller.txt', takes];
          await writeFile(join(spec.cwd, path), `${text}\n`);
          return {
            finalMessage: `wrote ${text} into ${path}`,
            filesTouched: [path],
            reason: 'stop',
            telemetry: {},
          };
        },
        kill: () => Promise.resolve(),
      };
    },
  };
}

export default { runner: runner(), ledger: gitLedger() } satisfies PleachConfig;
