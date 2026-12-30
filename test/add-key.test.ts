/**
 * What addKey actually puts on the wire.
 *
 * These assert the transaction shape rather than a round trip, because the
 * shape IS the security boundary: Varnir.Keys reads `$i.owner` and decides
 * from it whether a key can move money. A wrong field here does not throw,
 * it hands out the wrong authority.
 *
 * The threshold coercion is the subtle one. Varnir.Keys gates the whole write
 * on `if ($i.owner.treasury)`, so a numeric 0 - the natural way to write
 * "approve everything" - is falsy, writes nothing, and leaves the identity
 * ungated. That is the exact opposite of what the call asked for, and it
 * fails silently at provisioning time rather than at the send it was meant
 * to catch.
 */
import {VarnirClient} from '../src/varnir-client';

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
const KEYS_CONTRACT = 'c'.repeat(64);
let sent: {$tx: {$contract: string; $i: {owner: Record<string, unknown>}}; $sigs: Record<string, string>};

function client() {
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    sent = JSON.parse(String(init?.body));
    return new Response(
      JSON.stringify({$umid: 'u', $summary: {total: 4, vote: 4, commit: 1}, $streams: {new: [], updated: []}}),
      {status: 200, headers: {'content-type': 'application/json'}},
    );
  }) as typeof fetch;
  return new VarnirClient({
    network: 'testnet',
    identity: IDENTITY,
    privateKeyHex: '1'.repeat(64),
    endpoints: {ledgerNodes: ['http://node.invalid'], contracts: {keys: KEYS_CONTRACT}},
  });
}

async function main() {
  const original = globalThis.fetch;
  try {
    await client().addKey({publicKeyHex: 'bb', role: 'proposer'});
    check('a proposer key carries no treasury field at all', sent.$tx.$i.owner.treasury === undefined);
    check('a proposer key is not marked read-only', sent.$tx.$i.owner.read === undefined);
    check('the new key travels as $i.owner.add', JSON.stringify(sent.$tx.$i.owner.add) === '{"public":"bb","type":"secp256k1"}');
    check('the identity is the input being signed for', (sent.$tx.$i.owner as {$stream: string}).$stream === IDENTITY);
    check('the signature is keyed by stream id, not by "owner"', typeof sent.$sigs[IDENTITY] === 'string');
    check('it targets the Keys contract', sent.$tx.$contract.startsWith(KEYS_CONTRACT));

    await client().addKey({publicKeyHex: 'bb', role: 'readonly'});
    check('a readonly key sets read', sent.$tx.$i.owner.read === true);

    await client().addKey({publicKeyHex: 'bb', role: 'dual'});
    check('a dual key defaults to approving everything', sent.$tx.$i.owner.treasury === '0');

    // The trap: 0 as a number would be falsy on the contract side.
    await client().addKey({publicKeyHex: 'bb', role: 'dual', approvalThreshold: 0 as unknown as string});
    check('a numeric 0 threshold is coerced to the string "0"', sent.$tx.$i.owner.treasury === '0',
      JSON.stringify(sent.$tx.$i.owner.treasury));

    await client().addKey({publicKeyHex: 'bb', role: 'dual', approvalThreshold: {'TRX-NILE.#native': 0 as unknown as string}});
    check('per-asset thresholds are coerced too',
      JSON.stringify(sent.$tx.$i.owner.treasury) === '{"TRX-NILE.#native":"0"}',
      JSON.stringify(sent.$tx.$i.owner.treasury));

    // Adding the owner's own key REPLACES it (setAuthorities keeps one authority per key), so no role may.
    const ownerKey = client().publicKeyHex as string;
    for (const role of ['proposer', 'dual', 'verifier', 'readonly', 'offledger'] as const) {
      for (const publicKeyHex of [ownerKey, ownerKey.replace(/^0x/, '').toUpperCase()]) {
        sent = undefined as never;
        const refused = await client().addKey({publicKeyHex, role}).then(() => null, (e: {code?: string}) => e);
        check(`the owner's own key is refused as ${role}, and nothing is sent`, refused?.code === 'VALIDATION' && sent === undefined);
      }
    }

    await client().addKey({publicKeyHex: 'bb', role: 'verifier'});
    check('a verifier key asks for verify-only', sent.$tx.$i.owner.verifyOnly === true);
    check('a verifier key still arms approval', sent.$tx.$i.owner.treasury === '0');

    await client().addKey({publicKeyHex: 'bb', role: 'dual'});
    check('a dual key does NOT ask for verify-only', sent.$tx.$i.owner.verifyOnly === undefined,
      JSON.stringify(sent.$tx.$i.owner.verifyOnly));

    // The key the identity was computed from is the owner's, whichever key is signing.
    const founder = new VarnirClient({
      network: 'testnet',
      identity: VarnirClient.computeIdentity(ownerKey),
      privateKeyHex: '2'.repeat(64),
      endpoints: {ledgerNodes: ['http://node.invalid'], contracts: {keys: KEYS_CONTRACT}},
    });
    sent = undefined as never;
    const founderRefused = await founder.addKey({publicKeyHex: ownerKey, role: 'proposer'}).then(() => null, (e: {code?: string}) => e);
    check("the key an identity's ID comes from is refused, whichever key signs", founderRefused?.code === 'VALIDATION' && sent === undefined);

    await client().setApprovalThreshold('-1');
    check('setApprovalThreshold changes the threshold without touching keys',
      sent.$tx.$i.owner.treasury === '-1' && sent.$tx.$i.owner.add === undefined);

    // A spender has no threshold of its own; silently ignoring one would
    // leave the caller believing they had set a limit.
    let threw = false;
    try {
      await client().addKey({publicKeyHex: 'bb', role: 'proposer', approvalThreshold: '5'});
    } catch {
      threw = true;
    }
    check('a threshold on a proposer key is refused, not ignored', threw);

    // Without the contract id there is nothing to call, and the error should
    // name what to set rather than surfacing a ledger-side mystery.
    const noContract = new VarnirClient({
      network: 'testnet', identity: IDENTITY, privateKeyHex: '1'.repeat(64),
      endpoints: {ledgerNodes: ['http://node.invalid'], contracts: {keys: undefined}},
    });
    let message = '';
    try {
      await noContract.addKey({publicKeyHex: 'bb', role: 'proposer'});
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    check('an unconfigured Keys contract says what to set', message.includes('endpoints.contracts.keys'), message);
  } finally {
    globalThis.fetch = original;
  }

  if (failed > 0) {
    console.error(`\n${failed} add-key check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll add-key checks passed');
}

void main();
