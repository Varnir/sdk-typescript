/**
 * MinigateTransport against a gateway that answers in every shape but the expected one (src/minigate-transport.ts).
 * minigate replies in bare text on some error paths, with a 200; an older gateway prefixed the L2 id. Each read must
 * keep its declared type (null, never undefined; a string field never a number) and an HTTP error must be an error.
 */
import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';
import {MinigateTransport, toTransactionSummary} from '../src/minigate-transport';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const seen: string[] = [];
/** Answer every GET with `text` (raw body) and `status`. */
function answer(text: string | ((url: string) => string), status = 200) {
  seen.length = 0;
  globalThis.fetch = (async (url: string) => {
    seen.push(String(url));
    const body = typeof text === 'function' ? text(String(url)) : text;
    return {ok: status >= 200 && status < 300, status, text: async () => body} as unknown as Response;
  }) as typeof fetch;
}

const t = new MinigateTransport({baseUrl: 'https://gw.example/'});
const ADDR = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';

test('paths: the trailing slash of the base is dropped once and every caller value is URL-encoded', async () => {
  answer('null');
  await t.getWallet('a/b?c#d');
  await t.getL2Identity('../x');
  await t.getReceipt('u m');
  await t.listTransactions('id&limit=1000', 3, 7);
  assert.deepEqual(seen, [
    'https://gw.example/wallet/a%2Fb%3Fc%23d',
    'https://gw.example/canL2/..%2Fx',
    'https://gw.example/receipt/u%20m',
    'https://gw.example/transactions?identity=id%26limit%3D1000&from=3&limit=7',
  ]);
});

test('an HTTP error status is an error with the path and the status, whatever the body says', async () => {
  answer(JSON.stringify({symbol: 'ETH', stream: 's'}), 502);
  await assert.rejects(() => t.getWallet(ADDR), new Error(`minigate /wallet/${ADDR} responded 502`));
  await assert.rejects(() => t.getReceipt('u'), /responded 502/);
  await assert.rejects(() => t.listTransactions('i'), /responded 502/);
});

test('getWallet: a bare-text, number, null or {null,null} answer is null', async () => {
  for (const body of ['Invalid Request', '42', 'null', 'true', '"text"', JSON.stringify({symbol: null, stream: null})]) {
    answer(body);
    assert.equal(await t.getWallet(ADDR), null, body);
  }
  answer(JSON.stringify({symbol: 'ETH', stream: 'abc'}));
  assert.deepEqual(await t.getWallet(ADDR), {symbol: 'ETH', stream: 'abc'});
});

test('getL2Identity: false and non-objects are null; an id is passed through', async () => {
  for (const body of ['Invalid Request', '0', 'null', JSON.stringify({l2: false})]) {
    answer(body);
    assert.equal(await t.getL2Identity(ADDR), null, body);
  }
  answer(JSON.stringify({l2: 'f'.repeat(64)}));
  assert.equal(await t.getL2Identity(ADDR), 'f'.repeat(64));
});

test('getReceipt: the bare-text "Invalid UMID" / "Invalid Request" replies are null, a JSON receipt is returned', async () => {
  for (const body of ['Invalid UMID', 'Invalid Request', '"Invalid Request"']) {
    answer(body);
    assert.equal(await t.getReceipt('u'), null, body);
  }
  answer(JSON.stringify({receipt: {}, time: 1, success: false}));
  assert.deepEqual(await t.getReceipt('u'), {receipt: {}, time: 1, success: false});
});

test('listTransactions: anything but an array is [], and each row is projected', async () => {
  for (const body of ['{"unknown":1}', 'null', '"x"', '{}', 'Invalid Request', '7']) {
    answer(body);
    assert.deepEqual(await t.listTransactions('i'), [], body);
  }
  answer(JSON.stringify([{id: 'a', kind: 'deposit', network: 'SEP', created_at: 5, status: 'pending', tx_hash: '0x1'}]));
  assert.deepEqual(await t.listTransactions('i'), [
    {id: 'a', kind: 'deposit', umid: null, network: 'SEP', token: null, amount: null, from: null, to: null, status: 'pending', txHash: '0x1', when: 5},
  ]);
});

test('toTransactionSummary: every field of the wrong type falls to its empty value, never leaks through', () => {
  const s = toTransactionSummary({id: 7, kind: 'refund', umid: 1, network: null, token: 2, amount: 3, from_id: [], to_id: {}, status: 'failed', tx_hash: 9, created_at: '5'});
  assert.deepEqual(s, {id: '', kind: 'l2', umid: null, network: '', token: null, amount: null, from: null, to: null, status: 'failed', txHash: null, when: 0});
  // An amount is a decimal string: a number (which may already have lost precision) is not passed on.
  assert.equal(toTransactionSummary({amount: 12345678901234567890}).amount, null);
  for (const kind of ['l2', 'swap', 'withdrawal', 'deposit'] as const) assert.equal(toTransactionSummary({kind}).kind, kind);
  for (const status of ['pending', 'confirmed', 'failed'] as const) assert.equal(toTransactionSummary({status}).status, status);
  // A prototype key is not a kind.
  assert.equal(toTransactionSummary({kind: 'constructor'}).kind, 'l2');
  assert.equal(toTransactionSummary({kind: 'includes'}).kind, 'l2');
});

test('listTransactions: a null, number or string row in the array is skipped, not a TypeError for the whole page', async () => {
  answer(JSON.stringify([null, 7, 'x', [], {id: 'ok', kind: 'l2', status: 'confirmed', created_at: 1}]));
  const rows = await t.listTransactions('i');
  assert.deepEqual(
    rows.map((r) => r.id),
    ['ok'],
  );
});

test('getL2Identity: an object without an l2 string (an older or broken gateway) is null, never undefined or a non-string', async () => {
  for (const body of ['{}', JSON.stringify({l2: null}), JSON.stringify({l2: 7}), JSON.stringify({l2: true}), JSON.stringify({l2: ''}), '[]']) {
    answer(body);
    assert.equal(await t.getL2Identity(ADDR), null, body);
  }
});

test('getReceipt: a JSON number, boolean or array is not a receipt (null)', async () => {
  for (const body of ['42', 'true', '[]', '[1]']) {
    answer(body);
    assert.equal(await t.getReceipt('u'), null, body);
  }
});

test('resolveL1Deposit: never throws; null for a reply with no umid; the user stream when the shape carries it', async () => {
  globalThis.fetch = (async () => {
    throw new TypeError('fetch failed');
  }) as typeof fetch;
  assert.equal(await t.resolveL1Deposit('0xabc'), null, 'network failure');
  answer('', 500);
  assert.equal(await t.resolveL1Deposit('0xabc'), null, 'HTTP 500');
  for (const body of ['Invalid Request', 'null', '{}', JSON.stringify({umid: {}}), JSON.stringify({umid: {$umid: ''}})]) {
    answer(body);
    assert.equal(await t.resolveL1Deposit('0xabc'), null, body);
  }
  answer(JSON.stringify({umid: {$umid: 'u1'}}));
  assert.deepEqual(await t.resolveL1Deposit('0xabc'), {umid: 'u1', userStream: null});
  answer(JSON.stringify({umid: {$umid: 'u2', $tx: {$i: {admin: {multi: []}}}}}));
  assert.deepEqual(await t.resolveL1Deposit('0xabc'), {umid: 'u2', userStream: null}, 'an empty multi');
  answer(JSON.stringify({umid: {$umid: 'u3', $tx: {$i: {admin: {multi: [{userStream: 'abc'}, {userStream: 'other'}]}}}}}));
  assert.deepEqual(await t.resolveL1Deposit('0xabc'), {umid: 'u3', userStream: 'abc'}, 'the first entry, not the last');
});
