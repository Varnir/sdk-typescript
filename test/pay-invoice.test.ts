/**
 * payInvoice: pay an open hub ledger invoice from a ledger balance (Varnir.CryptoTransfer `payinvoice`; plan
 * the invoices-paid-by-ledger-transfer design). Faked at the client's seams: the agreed node reads
 * (`invoiceNodeRead`) and the submit (`invoiceSend`). Signing is real. Nothing here is a live drill.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {VarnirClient} from '../src/varnir-client';
import {VarnirError} from '../src/errors';
import {LedgerRejection} from '../src/send-to-any-node';
import {buildPayInvoice, invoiceIndexKey} from '../src/invoices';
import {VARNIR_NETWORKS} from '../src/networks';

const OWN = VarnirClient.generateKey('secp256k1');
const ID = VarnirClient.computeIdentity(OWN.publicKeyHex);
const MERCHANT = 'ee'.repeat(32);
const WALLET = 'a1'.repeat(32);
const INV = 'd4'.repeat(32);
const AMOUNT = '25500000';
const KEY = invoiceIndexKey('TRX-NILE', '#native', AMOUNT);
const CRYPTO_TRANSFER = VARNIR_NETWORKS.testnet.contracts.cryptoTransfer;

type Streams = Record<string, any>;

function world(patch: (s: Streams) => void = () => {}) {
  const streams: Streams = {
    [INV]: {kind: 'varnir.invoice', state: 'open', creator: MERCHANT, wallet: WALLET, network: 'TRX-NILE', token: '#native', amount: AMOUNT, key: KEY, expires: Date.now() + 3_600_000, tenantId: null},
    [WALLET]: {owner: MERCHANT, openInvoices: {[KEY]: {invoiceId: INV, expires: Date.now() + 3_600_000}}},
    [ID]: {layer2: {'TRX-NILE': {'#native': {balance: '30000000'}}}},
  };
  patch(streams);
  const sent: any[] = [];
  const client = new VarnirClient({network: 'testnet', identity: ID, privateKeyHex: OWN.privateKeyHex} as never);
  const c = client as any;
  c.invoiceNodeRead = async (ids: string[]) => new Map(ids.map((i) => [i, i in streams ? {doc: JSON.parse(JSON.stringify(streams[i])), why: ''} : {doc: null, why: 'not found on 2 agreeing nodes'}]));
  const state = {response: {$umid: 'ab'.repeat(32), $streams: {new: []}} as any, fail: null as null | Error};
  c.invoiceSend = async (entry: any) => {
    sent.push(entry);
    if (state.fail) throw state.fail;
    return state.response;
  };
  return {client, sent, streams, state};
}

async function rejects(p: Promise<unknown>): Promise<VarnirError> {
  try {
    await p;
  } catch (error) {
    assert.ok(error instanceof VarnirError, `expected a VarnirError, got ${String(error)}`);
    return error;
  }
  assert.fail('expected a rejection');
}

test('signs payinvoice with the invoice, wallet and creator as outputs and the exact amount', async () => {
  const w = world();
  const paid = await w.client.payInvoice(INV);
  assert.equal(paid.held, false);
  assert.equal(paid.invoiceId, INV);
  assert.equal(w.sent.length, 1);
  const tx = w.sent[0].$tx;
  assert.equal(tx.$entry, 'payinvoice');
  assert.equal(tx.$contract, CRYPTO_TRANSFER + '@1');
  assert.deepEqual(tx.$i.owner, {$stream: ID, network: 'TRX-NILE', token: '#native', amount: AMOUNT, invoiceId: INV, ref: INV});
  assert.deepEqual(tx.$o, {invoice: {$stream: INV}, wallet: {$stream: WALLET}, to: {$stream: MERCHANT}});
  assert.ok(typeof tx.$expire === 'number');
  assert.ok(w.sent[0].$sigs[ID]);
});

test('buildPayInvoice is the contract shape', () => {
  const tx = buildPayInvoice({contract: 'x', payer: 'p', invoice: 'i', wallet: 'w', creator: 'c', network: 'n', token: 't', amount: '1'});
  assert.equal(tx.$entry, 'payinvoice');
  assert.equal(tx.$contract, 'x@1');
});

test('a held first payment says so: the hold id and when it ends', async () => {
  const w = world();
  w.state.response = {
    $umid: 'cd'.repeat(32),
    $responses: [[{id: 'x', partitions: {}}, {id: 'f0'.repeat(32), hold: {state: 'held', until: new Date(Date.now() + 86_400_000).toISOString(), reason: 'new-address', emailed: null, attemptsLeft: 5}}]],
    $streams: {new: []},
  };
  const paid = await w.client.payInvoice(INV);
  assert.equal(paid.held, true);
  assert.equal(paid.holdId, 'f0'.repeat(32));
  assert.ok(paid.holdUntil);
});

test('refuses before signing: not open, expired, self-pay, reserved, no balance, not an invoice', async () => {
  const cases: [string, (s: Streams) => void, string][] = [
    ['paid', (s) => (s[INV].state = 'paid'), 'ALREADY_SETTLED'],
    ['cancelled', (s) => (s[INV].state = 'cancelled'), 'ALREADY_SETTLED'],
    ['expired', (s) => (s[INV].expires = Date.now() - 1), 'ALREADY_SETTLED'],
    ['own invoice', (s) => (s[INV].creator = ID), 'VALIDATION'],
    ['reserved', (s) => (s[WALLET].openInvoices[KEY].reserved = 'hold1'), 'VALIDATION'],
    ['unlisted', (s) => (s[WALLET].openInvoices = {}), 'ALREADY_SETTLED'],
    ['balance short', (s) => (s[ID].layer2['TRX-NILE']['#native'].balance = '25499999'), 'INSUFFICIENT_BALANCE'],
    ['no balance partition', (s) => (s[ID].layer2 = {}), 'INSUFFICIENT_BALANCE'],
    ['not an invoice', (s) => (s[INV].kind = 'other'), 'NOT_FOUND'],
  ];
  for (const [name, patch, code] of cases) {
    const w = world(patch);
    const error = await rejects(w.client.payInvoice(INV));
    assert.equal(error.code, code, name);
    assert.equal(w.sent.length, 0, `${name}: nothing signed`);
  }
});

test('an invoice that is not on the ledger is NOT_FOUND; an unreadable one is NODE_UNREACHABLE; a bad id is VALIDATION', async () => {
  const w = world((s) => delete s[INV]);
  assert.equal((await rejects(w.client.payInvoice(INV))).code, 'NOT_FOUND');
  const u = world();
  (u.client as any).invoiceNodeRead = async (ids: string[]) => new Map(ids.map((i) => [i, {doc: null, why: 'no quorum of nodes answered'}]));
  assert.equal((await rejects(u.client.payInvoice(INV))).code, 'NODE_UNREACHABLE');
  assert.equal((await rejects(u.client.payInvoice('nope'))).code, 'VALIDATION');
});

test('a ledger refusal (the switch is off) reaches the caller and nothing is reported paid', async () => {
  const w = world();
  w.state.fail = new LedgerRejection('PayInvoice - paying an invoice on the ledger is not switched on (contract data payInvoice.enabled): pay it on L1');
  const error = await rejects(w.client.payInvoice(INV));
  assert.match(error.message, /not switched on/);
});

test('beforeSigning: set by where a refusal is raised (before signing), never by text; absent on every error after sending', async () => {
  // Before signing: every refusal is marked, whatever it says (one quotes a node read failure).
  for (const patch of [(s: Streams) => (s[INV].state = 'paid'), (s: Streams) => (s[ID].layer2 = {}), (s: Streams) => (s[INV].creator = ID)]) {
    const w = world(patch);
    const error = await rejects(w.client.payInvoice(INV));
    assert.equal(error.beforeSigning, true, error.message);
    assert.equal(w.sent.length, 0);
  }
  const u = world();
  (u.client as any).invoiceNodeRead = async (ids: string[]) => new Map(ids.map((i) => [i, {doc: null, why: 'no quorum of nodes answered'}]));
  assert.equal((await rejects(u.client.payInvoice(INV))).beforeSigning, true);
  assert.equal((await rejects(u.client.payInvoice(INV, {maxPayerFee: '1.5'}))).beforeSigning, true);
  // After sending: a hostile entry node's rejection carrying the SDK's own phrase is not marked.
  const hostile = world();
  hostile.state.fail = new LedgerRejection('PayInvoice - refused. Nothing was signed. Try again.');
  const rejected = await rejects(hostile.client.payInvoice(INV));
  assert.equal(rejected.beforeSigning, undefined);
  assert.equal(hostile.sent.length, 1, 'it was signed and sent');
  // A lost reply wrapped as OUTCOME_UNKNOWN or ALREADY_SETTLED, quoting the node ("The ledger said: ... Nothing was signed."), is not marked.
  const lost = Object.assign(new LedgerRejection('Nothing was signed.'), {afterTransportFailure: true});
  const unknown = world();
  unknown.state.fail = lost;
  const u2 = await rejects(unknown.client.payInvoice(INV));
  assert.equal(u2.code, 'OUTCOME_UNKNOWN');
  assert.match(u2.message, /The ledger said: Nothing was signed\./);
  assert.equal(u2.beforeSigning, undefined);
  const settled = world();
  (settled.client as any).invoiceSend = async () => {
    settled.streams[INV].state = 'paid';
    settled.streams[INV].paidBy = ID;
    throw lost;
  };
  const s2 = await rejects(settled.client.payInvoice(INV));
  assert.equal(s2.code, 'ALREADY_SETTLED');
  assert.equal(s2.beforeSigning, undefined);
  // A transport failure after sending (every node silent) is not marked either.
  const silent = world();
  silent.state.fail = new VarnirError('NODE_UNREACHABLE', 'None of the 3 chain nodes answered. Last transport error: Nothing was signed.');
  assert.equal((await rejects(silent.client.payInvoice(INV))).beforeSigning, undefined);
});

test('a lost reply: paid by this identity is ALREADY_SETTLED, otherwise OUTCOME_UNKNOWN', async () => {
  const a = world();
  const lost = new LedgerRejection('node did not answer');
  (lost as any).afterTransportFailure = true;
  a.state.fail = lost;
  assert.equal((await rejects(a.client.payInvoice(INV))).code, 'OUTCOME_UNKNOWN');
  const b = world();
  b.state.fail = lost;
  (b.client as any).invoiceSend = async (entry: any) => {
    b.sent.push(entry);
    b.streams[INV].state = 'paid';
    b.streams[INV].paidBy = ID;
    throw lost;
  };
  assert.equal((await rejects(b.client.payInvoice(INV))).code, 'ALREADY_SETTLED');
});
