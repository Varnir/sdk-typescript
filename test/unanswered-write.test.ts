/**
 * `retryable` when nobody answers. A read, or a failure before anything was
 * sent, is safe to call again. A submitted write is not: a node may have
 * committed it and lost the reply, and calling again signs a NEW transaction,
 * which can pay twice. The code stays NODE_UNREACHABLE either way. The calls
 * whose repeat is safe (onboard, leaveTenant, joinMarkets, leaveMarkets,
 * createInvoice with a retry token) stay retryable.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {VarnirClient, VarnirError, sendToAnyNode, sendToStreamNode} from '../src/index';

const key = VarnirClient.generateKey('secp256k1');
const ME = VarnirClient.computeIdentity(key.publicKeyHex);
const OTHER = 'e'.repeat(64);
const GATEWAY = 'http://g.invalid';
const endpoints = {
  gateways: [GATEWAY],
  ledgerNodes: ['http://n1.invalid', 'http://n2.invalid'],
  contracts: {tenants: 'd'.repeat(64)},
};
const client = () => new VarnirClient({network: 'testnet', identity: ME, privateKeyHex: key.privateKeyHex, endpoints});

/** Gateway GETs answer an empty document; every POST (a ledger submit, an order) is lost. */
async function lost(run: () => Promise<unknown>): Promise<{error: VarnirError; posts: number}> {
  const original = globalThis.fetch;
  let posts = 0;
  globalThis.fetch = (async (url: string, init?: {method?: string}) => {
    if (init?.method === 'POST' && !String(url).endsWith('/a/stream')) {
      posts++;
      throw new TypeError('fetch failed');
    }
    return new Response(JSON.stringify(String(url).includes('/exists') ? {exists: false} : {}));
  }) as typeof fetch;
  try {
    await run();
  } catch (error) {
    assert.ok(error instanceof VarnirError, String(error));
    return {error, posts};
  } finally {
    globalThis.fetch = original;
  }
  throw new Error('the call did not fail');
}

for (const [name, run] of [
  ['sendToAnyNode', () => sendToAnyNode(endpoints.ledgerNodes, {$tx: {}})],
  ['sendToStreamNode', () => sendToStreamNode(endpoints.ledgerNodes, {$tx: {}}, {tenantId: OTHER})],
  ['transferOnLedger', () => client().transferOnLedger({to: OTHER, chain: 'sep', amount: '1'})],
  ['send on L1', () => client().send({to: '0x' + '1'.repeat(40), chain: 'sep', amount: '1', settlement: 'l1'})],
  ['cancelOrder', () => client().cancelOrder(OTHER)],
] as const) {
  test(`${name}: a submit no node answered is NODE_UNREACHABLE and not retryable`, async () => {
    const {error, posts} = await lost(run);
    assert.equal(error.code, 'NODE_UNREACHABLE');
    assert.equal(posts, 2, 'both nodes were tried');
    assert.equal(error.retryable, false);
  });
}

const order = () => client().createOrder({give: {chain: 'sep', amount: '1'}, want: {chain: 'niles', amount: '1'}, expireMs: Date.now() + 60_000});

test('postOrder: no gateway answered is NODE_UNREACHABLE and not retryable: one may have booked it', async () => {
  const signed = await order();
  const {error, posts} = await lost(() => client().postOrder(signed));
  assert.equal(error.code, 'NODE_UNREACHABLE');
  assert.match(error.message, /may be resting.*Check your open orders/);
  assert.equal(posts, 1);
  assert.equal(error.retryable, false);
});

test('postOrder: a 5xx is no answer; a refusal is an answer', async () => {
  const signed = await order();
  const original = globalThis.fetch;
  const post = async (status: number, body: string) => {
    globalThis.fetch = (async () => new Response(body, {status})) as typeof fetch;
    try {
      return await client().postOrder(signed).then(() => null, (e: unknown) => e);
    } finally {
      globalThis.fetch = original;
    }
  };
  const down = await post(502, '<html>bad gateway</html>');
  assert.ok(down instanceof VarnirError && down.code === 'NODE_UNREACHABLE' && down.retryable === false, String(down));
  const refused = await post(200, JSON.stringify({status: 'fail', error: 'Malformed order'}));
  assert.ok(refused instanceof Error && !(refused instanceof VarnirError) && /Malformed order/.test(refused.message), String(refused));
});

for (const [name, second] of [
  ['lost', () => { throw new TypeError('fetch failed'); }],
  ['a 5xx', () => new Response('<html>bad gateway</html>', {status: 502})],
  ['a 200 that is no answer', () => new Response('<html>maintenance</html>')],
] as const) {
  for (const refusal of [
    {error: 'Malformed order'},
    {error: 'Open orders limit reached', code: 'plan_limit', limit: 'openOrders', planId: 'free', count: 5, cap: 5},
    {error: 'Order needs approval', code: 'APPROVAL_REQUIRED'},
  ]) {
    test(`postOrder: one gateway refuses (${refusal.error}), the other is ${name}: unknown, not a refusal`, async () => {
      const two = new VarnirClient({network: 'testnet', identity: ME, privateKeyHex: key.privateKeyHex, endpoints: {...endpoints, gateways: [GATEWAY, 'http://g2.invalid']}});
      const signed = await order();
      const original = globalThis.fetch;
      globalThis.fetch = (async (url: string) =>
        String(url).startsWith(GATEWAY) ? new Response(JSON.stringify({status: 'fail', ...refusal})) : second()) as typeof fetch;
      try {
        await assert.rejects(two.postOrder(signed), (e: unknown) => {
          assert.ok(e instanceof VarnirError && e.code === 'NODE_UNREACHABLE' && e.retryable === false, String(e));
          assert.match(e.message, /may be resting/);
          // The plan cap and the approval gate stay visible, without deciding the outcome.
          const cause = {plan_limit: 'PLAN_LIMIT', APPROVAL_REQUIRED: 'TREASURY_GATED'}[refusal.code ?? ''];
          assert.equal((e.cause as VarnirError | undefined)?.code, cause);
          if (cause === 'PLAN_LIMIT') assert.equal((e.cause as VarnirError).planLimit?.cap, 5);
          return true;
        });
      } finally {
        globalThis.fetch = original;
      }
    });
  }
}

test('postOrder: only status "ok" is booked', async () => {
  const signed = await order();
  const original = globalThis.fetch;
  try {
    for (const body of ['<html>maintenance</html>', '{}', '{"error":"upstream"}', 'null']) {
      globalThis.fetch = (async () => new Response(body)) as typeof fetch;
      await assert.rejects(client().postOrder(signed), (e: unknown) => e instanceof VarnirError && e.code === 'NODE_UNREACHABLE' && !e.retryable, body);
    }
    globalThis.fetch = (async () => new Response('{"status":"ok"}')) as typeof fetch;
    await client().postOrder(signed);
  } finally {
    globalThis.fetch = original;
  }
});

test('placeOrder: one gateway asks for approval, the other is lost: the same signed order is proposed, and a refused proposal stays unknown', async () => {
  const two = new VarnirClient({network: 'testnet', identity: ME, privateKeyHex: key.privateKeyHex, endpoints: {...endpoints, gateways: [GATEWAY, 'http://g2.invalid']}});
  const place = async (ledger: unknown) => {
    const original = globalThis.fetch;
    const posted: string[] = [];
    const proposed: {$tx: {$entry: string; $i: {maker: {sig: string}}}}[] = [];
    globalThis.fetch = (async (url: string, init?: {body?: string}) => {
      if (init?.body?.includes('$tx')) {
        proposed.push(JSON.parse(init.body));
        return new Response(JSON.stringify(ledger));
      }
      if (String(url).endsWith('/order')) {
        posted.push(JSON.parse(init!.body!).sig);
        if (!String(url).startsWith(GATEWAY)) throw new TypeError('fetch failed');
        return new Response(JSON.stringify({status: 'fail', code: 'APPROVAL_REQUIRED', error: 'Order needs approval'}));
      }
      return new Response(String(url).endsWith('/orders') ? '[]' : '{}');
    }) as typeof fetch;
    try {
      const result = await two
        .placeOrder({give: {chain: 'sep', amount: '1'}, want: {chain: 'niles', amount: '1'}, expireMs: Date.now() + 60_000})
        .catch((e: unknown) => e);
      return {result, posted, proposed};
    } finally {
      globalThis.fetch = original;
    }
  };
  const raised = await place({$umid: 'u', $summary: {commit: 1}, $responses: [{proposal: 'p'.repeat(64)}]});
  assert.equal((raised.result as {status?: string}).status, 'awaiting_approval', String(raised.result));
  assert.equal(raised.proposed.length, 1);
  assert.equal(raised.proposed[0]!.$tx.$entry, 'proposeOrder');
  assert.equal(raised.proposed[0]!.$tx.$i.maker.sig, raised.posted[0]);
  const refused = await place({$umid: 'u', $summary: {commit: 0, errors: ['Order already filled or cancelled']}});
  assert.ok(refused.result instanceof VarnirError && refused.result.code === 'NODE_UNREACHABLE' && /may be resting/.test(refused.result.message), String(refused.result));
  const unread = await place({$umid: 'u', $summary: {commit: 1}});
  assert.ok(unread.result instanceof VarnirError && unread.result.code === 'OUTCOME_UNKNOWN', String(unread.result));
});

for (const action of ['joinMarkets', 'leaveMarkets'] as const) {
  test(`${action}: the gateway answers a repeat the same way, so it stays retryable`, async () => {
    const {error, posts} = await lost(() => client().markets[action]({gatewayUrl: 'https://tenant.invalid', tenantId: OTHER}));
    assert.equal(error.code, 'NODE_UNREACHABLE');
    assert.equal(posts, 1);
    assert.equal(error.retryable, true);
  });
}

test('nothing was sent: with no node to send to it stays retryable', async () => {
  const {error, posts} = await lost(() => sendToAnyNode([], {$tx: {}}));
  assert.equal(error.code, 'NODE_UNREACHABLE');
  assert.equal(posts, 0);
  assert.equal(error.retryable, true);
});

test('onboard: the same key again returns the identity it made, so it stays retryable', async () => {
  const {error, posts} = await lost(() => VarnirClient.onboard({network: 'testnet', privateKeyHex: key.privateKeyHex, endpoints}));
  assert.equal(error.code, 'NODE_UNREACHABLE');
  assert.equal(posts, 2);
  assert.equal(error.retryable, true);
});

test('leaveTenant: leaving again answers alreadyLeft, so it stays retryable', async () => {
  const {error, posts} = await lost(() => client().leaveTenant());
  assert.equal(error.code, 'NODE_UNREACHABLE');
  assert.equal(posts, 2);
  assert.equal(error.retryable, true);
});
