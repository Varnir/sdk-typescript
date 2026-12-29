/**
 * gatewayGet's in-flight sharing (src/gateway-get.ts, setGatewayReadSharing).
 *
 * The wallet popup read its own identity stream three times at once on every open (recovery status, the send
 * review, the notifications list): three identical GETs on the wire. With sharing on, identical reads in flight at
 * the same moment make one request; nothing is kept after it settles, writes are never shared, and with sharing off
 * (the default, and what a server must keep) every call goes to the network as before.
 */
import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';
import {gatewayGet, gatewayGetFromAny, gatewayPost, setGatewayReadSharing} from '../src/gateway-get';
import {VarnirClient} from '../src/varnir-client';

type Call = {url: string; method: string};
const realFetch = globalThis.fetch;
let calls: Call[] = [];

/** A fetch stub: `answer` decides each reply; every call is recorded. */
function stubFetch(answer: (url: string, init?: RequestInit) => Promise<Response> | Response) {
  calls = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({url, method: init?.method ?? 'GET'});
    return answer(url, init);
  }) as typeof fetch;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {status});
const later = <T>(ms: number, value: T) => new Promise<T>((r) => setTimeout(() => r(value), ms));

afterEach(() => {
  globalThis.fetch = realFetch;
  setGatewayReadSharing(false);
});

const G = ['https://gate1.example', 'https://gate2.example'];

test('off by default: two concurrent identical reads make two requests', async () => {
  stubFetch(() => later(20, json({n: 1})));
  await Promise.all([gatewayGet(G, '/console/stream/a'), gatewayGet(G, '/console/stream/a')]);
  assert.equal(calls.length, 2);
});

test('on: three concurrent identical reads make one request, and each caller gets its own copy', async () => {
  setGatewayReadSharing(true);
  stubFetch(() => later(20, json({stream: 'a', list: [1]})));
  const [a, b, c] = await Promise.all([
    gatewayGet<{list: number[]}>(G, '/console/stream/a'),
    gatewayGet<{list: number[]}>(G, 'console/stream/a'),
    gatewayGet<{list: number[]}>(G, '/console/stream/a'),
  ]);
  assert.equal(calls.length, 1);
  assert.deepEqual(a, b);
  assert.deepEqual(b, c);
  a.list.push(2);
  assert.deepEqual(b.list, [1], 'one caller changing its answer must not change another caller\'s');
});

test('on: different paths, gateway lists or deadlines are not merged', async () => {
  setGatewayReadSharing(true);
  stubFetch((url) => later(20, json({url})));
  const [x, y] = await Promise.all([
    gatewayGet<{url: string}>(G, '/console/stream/a'),
    gatewayGet<{url: string}>(G, '/console/stream/b'),
    gatewayGet(['https://gate2.example'], '/console/stream/a'),
    gatewayGet(G, '/console/stream/a', {timeoutMs: 5_000}),
  ]);
  assert.equal(calls.length, 4);
  assert.equal(x.url, 'https://gate1.example/console/stream/a');
  assert.equal(y.url, 'https://gate1.example/console/stream/b');
});

test('on: nothing is cached once the read settles: the next call goes to the network', async () => {
  setGatewayReadSharing(true);
  let n = 0;
  stubFetch(() => later(5, json({n: ++n})));
  const first = await gatewayGet<{n: number}>(G, '/console/stream/p');
  const second = await gatewayGet<{n: number}>(G, '/console/stream/p');
  assert.equal(calls.length, 2);
  assert.deepEqual([first.n, second.n], [1, 2]);
});

test('on: a failure is shared by the callers waiting on it, with the same error, and the next call retries', async () => {
  setGatewayReadSharing(true);
  stubFetch(() => later(10, json({error: 'nope'}, 404)));
  const results = await Promise.allSettled([gatewayGet(G, '/console/stream/X'), gatewayGet(G, '/console/stream/X')]);
  assert.equal(calls.length, 2, 'one shared attempt, which still fails over across both gateways');
  for (const r of results) {
    assert.equal(r.status, 'rejected');
    const e = (r as PromiseRejectedResult).reason as Error & {status?: number};
    assert.match(e.message, /None of the 2 gateways answered \/console\/stream\/X/);
    assert.equal(e.status, 404);
  }
  stubFetch(() => json({ok: true}));
  assert.deepEqual(await gatewayGet(G, '/console/stream/X'), {ok: true});
  assert.equal(calls.length, 1, 'the retry asked the network again rather than replaying the failure');
});

test('on: the deadline is unchanged: a shared read that stalls fails over at timeoutMs for every caller', async () => {
  setGatewayReadSharing(true);
  stubFetch((url, init) =>
    url.startsWith('https://gate1')
      ? new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))))
      : json({from: 'gate2'}),
  );
  const t0 = Date.now();
  const [a, b] = await Promise.all([gatewayGet<{from: string}>(G, '/console/stream/s', {timeoutMs: 100}), gatewayGet<{from: string}>(G, '/console/stream/s', {timeoutMs: 100})]);
  const took = Date.now() - t0;
  assert.equal(a.from, 'gate2');
  assert.equal(b.from, 'gate2');
  assert.ok(took >= 90 && took < 1500, `took ${took} ms`);
  assert.equal(calls.length, 2);
});

test('on: a GET off the allow-list is never shared (a pool claim takes a wallet: two claims are two requests)', async () => {
  setGatewayReadSharing(true);
  let n = 0;
  stubFetch(() => later(20, json({id: `w${++n}`, address: `A${n}`})));
  const claim = '/pregen-pool/claim/SEP/eth/standard?identity=a';
  const [a, b] = await Promise.all([gatewayGet<{id: string}>(G, claim), gatewayGet<{id: string}>(G, claim)]);
  assert.equal(calls.length, 2);
  assert.notEqual(a.id, b.id);
  stubFetch(() => later(20, json([])));
  await Promise.all([gatewayGet(G, '/book/orders'), gatewayGet(G, '/book/orders')]);
  assert.equal(calls.length, 2, 'only ledger documents (/console/stream/) are shared');
});

test('on: two concurrent VarnirClient pool claims make two requests and get two wallets', async () => {
  setGatewayReadSharing(true);
  let n = 0;
  stubFetch((url) => later(20, url.includes('/pregen-pool/claim/') ? json({id: `w${++n}`, address: `T${n}`, key_method: 'standard'}) : json({})));
  const client = new VarnirClient({
    network: 'testnet',
    identity: 'a'.repeat(64),
    privateKeyHex: '1'.repeat(64),
    endpoints: {gateways: G, ledgerNodes: ['http://node.invalid']},
  });
  const claim = (client as never as {claimFromAnyGateway: (c: string, s: string, k: string) => Promise<{id: string}>}).claimFromAnyGateway.bind(client);
  const [a, b] = await Promise.all([claim('niles', 'trx', 'standard'), claim('niles', 'trx', 'standard')]);
  assert.equal(calls.filter((c) => c.url.includes('/pregen-pool/claim/')).length, 2);
  assert.notEqual(a.id, b.id);
});

test('on: {share: false} always asks the network, even on a shared path (a "Check again", a read after a write)', async () => {
  setGatewayReadSharing(true);
  stubFetch(() => later(20, json({ok: true})));
  await Promise.all([
    gatewayGet(G, '/console/stream/a'),
    gatewayGet(G, '/console/stream/a', {share: false}),
    gatewayGet(G, '/console/stream/a', {share: false}),
  ]);
  assert.equal(calls.length, 3);
});

test('on: writes are never shared: two identical concurrent gatewayPosts make two requests', async () => {
  setGatewayReadSharing(true);
  stubFetch(() => later(10, json({ok: true})));
  await Promise.all([gatewayPost(G, '/a/stream', {x: 1}), gatewayPost(G, '/a/stream', {x: 1})]);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((c) => c.method === 'POST'));
});

// ── gatewayGetFromAny: the by-address lookup asks every gateway at once ─────

const G4 = ['https://gate1.example', 'https://gate2.example', 'https://gate3.example', 'https://gate4.example'];
const gate = (url: string) => Number(/gate(\d)/.exec(url)?.[1]);

test('fromAny: all four gateways are asked at once, not one after another', async () => {
  const started: number[] = [];
  const t0 = Date.now();
  stubFetch((url) => {
    started.push(Date.now() - t0);
    return later(60, json({error: 'not found'}, 404));
  });
  await assert.rejects(gatewayGetFromAny(G4, '/wallets/by-address/SEP/0xabc'));
  assert.equal(calls.length, 4);
  assert.ok(Math.max(...started) < 30, `every request started at once: ${started.join(', ')} ms`);
  assert.ok(Date.now() - t0 < 200, 'four 60 ms 404s took about one round trip, not four');
});

test('fromAny: a hit from any gateway wins, even when the others say 404', async () => {
  stubFetch((url) => (gate(url) === 3 ? later(30, json({id: 'w1', owner: 'o1'})) : json({error: 'not found'}, 404)));
  assert.deepEqual(await gatewayGetFromAny(G4, '/wallets/by-address/SEP/0xabc'), {id: 'w1', owner: 'o1'});
});

test('fromAny: a hit wins without waiting for a slow or hung gateway, and the requests still out are aborted', async () => {
  const aborted: number[] = [];
  stubFetch((url, init) => {
    if (gate(url) === 2) return json({id: 'w2', owner: 'o2'});
    return new Promise<Response>((_, reject) =>
      init?.signal?.addEventListener('abort', () => {
        aborted.push(gate(url));
        reject(new Error('aborted'));
      }),
    );
  });
  const t0 = Date.now();
  assert.deepEqual(await gatewayGetFromAny(G4, '/wallets/by-address/SEP/0xabc', {timeoutMs: 5_000}), {id: 'w2', owner: 'o2'});
  assert.ok(Date.now() - t0 < 500);
  assert.deepEqual(aborted.sort(), [1, 3, 4]);
});

test('fromAny: "not found" (404) only when every gateway said 404', async () => {
  stubFetch(() => json({error: 'not found'}, 404));
  const e = await gatewayGetFromAny(G4, '/wallets/by-address/SEP/0xabc').catch((err: Error & {status?: number}) => err);
  assert.equal((e as {status?: number}).status, 404);
  assert.match((e as Error).message, /^None of the 4 gateways answered \/wallets\/by-address\/SEP\/0xabc\. Last error: gateway .* responded 404$/);
});

test('fromAny: three 404s and one gateway that times out is "could not check", never "not found"', async () => {
  stubFetch((url, init) =>
    gate(url) === 4
      ? new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('timed out'))))
      : json({error: 'not found'}, 404),
  );
  const t0 = Date.now();
  const e = await gatewayGetFromAny(G4, '/wallets/by-address/SEP/0xabc', {timeoutMs: 100}).catch((err: Error) => err);
  assert.ok(Date.now() - t0 >= 90, 'the slow gateway is given its deadline');
  assert.equal((e as {status?: number}).status, undefined);
  assert.match((e as Error).message, /None of the 4 gateways answered/);
});

test('fromAny: three 404s and one 5xx is "could not check" too', async () => {
  stubFetch((url) => (gate(url) === 1 ? json({error: 'boom'}, 502) : json({error: 'not found'}, 404)));
  const e = await gatewayGetFromAny(G4, '/x').catch((err: Error) => err);
  assert.equal((e as {status?: number}).status, undefined);
});

test('fromAny: a 2xx with a plain-text body is returned as text, as gatewayGet does', async () => {
  stubFetch(() => new Response('ok', {status: 200}));
  assert.equal(await gatewayGetFromAny(G, '/x'), 'ok');
});
