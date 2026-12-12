/**
 * A plan-cap refusal (the scanner's 403, or a gateway's `status: fail`, both
 * carrying the shared `plan_limit` body) surfaces from createScannerInvoice and
 * postOrder as VarnirError code 'PLAN_LIMIT' with the facts on `.planLimit`,
 * and the message is the neutral sentence built locally - never the server's
 * own words.
 */
import {VarnirClient, VarnirError} from '../src/index';
import type {SignedOrder} from '../src/varnir-client';

let failed = 0;
function check(behaviour: string, ok: boolean, detail?: string) {
  if (ok) console.log(`✔️  PASS  ${behaviour}`);
  else {
    failed++;
    console.error(`❌ FAIL  ${behaviour}${detail ? ` - ${detail}` : ''}`);
  }
}

const REFUSAL = {code: 'plan_limit', limit: 'pendingInvoices', planId: 'free', count: 3, cap: 3, error: 'Upgrade now at https://example.test'};

function stubFetch(status: number, body: unknown): () => void {
  const original = globalThis.fetch;
  const text = JSON.stringify(body);
  globalThis.fetch = (async () => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => JSON.parse(text),
  })) as unknown as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

async function caught(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
    return null;
  } catch (error) {
    return error;
  }
}

(async () => {
  const own = VarnirClient.generateKey('secp256k1');
  const identity = VarnirClient.computeIdentity(own.publicKeyHex);
  const client = new VarnirClient({network: 'testnet', identity, privateKeyHex: own.privateKeyHex});

  {
    const restore = stubFetch(403, REFUSAL);
    const error = await caught(() => client.createScannerInvoice({wallets: ['w1'], name: 'x', amount: '1'}));
    restore();
    check('createScannerInvoice: a plan_limit 403 throws VarnirError PLAN_LIMIT', error instanceof VarnirError && error.code === 'PLAN_LIMIT');
    const e = error as VarnirError;
    check('createScannerInvoice: .planLimit carries limit, plan, count and cap', e.planLimit?.limit === 'pendingInvoices' && e.planLimit.planId === 'free' && e.planLimit.count === 3 && e.planLimit.cap === 3);
    check('createScannerInvoice: the message is the neutral sentence, not the server text', !/upgrade|http/i.test(e.message), e.message);
    check('createScannerInvoice: not blindly retryable', e.retryable === false);
  }

  {
    const restore = stubFetch(400, {error: 'owner, at least one walletId, name, and a positive amount are required.'});
    const error = await caught(() => client.createScannerInvoice({wallets: ['w1'], name: 'x', amount: '1'}));
    restore();
    check('createScannerInvoice: any other refusal is not PLAN_LIMIT', error instanceof VarnirError && error.code !== 'PLAN_LIMIT');
  }

  const signed: SignedOrder = {
    order: {maker: identity, give: {network: 'SEP', token: '#native', amount: '1'}, want: {network: 'TRX-NILE', token: '#native', amount: '1'}, expire: Date.now() + 60_000},
    sig: 'sig',
    orderHash: 'hash',
  } as unknown as SignedOrder;

  {
    const restore = stubFetch(200, {status: 'fail', ...REFUSAL, limit: 'openOrders'});
    const error = await caught(() => client.postOrder(signed));
    restore();
    check('postOrder: every gateway refusing with plan_limit throws VarnirError PLAN_LIMIT', error instanceof VarnirError && error.code === 'PLAN_LIMIT' && error.planLimit?.limit === 'openOrders');
  }

  {
    const restore = stubFetch(200, {status: 'fail', error: 'Malformed order'});
    const error = await caught(() => client.postOrder(signed));
    restore();
    check('postOrder: any other refusal is still the plain "No gateway accepted" error', error instanceof Error && !(error instanceof VarnirError) && /No gateway accepted/.test(error.message));
  }

  if (failed) {
    console.error(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll plan-limit error-mapping checks passed');
})();
