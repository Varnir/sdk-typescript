/**
 * gatewayGet's deadline must cover the whole reply, not just the headers (src/gateway-get.ts).
 *
 * A gateway that sends its status line and then stalls (or trickles) the body held a gatewayGet call open for ever:
 * the timer was cleared as soon as fetch resolved, so response.text() ran with no deadline, the socket and the
 * partial body stayed in memory, and the failover to the next gateway never happened. gatewayPost already kept its
 * timer until the body was read. Real sockets, short deadlines; the whole file runs in about a second.
 */
import assert from 'node:assert/strict';
import {createServer, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {after, before, test} from 'node:test';
import {gatewayGet, gatewayPost} from '../src/gateway-get';
import {MinigateTransport} from '../src/minigate-transport';

let server: Server;
let base = '';
const open = new Set<import('node:net').Socket>();

before(async () => {
  server = createServer((req, res) => {
    if (req.url?.startsWith('/stall')) {
      // Headers and a first chunk, then nothing: the body never ends.
      res.writeHead(200, {'content-type': 'application/json'});
      res.write('{"status":"ok","pad":"');
      return;
    }
    if (req.url?.startsWith('/trickle')) {
      res.writeHead(200, {'content-type': 'application/json'});
      const t = setInterval(() => res.write('x'), 20);
      res.on('close', () => clearInterval(t));
      return;
    }
    res.writeHead(200, {'content-type': 'application/json'});
    res.end(JSON.stringify({status: 'ok', from: req.url}));
  });
  server.on('connection', (s) => {
    open.add(s);
    s.on('close', () => open.delete(s));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  for (const s of open) s.destroy();
  await new Promise<void>((r) => server.close(() => r()));
});

/** Rejects when `p` has not settled within `ms`, so a hang fails the test instead of the run. */
function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([p, new Promise<T>((_, reject) => (timer = setTimeout(() => reject(new Error(`still pending after ${ms} ms`)), ms)))]).finally(() => clearTimeout(timer));
}

test('gatewayGet: a gateway that stalls mid-body is abandoned at the deadline and the next gateway answers', {timeout: 5000}, async () => {
  const t0 = Date.now();
  const body = await within(gatewayGet<{from: string}>([`${base}/stall`, base], '/x', {timeoutMs: 200}), 3000);
  assert.equal(body.from, '/x');
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
});

test('gatewayGet: a trickling body counts against the same deadline', {timeout: 5000}, async () => {
  const body = await within(gatewayGet<{from: string}>([`${base}/trickle`, base], '/y', {timeoutMs: 200}), 3000);
  assert.equal(body.from, '/y');
});

test('gatewayGet: every gateway stalling is an error naming the path, not a hang', {timeout: 5000}, async () => {
  await assert.rejects(within(gatewayGet([`${base}/stall`, `${base}/trickle`], '/z', {timeoutMs: 150}), 3000), /None of the 2 gateways answered \/z/);
});

test('gatewayPost: the same stall is abandoned too (it already kept its timer through the body)', {timeout: 5000}, async () => {
  const body = await within(gatewayPost<{from: string}>([`${base}/stall`, base], '/p', {a: 1}, {timeoutMs: 200}), 3000);
  assert.equal(body.from, '/p');
});

test('gatewayGet: a fast gateway is unaffected by the deadline (no early abort after the body arrives)', async () => {
  for (let i = 0; i < 20; i++) assert.equal((await gatewayGet<{from: string}>([base], `/n${i}`, {timeoutMs: 1000})).from, `/n${i}`);
});

test('MinigateTransport: a gateway that stalls mid-body fails at timeoutMs instead of hanging', {timeout: 5000}, async () => {
  const t = new MinigateTransport({baseUrl: `${base}/stall`, timeoutMs: 200});
  const t0 = Date.now();
  // The rejection must be the transport's own abort, not `within` giving up on a hang.
  await assert.rejects(within(t.getWallet('0xabc'), 3000), (error: Error) => !/still pending/.test(error.message));
  // resolveL1Deposit maps any failure to null, a stall included.
  assert.equal(await within(t.resolveL1Deposit('0xdead'), 3000), null);
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
});

test('MinigateTransport: a fast gateway is unaffected by the deadline', async () => {
  const t = new MinigateTransport({baseUrl: base, timeoutMs: 1000});
  assert.deepEqual(await t.getReceipt('u1'), {status: 'ok', from: '/receipt/u1'});
});
