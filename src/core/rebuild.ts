// The rebuild pin a refused landing leaves, on a sink that conflicts with a
// sibling (issue #116) or breaks the composition (D77). The commit of the stack
// without it is kept alive under this ref, so the next `pleach run` can rebuild
// the node there instead of the operator merging by hand outside the record. One
// home for the ref name: the landing writes it, the next run reads it, and the
// close or the landing that settles the node clears it.

export const REBUILD_REFS = 'refs/pleach/rebuild/';

export function rebuildRef(id: string): string {
  return `${REBUILD_REFS}${id}`;
}

// The check that was red on the stack a landing was refused for.
export interface StackRed {
  command: string;
  outputTail: string;
}

// The red `node` was pinned at `stackSha` for, read from the journal's lines.
// Undefined for a conflict, or when the journal no longer holds the refusal: the
// rebuild then says only what git can.
export function pinnedRed(
  lines: readonly Record<string, unknown>[],
  node: string,
  stackSha: string,
): StackRed | undefined {
  const line = lines
    .filter((l) => l.event === 'land-culprit' && l.node === node && l.stackSha === stackSha)
    .at(-1);
  if (typeof line?.command !== 'string' || typeof line.outputTail !== 'string') return undefined;
  return { command: line.command, outputTail: line.outputTail };
}
