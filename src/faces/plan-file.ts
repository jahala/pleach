import { readFile } from 'node:fs/promises';
import { PlanInvalidError, UsageError } from '../core/errors.ts';
import { type Plan, PlanSchema } from '../core/plan.ts';

export async function readPlan(path: string): Promise<Plan> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    throw new UsageError(`cannot read plan file '${path}'`);
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new UsageError(`plan file '${path}' is not valid JSON`);
  }
  const parsed = PlanSchema.safeParse(json);
  if (!parsed.success) {
    throw new PlanInvalidError(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`));
  }
  return parsed.data;
}
