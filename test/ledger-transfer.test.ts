/**
 * The exact transaction transferOnLedger builds.
 *
 * This is the primitive an exchange settles on - two of these are a swap - so
 * it moves real balances, and the contract validates its SHAPE rather than
 * politely coercing it. Two of those rules are unusual enough to be
 * re-broken by a well-meaning refactor:
 *
 *   - `$i.owner` must carry NO `to`. The contract throws outright if it does
 *     ("to should now be defined as $o"), because the recipient has to be a
 *     stream it can credit rather than a string it would have to trust.
 *   - the recipient goes in `$o`, which is what makes it a credit to another
 *     identity instead of a withdrawal to a chain.
 *
 * Verified live once against the deployed contract: a native leg came back
 * "Part-Balance to low : 0 < 1000" and a USDT leg "0 < 1600000" - which is
 * 1.5 USDT at six decimals plus the 100,000 L2 fee - so the entry, the shape,
 * the signature and the registry decimals all validated and only the balance
 * was missing. These tests keep that true without a network.
 */
import {VarnirClient} from '../src/varnir-client';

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
const RECIPIENT = 'f'.repeat(64);
const NILE_USDT = '9b28202c90af764ffa36279857a6d7cd928bb06c';

/** Captures the transaction posted to the ledger, and answers registry reads. */
function capture(): {sent: any[]; restore: () => void} {
  const sent: any[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: {body?: string}) => {
    const target = String(url);
    // The token registry read getToken performs, so a token transfer can
    // resolve its decimals without a live ledger.
    if (init?.body === undefined || !String(init.body).includes('$tx')) {
      // gatewayGet reads the body as TEXT and parses it itself, so a stub that
      // only offers json() fails with "response.text is not a function" -
      // which reads like a network problem rather than a stub problem.
      const registry = JSON.stringify({
        tokens: {'TRX-NILE': {[NILE_USDT]: {symbol: 'USDT', decimals: 6, enabled: true}}},
      });
      return {
        ok: true,
        status: 200,
        text: async () => registry,
        json: async () => JSON.parse(registry),
      };
    }
    sent.push(JSON.parse(String(init.body)));
    return {ok: true, status: 200, json: async () => ({$umid: 'umid-' + sent.length, $summary: {total: 1, vote: 1, commit: 1}})};
  }) as unknown as typeof globalThis.fetch;
  return {sent, restore: () => { globalThis.fetch = original; }};
}

(async () => {
  const client = new VarnirClient({network: 'testnet', identity, privateKeyHex: own.privateKeyHex});

  {
    const cap = capture();
    let umid = '';
    try {
      umid = (await client.transferOnLedger({to: RECIPIENT, chain: 'niles', amount: '1.5'})).umid;
    } finally {
      cap.restore();
    }
    const tx = cap.sent[0]?.$tx;
    check('a native transfer uses the transfer entry', tx?.$entry === 'transfer', tx?.$entry);
    check('it debits the sender identity', tx?.$i?.owner?.$stream === identity);
    check(
      'it carries NO `to` in $i - the contract rejects the transaction if it does',
      tx?.$i?.owner?.to === undefined,
      JSON.stringify(tx?.$i?.owner),
    );
    check('the recipient is a STREAM in $o, not an address', tx?.$o?.to?.$stream === RECIPIENT);
    check('a native transfer names the native token key', tx?.$i?.owner?.token === '#native');
    check('the amount is raw smallest units, not a decimal', tx?.$i?.owner?.amount === '1500000');
    // $expire is what makes a resubmission of these exact bytes a replay the
    // ledger dedupes, rather than a second spend - so it must be present, in
    // the future, and INSIDE the signed $tx (not tacked on after signing).
    check('it carries a future $expire, inside the signed $tx', typeof tx?.$expire === 'number' && tx.$expire > Date.now());
    // Activeledger 5.13.0: only an entry that writes contract data declares `$data` (contract-data.ts); a transfer reads.
    check('a transfer does not declare a contract-data write ($data)', tx !== undefined && !('$data' in tx), JSON.stringify(tx?.$data));
    check('it is signed by the sending identity', Boolean(cap.sent[0]?.$sigs?.[identity]));
    check('it returns the ledger transaction id', umid.startsWith('umid-'));
  }

  {
    const cap = capture();
    try {
      await client.transferOnLedger({
        to: RECIPIENT, chain: 'niles', token: NILE_USDT, amount: '1.5',
      });
    } finally {
      cap.restore();
    }
    const tx = cap.sent[0]?.$tx;
    check('a token transfer names the contract address as the token key', tx?.$i?.owner?.token === NILE_USDT);
    check(
      'the amount is scaled by the REGISTRY decimals, not the chain native ones',
      tx?.$i?.owner?.amount === '1500000',
      tx?.$i?.owner?.amount,
    );
  }

  {
    // The partition key is the normalised address, so a caller passing the
    // 41-prefixed Tron form or an uppercase one must land in the same
    // partition rather than a second, empty one.
    const cap = capture();
    try {
      await client.transferOnLedger({
        to: RECIPIENT, chain: 'niles', token: `41${NILE_USDT.toUpperCase()}`, amount: '1',
      });
    } finally {
      cap.restore();
    }
    check(
      'a 41-prefixed uppercase token normalises to the same partition key',
      cap.sent[0]?.$tx?.$i?.owner?.token === NILE_USDT,
      cap.sent[0]?.$tx?.$i?.owner?.token,
    );
  }

  {
    // Decimals are the one thing that cannot be guessed: scaling by the wrong
    // power moves the wrong amount of money, silently and in the plausible
    // direction.
    const cap = capture();
    let refused = false;
    try {
      await client.transferOnLedger({
        to: RECIPIENT, chain: 'niles', token: 'a'.repeat(40), amount: '1',
      });
    } catch (error) {
      refused = (error as Error).message.includes('not in the token registry');
    } finally {
      cap.restore();
    }
    check('a token the registry does not describe is refused before signing', refused);
    check('and nothing was sent for it', cap.sent.length === 0, `${cap.sent.length} sent`);
  }

  {
    // A treasury-gated transferOnLedger is a SUCCESS (returns a proposal),
    // NOT an error - it mirrors send()'s own treasury-gated case (see
    // errors-idempotency-reserved.test.ts's identical test for send()).
    // This is the SDK-level proof that transferOnLedger actually calls
    // findProposalAmong: without it, deleting that call would leave every
    // other test in this suite (and every fake-client tool-layer test in
    // the agent server) green while the co-sign trap silently reopened at
    // the SDK layer - the tool tests only prove the TOOL handles a proposal
    // the SDK hands it, not that the SDK still produces one.
    const PROPOSAL = 'p'.repeat(64);
    const original = globalThis.fetch;
    const sent: any[] = [];
    globalThis.fetch = (async (url: string, init?: {body?: string}) => {
      const target = String(url);
      if (init?.body !== undefined && String(init.body).includes('$tx')) {
        sent.push(JSON.parse(String(init.body)));
        return {
          ok: true, status: 200,
          json: async () => ({$umid: 'u-prop', $summary: {commit: 1}, $streams: {new: [{id: PROPOSAL}]}}),
        };
      }
      if (target.includes(PROPOSAL)) {
        const doc = JSON.stringify({
          requiresTreasury: true, umid: 'u-prop',
          request: {network: 'TRX-NILE', token: '#native', amount: '1500000', to: RECIPIENT},
          approved: null,
        });
        return {ok: true, status: 200, text: async () => doc, json: async () => JSON.parse(doc)};
      }
      if (target.includes('/orders')) {
        return {ok: true, status: 200, text: async () => '[]', json: async () => []};
      }
      const empty = JSON.stringify({tokens: {}});
      return {ok: true, status: 200, text: async () => empty, json: async () => JSON.parse(empty)};
    }) as unknown as typeof globalThis.fetch;

    let transfer;
    let threw = '';
    try {
      transfer = await client.transferOnLedger({to: RECIPIENT, chain: 'niles', amount: '1.5'});
    } catch (err) {
      threw = err instanceof Error ? err.message : String(err);
    } finally {
      globalThis.fetch = original;
    }
    check('a treasury-gated transferOnLedger does not throw', threw === '', threw);
    check(
      'a treasury-gated transferOnLedger returns a proposal (checked outcome, not an error)',
      !!transfer?.proposal, JSON.stringify(transfer),
    );
    check('the proposal carries the umid the ledger recorded', transfer?.proposal?.umid === 'u-prop', JSON.stringify(transfer?.proposal));
    check('exactly one transaction was actually sent - the transfer, not a retry', sent.length === 1, `${sent.length} sent`);
  }

  if (failed) {
    console.error(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll ledger-transfer checks passed');
})();
