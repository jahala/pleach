// pleach's side of contracts/delivery.md in jahala/plotplot, the page tend and
// pleach both cite so they never disagree about whose file is whose (issue #112):
//
//   - scratch is never collected into a node's commit;
//   - a whole-map artefact (a badge, a rendered index) is never delivered by a
//     node's gate, and is re-earned at land, on the merged stack.
//
// The contract also keeps every new file under `.plotplot/` out. pleach leaves
// out the friction journal and whatever the repository ignores there; any other
// new file is delivered, so a gate setting a worker plants shows in the diff.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlanSchema } from '../../src/core/plan.ts';
import { buildDeps } from '../../src/faces/config.ts';
import type { RunnerSeam } from '../../src/loop/deps.ts';
import { landPlan } from '../../src/loop/land.ts';
import { runPlan } from '../../src/loop/run-plan.ts';
import { createRepo, gitIn } from '../support/git-repo.ts';

let repo = '';
let outside = '';
let cleanup: () => Promise<void> = () => Promise.resolve();

beforeEach(async () => {
  ({ path: repo, cleanup } = await createRepo());
  outside = await mkdtemp(join(tmpdir(), 'pleach-delivery-'));
});
afterEach(async () => {
  await rm(outside, { recursive: true, force: true });
  await cleanup();
});

const runner: RunnerSeam = {
  spawnWorker: () => Promise.reject(new TypeError('a command node spawns no worker')),
};
const filesAt = async (ref: string) =>
  (await gitIn(repo, 'ls-tree', '-r', '--name-only', ref)).split('\n');

test('scratch stays out of the commit, and the index is rendered again at land', async () => {
  // Building a page leaves probes in scratch. The gate renders the index of every
  // page it can see, and keeps a copy of each rendering outside the tree.
  const renderings = join(outside, 'renderings');
  await writeFile(
    join(repo, 'page.sh'),
    'mkdir -p .loop-scratch .plotplot/friction\n' +
      "echo probe > .loop-scratch/probe\necho '{}' > .plotplot/friction/2026-12.jsonl\n" +
      'echo "$1" > "$1.page"\n',
  );
  await writeFile(
    join(repo, 'render.sh'),
    `ls *.page | tr '\\n' ' ' > index.txt\ncat index.txt >> '${renderings}'\necho >> '${renderings}'\n`,
  );
  await gitIn(repo, 'add', 'page.sh', 'render.sh');
  await gitIn(repo, 'commit', '-m', 'how a page is made');

  const ledger = new Map<string, string | null>();
  const deps = buildDeps({
    repoRoot: repo,
    redaction: 'off',
    runner,
    ledger: {
      readClosed: async () => ledger,
      emitVerdict: async (v) => {
        ledger.set(v.node, v.evidence.diffRef ?? null);
        return { closed: true };
      },
    },
  });
  const plan = PlanSchema.parse({
    goal: 'two pages and one index',
    source: 'delivery-contract',
    nodes: ['a', 'b'].map((id) => ({
      id,
      work: { command: `sh page.sh ${id}` },
      accept: { smoke: 'sh render.sh' },
    })),
  });

  expect((await runPlan(plan, deps, { repoRoot: repo })).closed).toEqual(['a', 'b']);
  const seed = ['init.txt', 'page.sh', 'render.sh'];
  expect(await filesAt('node/a')).toEqual(['a.page', ...seed]);
  expect(await filesAt('node/b')).toEqual(['b.page', ...seed]);

  await landPlan(plan, deps, { repoRoot: repo });
  const rendered = (await readFile(renderings, 'utf8')).trim().split('\n');
  expect(rendered.map((line) => line.trim())).toEqual(['a.page', 'b.page', 'a.page b.page']);
  expect(await filesAt('HEAD')).toEqual(['a.page', 'b.page', ...seed]);
});
