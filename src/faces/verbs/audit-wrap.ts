import { OUTPUT_TAIL_LINES, renderAuditResultBlock } from '../../core/audit-egress.ts';
import { UsageError } from '../../core/errors.ts';
import { exec } from '../../seams/exec.ts';
import type { Flags } from '../flags.ts';

// issue #149 — turn an ordinary check into an audit-egress block. Runs the
// command argv-style (no shell, through the exec seam like the other gates) and
// prints exactly one fenced tend-audit-result block holding a valid
// AuditResult. The block is the verdict: this verb exits 0 when a block was
// printed, never to report the check passed — the egress reads the block, not
// the exit code.
export async function verbAuditWrap(command: string[], flags: Flags): Promise<number> {
  if (command.length === 0) {
    throw new UsageError(
      "audit-wrap: a command is required after `--` (e.g. audit-wrap -- bash -lc 'npm test')",
    );
  }
  const { output, exitCode } = await exec(command, { cwd: process.cwd() });
  const tail = output.split('\n').slice(-OUTPUT_TAIL_LINES).join('\n');
  const check = flags.check ?? command.join(' ');
  process.stdout.write(`${renderAuditResultBlock(check, exitCode, tail)}\n`);
  return 0;
}
