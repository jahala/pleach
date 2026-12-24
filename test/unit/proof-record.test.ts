// ledger: D78 — which command may be answered from a proof record, and what a
// verifier's output says about one. The rules are the umbrella's:
// plotplot contracts/delivery.md, "What a gate may trust".
import { describe, expect, test } from 'bun:test';
import { offerRecord, recordPrinted, saysFromRecord } from '../../src/core/proof-record.ts';

const DIGEST = `sha256:${'ab'.repeat(32)}`;
const OTHER = `sha256:${'cd'.repeat(32)}`;

describe('recordPrinted', () => {
  test('reads the one record a passing verifier printed', () => {
    expect(recordPrinted(`page:c1 stamped — tests: 2\n    record: ${DIGEST}\n1 stamped\n`)).toBe(
      DIGEST,
    );
  });

  test('several records name no single one, so none is offered', () => {
    expect(recordPrinted(`record: ${DIGEST}\nrecord: ${OTHER}\n`)).toBeUndefined();
  });

  test.each([
    'no record: the verifier cannot name its revision',
    `the record: ${DIGEST} is quoted mid-line`,
    'record: sha256:abc',
    '',
  ])('%p prints no record', (text) => {
    expect(recordPrinted(text)).toBeUndefined();
  });
});

describe('offerRecord', () => {
  const smoke = "verify page.html --check 1 --runner 'bun test {evidence}'";

  test('the same command is offered the record', () => {
    expect(offerRecord(smoke, smoke, DIGEST)).toBe(`${smoke} --accept-record ${DIGEST}`);
  });

  test('so is the same command asked to say more', () => {
    const audit = `${smoke} --audit-egress`;
    expect(offerRecord(audit, smoke, DIGEST)).toBe(`${audit} --accept-record ${DIGEST}`);
  });

  test.each([
    ['another command', 'weeder check --strict'],
    ['another check of the same page', "verify page.html --check 2 --runner 'bun test {evidence}'"],
    ['less than the command that ran', 'verify page.html --check 1'],
    ['a second command in the same shell line', `${smoke} && echo done`],
    ['a redirection glued to a word', `${smoke} --audit-egress>out`],
    ['a command that does not parse', `${smoke} 'open`],
  ])('%s is run as written', (_name, command) => {
    expect(offerRecord(command, smoke, DIGEST)).toBe(command);
  });
});

test("a claim answered from a record says so in the contract's words", () => {
  expect(saysFromRecord(`tests: 2, from the record of 2026-12-24T10:00:00Z (${DIGEST})`)).toBe(
    true,
  );
  expect(saysFromRecord('tests: 2')).toBe(false);
});
