/**
 * send()'s payout speed (SendOptions.speed): validated before anything goes
 * out, reported on an L1 withdrawal's result, and - only when the caller
 * chose one explicitly - recorded with Varnir's API by a signed, best-effort
 * `POST /api/withdrawals/speed` that can never fail the send.
 *
 * Plain assertions run by tsx, same shape as send-routing.test.ts. No
 * network access: every fetch is answered by the `capture` stub below.
 *
 * The signature check uses `verifyPayload`, which is exactly what the
 * scanner's requireIdentityOwner calls (the scanner's 
 * api-key-auth.ts) - and the identity check is the same computeIdentity
 * comparison it makes. The route itself cannot be imported here (Next.js).
 */
import {VarnirClient} from '../src/varnir-client';
import {verifyPayload} from '../src/pq-keys';

let failed = 0;
function check(behaviour: string, ok: boolean, detail?: string) {
  if (ok) console.log(`✔️  PASS  ${behaviour}`);
  else {
    failed++;
    console.error(`❌ FAIL  ${behaviour}${detail ? ` - ${detail}` : ''}`);
  }
}

const own = VarnirClient.generateKey();
const identity = VarnirClient.computeIdentity(own.publicKeyHex);
const RECIPIENT_IDENTITY = 'f'.repeat(64);
const EXTERNAL_ADDRESS = 'TLyqzVGLV1srkB7dToTAEqgDSfPtXRJZYH';
const API = 'http://api.invalid';
const UMID = 'a'.repeat(64);
const PROPOSAL_STREAM = 'b'.repeat(64);
const ROUTE_TAG = 'POST /api/withdrawals/speed';

// The 2s production retry delay would make the 503 cases slow; shorten it
// through the one seam the client leaves for this.
(VarnirClient as unknown as {withdrawalSpeedRetryDelayMs: number}).withdrawalSpeedRetryDelayMs = 5;

function makeClient(): VarnirClient {
  return new VarnirClient({
    network: 'testnet',
    identity,
    privateKeyHex: own.privateKeyHex,
    endpoints: {gateways: ['http://g.invalid'], ledgerNodes: ['http://node.invalid'], apiBaseUrl: API},
  });
}

type SpeedReply = {status: number; body?: unknown} | {networkError: true};

interface SpeedCall {
  url: string;
  method?: string;
  headers: Record<string, string>;
  body: string;
}

/**
 * Routes every fetch by shape:
 *  - GET .../wallets/by-address/...   -> 404 (not a Varnir address, so L1)
 *  - .../api/withdrawals/speed        -> captured in `speedCalls`, answered
 *                                        from `speedReplies` in order (the
 *                                        last reply repeats)
 *  - POST body carrying `$tx`         -> captured in `sent`; answered with
 *                                        UMID, and a new proposal stream when
 *                                        `proposal` is set
 *  - GET .../console/stream/PROPOSAL  -> a treasury proposal document
 *  - any other GET                    -> a benign empty response
 */
function capture(opts: {speedReplies?: SpeedReply[]; proposal?: boolean} = {}) {
  const sent: any[] = [];
  const speedCalls: SpeedCall[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: {method?: string; headers?: Record<string, string>; body?: string}) => {
    const target = String(url);
    const json = (status: number, body: unknown) => {
      const text = JSON.stringify(body);
      return {ok: status >= 200 && status < 300, status, text: async () => text, json: async () => JSON.parse(text)};
    };
    if (target.includes('/api/withdrawals/speed')) {
      speedCalls.push({url: target, method: init?.method, headers: {...(init?.headers ?? {})}, body: String(init?.body)});
      const replies = opts.speedReplies ?? [{status: 200, body: {ok: true, recorded: true}}];
      const reply = replies[Math.min(speedCalls.length - 1, replies.length - 1)];
      if ('networkError' in reply) throw new Error('scanner down (simulated)');
      return json(reply.status, reply.body ?? {});
    }
    if (target.includes('/wallets/by-address/')) return json(404, {status: 404, error: 'not found'});
    if (init?.body !== undefined && String(init.body).includes('$tx')) {
      sent.push(JSON.parse(String(init.body)));
      return json(200, {
        $umid: UMID,
        $summary: {commit: 1},
        $streams: {new: opts.proposal ? [{id: PROPOSAL_STREAM, name: 'proposal'}] : [], updated: []},
      });
    }
    if (target.includes(`/console/stream/${PROPOSAL_STREAM}`)) {
      return json(200, {
        requiresTreasury: true,
        umid: UMID,
        request: {network: 'TRX-NILE', token: '#native', amount: '1000000', to: EXTERNAL_ADDRESS},
        approved: null,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
    }
    return json(200, {tokens: {}});
  }) as unknown as typeof fetch;
  return {sent, speedCalls, restore: () => { globalThis.fetch = original; }};
}

async function sendWith(
  options: Record<string, unknown>,
  captureOpts: Parameters<typeof capture>[0] = {},
): Promise<{result: any; error: any; cap: ReturnType<typeof capture>}> {
  const cap = capture(captureOpts);
  let result: any;
  let error: any;
  try {
    result = await makeClient().send({chain: 'niles', to: EXTERNAL_ADDRESS, amount: '1', ...options} as any);
  } catch (e) {
    error = e;
  } finally {
    cap.restore();
  }
  return {result, error, cap};
}

async function main() {
  // --- An unknown speed is refused before anything goes out - even the lookup. ---
  for (const bad of ['fast', 'ECONOMY', '', 1, null]) {
    const {result, error, cap} = await sendWith({speed: bad});
    check(`speed ${JSON.stringify(bad)} -> VALIDATION`, error?.code === 'VALIDATION' && /speed/.test(error?.message), String(error));
    check(`speed ${JSON.stringify(bad)} -> nothing sent, no speed record`, result === undefined && cap.sent.length === 0 && cap.speedCalls.length === 0);
  }
  {
    // The route does not matter: a ledger-bound send with a bad speed is refused too.
    const {error, cap} = await sendWith({to: RECIPIENT_IDENTITY, speed: 'warp'});
    check('bad speed on a ledger-bound send -> VALIDATION, nothing sent', error?.code === 'VALIDATION' && cap.sent.length === 0);
  }

  // --- Omitted: no extra request, speed defaults to economy, speedRecorded unset. ---
  {
    const {result, error, cap} = await sendWith({});
    check('omitted speed -> the send resolves on L1', !error && result?.settledOn === 'l1' && result?.umid === UMID, String(error));
    check('omitted speed -> result.speed is economy', result?.speed === 'economy');
    check('omitted speed -> no speed request at all', cap.speedCalls.length === 0);
    check('omitted speed -> speedRecorded left undefined', result !== undefined && !('speedRecorded' in result));
  }

  // --- Explicit: exactly one signed POST, body {umid, speed}. ---
  for (const speed of ['economy', 'standard', 'instant'] as const) {
    const {result, error, cap} = await sendWith({speed});
    check(`speed ${speed} -> the send resolves`, !error && result?.umid === UMID, String(error));
    check(`speed ${speed} -> result.speed echoes it`, result?.speed === speed);
    check(`speed ${speed} -> recorded (200)`, result?.speedRecorded === true);
    check(`speed ${speed} -> exactly one speed request`, cap.speedCalls.length === 1, String(cap.speedCalls.length));
    const call = cap.speedCalls[0];
    if (!call) continue;
    check(`speed ${speed} -> POST to apiBaseUrl/api/withdrawals/speed`, call.method === 'POST' && call.url === `${API}/api/withdrawals/speed`, `${call.method} ${call.url}`);
    check(`speed ${speed} -> body is exactly JSON.stringify({umid, speed})`, call.body === JSON.stringify({umid: UMID, speed}), call.body);
    check(`speed ${speed} -> content-type application/json`, call.headers['content-type'] === 'application/json');
    const publicKey = call.headers['X-Varnir-Api-Key'];
    const timestamp = call.headers['X-Varnir-Timestamp'];
    const signature = call.headers['X-Varnir-Signature'];
    check(`speed ${speed} -> signed with the identity's own onboarding key`, publicKey === own.publicKeyHex && VarnirClient.computeIdentity(publicKey) === identity);
    check(`speed ${speed} -> timestamp is ms since epoch, current`, /^\d+$/.test(timestamp ?? '') && Math.abs(Date.now() - Number(timestamp)) < 60_000, timestamp);
    check(
      `speed ${speed} -> signature verifies over "${ROUTE_TAG}\\n<timestamp>\\n<body>" (the route's own check)`,
      !!signature && verifyPayload(`${ROUTE_TAG}\n${timestamp}\n${call.body}`, signature, publicKey),
    );
    check(
      `speed ${speed} -> signature does NOT verify under another route tag`,
      !!signature && !verifyPayload(`POST /api/invoices\n${timestamp}\n${call.body}`, signature, publicKey),
    );
    // The speed is not part of the signed withdrawal.
    check(`speed ${speed} -> not in the signed $tx`, cap.sent.length === 1 && !JSON.stringify(cap.sent[0]).includes('speed'));
  }

  // --- 503 then 200: retried once, recorded. ---
  {
    const {result, error, cap} = await sendWith({speed: 'instant'}, {speedReplies: [{status: 503, body: {error: 'unreadable'}}, {status: 200, body: {ok: true, recorded: true}}]});
    check('503 then 200 -> the send resolves', !error && result?.umid === UMID, String(error));
    check('503 then 200 -> two attempts', cap.speedCalls.length === 2, String(cap.speedCalls.length));
    check('503 then 200 -> speedRecorded true', result?.speedRecorded === true);
    check('503 then 200 -> the retry carries the same body', cap.speedCalls[1]?.body === cap.speedCalls[0]?.body);
  }
  // --- 503 twice: one retry only, then false. ---
  {
    const {result, error, cap} = await sendWith({speed: 'instant'}, {speedReplies: [{status: 503}]});
    check('503 twice -> exactly two attempts', cap.speedCalls.length === 2, String(cap.speedCalls.length));
    check('503 twice -> speedRecorded false, send resolves', !error && result?.speedRecorded === false && result?.speed === 'instant');
  }
  // --- 429 and 401: given up at once. ---
  for (const status of [429, 401, 400]) {
    const {result, error, cap} = await sendWith({speed: 'standard'}, {speedReplies: [{status, body: {error: 'no'}}]});
    check(`${status} -> one attempt, no retry`, cap.speedCalls.length === 1, String(cap.speedCalls.length));
    check(`${status} -> speedRecorded false, send resolves`, !error && result?.speedRecorded === false && result?.umid === UMID);
  }
  // --- A network error never fails the send. ---
  {
    const {result, error, cap} = await sendWith({speed: 'standard'}, {speedReplies: [{networkError: true}]});
    check('network error -> the send still resolves', !error && result?.umid === UMID && result?.settledOn === 'l1', String(error));
    check('network error -> speedRecorded false', result?.speedRecorded === false);
    check('network error -> retried once', cap.speedCalls.length === 2, String(cap.speedCalls.length));
  }
  {
    const {result, error} = await sendWith({speed: 'standard'}, {speedReplies: [{networkError: true}, {status: 200, body: {ok: true}}]});
    check('network error then 200 -> recorded', !error && result?.speedRecorded === true);
  }

  // --- Held for co-sign: nothing went out, so no speed and no request. ---
  {
    const {result, error, cap} = await sendWith({speed: 'instant'}, {proposal: true});
    check('proposal -> the send resolves with .proposal', !error && result?.proposal?.id === PROPOSAL_STREAM, String(error));
    check('proposal -> no speed request', cap.speedCalls.length === 0);
    check('proposal -> no speed or speedRecorded on the result', result !== undefined && !('speed' in result) && !('speedRecorded' in result));
  }

  // --- Ledger settlement ignores speed entirely. ---
  {
    const {result, error, cap} = await sendWith({to: RECIPIENT_IDENTITY, speed: 'instant'});
    check('ledger route -> settles on the ledger', !error && result?.settledOn === 'ledger', String(error));
    check('ledger route -> no speed request', cap.speedCalls.length === 0);
    check('ledger route -> no speed or speedRecorded on the result', result !== undefined && !('speed' in result) && !('speedRecorded' in result));
  }

  // --- An attached apiKey does not replace the ledger key for the record. ---
  {
    const other = VarnirClient.generateKey();
    const cap = capture();
    let result: any;
    try {
      const client = makeClient();
      client.useApiKey(other);
      result = await client.send({chain: 'niles', to: EXTERNAL_ADDRESS, amount: '1', speed: 'economy'});
    } finally {
      cap.restore();
    }
    check(
      'with an attached apiKey the record is still signed by the onboarding key (requireIdentityOwner refuses any other)',
      cap.speedCalls[0]?.headers['X-Varnir-Api-Key'] === own.publicKeyHex && result?.speedRecorded === true,
    );
  }

  // --- Bitcoin: the speed is signed into $i (it sizes the ledger's hold). ---
  {
    const BTC_TO = 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx';
    for (const speed of ['economy', 'standard', 'instant'] as const) {
      const {result, error, cap} = await sendWith({chain: 'btc-testnet4', to: BTC_TO, amount: '0.0002', speed});
      const owner = cap.sent[0]?.$tx?.$i?.owner;
      check(`btc speed ${speed} -> signed into $i.owner.speed`, !error && owner?.speed === speed, String(error ?? JSON.stringify(owner)));
      check(`btc speed ${speed} -> result.speed is the signed speed`, result?.speed === speed);
    }
    const {result, error, cap} = await sendWith({chain: 'btc-testnet4', to: BTC_TO, amount: '0.0002'});
    const owner = cap.sent[0]?.$tx?.$i?.owner;
    check('btc omitted speed -> $i carries none (the contract default applies)', !error && owner !== undefined && !('speed' in owner), String(error));
    check('btc omitted speed -> result.speed is the contract default, instant', result?.speed === 'instant');
    // Every other network's $i is unchanged: no speed in it.
    const evm = await sendWith({speed: 'standard'});
    check('non-Bitcoin -> $i carries no speed', evm.cap.sent[0] !== undefined && !('speed' in evm.cap.sent[0].$tx.$i.owner));
  }

  if (failed) {
    console.error(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll send-speed checks passed');
}

void main();
