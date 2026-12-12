/**
 * listWallets leaves out a frozen or retired wallet (a review finding): its
 * address must not be offered for payment. The gateway answers with the
 * scanner's rows (or its own index, which carries `frozen_at` too).
 */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {VarnirClient} from '../src/varnir-client';

const own = VarnirClient.generateKey();
const identity = VarnirClient.computeIdentity(own.publicKeyHex);
const GATEWAY = 'http://g1.invalid';

test('a frozen or retired wallet is not listed; the live one and its replacement are', async () => {
  const client = new VarnirClient({
    network: 'testnet',
    identity,
    privateKeyHex: own.privateKeyHex,
    endpoints: {gateways: [GATEWAY], ledgerNodes: ['http://node.invalid'], apiBaseUrl: 'http://api.invalid'},
  });
  const rows = [
    {id: 'a'.repeat(64), network: 'sep', symbol: 'ETH', address: '0x' + '1'.repeat(40), key_method: 'mpc-tss', frozen_at: 5, replaced_by: 'b'.repeat(64)},
    {id: 'b'.repeat(64), network: 'sep', symbol: 'ETH', address: '0x' + '2'.repeat(40), key_method: 'mpc-tss', frozen_at: null},
    {id: 'c'.repeat(64), network: 'sep', symbol: 'ETH', address: '0x' + '3'.repeat(40), key_method: 'standard', retired_at: 7},
    {id: 'd'.repeat(64), network: 'sep', symbol: 'ETH', address: '0x' + '4'.repeat(40), key_method: 'standard'},
  ];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    assert.match(String(input), /\/users\/[0-9a-f]{64}\/wallets/);
    return new Response(JSON.stringify(rows), {status: 200, headers: {'content-type': 'application/json'}});
  }) as typeof fetch;
  try {
    const wallets = await client.listWallets();
    assert.deepEqual(wallets.map(w => w.id), ['b'.repeat(64), 'd'.repeat(64)]);
  } finally {
    globalThis.fetch = original;
  }
});
