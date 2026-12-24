#!/usr/bin/env bun
import { runCli } from './faces/cli.ts';

// The process lives until the verb answers (D63). A runtime ends a process once
// nothing is scheduled in it, and a worker's wait may be only a promise: Bun 1.5
// left mid-run there, with the lock and the worktree behind it.
const alive = setInterval(() => {}, 60_000);
const code = await runCli(process.argv.slice(2));
clearInterval(alive);
process.exit(code);
