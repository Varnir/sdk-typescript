/**
 * The SDK's chain table reads the network registry (@varnir/network-codes)
 * and still says exactly what it said when it was a hand table: these
 * literals are the pre-registry values. The core.json golden vectors pin the
 * same numbers for the six ports.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {VARNIR_CHAINS, networkFacts, tryNetworkFacts} from '../src/index.js';

test('nativeSendGasReserve is unchanged and comes from the registry', () => {
  assert.equal(VARNIR_CHAINS.sep.nativeSendGasReserve, '100000000000000');
  assert.equal(VARNIR_CHAINS.niles.nativeSendGasReserve, '1100000');
  assert.equal(VARNIR_CHAINS.tbnb.nativeSendGasReserve, '500000000000000');
  for (const chain of ['sep', 'niles', 'tbnb'] as const) {
    assert.equal(VARNIR_CHAINS[chain].nativeSendGasReserve, networkFacts(chain).nativeGasReserve);
  }
});

test('the chain table agrees with the registry on every shared fact', () => {
  for (const [chain, config] of Object.entries(VARNIR_CHAINS)) {
    const facts = networkFacts(chain);
    assert.equal(config.ledgerCode, facts.ledger, chain);
    assert.equal(config.nativeDecimals, facts.nativeDecimals, chain);
    assert.equal(config.nativeSymbol, facts.nativeSymbol, chain);
    assert.equal(config.label, facts.label, chain);
    assert.equal(config.poolSymbol, facts.pool?.symbol, chain);
  }
});

test('the registry is re-exported for the phone wallet', () => {
  assert.equal(tryNetworkFacts('tBNB')?.chainId, 97);
  assert.equal(tryNetworkFacts('nonsense'), null);
});

test('the chain table and the testnet chain list equal the old hand tables exactly', async () => {
  const {VARNIR_NETWORKS} = await import('../src/index.js');
  assert.deepEqual(VARNIR_CHAINS, {
    sep: {label: 'Ethereum Sepolia', ledgerCode: 'SEP', poolSymbol: 'eth', nativeSymbol: 'ETH', nativeDecimals: 18, nativeSendGasReserve: '100000000000000'},
    niles: {label: 'Tron Nile', ledgerCode: 'TRX-NILE', poolSymbol: 'trx', nativeSymbol: 'TRX', nativeDecimals: 6, nativeSendGasReserve: '1100000'},
    tbnb: {label: 'BNB Smart Chain Testnet', ledgerCode: 'tBNB', poolSymbol: 'eth', nativeSymbol: 'BNB', nativeDecimals: 18, nativeSendGasReserve: '500000000000000'},
    // Gate G5 (2026-09-29): the first Phase C pool. Code = ledger code, no alias.
    'base-sepolia': {label: 'Base Sepolia', ledgerCode: 'base-sepolia', poolSymbol: 'eth', nativeSymbol: 'ETH', nativeDecimals: 18, nativeSendGasReserve: '720000000000000'},
    'arb-sepolia': {label: 'Arbitrum Sepolia', ledgerCode: 'arb-sepolia', poolSymbol: 'eth', nativeSymbol: 'ETH', nativeDecimals: 18, nativeSendGasReserve: '1800000000000000'},
    'polygon-amoy': {label: 'Polygon Amoy', ledgerCode: 'polygon-amoy', poolSymbol: 'eth', nativeSymbol: 'POL', nativeDecimals: 18, nativeSendGasReserve: '24000000000000000'},
    // Named, but not a testnet chain until its registry entry is enabled.
    'btc-testnet4': {label: 'Bitcoin Testnet4', ledgerCode: 'btc-testnet4', poolSymbol: 'btc', nativeSymbol: 'BTC', nativeDecimals: 8, nativeSendGasReserve: '0'},
    'btc-signet': {label: 'Bitcoin Signet', ledgerCode: 'btc-signet', poolSymbol: 'btc', nativeSymbol: 'BTC', nativeDecimals: 8, nativeSendGasReserve: '0'},
  });
  assert.deepEqual(VARNIR_NETWORKS.testnet.chains, ['sep', 'niles', 'tbnb', 'base-sepolia', 'arb-sepolia', 'polygon-amoy', 'btc-signet']);
});

test('Base Sepolia is a named chain whose ledger code is its own code', async () => {
  const {VarnirChain, chainConfig, toLedgerCode} = await import('../src/index.js');
  const {toRegistryNetworkKey} = await import('@varnir/network-codes');
  assert.equal(VarnirChain.BaseSepolia, 'base-sepolia');
  assert.equal(chainConfig(VarnirChain.BaseSepolia).ledgerCode, 'base-sepolia');
  assert.equal(chainConfig('base-sepolia').poolSymbol, 'eth');
  assert.equal(toLedgerCode('base-sepolia'), 'base-sepolia');
  assert.equal(toLedgerCode('BASE-SEPOLIA'), 'base-sepolia');
  assert.equal(toRegistryNetworkKey('base-sepolia'), 'BASE-SEPOLIA');
});

test('Arbitrum Sepolia is a named chain whose ledger code is its own code', async () => {
  const {VarnirChain, chainConfig, toLedgerCode} = await import('../src/index.js');
  assert.equal(VarnirChain.ArbSepolia, 'arb-sepolia');
  assert.equal(chainConfig(VarnirChain.ArbSepolia).ledgerCode, 'arb-sepolia');
  assert.equal(toLedgerCode('ARB-SEPOLIA'), 'arb-sepolia');
});

test('Polygon Amoy is a named chain whose ledger code is its own code', async () => {
  const {VarnirChain, chainConfig, toLedgerCode} = await import('../src/index.js');
  assert.equal(VarnirChain.PolygonAmoy, 'polygon-amoy');
  assert.equal(chainConfig(VarnirChain.PolygonAmoy).ledgerCode, 'polygon-amoy');
  assert.equal(chainConfig('polygon-amoy').nativeSymbol, 'POL');
  assert.equal(toLedgerCode('POLYGON-AMOY'), 'polygon-amoy');
});

// On hold since 2026-10-02 (the testnet4 on-hold decision):
// still a named chain, so an existing balance can be withdrawn through the SDK,
// but off the enabled testnet chain list.
test('Bitcoin testnet4 is a named chain, on hold: not on the enabled testnet chain list', async () => {
  const {VarnirChain, VARNIR_NETWORKS, chainConfig, chainFromLedgerCode} = await import('../src/index.js');
  assert.equal(VarnirChain.BitcoinTestnet4, 'btc-testnet4');
  assert.equal(chainConfig(VarnirChain.BitcoinTestnet4).ledgerCode, 'btc-testnet4');
  assert.equal(chainConfig('btc-testnet4').nativeDecimals, 8);
  assert.equal(chainFromLedgerCode('BTC-TESTNET4'), 'btc-testnet4');
  assert.equal(networkFacts('btc-testnet4').enabled, false);
  assert.ok(!VARNIR_NETWORKS.testnet.chains.includes('btc-testnet4'));
});

test('Bitcoin Signet is a named chain beside testnet4', async () => {
  const {VarnirChain, VARNIR_NETWORKS, chainConfig, chainFromLedgerCode} = await import('../src/index.js');
  assert.equal(VarnirChain.BitcoinSignet, 'btc-signet');
  assert.equal(chainConfig(VarnirChain.BitcoinSignet).ledgerCode, 'btc-signet');
  assert.equal(chainConfig('btc-signet').label, 'Bitcoin Signet');
  assert.equal(chainFromLedgerCode('BTC-SIGNET'), 'btc-signet');
  assert.ok(VARNIR_NETWORKS.testnet.chains.includes('btc-signet'));
});
