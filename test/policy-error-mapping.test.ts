/**
 * Task 5 of the unified-keys Phase 2 SDK work: `classifyRejectionMessage`
 * must map the Phase 1 spend-policy/offledger/scope reject strings (added by
 * Varnir.CryptoTransfer, Varnir.Swap, and the REST scope-check layer) to the
 * matching `VarnirErrorCode`, instead of falling through to the generic
 * CONTRACT_REJECTED bucket. See core-contract.md section 6 and
 * .superpowers/sdd/2026-09-14-unified-keys-phase2-sdk/task-5-brief.md.
 *
 * Plain assertions run by tsx, same shape as errors-idempotency-reserved.test.ts.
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

const cases: Array<[string, string]> = [
  ['POLICY_PER_TX_EXCEEDED', 'POLICY_PER_TX_EXCEEDED'],
  ['POLICY_ASSET_DENIED', 'POLICY_ASSET_DENIED'],
  ['POLICY_RECIPIENT_DENIED', 'POLICY_RECIPIENT_DENIED'],
  ['POLICY_PERIOD_CAP_EXCEEDED', 'POLICY_PERIOD_CAP_EXCEEDED'],
  ['POLICY_COSIGN_REQUIRED', 'POLICY_COSIGN_REQUIRED'],
  ['Off-ledger key: no fund authority', 'NOT_OWNER'],
  ['SCOPE_DENIED: invoices:create', 'SCOPE_DENIED'],
  ["key does not have the 'webhooks:manage' permission", 'SCOPE_DENIED'],
];

for (const [msg, code] of cases) {
  const actual = classifyRejectionMessage(msg);
  check(`${msg} → ${code}`, actual === code, actual);
}

// Regression: unrelated messages must still classify exactly as before -
// the new checks must not steal a message that already had a home.
check(
  'unrelated balance message still INSUFFICIENT_BALANCE',
  classifyRejectionMessage('Part-Balance to low') === 'INSUFFICIENT_BALANCE',
  classifyRejectionMessage('Part-Balance to low'),
);

if (failed) {
  console.error(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log('\nAll policy-error-mapping checks passed');
