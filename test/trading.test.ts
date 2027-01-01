/**
 * "This account can trade" (Varnir.CryptoTransfer's trading switch), SDK side: reading the setting as the contracts
 * read it, getTrading/setTrading, the refusals' codes, and the pending turn-on in the "needs you" list. The refusal
 * strings are the contracts' own. No network: every fetch is answered here.
 */
import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';
import {VarnirClient} from '../src/varnir-client';
import {VarnirError, classifyRejectionMessage} from '../src/errors';
import {verifyPayload} from '../src/pq-keys';
import {readTradingSetting} from '../src/trading';
import {collectNotifications, type NotificationReaders} from '../src/notifications';
import * as publicIndex from '../src/index';

const owner = VarnirClient.generateKey();
const other = VarnirClient.generateKey();
const ME = VarnirClient.computeIdentity(owner.publicKeyHex);
const UMID = 'a'.repeat(64);
const HOUR = 3_600_000;
const NOW = Date.UTC(2030, 0, 1);
const iso = (ms: number) => new Date(ms).toISOString();

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function stub(streams: Record<string, unknown>, responses?: unknown[]) {
  const sent: any[] = [];
  globalThis.fetch = (async (url: string, init?: {body?: string}) => {
    const answer = (body: unknown) => new Response(JSON.stringify(body), {status: 200});
    if (init?.body !== undefined && String(init.body).includes('$tx')) {
      sent.push(JSON.parse(String(init.body)));
      return answer({$umid: UMID, $summary: {commit: 1}, ...(responses ? {$responses: responses} : {})});
    }
    const id = /\/console\/stream\/([^/?]+)$/.exec(String(url))?.[1];
    return answer((id && streams[id]) ?? {error: 'Stream not found'});
  }) as unknown as typeof fetch;
  return sent;
}

const client = (key = owner) =>
  new VarnirClient({
    network: 'testnet',
    identity: ME,
    privateKeyHex: key.privateKeyHex,
    endpoints: {gateways: ['http://g.invalid'], ledgerNodes: ['http://node.invalid'], apiBaseUrl: 'http://api.invalid'},
  });

test('the setting is read as Varnir.Swap and Varnir.Markets read it', () => {
  const later = iso(NOW + HOUR);
  const off = {on: false, enabled: false};
  const on = {on: true, enabled: true};
  const cases: [string, Record<string, unknown>, unknown][] = [
    ['nothing stored', {}, on],
    ['nothing stored, protection on', {withdrawHold: {enabled: true}}, off],
    ['nothing stored, protection turning off', {withdrawHold: {enabled: false, disableAt: later}}, off],
    ['nothing stored, protection turned off', {withdrawHold: {enabled: false, disableAt: iso(NOW)}}, on],
    ['nothing stored, unreadable disableAt', {withdrawHold: {enabled: false, disableAt: 'soon'}}, off],
    ['null', {trading: null, withdrawHold: {enabled: true}}, off],
    ['off', {trading: {enabled: false}}, off],
    ['on, protection on', {trading: {enabled: true}, withdrawHold: {enabled: true}}, on],
    ['pending', {trading: {enabled: true, enableAt: later, id: UMID}}, {on: false, enabled: true, enableAt: later}],
    ['pending, its time has come', {trading: {enabled: true, enableAt: iso(NOW), id: UMID}}, on],
    ['unreadable enableAt', {trading: {enabled: true, enableAt: 'soon'}}, off],
    ['enableAt not a string', {trading: {enabled: true, enableAt: NOW - HOUR}}, off],
    ['enabled not true', {trading: {enabled: 'true'}}, off],
  ];
  for (const [name, stream, want] of cases) assert.deepEqual(readTradingSetting(stream, NOW), want, name);
});

test('getTrading reads its own identity, or the one named, and never calls a missing account "on"', async () => {
  const them = 'b'.repeat(64);
  stub({[ME]: {_id: ME, trading: {enabled: false}}, [them]: {_id: them}});
  assert.deepEqual(await client().getTrading(), {on: false, enabled: false});
  assert.deepEqual(await client().getTrading(them), {on: true, enabled: true});
  await assert.rejects(client().getTrading('c'.repeat(64)));
});

test('setTrading signs tradingconfig with the owner key and says when it takes effect', async () => {
  const enableAt = iso(Date.now() + 24 * HOUR);
  const sent = stub({[ME]: {_id: ME}}, [{trading: {enabled: true, enableAt}, effectiveAt: enableAt}]);
  assert.deepEqual(await client().setTrading(true), {umid: UMID, enabled: true, enableAt, effectiveAt: enableAt});
  const tx = sent[0];
  assert.equal(tx.$tx.$entry, 'tradingconfig');
  assert.deepEqual(tx.$tx.$i, {owner: {$stream: ME, enabled: true}});
  assert.deepEqual(Object.keys(tx.$sigs), [ME]);
  assert.ok(verifyPayload(tx.$tx, tx.$sigs[ME], owner.publicKeyHex));
});

test('setTrading(false) applies at once', async () => {
  const at = iso(Date.now());
  const sent = stub({}, [{trading: {enabled: false}, effectiveAt: at}]);
  assert.deepEqual(await client().setTrading(false), {umid: UMID, enabled: false, effectiveAt: at});
  assert.equal(sent[0].$tx.$i.owner.enabled, false);
});

test('setTrading(true) on an account that trades already has no time to wait for', async () => {
  const at = iso(Date.now());
  stub({}, [{trading: {enabled: true}, effectiveAt: at}]);
  assert.deepEqual(await client().setTrading(true), {umid: UMID, enabled: true, effectiveAt: at});
});

test('setTrading without the details in the reply reads the setting back, and if that fails names the 24 hours', async () => {
  const enableAt = iso(Date.now() + 20 * HOUR);
  stub({[ME]: {_id: ME, trading: {enabled: true, enableAt, id: UMID}}});
  assert.deepEqual(await client().setTrading(true), {umid: UMID, enabled: true, enableAt, effectiveAt: enableAt});
  stub({});
  const before = Date.now();
  const done = await client().setTrading(true);
  assert.equal(done.enableAt, done.effectiveAt);
  assert.ok(Date.parse(done.effectiveAt) >= before + 24 * HOUR);
});

test('setTrading refuses another key, and anything but true or false, before signing', async () => {
  const sent = stub({[ME]: {_id: ME}});
  for (const enabled of [true, false]) {
    await assert.rejects(client(other).setTrading(enabled), (e) => e instanceof VarnirError && e.code === 'TRADING_OWNER_KEY_REQUIRED');
  }
  await assert.rejects(client().setTrading('yes' as never), (e) => e instanceof VarnirError && e.code === 'VALIDATION');
  assert.equal(sent.length, 0);
});

test('the refusals have their own codes', () => {
  const cases: [string, string][] = [
    ['TRADING_OFF: Maker has trading turned off', 'TRADING_OFF'],
    ['TRADING_OFF: Party B has trading turned off', 'TRADING_OFF'],
    ['TRADING_OWNER_KEY_REQUIRED: turning trading on or off needs the owner key', 'TRADING_OWNER_KEY_REQUIRED'],
    ['TRADING_NOT_PENDING: there is no request to turn trading on to cancel', 'TRADING_NOT_PENDING'],
    [
      'PROTECTED_FEE_TOO_HIGH: new-recipient protection is on, so a tenancy fee is at most 300 basis points of the amount (30); this one is 31',
      'PROTECTED_FEE_TOO_HIGH',
    ],
    [
      'PROTECTED_FEE_LIMIT: new-recipient protection is on, so tenancy fees on niles:native are at most 30 in the 24 hours from 2030-01-01T00:00:00.000Z; 30 is already counted and this one is 1',
      'PROTECTED_FEE_LIMIT',
    ],
    ['HOLD_OWNER_KEY_REQUIRED: turning the protection off needs the owner key', 'HOLD_OWNER_KEY_REQUIRED'],
  ];
  for (const [message, code] of cases) {
    assert.equal(classifyRejectionMessage(message), code, message);
    assert.equal(classifyRejectionMessage(`Vote Failure - ${message}`), code, message);
  }
});

const readers = (stream: Record<string, unknown>): NotificationReaders => ({
  identity: ME,
  identityStream: async () => ({_id: ME, ...stream}),
  transferProposal: async () => null,
  recoveryConfig: async () => null,
  recoveryRecord: async () => null,
});

test('a pending turn-on needs the owner, from the ledger alone, until its time or a cancel', async () => {
  const enableAt = iso(NOW + 20 * HOUR);
  const pending = await collectNotifications(readers({trading: {enabled: true, enableAt, id: UMID}}), {}, NOW);
  assert.deepEqual(pending, {
    items: [
      {
        id: `trading.turning_on:${UMID}`,
        kind: 'trading.turning_on',
        identity: ME,
        tier: 'action',
        source: {ledger: UMID},
        at: null,
        expiresAt: enableAt,
        route: '/wallet/security',
        facts: {state: 'pending', enableAt},
      },
    ],
    cursor: null,
    incomplete: [],
  });
  const kinds = async (trading: unknown, now = NOW) => (await collectNotifications(readers({trading}), {}, now)).items.length;
  assert.equal(await kinds({enabled: true, enableAt, id: UMID}, NOW + 20 * HOUR), 0, 'its time has come');
  for (const trading of [{enabled: false}, {enabled: true}, undefined]) assert.equal(await kinds(trading), 0);
  const noId = await collectNotifications(readers({trading: {enabled: true, enableAt}}), {}, NOW);
  assert.deepEqual([noId.items[0]!.id, noId.items[0]!.source.ledger], [`trading.turning_on:${enableAt}`, ME]);
});

test('the public index exports the reader', () => {
  assert.equal(publicIndex.readTradingSetting, readTradingSetting);
});
