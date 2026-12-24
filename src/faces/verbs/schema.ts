import { planJsonSchema } from '../../core/schema-json.ts';

export function verbSchema(): number {
  process.stdout.write(`${JSON.stringify(planJsonSchema(), null, 2)}\n`);
  return 0;
}
