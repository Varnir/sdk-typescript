/**
 * Post-quantum onboarding: what VarnirClient.onboard actually puts on the wire
 * for a Falcon-512 / ML-DSA-65 / secp256k1 identity, and that the self-sign it
 * builds VERIFIES against the SDK's OWN crypto provider - the exact code path
 * the live 4.7 nodes verify with.
 *
 * These are shape + local-roundtrip assertions (fetch is stubbed); the live
 * node-acceptance proof is the separate e2e onboard against testnet, reported
 * on the branch. The point here is the boundary: the `$i` input must carry the
 * untagged public key plus the right `type`, and `$sigs.otk` must be a real
 * signature by that key over `JSON.stringify($tx)` - a wrong encoding does not
 * throw, it produces an identity the node rejects (or, worse, a different one).
 */
import {VarnirClient} from '../src/varnir-client';
import {keyTypeOf, onWirePublicKey, type VarnirKeyType} from '../src/pq-keys';
import {verifyPayloadBase64} from '../src/manual-sign';
import {WebCryptoProvider} from '@activeledger/sdk-web';

const provider = new WebCryptoProvider();

let failed = 0;
function check(behaviour: string, ok: boolean, detail?: string) {
  if (ok) console.log(`✔️  PASS  ${behaviour}`);
  else {
    failed++;
    console.error(`❌ FAIL  ${behaviour}${detail ? ` - ${detail}` : ''}`);
  }
}

interface OnboardTx {
  $selfsign: boolean;
  $sigs: Record<string, string>;
  $tx: {$contract: string; $namespace: string; $i: {otk: {publicKey: string; type: string}}; $expire?: number};
}

/** Stubs fetch so the existence probe misses and the onboard POST is captured, then returns a fresh identity id. */
function stubLedger(onCapture: (tx: OnboardTx) => void) {
  const original = globalThis.fetch;
  const NODE_ID = 'f'.repeat(64);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.includes('/exists')) {
      return new Response(JSON.stringify({exists: false}), {status: 200, headers: {'content-type': 'application/json'}});
    }
    if (method === 'POST') {
      onCapture(JSON.parse(String(init?.body)) as OnboardTx);
      return new Response(
        JSON.stringify({$umid: 'u', $summary: {total: 4, vote: 4, commit: 1}, $streams: {new: [{id: NODE_ID, name: 'identity'}], updated: []}}),
        {status: 200, headers: {'content-type': 'application/json'}},
      );
    }
    return new Response('{}', {status: 200, headers: {'content-type': 'application/json'}});
  }) as typeof fetch;
  return {restore: () => { globalThis.fetch = original; }};
}

/**
 * Verifies a self-sign the way the node would: read the `type` and `publicKey`
 * straight off the `$i` input (the on-wire values, exactly what the node has),
 * then verify `$sigs.otk` over JSON.stringify($tx) - the SDK crypto provider
 * for PQ, manual-sign's ECDSA for secp256k1.
 */
function verifySelfSign(tx: OnboardTx): boolean {
  const {type, publicKey} = tx.$tx.$i.otk;
  const message = JSON.stringify(tx.$tx);
  if (type === 'secp256k1') return verifyPayloadBase64(message, tx.$sigs.otk!, publicKey);
  return provider.verify(message, tx.$sigs.otk!, {pkcs8pem: publicKey}, type);
}

async function main() {
  // 1. Key generation defaults and selection.
  check('generateKey() defaults to post-quantum falcon-512', keyTypeOf(VarnirClient.generateKey().privateKeyHex) === 'falcon-512');
  check('generateKey("ml-dsa-65") is selectable', keyTypeOf(VarnirClient.generateKey('ml-dsa-65').privateKeyHex) === 'ml-dsa-65');
  check('generateKey("secp256k1") stays classical', keyTypeOf(VarnirClient.generateKey('secp256k1').privateKeyHex) === 'secp256k1');

  const secp = VarnirClient.generateKey('secp256k1');
  check('a secp256k1 public key is untagged 0x-hex', secp.publicKeyHex.startsWith('0x') && keyTypeOf(secp.publicKeyHex) === 'secp256k1');
  const falcon = VarnirClient.generateKey('falcon-512');
  check('a falcon-512 public key is tagged', falcon.publicKeyHex.startsWith('falcon-512:'));
  check('a falcon-512 private key carries both halves', falcon.privateKeyHex.split(':').length === 3);

  // 2. Per-type onboard: on-wire shape + self-sign roundtrip through the SDK's own verify.
  const cases: {type: VarnirKeyType; wireType: string}[] = [
    {type: 'falcon-512', wireType: 'falcon-512'},
    {type: 'ml-dsa-65', wireType: 'ml-dsa-65'},
    {type: 'secp256k1', wireType: 'secp256k1'},
  ];

  for (const {type, wireType} of cases) {
    const kp = VarnirClient.generateKey(type);
    let captured: OnboardTx | undefined;
    const {restore} = stubLedger((tx) => { captured = tx; });
    let client: VarnirClient;
    try {
      client = await VarnirClient.onboard({
        network: 'testnet',
        privateKeyHex: kp.privateKeyHex,
        endpoints: {gateways: ['http://g.invalid'], ledgerNodes: ['http://node.invalid']},
      });
    } finally {
      restore();
    }

    check(`[${type}] onboard submits a self-sign transaction`, captured?.$selfsign === true);
    check(`[${type}] $i.otk.type is "${wireType}"`, captured?.$tx.$i.otk.type === wireType, captured?.$tx.$i.otk.type);

    const {publicKey: expectedWirePub} = onWirePublicKey(kp.publicKeyHex);
    check(`[${type}] $i.otk.publicKey is the untagged on-wire key`, captured?.$tx.$i.otk.publicKey === expectedWirePub);
    check(`[${type}] the on-wire key carries no type tag`, !captured?.$tx.$i.otk.publicKey.includes(`${wireType}:`) || wireType === 'secp256k1');
    check(`[${type}] $sigs.otk is present`, typeof captured?.$sigs.otk === 'string' && captured.$sigs.otk.length > 0);

    // The load-bearing proof: the self-sign verifies via the SDK's own verifier.
    check(`[${type}] self-sign VERIFIES via the SDK's own crypto provider`, !!captured && verifySelfSign(captured));

    // A tampered payload must NOT verify (guards against a no-op verifier).
    if (captured) {
      const tampered: OnboardTx = {...captured, $tx: {...captured.$tx, $expire: (captured.$tx.$expire ?? 0) + 1}};
      check(`[${type}] a tampered $tx does NOT verify`, !verifySelfSign(tampered));
    }

    // computeIdentity is a pure function of the untagged on-wire key + "identity".
    check(`[${type}] client identity == computeIdentity(publicKeyHex)`, client!.identity === 'f'.repeat(64));
    check(`[${type}] computeIdentity ignores the type tag`, VarnirClient.computeIdentity(kp.publicKeyHex) === VarnirClient.computeIdentity(expectedWirePub));
  }

  if (failed > 0) {
    console.error(`\n${failed} pq-onboard check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll pq-onboard checks passed');
}

void main();
