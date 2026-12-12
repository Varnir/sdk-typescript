/**
 * Whether sendToAnyNode treats a ledger response as success or failure.
 *
 * Plain assertions run by tsx, same shape as selection.test.ts - this package
 * has no test runner to hang a jest config off. Exits non-zero on the first
 * failure so `pnpm test` fails the task.
 *
 * The three summaries below are real, captured from a four-node local network
 * rather than invented, because the distinction they encode is the whole
 * point: a node that is one revision behind votes no and reports an error
 * while the other three carry the transaction to commit. Reading the error
 * alone says the payment failed when it did not, and a caller that retries on
 * that then makes the payment twice.
 */
import {LedgerRejection, sendToAnyNode} from '../src/send-to-any-node';

let failed = 0;

async function expectOutcome(behaviour: string, body: unknown, expected: 'returns' | 'throws') {
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(body), {status: 200, headers: {'content-type': 'application/json'}})) as typeof fetch;
  let actual: 'returns' | 'throws';
  try {
    await sendToAnyNode(['http://node.invalid'], {});
    actual = 'returns';
  } catch {
    actual = 'throws';
  } finally {
    globalThis.fetch = original;
  }
  if (actual === expected) {
    console.log(`✔️  PASS  ${behaviour}`);
  } else {
    failed++;
    console.error(`❌ FAIL  ${behaviour} - expected it to ${expected}, it ${actual}`);
  }
}

async function main() {
  await expectOutcome(
    'accepts a clean commit',
    {$umid: 'u', $summary: {total: 3, vote: 3, commit: 1}, $streams: {new: [{id: 's', name: 'identity'}], updated: []}},
    'returns',
  );

  await expectOutcome(
    'rejects a transaction no node committed',
    {
      $umid: 'u',
      $summary: {total: 4, vote: 0, commit: 0, errors: ['Vote Failure - "Part-Balance to low : 0 < 1500000"']},
      $streams: {new: [], updated: []},
    },
    'throws',
  );

  // The case this exists for.
  await expectOutcome(
    'accepts a transaction that committed while one node reported an error',
    {
      $umid: 'u',
      $summary: {total: 4, vote: 3, commit: 1, errors: ['Input Stream Position Incorrect (3-a:2-b !== 1-c:1-d - Local)']},
      $streams: {new: [{id: 's', name: 'transfer.multisign'}], updated: []},
    },
    'returns',
  );

  await expectOutcome(
    'rejects an error carrying no summary to justify it',
    {$umid: 'u', $summary: {errors: ['Stream(s) not found']}, $streams: {new: [], updated: []}},
    'throws',
  );

  await expectAfterTransportFailure();

  if (failed > 0) {
    console.error(`\n${failed} send-outcome check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll send-outcome checks passed');
}


const REJECTED = {
  $umid: 'u',
  $summary: {total: 4, vote: 0, commit: 0, errors: ['Input Stream Position Incorrect (3-a:2-b !== 1-c:1-d - Local)']},
  $streams: {new: [], updated: []},
};

/** Runs sendToAnyNode against nodes whose fetch answers per `replies` in order (an Error = transport failure). */
async function rejectionFrom(replies: (unknown | Error)[]): Promise<unknown> {
  const original = globalThis.fetch;
  let call = 0;
  globalThis.fetch = (async () => {
    const reply = replies[call++];
    if (reply instanceof Error) throw reply;
    return new Response(JSON.stringify(reply), {status: 200, headers: {'content-type': 'application/json'}});
  }) as typeof fetch;
  try {
    await sendToAnyNode(replies.map((_, i) => `http://node${i}.invalid`), {});
    return null;
  } catch (error) {
    return error;
  } finally {
    globalThis.fetch = original;
  }
}

function check(behaviour: string, ok: boolean) {
  if (ok) {
    console.log(`✔️  PASS  ${behaviour}`);
  } else {
    failed++;
    console.error(`❌ FAIL  ${behaviour}`);
  }
}

// Node 1 may have committed and only lost its reply; node 2's "no" is then
// possibly a duplicate/stale refusal, so the caller must not read it as clean.
async function expectAfterTransportFailure() {
  const plain = await rejectionFrom([REJECTED]);
  check(
    'a plain rejection is not flagged afterTransportFailure',
    plain instanceof LedgerRejection && plain.afterTransportFailure === false,
  );
  const afterTimeout = await rejectionFrom([new Error('The operation was aborted'), REJECTED]);
  check(
    'a rejection after an earlier node timed out is flagged afterTransportFailure',
    afterTimeout instanceof LedgerRejection && afterTimeout.afterTransportFailure === true,
  );
  check(
    'the flagged rejection keeps its classified code',
    afterTimeout instanceof LedgerRejection && afterTimeout.code === 'CONTRACT_REJECTED',
  );
}
void main();
