import assert from 'node:assert/strict';
import test from 'node:test';

import {advancedOfferedOn, advancedSupportedOn} from '../src/advanced-wallets.js';

test('testnet: Advanced on EVM and Tron networks, by any spelling', () => {
  for (const code of ['sep', 'SEP', 'niles', 'TRX-NILE', 'tbnb', 'tBNB']) {
    assert.equal(advancedOfferedOn(code, 'testnet'), true, code);
  }
});

test('Solana is never offered Advanced', () => {
  for (const code of ['sol', 'soldev', 'SOLDEV']) {
    assert.equal(advancedOfferedOn(code, 'testnet'), false, code);
    assert.equal(advancedOfferedOn(code, 'production'), false, code);
  }
});

test('Bitcoin is offered Advanced on testnet, not in production while MPC_ENABLED is off', () => {
  for (const code of ['btc-testnet4', 'btc-signet', 'BTC-SIGNET']) {
    assert.equal(advancedOfferedOn(code, 'testnet'), true, code);
    assert.equal(advancedOfferedOn(code, 'production'), false, code);
  }
  assert.equal(advancedOfferedOn('btc', 'production'), false);
});

test('production offers nothing while MPC_ENABLED is off; unknown networks fail closed', () => {
  assert.equal(advancedOfferedOn('eth', 'production'), false);
  assert.equal(advancedOfferedOn('trx', 'production'), false);
  assert.equal(advancedOfferedOn('no-such-chain', 'testnet'), false);
});

test('advancedSupportedOn: chain support alone, ignoring the environment switch', () => {
  assert.equal(advancedSupportedOn('eth'), true);
  assert.equal(advancedSupportedOn('niles'), true);
  assert.equal(advancedSupportedOn('soldev'), false);
  assert.equal(advancedSupportedOn('btc-signet'), true);
  assert.equal(advancedSupportedOn('no-such-chain'), false);
});
