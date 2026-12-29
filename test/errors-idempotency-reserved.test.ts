/**
 * The three money-path hardening features implemented against core-contract.md:
 *   1. Error taxonomy    (section 6) - stable `code` per rejection message.
 *   2. Idempotency       (section 7) - a fixed expiry/salt reproduces the same
 *                                      signed bytes on a retry.
 *   3. Reserved/available            - advisory phantom-order guard on send and
 *                                      order creation.
 *
 * Plain assertions run by tsx, same shape as the rest of this package's tests
 * (no framework to hang a jest config off). Exits non-zero on the first
 * failure so `npm test` fails the task.
 */
import {
  VarnirClient,
  VarnirError,
  classifyRejectionMessage,
  LedgerRejection,
  sendToAnyNode,
  type VarnirErrorCode,
  type OrderBookEntry,
  type VarnirWallet,
} from '../src/index';

let failed = 0;
function check(behaviour: string, ok: boolean, detail?: string) {
  if (ok) console.log(`✔️  PASS  ${behaviour}`);
  else {
    failed++;
    console.error(`❌ FAIL  ${behaviour}${detail ? ` - ${detail}` : ''}`);
  }
}

// Explicit secp256k1. Two checks below assert byte-identical SIGNATURES on a
// replay (same expireAt / same salt -> same $sigs / same order sig), which is
// the deterministic-signature half of Varnir's idempotency story and holds
// only for secp256k1 (RFC 6979 deterministic ECDSA). generateKey() now
// defaults to post-quantum Falcon-512, whose signatures are randomised, so a
// PQ key would fail those two assertions - not because idempotency is broken
// (the byte-identical $tx via a fixed expireAt is what the ledger dedupes on,
// asserted separately) but because the signature bytes themselves are not
// reproducible. See the PQ non-determinism note in the branch report.
const key = VarnirClient.generateKey('secp256k1');
const identity = VarnirClient.computeIdentity(key.publicKeyHex);
const OTHER = 'e'.repeat(64);
const REGISTRY = 'r'.repeat(64);
const SEP_TOKEN = 'c'.repeat(40);

function makeClient(opts?: {strictReservedGuard?: boolean}) {
  return new VarnirClient({
    network: 'testnet',
    identity,
    privateKeyHex: key.privateKeyHex,
    endpoints: {gateways: ['http://g.invalid'], ledgerNodes: ['http://node.invalid'], tokenRegistryStream: REGISTRY},
    strictReservedGuard: opts?.strictReservedGuard,
  });
}

/**
 * A routing fetch stub. Answers, by URL/method:
 *  - GET .../orders                     -> `book` (or throws if `ordersThrow`)
 *  - GET .../console/stream/<REGISTRY>  -> `registry`
 *  - GET .../console/stream/<identity>  -> `identityDoc`
 *  - GET .../console/stream/<other id>  -> whatever `streams[id]` holds (proposals)
 *  - POST (body carries $tx)            -> captured; response from `postResponder` or a fresh $umid
 */
function mockFetch(cfg: {
  book?: unknown[];
  ordersThrow?: boolean;
  registry?: unknown;
  identityDoc?: unknown;
  streams?: Record<string, unknown>;
  postResponder?: (tx: any, callIndex: number) => unknown;
}): {sent: any[]; restore: () => void} {
  const sent: any[] = [];
  const original = globalThis.fetch;
  const asResp = (obj: unknown) => {
    const text = JSON.stringify(obj);
    return {ok: true, status: 200, text: async () => text, json: async () => JSON.parse(text)};
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: {body?: string}) => {
    const url = String(input);
    if (init?.body !== undefined && String(init.body).includes('$tx')) {
      const tx = JSON.parse(String(init.body));
      sent.push(tx);
      const body = cfg.postResponder?.(tx, sent.length) ?? {$umid: 'umid-' + sent.length, $summary: {commit: 1}};
      return {ok: true, status: 200, json: async () => body} as unknown as Response;
    }
    if (url.includes('/orders')) {
      if (cfg.ordersThrow) throw new Error('gateway down (simulated)');
      return asResp(cfg.book ?? []) as unknown as Response;
    }
    if (url.includes(REGISTRY)) return asResp(cfg.registry ?? {tokens: {}}) as unknown as Response;
    if (url.includes(identity)) return asResp(cfg.identityDoc ?? {layer2: {}}) as unknown as Response;
    for (const [id, doc] of Object.entries(cfg.streams ?? {})) {
      if (url.includes(id)) return asResp(doc) as unknown as Response;
    }
    return asResp({notFound: true}) as unknown as Response;
  }) as unknown as typeof fetch;
  return {sent, restore: () => { globalThis.fetch = original; }};
}

function ownOrder(give: {network: string; token: string; amount: string}, maker = identity): OrderBookEntry {
  return {
    order: {
      maker,
      give,
      want: {network: 'TRX-NILE', token: '#native', amount: '1'},
      expire: Date.now() + 60_000,
      salt: 'aa',
      domain: {namespace: 'testnet', contract: 'swap'},
    },
    orderHash: `h-${maker}-${give.network}-${give.token}-${give.amount}`,
    receivedAt: Date.now(),
    sig: 'sig',
  };
}

const WALLET: VarnirWallet = {id: 'w1', address: '0xabc', chain: 'sep', symbol: 'ETH', keyMethod: 'standard'};

async function main() {
  // =====================================================================
  // 1. ERROR TAXONOMY (core-contract.md section 6)
  // =====================================================================
  const cases: Array<[string, VarnirErrorCode]> = [
    // INSUFFICIENT_BALANCE
    ['Vote Failure - "Part-Balance to low : 0 < 1500000"', 'INSUFFICIENT_BALANCE'],
    ['Maker balance too low: 5 < 10', 'INSUFFICIENT_BALANCE'],
    ['Party A balance too low: 1 < 2', 'INSUFFICIENT_BALANCE'],
    // NOT_OWNER
    ['Stake Permission Error - Read Only 9000', 'NOT_OWNER'],
    ['Incorrect Signing Key', 'NOT_OWNER'],
    ['AFX Missing', 'NOT_OWNER'],
    ['Maker key is read-only and cannot swap', 'NOT_OWNER'],
    ['No Owner Found', 'NOT_OWNER'],
    ['No Contract Authority', 'NOT_OWNER'],
    // ALREADY_SETTLED
    ['Order already filled or cancelled', 'ALREADY_SETTLED'],
    ['Order already fully filled or cancelled', 'ALREADY_SETTLED'],
    ['Approved Already', 'ALREADY_SETTLED'],
    ['Already Signed', 'ALREADY_SETTLED'],
    ['This order has already settled.', 'ALREADY_SETTLED'],
    // onboard idempotent (documented deviation from section 6)
    ['Deterministic Stream Name Exists', 'ALREADY_SETTLED'],
    // EXPIRED
    ['Order has expired', 'EXPIRED'],
    ['Order A has expired', 'EXPIRED'],
    // TREASURY_GATED
    ['Approval Mismatched', 'TREASURY_GATED'],
    ['Cannot verify your own proposal', 'TREASURY_GATED'],
    ['A verifier key cannot raise transfers', 'TREASURY_GATED'],
    // NOT_FOUND
    ['Unknown token 0xabc on TRX-NILE network', 'NOT_FOUND'],
    ['<id> is not a treasury proposal on this network.', 'NOT_FOUND'],
    // VALIDATION
    ['give amount must be a decimal integer in smallest units', 'VALIDATION'],
    ['owner is missing $stream/network/amount', 'VALIDATION'],
    // CONTRACT_REJECTED (fallback)
    ["Orders do not cross: the incoming taker's bid is below the resting maker's ask", 'CONTRACT_REJECTED'],
    ['Wallet Signing Locked', 'CONTRACT_REJECTED'],
  ];
  for (const [message, expected] of cases) {
    const got = classifyRejectionMessage(message);
    check(`classifies ${expected}: "${message.slice(0, 40)}"`, got === expected, `got ${got}`);
  }

  // A treasury-vs-terminal disambiguation the spec pins (section 10.4):
  // "Approved Already" is ALREADY_SETTLED, "Approval Mismatched" is TREASURY_GATED.
  check(
    'disambiguates "Approved Already" vs "Approval Mismatched"',
    classifyRejectionMessage('Approved Already') === 'ALREADY_SETTLED' &&
      classifyRejectionMessage('Approval Mismatched') === 'TREASURY_GATED',
  );

  // LedgerRejection carries the code, preserves the message verbatim, and stays
  // catch-compatible with every existing shape.
  {
    const msg = 'Vote Failure - "Part-Balance to low : 0 < 1500000"';
    const e = new LedgerRejection(msg);
    check('LedgerRejection carries the classified code', e.code === 'INSUFFICIENT_BALANCE', e.code);
    check('LedgerRejection preserves .message verbatim', e.message === msg);
    check('LedgerRejection is a VarnirError', e instanceof VarnirError);
    check('LedgerRejection is still an Error', e instanceof Error);
    check('LedgerRejection is still a LedgerRejection', e instanceof LedgerRejection);
    check('a non-NODE error is not blindly retryable', e.retryable === false);
  }

  // Only NODE_UNREACHABLE is blindly retryable.
  {
    const e = new VarnirError('NODE_UNREACHABLE', 'nothing answered');
    check('NODE_UNREACHABLE is retryable', e.retryable === true);
    for (const c of ['INSUFFICIENT_BALANCE', 'ALREADY_SETTLED', 'EXPIRED', 'VALIDATION', 'CONTRACT_REJECTED'] as VarnirErrorCode[]) {
      check(`${c} is not retryable`, new VarnirError(c, 'x').retryable === false);
    }
  }

  // sendToAnyNode throws NODE_UNREACHABLE (a VarnirError) when no node answers.
  {
    const original = globalThis.fetch;
    globalThis.fetch = (async () => { throw new Error('ECONNREFUSED'); }) as typeof fetch;
    let e: unknown;
    try {
      await sendToAnyNode(['http://node.invalid'], {});
    } catch (err) {
      e = err;
    } finally {
      globalThis.fetch = original;
    }
    check('an unreachable node throws NODE_UNREACHABLE', e instanceof VarnirError && e.code === 'NODE_UNREACHABLE', String(e));
    check('and it is not retryable: the node may have committed it', e instanceof VarnirError && e.retryable === false);
  }

  // A ledger rejection from sendToAnyNode is a coded LedgerRejection.
  {
    const original = globalThis.fetch;
    globalThis.fetch = (async () =>
      ({ok: true, status: 200, json: async () => ({$summary: {commit: 0, errors: ['Order already filled or cancelled']}})})) as unknown as typeof fetch;
    let e: unknown;
    try {
      await sendToAnyNode(['http://node.invalid'], {});
    } catch (err) {
      e = err;
    } finally {
      globalThis.fetch = original;
    }
    check('a contract rejection is a coded LedgerRejection', e instanceof LedgerRejection && e.code === 'ALREADY_SETTLED', String(e));
  }

  // =====================================================================
  // 2. IDEMPOTENCY (core-contract.md section 7)
  // =====================================================================

  // A treasury-gated send is a SUCCESS (returns a proposal), NOT an error - it
  // must not be folded into the taxonomy (section 6.1).
  {
    const PROPOSAL = 'p'.repeat(64);
    const {restore} = mockFetch({
      book: [],
      postResponder: () => ({$umid: 'u-prop', $summary: {commit: 1}, $streams: {new: [{id: PROPOSAL}]}}),
      streams: {
        [PROPOSAL]: {
          requiresTreasury: true,
          umid: 'u-prop',
          request: {network: 'SEP', token: '#native', amount: '1000', to: '0x000000000000000000000000000000000000dead'},
          approved: null,
        },
      },
    });
    let transfer;
    let threw = '';
    try {
      transfer = await makeClient().send({wallet: WALLET, to: '0x000000000000000000000000000000000000dead', amount: '0.000000000000001'});
    } catch (err) {
      threw = err instanceof Error ? err.message : String(err);
    } finally {
      restore();
    }
    check('a treasury-gated send does not throw', threw === '', threw);
    check('a treasury-gated send returns a proposal (checked outcome, not an error)', !!transfer?.proposal, JSON.stringify(transfer));
  }

  // Same expireAt handle -> byte-identical signed $tx and signature -> same umid.
  {
    const E = 1893456000000; // fixed absolute expiry
    const capture = async () => {
      const {sent, restore} = mockFetch({book: []});
      try {
        await makeClient().send({wallet: WALLET, to: '0x000000000000000000000000000000000000dead', amount: '0.001', expireAt: E});
      } finally {
        restore();
      }
      return sent[0];
    };
    const a = await capture();
    const b = await capture();
    check('a fixed expireAt is stamped into $expire', a?.$tx?.$expire === E, a?.$tx?.$expire);
    check('same expireAt -> byte-identical $tx', JSON.stringify(a?.$tx) === JSON.stringify(b?.$tx));
    check('same expireAt -> identical signature (same umid, ledger dedupes)', a?.$sigs?.[identity] === b?.$sigs?.[identity]);
  }

  // Default (no handle) stamps a fresh time-based expiry, unchanged behaviour.
  {
    const {sent, restore} = mockFetch({book: []});
    const before = Date.now();
    try {
      await makeClient().send({wallet: WALLET, to: '0x000000000000000000000000000000000000dead', amount: '0.001'});
    } finally {
      restore();
    }
    const exp = sent[0]?.$tx?.$expire;
    check('default send stamps a future time-based expiry', typeof exp === 'number' && exp >= before && exp <= Date.now() + 5 * 60 * 1000, String(exp));
    check('default expiry is not the fixed idempotency value', exp !== 1893456000000);
  }

  // A malformed expireAt is refused up front as VALIDATION.
  {
    const {sent, restore} = mockFetch({book: []});
    let e: unknown;
    try {
      await makeClient().send({wallet: WALLET, to: '0x000000000000000000000000000000000000dead', amount: '0.001', expireAt: -1});
    } catch (err) {
      e = err;
    } finally {
      restore();
    }
    check('a malformed expireAt is a VALIDATION error', e instanceof VarnirError && e.code === 'VALIDATION', String(e));
    check('and nothing was sent for it', sent.length === 0);
  }

  // createOrder: same salt (with identical legs) -> same orderHash; default -> different.
  {
    const orderOpts = {
      give: {chain: 'niles' as const, amount: '1'},
      want: {chain: 'sep' as const, amount: '2'},
      expireMs: 1893456000000,
    };
    const {restore} = mockFetch({book: []});
    let o1, o2, d1, d2;
    try {
      o1 = await makeClient().createOrder({...orderOpts, salt: 'deadbeef'});
      o2 = await makeClient().createOrder({...orderOpts, salt: 'deadbeef'});
      d1 = await makeClient().createOrder(orderOpts);
      d2 = await makeClient().createOrder(orderOpts);
    } finally {
      restore();
    }
    check('same salt -> same orderHash', o1!.orderHash === o2!.orderHash, `${o1!.orderHash} vs ${o2!.orderHash}`);
    check('same salt -> same signature', o1!.sig === o2!.sig);
    check('default salt -> different orderHash each call', d1!.orderHash !== d2!.orderHash);
  }

  // =====================================================================
  // 3. RESERVED / AVAILABLE (advisory phantom-order guard)
  // =====================================================================

  // getBalances computes reserved/available per partition, exact BigInt, from
  // this identity's OWN open orders only.
  {
    const identityDoc = {
      layer2: {
        SEP: {'#native': {balance: '1000000000000000000'}, [SEP_TOKEN]: {balance: '5000000'}},
        'TRX-NILE': {'#native': {balance: '9000000'}},
      },
    };
    const book = [
      ownOrder({network: 'SEP', token: '#native', amount: '400000000000000000'}),
      ownOrder({network: 'SEP', token: '#native', amount: '100000000000000000'}),
      ownOrder({network: 'SEP', token: '#native', amount: '999999999999999999'}, OTHER), // not ours - ignored
      ownOrder({network: 'TRX-NILE', token: '#native', amount: '2000000'}),
    ];
    const {restore} = mockFetch({
      book,
      identityDoc,
      registry: {tokens: {SEP: {[SEP_TOKEN]: {symbol: 'USDC', decimals: 6, enabled: true}}}},
    });
    let balances;
    try {
      balances = await makeClient().getBalances();
    } finally {
      restore();
    }
    const sepNative = balances!.find((b) => b.chain === 'sep' && b.token === null);
    const sepToken = balances!.find((b) => b.token === SEP_TOKEN);
    const trxNative = balances!.find((b) => b.chain === 'niles' && b.token === null);
    check('SEP native reserved sums only this identity\'s own orders', sepNative?.reserved === '500000000000000000', sepNative?.reserved);
    check('SEP native available = total - reserved', sepNative?.available === '500000000000000000', sepNative?.available);
    check('a token partition with no orders reserves nothing', sepToken?.reserved === '0', sepToken?.reserved);
    check('that token\'s available equals its raw', sepToken?.available === '5000000', sepToken?.available);
    check('TRX-NILE native reserved is its own partition sum', trxNative?.reserved === '2000000', trxNative?.reserved);
    check('TRX-NILE native available = total - reserved', trxNative?.available === '7000000', trxNative?.available);
    check('reserved is marked known when the book was read', sepNative?.reservedKnown === true);
  }

  // getBalances degrades best-effort when the open-orders fetch fails: raw is
  // exact, reserved falls back to 0/unknown, available = raw.
  {
    const {restore} = mockFetch({
      ordersThrow: true,
      identityDoc: {layer2: {'TRX-NILE': {'#native': {balance: '9000000'}}}},
      registry: {tokens: {}},
    });
    let balances;
    try {
      balances = await makeClient().getBalances();
    } finally {
      restore();
    }
    const trx = balances!.find((b) => b.chain === 'niles' && b.token === null);
    check('a failed book fetch leaves raw exact', trx?.raw === '9000000', trx?.raw);
    check('and reserved defaults to 0', trx?.reserved === '0', trx?.reserved);
    check('and available falls back to raw', trx?.available === '9000000', trx?.available);
    check('and reservedKnown is false', trx?.reservedKnown === false);
  }

  // createOrder rejects a give that exceeds available (would strand an own order).
  {
    const {sent, restore} = mockFetch({
      book: [ownOrder({network: 'TRX-NILE', token: '#native', amount: '900000'})], // reserves 0.9 TRX
      identityDoc: {layer2: {'TRX-NILE': {'#native': {balance: '1000000'}}}}, // total 1 TRX -> available 0.1 TRX
    });
    let e: unknown;
    try {
      await makeClient().createOrder({
        give: {chain: 'niles', amount: '0.2'}, // 200000 raw > 100000 available
        want: {chain: 'sep', amount: '1'},
        expireMs: 1893456000000,
      });
    } catch (err) {
      e = err;
    } finally {
      restore();
    }
    check('createOrder over available throws INSUFFICIENT_BALANCE', e instanceof VarnirError && e.code === 'INSUFFICIENT_BALANCE', String(e));
    check('the message names the committed reserve', e instanceof Error && e.message.includes('committed to your own open resting orders'), e instanceof Error ? e.message : '');
    check('nothing was sent for it', sent.length === 0);
  }

  // send rejects a withdrawal that exceeds available.
  {
    const {sent, restore} = mockFetch({
      book: [ownOrder({network: 'SEP', token: '#native', amount: '900000000000000000'})], // 0.9 SEP reserved
      identityDoc: {layer2: {SEP: {'#native': {balance: '1000000000000000000'}}}}, // 1 SEP total -> 0.1 available
    });
    let e: unknown;
    try {
      await makeClient().send({wallet: WALLET, to: '0x000000000000000000000000000000000000dead', amount: '0.2'}); // > 0.1 available
    } catch (err) {
      e = err;
    } finally {
      restore();
    }
    check('send over available throws INSUFFICIENT_BALANCE', e instanceof VarnirError && e.code === 'INSUFFICIENT_BALANCE', String(e));
    check('nothing was sent for it', sent.length === 0);
  }

  // BEST-EFFORT: a within-total send with an own reserve still succeeds when it
  // is within available (guard does not over-block).
  {
    const {sent, restore} = mockFetch({
      book: [ownOrder({network: 'SEP', token: '#native', amount: '500000000000000000'})], // 0.5 SEP reserved
      identityDoc: {layer2: {SEP: {'#native': {balance: '1000000000000000000'}}}}, // 1 SEP -> 0.5 available
    });
    let transfer;
    let threw = '';
    try {
      transfer = await makeClient().send({wallet: WALLET, to: '0x000000000000000000000000000000000000dead', amount: '0.3'}); // within 0.5 available
    } catch (err) {
      threw = err instanceof Error ? err.message : String(err);
    } finally {
      restore();
    }
    check('a send within available proceeds', threw === '' && !!transfer?.umid, threw || JSON.stringify(transfer));
  }

  // BEST-EFFORT: when the open-orders fetch FAILS, the send proceeds (fund
  // safety is the contract's job) rather than hard-blocking.
  {
    const {sent, restore} = mockFetch({
      ordersThrow: true,
      identityDoc: {layer2: {SEP: {'#native': {balance: '1000000000000000000'}}}},
    });
    let transfer;
    let threw = '';
    try {
      transfer = await makeClient().send({wallet: WALLET, to: '0x000000000000000000000000000000000000dead', amount: '0.2'});
    } catch (err) {
      threw = err instanceof Error ? err.message : String(err);
    } finally {
      restore();
    }
    check('a flaky book fetch does NOT block the send (advisory, best-effort)', threw === '' && !!transfer?.umid, threw);
    check('and the send actually went out', sent.length === 1, `${sent.length} sent`);
  }

  // STRICT MODE: opt-in strictReservedGuard turns a failed book fetch into a
  // hard error instead of proceeding.
  {
    const {sent, restore} = mockFetch({ordersThrow: true, identityDoc: {layer2: {}}});
    let e: unknown;
    try {
      await makeClient({strictReservedGuard: true}).send({wallet: WALLET, to: '0x000000000000000000000000000000000000dead', amount: '0.2'});
    } catch (err) {
      e = err;
    } finally {
      restore();
    }
    check('strictReservedGuard fails closed on a book-fetch failure', e instanceof VarnirError && e.code === 'NODE_UNREACHABLE', String(e));
    check('and nothing was sent for it', sent.length === 0);
  }

  if (failed) {
    console.error(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll error/idempotency/reserved checks passed');
}

void main();
