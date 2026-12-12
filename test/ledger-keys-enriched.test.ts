/**
 * `listLedgerKeys` is the single source per the unified-keys design: a
 * direct read of the identity's `:stream` meta authorities joined with its
 * state `restrictions`, on the key hash - not the scanner's
 * `/api/users/:id/ledger-keys` route (Phase 3), which filters the owner out
 * and carries no scopes/policy.
 *
 * This asserts the join itself: every authority is returned (including the
 * stake-100 owner, flagged `isOwner: true`), each key's role is derived from
 * its stake/label, and its scopes/policy come from `restrictions[hash]` -
 * defaulting to `[]`/`null` when there is no restriction entry at all.
 */
import {VarnirClient} from '../src/varnir-client';
import {VarnirError} from '../src/errors';

let failed = 0;
function check(behaviour: string, ok: boolean, detail?: string) {
  if (ok) {
    console.log(`✔️  PASS  ${behaviour}`);
  } else {
    failed++;
    console.error(`❌ FAIL  ${behaviour}${detail ? ` - ${detail}` : ''}`);
  }
}

const IDENTITY = 'a'.repeat(64);

function client() {
  return new VarnirClient({
    network: 'testnet',
    identity: IDENTITY,
    privateKeyHex: '1'.repeat(64),
    endpoints: {ledgerNodes: ['http://node.invalid'], gateways: ['http://g.invalid']},
  });
}

async function main() {
  const original = globalThis.fetch;
  try {
    // meta doc (<id>:stream): authorities incl. the stake-100 owner and an offledger key + a governed proposer
    const meta = {authorities: [
      {public: 'ownerpub', type: 'falcon-512', stake: 100, label: null, hash: 'H_OWNER'},
      {public: 'offpub', type: 'secp256k1', stake: 0, label: 'offledger', umid: 'u1', hash: 'H_OFF'},
      {public: 'proppub', type: 'falcon-512', stake: 0, label: 'secondary', umid: 'u2', hash: 'H_PROP'},
      // Varnir.Keys writes the customer-service "read" role with stake:9000
      // (deliberately high - vote() gates read-only on hasAuthorityStake(9000)),
      // NOT stake:100. Only stake===100 is the genesis owner (Varnir.Keys.ts:37).
      {public: 'readpub', type: 'falcon-512', stake: 9000, label: 'read', hash: 'H_READ'},
      // Legacy authorities: attached before the Phase 1 label scheme, so they
      // carry no label at all and only their stake says what they are.
      {public: 'legacytreasurypub', type: 'secp256k1', stake: 80, hash: 'H_LEGACY_TREASURY'},
      {public: 'legacyreadpub', type: 'secp256k1', stake: 9000, hash: 'H_LEGACY_READ'},
    ]};
    // state doc (<id>): restrictions keyed by the same hash
    const state = {restrictions: {
      H_OFF: {version: 1, scopes: ['invoices:create']},
      H_PROP: {version: 1, policy: {version: 1, coSignOver: '-1', rules: {'SEP:#native': {perTxMax: '5'}}}},
    }};
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      const body = url.endsWith('%3Astream') || url.endsWith(':stream') ? meta : state;
      return new Response(JSON.stringify(body), {status: 200, headers: {'content-type': 'application/json'}});
    }) as typeof fetch;

    const keys = await client().listLedgerKeys();
    check('every authority is returned', keys.length === 6, JSON.stringify(keys));
    check('owner key is surfaced, not filtered', keys.some((k) => k.isOwner && k.stake === 100));
    check('owner role is owner', keys.find((k) => k.stake === 100)!.role === 'owner');
    const readKey = keys.find((k) => k.publicKey === 'readpub')!;
    check(
      'a stake-9000 customer-service "read" key is readonly, NOT owner',
      readKey.role === 'readonly' && readKey.isOwner === false,
      JSON.stringify(readKey),
    );
    const off = keys.find((k) => k.label === 'offledger')!;
    check('offledger role derived', off.role === 'offledger');
    check('offledger carries its scopes', JSON.stringify(off.scopes) === '["invoices:create"]');
    check('offledger has no policy', off.policy === null);
    const prop = keys.find((k) => k.publicKey === 'proppub')!;
    check('governed proposer carries its policy', prop.policy?.rules?.['SEP:#native'].perTxMax === '5');
    check(
      'a key with no restriction entry defaults scopes:[] policy:null',
      JSON.stringify(keys.find((k) => k.stake === 100)!.scopes) === '[]' && keys.find((k) => k.stake === 100)!.policy === null,
    );

    // Stake-band fail-safes for authorities that predate the label scheme.
    // Without these an unlabelled stake-80 key - one that can still co-sign a
    // transfer, since Varnir.CryptoTransfer gates on hasAuthorityStake(80) -
    // is reported as a plain non-signing proposer.
    const legacyTreasury = keys.find((k) => k.publicKey === 'legacytreasurypub')!;
    check(
      'an unlabelled stake-80 key falls back to dual, not proposer',
      legacyTreasury.role === 'dual' && legacyTreasury.label === null && legacyTreasury.isOwner === false,
      JSON.stringify(legacyTreasury),
    );
    const legacyRead = keys.find((k) => k.publicKey === 'legacyreadpub')!;
    check(
      'an unlabelled stake-9000 key falls back to readonly, not proposer',
      legacyRead.role === 'readonly' && legacyRead.label === null && legacyRead.isOwner === false,
      JSON.stringify(legacyRead),
    );

    // A node's not-found/error reply must not read as "this identity has no
    // keys" - gatewayGet hands back a bare plain-text string on that path.
    globalThis.fetch = (async () =>
      new Response('Stream not found', {status: 200, headers: {'content-type': 'text/plain'}})) as typeof fetch;
    let bareStringError: unknown;
    try {
      await client().listLedgerKeys();
    } catch (e) {
      bareStringError = e;
    }
    check(
      'a bare non-JSON gateway body throws instead of returning []',
      bareStringError instanceof VarnirError && bareStringError.code === 'NOT_FOUND',
      String(bareStringError),
    );

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({error: 'node offline'}), {
        status: 200,
        headers: {'content-type': 'application/json'},
      })) as typeof fetch;
    let errorDocError: unknown;
    try {
      await client().listLedgerKeys();
    } catch (e) {
      errorDocError = e;
    }
    check(
      'an {error} gateway body surfaces the node error',
      errorDocError instanceof VarnirError &&
        errorDocError.code === 'NOT_FOUND' &&
        errorDocError.message.includes('node offline'),
      String(errorDocError),
    );
  } finally {
    globalThis.fetch = original;
  }

  if (failed > 0) {
    console.error(`\n${failed} check(s) failed.`);
    process.exit(1);
  } else {
    console.log('\nAll checks passed.');
  }
}

main();
