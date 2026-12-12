/**
 * readTagFreeFeesOn (tag-free-switch.ts): the switch `tenantFeeFromIdentity` read from the ledger nodes' copy of
 * Varnir.CryptoTransfer's contract data. ON only when more than half of the configured nodes each serve
 * `data.tenantFeeFromIdentity.enabled === true`; everything else is OFF (fails closed). Expected values are written out
 * by hand: the request body, the majority of 4 (3), and the answers per node.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {VarnirClient, VARNIR_NETWORKS, clearTagFreeSwitchCache, readTagFreeFeesOnFromNodes, TAG_FREE_SWITCH_CACHE_MS, TAG_FREE_SWITCH_FAILED_CACHE_MS} from '../src/index.js';

const CT = '088067b4445fe980865ae3c7fcf20564580abe0ca3f08bf123719c4a75611d1f';
const NODES = ['https://n1.test', 'https://n2.test', 'https://n3.test', 'https://n4.test'];

type NodeAnswer = 'on' | 'off' | 'absent' | 'down' | 'http500' | 'string-true' | {raw: unknown};
const doc = (sw: unknown) => ({_id: `${CT}:data`, _rev: '2743-a', data: {minFee: null, ...(sw === undefined ? {} : {tenantFeeFromIdentity: sw})}});

function stub(answers: NodeAnswer[]) {
  const calls: Array<{url: string; body: unknown}> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: {body?: string}) => {
    const u = String(url);
    calls.push({url: u, body: init?.body ? JSON.parse(String(init.body)) : undefined});
    const i = NODES.findIndex((n) => u.startsWith(n));
    const a = answers[i];
    if (a === 'down') throw new Error('ECONNREFUSED');
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json'}});
    if (a === 'http500') return json(500, {error: 'x'});
    if (a === 'on') return json(200, [doc({enabled: true})]);
    if (a === 'off') return json(200, [doc({enabled: false})]);
    if (a === 'string-true') return json(200, [doc({enabled: 'true'})]);
    if (a === 'absent') return json(200, [doc(undefined)]);
    return json(200, (a as {raw: unknown}).raw);
  }) as typeof fetch;
  return {calls, restore: () => (globalThis.fetch = original)};
}

async function read(answers: NodeAnswer[], nodes = NODES) {
  clearTagFreeSwitchCache();
  const s = stub(answers);
  try {
    return {on: await readTagFreeFeesOnFromNodes(nodes, CT), calls: s.calls};
  } finally {
    s.restore();
  }
}

test('asks every node once, with POST /a/stream for <CryptoTransfer id>:data', async () => {
  const r = await read(['on', 'on', 'on', 'on']);
  assert.equal(r.on, true);
  assert.deepEqual(r.calls.map((c) => c.url).sort(), NODES.map((n) => `${n}/a/stream`));
  for (const c of r.calls) assert.deepEqual(c.body, {$streams: [`${CT}:data`]});
});

test('ON needs more than half of the configured nodes (3 of 4) to read exactly enabled: true', async () => {
  assert.equal((await read(['on', 'on', 'on', 'off'])).on, true, '3 of 4');
  assert.equal((await read(['on', 'on', 'off', 'off'])).on, false, '2 of 4 is not a majority');
  assert.equal((await read(['on', 'on', 'down', 'down'])).on, false, 'nodes that do not answer never count as ON');
  assert.equal((await read(['on', 'on', 'on', 'down'])).on, true, '3 of 4 with one down');
  assert.equal((await read(['on', 'on', 'http500', 'absent'])).on, false);
  assert.equal((await read(['on'], [NODES[0]!])).on, true, 'a one-node network: 1 of 1');
});

test('anything but enabled === true is OFF: today (no switch written), false, a string, junk replies', async () => {
  assert.equal((await read(['absent', 'absent', 'absent', 'absent'])).on, false, 'the testnet today: no tenantFeeFromIdentity key');
  assert.equal((await read(['off', 'off', 'off', 'off'])).on, false);
  assert.equal((await read(['string-true', 'string-true', 'string-true', 'string-true'])).on, false);
  assert.equal((await read([{raw: {not: 'an array'}}, {raw: []}, {raw: [null, 3, 'x']}, {raw: [{_id: `${CT}:data`, data: {tenantFeeFromIdentity: true}}]}])).on, false);
  // The document of another id with the switch on does not count.
  assert.equal((await read(Array(4).fill({raw: [{_id: `${'f'.repeat(64)}:data`, data: {tenantFeeFromIdentity: {enabled: true}}}]}))).on, false);
  assert.equal((await read(['down', 'down', 'down', 'down'])).on, false);
});

test('fails closed without asking: no nodes, or a contract id that is not 64 hex', async () => {
  const none = await read(['on'], []);
  assert.equal(none.on, false);
  assert.equal(none.calls.length, 0);
  clearTagFreeSwitchCache();
  const s = stub(['on', 'on', 'on', 'on']);
  try {
    assert.equal(await readTagFreeFeesOnFromNodes(NODES, 'not-an-id'), false);
    assert.equal(await readTagFreeFeesOnFromNodes(NODES, `${CT}:data`), false);
    assert.equal(s.calls.length, 0);
  } finally {
    s.restore();
  }
});

test('an answer is reused for TAG_FREE_SWITCH_CACHE_MS (2 minutes); a read no node answered is OFF for 30 s only', async () => {
  assert.equal(TAG_FREE_SWITCH_CACHE_MS, 120_000);
  clearTagFreeSwitchCache();
  let t = 1_000_000;
  const now = () => t;
  const first = stub(['on', 'on', 'on', 'on']);
  try {
    assert.equal(await readTagFreeFeesOnFromNodes(NODES, CT, {now}), true);
  } finally {
    first.restore();
  }
  const flipped = stub(['off', 'off', 'off', 'off']);
  try {
    t += 119_999;
    assert.equal(await readTagFreeFeesOnFromNodes(NODES, CT, {now}), true, 'still cached');
    assert.equal(flipped.calls.length, 0);
    t += 1;
    assert.equal(await readTagFreeFeesOnFromNodes(NODES, CT, {now}), false, 'expired: read again');
    assert.equal(flipped.calls.length, 4);
  } finally {
    flipped.restore();
  }
  assert.equal(TAG_FREE_SWITCH_FAILED_CACHE_MS, 30_000);
  clearTagFreeSwitchCache();
  const down = stub(['down', 'down', 'down', 'down']);
  try {
    assert.equal(await readTagFreeFeesOnFromNodes(NODES, CT, {now}), false);
    assert.equal(down.calls.length, 4);
    t += 29_999;
    assert.equal(await readTagFreeFeesOnFromNodes(NODES, CT, {now}), false, 'within 30 s: OFF from memory');
    assert.equal(down.calls.length, 4, 'not asked again: no timeout added to the next send');
  } finally {
    down.restore();
  }
  const back = stub(['on', 'on', 'on', 'on']);
  try {
    t += 1;
    assert.equal(await readTagFreeFeesOnFromNodes(NODES, CT, {now}), true, 'after 30 s the recovered nodes are read again');
    assert.equal(back.calls.length, 4);
  } finally {
    back.restore();
    clearTagFreeSwitchCache();
  }
});

test('a node listed twice is asked once and counted once: two distinct ON nodes of three are a majority, not 3 of 4', async () => {
  const dup = [NODES[0]!, NODES[0]!, NODES[1]!, NODES[2]!];
  const r = await read(['on', 'on', 'off', 'off'], dup);
  // Distinct nodes n1 (on), n2 (on), n3 (off): 2 of 3 is a majority.
  assert.equal(r.on, true);
  assert.equal(r.calls.length, 3, 'n1 asked once');
  // n1 on twice, n2 and n3 off: counted once it is 1 of 3, not 2 of 4 (and not 2 of 3).
  clearTagFreeSwitchCache();
  const s = stub(['on', 'off', 'off', 'off']);
  try {
    assert.equal(await readTagFreeFeesOnFromNodes([NODES[0]!, NODES[0]!, NODES[0]!, NODES[1]!, NODES[2]!], CT), false);
    assert.equal(s.calls.length, 3);
  } finally {
    s.restore();
    clearTagFreeSwitchCache();
  }
});

test("VarnirClient.readTagFreeFeesOn reads the network's own CryptoTransfer id from its own ledger nodes", async () => {
  clearTagFreeSwitchCache();
  const calls: Array<{url: string; body: any}> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: {body?: string}) => {
    calls.push({url: String(url), body: JSON.parse(String(init?.body))});
    return new Response(JSON.stringify([doc({enabled: true})]), {status: 200});
  }) as typeof fetch;
  try {
    const key = VarnirClient.generateKey();
    const client = new VarnirClient({network: 'testnet', identity: VarnirClient.computeIdentity(key.publicKeyHex), privateKeyHex: key.privateKeyHex});
    assert.equal(VARNIR_NETWORKS.testnet.contracts.cryptoTransfer, CT);
    assert.equal(await client.readTagFreeFeesOn(), true);
    assert.deepEqual(calls.map((c) => c.url).sort(), [1, 2, 3, 4].map((n) => `https://node${n}-testnet.varnir.site/a/stream`));
    assert.ok(calls.every((c) => c.body.$streams.length === 1 && c.body.$streams[0] === `${CT}:data`));
  } finally {
    globalThis.fetch = original;
    clearTagFreeSwitchCache();
  }
});

test('fresh: true asks the nodes even with an answer cached, fails closed, and refreshes the cache', async () => {
  clearTagFreeSwitchCache();
  const now = () => 5_000_000;
  const off = stub(['off', 'off', 'off', 'off']);
  try {
    assert.equal(await readTagFreeFeesOnFromNodes(NODES, CT, {now}), false);
  } finally {
    off.restore();
  }
  const on = stub(['on', 'on', 'on', 'on']);
  try {
    assert.equal(await readTagFreeFeesOnFromNodes(NODES, CT, {now}), false, 'cached: still OFF');
    assert.equal(on.calls.length, 0);
    assert.equal(await readTagFreeFeesOnFromNodes(NODES, CT, {now, fresh: true}), true, 'cache says OFF, fresh read says ON');
    assert.equal(on.calls.length, 4);
    assert.equal(await readTagFreeFeesOnFromNodes(NODES, CT, {now}), true, 'the fresh answer is now the cached one');
  } finally {
    on.restore();
  }
  const offAgain = stub(['off', 'off', 'off', 'off']);
  try {
    assert.equal(await readTagFreeFeesOnFromNodes(NODES, CT, {now, fresh: true}), false, 'cache says ON, fresh read says OFF');
  } finally {
    offAgain.restore();
  }
  // Cached ON, the nodes now unreachable: a fresh read fails closed.
  clearTagFreeSwitchCache();
  const on2 = stub(['on', 'on', 'on', 'on']);
  try {
    assert.equal(await readTagFreeFeesOnFromNodes(NODES, CT, {now}), true);
  } finally {
    on2.restore();
  }
  const down = stub(['down', 'down', 'down', 'down']);
  try {
    assert.equal(await readTagFreeFeesOnFromNodes(NODES, CT, {now, fresh: true}), false, 'a failed fresh read is OFF');
    assert.equal(await readTagFreeFeesOnFromNodes(NODES, CT, {now}), false, 'and that OFF is what the cache holds now');
  } finally {
    down.restore();
    clearTagFreeSwitchCache();
  }
});

test('VarnirClient.readTagFreeFeesOn({fresh: true}) bypasses the cache; without it the cached answer stands', async () => {
  clearTagFreeSwitchCache();
  let answer = 'off';
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return new Response(JSON.stringify([doc({enabled: answer === 'on'})]), {status: 200});
  }) as typeof fetch;
  try {
    const key = VarnirClient.generateKey();
    const client = new VarnirClient({network: 'testnet', identity: VarnirClient.computeIdentity(key.publicKeyHex), privateKeyHex: key.privateKeyHex});
    assert.equal(await client.readTagFreeFeesOn(), false);
    answer = 'on';
    assert.equal(await client.readTagFreeFeesOn(), false, 'cached');
    assert.equal(calls, 4);
    assert.equal(await client.readTagFreeFeesOn({fresh: true}), true);
    assert.equal(calls, 8);
  } finally {
    globalThis.fetch = original;
    clearTagFreeSwitchCache();
  }
});
