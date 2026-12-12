/**
 * Hostile node replies (src/node-read.ts): a node that sends a document too deep to canonicalise, a number JSON cannot
 * carry, a body that never ends or a reply that throws only gives NO ANSWER; it never throws out of readStreamsFromNodes
 * and never holds it past the per-node deadline. Most cases run in strict mode (quorum 2), where the hostile node must
 * not count; the single-node cases check a hostile first node only passes the read on to the next node.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {MAX_CANONICAL_DEPTH, MAX_REPLY_VALUES, assertValueBudget, canonicalJson, readStreamsFromNodes} from '../src/node-read';

const ID = 'b'.repeat(64);
const NODES = ['http://n1.test', 'http://n2.test', 'http://n3.test', 'http://n4.test'];
const REV = `3-${'0'.repeat(32)}`;
const metaText = `{"_id":"${ID}:stream","_rev":"1-m","umid":"u-3"}`;
const stateText = (extra: string) => `{"_id":"${ID}","_rev":"${REV}"${extra}}`;
const good = `[${stateText(',"n":1')},${metaText}]`;

type Reply = string | (() => Promise<unknown>);

/** Stubs fetch: node i answers with `replies[i]` as raw JSON text, or with a custom json() function. */
async function readWith(replies: Reply[], timeoutMs = 50, quorum = 2) {
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    const r = replies[NODES.findIndex((n) => String(url).startsWith(n))]!;
    if (typeof r === 'string') return new Response(r, {status: 200});
    return {ok: true, status: 200, text: r};
  }) as unknown as typeof fetch;
  try {
    return (
      await Promise.race([
        readStreamsFromNodes(NODES, [ID], {timeoutMs, quorum}),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error('read hung past the deadline')), 3000)),
      ])
    ).get(ID)!;
  } finally {
    globalThis.fetch = original;
  }
}

test('canonicalJson refuses depth above the limit and numbers JSON cannot carry', () => {
  const nest = (n: number) => {
    let v: unknown = 1;
    for (let i = 0; i < n; i++) v = [v];
    return v;
  };
  assert.doesNotThrow(() => canonicalJson(nest(MAX_CANONICAL_DEPTH)));
  assert.throws(() => canonicalJson(nest(MAX_CANONICAL_DEPTH + 1)), /nested deeper/);
  assert.throws(() => canonicalJson({n: Infinity}), /cannot carry/);
  assert.throws(() => canonicalJson([NaN]), /cannot carry/);
});

test('a document nested far deeper than the stack gives no answer, and the read still completes', async () => {
  const deep = '['.repeat(200_000) + ']'.repeat(200_000);
  const deepReply = `[${stateText(`,"n":${deep}`)},${metaText}]`;
  const r = await readWith([deepReply, deepReply, good, good]);
  assert.deepEqual(r, {ok: true, doc: {_id: ID, _rev: REV, n: 1}}, 'the two deep nodes are silent; the honest two decide');
  const onlyDeep = await readWith([deepReply, deepReply, good, '[]']);
  assert.equal(onlyDeep.ok, false, 'deep documents never count as agreement');
});

test('a number JSON cannot carry (1e999) is not read as null', async () => {
  const inf = `[${stateText(',"n":1e999')},${metaText}]`;
  const nul = `[${stateText(',"n":null')},${metaText}]`;
  const r = await readWith([inf, inf, nul, 'not json']);
  assert.equal(r.ok, false, 'Infinity must not group with null into a quorum');
});

test('a body that never ends is cut at the per-node deadline even when the abort is ignored', async () => {
  const stuck = () => new Promise<unknown>(() => {});
  const r = await readWith([stuck, stuck, good, good]);
  assert.equal(r.ok, true);
  const t = Date.now();
  const none = await readWith([stuck, stuck, stuck, good]);
  assert.equal(none.ok, false);
  assert.ok(Date.now() - t < 2000);
  assert.match(!none.ok ? none.reason : '', /timed out after 50 ms/);
});

test('a reply whose body throws while it is read gives no answer instead of throwing out of the read', async () => {
  const booby = () => Promise.reject(new Error('boom'));
  const r = await readWith([booby, booby, good, good]);
  assert.deepEqual(r, {ok: true, doc: {_id: ID, _rev: REV, n: 1}});
});

const EIGHT_MB = 8 * 1000 * 1000;
const wrap = (filler: string) => `[${stateText(`,"n":[${filler}]`)},${metaText}]`;

/** Peak rss growth over a read; the budget must keep it far under what an unbounded parse costs (~240 MB per node). */
async function peakRssGrowthMb(replies: Reply[]) {
  global.gc?.();
  const base = process.memoryUsage().rss;
  let peak = 0;
  const timer = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss - base)), 2);
  try {
    const r = await readWith(replies, 5000);
    return {r, mb: Math.max(peak, process.memoryUsage().rss - base) / 1e6};
  } finally {
    clearInterval(timer);
  }
}

test('assertValueBudget counts scalars, containers and keys, including inside nested containers', () => {
  const exact = (n: number) => '[' + '1,'.repeat(n - 2) + '1]'; // n values: the array plus n-1 scalars
  assert.doesNotThrow(() => assertValueBudget(exact(MAX_REPLY_VALUES)));
  assert.throws(() => assertValueBudget(exact(MAX_REPLY_VALUES + 1)), /more than 1000000 values/);
  assert.throws(() => assertValueBudget('[' + '[],'.repeat(MAX_REPLY_VALUES) + ']'), /more than/);
  const keys = '{' + Array.from({length: 600_000}, (_, i) => `"k${i}":1`).join(',') + '}'; // keys count: 1.2M
  assert.throws(() => assertValueBudget(keys), /more than/);
  const quoted = String.raw`{"a\"b":"x,]\"y"}`;
  assert.doesNotThrow(() => assertValueBudget(quoted));
});

for (const [name, filler] of [
  ['1,1,...', '1,'.repeat(EIGHT_MB / 2 - 1) + '1'],
  ['[],[],...', '[],'.repeat(Math.floor(EIGHT_MB / 3) - 1) + '[]'],
] as const) {
  test(`an 8 MB body of ${name} gives no answer and memory stays bounded`, async () => {
    const huge = wrap(filler);
    assert.ok(huge.length <= 8 * 1024 * 1024);
    const {r, mb} = await peakRssGrowthMb([huge, huge, huge, huge]);
    assert.equal(r.ok, false);
    assert.match(!r.ok ? r.reason : '', /more than 1000000 values/);
    assert.ok(mb < 150, `peak growth ${mb.toFixed(0)} MB`);
  });
}

test('an 8 MB body of tiny object keys gives no answer and memory stays bounded', async () => {
  const keys = Array.from({length: 600_000}, (_, i) => `"k${i}":1`).join(',');
  const huge = `[${stateText(`,"n":{${keys}}`)},${metaText}]`;
  const {r, mb} = await peakRssGrowthMb([huge, huge, huge, huge]);
  assert.equal(r.ok, false);
  assert.match(!r.ok ? r.reason : '', /more than 1000000 values/);
  assert.ok(mb < 150, `peak growth ${mb.toFixed(0)} MB`);
});

test('a body over the byte cap gives no answer', async () => {
  const big = wrap('1,'.repeat(5_000_000) + '1');
  const r = await readWith([big, big, big, big], 5000);
  assert.equal(r.ok, false);
  assert.match(!r.ok ? r.reason : '', /larger than/);
});

test('an honest 200,000-value state is still agreed', async () => {
  const honest = wrap('1,'.repeat(199_000) + '1');
  const r = await readWith([honest, honest, honest, honest], 5000);
  assert.equal(r.ok, true);
});

test('single node (default quorum 1): each hostile first node gives no answer, so the second node is read', async () => {
  const deep = `[${stateText(`,"n":${'['.repeat(200_000) + ']'.repeat(200_000)}`)},${metaText}]`;
  const inf = `[${stateText(',"n":1e999')},${metaText}]`;
  const stuck = () => new Promise<unknown>(() => {});
  const booby = () => Promise.reject(new Error('boom'));
  const huge = wrap('[],'.repeat(Math.floor(EIGHT_MB / 3) - 1) + '[]');
  for (const [name, hostile] of [['deep', deep], ['1e999', inf], ['stuck', stuck], ['throwing body', booby], ['over the value budget', huge]] as const) {
    const r = await readWith([hostile, good, '[]', '[]'], 1000, 1);
    assert.deepEqual(r, {ok: true, doc: {_id: ID, _rev: REV, n: 1}}, name);
  }
  const none = await readWith([deep, inf, stuck, booby], 50, 1);
  assert.equal(none.ok, false, 'no node answers: the read fails');
  assert.match(!none.ok ? none.reason : '', /none of the 4 ledger nodes gave a usable answer/);
});
