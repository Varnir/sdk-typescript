/**
 * `$tx.$data` (Activeledger 5.13.0, build 51300): declareContractData sets it, before signing, on an entry that writes
 * its contract's data, and on nothing else. The contract scan that keeps CONTRACT_DATA_WRITERS complete is
 * contract-data-writers.test.ts, in the contracts' own test suite.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {CONTRACT_DATA_WRITERS, declareContractData, stampExpiry, writesContractData} from '../src/index.js';
import {signPayloadBase64} from '../src/secp-sign.js';

test('every writer entry gets $data: true at the top of $tx, and the same body comes back', () => {
  for (const [contract, entries] of Object.entries(CONTRACT_DATA_WRITERS)) {
    for (const entry of entries) {
      const body = {$namespace: 'varnir', $contract: 'c@1', $entry: entry, $i: {}};
      assert.equal(declareContractData(contract as keyof typeof CONTRACT_DATA_WRITERS, body), body);
      assert.equal((body as {$data?: unknown}).$data, true, `${contract} ${entry}`);
    }
  }
});

test('an entry that does not write contract data is left without $data', () => {
  for (const [contract, entry] of [
    ['Varnir.CryptoTransfer', 'transfer'],
    ['Varnir.CryptoTransfer', 'sign'],
    ['Varnir.CryptoTransfer', 'presign'],
    ['Varnir.Deposit', 'deposit'],
    ['Varnir.Plans', 'configure'], // Plans `configure` writes the config stream, not the contract data
    ['Varnir.Recovery', 'setup'],
    ['Varnir.Invoices', 'create'],
  ] as const) {
    const body = declareContractData(contract, {$entry: entry} as {$entry: string; $data?: boolean});
    assert.equal('$data' in body, false, `${contract} ${entry}`);
    assert.equal(writesContractData(contract, entry), false);
  }
});

test('$data is part of what is signed: the signature changes with it', () => {
  const key = '0x' + '11'.repeat(32);
  const plain = stampExpiry({$namespace: 'varnir', $contract: 'c@1', $entry: 'mod', $i: {}}, 1_900_000_000_000);
  const flagged = declareContractData('Varnir.CryptoTransfer', {...plain});
  assert.equal(flagged.$data, true);
  assert.notEqual(signPayloadBase64(flagged, key), signPayloadBase64(plain, key));
});
