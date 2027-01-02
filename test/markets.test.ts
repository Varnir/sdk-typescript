/**
 * The prediction-markets client (src/markets-rules.ts, src/markets.ts; the markets SDK design).
 *
 *  - finality(): the shared vectors agree with this build. The contract's own two tables, which Varnir.Markets, the
 *    minigate, the scanner and the tenant gateway pass, are checked in a monorepo-only test.
 *  - Orders: byte-identical to the shared vectors (vectors/markets.json; the minigate suite checks the same orders
 *    with the matcher's intake and signature check). Byte identity with markets-kit (what the bots sign and post) is
 *    checked in a monorepo-only test.
 *  - The namespace against a scripted gateway and four nodes: reads, every write's $tx (with $expire, signed by this
 *    identity, at the market's entry node), and a refusal for every rule it checks before signing.
 */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {VarnirError} from '../src/errors';
import {resolveNetwork} from '../src/networks';
import {verifyPayload} from '../src/pq-keys';
import {MARKETS_ACCESS_JOIN_PREFIX} from '../src/markets-access-message';
import {verifyMessage, signMessage} from '../src/signed-message';
import {signPayload} from '../src/pq-keys';
import {VarnirMarkets} from '../src/markets';
import {VarnirClient} from '../src/varnir-client';
import {buildMarketOrder, checkMarketOrder, marketEligibilityKey, marketFinality, marketOrderHash, marketsDirectoryId, marketTermsFrom, marketTradeBlock} from '../src/markets-rules';

const here = dirname(fileURLToPath(import.meta.url));
const V = JSON.parse(readFileSync(join(here, '../vectors/markets.json'), 'utf8'));
const F = V.fixture;
const MARKET: string = F.market.marketId;
const TENANT: string = F.master.tenantId;
const NOW: number = F.now;
const CLOSE: number = F.market.closeAt;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

// ── finality ──

test('finality: the vectors agree with this build', () => {
  for (const c of V.finality) assert.deepEqual(marketFinality(c.market, c.now), c.expected, c.name);
});

// ── orders ──

test('orders: the vectors reproduce byte for byte (order, json, hash, signature)', () => {
  const terms = marketTermsFrom(MARKET, F.market)!;
  for (const c of V.orders) {
    const i = c.input;
    const order = buildMarketOrder({maker: F.maker, side: i.side, outcome: i.outcome, shares: BigInt(i.shares), priceCents: i.priceCents, expire: i.expire, salt: i.salt, maxBps: i.maxBps, namespace: F.namespace, contract: F.marketsContractId}, terms, NOW);
    assert.equal(JSON.stringify(order), c.expected.json, c.name);
    assert.equal(marketOrderHash(order), c.expected.orderHash, c.name);
    assert.equal(signPayload(order, F.privateKey), c.expected.sig, c.name);
    assert.ok(verifyPayload(order, c.expected.sig, F.publicKey), `${c.name}: signature verifies`);
  }
});

test('orders: every build refusal of the vectors, with its code and words', () => {
  const terms = marketTermsFrom(MARKET, F.market)!;
  for (const c of V.buildRefusals) {
    const i = c.input;
    assert.throws(
      () => buildMarketOrder({maker: F.maker, side: i.side, outcome: i.outcome, shares: BigInt(i.shares), priceCents: i.priceCents, expire: i.expire, salt: i.salt, maxBps: i.maxBps, namespace: 'varnir', contract: F.marketsContractId}, terms, NOW),
      (e: unknown) => e instanceof VarnirError && e.code === c.expected.code && e.message === c.expected.error,
      c.name,
    );
  }
});

test('orders: checkMarketOrder gives each vector refusal word for word, and accepts the good orders', () => {
  const terms = marketTermsFrom(MARKET, F.market)!;
  for (const c of V.refusals) assert.equal(checkMarketOrder(c.order, terms), c.expected, c.name);
  for (const c of V.orders) assert.equal(checkMarketOrder(c.expected.order, terms), null, c.name);
});

test('ids: directory and eligibility key', () => {
  assert.equal(marketsDirectoryId(V.ids.directory.tenantId), V.ids.directory.expected);
  assert.equal(marketEligibilityKey(V.ids.eligibilityKey.tenantId, V.ids.eligibilityKey.userId), V.ids.eligibilityKey.expected);
});

test('trade block: the matcher words, step by step', () => {
  const m = F.market;
  const ok = F.master;
  assert.equal(marketTradeBlock(m, ok, NOW), null);
  assert.equal(marketTradeBlock(m, {...ok, markets: {...ok.markets, ceiling: 'view'}}, NOW), 'Markets - Varnir has not enabled trade for this tenant (ceiling view)');
  assert.equal(marketTradeBlock(m, {...ok, suspended: true}, NOW), 'Markets - this tenant is suspended');
  assert.equal(marketTradeBlock(m, {...ok, markets: {...ok.markets, mode: 'view'}}, NOW), "Markets - this tenant's markets mode is view: trade is needed");
  assert.equal(marketTradeBlock(m, {...ok, markets: {...ok.markets, pausedAt: 1}}, NOW), "Markets - this tenant's markets are paused");
  assert.equal(marketTradeBlock({...m, pausedAt: 1}, ok, NOW), 'Markets - this market is paused');
  assert.equal(marketTradeBlock(m, ok, CLOSE), 'Markets - this market is closed for trading');
});

// ── the namespace against a scripted network ──

const NODES = ['https://node1.test', 'https://node2.test', 'https://node3.test', 'https://node4.test'];
const GATES = ['https://gate1.test', 'https://gate2.test'];

interface Net {
  docs: Record<string, unknown>;
  /** What POST /order answers per gateway (default ok). */
  orderAnswer?: (gate: number) => unknown;
  /** A ledger answer per send (default commit). */
  ledger?: () => unknown;
  book?: unknown[];
  depth?: unknown;
  /** What ledger node n (1-based) serves for POST /a/stream: 'down', its own documents (a lagging node), or `docs`. */
  nodeView?: (node: number) => 'down' | Record<string, unknown> | undefined;
  access?: {status: number; body: unknown};
  /** The operator gateway's public /v1/config (404 when absent). */
  config?: unknown;
}

function network(net: Net) {
  const sent: Array<{node: number; tx: any}> = [];
  const posted: Array<{gate: number; body: any}> = [];
  const pruned: string[] = [];
  const access: Array<{url: string; body: any}> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: {method?: string; body?: string}) => {
    const u = String(url);
    const reply = (body: unknown, status = 200) => ({ok: status < 300, status, text: async () => JSON.stringify(body), json: async () => body});
    const gate = GATES.findIndex((g) => u.startsWith(g));
    const reader = NODES.findIndex((n) => u === `${n}/a/stream`);
    if (reader >= 0) {
      const view = net.nodeView ? net.nodeView(reader + 1) : undefined;
      if (view === 'down') throw new Error('connect ECONNREFUSED');
      const docs = view ?? net.docs;
      const ids = (JSON.parse(String(init?.body)).$streams as string[]).filter((x) => !x.includes(':'));
      const out: unknown[] = [];
      for (const id of ids) {
        const d = docs[id];
        if (d) out.push({...(d as object), _id: id, _rev: '1-r'}, {_id: `${id}:stream`, _rev: '1-m', umid: 'u'.repeat(64)});
      }
      return reply(out);
    }
    if (u.endsWith('/v1/config')) return net.config ? reply(net.config) : reply({error: 'no'}, 404);
    if (/\/markets\/book\//.test(u)) return reply({status: 'ok', marketId: MARKET, orders: net.book ?? []});
    if (/\/markets\/depth\//.test(u)) return reply(net.depth ?? {status: 'ok', bids: [], asks: []});
    if (u.endsWith('/book/orders')) return reply(net.book ?? []);
    if (u.endsWith('/order/prune')) {
      pruned.push(JSON.parse(String(init?.body)).orderHash);
      return reply({status: 'ok', pruned: true});
    }
    if (u.endsWith('/order/status')) return reply({status: 'ok', state: 'resting', filledShares: '300'});
    if (u.endsWith('/order')) {
      posted.push({gate, body: JSON.parse(String(init?.body))});
      return reply(net.orderAnswer ? net.orderAnswer(gate) : {status: 'ok'});
    }
    if (u.includes('/v1/markets/access')) {
      access.push({url: u, body: JSON.parse(String(init?.body))});
      return reply(net.access?.body ?? {status: 'enrolled'}, net.access?.status ?? 200);
    }
    const node = NODES.findIndex((n) => u === `${n}/`);
    if (node >= 0) {
      sent.push({node: node + 1, tx: JSON.parse(String(init?.body))});
      return reply(net.ledger ? net.ledger() : {$umid: 'u'.repeat(64), $summary: {total: 4, vote: 4, commit: 1}});
    }
    throw new Error(`unexpected request ${u}`);
  }) as unknown as typeof fetch;
  return {sent, posted, pruned, access, restore: () => (globalThis.fetch = original)};
}

function markets(opts: {now?: number; identity?: string; nodes?: string[]} = {}) {
  return new VarnirMarkets({
    config: resolveNetwork('testnet', {gateways: GATES, ledgerNodes: opts.nodes ?? NODES, contracts: {markets: F.marketsContractId}}),
    identity: opts.identity ?? F.maker,
    publicKeyHex: F.publicKey,
    sign: (payload) => signPayload(payload, F.privateKey),
    signMessage: (text) => signMessage(text, F.privateKey),
    now: () => opts.now ?? NOW,
  });
}

const baseDocs = (over: {market?: unknown; master?: unknown; maker?: unknown} = {}): Record<string, unknown> => ({
  [MARKET]: over.market ?? clone(F.market),
  [TENANT]: over.master ?? clone(F.master),
  [F.maker]: over.maker ?? clone(F.makerState),
  [marketsDirectoryId(TENANT)]: {kind: 'varnir.markets.dir', tenantId: TENANT, listed: [MARKET, 'e'.repeat(64)]},
});

async function rejects(p: Promise<unknown>, code: string, message: string | RegExp) {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof VarnirError, `not a VarnirError: ${String(e)}`);
    assert.equal(e.code, code);
    if (typeof message === 'string') assert.equal(e.message, message);
    else assert.match(e.message, message);
    return true;
  });
}

test('listMarkets: the directory, each market with its status; an unreadable id is reported, not guessed', async () => {
  const net = network({docs: baseDocs(), nodeView: (n) => (n === 1 ? 'down' : undefined)});
  try {
    const list = await markets().listMarkets(TENANT);
    assert.equal(list.markets.length, 1);
    assert.deepEqual(list.unreadable, ['e'.repeat(64)]);
    const m = list.markets[0]!;
    assert.equal(m.question, 'Will it?');
    assert.deepEqual(m.finality, {state: 'open', outcome: null, phase: null});
    assert.equal(m.tradeBlock, null);
    assert.equal(m.fillFeeBps, 100);
    assert.equal(m.caps.minOrder, '1000000');
    assert.deepEqual(m.resolution.resolvers, [F.market.resolution.resolvers[0]]);
  } finally {
    net.restore();
  }
});

test('listMarkets: a tenant with no directory has no markets', async () => {
  const docs = baseDocs();
  delete docs[marketsDirectoryId(TENANT)];
  const net = network({docs});
  try {
    assert.deepEqual(await markets().listMarkets(TENANT), {tenantId: TENANT, markets: [], unreadable: []});
  } finally {
    net.restore();
  }
});

test('getMarket: status after the close, votes in the trail, null for a stream that is not a market', async () => {
  const market = clone(F.market);
  market.resolution.votes = {[F.market.resolution.resolvers[0]]: {outcome: 'NO', evidenceHash: 'e'.repeat(64), at: CLOSE + 5}};
  market.resolution.proposal = {outcome: 'NO', at: CLOSE + 5};
  const net = network({docs: baseDocs({market})});
  try {
    const m = (await markets({now: CLOSE + 10}).getMarket(MARKET))!;
    assert.deepEqual(m.finality, {state: 'final', outcome: 'NO', phase: 'voted'});
    assert.equal(m.tradeBlock, 'Markets - this market is closed for trading');
    assert.equal(m.resolution.votes.length, 1);
    assert.equal(await markets().getMarket(TENANT), null);
  } finally {
    net.restore();
  }
});

test('getDepth: best bid and ask on the YES line; getPosition and listPositions from the user stream', async () => {
  const net = network({docs: baseDocs(), depth: {status: 'ok', bids: [{yesPrice: 40, shares: '1000000', orders: 1}, {yesPrice: 45, shares: '200', orders: 2}], asks: [{yesPrice: 60, shares: '500', orders: 1}]}});
  try {
    const d = await markets().getDepth(MARKET);
    assert.equal(d.bestBid, 45);
    assert.equal(d.bestAsk, 60);
    const p = await markets().getPosition(MARKET);
    assert.deepEqual(p, {marketId: MARKET, identity: F.maker, yes: '20000000', no: '20000000', collateralBalance: '1000000000'});
    assert.deepEqual((await markets().listPositions()).map((x) => x.marketId), [MARKET]);
  } finally {
    net.restore();
  }
});

test('getEligibility: the record and the contract reason when it may not trade', async () => {
  const net = network({docs: baseDocs()});
  try {
    const e = await markets().getEligibility(TENANT);
    assert.equal(e.tradeRefusal, null);
    assert.equal(e.record?.tier, 'trade');
  } finally {
    net.restore();
  }
  const maker = clone(F.makerState);
  maker.el[marketEligibilityKey(TENANT, F.maker)].j = 'US';
  const net2 = network({docs: baseDocs({maker})});
  try {
    assert.equal((await markets().getEligibility(TENANT)).tradeRefusal, 'Markets - The user is in a jurisdiction this tenant may not serve');
  } finally {
    net2.restore();
  }
});

test('placeOrder: checked, signed with this key, posted to every gateway, hash recomputable', async () => {
  const net = network({docs: baseDocs()});
  try {
    const placed = await markets().placeOrder({marketId: MARKET, side: 'buy', outcome: 'yes', shares: '10', priceCents: 40, salt: '01'});
    assert.equal(placed.status, 'posted');
    assert.equal(placed.acceptedBy, 2);
    assert.equal(placed.cost, '4000000');
    // Same terms and salt as the vector's first order: the same bytes.
    assert.equal(placed.orderHash, V.orders[0].expected.orderHash);
    assert.equal(net.posted.length, 2);
    const body = net.posted[0]!.body;
    assert.deepEqual(Object.keys(body), ['order', 'sig', 'orderHash']);
    assert.equal(body.orderHash, marketOrderHash(body.order));
    assert.ok(verifyPayload(body.order, body.sig, F.publicKey));
  } finally {
    net.restore();
  }
});

test('placeOrder: the default fee cap is the tenant rate and the default expiry the close', async () => {
  const net = network({docs: baseDocs()});
  try {
    const s = await markets().signOrder({marketId: MARKET, side: 'sell', outcome: 'no', shares: '1', priceCents: 70});
    assert.equal(s.order.fee.maxBps, 100);
    assert.equal(s.order.expire, CLOSE);
    assert.equal(net.posted.length, 0, 'signOrder posts nothing');
  } finally {
    net.restore();
  }
});

test('placeOrder refusals before anything is signed or posted, in the matcher words', async () => {
  const order = {marketId: MARKET, side: 'buy' as const, outcome: 'yes' as const, shares: '10', priceCents: 40};
  const cases: Array<{name: string; docs?: Record<string, unknown>; now?: number; opts?: Partial<typeof order> & {maxFeeBps?: number; expireMs?: number; salt?: string}; code: string; message: string | RegExp}> = [
    {name: 'price 0', opts: {priceCents: 0}, code: 'VALIDATION', message: 'Markets - Order price must be from 1 to 99 cents'},
    {name: 'price 100', opts: {priceCents: 100}, code: 'VALIDATION', message: 'Markets - Order price must be from 1 to 99 cents'},
    {name: 'size off the step', opts: {shares: '1.00005'}, code: 'VALIDATION', message: 'Markets - Order size must be a multiple of 100 raw units'},
    {name: 'too many decimals', opts: {shares: '1.0000001'}, code: 'VALIDATION', message: /^shares: /},
    {name: 'below minOrder', opts: {shares: '0.5'}, code: 'VALIDATION', message: "Markets - Order size is below this market's minOrder (1000000)"},
    {name: 'above maxOrder', opts: {shares: '501'}, code: 'VALIDATION', message: "Markets - Order is above this market's maxOrder (500000000)"},
    {name: 'expiry past the grace', opts: {expireMs: CLOSE + 86_400_001}, code: 'VALIDATION', message: 'Markets - Order expires more than a day after the market closes'},
    {name: 'fee cap', opts: {maxFeeBps: 10001}, code: 'VALIDATION', message: 'Markets - Order fee.maxBps must be a whole number from 0 to 10000'},
    {name: 'bad salt', opts: {salt: 'xyz'}, code: 'VALIDATION', message: 'salt must be 1 to 64 hex characters when supplied.'},
    {name: 'closed market', now: CLOSE, code: 'VALIDATION', message: 'Markets - this market is closed for trading'},
    {name: 'paused market', docs: baseDocs({market: {...clone(F.market), pausedAt: 1}}), code: 'VALIDATION', message: 'Markets - this market is paused'},
    {name: 'tenant view only', docs: baseDocs({master: {...clone(F.master), markets: {...F.master.markets, mode: 'view'}}}), code: 'VALIDATION', message: "Markets - this tenant's markets mode is view: trade is needed"},
    {name: 'a resolver', docs: baseDocs({market: {...clone(F.market), resolution: {...F.market.resolution, resolvers: [F.maker]}}}), code: 'VALIDATION', message: 'Markets - a resolver may not trade in a market it resolves'},
    {name: 'no record', docs: baseDocs({maker: {...clone(F.makerState), el: {}}}), code: 'VALIDATION', message: 'Markets - The maker holds no eligibility record of this tenant'},
    {name: 'record revoked', docs: baseDocs({master: {...clone(F.master), markets: {...F.master.markets, eligibilityEpoch: 1}}}), code: 'VALIDATION', message: "Markets - The maker's eligibility was revoked"},
    {name: 'not a market', opts: {marketId: TENANT}, code: 'NOT_FOUND', message: `${TENANT} is not a market on this network.`},
    {name: 'bad market id', opts: {marketId: 'nope'}, code: 'VALIDATION', message: 'marketId must be a 64-character lowercase hex id.'},
  ];
  for (const c of cases) {
    const net = network({docs: c.docs ?? baseDocs()});
    try {
      await rejects(markets({now: c.now}).placeOrder({...order, ...c.opts}), c.code, c.message);
      assert.equal(net.posted.length, 0, `${c.name}: nothing posted`);
      assert.equal(net.sent.length, 0, `${c.name}: nothing sent`);
    } finally {
      net.restore();
    }
  }
});

test('postOrder: the gateway refusal comes back verbatim; the plan cap as PLAN_LIMIT; a tampered hash never leaves', async () => {
  const net = network({docs: baseDocs(), orderAnswer: () => ({status: 'fail', error: 'Markets - Order cannot settle now: collateral balance below the open order'})});
  try {
    await rejects(markets().placeOrder({marketId: MARKET, side: 'buy', outcome: 'yes', shares: '10', priceCents: 40}), 'CONTRACT_REJECTED', 'Markets - Order cannot settle now: collateral balance below the open order');
  } finally {
    net.restore();
  }
  const plan = {status: 'fail', error: 'Open orders limit reached', code: 'plan_limit', limit: 'openOrders', planId: 'free', count: 3, cap: 3};
  const net2 = network({docs: baseDocs(), orderAnswer: (g) => (g === 0 ? plan : {status: 'fail', error: 'other'})});
  try {
    await assert.rejects(markets().placeOrder({marketId: MARKET, side: 'buy', outcome: 'yes', shares: '10', priceCents: 40}), (e: unknown) => e instanceof VarnirError && e.code === 'PLAN_LIMIT' && e.planLimit?.limit === 'openOrders' && e.planLimit.cap === 3);
  } finally {
    net2.restore();
  }
  const netMixed = network({docs: baseDocs(), orderAnswer: (g) => ({status: 'fail', error: g === 0 ? 'Markets - this market is paused' : 'Matcher not enabled on this gateway'})});
  try {
    await rejects(markets().placeOrder({marketId: MARKET, side: 'buy', outcome: 'yes', shares: '10', priceCents: 40}), 'CONTRACT_REJECTED', 'No gateway accepted the market order: Markets - this market is paused; Matcher not enabled on this gateway');
  } finally {
    netMixed.restore();
  }
  const net3 = network({docs: baseDocs(), orderAnswer: (g) => (g === 0 ? {status: 'ok'} : {status: 'fail', error: 'down'})});
  try {
    const s = await markets().signOrder({marketId: MARKET, side: 'buy', outcome: 'yes', shares: '10', priceCents: 40});
    assert.deepEqual(await markets().postOrder(s), {acceptedBy: 1});
    await rejects(markets().postOrder({...s, orderHash: 'f'.repeat(64)}), 'VALIDATION', 'orderHash does not match order');
  } finally {
    net3.restore();
  }
  // No gateway answered: one of them may have booked it, and placing it again signs a second order.
  const lost = network({docs: baseDocs(), orderAnswer: () => { throw new TypeError('fetch failed'); }});
  try {
    await assert.rejects(markets().placeOrder({marketId: MARKET, side: 'buy', outcome: 'yes', shares: '10', priceCents: 40}), (e: unknown) => e instanceof VarnirError && e.code === 'NODE_UNREACHABLE' && e.retryable === false);
  } finally {
    lost.restore();
  }
  // One refused, the other did not answer: that one may have booked it, so it is not a refusal.
  for (const refusal of [{status: 'fail', error: 'Markets - this market is paused'}, plan]) {
    const mixed = network({docs: baseDocs(), orderAnswer: (g) => { if (g === 0) return refusal; throw new TypeError('fetch failed'); }});
    try {
      await assert.rejects(markets().placeOrder({marketId: MARKET, side: 'buy', outcome: 'yes', shares: '10', priceCents: 40}), (e: unknown) => e instanceof VarnirError && e.code === 'NODE_UNREACHABLE' && e.retryable === false);
    } finally {
      mixed.restore();
    }
  }
});

/** The vector's build, checked against what this call sent: shape, $expire, the signer, the entry node. */
function sameAsVector(net: ReturnType<typeof network>, name: string) {
  const v = V.builds.find((b: {name: string}) => b.name === name).expected;
  assert.equal(net.sent.length, 1, `${name}: one send`);
  const {$expire, ...tx} = net.sent[0]!.tx.$tx;
  assert.equal(typeof $expire, 'number', `${name}: $expire stamped`);
  assert.ok($expire > Date.now(), `${name}: $expire in the future`);
  assert.deepEqual(tx, v.tx, name);
  assert.deepEqual(Object.keys(tx), Object.keys(v.tx), `${name}: key order`);
  assert.equal(net.sent[0]!.node, v.entryNode, `${name}: the market's entry node`);
  assert.deepEqual(Object.keys(net.sent[0]!.tx.$sigs), v.signers);
  assert.ok(verifyPayload(net.sent[0]!.tx.$tx, net.sent[0]!.tx.$sigs[F.maker], F.publicKey), `${name}: signed by this key over the stamped $tx`);
}

test('cancelOrder: the whole signed order on the ledger, then a prune on every gateway; by hash from the book', async () => {
  const order = V.orders[0].expected.order;
  const net = network({docs: baseDocs()});
  try {
    const r = await markets().cancelOrder(order);
    assert.equal(r.orderHash, V.orders[0].expected.orderHash);
    sameAsVector(net, 'cancel');
    assert.deepEqual(net.pruned, [r.orderHash, r.orderHash]);
  } finally {
    net.restore();
  }
  const net2 = network({docs: baseDocs(), book: [{order, orderHash: V.orders[0].expected.orderHash, sig: 's', receivedAt: 1}]});
  try {
    await markets().cancelOrder(V.orders[0].expected.orderHash);
    sameAsVector(net2, 'cancel');
    await rejects(markets().cancelOrder('d'.repeat(64)), 'NOT_FOUND', /is not on any gateway's book/);
    await rejects(markets({identity: 'b'.repeat(64)}).cancelOrder(order), 'VALIDATION', 'Markets - the order does not name this maker');
  } finally {
    net2.restore();
  }
});

test('mintPair, mergePair, redeem, resolveVote: the vector $tx, stamped, signed, at the entry node', async () => {
  let net = network({docs: baseDocs()});
  try {
    await markets().mintPair({marketId: MARKET, amount: '5'});
    sameAsVector(net, 'mintPair');
  } finally {
    net.restore();
  }
  net = network({docs: baseDocs()});
  try {
    await markets().mergePair({marketId: MARKET, amount: '2.5'});
    sameAsVector(net, 'mergePair');
  } finally {
    net.restore();
  }
  const finalMarket = {...clone(F.market), resolution: {...F.market.resolution, proposal: {outcome: 'YES', at: CLOSE + 10}}};
  net = network({docs: baseDocs({market: finalMarket})});
  try {
    await markets({now: CLOSE + 20}).redeem(MARKET);
    sameAsVector(net, 'redeem');
  } finally {
    net.restore();
  }
  net = network({docs: baseDocs({market: {...clone(F.market), resolution: {...F.market.resolution, resolvers: [F.maker]}}})});
  try {
    await markets({now: CLOSE + 5}).resolveVote({marketId: MARKET, outcome: 'NO', evidenceHash: 'e'.repeat(64)});
    sameAsVector(net, 'resolveVote');
  } finally {
    net.restore();
  }
});

test('writes: refusals before signing', async () => {
  const finalMarket = {...clone(F.market), resolution: {...F.market.resolution, proposal: {outcome: 'YES', at: CLOSE + 10}}};
  const optimistic = {...clone(F.market), resolution: {kind: 'optimistic', resolvers: ['9'.repeat(64)], reporter: 'a'.repeat(64), threshold: 1, disputeWindowMs: 100, escalation: {kind: 'arbiters', windowMs: 300}, votes: {}, proposal: {outcome: 'YES', at: CLOSE + 10}, bond: '1000000', disputeBond: '2000000'}};
  const cases: Array<{name: string; docs?: Record<string, unknown>; now?: number; run: (m: VarnirMarkets) => Promise<unknown>; code: string; message: string | RegExp}> = [
    {name: 'mint below minOrder', run: (m) => m.mintPair({marketId: MARKET, amount: '0.5'}), code: 'VALIDATION', message: "Markets - 500000 is below this market's minOrder (1000000)"},
    {name: 'mint off the step', run: (m) => m.mintPair({marketId: MARKET, amount: '1.00005'}), code: 'VALIDATION', message: 'Markets - amount must be a multiple of 100 raw units'},
    {name: 'mint on a closed market', now: CLOSE, run: (m) => m.mintPair({marketId: MARKET, amount: '5'}), code: 'VALIDATION', message: 'Markets - this market is closed for trading'},
    {name: 'mint without a record', docs: baseDocs({maker: {...clone(F.makerState), el: {}}}), run: (m) => m.mintPair({marketId: MARKET, amount: '5'}), code: 'VALIDATION', message: 'Markets - The user holds no eligibility record of this tenant'},
    {name: 'merge a final market', docs: baseDocs({market: finalMarket}), now: CLOSE + 20, run: (m) => m.mergePair({marketId: MARKET, amount: '1'}), code: 'VALIDATION', message: 'Markets - the market is final: redeem instead of merging'},
    {name: 'redeem before final', run: (m) => m.redeem(MARKET), code: 'VALIDATION', message: 'Markets - the market is not final yet'},
    {name: 'redeem with nothing held', docs: baseDocs({market: finalMarket, maker: {...clone(F.makerState), mkt: {}}}), now: CLOSE + 20, run: (m) => m.redeem(MARKET), code: 'VALIDATION', message: 'Markets - nothing to redeem in this market'},
    {name: 'vote by a non-resolver', now: CLOSE + 5, run: (m) => m.resolveVote({marketId: MARKET, outcome: 'YES', evidenceHash: 'e'.repeat(64)}), code: 'VALIDATION', message: 'Markets - this identity is not a resolver of this market'},
    {name: 'vote outcome', now: CLOSE + 5, run: (m) => m.resolveVote({marketId: MARKET, outcome: 'MAYBE' as 'YES', evidenceHash: 'e'.repeat(64)}), code: 'VALIDATION', message: 'Markets - outcome must be YES, NO or INVALID'},
    {name: 'vote evidence', now: CLOSE + 5, run: (m) => m.resolveVote({marketId: MARKET, outcome: 'YES', evidenceHash: 'E'.repeat(64)}), code: 'VALIDATION', message: 'Markets - evidenceHash must be 64 lower-case hex'},
    {name: 'vote before close', docs: baseDocs({market: {...clone(F.market), resolution: {...F.market.resolution, resolvers: [F.maker]}}}), run: (m) => m.resolveVote({marketId: MARKET, outcome: 'YES', evidenceHash: 'e'.repeat(64)}), code: 'VALIDATION', message: 'Markets - voting opens when the market closes'},
    {name: 'vote twice', docs: baseDocs({market: {...clone(F.market), resolution: {...F.market.resolution, resolvers: [F.maker], votes: {[F.maker]: {outcome: 'YES'}}}}}), now: CLOSE + 5, run: (m) => m.resolveVote({marketId: MARKET, outcome: 'YES', evidenceHash: 'e'.repeat(64)}), code: 'ALREADY_SETTLED', message: 'Markets - this resolver has already voted'},
    {name: 'vote on an optimistic market', docs: baseDocs({market: optimistic}), now: CLOSE + 5, run: (m) => m.resolveVote({marketId: MARKET, outcome: 'YES', evidenceHash: 'e'.repeat(64)}), code: 'VALIDATION', message: 'Markets - this market resolves by its reporter; arbiters use arbitrate'},
    {name: 'dispute a set market', now: CLOSE + 5, run: (m) => m.dispute(MARKET), code: 'VALIDATION', message: 'Markets - this market resolves by its resolver set: there is nothing to dispute'},
    {name: 'dispute after the window', docs: baseDocs({market: optimistic}), now: CLOSE + 110, run: (m) => m.dispute(MARKET), code: 'VALIDATION', message: 'Markets - the dispute window has closed'},
  ];
  for (const c of cases) {
    const net = network({docs: c.docs ?? baseDocs()});
    try {
      await rejects(c.run(markets({now: c.now})), c.code, c.message);
      assert.equal(net.sent.length, 0, `${c.name}: nothing sent`);
    } finally {
      net.restore();
    }
  }
});

test('dispute: an optimistic market inside its window, with this identity shard', async () => {
  const optimistic = {...clone(F.market), resolution: {kind: 'optimistic', resolvers: ['9'.repeat(64)], reporter: 'a'.repeat(64), threshold: 1, disputeWindowMs: 100, escalation: {kind: 'arbiters', windowMs: 300}, votes: {}, proposal: {outcome: 'YES', at: CLOSE + 10}, bond: '1000000', disputeBond: '2000000'}};
  const net = network({docs: baseDocs({market: optimistic})});
  try {
    await markets({now: CLOSE + 50}).dispute(MARKET);
    const tx = net.sent[0]!.tx.$tx;
    assert.equal(tx.$entry, 'dispute');
    assert.deepEqual(tx.$i, {disputer: {$stream: F.maker}});
    assert.deepEqual(tx.$o.tenant, V.builds.find((b: {name: string}) => b.name === 'mintPair').expected.tx.$o.tenant, 'the same shard as a mint');
    assert.deepEqual(tx.$r, {tenant: TENANT});
  } finally {
    net.restore();
  }
});

test('a ledger refusal is the contract text, classified', async () => {
  const net = network({docs: baseDocs(), ledger: () => ({$summary: {total: 4, vote: 0, commit: 0, errors: ['Markets - balance too low: 1 < 5000000']}})});
  try {
    await rejects(markets().mintPair({marketId: MARKET, amount: '5'}), 'INSUFFICIENT_BALANCE', 'Markets - balance too low: 1 < 5000000');
  } finally {
    net.restore();
  }
});

test('joinMarkets / leaveMarkets: a signed access message the tenant gateway can verify; its refusal verbatim', async () => {
  const net = network({docs: {}});
  try {
    assert.deepEqual(await markets().joinMarkets({gatewayUrl: 'https://tenant.test/', tenantId: TENANT}), {status: 'enrolled'});
    const {url, body} = net.access[0]!;
    assert.equal(url, 'https://tenant.test/v1/markets/access');
    assert.deepEqual(Object.keys(body).sort(), ['at', 'identity', 'nonce', 'operator', 'publicKey', 'signature']);
    assert.match(body.nonce, /^[0-9a-f]{32}$/);
    assert.equal(body.operator, 'this operator');
    const text = `${MARKETS_ACCESS_JOIN_PREFIX}Join this operator markets and show my activity on its scanner.\ntenant: ${TENANT}\nidentity: ${F.maker}\nnonce: ${body.nonce}\ntime: ${body.at}`;
    assert.ok(verifyMessage(text, body.signature, body.publicKey));
  } finally {
    net.restore();
  }
  const net2 = network({docs: {}, access: {status: 403, body: {error: 'access is by invitation: the operator gives it'}}});
  try {
    await rejects(markets().joinMarkets({gatewayUrl: 'https://tenant.test', tenantId: TENANT}), 'NOT_OWNER', 'access is by invitation: the operator gives it');
    await rejects(markets().leaveMarkets({gatewayUrl: 'http://evil.test', tenantId: TENANT}), 'VALIDATION', /https/);
  } finally {
    net2.restore();
  }
});

test('getOrderStatus and the client wiring: client.markets exists and VarnirClient has getOrderStatus / listMyOrders', async () => {
  const net = network({docs: {}});
  try {
    assert.deepEqual(await markets().getOrderStatus('a'.repeat(64)), {state: 'resting', filledShares: '300'});
  } finally {
    net.restore();
  }
  const client = new VarnirClient({privateKeyHex: F.privateKey, identity: F.maker, endpoints: {gateways: GATES, ledgerNodes: NODES}});
  assert.ok(client.markets instanceof VarnirMarkets);
  assert.equal(client.config.contracts.markets, 'dc4f0a4095add3dcf505b522f291d99a0ab9c4db353cdfe404e9c20b08627514');
  const net2 = network({docs: {}, book: [{order: {maker: F.maker}, orderHash: 'x', receivedAt: 1}, {order: {maker: 'b'.repeat(64)}, orderHash: 'y', receivedAt: 2}]});
  try {
    assert.deepEqual((await client.listMyOrders()).map((o) => o.orderHash), ['x']);
  } finally {
    net2.restore();
  }
  const apiOnly = new VarnirClient({apiKey: {publicKeyHex: F.publicKey, privateKeyHex: F.privateKey}, identity: F.maker, endpoints: {gateways: GATES, ledgerNodes: NODES}});
  const net3 = network({docs: baseDocs()});
  try {
    await assert.rejects(apiOnly.markets.mintPair({marketId: MARKET, amount: '5'}), /onboarding key/);
    assert.equal(net3.sent.length, 0);
  } finally {
    net3.restore();
  }
});

test('book reads: no gateway answering is NODE_UNREACHABLE; a gateway refusal is its own words', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error('connect ECONNREFUSED');
  }) as unknown as typeof fetch;
  try {
    await rejects(markets().getDepth(MARKET), 'NODE_UNREACHABLE', /ECONNREFUSED/);
  } finally {
    globalThis.fetch = original;
  }
  const net = network({docs: {}, depth: {status: 'fail', error: 'Malformed market id'}});
  try {
    await rejects(markets().getDepth(MARKET), 'CONTRACT_REJECTED', 'Malformed market id');
  } finally {
    net.restore();
  }
});

// ── review fixes ──

const SWAP_ORDER = {maker: '', give: {network: 'SEP', token: 'native', amount: '100'}, want: {network: 'TRX-NILE', token: 'native', amount: '5'}, expire: 0, salt: '01', domain: {namespace: 'varnir', contract: 'a'.repeat(64)}};
const swapOrder = () => ({...clone(SWAP_ORDER), maker: F.maker, expire: CLOSE});

test('review 1: markets.cancelOrder refuses an exchange order, passed or found by hash; nothing is sent', async () => {
  const order = swapOrder();
  const hash = marketOrderHash(order as never);
  const net = network({docs: baseDocs(), book: [{order, orderHash: hash, sig: 's', receivedAt: 1}]});
  try {
    await rejects(markets().cancelOrder(order as never), 'VALIDATION', /client\.cancelOrder\(orderHash\)/);
    await rejects(markets().cancelOrder({order, sig: 's', orderHash: hash} as never), 'VALIDATION', /not a prediction-market order/);
    await rejects(markets().cancelOrder(hash), 'VALIDATION', /not a prediction-market order/);
    assert.equal(net.sent.length, 0);
    assert.equal(net.pruned.length, 0);
  } finally {
    net.restore();
  }
});

test('review 1: listMyOrders says which venue each order is on', async () => {
  const mkt = V.orders[0].expected;
  const book = [{order: swapOrder(), orderHash: 'x', receivedAt: 1}, {order: mkt.order, orderHash: mkt.orderHash, sig: mkt.sig, receivedAt: 2, remainingShares: '100', yesPrice: 40, direction: 'bid'}];
  const net = network({docs: {}, book});
  try {
    const client = new VarnirClient({privateKeyHex: F.privateKey, identity: F.maker, endpoints: {gateways: GATES, ledgerNodes: NODES}});
    assert.deepEqual((await client.listMyOrders()).map((o) => o.kind), ['exchange', 'market']);
    // The markets book route serves market orders only; a stray exchange order is dropped, the rest are marked.
    assert.deepEqual((await markets().listMyOrders(MARKET)).map((o) => [o.orderHash, o.kind]), [[mkt.orderHash, 'market']]);
  } finally {
    net.restore();
  }
});

test('review 2: a ledger outage is an error, never "not a market", empty or zero', async () => {
  const net = network({docs: baseDocs(), nodeView: () => 'down'});
  try {
    await rejects(markets().getMarket(MARKET), 'NODE_UNREACHABLE', /Could not read stream/);
    await rejects(markets().listMarkets(TENANT), 'NODE_UNREACHABLE', /Could not read stream/);
    await rejects(markets().getPosition(MARKET), 'NODE_UNREACHABLE', /Could not read stream/);
    await rejects(markets().listPositions(), 'NODE_UNREACHABLE', /Could not read stream/);
    await rejects(markets().getEligibility(TENANT), 'NODE_UNREACHABLE', /Could not read stream/);
    await rejects(markets().signOrder({marketId: MARKET, side: 'buy', outcome: 'yes', shares: '10', priceCents: 40}), 'NODE_UNREACHABLE', /Could not read stream/);
    await rejects(markets().mintPair({marketId: MARKET, amount: '5'}), 'NODE_UNREACHABLE', /Could not read stream/);
    assert.equal(net.sent.length, 0);
  } finally {
    net.restore();
  }
});

test('review 2: one node saying "absent" while the others fail is an error, not absent', async () => {
  const net = network({docs: baseDocs(), nodeView: (n) => (n === 1 ? {} : 'down')});
  try {
    await rejects(markets().getMarket(MARKET), 'NODE_UNREACHABLE', /Could not read stream/);
    await rejects(markets().getEligibility(TENANT), 'NODE_UNREACHABLE', /Could not read stream/);
  } finally {
    net.restore();
  }
});

test('review 2: a genuine not-found (the nodes agree) is null', async () => {
  const net = network({docs: baseDocs(), nodeView: (n) => (n === 4 ? 'down' : undefined)});
  try {
    assert.equal(await markets().getMarket('d'.repeat(64)), null);
    assert.equal((await markets().getMarket(MARKET))?.confirmed, true);
  } finally {
    net.restore();
  }
});

test('review 3: a lagging node cannot make a disputed market look final', async () => {
  const proposed = {...clone(F.market), resolution: {kind: 'optimistic', resolvers: ['9'.repeat(64)], reporter: 'a'.repeat(64), threshold: 1, disputeWindowMs: 100, escalation: {kind: 'arbiters', windowMs: 300}, votes: {}, proposal: {outcome: 'YES', at: CLOSE + 10}}};
  const disputed = {...proposed, resolution: {...proposed.resolution, proposal: null, dispute: {by: 'b'.repeat(64), at: CLOSE + 50, proposal: {outcome: 'YES', at: CLOSE + 10}}}};
  const fresh = baseDocs({market: disputed});
  const lagging = baseDocs({market: proposed});
  const now = CLOSE + 200; // past the challenge window: the lagging copy alone reads final YES
  assert.equal(marketFinality(proposed, now).state, 'final');
  // Node 1 lags, the others are fresh: the agreed answer is the dispute (pending).
  let net = network({docs: fresh, nodeView: (n) => (n === 1 ? lagging : undefined)});
  try {
    const m = (await markets({now}).getMarket(MARKET))!;
    assert.deepEqual(m.finality, {state: 'pending', outcome: null, phase: 'disputed'});
    assert.equal(m.confirmed, true);
    await rejects(markets({now}).redeem(MARKET), 'VALIDATION', 'Markets - the market is not final yet');
  } finally {
    net.restore();
  }
  // Only the lagging node answers: no agreement, so an error, never "final".
  net = network({docs: fresh, nodeView: (n) => (n === 1 ? lagging : 'down')});
  try {
    await rejects(markets({now}).getMarket(MARKET), 'NODE_UNREACHABLE', /Could not read stream/);
  } finally {
    net.restore();
  }
  // Two lagging, two fresh: a split, no agreement.
  net = network({docs: fresh, nodeView: (n) => (n <= 2 ? lagging : undefined)});
  try {
    await rejects(markets({now}).getMarket(MARKET), 'NODE_UNREACHABLE', /Could not read stream/);
  } finally {
    net.restore();
  }
  // A one-node network cannot confirm: the market says so.
  net = network({docs: lagging});
  try {
    const m = (await markets({now, nodes: [NODES[0]!]}).getMarket(MARKET))!;
    assert.equal(m.finality.state, 'final');
    assert.equal(m.confirmed, false);
  } finally {
    net.restore();
  }
});

test('review 4: mintPair refuses the reporter and the listing desk; dispute refuses the tenant and the listing desk', async () => {
  const resolution = {kind: 'optimistic', resolvers: ['9'.repeat(64)], reporter: 'a'.repeat(64), threshold: 1, disputeWindowMs: 100, escalation: {kind: 'arbiters', windowMs: 300}, votes: {}, proposal: {outcome: 'YES', at: CLOSE + 10}};
  const optimistic = (over: Record<string, unknown>) => ({...clone(F.market), resolution: clone(resolution), ...over});
  const cases: Array<{name: string; market: unknown; identity?: string; now?: number; run: (m: VarnirMarkets) => Promise<unknown>; message: string}> = [
    {name: 'mint by the reporter', market: optimistic({resolution: {...clone(resolution), reporter: F.maker, proposal: null}}), run: (m) => m.mintPair({marketId: MARKET, amount: '5'}), message: 'Markets - the reporter may not trade in a market it reports'},
    {name: 'mint by the listing desk', market: {...clone(F.market), createdBy: F.maker}, run: (m) => m.mintPair({marketId: MARKET, amount: '5'}), message: 'Markets - the market desk may not trade in a market it listed'},
    {name: 'dispute by the tenant', market: optimistic({}), identity: TENANT, now: CLOSE + 50, run: (m) => m.dispute(MARKET), message: 'Markets - the tenant cannot dispute its own market'},
    {name: 'dispute by the listing desk', market: optimistic({createdBy: F.maker}), now: CLOSE + 50, run: (m) => m.dispute(MARKET), message: 'Markets - the market desk cannot dispute a market it listed'},
  ];
  for (const c of cases) {
    const net = network({docs: baseDocs({market: c.market})});
    try {
      await rejects(c.run(markets({identity: c.identity, now: c.now})), 'VALIDATION', c.message);
      assert.equal(net.sent.length, 0, c.name);
    } finally {
      net.restore();
    }
  }
  // A market the tenant listed itself (createdBy = tenant) has no desk: another identity's mint goes through.
  const net = network({docs: baseDocs({market: {...clone(F.market), createdBy: TENANT}})});
  try {
    await markets().mintPair({marketId: MARKET, amount: '5'});
    assert.equal(net.sent.length, 1);
  } finally {
    net.restore();
  }
});

test('review 5: a malformed market.fill rate never signs maxBps 0 silently', async () => {
  const master = {...clone(F.master), feeConfig: {shards: 2, rates: {'market.fill': {bps: 'lots', flat: '0'}}}};
  const net = network({docs: baseDocs({master})});
  try {
    await rejects(markets().signOrder({marketId: MARKET, side: 'buy', outcome: 'yes', shares: '10', priceCents: 40}), 'VALIDATION', /market\.fill rate cannot be read/);
    const s = await markets().signOrder({marketId: MARKET, side: 'buy', outcome: 'yes', shares: '10', priceCents: 40, maxFeeBps: 150});
    assert.equal(s.order.fee.maxBps, 150);
    assert.equal((await markets().getMarket(MARKET))!.fillFeeBps, null);
  } finally {
    net.restore();
  }
  const noRate = {...clone(F.master), feeConfig: {shards: 2, rates: {}}};
  const net2 = network({docs: baseDocs({master: noRate})});
  try {
    const s = await markets().signOrder({marketId: MARKET, side: 'buy', outcome: 'yes', shares: '10', priceCents: 40});
    assert.equal(s.order.fee.maxBps, 0, 'no rate set is a rate of 0, as the matcher reads it');
  } finally {
    net2.restore();
  }
});

test('review 6: a tenantId that is not the gateway tenant is said plainly', async () => {
  const net = network({docs: {}, config: {tenantId: 'b'.repeat(64)}});
  try {
    await rejects(markets().joinMarkets({gatewayUrl: 'https://tenant.test', tenantId: TENANT}), 'VALIDATION', /This gateway serves tenant b{64}, not 7{64}/);
    assert.equal(net.access.length, 0, 'nothing signed or sent');
  } finally {
    net.restore();
  }
  const net2 = network({docs: {}, access: {status: 401, body: {error: "the request was not signed by one of this identity's own keys"}}});
  try {
    await rejects(markets().leaveMarkets({gatewayUrl: 'https://tenant.test', tenantId: TENANT}), 'NOT_OWNER', /or tenantId 7{64} is not the tenant this gateway serves/);
  } finally {
    net2.restore();
  }
  const net3 = network({docs: {}, config: {tenantId: TENANT}});
  try {
    assert.deepEqual(await markets().joinMarkets({gatewayUrl: 'https://tenant.test', tenantId: TENANT}), {status: 'enrolled'});
  } finally {
    net3.restore();
  }
});

test('getOrderStatus: a gateway that hangs does not hold up the one that knows; not-present needs an answer', async (t) => {
  const realFetch = globalThis.fetch;
  let aborted = 0;
  const hang = (init?: RequestInit) =>
    new Promise<Response>((_, fail) => init!.signal!.addEventListener('abort', () => (aborted++, fail(new Error('aborted')))));
  const client = new VarnirClient({privateKeyHex: F.privateKey, identity: F.maker, endpoints: {gateways: ['https://a.test', 'https://b.test', 'https://c.test'], ledgerNodes: NODES}});
  const answers = (by: Record<string, unknown>) => {
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      const body = by[new URL(String(url)).host[0]!];
      return body ? Response.json(body) : hang(init);
    }) as typeof fetch;
  };
  t.after(() => void (globalThis.fetch = realFetch));
  const timed = async <T>(run: Promise<T>): Promise<[T, number]> => {
    const from = Date.now();
    return [await run, Date.now() - from];
  };
  answers({b: {status: 'ok', state: 'resting', filledWant: '5'}});
  const [resting, took] = await timed(client.getOrderStatus('a'.repeat(64)));
  assert.equal(resting.state, 'resting');
  assert.ok(took < 3_000, `${took} ms`);
  assert.equal(aborted, 1);
  answers({b: {status: 'ok', state: 'not-present'}, c: {status: 'ok', state: 'not-present'}});
  const [gone, waited] = await timed(client.getOrderStatus('a'.repeat(64)));
  assert.equal(gone.state, 'not-present');
  assert.ok(waited < 8_000, `${waited} ms`);
  answers({});
  const [error, last] = await timed(client.getOrderStatus('a'.repeat(64)).catch((e: unknown) => e as VarnirError));
  assert.equal((error as VarnirError).code, 'NODE_UNREACHABLE');
  assert.ok(last < 10_000, `${last} ms`);
});
