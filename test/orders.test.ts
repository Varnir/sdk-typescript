/**
 * fillOrder's `minReceive` taker-limit field, and marketOrder's book
 * selection / slippage math / partial-fill / no-liquidity behaviour.
 *
 * Plain assertions run by tsx, same shape as the rest of this package's tests
 * (no framework to hang a jest config off). Exits non-zero on the first
 * failure so `pnpm test` fails the task.
 *
 * marketOrder never touches the token registry in these tests (every leg is
 * a chain's native asset), so the fetch stub only needs to answer GET /orders
 * and the POST that carries a signed $tx - no registry branch to fake.
 */
import {LedgerRejection} from '../src/send-to-any-node';
import {VarnirClient, type OrderBookEntry, type SignedOrder} from '../src/varnir-client';

let failed = 0;
function check(behaviour: string, ok: boolean, detail?: string) {
  if (ok) console.log(`✔️  PASS  ${behaviour}`);
  else {
    failed++;
    console.error(`❌ FAIL  ${behaviour}${detail ? ` - ${detail}` : ''}`);
  }
}

const taker = VarnirClient.generateKey();
const takerIdentity = VarnirClient.computeIdentity(taker.publicKeyHex);
const MAKER = 'a'.repeat(64);
const MAKER_2 = 'b'.repeat(64);

/**
 * Stubs global fetch: any GET whose path includes `/orders` answers with
 * `book`; any POST carrying a `$tx` body is captured into `sent` and answered
 * with a fresh $umid. Mirrors ledger-transfer.test.ts's capture() pattern.
 */
function mockFetch(book: unknown[]): {sent: any[]; restore: () => void} {
  const sent: any[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: {body?: string}) => {
    if (init?.body === undefined) {
      if (!String(url).includes('/orders')) {
        throw new Error(`unexpected GET ${url}`);
      }
      const text = JSON.stringify(book);
      return {ok: true, status: 200, text: async () => text, json: async () => book};
    }
    sent.push(JSON.parse(String(init.body)));
    return {ok: true, status: 200, json: async () => ({$umid: 'umid-' + sent.length, $summary: {total: 1, vote: 1, commit: 1}})};
  }) as unknown as typeof fetch;
  return {sent, restore: () => { globalThis.fetch = original; }};
}

/**
 * Like mockFetch, but each POST's ledger response is driven by
 * `postResponder(tx, callIndex)` (1-indexed) instead of always succeeding —
 * so a test can simulate the ledger REJECTING specific fill attempts (e.g.
 * marketOrder's best-ranked candidate having already been consumed) before a
 * later one succeeds. `postResponder` returning `undefined` falls back to a
 * fresh `$umid` success, matching mockFetch's behaviour. Mirrors what
 * `sendToAnyNode` (src/send-to-any-node.ts) treats as a
 * genuine contract rejection: a `$summary.errors` entry with `commit < 1`.
 */
function mockFetchWithPostOutcomes(
  book: unknown[],
  postResponder: (tx: any, callIndex: number) => {$summary?: {vote?: number; commit?: number; errors?: string[]}} | undefined,
): {sent: any[]; restore: () => void} {
  const sent: any[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: {body?: string}) => {
    if (init?.body === undefined) {
      if (!String(url).includes('/orders')) {
        throw new Error(`unexpected GET ${url}`);
      }
      const text = JSON.stringify(book);
      return {ok: true, status: 200, text: async () => text, json: async () => book};
    }
    const tx = JSON.parse(String(init.body));
    sent.push(tx);
    const outcome = postResponder(tx, sent.length);
    const body = outcome ?? {$umid: 'umid-' + sent.length, $summary: {total: 1, vote: 1, commit: 1}};
    return {ok: true, status: 200, json: async () => body};
  }) as unknown as typeof fetch;
  return {sent, restore: () => { globalThis.fetch = original; }};
}

function makerOrder(maker: string, give: {network: string; token: string; amount: string}, want: {network: string; token: string; amount: string}): OrderBookEntry {
  return {
    order: {
      maker,
      give,
      want,
      expire: Date.now() + 60_000,
      salt: 'deadbeef',
      domain: {namespace: 'testnet', contract: 'swap'},
    },
    orderHash: `hash-${maker}-${give.amount}-${want.amount}`,
    receivedAt: Date.now(),
    sig: `sig-${maker}`,
  };
}

async function main() {
  const client = new VarnirClient({network: 'testnet', identity: takerIdentity, privateKeyHex: taker.privateKeyHex});

  // ---------------------------------------------------------------------
  // fillOrder's minReceive
  // ---------------------------------------------------------------------
  const restingSigned: SignedOrder = {
    order: {
      maker: MAKER,
      give: {network: 'SEP', token: '#native', amount: '1000000000000000000'},
      want: {network: 'TRX-NILE', token: '#native', amount: '5000000'},
      expire: Date.now() + 60_000,
      salt: 'salt',
      domain: {namespace: 'testnet', contract: 'swap'},
    },
    sig: 'maker-sig',
    orderHash: 'maker-order-hash',
  };

  {
    const {sent, restore} = mockFetch([]);
    let umid = '';
    try {
      umid = (await client.fillOrder(restingSigned, {minReceive: '900000000000000000'})).umid;
    } finally {
      restore();
    }
    const tx = sent[0]?.$tx;
    check('a fill with minReceive still uses the fill entry', tx?.$entry === 'fill', tx?.$entry);
    check('minReceive rides in $i.taker', tx?.$i?.taker?.minReceive === '900000000000000000', tx?.$i?.taker?.minReceive);
    check('the fill amount is unaffected', tx?.$i?.taker?.amount === '5000000', tx?.$i?.taker?.amount);
    check('it returns the ledger transaction id', umid.startsWith('umid-'));
  }

  {
    // Backward compatibility: omitting minReceive must not add the key at all.
    const {sent, restore} = mockFetch([]);
    try {
      await client.fillOrder(restingSigned);
    } finally {
      restore();
    }
    const taker = sent[0]?.$tx?.$i?.taker;
    check('omitting minReceive leaves $i.taker without the key', !('minReceive' in (taker ?? {})), JSON.stringify(taker));
  }

  {
    const {sent, restore} = mockFetch([]);
    let threw = '';
    try {
      await client.fillOrder(restingSigned, {minReceive: 'not-a-number'});
    } catch (error) {
      threw = (error as Error).message;
    } finally {
      restore();
    }
    check('a non-numeric minReceive is refused before signing', threw.includes('decimal integer string'), threw);
    check('nothing was sent for it', sent.length === 0, `${sent.length} sent`);
  }

  {
    const {sent, restore} = mockFetch([]);
    let threw = '';
    try {
      await client.fillOrder(restingSigned, {minReceive: '0'});
    } catch (error) {
      threw = (error as Error).message;
    } finally {
      restore();
    }
    check('a zero minReceive is refused', threw.includes('greater than 0'), threw);
    check('nothing was sent for it', sent.length === 0, `${sent.length} sent`);
  }

  // ---------------------------------------------------------------------
  // marketOrder
  // ---------------------------------------------------------------------

  {
    // Two crossing orders for the same asset pair at different rates; the
    // better-priced one (more SEP per TRX given) must be chosen even though
    // it is NOT first in the book array, and its own `want` (4 TRX) is
    // smaller than the taker's 10 TRX budget, so the rest is reported back
    // as unfilled rather than swept into the worse-priced order.
    const worse = makerOrder(
      MAKER,
      {network: 'SEP', token: '#native', amount: '6000000000000000000'}, // 6 SEP
      {network: 'TRX-NILE', token: '#native', amount: '5000000'}, // for 5 TRX
    );
    const better = makerOrder(
      MAKER_2,
      {network: 'SEP', token: '#native', amount: '8000000000000000000'}, // 8 SEP
      {network: 'TRX-NILE', token: '#native', amount: '4000000'}, // for 4 TRX
    );
    const {sent, restore} = mockFetch([worse, better]);
    let result;
    try {
      result = await client.marketOrder({
        give: {chain: 'niles', amount: '10'}, // 10 TRX raw = 10_000_000
        wantAsset: {network: 'SEP'},
      });
    } finally {
      restore();
    }
    check('it picks the better-priced crossing order', result.fills[0]?.orderHash === better.orderHash, JSON.stringify(result));
    check('it spends exactly that order\'s own want (its full remaining capacity)', result.spentGive === '4000000', result.spentGive);
    check('it receives that order\'s exact give at its own rate', result.receivedWant === '8000000000000000000', result.receivedWant);
    check('it reports the rest of the budget as unfilled rather than sweeping the worse order', result.unfilledGive === '6000000', result.unfilledGive);

    const tx = sent[0]?.$tx;
    check('it fills via a direct fill entry', tx?.$entry === 'fill', tx?.$entry);
    check('the fill amount is the chosen order\'s own want', tx?.$i?.taker?.amount === '4000000', tx?.$i?.taker?.amount);
    // Default slippage 50 bps off the exact 8e18 receipt: 8e18 * 9950/10000.
    check('minReceive is the default-50bps floor under the exact receipt', tx?.$i?.taker?.minReceive === '7960000000000000000', tx?.$i?.taker?.minReceive);
    check('it carries the chosen maker\'s own signature, not a fabricated one', tx?.$o?.maker?.sig === better.sig, tx?.$o?.maker?.sig);
  }

  {
    // A tighter custom slippage bound changes the floor accordingly.
    const only = makerOrder(
      MAKER,
      {network: 'SEP', token: '#native', amount: '2000000000000000000'}, // 2 SEP
      {network: 'TRX-NILE', token: '#native', amount: '1000000'}, // for 1 TRX
    );
    const {sent, restore} = mockFetch([only]);
    try {
      await client.marketOrder({
        give: {chain: 'niles', amount: '1'},
        wantAsset: {network: 'SEP'},
        maxSlippageBps: 100,
      });
    } finally {
      restore();
    }
    // fillGive = 2e18 exactly (full fill); floor = 2e18 * 9900/10000 = 1.98e18.
    check(
      'a custom maxSlippageBps changes the floor',
      sent[0]?.$tx?.$i?.taker?.minReceive === '1980000000000000000',
      sent[0]?.$tx?.$i?.taker?.minReceive,
    );
  }

  {
    // No resting order at all for this asset pair.
    const unrelated = makerOrder(
      MAKER,
      {network: 'tBNB', token: '#native', amount: '1'},
      {network: 'TRX-NILE', token: '#native', amount: '1'},
    );
    const {sent, restore} = mockFetch([unrelated]);
    let threw = '';
    try {
      await client.marketOrder({give: {chain: 'niles', amount: '1'}, wantAsset: {network: 'SEP'}});
    } catch (error) {
      threw = (error as Error).message;
    } finally {
      restore();
    }
    check('no crossing order at all throws a clear "no crossing liquidity" error', threw.includes('No crossing liquidity'), threw);
    check('nothing was sent for it', sent.length === 0, `${sent.length} sent`);
  }

  {
    // A crossing order exists but the book entry carries no maker signature -
    // must be a DISTINCT error from "no crossing liquidity" (see
    // OrderBookEntry's doc comment on why /orders may omit `sig` today).
    const unsigned = makerOrder(
      MAKER,
      {network: 'SEP', token: '#native', amount: '1000000000000000000'},
      {network: 'TRX-NILE', token: '#native', amount: '1000000'},
    );
    delete (unsigned as {sig?: string}).sig;
    const {sent, restore} = mockFetch([unsigned]);
    let threw = '';
    try {
      await client.marketOrder({give: {chain: 'niles', amount: '1'}, wantAsset: {network: 'SEP'}});
    } catch (error) {
      threw = (error as Error).message;
    } finally {
      restore();
    }
    check(
      'a crossing order with no signature throws a distinct, honest error',
      threw.includes('did not include a maker signature') && !threw.includes('No crossing liquidity'),
      threw,
    );
    check('nothing was sent for it', sent.length === 0, `${sent.length} sent`);
  }

  {
    // The only crossing order's rate requires a coarser step than the
    // taker's whole budget, so no dust-free fill is possible.
    const coarse = makerOrder(
      MAKER,
      {network: 'SEP', token: '#native', amount: '1000000000'}, // 1e9
      {network: 'TRX-NILE', token: '#native', amount: '3'}, // gcd(1e9, 3) = 1 -> step = 3
    );
    const {sent, restore} = mockFetch([coarse]);
    let threw = '';
    try {
      await client.marketOrder({give: {chain: 'niles', amount: '0.000002'}, wantAsset: {network: 'SEP'}}); // raw budget = 2 < step 3
    } catch (error) {
      threw = (error as Error).message;
    } finally {
      restore();
    }
    check('a budget too small to divide evenly throws a dust-specific error', threw.includes('fractional-unit dust'), threw);
    check('nothing was sent for it', sent.length === 0, `${sent.length} sent`);
  }

  {
    // A market order never fills its own resting order (self-trade guard).
    const own = makerOrder(
      takerIdentity,
      {network: 'SEP', token: '#native', amount: '1000000000000000000'},
      {network: 'TRX-NILE', token: '#native', amount: '1000000'},
    );
    const {sent, restore} = mockFetch([own]);
    let threw = '';
    try {
      await client.marketOrder({give: {chain: 'niles', amount: '1'}, wantAsset: {network: 'SEP'}});
    } catch (error) {
      threw = (error as Error).message;
    } finally {
      restore();
    }
    check('a self-owned resting order is excluded, so this reports no crossing liquidity', threw.includes('No crossing liquidity'), threw);
    check('nothing was sent for it', sent.length === 0, `${sent.length} sent`);
  }

  {
    // The best-ranked crossing candidate's fillOrder throws a TERMINAL-marker
    // error (the ledger's own "already filled/cancelled/settled" rejection —
    // the book raced us, e.g. another taker or the off-ledger matcher
    // consumed it between our book read and this fill). marketOrder must
    // SKIP it and fall through to the next-best crossing candidate rather
    // than failing the whole call.
    const best = makerOrder(
      MAKER,
      {network: 'SEP', token: '#native', amount: '10000000000000000000'}, // 10 SEP
      {network: 'TRX-NILE', token: '#native', amount: '2000000'}, // for 2 TRX — ranks first (best rate)
    );
    const second = makerOrder(
      MAKER_2,
      {network: 'SEP', token: '#native', amount: '6000000000000000000'}, // 6 SEP
      {network: 'TRX-NILE', token: '#native', amount: '3000000'}, // for 3 TRX — worse rate, ranks second
    );
    const {sent, restore} = mockFetchWithPostOutcomes([best, second], (_tx, callIndex) =>
      callIndex === 1 ? {$summary: {vote: 0, commit: 0, errors: ['Order already filled or cancelled']}} : undefined,
    );
    let result;
    try {
      result = await client.marketOrder({give: {chain: 'niles', amount: '5'}, wantAsset: {network: 'SEP'}});
    } finally {
      restore();
    }
    check('it attempts the best-ranked candidate first', sent[0]?.$tx?.$o?.maker?.$stream === MAKER, JSON.stringify(sent[0]));
    check('the terminal rejection is skipped rather than thrown, so a second attempt is made', sent.length === 2, `${sent.length} sent`);
    check('it falls through to fill the next-best crossing candidate', result.fills[0]?.orderHash === second.orderHash, JSON.stringify(result));
    check("spentGive reflects the second candidate's own full want", result.spentGive === '3000000', result.spentGive);
    check("receivedWant reflects the second candidate's own rate", result.receivedWant === '6000000000000000000', result.receivedWant);
    check('unfilledGive is the remaining untouched budget', result.unfilledGive === '2000000', result.unfilledGive);
  }

  {
    // When EVERY crossing candidate's fillOrder throws a terminal
    // ("already filled/cancelled/settled") error, marketOrder must throw its
    // OWN distinct "book raced us, retry" error — not silently report no
    // liquidity (which would be misleading: liquidity existed, it just lost
    // the race) and not leak the raw ledger rejection text as-is.
    const onlyCandidate = makerOrder(
      MAKER,
      {network: 'SEP', token: '#native', amount: '1000000000000000000'}, // 1 SEP
      {network: 'TRX-NILE', token: '#native', amount: '1000000'}, // for 1 TRX
    );
    const {sent, restore} = mockFetchWithPostOutcomes([onlyCandidate], () => ({
      $summary: {vote: 0, commit: 0, errors: ['This order has already settled.']},
    }));
    let threw = '';
    try {
      await client.marketOrder({give: {chain: 'niles', amount: '1'}, wantAsset: {network: 'SEP'}});
    } catch (error) {
      threw = (error as Error).message;
    } finally {
      restore();
    }
    check('exactly one fill attempt was made (the only candidate)', sent.length === 1, `${sent.length} sent`);
    check(
      'every candidate racing out throws the distinct "book raced us, retry" error',
      /book raced us/i.test(threw) && !threw.includes('No crossing liquidity') && !threw.includes('already settled'),
      threw,
    );
  }

  {
    // The first node took the fill and lost its reply, so the next node's "already filled" may be about OUR fill.
    // Filling the next order would pay twice: marketOrder must stop, with the flagged error.
    const best = makerOrder(
      MAKER,
      {network: 'SEP', token: '#native', amount: '10000000000000000000'},
      {network: 'TRX-NILE', token: '#native', amount: '2000000'},
    );
    const second = makerOrder(
      MAKER_2,
      {network: 'SEP', token: '#native', amount: '6000000000000000000'},
      {network: 'TRX-NILE', token: '#native', amount: '3000000'},
    );
    const {sent, restore} = mockFetchWithPostOutcomes([best, second], (_tx, callIndex) => {
      if (callIndex === 1) throw new TypeError('fetch failed');
      return callIndex === 2 ? {$summary: {vote: 0, commit: 0, errors: ['Order already filled or cancelled']}} : undefined;
    });
    let threw: unknown;
    try {
      await client.marketOrder({give: {chain: 'niles', amount: '5'}, wantAsset: {network: 'SEP'}});
    } catch (error) {
      threw = error;
    } finally {
      restore();
    }
    check('after a lost reply, "already filled" stops the market order: exactly two requests', sent.length === 2, `${sent.length} sent`);
    check('no second order is offered', sent.every((tx) => tx.$tx.$o.maker.$stream === MAKER), JSON.stringify(sent.map((tx) => tx.$tx.$o.maker.$stream)));
    check(
      'the error is the flagged rejection, unchanged',
      threw instanceof LedgerRejection && threw.afterTransportFailure && threw.code === 'ALREADY_SETTLED',
      String(threw),
    );
  }

  if (failed) {
    console.error(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll order checks passed');
}

void main();
