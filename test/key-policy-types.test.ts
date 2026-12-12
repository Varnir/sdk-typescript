import {VarnirError} from '../src/errors';
import type {SpendPolicy, KeyRestrictions} from '../src/varnir-client';

let failed = 0;
function check(b: string, ok: boolean, d?: string) {
  if (ok) console.log(`✔️  PASS  ${b}`);
  else { failed++; console.error(`❌ FAIL  ${b}${d ? ` - ${d}` : ''}`); }
}

const codes = [
  'POLICY_PER_TX_EXCEEDED', 'POLICY_ASSET_DENIED', 'POLICY_RECIPIENT_DENIED',
  'POLICY_PERIOD_CAP_EXCEEDED', 'POLICY_COSIGN_REQUIRED', 'SCOPE_DENIED',
] as const;
for (const c of codes) {
  const e = new VarnirError(c, `msg ${c}`);
  check(`VarnirError carries code ${c}`, e.code === c && e.message === `msg ${c}`);
  check(`${c} is not blindly retryable`, e.retryable === false);
}

const policy: SpendPolicy = {
  version: 1,
  coSignOver: '500000000',
  rules: {
    'TRX-NILE:#native': {perTxMax: '100000000', periodCap: '500000000', windowMs: 86400000},
    'SEP:#native': {perTxMax: '50000000000000000'},
  },
  recipients: ['identityA'],
  assetsAllowlisted: true,
};
const restrictions: KeyRestrictions = {version: 1, scopes: ['invoices:create'], policy};
check(
  'SpendPolicy round-trips to the contract JSON shape',
  JSON.parse(JSON.stringify(restrictions)).policy.rules['TRX-NILE:#native'].windowMs === 86400000
    && restrictions.policy!.coSignOver === '500000000',
);

if (failed > 0) { console.error(`\n${failed} type check(s) failed`); process.exit(1); }
console.log('\nAll key-policy-type checks passed');
