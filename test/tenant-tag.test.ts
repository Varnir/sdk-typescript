/**
 * Tenant-tagged transfers in membership signing (tenant-tag.ts, transferOnLedger({tenant})). Expected values are
 * worked out here independently (node:crypto, plain arithmetic), not with the functions under test. The byte-for-byte
 * comparison with the tenant gateway's /v1/prepare is in the tenant gateway's test/sdk-tenant-tag.test.ts.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {
  buildMemberWithdrawal,
  buildMembershipTransfer,
  identityTenancy,
  quoteMemberFee,
  isSwitchOffTagRefusal,
  membershipTenancyId,
  proposalEscrowShard,
  quoteFee,
  feeBoundShape,
  quoteSplit,
  shardIndex,
  shardIndexFor,
  shardStreamId,
  shardsSynced,
  tenantMemberHash,
  type MembershipTransferInput,
} from '../src/tenant-tag';
import {VarnirClient} from '../src/varnir-client';
import {VarnirError} from '../src/errors';
import {LedgerRejection} from '../src/send-to-any-node';
import {entryNodeOrder} from '../src/entry-node';
import {VARNIR_NETWORKS} from '../src/networks';
import {canonicalJson, readStreamsFromNodes} from '../src/node-read';

const h = (v: string) => createHash('sha256').update(v).digest('hex');
const TENANT = 'a'.repeat(64);
const SUB = 'e'.repeat(64);
const PEER = 'c'.repeat(64);
const CT = 'd'.repeat(64);
const NOW = 1_800_000_000_000;
const DAY = 24 * 3600_000;

const master = (over: Record<string, unknown> = {}) => ({
  kind: 'varnir.tenant', tenantId: TENANT, suspended: false, signing: {mode: 'membership', leaseMs: 30 * DAY},
  feeConfig: {version: 2, shards: 4, rates: {transfer: {bps: 100, flat: '5'}}}, ...over,
});

test('shard index, shard id and member hash match the contract derivations', () => {
  const user = 'b'.repeat(64);
  assert.equal(shardIndex(user, 4), parseInt(h(user).slice(0, 8), 16) % 4);
  assert.equal(shardStreamId(TENANT, 3), h(TENANT + 'tenant.shard.3'));
  assert.equal(shardIndexFor(user, {shards: 4, priority: {[user]: 258}}), 258);
  assert.throws(() => shardIndexFor(user, {shards: 4, priority: {[user]: 3}}), /priority shard map is malformed/);
  assert.throws(() => shardIndex(user, 0), /positive whole number/);
  assert.equal(tenantMemberHash(master(), user), h(`${TENANT}||${user}|varnir.tenant.member`));
  assert.equal(tenantMemberHash({tenantId: SUB, parentId: TENANT}, user), h(`${TENANT}|${SUB}|${user}|varnir.tenant.member`));
});

test('fee quote: bps rounded down plus flat; split for a sub-tenant', () => {
  assert.equal(quoteFee(master().feeConfig, 'transfer', '12345'), String(Math.floor((12345 * 100) / 10000) + 5));
  assert.equal(quoteFee(master().feeConfig, 'other', '12345'), '0');
  // base: parent 100 bps / 5 flat at -20 % = 80 bps / 4 flat; overlay 30 bps / 1 flat.
  const s = quoteSplit({feeConfig: {rates: {transfer: {bps: 30, flat: '1'}}, terms: {baseAdjustBps: -2000}}}, master(), 'transfer', '10000');
  assert.deepEqual(s, {base: String(80 + 4), overlay: String(30 + 1), fee: String(84 + 31)});
});

test('shardsSynced needs every shard, the current epoch and a lease past the margin', () => {
  const m = master({copySeq: 1, copyEpoch: 1, copyValidUntil: NOW + DAY, copySynced: [0, 1], shardsCreated: 2});
  assert.equal(shardsSynced(m, NOW), true);
  assert.equal(shardsSynced({...m, copySynced: [0]}, NOW), false);
  assert.equal(shardsSynced({...m, copyEpoch: 2}, NOW), false);
  assert.equal(shardsSynced({...m, copyValidUntil: NOW + 60_000}, NOW), false);
});

const user = VarnirClient.computeIdentity(VarnirClient.generateKey().publicKeyHex);
const member = (m: any, over: Record<string, unknown> = {}) => ({tm: {h: tenantMemberHash(m, user), issued: NOW - 1000, expires: NOW + DAY, ...over}});
const input = (over: Partial<MembershipTransferInput> = {}): MembershipTransferInput => ({
  cryptoTransferId: CT, namespace: 'varnir', from: user, to: PEER, network: 'SEP', token: '#native', amount: '10000',
  tenantId: TENANT, master: master(), senderState: member(master()), expire: NOW + 180_000, now: NOW, ...over,
});
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof VarnirError, String(e));
    return e.code;
  }
  assert.fail('expected a refusal');
};

test('builds the membership shape: tag with maxFee, unsigned $o.tenant, $r.tenant, no $i.tenant', () => {
  const b = buildMembershipTransfer(input());
  const shard = h(TENANT + 'tenant.shard.' + (parseInt(h(user).slice(0, 8), 16) % 4));
  assert.deepEqual(b.tx.$i, {owner: {$stream: user, network: 'SEP', token: '#native', amount: '10000', tenant: {id: TENANT, version: 2, maxFee: '105'}}});
  assert.deepEqual(b.tx.$o, {to: {$stream: PEER}, tenant: {$stream: shard}});
  assert.deepEqual(b.tx.$r, {tenant: TENANT});
  assert.equal(b.tx.$expire, NOW + 180_000);
  assert.equal(b.tx.$contract.startsWith(CT), true);
  assert.deepEqual(b.quote, {fee: '105', total: '10105'});
  assert.equal(b.entryLabel, TENANT);
});

test('a sub-tenant tags its own id, carries parentVersion and reads $r.parent', () => {
  const sub = master({tenantId: SUB, parentId: TENANT, feeConfig: {version: 7, shards: 2, rates: {transfer: {bps: 30, flat: '1'}}}});
  const b = buildMembershipTransfer(input({tenantId: SUB, master: sub, parent: master(), senderState: member(sub)}));
  assert.deepEqual(b.tx.$i.owner.tenant, {id: SUB, version: 7, parentVersion: 2, maxFee: '136'});
  assert.deepEqual(b.tx.$r, {tenant: SUB, parent: TENANT});
  assert.equal(b.entryLabel, TENANT, 'routed by the family root');
  // A parent's membership does not make a member of the sub (the hash names both).
  assert.equal(code(() => buildMembershipTransfer(input({tenantId: SUB, master: sub, parent: master(), senderState: member(master())}))), 'TENANT_NOT_MEMBER');
  assert.equal(code(() => buildMembershipTransfer(input({tenantId: SUB, master: sub, parent: undefined, senderState: member(sub)}))), 'NOT_FOUND');
});

test('refuses early: live tenant, not a member, revoked, suspended', () => {
  assert.equal(code(() => buildMembershipTransfer(input({master: master({signing: undefined})}))), 'TENANT_NEEDS_GATEWAY');
  assert.equal(code(() => buildMembershipTransfer(input({master: master({signing: {mode: 'live'}})}))), 'TENANT_NEEDS_GATEWAY');
  assert.equal(code(() => buildMembershipTransfer(input({senderState: {}}))), 'TENANT_NOT_MEMBER');
  assert.equal(code(() => buildMembershipTransfer(input({senderState: null}))), 'TENANT_NOT_MEMBER');
  assert.equal(code(() => buildMembershipTransfer(input({senderState: member(master(), {h: 'f'.repeat(64)})}))), 'TENANT_NOT_MEMBER');
  assert.equal(code(() => buildMembershipTransfer(input({master: master({revokedBefore: NOW})}))), 'TENANT_NOT_MEMBER');
  assert.equal(code(() => buildMembershipTransfer(input({master: master({suspended: true})}))), 'CONTRACT_REJECTED');
  assert.equal(code(() => buildMembershipTransfer(input({master: null}))), 'NOT_FOUND');
});

test('no membership lease (testnet 1.0.168): a record past expires, or with none, is still a member; hash and revoke still judged', () => {
  const lapsed = member(master(), {expires: NOW - DAY});
  const b = buildMembershipTransfer(input({senderState: lapsed}));
  assert.deepEqual(b.tx.$i.owner.tenant, {id: TENANT, version: 2, maxFee: '105'}, 'tagged, as the ledger counts it a member');
  // A lease ending before $expire is no refusal either.
  assert.ok(buildMembershipTransfer(input({senderState: member(master(), {expires: NOW + 60_000})})).tx);
  const {expires: _drop, ...noExpires} = lapsed.tm;
  assert.ok(buildMembershipTransfer(input({senderState: {tm: noExpires}})).tx);
  assert.equal(code(() => buildMembershipTransfer(input({senderState: member(master(), {expires: NOW - DAY, h: 'f'.repeat(64)})}))), 'TENANT_NOT_MEMBER');
  assert.equal(code(() => buildMembershipTransfer(input({senderState: lapsed, master: master({revokedBefore: NOW})}))), 'TENANT_NOT_MEMBER');
  assert.equal(code(() => buildMembershipTransfer(input({senderState: member(master(), {expires: NOW - DAY, issued: 'x'})}))), 'TENANT_NOT_MEMBER');
});

// ---- Reads straight from the ledger nodes: POST /a/stream {"$streams": [...]}, 2 of 4 must agree (node-read.ts). ----

const NODES = VARNIR_NETWORKS.testnet.ledgerNodes;
const GATEWAYS = VARNIR_NETWORKS.testnet.gateways;
/** How one node answers `POST /a/stream`. */
type Node =
  | 'ok' // the current state: _rev 3-..., umid u-3
  | 'stale' // one revision behind: _rev 2-..., umid u-2, older content
  | 'forged' // the current _rev and umid, but different content
  | 'other' // some third state (for "all disagree")
  | 'fourth'
  | 'locked' // the stream is being written on that node
  | 'empty' // holds nothing (an empty array)
  | 403
  | 'down' // connection refused
  | 'hang'; // never answers (aborted by the per-node timeout)

/** The reply a node with behaviour `b` sends for the requested ids, given the current documents. */
function nodeReply(b: Node, ids: string[], docs: Record<string, Record<string, unknown>>): unknown[] {
  const out: unknown[] = [];
  for (const sid of ids) {
    const bare = sid.replace(/:stream$/, '');
    const doc = docs[bare];
    if (!doc) continue;
    if (b === 'locked') {
      out.push({_id: sid, locked: true});
      continue;
    }
    const v = b === 'stale' ? 2 : b === 'other' ? 7 : b === 'fourth' ? 8 : 3;
    if (sid.endsWith(':stream')) out.push({_id: sid, _rev: `${v}-meta`, name: 'activity', authorities: [], txs: [], umid: `u-${v}`});
    else out.push({...doc, ...(b === 'ok' ? {} : {seen: b}), _id: bare, _rev: `${v}-${'0'.repeat(32)}`});
  }
  return out.reverse(); // nodes answer in no promised order (Endpoints.streams walks the ids backwards)
}

/** Stubs fetch: `behaviours[i]` is node i+1; gateways answer /console/stream from `docs`; anything with $tx is a send. */
function stubNetwork(behaviours: Node[], docs: Record<string, Record<string, unknown>>, postReply?: (n: number, body: any) => unknown) {
  const nodeReads: Array<{node: number; streams: string[]}> = [];
  const gatewayReads: string[] = [];
  const posts: Array<{url: string; body: any}> = [];
  const original = globalThis.fetch;
  const reply = (status: number, body: unknown) => ({ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body)});
  globalThis.fetch = (async (url: string, init?: {body?: string; signal?: AbortSignal}) => {
    const u = String(url);
    const node = NODES.findIndex((n) => u.startsWith(n));
    if (u.endsWith('/a/stream')) {
      const streams = JSON.parse(String(init?.body)).$streams as string[];
      nodeReads.push({node, streams});
      const b = behaviours[node] ?? 'down';
      if (b === 'down') throw new TypeError('fetch failed');
      if (b === 'hang') {
        return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('This operation was aborted'))));
      }
      if (b === 403) return reply(403, 'Request not allowed');
      return reply(200, b === 'empty' ? [] : nodeReply(b, streams, docs));
    }
    if (init?.body !== undefined) {
      posts.push({url: u, body: JSON.parse(String(init.body))});
      const scripted = postReply?.(posts.length, posts[posts.length - 1]!.body);
      if (scripted === 'transport') throw new TypeError('fetch failed');
      if (scripted !== undefined) return reply(200, scripted);
      return reply(200, {$umid: 'umid-1', $summary: {commit: 4}, $streams: {new: [], updated: []}});
    }
    if (GATEWAYS.some((g) => u.startsWith(g))) gatewayReads.push(u);
    const id = decodeURIComponent(u.split('/console/stream/')[1] ?? '');
    return reply(200, docs[id] ?? {error: 'Stream not found'});
  }) as unknown as typeof globalThis.fetch;
  return {nodeReads, gatewayReads, posts, restore: () => void (globalThis.fetch = original)};
}

const tmFor = (m: Record<string, unknown>, id: string) => ({_id: id, tm: {h: tenantMemberHash(m, id), issued: 1, expires: Date.now() + DAY}});

/** One tagged transfer against `behaviours`; returns the result (or the error) and what was requested. */
async function tagged(behaviours: Node[], options: {docs?: (id: string) => Record<string, Record<string, unknown>>; client?: Record<string, unknown>} = {}) {
  const key = VarnirClient.generateKey();
  const id = VarnirClient.computeIdentity(key.publicKeyHex);
  const m = master();
  const docs = options.docs ? options.docs(id) : {[TENANT]: m, [id]: tmFor(m, id)};
  const net = stubNetwork(behaviours, docs);
  const checked: string[] = [];
  let result: any;
  let error: unknown;
  try {
    const client = new VarnirClient({network: 'testnet', identity: id, privateKeyHex: key.privateKeyHex, ...options.client});
    (client as any).assertWithinAvailable = async (_n: string, _t: string, raw: string) => void checked.push(raw);
    result = await client.transferOnLedger({to: PEER, chain: 'sep', amount: '0.00000000000001', tenant: {id: TENANT}});
  } catch (e) {
    error = e;
  } finally {
    net.restore();
  }
  return {id, result, error, checked, ...net};
}

const readFailed = (e: unknown) => e instanceof VarnirError && e.code === 'TENANT_READ_FAILED';

test('transferOnLedger({tenant}) reads master and tm from the nodes (POST /a/stream, no gateway), signs only as the sender, enters at the tenant node', async () => {
  const r = await tagged(['ok', 'ok', 'ok', 'ok']);
  assert.equal(r.error, undefined, String(r.error));
  assert.deepEqual(r.gatewayReads, [], 'no gateway request at all');
  assert.deepEqual(r.nodeReads.map((n) => n.node), [0], 'default: one request, to the first node only');
  assert.deepEqual(r.nodeReads[0]!.streams, [TENANT, `${TENANT}:stream`, r.id, `${r.id}:stream`], 'each id with its :stream meta (the umid)');
  const sent = r.posts.find((p) => p.body?.$tx);
  assert.ok(sent, 'a transaction was posted');
  assert.ok(sent!.url.startsWith(entryNodeOrder(NODES, TENANT)[0]!), 'posted to the tenant\'s entry node, not a gateway');
  assert.deepEqual(Object.keys(sent!.body.$sigs), [r.id], 'only the sender signs');
  assert.deepEqual(sent!.body.$tx.$i.owner.tenant, {id: TENANT, version: 2, maxFee: '105'});
  assert.equal(sent!.body.$tx.$i.tenant, undefined);
  assert.equal(typeof sent!.body.$tx.$o.tenant.$stream, 'string');
  assert.deepEqual(r.result?.tenant?.quote, {fee: '105', total: '10105'});
  assert.deepEqual(r.checked, ['10105'], 'the pre-check covers amount + fee');
});

test('node reads (default, one node): a node with no answer passes the read to the next; the first answer wins', async () => {
  for (const [behaviours, asked] of [
    [['down', 'ok', 'down', 'down'], [0, 1]],
    [[403, 'locked', 'ok', 'stale'], [0, 1, 2]],
    [['ok', 'stale', 'other', 'fourth'], [0]],
  ] as Array<[Node[], number[]]>) {
    const r = await tagged(behaviours);
    assert.equal(r.error, undefined, `${behaviours.join(',')}: ${String(r.error)}`);
    assert.deepEqual(r.nodeReads.map((n) => n.node), asked, `${behaviours.join(',')}: nodes asked, in order`);
    assert.ok(r.posts.some((p) => p.body?.$tx), `${behaviours.join(',')}: sent`);
    assert.deepEqual(r.gatewayReads, [], `${behaviours.join(',')}: no gateway`);
  }
  // Not found on the first node that answers is its answer: no other node is asked, and the read fails.
  const absent = await tagged(['empty', 'ok', 'ok', 'ok']);
  assert.ok(readFailed(absent.error), String(absent.error));
  assert.deepEqual(absent.nodeReads.map((n) => n.node), [0]);
  // No node answers: TENANT_READ_FAILED, nothing sent, no gateway.
  const none = await tagged(['down', 403, 'locked', 'down']);
  assert.ok(readFailed(none.error), String(none.error));
  assert.match((none.error as Error).message, /none of the 4 ledger nodes gave a usable answer/);
  assert.equal(none.posts.some((p) => p.body?.$tx), false, 'nothing sent');
  assert.deepEqual(none.gatewayReads, []);
});

test('node reads (strict, nodeReadQuorum 2): one stale node (older _rev) among four is outvoted; 403s and dead nodes are tolerated', async () => {
  for (const behaviours of [['stale', 'ok', 'ok', 'ok'], ['ok', 'stale', 'ok', 'down'], [403, 'down', 'ok', 'ok'], ['locked', 'empty', 'ok', 'ok']] as Node[][]) {
    const r = await tagged(behaviours, {client: {nodeReadQuorum: 2}});
    assert.equal(r.error, undefined, `${behaviours.join(',')}: ${String(r.error)}`);
    assert.ok(r.posts.some((p) => p.body?.$tx), `${behaviours.join(',')}: sent`);
    assert.deepEqual(r.gatewayReads, [], `${behaviours.join(',')}: no gateway`);
  }
});

test('node reads (strict, nodeReadQuorum 2): all disagree, a 2-2 split, or one node answering alone is TENANT_READ_FAILED, nothing sent, no gateway', async () => {
  for (const behaviours of [['ok', 'stale', 'other', 'fourth'], ['ok', 'ok', 'stale', 'stale'], ['ok', 'down', 403, 'locked'], ['ok', 'forged', 'down', 'down']] as Node[][]) {
    const r = await tagged(behaviours, {client: {nodeReadQuorum: 2}});
    assert.deepEqual(r.nodeReads.map((n) => n.node).sort(), [0, 1, 2, 3], 'strict: every node is asked');
    assert.ok(readFailed(r.error), `${behaviours.join(',')}: ${String(r.error)}`);
    assert.match((r.error as Error).message, /2 of 4 ledger nodes must return the same state/);
    assert.equal(r.posts.some((p) => p.body?.$tx), false, `${behaviours.join(',')}: nothing sent`);
    assert.deepEqual(r.gatewayReads, [], `${behaviours.join(',')}: no gateway (fallback is off by default)`);
  }
});

test('node reads: a stream not found (default, or on a strict quorum) is TENANT_READ_FAILED, not "not a member"', async () => {
  for (const [missing, client] of [['master', {}], ['identity', {}], ['master', {nodeReadQuorum: 2}], ['identity', {nodeReadQuorum: 2}]] as const) {
    const r = await tagged(['ok', 'ok', 'ok', 'ok'], {
      client,
      docs: (id) => (missing === 'master' ? {[id]: tmFor(master(), id)} : {[TENANT]: master()}),
    });
    assert.ok(readFailed(r.error), `${missing}: ${String(r.error)}`);
    assert.equal(r.posts.some((p) => p.body?.$tx), false, `${missing}: nothing sent`);
  }
});

test('transferOnLedger({tenant}) refuses before signing when the agreed sender stream holds no membership', async () => {
  const r = await tagged(['ok', 'ok', 'ok', 'ok'], {docs: (id) => ({[TENANT]: master(), [id]: {_id: id}})});
  assert.ok(r.error instanceof VarnirError && r.error.code === 'TENANT_NOT_MEMBER', String(r.error));
  assert.equal(r.posts.some((p) => p.body?.$tx), false, 'nothing sent');
});

test('transferOnLedger({tenant}) tags a member whose record is past expires (no membership lease)', async () => {
  const lapsed = (id: string) => ({[TENANT]: master(), [id]: {_id: id, tm: {h: tenantMemberHash(master(), id), issued: 1, expires: Date.now() - DAY}}});
  const r = await tagged(['ok', 'ok', 'ok', 'ok'], {docs: lapsed});
  assert.equal(r.error, undefined, String(r.error));
  const sent = r.posts.find((p) => p.body?.$tx);
  assert.deepEqual(sent!.body.$tx.$i.owner.tenant, {id: TENANT, version: 2, maxFee: '105'});
});

test('node reads: a sub-tenant\'s parent is read from the nodes too, on the same quorum', async () => {
  const sub = (id: string) => {
    const s = master({tenantId: TENANT, parentId: SUB});
    return {[TENANT]: s, [SUB]: master({tenantId: SUB}), [id]: tmFor(s, id)};
  };
  const ok = await tagged(['ok', 'ok', 'down', 'down'], {docs: sub});
  assert.equal(ok.error, undefined, String(ok.error));
  assert.ok(ok.nodeReads.some((n) => n.streams[0] === SUB), 'the parent is read from the nodes');
  assert.deepEqual(ok.posts.find((p) => p.body?.$tx)!.body.$tx.$r, {tenant: TENANT, parent: SUB});
  // The parent missing on a quorum is a read failure.
  const gone = await tagged(['ok', 'ok', 'ok', 'ok'], {
    docs: (id) => {
      const d = sub(id);
      delete d[SUB];
      return d;
    },
  });
  assert.ok(readFailed(gone.error), String(gone.error));
});

test('node reads: nodeReadQuorum raises the bar, takes a whole number of at least 1; the gateway fallback is opt-in only', async () => {
  const strict = await tagged(['ok', 'ok', 'stale', 'down'], {client: {nodeReadQuorum: 3}});
  assert.ok(readFailed(strict.error), String(strict.error));
  assert.match((strict.error as Error).message, /3 of 4 ledger nodes/);
  assert.equal((await tagged(['ok', 'ok', 'ok', 'down'], {client: {nodeReadQuorum: 3}})).error, undefined);
  for (const q of [0, -1, 1.5, Number.NaN]) {
    assert.throws(() => new VarnirClient({network: 'testnet', identity: TENANT, privateKeyHex: VarnirClient.generateKey().privateKeyHex, nodeReadQuorum: q}), /at least 1/);
  }
  assert.doesNotThrow(() => new VarnirClient({network: 'testnet', identity: TENANT, privateKeyHex: VarnirClient.generateKey().privateKeyHex, nodeReadQuorum: 1}));
  const off = await tagged(['down', 'down', 'down', 'down']);
  assert.ok(readFailed(off.error));
  assert.deepEqual(off.gatewayReads, [], 'default: no gateway even when every node is down');
  const on = await tagged(['down', 'down', 'down', 'down'], {client: {nodeReadGatewayFallback: true}});
  assert.equal(on.error, undefined, String(on.error));
  assert.ok(on.gatewayReads.some((u) => u.endsWith(`/console/stream/${TENANT}`)), 'opted in: the gateway is read');
});

test('readStreamsFromNodes (strict, quorum 2): the agreement rule on its own (content, timeouts, ids)', async () => {
  const ID = 'b'.repeat(64);
  const docs = {[ID]: {kind: 'x', n: 1}};
  const run = async (behaviours: Node[], timeoutMs = 50) => {
    const net = stubNetwork(behaviours, docs);
    try {
      return (await readStreamsFromNodes(NODES, [ID], {timeoutMs, quorum: 2})).get(ID)!;
    } finally {
      net.restore();
    }
  };
  const good = await run(['ok', 'ok', 'hang', 'hang']);
  assert.equal(good.ok, true, 'two agree while two time out');
  assert.deepEqual(good.ok && good.doc, {kind: 'x', n: 1, _id: ID, _rev: `3-${'0'.repeat(32)}`}, 'the agreed state document, as the node sent it');
  const timedOut = await run(['ok', 'hang', 'hang', 'hang']);
  assert.equal(timedOut.ok, false);
  assert.match(!timedOut.ok ? timedOut.reason : '', /node 2: timed out after 50 ms/);
  // Same _rev and umid but different content does not count as agreement.
  assert.equal((await run(['ok', 'forged', 'down', 'down'])).ok, false);
  const honest = await run(['ok', 'ok', 'forged', 'down']);
  assert.equal(honest.ok && honest.doc?.seen, undefined, 'the majority content wins, not the forged copy');
  // Not found also needs a quorum.
  assert.deepEqual(await run(['empty', 'empty', 'down', 'down']), {ok: true, doc: null});
  assert.equal((await run(['empty', 'down', 'down', 'down'])).ok, false);
  await assert.rejects(readStreamsFromNodes(NODES, [`${ID}:volatile`]), /bare stream ids/);
  for (const quorum of [0, -2, 1.5]) await assert.rejects(readStreamsFromNodes(NODES, [ID], {quorum}), /at least 1/);
  // canonicalJson ignores key order, so two nodes serialising the same document differently still agree.
  assert.equal(canonicalJson({b: [1, {d: 2, c: 3}], a: 'x'}), '{"a":"x","b":[1,{"c":3,"d":2}]}');
});

test('readStreamsFromNodes (default, quorum 1): nodes in order, one at a time, first answer wins', async () => {
  const ID = 'b'.repeat(64);
  const docs = {[ID]: {kind: 'x', n: 1}};
  const run = async (behaviours: Node[]) => {
    const net = stubNetwork(behaviours, docs);
    try {
      return {r: (await readStreamsFromNodes(NODES, [ID], {timeoutMs: 50})).get(ID)!, asked: net.nodeReads.map((n) => n.node)};
    } finally {
      net.restore();
    }
  };
  const first = await run(['forged', 'ok', 'ok', 'ok']);
  assert.equal(first.r.ok && first.r.doc?.seen, 'forged', 'one node is trusted: the first answer is used as sent');
  assert.deepEqual(first.asked, [0]);
  const timeout = await run(['hang', 'ok', 'down', 'down']);
  assert.deepEqual(timeout.r, {ok: true, doc: {kind: 'x', n: 1, _id: ID, _rev: `3-${'0'.repeat(32)}`}});
  assert.deepEqual(timeout.asked, [0, 1], 'a timed-out node passes the read on');
  assert.deepEqual((await run(['empty', 'ok', 'ok', 'ok'])).r, {ok: true, doc: null}, 'not found is an answer');
  const none = await run(['down', 'hang', 403, 'locked']);
  assert.equal(none.r.ok, false);
  assert.match(!none.r.ok ? none.r.reason : '', /node 1: unreachable.*node 2: timed out after 50 ms.*node 3: HTTP 403.*node 4: locked/);
  assert.deepEqual(none.asked, [0, 1, 2, 3]);
  assert.deepEqual((await readStreamsFromNodes([], [ID])).get(ID)!.ok, false, 'no nodes: no answer');
});

// ---- Tag-free tenancy fees, client side (M4/M3 of the review in the backlog; plan B7): with no `tenant` option the
// SDK tags a member's transfer for the tenancy its own record names (`tm.m`), exactly as the ledger's tenantOfIdentity
// would refuse it untagged once tag-free fees are on. Expected outcomes are the contract's rules, written out here. ----

const withM = (m: any, id: string, over: Record<string, unknown> = {}) => ({tm: {h: tenantMemberHash(m, id), issued: 5, m: m.tenantId, ...over}});

test('identityTenancy mirrors the ledger\'s tenantOfIdentity: only a live, unstopped, membership-signing tenancy the record names and still holds', () => {
  const id = 'b'.repeat(64);
  const m = master();
  assert.equal(membershipTenancyId(withM(m, id)), TENANT);
  assert.equal(membershipTenancyId({tm: {h: 'x'}}), null, 'a record without m');
  assert.equal(membershipTenancyId({tm: {m: 'A'.repeat(64)}}), null, 'm not lower-case 64 hex');
  assert.equal(membershipTenancyId(null), null);
  assert.equal(identityTenancy(id, withM(m, id), m), TENANT, 'a member');
  assert.equal(identityTenancy(id, {}, m), null, 'no record');
  assert.equal(identityTenancy(id, {tm: {h: tenantMemberHash(m, id), issued: 5}}, m), null, 'no m (Q16): hub');
  assert.equal(identityTenancy(id, withM(m, id, {h: 'f'.repeat(64)}), m), null, 'another hash');
  assert.equal(identityTenancy(id, withM(m, id), master({revokedBefore: 5})), null, 'revoked (issued not after revokedBefore)');
  assert.equal(identityTenancy(id, withM(m, id, {issued: 'x'}), m), null, 'issued not a number');
  assert.equal(identityTenancy(id, withM(m, id), master({suspended: true})), null, 'stopped');
  assert.equal(identityTenancy(id, withM(m, id), master({suspended: undefined})), null, 'suspended must be exactly false');
  assert.equal(identityTenancy(id, withM(m, id), master({signing: {mode: 'live'}})), null, 'live signing (Q8)');
  assert.equal(identityTenancy(id, withM(m, id), master({signing: undefined})), null, 'no signing is live');
  assert.equal(identityTenancy(id, withM(m, id), master({signing: {mode: 'weird'}})), null, 'malformed signing');
  assert.equal(identityTenancy(id, withM(m, id), null), null, 'no master at tm.m');
  assert.equal(identityTenancy(id, withM(m, id), {...m, kind: 'other'}), null, 'not a tenant master');
  assert.equal(identityTenancy(id, withM(m, id), master({tenantId: SUB})), null, 'a master at another id');
  const sub = master({tenantId: SUB, parentId: TENANT});
  assert.equal(identityTenancy(id, withM(sub, id), sub, master()), SUB, 'a sub member with a live parent');
  assert.equal(identityTenancy(id, withM(sub, id), sub, master({suspended: true})), null, 'parent stopped');
  assert.equal(identityTenancy(id, withM(sub, id), sub, null), null, 'no parent');
  assert.equal(identityTenancy(id, withM(sub, id), sub, master({tenantId: PEER})), null, 'parent at another id');
  // A record naming the PARENT (tm.m) but hashed for the sub: the parent's hash does not match, so never tagged.
  assert.equal(identityTenancy(id, {tm: {h: tenantMemberHash(sub, id), issued: 5, m: TENANT}}, master()), null);
});

test('switch-off refusals, the escrow shard and the fee cap', () => {
  assert.equal(isSwitchOffTagRefusal('Tenants - a shard named without a tenant id needs tag-free fees (tenantFeeFromIdentity), which are not on: tag the send'), true);
  // The refusal an older contract (before tag-free withdrawals, CryptoTransfer 1.0.172) gives a member's shard-naming withdrawal.
  assert.equal(isSwitchOffTagRefusal('Tenants - the tenant tag must be {id, version, maxFee} with maxFee a whole-number string'), true);
  assert.equal(isSwitchOffTagRefusal('Tenants - a tenant-tagged transfer cannot be held for co-signing yet'), true);
  assert.equal(isSwitchOffTagRefusal('Tenants - a key with a spending policy cannot send a tenant-tagged transfer'), true);
  assert.equal(isSwitchOffTagRefusal('Tenants - this tenant is out of credits (shard float 0, this operation costs 3): its operations stop'), true);
  assert.equal(isSwitchOffTagRefusal('Tenants - the fee is above the signed maxFee'), false);
  assert.equal(isSwitchOffTagRefusal('Part-Balance to low'), false);
  const shard = '5'.repeat(64);
  assert.equal(proposalEscrowShard({tenantFee: {state: 'held', shard}}), shard);
  assert.equal(proposalEscrowShard({tenantFee: {state: 'paid', shard}}), null);
  assert.equal(proposalEscrowShard({tenantFee: {state: 'held', shard: 'x'}}), null);
  assert.equal(proposalEscrowShard({}), null);
  const built = buildMembershipTransfer(input());
  const none = feeBoundShape(built.tx, '105', undefined);
  assert.deepEqual(none.$i.owner.tenant, {version: 2}, 'no cap: no id and no maxFee (the ledger applies its 3% limit)');
  assert.equal(none.$r, undefined, 'the tag-free form names no $r.tenant');
  assert.deepEqual(none.$o, built.tx.$o, 'the same shard');
  assert.deepEqual(built.tx.$i.owner.tenant, {id: TENANT, version: 2, maxFee: '105'}, 'the input is not changed');
  assert.deepEqual(feeBoundShape(built.tx, '105', '105').$i.owner.tenant, {id: TENANT, version: 2, maxFee: '105'});
  assert.deepEqual(feeBoundShape(built.tx, '105', '200').$i.owner.tenant, {id: TENANT, version: 2, maxFee: '200'}, 'a cap is passed through');
  assert.deepEqual(feeBoundShape(built.tx, '105', '200').$r, {tenant: TENANT}, 'a capped (tagged) send keeps $r.tenant (M3)');
  assert.equal(code(() => feeBoundShape(built.tx, '106', '105')), 'VALIDATION', 'a cap below the quote is refused early');
  assert.equal(code(() => feeBoundShape(built.tx, '1', '1.5')), 'VALIDATION');
});

const REJECT = (message: string) => ({$umid: 'umid-x', $summary: {commit: 0, vote: 0, errors: [message]}, $streams: {new: [], updated: []}});

/** One transferOnLedger with NO tenant option (unless `tenant` is given) against stubbed nodes; `docs(id)` gives the ledger's documents. */
async function auto(
  docs: (id: string) => Record<string, Record<string, unknown>>,
  options: {maxTenantFee?: string; tenant?: {id: string}; postReply?: (n: number, body: any) => unknown; behaviours?: Node[]} = {},
) {
  const key = VarnirClient.generateKey();
  const id = VarnirClient.computeIdentity(key.publicKeyHex);
  const net = stubNetwork(options.behaviours ?? ['ok', 'ok', 'ok', 'ok'], docs(id), options.postReply);
  let result: any;
  let error: unknown;
  try {
    const client = new VarnirClient({network: 'testnet', identity: id, privateKeyHex: key.privateKeyHex});
    (client as any).assertWithinAvailable = async () => undefined;
    result = await client.transferOnLedger({
      to: PEER,
      chain: 'sep',
      amount: '0.00000000000001',
      ...(options.maxTenantFee !== undefined ? {maxTenantFee: options.maxTenantFee} : {}),
      ...(options.tenant ? {tenant: options.tenant} : {}),
    });
  } catch (e) {
    error = e;
  } finally {
    net.restore();
  }
  return {id, result, error, sent: net.posts.filter((p) => p.body?.$tx).map((p) => p.body.$tx), nodeReads: net.nodeReads, url: net.posts.map((p) => p.url)};
}

const memberDocs = (m: Record<string, unknown> = master()) => (id: string) => ({[TENANT]: m, [id]: {_id: id, ...withM(m, id)}});

test('no tenant option, a member with no cap: names its one valid shard in the tag-free form (no id, no maxFee), enters at the tenant node', async () => {
  const r = await auto(memberDocs());
  assert.equal(r.error, undefined, String(r.error));
  assert.equal(r.sent.length, 1);
  const tx = r.sent[0];
  assert.deepEqual(tx.$i.owner.tenant, {version: 2}, 'no cap: no bound is filled in; the ledger limits it to 3%');
  const index = parseInt(h(r.id).slice(0, 8), 16) % 4;
  assert.deepEqual(tx.$o.tenant, {$stream: h(TENANT + 'tenant.shard.' + index)}, 'the shard the contract computes for this sender');
  assert.equal(tx.$r, undefined, 'the tag-free form is priced from the shard copy: no $r.tenant');
  assert.deepEqual(r.result.tenant.quote, {fee: '105', total: '10105'});
  assert.ok(r.url[0]!.startsWith(entryNodeOrder(NODES, TENANT)[0]!), "sent through the tenant family's entry node");
  assert.deepEqual(r.nodeReads.map((n) => n.streams[0]), [r.id, TENANT], 'own stream, then the tenancy it names');
});

test('M3 (with a cap, the tagged form): every shard copy current: no $r.tenant; a lapsed copy falls back to $r.tenant, same bound', async () => {
  const now = Date.now();
  const synced = master({copySeq: 1, copyEpoch: 1, copyValidUntil: now + DAY, copySynced: [0, 1, 2, 3], shardsCreated: 4});
  const a = await auto(memberDocs(synced), {maxTenantFee: '200'});
  assert.equal(a.error, undefined, String(a.error));
  assert.equal(a.sent[0].$r, undefined);
  assert.equal(typeof a.sent[0].$o.tenant.$stream, 'string');
  const lapsed = master({copySeq: 1, copyEpoch: 1, copyValidUntil: now + 60_000, copySynced: [0, 1, 2, 3], shardsCreated: 4});
  const b = await auto(memberDocs(lapsed), {maxTenantFee: '200'});
  assert.deepEqual(b.sent[0].$r, {tenant: TENANT});
  assert.deepEqual(b.sent[0].$i.owner.tenant, {id: TENANT, version: 2, maxFee: '200'});
  assert.deepEqual(b.sent[0].$i.owner.tenant, a.sent[0].$i.owner.tenant);
  assert.equal(typeof b.sent[0].$o.tenant.$stream, 'string');
});

test('no tenant option, a sub-tenancy member: parentVersion and $r.parent always (the ledger requires them); a cap adds id and maxFee', async () => {
  const sub = master({tenantId: SUB, parentId: TENANT, feeConfig: {version: 7, shards: 2, rates: {transfer: {bps: 30, flat: '1'}}}});
  const docs = (id: string) => ({[SUB]: sub, [TENANT]: master(), [id]: {_id: id, ...withM(sub, id)}});
  const r = await auto(docs);
  assert.equal(r.error, undefined, String(r.error));
  assert.deepEqual(r.sent[0].$i.owner.tenant, {version: 7, parentVersion: 2});
  assert.deepEqual(r.sent[0].$r, {parent: TENANT});
  const capped = await auto(docs, {maxTenantFee: '136'});
  assert.deepEqual(capped.sent[0].$i.owner.tenant, {id: SUB, version: 7, parentVersion: 2, maxFee: '136'});
  assert.deepEqual(capped.sent[0].$r, {tenant: SUB, parent: TENANT});
});

test('no tenant option, sends untagged as before: no record, no m, revoked, stopped, live signing, no master there, parent stopped', async () => {
  const sub = master({tenantId: SUB, parentId: TENANT});
  const cases: Array<[string, (id: string) => Record<string, Record<string, unknown>>]> = [
    ['no record', (id) => ({[TENANT]: master(), [id]: {_id: id}})],
    ['no m', (id) => ({[TENANT]: master(), [id]: {_id: id, tm: {h: tenantMemberHash(master(), id), issued: 5}}})],
    ['revoked', memberDocs(master({revokedBefore: 10}))],
    ['stopped', memberDocs(master({suspended: true}))],
    ['live signing', memberDocs(master({signing: {mode: 'live'}}))],
    ['no master at tm.m', (id) => ({[id]: {_id: id, ...withM(master(), id)}})],
    ['parent stopped', (id) => ({[SUB]: sub, [TENANT]: master({suspended: true}), [id]: {_id: id, ...withM(sub, id)}})],
    ['own stream not on the ledger', () => ({[TENANT]: master()})],
  ];
  for (const [name, docs] of cases) {
    const r = await auto(docs);
    assert.equal(r.error, undefined, `${name}: ${String(r.error)}`);
    assert.equal(r.sent.length, 1, name);
    assert.equal(r.sent[0].$i.owner.tenant, undefined, `${name}: no tag`);
    assert.equal(r.sent[0].$o.tenant, undefined, `${name}: never names a shard`);
    assert.equal(r.sent[0].$r, undefined, name);
    assert.equal(r.result.tenant, undefined, name);
  }
  // No record at all: the tenancy is never read.
  const none = await auto((id) => ({[TENANT]: master(), [id]: {_id: id}}));
  assert.deepEqual(none.nodeReads.map((n) => n.streams[0]), [none.id]);
});

test('no tenant option: own stream unreadable sends untagged (the ledger decides); the tenancy unreadable is TENANT_READ_FAILED, nothing sent', async () => {
  const down = await auto(memberDocs(), {behaviours: ['down', 'down', 'down', 'down']});
  assert.equal(down.error, undefined, String(down.error));
  assert.equal(down.sent[0].$i.owner.tenant, undefined);
  // The identity answers; the tenancy read finds no node.
  const key = VarnirClient.generateKey();
  const id = VarnirClient.computeIdentity(key.publicKeyHex);
  const original = globalThis.fetch;
  const posted: any[] = [];
  let reads = 0;
  globalThis.fetch = (async (url: string, init?: {body?: string}) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (String(url).endsWith('/a/stream')) {
      reads++;
      if (body.$streams[0] === id) {
        const reply = [{_id: id, _rev: '1-a', ...withM(master(), id)}, {_id: `${id}:stream`, _rev: '1-b', umid: 'u'}];
        return {ok: true, status: 200, json: async () => reply, text: async () => JSON.stringify(reply)};
      }
      throw new TypeError('fetch failed');
    }
    posted.push(body);
    return {ok: true, status: 200, json: async () => ({$umid: 'u', $summary: {commit: 4}}), text: async () => ''};
  }) as unknown as typeof globalThis.fetch;
  try {
    const client = new VarnirClient({network: 'testnet', identity: id, privateKeyHex: key.privateKeyHex});
    (client as any).assertWithinAvailable = async () => undefined;
    await assert.rejects(client.transferOnLedger({to: PEER, chain: 'sep', amount: '0.00000000000001'}), (e: unknown) => readFailed(e));
  } finally {
    globalThis.fetch = original;
  }
  assert.ok(reads >= 2);
  assert.equal(posted.length, 0, 'nothing sent');
});

test('maxTenantFee: a fee above what the user saw is refused before signing; exactly it is sent; a non-member ignores it', async () => {
  const above = await auto(memberDocs(), {maxTenantFee: '104'});
  assert.ok(above.error instanceof VarnirError && above.error.code === 'VALIDATION', String(above.error));
  assert.match((above.error as Error).message, /fee of 105.*above the 104 agreed/);
  assert.equal(above.sent.length, 0, 'nothing signed or sent');
  const exact = await auto(memberDocs(), {maxTenantFee: '105'});
  assert.equal(exact.error, undefined, String(exact.error));
  assert.equal(exact.sent[0].$i.owner.tenant.maxFee, '105');
  const hub = await auto((id) => ({[id]: {_id: id}}), {maxTenantFee: '0'});
  assert.equal(hub.error, undefined, String(hub.error));
});

test('the cap (optional, Adam 2026-11-30): no cap, no bound is filled in; a cap is passed through as maxFee; below the quote, refused early', async () => {
  const dear = master({feeConfig: {version: 2, shards: 4, rates: {transfer: {bps: 500, flat: '5'}}}});
  const none = await auto(memberDocs(dear));
  assert.equal(none.error, undefined, String(none.error));
  assert.equal(none.sent[0].$i.owner.tenant.maxFee, undefined, 'no client ceiling and no auto-filled bound: the ledger applies its own');
  const above = await auto(memberDocs(dear), {maxTenantFee: '600'});
  assert.deepEqual(above.sent[0].$i.owner.tenant, {id: TENANT, version: 2, maxFee: '600'}, 'the cap, signed as given: what the contract checks');
  const below = await auto(memberDocs(dear), {maxTenantFee: '504'});
  assert.ok(below.error instanceof VarnirError && below.error.code === 'VALIDATION', String(below.error));
  assert.equal(below.sent.length, 0);
  // A caller-named tenancy keeps the gateway's shape (the quote as maxFee), or the cap when given.
  assert.equal((await auto(memberDocs(dear), {tenant: {id: TENANT}})).sent[0].$i.owner.tenant.maxFee, '505');
  assert.equal((await auto(memberDocs(dear), {tenant: {id: TENANT}, maxTenantFee: '700'})).sent[0].$i.owner.tenant.maxFee, '700');
});

const OUT_OF_CREDITS ='Tenants - this tenant is out of credits (shard float 0, this operation costs 3): its operations stop until it is topped up; try again in a few minutes';

test('switch OFF: a tag the SDK added on its own, refused only because tag-free fees are off, is sent once more untagged', async () => {
  for (const message of ['Tenants - a shard named without a tenant id needs tag-free fees (tenantFeeFromIdentity), which are not on: tag the send with its tenancy, or send without the shard', 'Tenants - a tenant-tagged transfer cannot be held for co-signing yet', 'Tenants - a key with a spending policy cannot send a tenant-tagged transfer', OUT_OF_CREDITS]) {
    const r = await auto(memberDocs(), {postReply: (n) => (n === 1 ? REJECT(message) : undefined)});
    assert.equal(r.error, undefined, `${message}: ${String(r.error)}`);
    assert.equal(r.sent.length, 2, 'the tagged send, then the same transfer untagged');
    assert.equal(typeof r.sent[0].$i.owner.tenant, 'object');
    assert.equal(r.sent[1].$i.owner.tenant, undefined);
    assert.equal(r.sent[1].$o.tenant, undefined);
    assert.equal(r.sent[1].$r, undefined);
    assert.equal(r.result.tenant, undefined, 'no tenancy fee was charged');
  }
});

test('switch ON (the untagged retry refused "name its shard"): the first refusal is what the caller sees; other refusals are never retried', async () => {
  const on = await auto(memberDocs(), {postReply: (n) => REJECT(n === 1 ? OUT_OF_CREDITS : 'Tenants - this identity belongs to a tenancy: name its shard ($o.tenant)')});
  assert.equal((on.error as Error)?.message, OUT_OF_CREDITS);
  assert.equal(on.sent.length, 2);
  const other = await auto(memberDocs(), {postReply: () => REJECT('Tenants - the tenancy fee 105 is above the signed maxFee 100')});
  assert.match(String(other.error), /above the signed maxFee/);
  assert.equal(other.sent.length, 1, 'a fee or membership refusal is not retried untagged');
  // A tenancy the caller named is never retried untagged.
  const named = await auto(memberDocs(), {tenant: {id: TENANT}, postReply: () => REJECT('Tenants - a tenant-tagged transfer cannot be held for co-signing yet')});
  assert.match(String(named.error), /cannot be held for co-signing yet/);
  assert.equal(named.sent.length, 1);
});

test('the double-send guard: a switch-off refusal that arrives AFTER A TRANSPORT FAILURE is never retried untagged', async () => {
  // Node 1 drops the tagged send (it may have committed), node 2 then refuses it with a switch-off message.
  const r = await auto(memberDocs(), {maxTenantFee: '200', postReply: (n) => (n === 1 ? 'transport' : REJECT('Tenants - a key with a spending policy cannot send a tenant-tagged transfer'))});
  assert.ok(r.error instanceof VarnirError, String(r.error));
  assert.equal((r.error as {afterTransportFailure?: boolean}).afterTransportFailure, true);
  assert.equal(r.sent.length, 2, 'the same tagged bytes, to two nodes');
  assert.ok(r.sent.every((tx) => tx.$i.owner.tenant !== undefined), 'no untagged retry: the first may have committed');
});

test('a switch-off refusal is remembered for a few minutes for the same tm: no tenancy read, no tagged send; a changed tm ends it', async () => {
  const key = VarnirClient.generateKey();
  const id = VarnirClient.computeIdentity(key.publicKeyHex);
  const docs: Record<string, Record<string, unknown>> = {[TENANT]: master(), [id]: {_id: id, ...withM(master(), id)}};
  const OFF = 'Tenants - a shard named without a tenant id needs tag-free fees (tenantFeeFromIdentity), which are not on';
  const net = stubNetwork(['ok', 'ok', 'ok', 'ok'], docs, (_n, body) => (body.$tx?.$o?.tenant ? REJECT(OFF) : undefined));
  try {
    const client = new VarnirClient({network: 'testnet', identity: id, privateKeyHex: key.privateKeyHex});
    (client as any).assertWithinAvailable = async () => undefined;
    const send = () => client.transferOnLedger({to: PEER, chain: 'sep', amount: '0.00000000000001'});
    await send();
    const txs = () => net.posts.filter((p) => p.body?.$tx).map((p) => p.body.$tx);
    assert.equal(txs().length, 2, 'tag-free form refused, then untagged');
    const readsBefore = net.nodeReads.length;
    await send();
    assert.equal(txs().length, 3, 'one send: straight to untagged');
    assert.equal(txs()[2].$o.tenant, undefined);
    assert.deepEqual(net.nodeReads.slice(readsBefore).map((n) => n.streams[0]), [id], 'only its own stream was read');
    // A new membership record (here: issued again) ends the memory: it tags again.
    docs[id] = {_id: id, ...withM(master(), id, {issued: 6})};
    await send();
    assert.equal(typeof txs()[3].$o.tenant, 'object', 'tagged again');
    // Expired: tags again too.
    (client as any).tagFreeOff = {until: Date.now() - 1, tm: (client as any).tagFreeOff.tm};
    await send();
    assert.equal(typeof txs()[txs().length - 2].$o.tenant, 'object');
  } finally {
    net.restore();
  }
});

test('the switch turned on while a switch-off is remembered: the untagged send refused "name its shard" clears it and is sent tagged in the same call', async () => {
  const key = VarnirClient.generateKey();
  const id = VarnirClient.computeIdentity(key.publicKeyHex);
  const docs: Record<string, Record<string, unknown>> = {[TENANT]: master(), [id]: {_id: id, ...withM(master(), id)}};
  const OFF = 'Tenants - a shard named without a tenant id needs tag-free fees (tenantFeeFromIdentity), which are not on';
  const ON = 'Tenants - this identity belongs to a tenancy: name its shard ($o.tenant)';
  let switchOn = false;
  const net = stubNetwork(['ok', 'ok', 'ok', 'ok'], docs, (_n, body) => {
    if (!body.$tx) return undefined;
    if (body.$tx.$o?.tenant) return switchOn ? undefined : REJECT(OFF);
    return switchOn ? REJECT(ON) : undefined;
  });
  try {
    const client = new VarnirClient({network: 'testnet', identity: id, privateKeyHex: key.privateKeyHex});
    (client as any).assertWithinAvailable = async () => undefined;
    const send = () => client.transferOnLedger({to: PEER, chain: 'sep', amount: '0.00000000000001'});
    const txs = () => net.posts.filter((p) => p.body?.$tx).map((p) => p.body.$tx);
    await send();
    assert.ok((client as any).tagFreeOff, 'the switch is off: remembered');
    switchOn = true;
    const r = await send();
    assert.equal(txs().length, 4, 'tagged, untagged, then (switch on) untagged refused and tagged again');
    assert.equal(txs()[2].$o.tenant, undefined);
    assert.equal(typeof txs()[3].$o.tenant, 'object', 'the in-call retry is tagged');
    assert.ok(r.tenant, 'the tenancy fee is reported');
    assert.equal((client as any).tagFreeOff, null, 'the memory is cleared');
    const readsBefore = net.nodeReads.length;
    await send();
    assert.equal(typeof txs()[4].$o.tenant, 'object', 'the next send is tagged straight away');
    assert.deepEqual(net.nodeReads.slice(readsBefore).map((n) => n.streams[0]), [id, TENANT], 'the tenancy is read again');
  } finally {
    net.restore();
  }
});

const OFF_REFUSAL = 'Tenants - a shard named without a tenant id needs tag-free fees (tenantFeeFromIdentity), which are not on';
const SHARD_REFUSAL = 'Tenants - this identity belongs to a tenancy: name its shard ($o.tenant)';

/**
 * A member client whose switch-off refusal is remembered (a first send with the switch off: tagged refused, untagged
 * accepted); `then` answers every later transaction POST (n counts from 1 after the memory was set).
 */
async function remembering(then: (n: number, tx: any, docs: Record<string, Record<string, unknown>>, id: string) => unknown) {
  const key = VarnirClient.generateKey();
  const id = VarnirClient.computeIdentity(key.publicKeyHex);
  const docs: Record<string, Record<string, unknown>> = {[TENANT]: master(), [id]: {_id: id, ...withM(master(), id)}};
  let after = -1;
  const net = stubNetwork(['ok', 'ok', 'ok', 'ok'], docs, (n, body) => {
    if (!body.$tx) return undefined;
    if (after < 0) return body.$tx.$o?.tenant ? REJECT(OFF_REFUSAL) : undefined;
    return then(n - after, body.$tx, docs, id);
  });
  const client = new VarnirClient({network: 'testnet', identity: id, privateKeyHex: key.privateKeyHex});
  (client as any).assertWithinAvailable = async () => undefined;
  const send = (extra: Record<string, unknown> = {}) => client.transferOnLedger({to: PEER, chain: 'sep', amount: '0.00000000000001', ...extra});
  try {
    await send();
  } catch (e) {
    net.restore();
    throw e;
  }
  assert.ok((client as any).tagFreeOff, 'remembered');
  after = net.posts.length;
  const later = () => net.posts.slice(after).filter((p) => p.body?.$tx).map((p) => p.body.$tx);
  return {net, client, send, later};
}

test('a cap skips the switch-off memory: the capped form names the tenancy id, which the ledger accepts with the switch off', async () => {
  const r = await remembering(() => undefined);
  try {
    const result = await r.send({maxTenantFee: '200'});
    assert.equal(r.later().length, 1);
    assert.deepEqual(r.later()[0].$i.owner.tenant, {id: TENANT, version: 2, maxFee: '200'});
    assert.ok(r.later()[0].$o.tenant, 'tagged');
    assert.ok(result.tenant);
  } finally {
    r.net.restore();
  }
});

test('the double-send guard under the memory: an untagged send refused "name its shard" after a transport failure is thrown, never rebuilt tagged; the memory is cleared', async () => {
  const r = await remembering((n) => (n === 1 ? 'transport' : REJECT(SHARD_REFUSAL)));
  try {
    await assert.rejects(r.send(), (e: any) => e instanceof LedgerRejection && e.afterTransportFailure === true && /name its shard/.test(e.message));
    const sent = r.later();
    assert.equal(sent.length, 2, 'the same untagged bytes, to the node that dropped it and then the next');
    assert.equal(new Set(sent.map((tx) => JSON.stringify(tx))).size, 1, 'one untagged transaction, no second send');
    assert.ok(sent.every((tx) => tx.$o.tenant === undefined && tx.$i.owner.tenant === undefined), 'no tagged send');
    assert.equal((r.client as any).tagFreeOff, null, 'the memory is cleared');
  } finally {
    r.net.restore();
  }
});

test('the fresh read after a stale memory finds no tenancy: the refusal is thrown, with no second send', async () => {
  const r = await remembering((_n, _tx, docs, id) => {
    // The member left meanwhile: its record no longer names a tenancy.
    docs[id] = {_id: id};
    return REJECT(SHARD_REFUSAL);
  });
  try {
    await assert.rejects(r.send(), (e: any) => e instanceof LedgerRejection && /name its shard/.test(e.message));
    assert.equal(r.later().length, 1, 'the untagged send only');
  } finally {
    r.net.restore();
  }
});

test('no memory: an untagged send refused "name its shard" is thrown as is, with no tagged rebuild', async () => {
  const docs = (id: string) => ({[TENANT]: master(), [id]: {_id: id}});
  const baseline = await auto(docs);
  const r = await auto(docs, {postReply: () => REJECT(SHARD_REFUSAL)});
  assert.match(String((r.error as Error)?.message), /name its shard/);
  assert.equal(r.sent.length, 1);
  assert.equal(r.nodeReads.length, baseline.nodeReads.length, 'no fresh read: nothing was remembered');
  assert.equal(r.sent[0].$o.tenant, undefined);
});

test('the own-tenancy builder rethrows a refusal of the call\'s own input (a malformed to): VALIDATION, nothing sent', async () => {
  const key = VarnirClient.generateKey();
  const id = VarnirClient.computeIdentity(key.publicKeyHex);
  const net = stubNetwork(['ok', 'ok', 'ok', 'ok'], memberDocs()(id));
  try {
    const client = new VarnirClient({network: 'testnet', identity: id, privateKeyHex: key.privateKeyHex});
    (client as any).assertWithinAvailable = async () => undefined;
    await assert.rejects(
      client.transferOnLedger({to: 'not-an-identity', chain: 'sep', amount: '0.00000000000001'}),
      (e: any) => e instanceof VarnirError && e.code === 'VALIDATION' && /from and to/.test(e.message),
    );
    assert.equal(net.posts.filter((p) => p.body?.$tx).length, 0);
  } finally {
    net.restore();
  }
});

test('a member whose tenancy config the builder cannot use (malformed priority map) is sent untagged, not blocked', async () => {
  const id0 = (await auto(memberDocs())).id; void id0;
  const r = await auto((id) => {
    const m = master({feeConfig: {version: 2, shards: 4, priority: {[id]: 3}, rates: {transfer: {bps: 100, flat: '5'}}}});
    return {[TENANT]: m, [id]: {_id: id, ...withM(m, id)}};
  });
  assert.equal(r.error, undefined, String(r.error));
  assert.equal(r.sent.length, 1);
  assert.equal(r.sent[0].$i.owner.tenant, undefined);
});

// ---- W2 (B6), the member-paid withdrawal, and quoteTenantFee: the member names its shard unsigned in $o.tenant ----

const W_RATES = {transfer: {bps: 100, flat: '5'}, withdrawal: {bps: 200, flat: '7'}};
const wMaster = (over: Record<string, unknown> = {}) => master({feeConfig: {version: 2, shards: 4, rates: W_RATES}, ...over});
const L1_TO = '0x' + 'ab'.repeat(20);
const plainWithdrawal = () => ({$contract: CT, $namespace: 'varnir', $entry: 'sign', $i: {owner: {$stream: user, network: 'SEP', token: '#native', amount: '10000', to: L1_TO}}, $r: {}});
const wInput = (over: Record<string, unknown> = {}) => ({tx: plainWithdrawal(), from: user, amount: '10000', tenantId: TENANT, master: wMaster(), senderState: member(wMaster()), ...over});

test('buildMemberWithdrawal (W2): the shard unsigned in $o.tenant, a bound with no id, no $r.tenant; the withdrawal fee quoted', () => {
  const plain = plainWithdrawal();
  const b = buildMemberWithdrawal(wInput({tx: plain}));
  const shard = h(TENANT + 'tenant.shard.' + (parseInt(h(user).slice(0, 8), 16) % 4));
  assert.deepEqual(b.tx.$i.owner, {...plain.$i.owner, tenant: {version: 2}}, 'no id (that is the tenant-paid kind) and no cap');
  assert.deepEqual(b.tx.$o, {tenant: {$stream: shard}});
  assert.equal(b.tx.$i.tenant, undefined, 'never $i.tenant: no tenant key signs a member-paid withdrawal');
  assert.deepEqual(b.tx.$r, {}, 'no $r.tenant: the ledger prices it from the shard copy');
  // rates.withdrawal 200 bps of 10000 = 200, + 7 flat.
  assert.deepEqual(b.quote, {fee: String(200 + 7), total: String(10000 + 207)});
  assert.equal(b.shardId, shard);
  assert.equal(b.entryLabel, TENANT);
  assert.deepEqual(plain, plainWithdrawal(), 'the input tx is not changed');
  assert.deepEqual(buildMemberWithdrawal(wInput({maxFee: '207'})).tx.$i.owner.tenant, {version: 2, maxFee: '207'}, 'a cap is signed as maxFee');
  assert.equal(code(() => buildMemberWithdrawal(wInput({maxFee: '206'}))), 'VALIDATION', 'a cap below the quote: nothing signed');
  assert.equal(code(() => buildMemberWithdrawal(wInput({maxFee: '2.5'}))), 'VALIDATION');
  // No withdrawal rate: fee 0, the shard is still named (with the switch on an unnamed member withdrawal is refused).
  assert.deepEqual(buildMemberWithdrawal(wInput({master: master(), senderState: member(master())})).quote, {fee: '0', total: '10000'});
  // A cap of '0' (a wallet showed no fee) is valid: signed as maxFee '0', nothing else changes; a fee above it is refused.
  const zero = buildMemberWithdrawal(wInput({master: master(), senderState: member(master()), maxFee: '0'}));
  assert.deepEqual(zero.tx.$i.owner.tenant, {...buildMemberWithdrawal(wInput({master: master(), senderState: member(master())})).tx.$i.owner.tenant, maxFee: '0'});
  assert.equal(zero.quote.fee, '0');
  assert.equal(code(() => buildMemberWithdrawal(wInput({maxFee: '0'}))), 'VALIDATION', 'a fee that rose above a cap of 0: nothing signed');
});

test('buildMemberWithdrawal: a sub-tenancy signs parentVersion and reads $r.parent; refusals as the transfer builder', () => {
  const sub = master({tenantId: SUB, parentId: TENANT, feeConfig: {version: 7, shards: 2, rates: {withdrawal: {bps: 30, flat: '1'}}}});
  const b = buildMemberWithdrawal(wInput({tenantId: SUB, master: sub, parent: wMaster(), senderState: member(sub)}));
  assert.deepEqual(b.tx.$i.owner.tenant, {version: 7, parentVersion: 2});
  assert.deepEqual(b.tx.$r, {parent: TENANT});
  // base: the parent's 200 bps / 7 flat = 207; overlay 30 bps / 1 flat = 31.
  assert.deepEqual(b.quote, {base: '207', overlay: '31', fee: '238', total: '10238'});
  assert.equal(b.entryLabel, TENANT);
  assert.equal(code(() => buildMemberWithdrawal(wInput({tenantId: SUB, master: sub, senderState: member(sub)}))), 'NOT_FOUND', 'no parent read');
  assert.equal(code(() => buildMemberWithdrawal(wInput({master: wMaster({signing: {mode: 'live'}})}))), 'TENANT_NEEDS_GATEWAY');
  assert.equal(code(() => buildMemberWithdrawal(wInput({senderState: {}}))), 'TENANT_NOT_MEMBER');
  assert.equal(code(() => buildMemberWithdrawal(wInput({master: wMaster({revokedBefore: NOW})}))), 'TENANT_NOT_MEMBER');
  assert.equal(code(() => buildMemberWithdrawal(wInput({amount: '0'}))), 'VALIDATION');
  assert.deepEqual(quoteMemberFee(wMaster(), undefined, 'transfer', '10000'), {fee: '105'});
});

/** One send() pinned to L1 against stubbed nodes; `docs(id)` gives the ledger's documents. */
async function withdraw(
  docs: (id: string) => Record<string, Record<string, unknown>>,
  options: {maxTenantFee?: string; maxWithdrawalTenantFee?: string; to?: string; postReply?: (n: number, body: any) => unknown; client?: VarnirClient; key?: {privateKeyHex: string; publicKeyHex: string}} = {},
) {
  const key = options.key ?? VarnirClient.generateKey();
  const id = VarnirClient.computeIdentity(key.publicKeyHex);
  const net = stubNetwork(['ok', 'ok', 'ok', 'ok'], docs(id), options.postReply);
  const checked: string[] = [];
  let result: any;
  let error: unknown;
  try {
    const client = options.client ?? new VarnirClient({network: 'testnet', identity: id, privateKeyHex: key.privateKeyHex});
    (client as any).assertWithinAvailable = async (_n: string, _t: string, raw: string) => void checked.push(raw);
    result = await client.send({
      to: options.to ?? L1_TO,
      chain: 'sep',
      amount: '0.00000000000001',
      ...(options.to === undefined ? {settlement: 'l1' as const} : {}),
      ...(options.maxTenantFee !== undefined ? {maxTenantFee: options.maxTenantFee} : {}),
      ...(options.maxWithdrawalTenantFee !== undefined ? {maxWithdrawalTenantFee: options.maxWithdrawalTenantFee} : {}),
    });
  } catch (e) {
    error = e;
  } finally {
    net.restore();
  }
  return {id, result, error, checked, sent: net.posts.filter((p) => p.body?.$tx).map((p) => p.body.$tx), nodeReads: net.nodeReads, url: net.posts.map((p) => p.url)};
}

const wDocs = (m: Record<string, unknown> = wMaster()) => (id: string) => ({[TENANT]: m, [id]: {_id: id, ...withM(m, id)}});
const NAME_SHARD = 'Tenants - this identity belongs to a tenancy: name its shard ($o.tenant)';

test('send() to L1, a member: names its shard unsigned (W2), enters at the tenant node, checks amount + fee, reports the quote', async () => {
  const r = await withdraw(wDocs());
  assert.equal(r.error, undefined, String(r.error));
  assert.equal(r.sent.length, 1);
  const tx = r.sent[0];
  assert.equal(tx.$entry, 'sign');
  assert.deepEqual(tx.$i.owner.tenant, {version: 2});
  const index = parseInt(h(r.id).slice(0, 8), 16) % 4;
  assert.deepEqual(tx.$o, {tenant: {$stream: h(TENANT + 'tenant.shard.' + index)}});
  assert.deepEqual(tx.$r, {});
  assert.equal(tx.$i.tenant, undefined);
  assert.equal(typeof tx.$expire, 'number');
  assert.deepEqual(r.checked, ['10207'], 'the advisory balance check counts the tenancy fee');
  assert.deepEqual(r.result.tenant, {shardId: h(TENANT + 'tenant.shard.' + index), quote: {fee: '207', total: '10207'}});
  assert.equal(r.result.settledOn, 'l1');
  assert.ok(r.url[0]!.startsWith(entryNodeOrder(NODES, TENANT)[0]!), "sent through the tenant family's entry node");
});

test('send() to L1 with maxTenantFee: signed as the withdrawal bound; below the withdrawal quote, refused before signing', async () => {
  const capped = await withdraw(wDocs(), {maxTenantFee: '300'});
  assert.equal(capped.error, undefined, String(capped.error));
  assert.deepEqual(capped.sent[0].$i.owner.tenant, {version: 2, maxFee: '300'}, 'no id: still the member-paid kind');
  // 105 is the transfer quote: a cap shown for a ledger transfer does not cover this withdrawal's 207.
  const below = await withdraw(wDocs(), {maxTenantFee: '105'});
  assert.ok(below.error instanceof VarnirError && below.error.code === 'VALIDATION', String(below.error));
  assert.match((below.error as Error).message, /fee of 207 on this withdrawal, above the 105 agreed/);
  assert.equal(below.sent.length, 0, 'nothing signed or sent');
});

test('maxWithdrawalTenantFee: on the L1 path signed as the W2 bound; below the withdrawal quote refused; malformed refused before anything is sent', async () => {
  const capped = await withdraw(wDocs(), {maxWithdrawalTenantFee: '207'});
  assert.equal(capped.error, undefined, String(capped.error));
  assert.deepEqual(capped.sent[0].$i.owner.tenant, {version: 2, maxFee: '207'}, 'no id: the member-paid kind, bound as maxTenantFee would be');
  // It takes the place of maxTenantFee on the L1 path when both are given.
  const both = await withdraw(wDocs(), {maxTenantFee: '999', maxWithdrawalTenantFee: '250'});
  assert.equal(both.sent[0].$i.owner.tenant.maxFee, '250');
  const below = await withdraw(wDocs(), {maxWithdrawalTenantFee: '206'});
  assert.ok(below.error instanceof VarnirError && below.error.code === 'VALIDATION', String(below.error));
  assert.equal(below.sent.length, 0, 'nothing signed or sent');
  for (const bad of ['2.5', '-1', '', 'abc']) {
    const r = await withdraw(wDocs(), {maxWithdrawalTenantFee: bad});
    assert.ok(r.error instanceof VarnirError && r.error.code === 'VALIDATION', `${bad}: ${String(r.error)}`);
    assert.equal(r.nodeReads.length, 0, `${bad}: refused before any read`);
  }
  // A sender that is not a member ignores it: the plain withdrawal.
  const hub = await withdraw((id) => ({[TENANT]: wMaster(), [id]: {_id: id}}), {maxWithdrawalTenantFee: '0'});
  assert.equal(hub.error, undefined, String(hub.error));
  assert.equal(hub.sent[0].$o, undefined);
});

test('maxWithdrawalTenantFee on the ledger route (to a Varnir identity), a member sender: never signed, never the tagged form; identical to no option', async () => {
  const none = await withdraw(wDocs(), {to: PEER});
  const opt = await withdraw(wDocs(), {to: PEER, maxWithdrawalTenantFee: '1'});
  assert.equal(opt.error, undefined, String(opt.error));
  assert.equal(opt.result.settledOn, 'ledger');
  const tx = opt.sent[0];
  assert.equal(tx.$entry, 'transfer');
  assert.equal(tx.$i.owner.tenant.maxFee, undefined, 'no maxFee: a bound on a transfer would be the tagged form');
  assert.equal(tx.$i.owner.tenant.id, undefined, 'no tenancy id: not the tagged form');
  assert.equal(tx.$r?.tenant, undefined);
  // Each run is a fresh identity (so its own shard), so compare the shape: the tag-free form {version} either way.
  assert.deepEqual(tx.$i.owner.tenant, {version: 2});
  assert.deepEqual(tx.$i.owner.tenant, none.sent[0].$i.owner.tenant, 'the same bound as with no option at all');
  assert.deepEqual(Object.keys(tx.$i.owner).sort(), Object.keys(none.sent[0].$i.owner).sort());
  assert.deepEqual(tx.$r, none.sent[0].$r);
  // Contrast: maxTenantFee on the same route IS the tagged form (existing behaviour, unchanged).
  const tagged = await withdraw(wDocs(), {to: PEER, maxTenantFee: '1000'});
  assert.equal(tagged.sent[0].$i.owner.tenant.id, TENANT);
});

test('send() to L1, not a member the ledger counts: the plain withdrawal, as before (no record, stopped, live)', async () => {
  const cases: Array<[string, (id: string) => Record<string, Record<string, unknown>>]> = [
    ['no record', (id) => ({[TENANT]: wMaster(), [id]: {_id: id}})],
    ['stopped', wDocs(wMaster({suspended: true}))],
    ['live signing', wDocs(wMaster({signing: {mode: 'live'}}))],
    ['own stream not on the ledger', () => ({[TENANT]: wMaster()})],
  ];
  for (const [name, docs] of cases) {
    const r = await withdraw(docs);
    assert.equal(r.error, undefined, `${name}: ${String(r.error)}`);
    assert.equal(r.sent.length, 1, name);
    assert.equal(r.sent[0].$i.owner.tenant, undefined, name);
    assert.equal(r.sent[0].$o, undefined, `${name}: names no shard`);
    assert.equal(r.result.tenant, undefined, name);
    assert.deepEqual(r.checked, ['10000'], name);
  }
});

test('send() to L1, switch OFF: the shard refused, the plain withdrawal once; remembered: the next one is plain with no tenancy read', async () => {
  const key = VarnirClient.generateKey();
  const id = VarnirClient.computeIdentity(key.publicKeyHex);
  const client = new VarnirClient({network: 'testnet', identity: id, privateKeyHex: key.privateKeyHex});
  const off = (_n: number, body: any) => (body.$tx?.$o?.tenant ? REJECT(OFF_REFUSAL) : undefined);
  const first = await withdraw(wDocs(), {client, key, postReply: off});
  assert.equal(first.error, undefined, String(first.error));
  assert.equal(first.sent.length, 2);
  assert.equal(typeof first.sent[0].$o.tenant, 'object');
  assert.equal(first.sent[1].$o, undefined, 'then the plain withdrawal');
  assert.equal(first.result.tenant, undefined, 'no tenancy fee was charged');
  const second = await withdraw(wDocs(), {client, key, postReply: off});
  assert.equal(second.sent.length, 1);
  assert.equal(second.sent[0].$o, undefined);
  assert.deepEqual(second.nodeReads.map((n) => n.streams[0]), [id], 'only its own stream was read');
  // The switch then turned on: the plain withdrawal is refused "name its shard", the memory cleared, sent with the shard.
  const on = (_n: number, body: any) => (body.$tx?.$o?.tenant ? undefined : REJECT(NAME_SHARD));
  const third = await withdraw(wDocs(), {client, key, postReply: on});
  assert.equal(third.error, undefined, String(third.error));
  assert.equal(third.sent.length, 2);
  assert.equal(third.sent[0].$o, undefined);
  assert.equal(typeof third.sent[1].$o.tenant, 'object');
  assert.equal((client as any).tagFreeOff, null);
});

test('send() to L1 against CryptoTransfer 1.0.172 (before tag-free withdrawals): its tag-shape refusal of the shard-naming withdrawal is a switch-off refusal; the plain withdrawal once', async () => {
  const OLD_CONTRACT = 'Tenants - the tenant tag must be {id, version, maxFee} with maxFee a whole-number string';
  const old = (_n: number, body: any) => (body.$tx?.$o?.tenant ? REJECT(OLD_CONTRACT) : undefined);
  const r = await withdraw(wDocs(), {postReply: old});
  assert.equal(r.error, undefined, String(r.error));
  assert.equal(r.sent.length, 2);
  assert.equal(typeof r.sent[0].$o.tenant, 'object', 'the shard-naming withdrawal first');
  assert.equal(r.sent[1].$o, undefined, 'then the plain withdrawal');
  assert.equal(r.result.tenant, undefined, 'no tenancy fee was charged');
});

test('send() to L1: the switch ON refuses the plain retry: the first refusal is thrown; after a transport failure no plain retry at all', async () => {
  const onBoth = await withdraw(wDocs(), {postReply: (_n, body) => REJECT(body.$tx?.$o?.tenant ? OFF_REFUSAL : NAME_SHARD)});
  assert.ok(onBoth.error instanceof LedgerRejection, String(onBoth.error));
  assert.match((onBoth.error as Error).message, /needs tag-free fees/);
  const other = await withdraw(wDocs(), {postReply: () => REJECT('Part-Balance to low : 1 < 2')});
  assert.equal(other.sent.length, 1, 'any other refusal is not retried');
  const transport = await withdraw(wDocs(), {postReply: (n) => (n === 1 ? 'transport' : REJECT(OFF_REFUSAL))});
  assert.ok(transport.error instanceof VarnirError, String(transport.error));
  assert.ok(transport.sent.every((tx) => tx.$o?.tenant !== undefined), 'never the plain withdrawal: the first may have committed');
});

test('quoteTenantFee: both ops from the master\'s current fee config, the sender\'s shard; null for a hub sender; no signing', async () => {
  const key = VarnirClient.generateKey();
  const id = VarnirClient.computeIdentity(key.publicKeyHex);
  const sub = master({tenantId: SUB, parentId: TENANT, feeConfig: {version: 7, shards: 2, rates: {transfer: {bps: 30, flat: '1'}}}});
  const docs: Record<string, Record<string, unknown>> = {[TENANT]: wMaster(), [id]: {_id: id, ...withM(wMaster(), id)}};
  const net = stubNetwork(['ok', 'ok', 'ok', 'ok'], docs);
  try {
    const reader = new VarnirClient({network: 'testnet', identity: id, apiKey: VarnirClient.generateKey()});
    const q = await reader.quoteTenantFee({amountRaw: '10000'});
    assert.deepEqual(q, {
      tenantId: TENANT,
      shardId: h(TENANT + 'tenant.shard.' + (parseInt(h(id).slice(0, 8), 16) % 4)),
      transfer: {fee: '105'},
      withdrawal: {fee: '207'},
    });
    docs[SUB] = sub;
    docs[id] = {_id: id, ...withM(sub, id)};
    const s = await reader.quoteTenantFee({amountRaw: '10000'});
    assert.equal(s?.tenantId, SUB);
    assert.deepEqual(s?.transfer, {base: '105', overlay: '31', fee: '136'});
    assert.deepEqual(s?.withdrawal, {base: '207', overlay: '0', fee: '207'});
    docs[id] = {_id: id};
    assert.equal(await reader.quoteTenantFee({amountRaw: '10000'}), null);
    await assert.rejects(reader.quoteTenantFee({amountRaw: '1.5'}), (e: any) => e instanceof VarnirError && e.code === 'VALIDATION');
    assert.equal(net.posts.filter((p) => p.body?.$tx).length, 0, 'nothing signed or sent');
  } finally {
    net.restore();
  }
});
