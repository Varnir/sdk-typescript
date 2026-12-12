/**
 * Runs the shared deposit-fee vectors (../sdk-python/tests/vectors/deposit-fee.json) against this package, so the file
 * the other ports copy cannot drift from the reference, and pins the reference model of the tenant deposit-fee
 * design (§3.1) with hand-computed values, so the generator cannot pin a wrong formula.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {depositFeeCharged, parseDepositFeeRule, quoteDepositFee} from '../src/tenant-tag';

const vectors = JSON.parse(readFileSync(new URL('../vectors/deposit-fee.json', import.meta.url), 'utf8')) as {
  quotes: Array<{name: string; rule: any; assetKey: string; amount: string; first: boolean; expected: string | {error: true}}>;
  charged: Array<{name: string; wallet: any; current: any; ceiling: any; assetKey: string; amount: string; expected: string}>;
  parses: Array<{name: string; state: any; expected: unknown}>;
};

test('the vectors are present', () => {
  // Exact counts: a case dropped or added without updating this guard (and every port's) must fail loudly.
  assert.equal(vectors.quotes.length, 33);
  assert.equal(vectors.charged.length, 43);
  assert.equal(vectors.parses.length, 32);
});

test('the reference model, computed by hand (0.1%, min 0.10, activation 0.50 on 6-decimal USDT)', () => {
  const K = 'TRX-NILE:TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf';
  const rule = {bps: 10, assets: {[K]: {min: '100000', activation: '500000'}}};
  assert.equal(quoteDepositFee(rule, K, '100000000', true), '600000'); // 0.10 + 0.50
  assert.equal(quoteDepositFee(rule, K, '1000000000', false), '1000000'); // 0.1% of 1000
  assert.equal(quoteDepositFee(rule, K, '50000000', false), '100000'); // the minimum
  assert.equal(quoteDepositFee(rule, K, '1000000', true), '500000'); // 0.60 capped at half of 1 USDT
  assert.equal(quoteDepositFee(rule, 'SEP:#native', '1000000', true), '0'); // no row
  assert.equal(quoteDepositFee(rule, K, '0', true), '0');
  // A higher current rule never reaches a wallet that saw the lower one; a turned-off rule charges nothing.
  const ceiling = {bps: 100, assets: {[K]: {min: '100000', activation: '500000'}}};
  const T = 'a'.repeat(64);
  const wallet = {tenant: T, depositFeeRule: {tenantId: T, version: 1, ...rule}, depositFeeActivated: 'e'.repeat(64)};
  assert.equal(depositFeeCharged(wallet, {...rule, bps: 50}, ceiling, K, '1000000000'), '1000000');
  assert.equal(depositFeeCharged(wallet, null, ceiling, K, '1000000000'), '0');
  // The activation is derived from the wallet: charged once, before depositFeeActivated is set.
  assert.equal(depositFeeCharged({...wallet, depositFeeActivated: undefined}, rule, ceiling, K, '100000000'), '600000');
  // A snapshot of another tenant than the wallet's is not charged (Varnir.Deposit tdRuleOf).
  assert.equal(depositFeeCharged({...wallet, tenant: 'b'.repeat(64)}, rule, ceiling, K, '1000000000'), '0');
  // A checksum-case EVM token is looked up in lower case, as the ledger stores the rows (tdAssetKey).
  const E = 'SEP:0x1c7d4b196cb0c7b01d743fbc6116a902379c7238';
  assert.equal(quoteDepositFee({bps: 10, assets: {[E]: rule.assets[K]}}, 'SEP:0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', '1000000000', false), '1000000');
});

for (const c of vectors.quotes) {
  test(`quote vector: ${c.name}`, () => {
    if (typeof c.expected === 'string') assert.equal(quoteDepositFee(c.rule, c.assetKey, c.amount, c.first), c.expected);
    else assert.throws(() => quoteDepositFee(c.rule, c.assetKey, c.amount, c.first));
  });
}

for (const c of vectors.charged) {
  test(`charged vector: ${c.name}`, () => {
    assert.equal(depositFeeCharged(c.wallet, c.current, c.ceiling, c.assetKey, c.amount), c.expected);
  });
}

for (const c of vectors.parses) {
  test(`parse vector: ${c.name}`, () => {
    assert.deepEqual(parseDepositFeeRule(c.state), c.expected);
  });
}
