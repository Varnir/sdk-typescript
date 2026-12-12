/**
 * createWallet / getWallet / createScannerInvoice({newWallets}) with `memberOf`: a
 * tenant member names its tenant so Varnir.AssignOwner can lift the member
 * rule when the tenant cannot take the wallet itself (not on the float, or
 * suspended). The tenant streams go ONLY in `$r` (read-only, never locked):
 * never in `$i` or `$o`. The option is optional (the ledger can find the
 * tenant from the record's `tm.m`): without it the transaction is exactly as
 * before (no `$r`). A malformed id is refused before any wallet is claimed.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {VarnirClient} from '../src/index';

const MASTER = '1'.repeat(64);
const PARENT = '4'.repeat(64);

function harness() {
  const own = VarnirClient.generateKey('secp256k1');
  const identity = VarnirClient.computeIdentity(own.publicKeyHex);
  const client = new VarnirClient({network: 'testnet', identity, privateKeyHex: own.privateKeyHex});
  let claims = 0;
  const stub = client as unknown as {claimFromAnyGateway: unknown; waitForWalletIndex: unknown};
  stub.claimFromAnyGateway = async () => {
    claims++;
    return {id: String(claims).repeat(64).slice(0, 64), address: `addr-${claims}`, key_method: 'standard'};
  };
  stub.waitForWalletIndex = async () => undefined;
  const sent: any[] = [];
  return {client, identity, sent, claims: () => claims};
}

async function withFetch<T>(sent: any[], fn: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: {body: string}) => {
    if (String(url).includes('/api/invoices')) return {ok: true, status: 200, json: async () => ({id: 'inv-1', url: '/pay/inv-1'})};
    sent.push(JSON.parse(init.body).$tx);
    return {ok: true, status: 200, json: async () => ({$summary: {commit: 1}, $responses: [{}]})};
  }) as unknown as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

test('createWallet memberOf names the tenant master and parent as read-only $r only', async () => {
  const h = harness();
  await withFetch(h.sent, () => h.client.createWallet('sep', {memberOf: {master: MASTER, parent: PARENT}}));
  assert.equal(h.sent.length, 1);
  const tx = h.sent[0];
  assert.deepEqual(tx.$r, {memberOf: MASTER, memberParent: PARENT});
  assert.deepEqual(Object.keys(tx.$i), ['owner'], 'no tenant stream is an input (no lock)');
  assert.equal(tx.$i.owner.$stream, h.identity);
  assert.equal(tx.$i.owner.tenant, undefined, 'untagged: the identity pays');
  assert.deepEqual(Object.keys(tx.$o), ['wallet'], 'no tenant stream is an output (no lock)');
});

test('memberOf with the master only sends just $r.memberOf; getWallet passes it through', async () => {
  const h = harness();
  (h.client as unknown as {listWallets: unknown}).listWallets = async () => [];
  await withFetch(h.sent, () => h.client.getWallet('sep', {memberOf: {master: MASTER}}));
  assert.deepEqual(h.sent[0].$r, {memberOf: MASTER});
});

test('memberOf is optional: without it the assignment carries no $r, as before', async () => {
  const h = harness();
  await withFetch(h.sent, () => h.client.createWallet('sep'));
  assert.equal(h.sent[0].$r, undefined);
});

test('createScannerInvoice({newWallets: {memberOf}}) sends it on the one AssignOwner transaction', async () => {
  const h = harness();
  await withFetch(h.sent, () => h.client.createScannerInvoice({newWallets: {chains: ['sep', 'niles'], memberOf: {master: MASTER}}, name: 'x', amount: '100', currency: 'USDT'}));
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.sent[0].$r, {memberOf: MASTER});
  assert.deepEqual(Object.keys(h.sent[0].$i), ['owner']);
  assert.deepEqual(Object.keys(h.sent[0].$o).sort(), ['wallet', 'wallet2']);
});

test('a malformed master or parent id is refused before any wallet is claimed', async () => {
  for (const memberOf of [{master: 'x'}, {master: MASTER.toUpperCase().replace(/1/g, 'A')}, {master: MASTER + ':volatile'}, {master: MASTER, parent: 'nope'}, {master: 7 as unknown as string}]) {
    const h = harness();
    await assert.rejects(withFetch(h.sent, () => h.client.createWallet('sep', {memberOf})), /memberOf\.(master|parent) must be/, JSON.stringify(memberOf));
    assert.equal(h.claims(), 0, 'nothing claimed');
    assert.equal(h.sent.length, 0, 'nothing sent');
  }
});
