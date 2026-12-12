/**
 * One entry node per shared stream (src/entry-node.ts; the stream-contention audit section 4).
 * The vectors below are ALSO asserted by the minigate's test/entry-node.test.ts against the minigate's own copy: the
 * four minigates and the tenant gateway must choose the same node for a stream, or the cross-node collision returns.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {entryNodeOrder, lockRetryDelayMs, sendToStreamNode, sharedStreamOf, tenantEntryLabel} from '../src/entry-node';
import {LedgerRejection} from '../src/send-to-any-node';

const id = (c: string) => c.repeat(64);
/** Shared with the minigate's test/entry-node.test.ts: stream id -> rendezvous order of node positions 0-3. */
const VECTORS: Record<string, number[]> = {a: [2, 0, 1, 3], b: [3, 1, 2, 0], c: [0, 1, 3, 2], d: [1, 3, 2, 0], e: [0, 3, 1, 2]};

const COMMITTED = {$umid: 'u', $summary: {total: 4, vote: 4, commit: 1}, $streams: {new: [], updated: []}};
const refusal = (error: string) => ({$umid: '', $summary: {total: 1, vote: 0, commit: 0, errors: [error]}});

/** Stubs fetch: `answer(url, n)` is a JSON body, or an Error to throw (a node that cannot be reached). */
async function withFetch<T>(answer: (url: string, n: number) => unknown, run: (hits: string[]) => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  const hits: string[] = [];
  globalThis.fetch = (async (url: string) => {
    hits.push(String(url));
    const body = answer(String(url), hits.length);
    if (body instanceof Error) throw body;
    return new Response(JSON.stringify(body), {status: 200, headers: {'content-type': 'application/json'}});
  }) as typeof fetch;
  try {
    return await run(hits);
  } finally {
    globalThis.fetch = original;
  }
}

const NODES = ['http://n0', 'http://n1', 'http://n2', 'http://n3'];
const shardTx = (stream: string) => ({$sigs: {}, $tx: {$i: {owner: {$stream: id('9')}, tenant: {$stream: stream}}, $o: {to: {$stream: id('8')}}}});

test('golden vectors: a stream picks the same rendezvous order every time (shared with the minigate)', () => {
  for (const [c, order] of Object.entries(VECTORS)) assert.deepEqual(entryNodeOrder([0, 1, 2, 3], id(c)), order, c);
});

test('same stream -> same node on gateways that name the nodes differently (positions, not URLs)', () => {
  const minigate = ['http://node1:5260', 'http://node2:5260', 'http://node3:5260', 'http://node4:5260'];
  const tenantGateway = [1, 2, 3, 4].map((n) => `https://node${n}-testnet.varnir.site`);
  for (const c of Object.keys(VECTORS)) {
    const a = entryNodeOrder(minigate, id(c)).map((u) => minigate.indexOf(u));
    const b = entryNodeOrder(tenantGateway, id(c)).map((u) => tenantGateway.indexOf(u));
    assert.deepEqual(a, b);
  }
});

test('different streams spread over the nodes', () => {
  assert.equal(new Set(['a', 'b', 'c', 'd'].map((c) => entryNodeOrder([0, 1, 2, 3], id(c))[0])).size, 4);
  const counts = [0, 0, 0, 0];
  for (let i = 0; i < 1000; i++) counts[entryNodeOrder([0, 1, 2, 3], `stream${i}`)[0]!]++;
  for (const n of counts) assert.ok(n > 180 && n < 320, `uneven spread ${counts}`);
});

test('sharedStreamOf: a market keeps its own label ($o before $i); everything else is the tenant; none without a tenant', () => {
  assert.equal(sharedStreamOf({$tx: {$i: {tenant: {$stream: 'S'}}, $o: {market: {$stream: 'K'}}}}, id('a')), 'K');
  assert.equal(sharedStreamOf({$tx: {$i: {market: {$stream: 'Ki'}}, $o: {market: {$stream: 'Ko'}}}}, id('a')), 'Ko');
  // Shard, master and wallet streams no longer label a write: the tenant does, whatever the transaction locks.
  assert.equal(sharedStreamOf({$tx: {$i: {shard3: {$stream: 'S3'}}, $o: {tenant: {$stream: 'M'}}}}, id('a')), id('a'));
  assert.equal(sharedStreamOf({$tx: {$i: {owner: {$stream: 'P'}, shard: {$stream: 'S'}}}}, id('A')), id('a'));
  assert.equal(sharedStreamOf({$tx: {$i: {owner: {$stream: 'P'}, shard: {$stream: 'S'}}}}), null);
  assert.equal(sharedStreamOf({$tx: {$i: {owner: {$stream: 'P'}}, $o: {to: {$stream: 'Q'}}}}), null);
  assert.equal(sharedStreamOf({$i: {market: {$stream: 'bare'}}}), 'bare');
});

test('one tenant label: every write of a tenant, whatever streams it locks, enters at the same node (the sweep and a single-shard writer)', async () => {
  const tenant = id('a');
  const sweep = {$sigs: {}, $tx: {$entry: 'sweep', $i: {shard0: {$stream: id('1')}, shard1: {$stream: id('2')}, shard256: {$stream: id('3')}}, $o: {tenant: {$stream: tenant}}}};
  const oneShard = {$sigs: {}, $tx: {$entry: 'settle', $i: {owner: {$stream: id('9')}}, $o: {tenant: {$stream: id('2')}}}};
  const wallet = {$sigs: {}, $tx: {$entry: 'depositWallet', $i: {wallet: {$stream: id('5')}}}};
  const entries = new Set<string>();
  for (const tx of [sweep, oneShard, wallet]) {
    const hits = await withFetch(() => COMMITTED, async (h) => (await sendToStreamNode(NODES, tx, {tenantId: tenant}), h));
    assert.equal(hits.length, 1);
    entries.add(hits[0]!);
  }
  assert.deepEqual([...entries], [`${NODES[VECTORS.a![0]!]}/`]);
});

test('tenantEntryLabel: the tenant id, lower case (the minigate copy is asserted against the same vectors)', () => {
  assert.equal(tenantEntryLabel(id('A')), id('a'));
  for (const [c, order] of Object.entries(VECTORS)) assert.deepEqual(entryNodeOrder([0, 1, 2, 3], tenantEntryLabel(id(c.toUpperCase()))), order, c);
});

test('the transaction enters at the stream\'s node', async () => {
  for (const [c, order] of Object.entries(VECTORS)) {
    const hits = await withFetch(() => COMMITTED, async (h) => (await sendToStreamNode(NODES, shardTx(id('7')), {tenantId: id(c)}), h));
    assert.deepEqual(hits, [`${NODES[order[0]!]}/`]);
  }
});

test('an unreachable entry node falls back to the next node in the stream\'s order', async () => {
  const order = VECTORS.a!;
  const down = `${NODES[order[0]!]}/`;
  const hits = await withFetch((url) => (url === down ? new TypeError('fetch failed') : COMMITTED), async (h) => (await sendToStreamNode(NODES, shardTx(id('7')), {tenantId: id('a')}), h));
  assert.deepEqual(hits, [down, `${NODES[order[1]!]}/`]);
});

test('a lock refusal is retried with jittered backoff, bounded, then thrown as it is', async () => {
  const sleeps: number[] = [];
  const randoms = [0, 1, 0.5];
  const hits = await withFetch(() => refusal('Busy Locks'), async (h) => {
    await assert.rejects(
      sendToStreamNode(NODES, shardTx(id('7')), {tenantId: id('b'), attempts: 4, baseDelayMs: 100, random: () => randoms.shift()!, sleep: async (ms) => void sleeps.push(ms)}),
      (e: unknown) => e instanceof LedgerRejection && e.message === 'Busy Locks',
    );
    return h;
  });
  assert.equal(hits.length, 4, 'four sends in all');
  assert.ok(hits.every((h) => h === `${NODES[VECTORS.b![0]!]}/`), 'every retry goes to the same entry node');
  assert.deepEqual(sleeps, [50, 200, 300], 'doubling from 100 ms, jittered to 50-100%');
  assert.equal(lockRetryDelayMs(1, 250, () => 0), 125);
  assert.equal(lockRetryDelayMs(3, 250, () => 1), 1000);
});

test('an IBL01 refusal is retried too, and a later commit is returned', async () => {
  const response = await withFetch((_u, n) => (n === 1 ? refusal('IBL01') : COMMITTED), () => sendToStreamNode(NODES, shardTx(id('7')), {tenantId: id('c'), sleep: async () => {}}));
  assert.equal(response.$umid, 'u');
});

test('a non-lock rejection is NOT retried', async () => {
  const hits = await withFetch(() => refusal('Insufficient balance'), async (h) => {
    await assert.rejects(sendToStreamNode(NODES, shardTx(id('7')), {tenantId: id('d'), sleep: async () => assert.fail('slept')}), /Insufficient balance/);
    return h;
  });
  assert.equal(hits.length, 1);
});

test('a lock refusal after a transport failure is NOT retried (the first node may have committed)', async () => {
  const order = VECTORS.e!;
  const hits = await withFetch((_u, n) => (n === 1 ? new TypeError('fetch failed') : refusal('Busy Locks')), async (h) => {
    await assert.rejects(sendToStreamNode(NODES, shardTx(id('7')), {tenantId: id('e'), sleep: async () => assert.fail('slept')}), (e: unknown) => e instanceof LedgerRejection && e.afterTransportFailure);
    return h;
  });
  assert.deepEqual(hits, [`${NODES[order[0]!]}/`, `${NODES[order[1]!]}/`]);
});

test('a transaction with no shared stream is sent exactly as sendToAnyNode: list order, no retry', async () => {
  const privateTx = {$sigs: {}, $tx: {$i: {owner: {$stream: id('9')}}, $o: {to: {$stream: id('8')}}}};
  const hits = await withFetch(() => refusal('Busy Locks'), async (h) => {
    await assert.rejects(sendToStreamNode(NODES, privateTx, {sleep: async () => assert.fail('slept')}), /Busy Locks/);
    return h;
  });
  assert.deepEqual(hits, ['http://n0/']);
});

test('"Transaction Exists" on a resend after a lock refusal is an unknown outcome, not a clean refusal', async () => {
  await withFetch((_u, n) => (n === 1 ? refusal('Busy Locks') : refusal('Transaction Exists : abc')), async () => {
    await assert.rejects(sendToStreamNode(NODES, shardTx(id('7')), {tenantId: id('a'), sleep: async () => {}}), (e: unknown) => e instanceof LedgerRejection && e.afterTransportFailure);
  });
  // On the first send it is the ledger's own answer, passed through as it was.
  await withFetch(() => refusal('Transaction Exists : abc'), async () => {
    await assert.rejects(sendToStreamNode(NODES, shardTx(id('7')), {tenantId: id('a')}), (e: unknown) => e instanceof LedgerRejection && !e.afterTransportFailure);
  });
});
