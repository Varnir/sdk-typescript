/**
 * `classifyRejectionMessage` must map Varnir.CryptoTransfer's proposal
 * lifecycle reject strings - the void entry's refusals, and the confirm
 * branch's expiry/voided refusals - to real `VarnirErrorCode`s instead of
 * falling through to the generic CONTRACT_REJECTED bucket.
 *
 * These strings all contain the word "proposal", so the risk this file exists
 * to pin is ORDERING: an earlier branch stealing a message that belongs to a
 * later one. Every case below asserts the exact code, not merely "not
 * CONTRACT_REJECTED".
 *
 * Plain assertions run by tsx, same shape as policy-error-mapping.test.ts.
 */
import {classifyRejectionMessage} from '../src/errors';

let failed = 0;
function check(behaviour: string, ok: boolean, detail?: string) {
  if (ok) console.log(`✔️  PASS  ${behaviour}`);
  else {
    failed++;
    console.error(`❌ FAIL  ${behaviour}${detail ? ` - ${detail}` : ''}`);
  }
}

// Every string below is copied verbatim from Varnir.CryptoTransfer.ts. If the
// contract's wording changes, these must change with it - that is the point.
const cases: Array<[string, string]> = [
  // voteVoid()'s refusals, in the order the contract checks them.
  ['Missing proposal to void', 'VALIDATION'],
  ['Not a proposal', 'NOT_FOUND'],
  ['Proposal Mismatched', 'NOT_FOUND'],
  ['Approved Already', 'ALREADY_SETTLED'],
  ['Voided Already', 'ALREADY_SETTLED'],
  ['No authority to void this proposal', 'NOT_OWNER'],
  // The confirm branch, refusing a proposal that is past its deadline or
  // already retired.
  ['Proposal Expired', 'EXPIRED'],
  ['Proposal Voided', 'ALREADY_SETTLED'],
];

for (const [msg, code] of cases) {
  const actual = classifyRejectionMessage(msg);
  check(`${msg} → ${code}`, actual === code, `got ${actual}`);
}

// Case-insensitivity: the classifier lowercases, and a node may echo the
// rejection wrapped in other text rather than as a bare string.
check(
  'wrapped and re-cased: "Vote Failure - \'Proposal Expired\'" → EXPIRED',
  classifyRejectionMessage(`Vote Failure - "Proposal Expired"`) === 'EXPIRED',
  classifyRejectionMessage(`Vote Failure - "Proposal Expired"`),
);

// Regression: the pre-existing proposal message must keep its old home, and
// must NOT be captured by the broader 'not a proposal' check added alongside
// it ("is not a treasury proposal" does not contain "not a proposal").
check(
  'is not a treasury proposal → NOT_FOUND (unchanged)',
  classifyRejectionMessage('abc is not a treasury proposal on this network.') === 'NOT_FOUND',
);

// Regression: none of the new checks may steal a message that already had a
// home, nor swallow a genuinely unknown contract rejection.
const untouched: Array<[string, string]> = [
  ['Approved Already', 'ALREADY_SETTLED'],
  ['Order has expired', 'EXPIRED'],
  ['Stake permission denied', 'NOT_OWNER'],
  ['POLICY_PER_TX_EXCEEDED', 'POLICY_PER_TX_EXCEEDED'],
  ['Something nobody has seen before', 'CONTRACT_REJECTED'],
];
for (const [msg, code] of untouched) {
  const actual = classifyRejectionMessage(msg);
  check(`unchanged: ${msg} → ${code}`, actual === code, `got ${actual}`);
}

if (failed > 0) {
  console.error(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log('\nAll proposal-lifecycle error-mapping checks passed.');
