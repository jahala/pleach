import type { Receipt } from './receipt.ts';

// When a quarantine branch has done its job (D75). It keeps what a failed node
// wrote, so the next run can resume it and a person can read it. A later close of
// the same node takes its place, and from then on pleach never reads it again.

// A `quarantine/<id>` branch as the repository holds it.
export interface QuarantineBranch {
  branch: string;
  sha: string;
  message: string;
  // The worktree that has it checked out.
  openAt?: string;
}

// The node the branch may belong to and the receipt its commit names. A node id
// may itself end in `.2`, as a busy branch's fallback does, so both are possible.
export function claimOf({ branch, message }: QuarantineBranch): {
  nodes: string[];
  receiptSha256: string | undefined;
} {
  const name = branch.replace(/^quarantine\//, '');
  const receiptSha256 = /^receipt-sha256: ([0-9a-f]{64})$/m.exec(message)?.[1];
  return { nodes: [...new Set([name, name.replace(/\.[234]$/, '')])], receiptSha256 };
}

// Why the branch must stay, or undefined when it may go. `wrote` is the receipt
// of the close that made it and `latest` the node's newest.
export function reasonToKeep(
  { sha, openAt }: QuarantineBranch,
  wrote: Receipt | null,
  latest: Receipt | null,
): string | undefined {
  if (wrote === null || wrote.refs?.quarantineSha !== sha) {
    return 'its tip is not a tree pleach recorded';
  }
  if (latest === null || latest.sha256 === wrote.sha256) return "it is the node's latest work";
  if (latest.facts.source !== wrote.facts.source) {
    return `the node's latest close belongs to another plan (${latest.facts.source})`;
  }
  if (latest.derived === 'quarantined' && latest.refs?.quarantineSha === undefined) {
    return "the node's later attempts kept no tree";
  }
  if (openAt !== undefined) return `it is checked out at ${openAt}`;
  return undefined;
}
