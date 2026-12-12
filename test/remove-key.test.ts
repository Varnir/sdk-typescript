/**
 * What removeKey actually puts on the wire.
 *
 * The owner-signed counterpart to addKey: Varnir.Keys' remove-branch reads
 * `$i.owner.remove` (the untagged public key) and deletes both the authority
 * and its restrictions slot. A wrong field here silently fails to remove the
 * key rather than throwing.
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

function noContractClient() {
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    sent = JSON.parse(String(init?.body));
    return new Response(
      JSON.stringify({$umid: 'u', $summary: {total: 4, vote: 4, commit: 1}, $streams: {new: [], updated: []}}),
      {status: 200, headers: {'content-type': 'application/json'}},
    );
  }) as typeof fetch;
  return new VarnirClient({
    network: 'testnet', identity: IDENTITY, privateKeyHex: '1'.repeat(64),
    endpoints: {ledgerNodes: ['http://node.invalid'], contracts: {keys: undefined}},
  });
}

async function main() {
  const original = globalThis.fetch;
  try {
    await client().removeKey('bb');
    check('removeKey sends the untagged public as $i.owner.remove', sent.$tx.$i.owner.remove === 'bb');
    check('removeKey attaches no add field', sent.$tx.$i.owner.add === undefined);
    check('removeKey is signed for the identity stream', (sent.$tx.$i.owner as {$stream: string}).$stream === IDENTITY);
    check('removeKey targets the Keys contract', sent.$tx.$contract.startsWith(KEYS_CONTRACT));
    check('the signature is keyed by stream id', typeof sent.$sigs[IDENTITY] === 'string');

    // an unconfigured Keys contract names what to set (mirror addKey's guard)
    let message = '';
    try {
      await noContractClient().removeKey('bb');
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
    }
    check('an unconfigured Keys contract says what to set', message.includes('endpoints.contracts.keys'), message);

    // Removing the identity's OWN stake-100 owner key must be refused here.
    // Varnir.Keys' remove branch only matches `stake !== 100` authorities, so
    // the transaction would resolve having deleted nothing and hand back a
    // real $umid - success for a no-op.
    const ownerPublic = 'owner-public-key';
    const ownerIdentity = VarnirClient.computeIdentity(ownerPublic);
    const ownerClient = new VarnirClient({
      network: 'testnet',
      identity: ownerIdentity,
      privateKeyHex: '1'.repeat(64),
      endpoints: {ledgerNodes: ['http://node.invalid'], contracts: {keys: KEYS_CONTRACT}},
    });
    sent = undefined as unknown as typeof sent;
    let ownerError: unknown;
    try {
      await ownerClient.removeKey(ownerPublic);
    } catch (e) {
      ownerError = e;
    }
    check(
      "removing the identity's own owner key throws instead of no-op succeeding",
      ownerError instanceof VarnirError && ownerError.code === 'VALIDATION',
      String(ownerError),
    );
    check(
      'the owner-key refusal says why',
      ownerError instanceof Error && ownerError.message.includes('owner key'),
      ownerError instanceof Error ? ownerError.message : String(ownerError),
    );
    check('no transaction is submitted for the refused owner-key removal', sent === undefined);

    // ...while any other key on the same identity still goes through.
    await ownerClient.removeKey('some-other-key');
    check('a non-owner key is still removable', sent.$tx.$i.owner.remove === 'some-other-key');
  } finally {
    globalThis.fetch = original;
  }

  if (failed > 0) {
    console.error(`\n${failed} remove-key check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll remove-key checks passed');
}

void main();
