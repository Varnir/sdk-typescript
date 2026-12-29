/**
 * cancelOrder's post-commit prune fan-out, and pruneOrder standalone.
 *
 * cancelOrder writes the terminal cancel marker straight to the LEDGER
 * (instant, authoritative - the order can never be filled again from that
 * point on). But a gateway's own in-memory order book only prunes a
 * cancelled/filled order on its periodic sweep (up to
 * ORDER_MARKER_RECHECK_MS, ~30s, in the minigate). So once the ledger
 * write commits, cancelOrder best-effort POSTs `/order/prune` to EVERY
 * configured gateway (Promise.allSettled, same fan-out shape as postOrder) so
 * each gateway's book drops the order immediately instead of lingering.
 *
 * Plain assertions run by tsx, same shape as this package's other tests (see
 * orders.test.ts). Exits non-zero on the first failure so `pnpm test` fails
 * the task.
 */
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {VarnirClient} from '../src/varnir-client';
import {marketOrderHash} from '../src/markets-rules';

let failed = 0;
function check(behaviour: string, ok: boolean, detail?: string) {
  if (ok) console.log(`✔️  PASS  ${behaviour}`);
  else {
    failed++;
    console.error(`❌ FAIL  ${behaviour}${detail ? ` - ${detail}` : ''}`);
  }
}

const maker = VarnirClient.generateKey();
const makerIdentity = VarnirClient.computeIdentity(maker.publicKeyHex);

/**
 * Stubs global fetch, routing by URL: a POST to a bare ledger-node root `/`
 * (what sendToAnyNode posts the signed cancel tx to) answers with a fresh
 * $umid; a POST to `/order/prune` (what pruneOrder fans out to every gateway)
 * is captured into `pruned` and answered ok. `ledgerOutcome`, if given,
 * overrides the ledger response (e.g. to simulate the ledger rejecting the
 * cancel).
 */
function mockFetch(options?: {
  ledgerOutcome?: () => {$umid?: string} | {$summary: {vote: number; commit: number; errors: string[]}};
  pruneOutcome?: (url: string) => {ok: boolean; status?: number};
}): {pruned: {url: string; body: unknown}[]; ledgerCalls: number; restore: () => void} {
  const pruned: {url: string; body: unknown}[] = [];
  let ledgerCalls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: {body?: string}) => {
    const u = String(url);
    if (u.includes('/order/prune')) {
      pruned.push({url: u, body: JSON.parse(String(init?.body))});
      const outcome = options?.pruneOutcome?.(u) ?? {ok: true, status: 200};
      return {
        ok: outcome.ok,
        status: outcome.status ?? (outcome.ok ? 200 : 500),
        text: async () => '{"status":"ok","pruned":true}',
        json: async () => ({status: 'ok', pruned: true}),
      };
    }
    // Ledger node root - the signed cancel tx.
    ledgerCalls++;
    const body = options?.ledgerOutcome?.() ?? {$umid: `umid-${ledgerCalls}`, $summary: {total: 1, vote: 1, commit: 1}};
    return {ok: true, status: 200, json: async () => body};
  }) as unknown as typeof fetch;
  return {pruned, ledgerCalls, restore: () => { globalThis.fetch = original; }};
}

async function main() {
  const client = new VarnirClient({network: 'testnet', identity: makerIdentity, privateKeyHex: maker.privateKeyHex});
  const orderHash = 'a'.repeat(64);

  // -------------------------------------------------------------------
  // cancelOrder fans the prune out to every configured gateway (testnet: 4)
  // -------------------------------------------------------------------
  {
    const {pruned, restore} = mockFetch();
    let umid = '';
    try {
      umid = (await client.cancelOrder(orderHash)).umid;
    } finally {
      restore();
    }
    check('cancelOrder still returns the ledger umid, unchanged', umid.startsWith('umid-'), umid);
    check('it fanned the prune out to every configured gateway', pruned.length === 4, `${pruned.length} calls`);
    check(
      'each prune call carries the cancelled orderHash',
      pruned.every((p) => (p.body as {orderHash?: string}).orderHash === orderHash),
      JSON.stringify(pruned.map((p) => p.body)),
    );
    check(
      'each prune call hits a DISTINCT gateway',
      new Set(pruned.map((p) => p.url)).size === 4,
      JSON.stringify(pruned.map((p) => p.url)),
    );
  }

  // -------------------------------------------------------------------
  // A gateway failure during the prune fan-out does not fail the cancel -
  // the cancel already committed on-ledger; the fan-out is a side effect.
  // -------------------------------------------------------------------
  {
    const {pruned, restore} = mockFetch({
      pruneOutcome: (url) => (url.includes('gate1') ? {ok: false, status: 500} : {ok: true}),
    });
    let umid = '';
    let threw = '';
    try {
      umid = (await client.cancelOrder(orderHash)).umid;
    } catch (error) {
      threw = (error as Error).message;
    } finally {
      restore();
    }
    check('a failing gateway prune does not throw', threw === '', threw);
    check('the cancel still resolves with the ledger umid', umid.startsWith('umid-'), umid);
    check('every gateway was still attempted despite one failing', pruned.length === 4, `${pruned.length} calls`);
  }

  // -------------------------------------------------------------------
  // A prune fan-out that throws entirely (e.g. every gateway unreachable)
  // still does not fail the cancel.
  // -------------------------------------------------------------------
  {
    const original = globalThis.fetch;
    let ledgerCalls = 0;
    globalThis.fetch = (async (url: string) => {
      if (String(url).includes('/order/prune')) {
        throw new Error('network unreachable');
      }
      ledgerCalls++;
      return {ok: true, status: 200, json: async () => ({$umid: `umid-${ledgerCalls}`, $summary: {total: 1, vote: 1, commit: 1}})};
    }) as unknown as typeof fetch;
    let umid = '';
    let threw = '';
    try {
      umid = (await client.cancelOrder(orderHash)).umid;
    } catch (error) {
      threw = (error as Error).message;
    } finally {
      globalThis.fetch = original;
    }
    check('every gateway unreachable during prune still does not fail the cancel', threw === '', threw);
    check('the cancel still resolves with the ledger umid', umid.startsWith('umid-'), umid);
  }

  // -------------------------------------------------------------------
  // pruneOrder standalone: fans out without touching the ledger at all.
  // -------------------------------------------------------------------
  {
    const {pruned, ledgerCalls, restore} = mockFetch();
    try {
      await client.pruneOrder(orderHash);
    } finally {
      restore();
    }
    check('pruneOrder fans out to every gateway on its own', pruned.length === 4, `${pruned.length} calls`);
    check('pruneOrder never touches the ledger', ledgerCalls === 0, `${ledgerCalls} ledger calls`);
  }

  // -------------------------------------------------------------------
  // A prediction-market order's hash is refused: Varnir.Swap's cancel would
  // write its own marker and leave the market order live on Varnir.Markets.
  // An exchange order found in the same book still cancels.
  // -------------------------------------------------------------------
  {
    const V = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../vectors/markets.json'), 'utf8'));
    const marketOrder = V.orders[0].expected.order;
    const marketHash: string = V.orders[0].expected.orderHash;
    // The exchange order's REAL hash, so the lookup finds it and takes the "found, not a market order" path.
    const exchangeOrder = {maker: makerIdentity, give: {network: 'SEP', token: 'native', amount: '1'}, want: {network: 'TRX-NILE', token: 'native', amount: '2'}, expire: 1999999999999, salt: 'aa', domain: {namespace: 'varnir', contract: 'x'}};
    const exchangeHash = marketOrderHash(exchangeOrder as never);
    const book = [
      {order: marketOrder, orderHash: marketHash, receivedAt: 1},
      {order: exchangeOrder, orderHash: exchangeHash, receivedAt: 2},
    ];
    let bookReads = 0;
    const original = globalThis.fetch;
    let ledgerCalls = 0;
    globalThis.fetch = (async (url: string) => {
      const u = String(url);
      if (u.includes('/book/orders')) { bookReads++; return {ok: true, status: 200, text: async () => JSON.stringify(book)}; }
      if (u.includes('/order/prune')) return {ok: true, status: 200, json: async () => ({status: 'ok'})};
      ledgerCalls++;
      return {ok: true, status: 200, json: async () => ({$umid: `umid-${ledgerCalls}`, $summary: {total: 1, vote: 1, commit: 1}})};
    }) as unknown as typeof fetch;
    let code = '';
    let message = '';
    let exchangeUmid = '';
    try {
      try {
        await client.cancelOrder(marketHash);
      } catch (error) {
        code = (error as {code?: string}).code ?? '';
        message = (error as Error).message;
      }
      check('a market order hash is refused with VALIDATION', code === 'VALIDATION', `${code}: ${message}`);
      check('the refusal points to client.markets.cancelOrder', message.includes('client.markets.cancelOrder'), message);
      check('nothing was sent to the ledger for the market order', ledgerCalls === 0, `${ledgerCalls} ledger calls`);
      exchangeUmid = (await client.cancelOrder(exchangeHash)).umid;
    } finally {
      globalThis.fetch = original;
    }
    check('an exchange order found in the same book (not a market order) still cancels', exchangeUmid === 'umid-1', exchangeUmid);
    check('the lookup read the book for both cancels', bookReads === 2, String(bookReads));
  }

  // -------------------------------------------------------------------
  // The lookup never blocks an exchange cancel: an unreadable book, a book
  // that never answers (bounded wait), and {exchangeOrder: true} (no read).
  // -------------------------------------------------------------------
  for (const [label, bookAnswer] of [
    ['an unreadable book (every gateway 503)', async () => ({ok: false, status: 503, text: async () => 'down'})],
    ['a book that never answers', () => new Promise<never>(() => {})],
  ] as const) {
    const original = globalThis.fetch;
    let ledgerCalls = 0;
    globalThis.fetch = (async (url: string) => {
      const u = String(url);
      if (u.includes('/book/orders')) return bookAnswer();
      if (u.includes('/order/prune')) return {ok: true, status: 200, json: async () => ({status: 'ok'})};
      ledgerCalls++;
      return {ok: true, status: 200, json: async () => ({$umid: `umid-${ledgerCalls}`, $summary: {total: 1, vote: 1, commit: 1}})};
    }) as unknown as typeof fetch;
    const started = Date.now();
    let umid = '';
    let threw = '';
    try {
      umid = (await client.cancelOrder('e'.repeat(64))).umid;
    } catch (error) {
      threw = (error as Error).message;
    } finally {
      globalThis.fetch = original;
    }
    check(`${label}: the cancel goes ahead`, threw === '' && umid === 'umid-1', threw || umid);
    check(`${label}: within the bounded wait`, Date.now() - started < 6_000, `${Date.now() - started} ms`);
  }
  {
    const original = globalThis.fetch;
    let bookReads = 0;
    globalThis.fetch = (async (url: string) => {
      const u = String(url);
      if (u.includes('/book/orders')) { bookReads++; return {ok: true, status: 200, text: async () => '[]'}; }
      if (u.includes('/order/prune')) return {ok: true, status: 200, json: async () => ({status: 'ok'})};
      return {ok: true, status: 200, json: async () => ({$umid: 'umid-x', $summary: {total: 1, vote: 1, commit: 1}})};
    }) as unknown as typeof fetch;
    let umid = '';
    try {
      umid = (await client.cancelOrder('e'.repeat(64), {exchangeOrder: true})).umid;
    } finally {
      globalThis.fetch = original;
    }
    check('{exchangeOrder: true} cancels without reading the book', umid === 'umid-x' && bookReads === 0, `${umid} ${bookReads}`);
  }

  // -------------------------------------------------------------------
  // cancelOrder carries the signed order as $i.maker.order (Varnir.Swap 1.0.164 records its expire so the marker
  // can be pruned); a hash-only cancel sends no order field; an order that does not hash to orderHash is refused.
  // -------------------------------------------------------------------
  {
    const order = {maker: makerIdentity, give: {network: 'SEP', amount: '1'}, want: {network: 'TRX', amount: '2'}, expire: 1_800_000_000_000, salt: 'ab', domain: {namespace: 'varnir', contract: 'swap'}};
    const hash = createHash('sha256').update(JSON.stringify(order)).digest('hex');
    const sent: {$tx?: {$i?: {maker?: Record<string, unknown>}}}[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: {body?: string}) => {
      if (String(url).includes('/order/prune')) return {ok: true, status: 200, json: async () => ({status: 'ok'})};
      sent.push(JSON.parse(String(init?.body)));
      return {ok: true, status: 200, json: async () => ({$umid: 'umid-o', $summary: {total: 1, vote: 1, commit: 1}})};
    }) as unknown as typeof fetch;
    let threw = '';
    try {
      await client.cancelOrder(hash, {exchangeOrder: true, order});
      await client.cancelOrder(hash, {exchangeOrder: true});
      try {
        await client.cancelOrder('f'.repeat(64), {exchangeOrder: true, order});
      } catch (error) {
        threw = (error as Error).message;
      }
    } finally {
      globalThis.fetch = original;
    }
    const withOrder = sent[0]?.$tx?.$i?.maker;
    const hashOnly = sent[1]?.$tx?.$i?.maker;
    check('cancel with the order sends it as $i.maker.order, unchanged', JSON.stringify(withOrder?.order) === JSON.stringify(order) && withOrder?.orderHash === hash, JSON.stringify(withOrder));
    check('a hash-only cancel sends no order field', !!hashOnly && !('order' in hashOnly) && hashOnly.orderHash === hash, JSON.stringify(hashOnly));
    check('an order that does not hash to orderHash is refused before anything is sent', /does not hash/.test(threw) && sent.length === 2, `${threw} sent=${sent.length}`);
  }

  if (failed) {
    console.error(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll cancelOrder/pruneOrder checks passed');
}

void main();
