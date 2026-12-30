/**
 * The refusals added with the testnet owner-only gates (the owner-only gates notes) map to the taxonomy:
 * the two "exactly one stake-100 owner key" refusals are NOT_OWNER (the key set lacks the authority), and the two
 * request-shape refusals (Onboard extraIdentities, Recovery carryKeys stakes) are VALIDATION. The strings are the
 * contracts' exact wording, as the node relays it.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {classifyRejectionMessage} from '../src/errors';

const CASES: Array<[string, string]> = [
  ['Owner send needs exactly one stake-100 owner key: co-sign keys cannot add up to the owner', 'NOT_OWNER'],
  ['Maker: an owner trade needs exactly one stake-100 owner key; co-sign keys cannot add up to the owner', 'NOT_OWNER'],
  ['Party A: an owner trade needs exactly one stake-100 owner key; co-sign keys cannot add up to the owner', 'NOT_OWNER'],
  // Reads as NOT_OWNER in every SDK already: they all match "incorrect signing key".
  ['Onboard - incorrect signing key: the key being onboarded must sign the transaction itself ($selfsign, $i.otk)', 'NOT_OWNER'],
  ['Onboard - extraIdentities is not accepted; add further keys with Varnir.Keys after onboarding', 'VALIDATION'],
  ['Recovery start - carryKeys may only name stake-0 or stake-80 keys', 'VALIDATION'],
];

for (const [message, code] of CASES) {
  test(`${code}: ${message}`, () => {
    assert.equal(classifyRejectionMessage(message), code);
    assert.equal(classifyRejectionMessage(`Contract rejected: ${message}`), code, 'wrapped as the node relays it');
  });
}

test('the unchanged owner-gate strings keep their buckets', () => {
  assert.equal(classifyRejectionMessage('Repeat override needs the owner key'), 'NOT_OWNER');
  assert.equal(classifyRejectionMessage('Only a stake-100 key may change the token registry'), 'CONTRACT_REJECTED');
});
