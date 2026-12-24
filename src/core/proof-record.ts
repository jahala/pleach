import { shellOperatorRefusal, toArgv } from './argv.ts';

// A tree is proven once (D78). A verifier that ran a claim's evidence writes a
// proof record and prints its digest; a later gate that names the digest is
// answered from the record when nothing in its key has changed, and executes
// otherwise. The rules are the umbrella's: plotplot contracts/delivery.md, "What
// a gate may trust". Whether a record fits is the verifier's to decide. Which
// command may be offered one is decided here.

// The audit executes again when the first execution was shorter than this: a
// second run is cheap, and worth more than the time it takes.
export const AUDIT_READS_FROM_MS = 60_000;

const PRINTED = /^[ \t]*record: (sha256:[0-9a-f]{64})[ \t]*$/gm;

// The digest a passing gate printed. A verifier takes one digest, so a gate that
// proved several claims has none to pass on, and all of them execute again.
export function recordPrinted(stdout: string): string | undefined {
  const digests = [...stdout.matchAll(PRINTED)].map((m) => m[1]);
  return digests.length === 1 ? digests[0] : undefined;
}

// `command`, offered the record that `proven` printed. Only the same command, or
// the same one with more arguments, asks the same question; any other is run as
// it was written. The flag goes last, so what follows must be plain arguments: an
// auditor runs the line in a shell.
export function offerRecord(command: string, proven: string, digest: string): string {
  return asksTheSame(command, proven) ? `${command} --accept-record ${digest}` : command;
}

const PLAIN = /^[\w@%+=:,./{}-]+$/;

function asksTheSame(command: string, proven: string): boolean {
  if (command === proven) return true;
  if (!command.startsWith(`${proven} `)) return false;
  try {
    return (
      shellOperatorRefusal(proven) === null &&
      toArgv(command.slice(proven.length)).every((word) => PLAIN.test(word))
    );
  } catch {
    // Quoting that does not close: nothing can be added to such a line.
    return false;
  }
}

// Whether a verifier answered from a record, in the contract's own words.
export function saysFromRecord(said: string): boolean {
  return said.includes('from the record of ');
}
