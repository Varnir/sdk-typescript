/**
 * payoutStatus - the one status wording every surface uses. The case that
 * started it: a Tron payout that failed OUT_OF_ENERGY and was refunded read
 * "Confirmed" in the lists. A failed outcome must read "Failed — refunded"
 * everywhere, and the ledger row's own 'confirmed' must not override it.
 *
 * Plain assertions run by tsx, same shape as withdrawal-hold.test.ts.
 */
import {FAILED_REFUNDED_LABEL, isPayoutOutcome, payoutStatus} from '../src/payout-status';

let failed = 0;
function check(behaviour: string, ok: boolean, detail?: string) {
  if (ok) console.log(`✔️  PASS  ${behaviour}`);
  else {
    failed++;
    console.error(`❌ FAIL  ${behaviour}${detail ? ` - ${detail}` : ''}`);
  }
}
const is = (behaviour: string, got: unknown, want: unknown) =>
  check(behaviour, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);

const pick = (v: ReturnType<typeof payoutStatus>) => [v.tone, v.label, v.final];

// Testnet 2026-11-23: a native payout to a contract that rejects coin sends is
// refused at the estimate, re-checked, then refunded: "Awaiting refund", then
// "Failed — refunded" with the same reason.
{
  const waiting = payoutStatus({status: 'pending', kind: 'withdrawal', refundAt: '10:20 UTC'});
  is('refused payout awaits its refund', pick(waiting), ['held', 'Awaiting refund', false]);
  check('awaiting refund says why and until when', /refused this send/.test(waiting.detail ?? '') && /still refused at 10:20 UTC/.test(waiting.detail ?? '') && !/until/.test(waiting.detail ?? '') && /refunded to your balance automatically/.test(waiting.detail ?? ''), waiting.detail ?? '');
  const done = payoutStatus({status: 'confirmed', outcome: 'failed-on-chain', kind: 'withdrawal', refundAt: '10:20 UTC'});
  is('refused payout, refunded', pick(done), ['failed', FAILED_REFUNDED_LABEL, true]);
  check('refunded keeps the refusal reason', /refused this send/.test(done.detail ?? ''), done.detail ?? '');
  is('accepted after all reads confirmed', pick(payoutStatus({status: 'confirmed', outcome: 'sent', kind: 'withdrawal', refundAt: '10:20 UTC'})), ['confirmed', 'Confirmed', true]);
  is('confirmed with no outcome stays confirmed (review of #1148)', pick(payoutStatus({status: 'confirmed', kind: 'withdrawal', refundAt: '10:20 UTC'})), ['confirmed', 'Confirmed', true]);
  is('a held payment stays held', pick(payoutStatus({status: 'pending', kind: 'withdrawal', hold: 'held', refundAt: '10:20 UTC'})), ['held', 'Held', false]);
  is('no refundAt: unchanged', pick(payoutStatus({status: 'pending', kind: 'withdrawal', refundAt: null})), ['pending', 'Pending', false]);
}

is('pending withdrawal', pick(payoutStatus({status: 'pending', kind: 'withdrawal'})), ['pending', 'Pending', false]);
is('sent withdrawal', pick(payoutStatus({status: 'confirmed', outcome: 'sent', kind: 'withdrawal'})), ['confirmed', 'Confirmed', true]);
is(
  'failed-on-chain beats a row that still says confirmed (the OUT_OF_ENERGY bug)',
  pick(payoutStatus({status: 'confirmed', outcome: 'failed-on-chain', kind: 'withdrawal'})),
  ['failed', FAILED_REFUNDED_LABEL, true],
);
is(
  'failed-on-chain on a failed row',
  pick(payoutStatus({status: 'failed', outcome: 'failed-on-chain', kind: 'withdrawal'})),
  ['failed', 'Failed — refunded', true],
);
is(
  'failed-before-inclusion (cancelled at the nonce / expired)',
  pick(payoutStatus({status: 'failed', outcome: 'failed-before-inclusion', kind: 'withdrawal'})),
  ['failed', 'Failed — refunded', true],
);
is(
  'a failed withdrawal recorded before outcomes were stored still says refunded',
  pick(payoutStatus({status: 'failed', kind: 'withdrawal'})),
  ['failed', 'Failed — refunded', true],
);
is('a failed ledger transfer is just Failed', pick(payoutStatus({status: 'failed', kind: 'l2'})), ['failed', 'Failed', true]);
is('held', pick(payoutStatus({status: 'pending', hold: 'held'})), ['held', 'Held', false]);
is('cancelled hold', pick(payoutStatus({status: 'pending', hold: 'cancelled'})), ['cancelled', 'Cancelled', true]);
is(
  'a released hold falls through to the payout itself',
  pick(payoutStatus({status: 'confirmed', outcome: 'sent', hold: 'released'})),
  ['confirmed', 'Confirmed', true],
);
is('an unknown outcome string is ignored', pick(payoutStatus({status: 'pending', outcome: 'weird'})), ['pending', 'Pending', false]);
check('failed-on-chain detail says Varnir covered the fee', /Varnir covered the network fee/.test(payoutStatus({status: 'failed', outcome: 'failed-on-chain'}).detail ?? ''));
check('failure details say the ledger recorded it', /Recorded on the ledger/.test(payoutStatus({status: 'failed', outcome: 'failed-before-inclusion'}).detail ?? ''));
check('no failed label ever says Confirmed', !['failed-on-chain', 'failed-before-inclusion'].some((o) => payoutStatus({status: 'confirmed', outcome: o}).label.includes('Confirmed')));
check('isPayoutOutcome', isPayoutOutcome('sent') && isPayoutOutcome('failed-on-chain') && !isPayoutOutcome('failed') && !isPayoutOutcome(null));

if (failed) {
  console.error(`\n${failed} payout-status check(s) failed`);
  process.exit(1);
}
console.log('\nAll payout-status checks passed');
