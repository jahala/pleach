import { receiptPrefix } from '../../core/receipt.ts';
import { verifyReceipt } from '../../loop/receipt-verify.ts';
import { receiptDeps } from '../config.ts';
import type { Flags } from '../flags.ts';

export async function verbReceipt(nodeId: string, flags: Flags): Promise<number> {
  const check = await verifyReceipt(nodeId, receiptDeps(flags.repoRoot), flags.repoRoot);
  const receipt = 'receipt' in check ? check.receipt : undefined;
  const degraded = receipt?.facts.degraded ?? [];

  if (check.outcome === 'pass' && receipt !== undefined) {
    const landed =
      check.landedAs !== undefined
        ? ` — landed as ${check.landedAs}${
            check.resolvedBy === 'patch-id'
              ? check.trailer === false
                ? " (resolved by patch-id; the commit lacks the receipt's trailer)"
                : ' (resolved by patch-id)'
              : ''
          }`
        : '';
    process.stderr.write(
      `pleach: receipt PASS — ${nodeId} ${receipt.derived} (receipt-sha256 ${receiptPrefix(receipt.sha256)}…)${landed}\n`,
    );
    for (const d of degraded) process.stderr.write(`pleach:   degraded: ${d}\n`);
  } else if (check.outcome !== 'pass') {
    process.stderr.write(
      `pleach: receipt ${check.outcome.toUpperCase()} — ${nodeId}: ${check.detail}\n`,
    );
  }
  // Every close before this one (D17), newest first — the verdict above is the
  // latest close's; these are what the node closed as on the way there.
  for (const prior of check.history) {
    process.stderr.write(
      'missing' in prior
        ? `pleach:   previous ${receiptPrefix(prior.sha256)}… — no receipt file for it in the store\n`
        : `pleach:   previous ${receiptPrefix(prior.sha256)}… ${prior.status} ${prior.derived}\n`,
    );
  }

  process.stdout.write(
    `${JSON.stringify({
      node: nodeId,
      outcome: check.outcome,
      ...(receipt !== undefined
        ? { derived: receipt.derived, sha256: receipt.sha256, degraded }
        : {}),
      ...(check.outcome === 'pass' && check.landedAs !== undefined
        ? { landedAs: check.landedAs }
        : {}),
      ...(check.outcome === 'pass' && check.resolvedBy !== undefined
        ? { resolvedBy: check.resolvedBy }
        : {}),
      ...(check.outcome === 'pass' && check.trailer !== undefined
        ? { trailer: check.trailer }
        : {}),
      history: check.history,
      ...(check.outcome !== 'pass' ? { detail: check.detail } : {}),
    })}\n`,
  );
  // PASS is the only success; TAMPERED is a definite negative (1). ORPHANED and
  // UNDERIVABLE both prove nothing either way (2).
  return check.outcome === 'pass' ? 0 : check.outcome === 'tampered' ? 1 : 2;
}
