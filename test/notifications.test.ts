/**
 * The derived "needs you" list (src/notifications.ts): each kind from fixed stream JSON, the incomplete rule (a failed
 * read is never an all-clear), filters and order, and VarnirClient's wiring of listNotifications / watchNotifications.
 */
import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  collectNotifications,
  holdNotifications,
  planNotifications,
  recoveryNotifications,
  approvalNotification,
  type NotificationItem,
  type NotificationReaders,
} from '../src/notifications';
import * as publicIndex from '../src/index';
import {VarnirClient} from '../src/varnir-client';
import type {RecoveryConfig, RecoveryRecord} from '../src/recovery';

const ME = 'a'.repeat(64);
const RECORD = 'b'.repeat(64);
const G1 = 'c'.repeat(64);
const G2 = 'd'.repeat(64);
const NOW = Date.parse('2026-12-07T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function record(status: RecoveryRecord['status'], extra: Partial<RecoveryRecord> = {}): RecoveryRecord {
  return {
    id: RECORD,
    scheme: 'identity-v1',
    target: ME,
    newKey: {public: '0x', type: 'secp256k1'},
    newIdentity: 'e'.repeat(64),
    carryKeys: [],
    status,
    startedAt: new Date(NOW - HOUR).toISOString(),
    expiresAt: new Date(NOW + 6 * DAY).toISOString(),
    guardians: [G1, G2],
    threshold: 2,
    guardianCount: 2,
    configVersion: 1,
    approvals: {[G1]: {at: '', umid: '', key: '', body: '', expiresAt: ''}},
    withdrawals: {},
    bond: {payer: G1, credits: 10, keyHash: '', holdUmid: '', takenAt: ''},
    ...extra,
  };
}

const configured: RecoveryConfig = {scheme: 'identity-v1', guardians: [G1, G2], threshold: 2, guardianCount: 2, version: 1, setupUmid: 'u1', acks: {}};

test('recovery: an open record awaiting approvals is an action item naming the record', () => {
  const items = recoveryNotifications(ME, {...configured, active: RECORD}, record('awaiting-approvals'), NOW);
  assert.equal(items.length, 1);
  assert.equal(items[0].id, `recovery.started:${RECORD}`);
  assert.equal(items[0].kind, 'recovery.started');
  assert.equal(items[0].tier, 'action');
  assert.deepEqual(items[0].source, {ledger: RECORD});
  assert.equal(items[0].route, `/recovery/${RECORD}`);
  assert.equal(items[0].facts.approvals, 1);
  assert.equal(items[0].facts.threshold, 2);
  assert.equal(items[0].expiresAt, record('awaiting-approvals').expiresAt);
});

test('recovery: a record in its 48-hour wait is recovery.ready with finalAt as the deadline', () => {
  const finalAt = new Date(NOW + 30 * HOUR).toISOString();
  const items = recoveryNotifications(ME, {...configured, active: RECORD}, record('waiting', {finalAt}), NOW);
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, 'recovery.ready');
  assert.equal(items[0].expiresAt, finalAt);
  assert.equal(items[0].facts.finalAt, finalAt);
});

test('recovery: a closed record, a record for another target, or no active id gives nothing', () => {
  assert.deepEqual(recoveryNotifications(ME, {...configured, active: RECORD}, record('cancelled'), NOW), []);
  assert.deepEqual(recoveryNotifications(ME, {...configured, active: RECORD}, record('awaiting-approvals', {target: G1}), NOW), []);
  assert.deepEqual(recoveryNotifications(ME, configured, record('awaiting-approvals'), NOW), []);
  assert.deepEqual(recoveryNotifications(ME, null, null, NOW), []);
});

test('recovery: a staged change before effectiveAt is a security item; after it, an info "took effect" item for 7 days', () => {
  const effectiveAt = new Date(NOW + 10 * HOUR).toISOString();
  const staged = {...configured, pending: {guardians: [G1], threshold: 1, effectiveAt, umid: 'stage-umid'}};
  const before = recoveryNotifications(ME, staged, null, NOW);
  assert.equal(before.length, 1);
  assert.equal(before[0].id, 'recovery.config_changed:staged:stage-umid');
  assert.equal(before[0].tier, 'security');
  assert.equal(before[0].facts.state, 'staged');
  assert.equal(before[0].facts.change, 'update');
  assert.equal(before[0].facts.guardianCount, 1);
  assert.equal(before[0].expiresAt, effectiveAt);

  const after = recoveryNotifications(ME, staged, null, NOW + 11 * HOUR);
  assert.equal(after.length, 1);
  assert.equal(after[0].id, 'recovery.config_changed:applied:stage-umid');
  assert.equal(after[0].tier, 'info');
  assert.equal(after[0].facts.state, 'applied');

  assert.deepEqual(recoveryNotifications(ME, staged, null, NOW + 10 * HOUR + 7 * DAY + 1), []);
});

test('recovery: a staged turn-off says disable; while a recovery is open a due change stays staged (frozen)', () => {
  const effectiveAt = new Date(NOW - HOUR).toISOString();
  const frozen = {...configured, active: RECORD, pending: {disable: true, effectiveAt, umid: 'off'}};
  const items = recoveryNotifications(ME, frozen, record('awaiting-approvals'), NOW);
  const staged = items.find((i) => i.kind === 'recovery.config_changed')!;
  assert.equal(staged.facts.state, 'staged');
  assert.equal(staged.facts.change, 'disable');
  assert.equal(staged.facts.frozen, true);
});

test('approvals: a proposal approved or voided on its own stream is not work to do', () => {
  const summary = {umid: 'u', network: 'sep', token: '#native', amount: '5', to: '0xabc', at: '2026-12-07T10:00:00.000Z'};
  const open = {approvedBy: null, voidedBy: null, expiresAt: '2026-12-08T10:00:00.000Z', isExpired: false};
  const item = approvalNotification(ME, 'p1', summary, open)!;
  assert.equal(item.id, 'approval.needed:p1');
  assert.equal(item.tier, 'action');
  assert.equal(item.route, '/wallet/approvals');
  assert.equal(item.facts.amount, '5');
  assert.equal(approvalNotification(ME, 'p1', summary, {...open, approvedBy: G1}), null);
  assert.equal(approvalNotification(ME, 'p1', summary, {...open, voidedBy: G1}), null);
  // Nothing read for a proposal the identity still lists (review M3): kept from the summary, like a failed read.
  assert.equal(approvalNotification(ME, 'p1', summary, null)!.tier, 'action');
  assert.equal(approvalNotification(ME, 'p1', summary, {...open, isExpired: true})!.tier, 'info');
  // The proposal read failed: the summary still shows (the caller marks the list incomplete).
  assert.equal(approvalNotification(ME, 'p1', summary, undefined)!.tier, 'action');
});

test('holds: only payments still held and not yet released', () => {
  const base = {kind: 'l1' as const, network: 'sep', token: '#native', amount: '100', to: '0xabc'};
  const items = holdNotifications(
    ME,
    [
      {...base, id: 'h1', until: NOW + HOUR, state: 'held'},
      {...base, id: 'h2', until: NOW - 1, state: 'held'},
      {...base, id: 'h3', until: NOW + HOUR, state: 'cancelled'},
    ],
    NOW,
  );
  assert.deepEqual(items.map((i) => i.id), ['withdrawal.held:h1']);
  assert.equal(items[0].route, '/hold/h1');
  assert.equal(items[0].tier, 'action');
  assert.equal(items[0].expiresAt, new Date(NOW + HOUR).toISOString());
});

test('plan: due within 7 days, lapsed for 3 days, nothing for free or renewed plans', () => {
  const end = NOW + 3 * DAY;
  const due = planNotifications(ME, {plan: {tier: 'lite', periodEnd: end, autoRenew: false}, credits: {balance: 12}}, NOW);
  assert.equal(due.length, 1);
  assert.equal(due[0].id, `plan.reminder:due:${end}`);
  assert.equal(due[0].facts.stage, 'due');
  assert.equal(due[0].facts.balance, 12);
  assert.equal(due[0].facts.autoRenew, false);

  assert.deepEqual(planNotifications(ME, {plan: {tier: 'lite', periodEnd: NOW + 8 * DAY}}, NOW), []);
  assert.deepEqual(planNotifications(ME, {plan: {tier: 'free'}}, NOW), []);
  assert.deepEqual(planNotifications(ME, {}, NOW), []);
  // A renewal recorded for the coming period: nothing to remind.
  assert.deepEqual(planNotifications(ME, {plan: {tier: 'lite', periodEnd: end, renewal: {tier: 'lite'}}}, NOW), []);

  const lapsedEnd = NOW - DAY;
  const lapsed = planNotifications(ME, {plan: {tier: 'trader', periodEnd: lapsedEnd}}, NOW);
  assert.equal(lapsed[0].facts.stage, 'lapsed');
  assert.deepEqual(planNotifications(ME, {plan: {tier: 'trader', periodEnd: NOW - 4 * DAY}}, NOW), []);

  // A quiet renewed plan rolls forward: the stored period ended, the renewal makes the next one, not a lapse.
  const rolled = planNotifications(ME, {plan: {tier: 'lite', periodEnd: NOW - DAY, renewal: {tier: 'lite'}}}, NOW);
  assert.deepEqual(rolled, []);
});

function readers(over: Partial<NotificationReaders> = {}): NotificationReaders {
  return {
    identity: ME,
    identityStream: async () => ({
      _id: ME,
      pendingTreasury: {p1: {umid: 'u', amount: '5', at: '2026-12-07T10:00:00.000Z'}},
      plan: {tier: 'lite', periodEnd: NOW + DAY},
    }),
    transferProposal: async () => ({approvedBy: null, voidedBy: null, expiresAt: '2026-12-08T10:00:00.000Z', isExpired: false}),
    recoveryConfig: async () => ({...configured, active: RECORD}),
    recoveryRecord: async () => record('awaiting-approvals'),
    holds: async () => [{id: 'h1', kind: 'l2', network: 'sep', token: '#native', amount: '1', to: G1, until: NOW + 2 * HOUR, state: 'held'}],
    ...over,
  };
}

test('collect: every source read, most urgent first, nothing incomplete', async () => {
  const list = await collectNotifications(readers(), {}, NOW);
  assert.deepEqual(list.incomplete, []);
  assert.equal(list.cursor, null);
  assert.deepEqual(
    list.items.map((i) => i.kind),
    // action items by soonest deadline (hold in 2h, proposal ~22h, recovery in 6 days), then info.
    ['withdrawal.held', 'approval.needed', 'recovery.started', 'plan.reminder'],
  );
});

test('collect: a failed recovery read is reported, never an empty all-clear; other sources still answer', async () => {
  const list = await collectNotifications(
    readers({
      recoveryConfig: async () => {
        throw new Error('nodes disagree');
      },
    }),
    {},
    NOW,
  );
  assert.deepEqual(list.incomplete, ['recovery']);
  assert.ok(list.items.some((i) => i.kind === 'approval.needed'));
  assert.ok(!list.items.some((i) => i.kind.startsWith('recovery.')));
});

test('collect: a failed identity read marks identity and approvals incomplete; a {error} body is not a stream', async () => {
  const thrown = await collectNotifications(readers({identityStream: async () => Promise.reject(new Error('down'))}), {}, NOW);
  assert.deepEqual(thrown.incomplete, ['identity', 'approvals']);
  const errorBody = await collectNotifications(readers({identityStream: async () => ({error: 'gateway'})}), {}, NOW);
  assert.deepEqual(errorBody.incomplete, ['identity', 'approvals']);
  // Only the gateway's {notFound: true} is "no such identity": nothing to read, not a failure.
  const none = await collectNotifications(readers({identityStream: async () => ({error: 'Stream not found', notFound: true, code: 'LEVEL_NOT_FOUND'})}), {}, NOW);
  assert.deepEqual(none.incomplete, []);
});

test('collect: a bare-string identity answer is a failed read, not an empty list (review L1)', async () => {
  const bare = await collectNotifications(readers({identityStream: async () => 'Stream not found'}), {}, NOW);
  assert.deepEqual(bare.incomplete, ['identity', 'approvals']);
  const html = await collectNotifications(readers({identityStream: async () => '<html>502 Bad Gateway</html>'}), {}, NOW);
  assert.deepEqual(html.incomplete, ['identity', 'approvals']);
});

test('collect: a proposal read that finds nothing while pendingTreasury lists it keeps the item and is incomplete (review M3)', async () => {
  const list = await collectNotifications(readers({transferProposal: async () => null}), {}, NOW);
  assert.deepEqual(list.incomplete, ['approvals']);
  assert.ok(list.items.some((i) => i.id === 'approval.needed:p1'));
});

test('collect: a pending protection turn-off on the identity is an action item until it takes effect (review M2)', async () => {
  const disableAt = new Date(NOW + 20 * HOUR).toISOString();
  const stream = (withdrawHold: unknown) => readers({identityStream: async () => ({_id: ME, withdrawHold})});
  const pending = await collectNotifications(stream({enabled: false, disableAt}), {}, NOW);
  const item = pending.items.find((i) => i.kind === 'withdrawal.protection_off')!;
  assert.deepEqual(
    {id: item.id, tier: item.tier, route: item.route, expiresAt: item.expiresAt, facts: item.facts, source: item.source},
    {
      id: `withdrawal.protection_off:${disableAt}`,
      tier: 'action',
      route: '/wallet/security',
      expiresAt: disableAt,
      facts: {state: 'pending', disableAt},
      source: {ledger: ME},
    },
  );
  // Taken effect, undone (back on), never on: nothing.
  const after = await collectNotifications(stream({enabled: false, disableAt}), {}, NOW + 21 * HOUR);
  assert.ok(!after.items.some((i) => i.kind === 'withdrawal.protection_off'));
  const on = await collectNotifications(stream({enabled: true}), {}, NOW);
  assert.ok(!on.items.some((i) => i.kind === 'withdrawal.protection_off'));
  const off = await collectNotifications(stream({enabled: false}), {}, NOW);
  assert.ok(!off.items.some((i) => i.kind === 'withdrawal.protection_off'));
});

test('collect: a failed proposal read keeps the item and marks approvals incomplete', async () => {
  const list = await collectNotifications(readers({transferProposal: async () => Promise.reject(new Error('x'))}), {}, NOW);
  assert.deepEqual(list.incomplete, ['approvals']);
  assert.ok(list.items.some((i) => i.id === 'approval.needed:p1'));
});

test('collect: failed holds read is incomplete; no holds reader is not', async () => {
  const failed = await collectNotifications(readers({holds: async () => Promise.reject(new Error('x'))}), {}, NOW);
  assert.deepEqual(failed.incomplete, ['holds']);
  const absent = await collectNotifications({...readers(), holds: undefined}, {}, NOW);
  assert.deepEqual(absent.incomplete, []);
});

test('collect: kinds and includeInfo filter the list', async () => {
  const onlyHolds = await collectNotifications(readers(), {kinds: ['withdrawal.held']}, NOW);
  assert.deepEqual(onlyHolds.items.map((i) => i.kind), ['withdrawal.held']);
  const noInfo = await collectNotifications(readers(), {includeInfo: false}, NOW);
  assert.ok(noInfo.items.every((i) => i.tier !== 'info'));
});

test('the public index exports the list and its helpers', () => {
  assert.equal(typeof publicIndex.collectNotifications, 'function');
  assert.equal(typeof publicIndex.recoveryNotifications, 'function');
  assert.equal(typeof publicIndex.holdNotifications, 'function');
});

function readOnlyClient(): VarnirClient {
  return new VarnirClient({
    identity: ME,
    apiKey: VarnirClient.generateKey('secp256k1'),
    endpoints: {ledgerNodes: ['http://n1', 'http://n2', 'http://n3'], gateways: ['http://g1'], apiBaseUrl: 'http://scanner.test'},
  });
}

test('VarnirClient.listNotifications reads through the client (no signing key needed) and the holds route', async () => {
  const client = readOnlyClient() as unknown as Record<string, unknown> & VarnirClient;
  client.getIdentityStream = async () => ({_id: ME, pendingTreasury: {}});
  client.getRecoveryConfig = async () => ({...configured, active: RECORD});
  client.getRecovery = async () => record('waiting', {finalAt: new Date(NOW + HOUR).toISOString()});
  const realFetch = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = (async (url: string) => {
    asked.push(String(url));
    return new Response(JSON.stringify({holds: []}), {status: 200});
  }) as typeof fetch;
  try {
    const list = await client.listNotifications();
    assert.deepEqual(list.incomplete, []);
    assert.deepEqual(list.items.map((i) => i.kind), ['recovery.ready']);
    assert.deepEqual(asked, [`http://scanner.test/api/users/${ME}/holds`]);

    globalThis.fetch = (async () => new Response('nope', {status: 500})) as typeof fetch;
    const failed = await client.listNotifications();
    assert.deepEqual(failed.incomplete, ['holds']);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('watchNotifications reports each id once, reports incomplete polls, and stops', async () => {
  const client = readOnlyClient();
  const item = (id: string): NotificationItem => ({id, kind: 'approval.needed', identity: ME, tier: 'action', source: {ledger: id}, at: null, route: '/wallet/approvals', facts: {}});
  const polls = [
    {items: [item('a')], cursor: null, incomplete: []},
    {items: [item('a'), item('b')], cursor: null, incomplete: ['recovery' as const]},
  ];
  let poll = 0;
  (client as unknown as {listNotifications: () => Promise<unknown>}).listNotifications = async () => polls[Math.min(poll++, polls.length - 1)];
  const seen: string[] = [];
  const incomplete: string[][] = [];
  const stop = client.watchNotifications((i) => seen.push(i.id), {intervalMs: 5, onIncomplete: (s) => incomplete.push(s)});
  await new Promise((r) => setTimeout(r, 40));
  stop();
  assert.deepEqual(seen, ['a', 'b']);
  assert.ok(incomplete.length >= 1 && incomplete[0][0] === 'recovery');
});

// ── alert settings: the 24-hour delay and the no-channel nudge ─────────────

const reachable = {pendingChange: null, pushDevices: 0, telegramLinked: false, emailConfirmed: false};
const protectedStream = async () => ({_id: ME, withdrawHold: {enabled: true, known: {}}});

test('alerts: a staged weakening of the security alerts is an action item until it takes effect', () => {
  const pending = {requestedAt: NOW - HOUR, effectiveAt: NOW + 23 * HOUR};
  const items = publicIndex.alertSettingsNotifications(ME, {...reachable, pushDevices: 1, pendingChange: pending}, true, NOW);
  assert.equal(items.length, 1);
  assert.equal(items[0].id, `alerts.change_pending:${pending.requestedAt}`);
  assert.equal(items[0].kind, 'alerts.change_pending');
  assert.equal(items[0].tier, 'action');
  assert.equal(items[0].route, '/wallet/notifications');
  assert.equal(items[0].expiresAt, new Date(pending.effectiveAt).toISOString());
  // Once due it has taken effect (the scanner applies it on the next read): no longer something to cancel.
  assert.deepEqual(publicIndex.alertSettingsNotifications(ME, {...reachable, pushDevices: 1, pendingChange: {requestedAt: NOW - DAY, effectiveAt: NOW}}, true, NOW), []);
});

test('alerts: protection on with no phone, no Telegram and no confirmed email is a nudge; any channel, protection off or unknowns are not', () => {
  const nudge = publicIndex.alertSettingsNotifications(ME, reachable, true, NOW);
  assert.deepEqual(nudge.map((i) => [i.id, i.kind, i.tier, i.route]), [['alerts.no_channel', 'alerts.no_channel', 'action', '/wallet/notifications']]);
  assert.deepEqual(publicIndex.alertSettingsNotifications(ME, {...reachable, pushDevices: 2}, true, NOW), []);
  assert.deepEqual(publicIndex.alertSettingsNotifications(ME, {...reachable, telegramLinked: true}, true, NOW), []);
  assert.deepEqual(publicIndex.alertSettingsNotifications(ME, {...reachable, emailConfirmed: true}, true, NOW), []);
  assert.deepEqual(publicIndex.alertSettingsNotifications(ME, reachable, false, NOW), []);
  assert.deepEqual(publicIndex.alertSettingsNotifications(ME, reachable, null, NOW), [], 'identity not read: not judged');
  assert.deepEqual(publicIndex.alertSettingsNotifications(ME, {...reachable, pushDevices: null}, true, NOW), [], 'device count unknown: not judged');
});

test('collect: the alert settings read gives the nudge from the identity\'s protection; a failed read is incomplete; none given is not read', async () => {
  const withSettings = await collectNotifications(readers({identityStream: protectedStream, alertSettings: async () => reachable}), {}, NOW);
  assert.ok(withSettings.items.some((i) => i.kind === 'alerts.no_channel'));
  assert.deepEqual(withSettings.incomplete, []);

  const off = await collectNotifications(readers({alertSettings: async () => reachable}), {}, NOW);
  assert.ok(!off.items.some((i) => i.kind === 'alerts.no_channel'), 'protection never turned on: no nudge');

  const failed = await collectNotifications(readers({identityStream: protectedStream, alertSettings: async () => { throw new Error('401'); }}), {}, NOW);
  assert.deepEqual(failed.incomplete, ['alerts']);
  assert.ok(!failed.items.some((i) => i.kind.startsWith('alerts.')));

  const none = await collectNotifications(readers({identityStream: protectedStream}), {}, NOW);
  assert.deepEqual(none.incomplete, []);
  assert.ok(!none.items.some((i) => i.kind.startsWith('alerts.')));
});

test('VarnirClient.listNotifications passes the caller\'s alert settings read through', async () => {
  const client = readOnlyClient();
  client.getIdentityStream = async () => ({_id: ME, withdrawHold: {enabled: true, known: {}}});
  client.getRecoveryConfig = async () => null;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({holds: []}), {status: 200})) as typeof fetch;
  try {
    const list = await client.listNotifications({alertSettings: async () => reachable});
    assert.deepEqual(list.items.map((i) => i.kind), ['alerts.no_channel']);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ── stored notices (phase 3: GET /api/users/:id/inbox, supplied by the caller like alertSettings) ──

test('stored notices: a guardian request is an action item opening the record; being named a guardian opens the acknowledge page', () => {
  const items = publicIndex.noticeNotifications(
    G1,
    [
      {kind: 'recovery.guardian_request', source: RECORD, subject: ME, at: NOW - HOUR, expiresAt: NOW + DAY},
      {kind: 'recovery.guardian_named', source: `${'9'.repeat(64)}|0`, subject: ME, at: NOW - 2 * HOUR, expiresAt: NOW + 80 * DAY},
    ],
    NOW,
  );
  assert.deepEqual(items, [
    {
      id: `recovery.guardian_request:${RECORD}`,
      kind: 'recovery.guardian_request',
      identity: G1,
      tier: 'action',
      source: {ledger: RECORD},
      at: new Date(NOW - HOUR).toISOString(),
      expiresAt: new Date(NOW + DAY).toISOString(),
      route: `/recovery/${RECORD}`,
      facts: {record: RECORD, target: ME},
    },
    {
      id: `recovery.guardian_named:${'9'.repeat(64)}|0`,
      kind: 'recovery.guardian_named',
      identity: G1,
      tier: 'security',
      source: {ledger: ME},
      at: new Date(NOW - 2 * HOUR).toISOString(),
      expiresAt: new Date(NOW + 80 * DAY).toISOString(),
      route: `/guardian/${ME}`,
      facts: {target: ME},
    },
  ]);
});

test('stored notices: expired, unknown kinds and malformed rows are dropped; ids are never routed unencoded', () => {
  const bad = [
    {kind: 'recovery.guardian_request', source: RECORD, subject: ME, at: NOW - DAY, expiresAt: NOW - 1},
    {kind: 'chat.message', source: RECORD, subject: ME, at: NOW, expiresAt: NOW + DAY},
    {kind: 'recovery.guardian_request', source: '../wallet', subject: ME, at: NOW, expiresAt: NOW + DAY},
    {kind: 'recovery.guardian_named', source: 'k', subject: 'not-an-id', at: NOW, expiresAt: NOW + DAY},
    null,
  ];
  assert.deepEqual(publicIndex.noticeNotifications(G1, bad as never, NOW), []);
});

test('collect: stored notices join the list; a failed notices read is incomplete; no reader is not', async () => {
  const notice = {kind: 'recovery.guardian_request' as const, source: RECORD, subject: G2, at: NOW - HOUR, expiresAt: NOW + 3 * HOUR};
  const list = await collectNotifications(readers({notices: async () => [notice]}), {}, NOW);
  assert.ok(list.items.some((i) => i.kind === 'recovery.guardian_request'));
  assert.deepEqual(list.incomplete, []);
  const failed = await collectNotifications(readers({notices: async () => Promise.reject(new Error('503'))}), {}, NOW);
  assert.deepEqual(failed.incomplete, ['notices']);
  const absent = await collectNotifications(readers(), {}, NOW);
  assert.ok(!absent.items.some((i) => i.kind === 'recovery.guardian_request'));
});

test('VarnirClient.listNotifications passes the caller-supplied notices read through', async () => {
  const client = readOnlyClient() as unknown as Record<string, unknown> & VarnirClient;
  client.getIdentityStream = async () => ({_id: ME, pendingTreasury: {}});
  client.getRecoveryConfig = async () => null;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({holds: []}), {status: 200})) as typeof fetch;
  try {
    const list = await client.listNotifications({
      notices: async () => [{kind: 'recovery.guardian_request', source: RECORD, subject: G2, at: Date.now(), expiresAt: Date.now() + DAY}],
    });
    assert.deepEqual(list.items.map((i) => i.kind), ['recovery.guardian_request']);
  } finally {
    globalThis.fetch = realFetch;
  }
});
