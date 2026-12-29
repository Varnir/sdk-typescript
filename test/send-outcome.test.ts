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

const NOT_CONFIRMED = `Result not confirmed, check ${'c'.repeat(64)} before sending this transaction again`;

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
  // From Activeledger 5.21.0 "Transaction Expired" can follow an attempt that committed: one node, no transport failure.
  const uncommitted = (errors?: string[]) => ({$umid: '', $summary: {total: 1, vote: 0, commit: 0, ...(errors ? {errors} : {})}});
  for (const [name, reply, unknown] of [
    ['"Transaction Expired" from the only node asked', uncommitted(['Transaction Expired : 1798459200000']), true],
    ['"Transaction Exists"', uncommitted([`Transaction Exists : ${'a'.repeat(64)}`]), true],
    ['"Transaction Exists", resent', uncommitted([`Transaction Exists : ${'a'.repeat(64)} (resent as ${'b'.repeat(64)})`]), true],
    ['"Could not check whether"', uncommitted([`Could not check whether ${'a'.repeat(64)} was already accepted, try again shortly`]), true],
    ["onboarding's own \"Deterministic Stream Name Exists\"", uncommitted(['Deterministic Stream Name Exists']), false],
    ['no commits and no errors', uncommitted(), true],
    ['no commits and an empty errors list', uncommitted([]), true],
    ['"Result not confirmed" as the last error', uncommitted(['Vote Failure - "repeat payment: identical to x at 2026-12-28T00:00:00Z"', NOT_CONFIRMED]), true],
    ['"Transaction Expired" after another error', uncommitted(['Busy Locks', 'Transaction Expired : 1']), true],
    ['two ordinary refusals', uncommitted(['Busy Locks', 'Order has expired']), false],
    ['HTTP 500 {error} with no $summary', {error: 'Request Failed'}, true],
    ['only a $umid', {$umid: 'u'}, true],
    ['an empty $summary', {$summary: {}}, true],
    ['null', null, true],
    ["a contract's own expiry", uncommitted(['Order has expired']), false],
  ] as const) {
    const error = await rejectionFrom([reply, REJECTED]);
    check(
      `${name}: thrown at once, ${unknown ? 'as an unknown outcome' : 'as a clean refusal'}`,
      error instanceof LedgerRejection && error.afterTransportFailure === unknown && !/Stream Position/.test(error.message),
    );
  }

  // What the caller gets to act on: the umid to look up, every error, and a code that is never the refusal's.
  const e = (await rejectionFrom([uncommitted(['Vote Failure - "Part-Balance to low : 0 < 1"', NOT_CONFIRMED])])) as LedgerRejection;
  check('"Result not confirmed" keeps its umid, its text and the other errors', e.umid === 'c'.repeat(64) && e.message === NOT_CONFIRMED && e.errors.length === 2);
  check('its code is not that of the refusal beside it', e.code === 'CONTRACT_REJECTED');
  const resent = (await rejectionFrom([uncommitted([`Transaction Exists : ${'a'.repeat(64)} (resent as ${'b'.repeat(64)})`])])) as LedgerRejection;
  check('"Transaction Exists", resent: the umid is the new one', resent.umid === 'b'.repeat(64));
  const both = (await rejectionFrom([uncommitted([`Transaction Exists : ${'a'.repeat(64)}`, NOT_CONFIRMED])])) as LedgerRejection;
  check('"Result not confirmed" wins over another undecided error', both.umid === 'c'.repeat(64) && both.message === NOT_CONFIRMED);
  // Onboarding's answer stays an answer: the id is the key's own, whichever transaction made it.
  const onboard = (await rejectionFrom([uncommitted(['Deterministic Stream Name Exists', NOT_CONFIRMED])])) as LedgerRejection;
  check('"Stream Name Exists" beside it keeps its text and code, flagged', onboard.code === 'ALREADY_SETTLED' && /Stream Name Exists/.test(onboard.message) && onboard.afterTransportFailure);
  const failed500 = (await rejectionFrom([{error: 'Request Failed'}, REJECTED])) as LedgerRejection;
  check('a reply with no $summary says what the node answered', /Request Failed/.test(failed500.message) && /unknown/.test(failed500.message));
  const refused = (await rejectionFrom([REJECTED])) as LedgerRejection;
  check('a clean refusal names no umid', refused.umid === undefined && refused.errors.length === 1);
}
void main();
