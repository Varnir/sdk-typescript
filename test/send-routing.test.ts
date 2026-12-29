/**
 * send() routes by settlement mode: it settles on the ledger (no L1 gas)
 * when `to` is a Varnir identity, or an address of a Varnir wallet the
 * ledger can still credit; otherwise it takes (or, under `settlement:
 * 'l1'`, always takes) the pre-existing L1 withdrawal path. See
 * SendOptions.settlement's doc comment in varnir-client.ts for the exact
 * rules - these are the 8 cases the task brief enumerates.
 *
 * Plain assertions run by tsx, same shape as ledger-transfer.test.ts. No
 * network access: every fetch is answered by the `capture` stub below.
 *
 * One deliberate deviation from the brief's literal text: case 3 says the
 * L1 POST carries `$entry: 'presign'`. The client has never sent that value
 * - `sendOnL1` (send()'s pre-existing L1 body, unchanged by this task) asks
 * the contract for `$entry: 'sign'`, and the contract's own vote() rewrites
 * it to 'presign' server-side (see sendOnL1's doc comment). A test asserting
 * 'presign' on the submitted transaction would fail against the real,
 * unchanged L1 path - so this asserts the value the client actually sends.
 */
import {VarnirClient} from '../src/varnir-client';
import {gatewayGet, GatewayHttpError} from '../src/gateway-get';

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

const WALLET = {
  id: 'sender-wallet',
  address: '0xsender',
  chain: 'niles' as const,
  symbol: 'TRX',
  keyMethod: 'standard' as const,
};

function makeClient(): VarnirClient {
  return new VarnirClient({
    network: 'testnet',
    identity,
    privateKeyHex: own.privateKeyHex,
    endpoints: {gateways: ['http://g.invalid'], ledgerNodes: ['http://node.invalid']},
  });
}

type LookupBehavior = {status: number; body?: unknown} | {networkError: true};

/**
 * Routes every fetch by shape, the same way ledger-transfer.test.ts and
 * errors-idempotency-reserved.test.ts's own stubs do:
 *  - GET .../wallets/by-address/...  -> `lookup` (default: a 404, "not a
 *                                       Varnir address" - the common case
 *                                       when a test doesn't care about it)
 *  - any other GET (registry, /orders, /console/stream/...) -> a benign
 *                                       empty response, so the advisory
 *                                       phantom-order guard and any token
 *                                       lookup step aside without throwing
 *  - POST body carrying `$tx`        -> captured in `sent`; answered by
 *                                       `postResponder(tx, callIndex)` when
 *                                       given, else a fresh $umid
 */
function capture(opts: {
  lookup?: LookupBehavior;
  postResponder?: (tx: any, callIndex: number) => {commit?: number; errors?: string[]} | undefined;
} = {}): {sent: any[]; lookupCalls: () => number; restore: () => void} {
  const sent: any[] = [];
  let lookupCalls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: {body?: string}) => {
    const target = String(url);
    if (target.includes('/wallets/by-address/')) {
      lookupCalls++;
      const lookup = opts.lookup ?? {status: 404, body: {status: 404, error: 'not found'}};
      if ('networkError' in lookup) throw new Error('gateway down (simulated)');
      const body = JSON.stringify(lookup.body ?? {});
      return {
        ok: lookup.status < 400,
        status: lookup.status,
        text: async () => body,
        json: async () => JSON.parse(body),
      };
    }
    if (init?.body !== undefined && String(init.body).includes('$tx')) {
      const tx = JSON.parse(String(init.body));
      sent.push(tx);
      const rejected = opts.postResponder?.(tx, sent.length);
      if (rejected) {
        return {
          ok: true,
          status: 200,
          json: async () => ({$umid: 'u-' + sent.length, $summary: {commit: rejected.commit ?? 0, errors: rejected.errors}}),
        };
      }
      return {ok: true, status: 200, json: async () => ({$umid: 'umid-' + sent.length, $summary: {total: 1, vote: 1, commit: 1}})};
    }
    const empty = JSON.stringify({tokens: {}});
    return {ok: true, status: 200, text: async () => empty, json: async () => JSON.parse(empty)};
  }) as unknown as typeof fetch;
  return {sent, lookupCalls: () => lookupCalls, restore: () => { globalThis.fetch = original; }};
}

async function main() {
  // --- gatewayGet must distinguish an HTTP 404 so send()'s routing can
  // tell "not a Varnir address" from any other lookup failure. ---
  {
    const original = globalThis.fetch;
    globalThis.fetch = (async () => ({
      ok: false,
      status: 404,
      text: async () => '{"status":404,"error":"not found"}',
    })) as unknown as typeof fetch;
    let error: unknown;
    try {
      await gatewayGet(['http://g.invalid'], '/wallets/by-address/TRX-NILE/0xdead');
    } catch (e) {
      error = e;
    } finally {
      globalThis.fetch = original;
    }
    check(
      'gatewayGet reports an HTTP 404 as a GatewayHttpError carrying status 404',
      error instanceof GatewayHttpError && error.status === 404,
      String(error),
    );
  }

  // --- Case 1: `to` is a 64-hex identity - settles on the ledger, no lookup. ---
  {
    const cap = capture();
    let transfer;
    try {
      transfer = await makeClient().send({wallet: WALLET, to: RECIPIENT_IDENTITY, amount: '1'});
    } finally {
      cap.restore();
    }
    const tx = cap.sent[0]?.$tx;
    check('a send to an identity uses the transfer entry', tx?.$entry === 'transfer', tx?.$entry);
    check('the recipient is $o.to.$stream', tx?.$o?.to?.$stream === RECIPIENT_IDENTITY);
    check('no $o.to.wallet - the recipient was named directly, not resolved', tx?.$o?.to?.wallet === undefined);
    check('the lookup was never called', cap.lookupCalls() === 0, `${cap.lookupCalls()} calls`);
    check('the result reports settledOn: ledger', transfer?.settledOn === 'ledger', transfer?.settledOn);
  }

  // --- Case 2: `to` is an address that resolves to a Varnir wallet. ---
  {
    const cap = capture({lookup: {status: 200, body: {id: 'W', owner: 'B'}}});
    const ADDRESS = 'TLyqzVGLV1srkB7dToTAEqgDSfPtXRJZYH';
    let transfer;
    try {
      transfer = await makeClient().send({wallet: WALLET, to: ADDRESS, amount: '1'});
    } finally {
      cap.restore();
    }
    const tx = cap.sent[0]?.$tx;
    check('a resolved address uses the transfer entry', tx?.$entry === 'transfer', tx?.$entry);
    check(
      '$o.to is the resolved owner + wallet',
      tx?.$o?.to?.$stream === 'B' && tx?.$o?.to?.wallet === 'W',
      JSON.stringify(tx?.$o?.to),
    );
    check('$i.owner.toAddress is the address that was actually looked up', tx?.$i?.owner?.toAddress === ADDRESS);
    check('the result reports settledOn: ledger', transfer?.settledOn === 'ledger', transfer?.settledOn);
  }

  // --- Case 3: the lookup 404s - falls back to the pre-existing L1 path. ---
  {
    const cap = capture({lookup: {status: 404}});
    const ADDRESS = 'TLyqzVGLV1srkB7dToTAEqgDSfPtXRJZYH';
    let transfer;
    try {
      transfer = await makeClient().send({wallet: WALLET, to: ADDRESS, amount: '1'});
    } finally {
      cap.restore();
    }
    const tx = cap.sent[0]?.$tx;
    check("a 404 lookup takes today's L1 path (the client's own 'sign' entry)", tx?.$entry === 'sign', tx?.$entry);
    check('the L1 body still names the raw address', tx?.$i?.owner?.to === ADDRESS);
    check('the result reports settledOn: l1', transfer?.settledOn === 'l1', transfer?.settledOn);
  }

  // --- Case 4: the lookup resolves to an unassigned pool wallet (owner: null) - L1 path. ---
  {
    const cap = capture({lookup: {status: 200, body: {owner: null}}});
    const ADDRESS = 'TLyqzVGLV1srkB7dToTAEqgDSfPtXRJZYH';
    let transfer;
    try {
      transfer = await makeClient().send({wallet: WALLET, to: ADDRESS, amount: '1'});
    } finally {
      cap.restore();
    }
    const tx = cap.sent[0]?.$tx;
    check('an unassigned pool wallet (owner: null) takes the L1 path', tx?.$entry === 'sign', tx?.$entry);
    check('the result reports settledOn: l1', transfer?.settledOn === 'l1', transfer?.settledOn);
  }

  // --- Case 5: settlement: 'l1' skips the lookup entirely, even for a resolvable address. ---
  {
    const cap = capture({lookup: {status: 200, body: {id: 'W', owner: 'B'}}});
    const ADDRESS = 'TLyqzVGLV1srkB7dToTAEqgDSfPtXRJZYH';
    let transfer;
    try {
      transfer = await makeClient().send({wallet: WALLET, to: ADDRESS, amount: '1', settlement: 'l1'});
    } finally {
      cap.restore();
    }
    const tx = cap.sent[0]?.$tx;
    check("settlement: 'l1' takes the L1 path", tx?.$entry === 'sign', tx?.$entry);
    check('the lookup is never called', cap.lookupCalls() === 0, `${cap.lookupCalls()} calls`);
    check('the result reports settledOn: l1', transfer?.settledOn === 'l1', transfer?.settledOn);
  }

  // --- Case 6: settlement: 'ledger' with a 404 lookup - refuses, sends nothing. ---
  {
    const cap = capture({lookup: {status: 404}});
    const ADDRESS = 'TLyqzVGLV1srkB7dToTAEqgDSfPtXRJZYH';
    let error: unknown;
    try {
      await makeClient().send({wallet: WALLET, to: ADDRESS, amount: '1', settlement: 'ledger'});
    } catch (e) {
      error = e;
    } finally {
      cap.restore();
    }
    const err = error as {code?: string; message?: string} | undefined;
    check("settlement: 'ledger' with no route throws VALIDATION", err?.code === 'VALIDATION', String(error));
    check(
      'with the exact refusal message',
      err?.message === `${ADDRESS} is not a Varnir identity or wallet on ${WALLET.chain}, and settlement 'ledger' does not allow L1`,
      err?.message,
    );
    check('nothing was posted to the ledger', cap.sent.length === 0, `${cap.sent.length} sent`);
  }

  // --- Case 7: the lookup itself fails (network error, not a 404). ---
  {
    // 'auto' must not block a payment on a lookup outage - falls back to L1.
    const cap = capture({lookup: {networkError: true} as LookupBehavior});
    const ADDRESS = 'TLyqzVGLV1srkB7dToTAEqgDSfPtXRJZYH';
    let transfer;
    try {
      transfer = await makeClient().send({wallet: WALLET, to: ADDRESS, amount: '1'});
    } finally {
      cap.restore();
    }
    const tx = cap.sent[0]?.$tx;
    check("'auto' falls back to L1 when the lookup itself fails (not a 404)", tx?.$entry === 'sign', tx?.$entry);
    check('the result reports settledOn: l1', transfer?.settledOn === 'l1', transfer?.settledOn);
  }
  {
    // 'ledger' never silently downgrades to L1 - the same failure throws.
    const cap = capture({lookup: {networkError: true} as LookupBehavior});
    const ADDRESS = 'TLyqzVGLV1srkB7dToTAEqgDSfPtXRJZYH';
    let error: unknown;
    try {
      await makeClient().send({wallet: WALLET, to: ADDRESS, amount: '1', settlement: 'ledger'});
    } catch (e) {
      error = e;
    } finally {
      cap.restore();
    }
    check("settlement: 'ledger' rethrows a lookup outage instead of falling back", error !== undefined, String(error));
    check('nothing was posted to the ledger', cap.sent.length === 0, `${cap.sent.length} sent`);
  }

  // --- Case 8: the address resolves, but the wallet's owner was recovered. ---
  {
    // 'auto': the ledger credit is refused, so it falls back to L1 - the
    // deposit lands there and is later swept to the new identity.
    const NEW_IDENTITY = 'c'.repeat(64);
    const cap = capture({
      lookup: {status: 200, body: {id: 'W', owner: 'B'}},
      postResponder: (tx, callIndex) =>
        callIndex === 1 ? {commit: 0, errors: [`Identity recovered - new identity is ${NEW_IDENTITY}`]} : undefined,
    });
    const ADDRESS = 'TLyqzVGLV1srkB7dToTAEqgDSfPtXRJZYH';
    let transfer;
    try {
      transfer = await makeClient().send({wallet: WALLET, to: ADDRESS, amount: '1'});
    } finally {
      cap.restore();
    }
    check('exactly two transactions were attempted: the ledger credit, then the L1 fallback', cap.sent.length === 2, `${cap.sent.length} sent`);
    check('the first attempt was the ledger transfer', cap.sent[0]?.$tx?.$entry === 'transfer', cap.sent[0]?.$tx?.$entry);
    check('the second attempt was the L1 path', cap.sent[1]?.$tx?.$entry === 'sign', cap.sent[1]?.$tx?.$entry);
    check('the result reports settledOn: l1', transfer?.settledOn === 'l1', transfer?.settledOn);
  }
  {
    // 'ledger': rethrows the recovered-identity refusal instead of falling back.
    const NEW_IDENTITY = 'c'.repeat(64);
    const cap = capture({
      lookup: {status: 200, body: {id: 'W', owner: 'B'}},
      postResponder: () => ({commit: 0, errors: [`Identity recovered - new identity is ${NEW_IDENTITY}`]}),
    });
    const ADDRESS = 'TLyqzVGLV1srkB7dToTAEqgDSfPtXRJZYH';
    let error: unknown;
    try {
      await makeClient().send({wallet: WALLET, to: ADDRESS, amount: '1', settlement: 'ledger'});
    } catch (e) {
      error = e;
    } finally {
      cap.restore();
    }
    check(
      "settlement: 'ledger' rethrows the recovered-identity refusal",
      /Identity recovered/.test((error as Error)?.message ?? ''),
      String(error),
    );
    check('exactly one transaction was attempted (no L1 fallback)', cap.sent.length === 1, `${cap.sent.length} sent`);
  }

  // --- No wallet: send({chain}) on all three routing paths. ---
  {
    const ADDRESS = 'TLyqzVGLV1srkB7dToTAEqgDSfPtXRJZYH';
    let cap = capture();
    let transfer: any;
    try {
      transfer = await makeClient().send({chain: 'niles', to: RECIPIENT_IDENTITY, amount: '1'});
    } finally {
      cap.restore();
    }
    check('chain-only send to an identity settles on the ledger', transfer?.settledOn === 'ledger' && cap.sent.length === 1);
    check('chain-only send result carries no wallet', transfer?.wallet === undefined);

    cap = capture({lookup: {status: 200, body: {id: 'W', owner: 'B'}}});
    try {
      transfer = await makeClient().send({chain: 'niles', to: ADDRESS, amount: '1'});
    } finally {
      cap.restore();
    }
    const tx = cap.sent[0]?.$tx;
    check(
      'chain-only send to a Varnir address settles on the ledger',
      transfer?.settledOn === 'ledger' && tx?.$o?.to?.$stream === 'B' && tx?.$o?.to?.wallet === 'W',
    );

    cap = capture();
    try {
      transfer = await makeClient().send({chain: 'niles', to: ADDRESS, amount: '1'});
    } finally {
      cap.restore();
    }
    check(
      'chain-only send to an L1 address takes the L1 path',
      transfer?.settledOn === 'l1' && cap.sent[0]?.$tx?.$entry === 'sign' && transfer?.wallet === undefined,
      JSON.stringify(transfer),
    );
    check('chain-only L1 send names the network', cap.sent[0]?.$tx?.$i?.owner?.network === 'TRX-NILE', cap.sent[0]?.$tx?.$i?.owner?.network);
  }

  // --- Neither chain nor wallet / both disagreeing -> VALIDATION. ---
  {
    for (const [label, opts] of [
      ['neither chain nor wallet', {to: RECIPIENT_IDENTITY, amount: '1'}],
      ['chain and wallet disagree', {chain: 'sep', wallet: WALLET, to: RECIPIENT_IDENTITY, amount: '1'}],
    ] as const) {
      const cap = capture();
      let error: any;
      try {
        await makeClient().send(opts as any);
      } catch (e) {
        error = e;
      } finally {
        cap.restore();
      }
      check(`${label} -> VALIDATION`, error?.code === 'VALIDATION' && /chain/.test(error?.message) && /wallet/.test(error?.message), String(error));
      check(`${label} -> nothing sent`, cap.sent.length === 0);
    }
    const cap = capture();
    let transfer: any;
    try {
      transfer = await makeClient().send({chain: 'niles', wallet: WALLET, to: RECIPIENT_IDENTITY, amount: '1'});
    } finally {
      cap.restore();
    }
    check('chain and wallet agreeing is accepted and echoes the wallet', transfer?.wallet === WALLET);
  }

  if (failed) {
    console.error(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll send-routing checks passed');
}

void main();
