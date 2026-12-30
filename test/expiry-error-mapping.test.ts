/**
 * `classifyRejectionMessage` must tell "your key lapsed" from "that is not
 * your key".
 *
 * Activeledger 4.8.0's permissionsChecker went to the trouble of splitting
 * these: an expired authority rejects with code 1235, reason "Input Signature
 * Expired" / "Output Signature Expired", where a key that simply is not an
 * authority still rejects with 1220 "... Signature Incorrect". Collapsing the
 * two sends a caller to re-provision a key that only needed re-dating.
 *
 * The risk this file exists to pin is ORDERING. The expiry check sits one
 * branch ABOVE the NOT_OWNER family - which owns "Incorrect Signing Key" and
 * "Stake permission ..." - and these are the two rejections most likely to be
 * reworded into each other's shape. Every case asserts the exact code, and
 * the regression block asserts that nothing already classified moved.
 *
 * Plain assertions run by tsx, same shape as
 * proposal-lifecycle-error-mapping.test.ts.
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

// Verbatim from activeprotocol's permissionsChecker: one template,
// `${this.inputs ? "Input" : "Output"} Signature ${expired ? "Expired" :
// "Incorrect"}`. Both sides are produced, so both are asserted.
const cases: Array<[string, string]> = [
  ['Input Signature Expired', 'EXPIRED'],
  ['Output Signature Expired', 'EXPIRED'],
  // Its 1220 sibling must NOT move - this is the whole point of the split.
  ['Input Signature Incorrect', 'CONTRACT_REJECTED'],
  ['Output Signature Incorrect', 'CONTRACT_REJECTED'],
  // scanner-web's REST refusals, from the scanner's ledger-scopes.ts.
  // Their EXACT wording is load-bearing: these strings are the only reason a
  // REST expiry failure buckets as EXPIRED rather than the generic
  // CONTRACT_REJECTED. If a reword over there breaks this test, that is the
  // test doing its job - re-point the matcher, do not loosen it.
  ['This key has expired. Add it to the identity again with a later expiry, or use another key.', 'EXPIRED'],
  ["This key's expiry could not be read, so it cannot be used. Add it to the identity again with a valid expiry.", 'EXPIRED'],
];

for (const [msg, code] of cases) {
  const actual = classifyRejectionMessage(msg);
  check(`${msg} → ${code}`, actual === code, `got ${actual}`);
}

// Case-insensitivity, and the wrapped form a node actually echoes.
check(
  'wrapped and re-cased: "Vote Failure - \'Input Signature Expired\'" → EXPIRED',
  classifyRejectionMessage(`Vote Failure - "Input Signature Expired"`) === 'EXPIRED',
  classifyRejectionMessage(`Vote Failure - "Input Signature Expired"`),
);

// ORDERING: the new check runs BEFORE the NOT_OWNER block, so prove it steals
// nothing from it. Every NOT_OWNER phrase, asserted unchanged.
const notOwnerUntouched = [
  'Stake Permission Error - Read Only 9000',
  'Incorrect Signing Key',
  'AFX Missing',
  'This key is read-only and cannot move funds',
  'No owner found',
  'No contract authority',
  'No authority to void this proposal',
  'Off-ledger key cannot move funds',
];
for (const msg of notOwnerUntouched) {
  const actual = classifyRejectionMessage(msg);
  check(`ordering: ${msg} → NOT_OWNER (unchanged)`, actual === 'NOT_OWNER', `got ${actual}`);
}

// And that the new check is narrow: it must not swallow the OTHER EXPIRED
// messages into itself by accident, nor capture anything unrelated.
const untouched: Array<[string, string]> = [
  ['Proposal Expired', 'EXPIRED'],
  ['Order has expired', 'EXPIRED'],
  ['Approved Already', 'ALREADY_SETTLED'],
  ['Part-Balance to low', 'INSUFFICIENT_BALANCE'],
  ['POLICY_PER_TX_EXCEEDED', 'POLICY_PER_TX_EXCEEDED'],
  ['Something nobody has seen before', 'CONTRACT_REJECTED'],
];
for (const [msg, code] of untouched) {
  const actual = classifyRejectionMessage(msg);
  check(`unchanged: ${msg} → ${code}`, actual === code, `got ${actual}`);
}

// Varnir.Keys' own expiry refusals are contract-level "no"s with clear text,
// deliberately left in the fallback bucket rather than given codes of their
// own: the SDK refuses all four client-side first, as VALIDATION, so these
// are only ever seen by a caller that bypassed it. Pinned so a later change
// to the taxonomy is a deliberate one.
const contractRefusals = [
  'Key Expiry Invalid - expire must be an absolute ISO 8601 instant with an explicit zone, e.g. 2030-01-01T00:00:00Z',
  'Key Expiry Invalid - expire must be in the future',
  'Key Expiry Refused - the owner key cannot be given an expiry',
  'Keys - add names the owner key: adding it again would replace it and leave the identity without that owner',
  "Key Expiry Refused - this is the identity's last authority without an expiry, and every authority expiring would lock the identity out",
];
for (const msg of contractRefusals) {
  const actual = classifyRejectionMessage(msg);
  check(`contract refusal → CONTRACT_REJECTED: ${msg.slice(0, 48)}...`, actual === 'CONTRACT_REJECTED', `got ${actual}`);
}

if (failed > 0) {
  console.error(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log('\nAll authority-expiry error-mapping checks passed.');
