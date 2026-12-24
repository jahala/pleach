#!/usr/bin/env bun
// Test fixture: a process that takes a pid file the moment a go file appears, so
// a test can set several at one file at once. Says 'ready', then 'taken' or
// 'held', and lives until its stdin closes: a taker that exited would be a dead
// holder for the next one.
import { existsSync } from 'node:fs';
import { takePidFile } from '../../src/seams/pid-file.ts';

const [path, go] = process.argv.slice(2);
if (path === undefined || go === undefined) {
  process.stderr.write('usage: take-pid-file.ts <path> <go-file>\n');
  process.exit(2);
}
process.stdout.write('ready\n');
while (!existsSync(go)) await Bun.sleep(0);
process.stdout.write('release' in (await takePidFile(path)) ? 'taken\n' : 'held\n');
for await (const _ of process.stdin) {
  // Held open by the test.
}
