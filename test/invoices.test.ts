/**
 * Invoices (S8.4): the pure helpers mirror Varnir.Invoices and Varnir.Deposit. Hand-computed figures from the
 * reference model in the invoice-fees decision (1% service with a 0.25 minimum, 0.5% invoice deposit
 * fee, 6-decimal USDT), and the same refusals the ledger gives.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {LEDGER_TX_TTL_MS} from '../src/expiry';
import {buildInvoiceCancel, buildInvoiceCreate, invoiceIdOf, invoiceIndexKey, invoiceQuote, invoiceTermsFor, nextFreeInvoiceAmount, openInvoicesOf} from '../src/invoices';

const USDT = '9b28202c90af764ffa36279857a6d7cd928bb06c';
const KEY = `TRX-NILE:${USDT}`;
const RULE = {service: {bps: 100, assets: {[KEY]: {min: '250000', flat: '0'}}}, deposit: {bps: 50, assets: {[KEY]: {min: '100000', flat: '0'}}}};
const CEILING = {service: {bps: 120, assets: {[KEY]: {min: '500000', flat: '100000'}}}, deposit: {bps: 100, assets: {[KEY]: {min: '500000', flat: '0'}}}, version: 1};
const master = (o: Record<string, unknown> = {}) => ({feeConfig: {version: 3, shards: 4, rates: {}, invoiceFee: RULE}, invoiceFeeCeiling: CEILING, ...o});
const TERMS = {service: {bps: 100, min: '250000', flat: '0'}, deposit: {bps: 50, min: '100000', flat: '0'}};

test('the index key is the ledger\'s: canonical network, hex token lower case without 0x', () => {
  assert.equal(invoiceIndexKey('TRX-NILE', USDT, '100'), `niles:${USDT}:100`);
  assert.equal(invoiceIndexKey('SEP', '0x' + 'AB'.repeat(20), '1'), invoiceIndexKey('sep', 'ab'.repeat(20), '1'));
  assert.equal(invoiceIndexKey('TRX-NILE', undefined, '7'), 'niles:#native:7');
});

test('the invoice id is sha256(umid + "invoice"), as the engine derives the new stream', () => {
  assert.equal(invoiceIdOf('u1'), createHash('sha256').update('u1invoice').digest('hex'));
});

test('wallet reuse: $100 open, $101 free; 100-102 open names 103; expired entries do not count', () => {
  const now = 1000;
  const w = {openInvoices: {[invoiceIndexKey('TRX-NILE', USDT, '100')]: {invoiceId: 'a', expires: 2000}}};
  assert.equal(nextFreeInvoiceAmount(w, 'TRX-NILE', USDT, '101', now), null);
  assert.equal(nextFreeInvoiceAmount(w, 'TRX-NILE', USDT, '100', now), '101');
  const three = {openInvoices: Object.fromEntries(['100', '101', '102'].map((a) => [invoiceIndexKey('TRX-NILE', USDT, a), {invoiceId: a, expires: 2000}]))};
  assert.equal(nextFreeInvoiceAmount(three, 'niles', USDT, '100', now), '103');
  assert.equal(nextFreeInvoiceAmount(w, 'TRX-NILE', USDT, '100', 2000), null);
  assert.deepEqual(openInvoicesOf(three, now).map((e) => e.invoiceId), ['100', '101', '102']);
  assert.deepEqual(openInvoicesOf(three, 2000), []);
});

test('a reserved entry (a held ledger payment, payinvoice) stays taken and open past its expiry, as openIndexOf keeps it', () => {
  // Varnir.Invoices openIndexOf (plan 2026-11-27-invoices-paid-by-ledger-transfer.md §6): an entry carrying
  // `reserved: <l2.hold id>` is kept past `expires`, so create refuses its amount as INVOICE_AMOUNT_TAKEN.
  const HOLD = 'd'.repeat(64);
  const k = (a: string) => invoiceIndexKey('TRX-NILE', USDT, a);
  const w = {
    openInvoices: {
      [k('100')]: {invoiceId: 'a', expires: 2000, reserved: HOLD}, // reserved, read after its expiry below
      [k('101')]: {invoiceId: 'b', expires: 2000}, // plain, expired at 2000
      [k('102')]: {invoiceId: 'c', expires: 5000}, // plain, unexpired
    },
  };
  const after = 3000;
  assert.equal(nextFreeInvoiceAmount(w, 'TRX-NILE', USDT, '100', after), '101', 'reserved past expiry is taken; the expired 101 is free');
  assert.equal(nextFreeInvoiceAmount(w, 'TRX-NILE', USDT, '101', after), null, 'an expired, unreserved entry is free');
  assert.deepEqual(openInvoicesOf(w, after), [
    {key: k('100'), invoiceId: 'a', expires: 2000, reserved: HOLD},
    {key: k('102'), invoiceId: 'c', expires: 5000},
  ]);
  // Before expiry the reserved entry is open as any other, and names its hold.
  assert.deepEqual(openInvoicesOf(w, 1000).map((e) => [e.invoiceId, e.reserved]), [['a', HOLD], ['b', undefined], ['c', undefined]]);
  // A run through a reserved amount skips it: 100 reserved (expired), 102 open, asking 102 names 103.
  assert.equal(nextFreeInvoiceAmount(w, 'TRX-NILE', USDT, '102', after), '103');
  // Once the hold ends (released: the entry is gone; cancelled: `reserved` dropped) the expired amount is free again.
  const { [k('100')]: _gone, ...rest } = w.openInvoices;
  assert.equal(nextFreeInvoiceAmount({openInvoices: {...rest, [k('100')]: {invoiceId: 'a', expires: 2000}}}, 'TRX-NILE', USDT, '100', after), null);
});

test('the terms a tenancy invoice snapshots: the rule at the version, clamped to Varnir\'s ceiling', () => {
  assert.deepEqual(invoiceTermsFor(master(), 3, 'TRX-NILE', USDT), TERMS);
  // The previous config, by its version.
  assert.deepEqual(invoiceTermsFor({...master({feeConfig: {version: 4, shards: 4, rates: {}}}), previousFeeConfig: {version: 3, invoiceFee: RULE}}, 3, 'TRX-NILE', USDT), TERMS);
  // A lower ceiling clamps; a deposit part at 0 drops out.
  assert.deepEqual(invoiceTermsFor(master({invoiceFeeCeiling: {service: {bps: 80, assets: {[KEY]: {min: '200000', flat: '0'}}}, deposit: {bps: 0, assets: {}}}}), 3, 'TRX-NILE', USDT), {service: {bps: 80, min: '200000', flat: '0'}, deposit: null});
});

test('the ledger\'s refusals: no rule, an unlisted asset, a ceiling with no minimum (never 0)', () => {
  assert.throws(() => invoiceTermsFor(master({feeConfig: {version: 3}}), 3, 'TRX-NILE', USDT), /set no invoice fee/);
  assert.throws(() => invoiceTermsFor(master(), 3, 'TRX-NILE', '#native'), /does not invoice TRX-NILE:#native/);
  assert.throws(() => invoiceTermsFor(master({invoiceFeeCeiling: undefined}), 3, 'TRX-NILE', USDT), /allows no service fee minimum/);
  assert.throws(() => invoiceTermsFor(master(), 9, 'TRX-NILE', USDT), /set no invoice fee/);
});

test('the quote the payer sees: 100 USDT pays 1.00 service and 0.50 deposit, the merchant receives 98.50', () => {
  assert.deepEqual(invoiceQuote(TERMS, '100000000'), {gross: '100000000', serviceFee: '1000000', depositFee: '500000', merchantReceives: '98500000'});
  // The minimum: 10 USDT pays 0.25 service (1% would be 0.10) and 0.10 deposit (0.5% would be 0.05).
  assert.deepEqual(invoiceQuote(TERMS, '10000000'), {gross: '10000000', serviceFee: '250000', depositFee: '100000', merchantReceives: '9650000'});
  // Never more than half, the service fee first.
  assert.deepEqual(invoiceQuote(TERMS, '300000'), {gross: '300000', serviceFee: '150000', depositFee: '0', merchantReceives: '150000'});
  // A hub invoice takes nothing.
  assert.deepEqual(invoiceQuote(null, '5'), {gross: '5', serviceFee: '0', depositFee: '0', merchantReceives: '5'});
  assert.throws(() => invoiceQuote(TERMS, '1.5'), /whole-number/);
});

test('the unsigned transactions: a hub create, a tenancy create with the signed terms, a cancel', () => {
  const hub = buildInvoiceCreate({contract: 'c'.repeat(64), creator: 'a', wallet: 'w', network: 'TRX-NILE', token: USDT, amount: '100', expires: 9});
  assert.deepEqual(hub, {$namespace: 'varnir', $contract: 'c'.repeat(64) + '@1', $entry: 'create', $expire: hub.$expire, $i: {owner: {$stream: 'a', invoice: {network: 'TRX-NILE', token: USDT, amount: '100', expires: 9}}}, $o: {wallet: {$stream: 'w'}}});
  const t = buildInvoiceCreate({contract: 'c'.repeat(64), creator: 'a', wallet: 'w', network: 'TRX-NILE', token: USDT, amount: '100', expires: 9, tenant: {id: 't', version: 3, shardId: 's', fees: TERMS}});
  assert.deepEqual(t.$i.owner.tenant, {id: 't', version: 3, maxFee: '0', invoiceFee: TERMS});
  assert.deepEqual(t.$i.tenant, {$stream: 's'});
  assert.deepEqual(buildInvoiceCancel({contract: 'c', creator: 'a', invoice: 'i', wallet: 'w'}).$o, {invoice: {$stream: 'i'}, wallet: {$stream: 'w'}});
});

test('a member-signed tenancy create names the shard as an unsigned output ($o.tenant), never both, and carries $expire', () => {
  const t = buildInvoiceCreate({contract: 'c'.repeat(64), creator: 'a', wallet: 'w', network: 'TRX-NILE', token: USDT, amount: '100', expires: 9, tenant: {id: 't', version: 3, shardId: 's', fees: TERMS, memberSigned: true}});
  assert.deepEqual(t.$o, {wallet: {$stream: 'w'}, tenant: {$stream: 's'}});
  assert.equal('tenant' in t.$i, false);
  assert.deepEqual(t.$i.owner.tenant, {id: 't', version: 3, maxFee: '0', invoiceFee: TERMS});
  assert.ok(Number.isSafeInteger(t.$expire) && t.$expire > Date.now() && t.$expire <= Date.now() + LEDGER_TX_TTL_MS);
  const g = buildInvoiceCreate({contract: 'c'.repeat(64), creator: 'a', wallet: 'w', network: 'TRX-NILE', token: USDT, amount: '100', expires: 9, tenant: {id: 't', version: 3, shardId: 's', fees: TERMS, memberSigned: false}});
  assert.deepEqual(g.$i.tenant, {$stream: 's'});
  assert.deepEqual(g.$o, {wallet: {$stream: 'w'}});
});

test('a tag-free tenancy create carries no tenancy hint: the shard unsigned in $o.tenant and the signed terms in invoice.fees', () => {
  const t = buildInvoiceCreate({contract: 'c'.repeat(64), creator: 'a', wallet: 'w', network: 'TRX-NILE', token: USDT, amount: '100', expires: 9, tenant: {id: 't', version: 3, shardId: 's', fees: TERMS, memberSigned: true, tagFree: true}});
  assert.deepEqual(t.$i, {owner: {$stream: 'a', invoice: {network: 'TRX-NILE', token: USDT, amount: '100', expires: 9, fees: TERMS}}});
  assert.deepEqual(t.$o, {wallet: {$stream: 'w'}, tenant: {$stream: 's'}});
  assert.equal(JSON.stringify(t).includes('"t"'), false, 'the tenancy id is not sent');
  assert.ok(Number.isSafeInteger(t.$expire) && t.$expire > Date.now() && t.$expire <= Date.now() + LEDGER_TX_TTL_MS);
});

test('REGRESSION (S8.4 re-review HIGH): create and cancel carry $expire inside the signed body, within the ledger window', () => {
  const before = Date.now();
  const create = buildInvoiceCreate({contract: 'c'.repeat(64), creator: 'a', wallet: 'w', network: 'TRX-NILE', token: USDT, amount: '100', expires: 9});
  const cancel = buildInvoiceCancel({contract: 'c', creator: 'a', invoice: 'i', wallet: 'w'});
  for (const tx of [create, cancel]) {
    assert.ok(Number.isSafeInteger(tx.$expire), 'stamped');
    assert.ok(tx.$expire > before && tx.$expire <= Date.now() + LEDGER_TX_TTL_MS, 'in (now, now + LEDGER_TX_TTL_MS]');
  }
});
