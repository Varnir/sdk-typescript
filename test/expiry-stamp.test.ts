/**
 * Every transaction this package signs carries `$tx.$expire`, stamped BEFORE
 * signing (the expiry-enforcement design): an
 * Activeledger 5.1 hybrid refuses to relay one without it, and without it a
 * resend gets a new umid instead of being caught as a duplicate.
 *
 * Covers the shared helper the rest of the repo imports, and the two raw
 * transports (`/node`, `/web`), whose onboardKey used the SDK's own
 * buildOnboardKeyTx (no `$expire`) and whose signTransaction signed whatever
 * body it was given.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {LEDGER_TX_TTL_MS, ensureExpiry, stampExpiry} from '../src/index.js';
import {NodeTransport, KeyType as NodeKeyType} from '../src/node-transport.js';
import {WebTransport, KeyType as WebKeyType} from '../src/web-transport.js';

test('the shared TTL is three minutes', () => {
  assert.equal(LEDGER_TX_TTL_MS, 3 * 60 * 1000);
});

test('stampExpiry stamps now + TTL and returns the same body; a fixed expireAt wins', () => {
  const before = Date.now();
  const body: {$contract: string; $expire?: number} = {$contract: 'c'};
  assert.equal(stampExpiry(body), body);
  assert.ok(body.$expire! >= before + LEDGER_TX_TTL_MS && body.$expire! <= Date.now() + LEDGER_TX_TTL_MS);
  assert.equal(stampExpiry({$contract: 'c'} as {$expire?: number}, 1234).$expire, 1234);
});

test('ensureExpiry stamps a body without one and keeps one the caller set', () => {
  assert.ok(typeof ensureExpiry({$contract: 'c'} as {$expire?: number}).$expire === 'number');
  assert.equal(ensureExpiry({$contract: 'c', $expire: 42}).$expire, 42);
});

const TARGET = {protocol: 'http', host: 'node.invalid', port: 5260};
// A secp256k1 key from each transport's own SDK: its signing is deterministic (RFC 6979), so equal bytes sign equal.
const transports = [
  {name: 'NodeTransport', make: () => new NodeTransport(TARGET), newKey: (label: string) => new NodeTransport(TARGET).generateKey(label, true, NodeKeyType.EllipticCurve)},
  {name: 'WebTransport', make: () => new WebTransport(TARGET), newKey: (label: string) => new WebTransport(TARGET).generateKey(label, true, WebKeyType.EllipticCurve)},
];

for (const {name, make, newKey} of transports) {
  test(`${name}.signTransaction stamps $expire before it signs, and keeps a caller's`, async () => {
    const key: any = await newKey('owner');
    key.identity = 'a'.repeat(64);
    const signed: any = await make().signTransaction({$tx: {$contract: 'c', $namespace: 'n', $i: {}}, $sigs: {}} as any, key);
    assert.equal(typeof signed.$tx.$expire, 'number');
    assert.equal(typeof signed.$sigs[key.identity], 'string');
    // What the SDK signer is handed already carries it, so the signature covers it.
    const transport: any = make();
    let atSigning: any;
    const real = transport.txHandler;
    transport.txHandler = {signTransaction: (body: any, k: any) => ((atSigning = JSON.parse(JSON.stringify(body.$tx))), real.signTransaction(body, k))};
    await transport.signTransaction({$tx: {$contract: 'c'}, $sigs: {}} as any, key);
    assert.equal(typeof atSigning.$expire, 'number');
    // A co-signer must never add $expire to a body someone already signed: it would void their signature.
    await assert.rejects(
      make().signTransaction({$tx: {$contract: 'c'}, $sigs: {other: 'sig'}} as any, key),
      /body has signatures but no \$expire/,
    );
    const cosigned: any = await make().signTransaction({$tx: {$contract: 'c', $expire: 9}, $sigs: {other: 'sig'}} as any, key);
    assert.equal(cosigned.$tx.$expire, 9);
    assert.equal(cosigned.$sigs.other, 'sig');
    const kept: any = await make().signTransaction({$tx: {$contract: 'c', $expire: 7}, $sigs: {}} as any, key);
    assert.equal(kept.$tx.$expire, 7);
  });

  test(`${name}.onboardKey sends an onboard carrying $expire, self-signed under the key name`, async () => {
    const transport: any = make();
    const sent: any[] = [];
    transport.connection = {sendTransaction: async (tx: any) => (sent.push(tx), {$streams: {new: [{id: 'f'.repeat(64)}]}})};
    const key: any = await newKey('gateway');
    await transport.onboardKey(key);
    assert.equal(sent.length, 1);
    const tx = sent[0];
    assert.equal(tx.$selfsign, true);
    assert.equal(tx.$tx.$contract, 'onboard');
    assert.equal(tx.$tx.$namespace, 'default');
    assert.deepEqual(tx.$tx.$i, {gateway: {publicKey: key.key.pub.pkcs8pem, type: key.type}});
    assert.equal(typeof tx.$tx.$expire, 'number');
    assert.equal(typeof tx.$sigs.gateway, 'string');
    assert.equal(key.identity, 'f'.repeat(64));
  });

  test(`${name}.onboardKey refuses a response that created no identity`, async () => {
    const transport: any = make();
    transport.connection = {sendTransaction: async () => ({$summary: {errors: ['nope']}})};
    await assert.rejects(transport.onboardKey(await newKey('gateway')), /created no identity: nope/);
  });
}
