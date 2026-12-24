/**
 * Integration: what this repository asks of GitHub Actions (ledger D76).
 *
 * GitHub allows Actions for producing, testing, deploying and publishing the
 * repository's own software, and forbids a burden out of proportion to its use.
 * So a workflow here runs because somebody changed something or asked, never on
 * a timer; it can only read; and it cannot hang for hours.
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const DIR = join(import.meta.dir, '../../.github/workflows');
const TRIGGERS = ['pull_request', 'push', 'workflow_dispatch'];
// A run takes under three minutes today. This is what a hung one costs at most.
const MOST_MINUTES = 15;

interface Workflow {
  on: Record<string, unknown>;
  permissions?: Record<string, string>;
  concurrency?: { group: string; 'cancel-in-progress': unknown };
  jobs: Record<string, { 'runs-on': string; 'timeout-minutes'?: number }>;
}

const names = readdirSync(DIR).filter((name) => /\.ya?ml$/.test(name));

test('there are workflows to check', () => {
  expect(names).toContain('ci.yml');
});

for (const name of names) {
  const workflow = Bun.YAML.parse(readFileSync(join(DIR, name), 'utf8')) as Workflow;

  describe(name, () => {
    test('runs on a change or a request, never on a timer', () => {
      expect(Object.keys(workflow.on).filter((on) => !TRIGGERS.includes(on))).toEqual([]);
    });

    test('may only read the repository', () => {
      expect(workflow.permissions).toEqual({ contents: 'read' });
    });

    // On master each commit is its own group, so none loses its run.
    test('stops a pull request run that a newer push has replaced, and no other', () => {
      expect(workflow.concurrency?.group).toContain(
        "github.event_name == 'pull_request' && github.ref || github.sha",
      );
      expect(workflow.concurrency?.['cancel-in-progress']).toBe(true);
    });

    for (const [id, job] of Object.entries(workflow.jobs)) {
      test(`${id}: a hosted Linux runner, for ${MOST_MINUTES} minutes at most`, () => {
        expect(job['runs-on']).toBe('ubuntu-latest');
        expect(job['timeout-minutes'] ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(
          MOST_MINUTES,
        );
      });
    }
  });
}
