/**
 * Integration: the real tend2 prints, and answers from, the proof record pleach
 * passes on (ledger D78; plotplot contracts/delivery.md, "What a gate may
 * trust"). The loop tests hold what pleach offers; this holds that the two sides
 * speak the same words. Skipped where tend2 is not installed, as in CI: its
 * repository is private.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { toArgv } from '../../src/core/argv.ts';
import { extractAuditJson } from '../../src/core/audit-egress.ts';
import { AuditResultSchema } from '../../src/core/plan.ts';
import { offerRecord, recordPrinted, saysFromRecord } from '../../src/core/proof-record.ts';
import { exec } from '../../src/seams/exec.ts';
import { createRepo, gitIn } from '../support/git-repo.ts';

const PAGE = `<!doctype html><html><body>
<script type="text/markdown" id="loop">
# One claim

## Goal
A claim whose evidence says how often it ran.

## Tests
- [ ] (code) the count is kept · evidence/count.sh
</script></body></html>
`;
// Counts its own runs outside the tree, so a run changes nothing it proves.
const EVIDENCE = '#!/bin/bash\necho run >> "$(git rev-parse --git-dir)/runs"\necho "ok 1 - ran"\n';

const VERIFY =
  "tend2 verify garden/one.tend2.html --repo-root . --force --check 1 --runner 'bash {evidence}'";

let repo = '';
let cleanup: () => Promise<void> = () => Promise.resolve();

beforeEach(async () => {
  ({ path: repo, cleanup } = await createRepo());
  await mkdir(join(repo, 'garden'));
  await mkdir(join(repo, 'evidence'));
  await writeFile(join(repo, 'garden/one.tend2.html'), PAGE);
  await writeFile(join(repo, 'evidence/count.sh'), EVIDENCE);
  await gitIn(repo, 'add', 'garden/one.tend2.html', 'evidence/count.sh');
});

afterEach(async () => {
  await cleanup();
});

const run = (command: string) => exec(toArgv(command), { cwd: repo, timeoutMs: 60_000 });
const runs = async () =>
  (await readFile(join(repo, '.git/runs'), 'utf8')).split('\n').filter(Boolean).length;

test.skipIf(Bun.which('tend2') === null)(
  'the audit reads the record on the same tree and executes on another',
  async () => {
    const smoke = await run(VERIFY);
    expect({ exitCode: smoke.exitCode, output: smoke.output }).toMatchObject({ exitCode: 0 });
    const record = recordPrinted(smoke.stdout);
    if (record === undefined) throw new TypeError(`no record printed:\n${smoke.output}`);
    expect(await runs()).toBe(1);

    const offered = offerRecord(`${VERIFY} --audit-egress`, VERIFY, record);
    const read = await run(offered);
    const { verdicts } = AuditResultSchema.parse(extractAuditJson(read.stdout));
    expect(verdicts).toMatchObject([{ check: 'c1', verdict: 'pass' }]);
    expect(verdicts[0]?.reasons.some(saysFromRecord)).toBe(true);
    expect(await runs()).toBe(1);

    await writeFile(join(repo, 'other.txt'), 'the tree is another one now\n');
    const executed = await run(offered);
    expect(executed.exitCode).toBe(0);
    expect(saysFromRecord(executed.stdout)).toBe(false);
    expect(await runs()).toBe(2);
  },
);
