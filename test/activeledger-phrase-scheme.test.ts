/**
 * `activeledger-seed-v1` in the TypeScript client — the scheme Varnir is
 * moving to, and the one every Activeledger SDK already shares.
 *
 * Two things this has to prove, and they pull in opposite directions:
 *
 *  1. It really is upstream's scheme, not a lookalike. Pinned against seeds
 *     produced by the Activeledger PYTHON SDK's public `recovery.derive_seed`
 *     - a different language and a different implementation, so agreement is
 *     evidence rather than a tautology.
 *  2. It is NOT `deriveKeyPairFromPhrase`. Same twelve words, different key.
 *     A test that only checked (1) would still pass if someone quietly pointed
 *     the legacy function at the new scheme, which is the change that would
 *     lock every existing identity out.
 *
 * Varnir implements no part of this derivation. `restoreBIP39Key` does the
 * validated BIP-39, the seed and the key generation; a second copy on our side
 * could drift, and the drift would be a working key for someone else's
 * identity.
 */
import {derivePrivateKeyFromPhrase} from '@varnir/signing';
import {
  deriveKeyPairFromPhrase,
  keyTypeOf,
  onWirePublicKey,
  signPayload,
  verifyPayload,
  VarnirClient,
} from '../src/index';

let failed = 0;
function check(behaviour: string, ok: boolean, detail?: string) {
  if (ok) console.log(`✔️  PASS  ${behaviour}`);
  else {
    failed++;
    console.error(`❌ FAIL  ${behaviour}${detail ? ` - ${detail}` : ''}`);
  }
}

const M1 = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const M2 = 'legal winner thank year wave sausage worth useful legal winner thank yellow';

// The LEGACY Varnir identities for M1, from the scheme this replaced. Here
// only so this file can assert the two schemes disagree.
const LEGACY_FALCON1_ID = '555abcb25d9d59eaf3a0903f1fa8936730256cfa0576b25deec08600e192d23e';
const LEGACY_MLDSA1_ID = '069050029803fadc3347f4a96885fc51fc25027f8ddd61e750f5b932eb25c3eb';

/**
 * What `activeledger-seed-v1` gives for M1, pinned. Asserting only "different
 * from the legacy scheme" would not notice UPSTREAM changing its own
 * derivation - and once Varnir onboards identities with this, that change is
 * as destructive as moving ours. Measured identical across sdk 2.2.0 and
 * 2.4.0, so the checksum fix moved no key.
 */
/**
 * What upstream's OWN Go SDK derives from M1 - `eckeys.FromPhrase(M1, "", true)`
 * on v2.3.0 - and therefore what every SDK must now agree on.
 */
const UPSTREAM_SECP_PRIV = '0x1837c1be8e2995ec11cda2b066151be2cfb48adf9e47b151d46adab3a21cdf67';
const UPSTREAM_SECP_PUB = '0x03d902f35f560e0470c63313c7369168d9d7df2d49bf295fd9fb7cb109ccee0494';
/** The BIP-44 child Varnir used to take. Here only so a regression is named. */
const LEGACY_SECP_CHILD = '0xe01fea8a48e2854fdd0255c12b1d704967d9401f11c3f4980006ced8977574dc';

const AL_FALCON1_ID = '71d634437de4e5baccbdafa242d275e19886322493b2cb082d55966c95c14f5d';
const AL_MLDSA1_ID = '4fbb4b128e8a12f1572196c4a94148c87d7c241b3df7328fec8d3dd46c5921fc';

async function main() {
  const falcon = await deriveKeyPairFromPhrase(M1, 'falcon-512');
  const mldsa = await deriveKeyPairFromPhrase(M1, 'ml-dsa-65');

  // 1. Determinism.
  const again = await deriveKeyPairFromPhrase(M1, 'falcon-512');
  check('the same phrase and type reproduce the same key', falcon.privateKeyHex === again.privateKeyHex);
  check('a different phrase gives a different key',
    (await deriveKeyPairFromPhrase(M2, 'falcon-512')).publicKeyHex !== falcon.publicKeyHex);

  // 2. Domain separation between the two post-quantum schemes.
  check('one phrase backs a different identity per type', falcon.publicKeyHex !== mldsa.publicKeyHex);

  // 3. THE POINT: this is not the legacy scheme.
  const falconId = VarnirClient.computeIdentity(falcon.publicKeyHex);
  const mldsaId = VarnirClient.computeIdentity(mldsa.publicKeyHex);
  check('falcon-512 matches its pinned activeledger-seed-v1 identity', falconId === AL_FALCON1_ID,
    `upstream's derivation moved: got ${falconId}`);
  check('ml-dsa-65 matches its pinned activeledger-seed-v1 identity', mldsaId === AL_MLDSA1_ID,
    `upstream's derivation moved: got ${mldsaId}`);

  check('falcon-512 does NOT reproduce the legacy Varnir identity', falconId !== LEGACY_FALCON1_ID,
    'the two schemes collided, which means one of them is not what it claims');
  check('ml-dsa-65 does NOT reproduce the legacy Varnir identity', mldsaId !== LEGACY_MLDSA1_ID);

  // secp256k1, which diverged the same way and was fixed in the same change:
  // Varnir took the BIP-32 CHILD at m/44'/1'/0'/0/0 where every Activeledger
  // SDK stops at the master key. It now stops at the master key too.
  //
  // UPSTREAM_SECP is not ours. It came from running Activeledger's Go SDK -
  // eckeys.FromPhrase(M1, "", true) on v2.3.0 - rather than from computing
  // what we believed upstream would do, because confirming our own reasoning
  // against itself is how the divergence survived this long.
  const secp = derivePrivateKeyFromPhrase(M1);
  check('secp256k1 derives what upstream derives', secp.privateKeyHex === UPSTREAM_SECP_PRIV,
    `got ${secp.privateKeyHex}`);
  check('secp256k1 public key matches upstream', secp.publicKeyHex === UPSTREAM_SECP_PUB);
  check('secp256k1 is no longer the old BIP-44 child', secp.privateKeyHex !== LEGACY_SECP_CHILD,
    'the child derivation is back - every SDK disagrees about this phrase again');

  // 4. The encoding has to be accepted unchanged by the rest of the SDK. A
  //    correct key in a shape signPayload rejects would be useless.
  for (const [label, kp] of [['falcon-512', falcon], ['ml-dsa-65', mldsa]] as const) {
    check(`[${label}] the derived key is tagged with its type`, keyTypeOf(kp.publicKeyHex) === label);
    check(`[${label}] the private string carries both halves`, kp.privateKeyHex.split(':').length === 3);
    const {publicKey} = onWirePublicKey(kp.publicKeyHex);
    check(`[${label}] the on-wire public key is untagged`, !publicKey.includes(':'));
    const payload = {recovered: label, nonce: 11};
    const sig = signPayload(payload, kp.privateKeyHex);
    check(`[${label}] a derived key signs and verifies`, verifyPayload(payload, sig, kp.publicKeyHex));
    check(`[${label}] a tampered payload does not verify`,
      !verifyPayload({...payload, nonce: 12}, sig, kp.publicKeyHex));
  }

  // 5. An invalid phrase is upstream's to refuse, and it must. Varnir carried
  //    its own checksum guard here for a day because sdk 2.2.0 derived a key
  //    from twelve "abandon"s; 2.4.0 validates wordlist and checksum, so the
  //    guard is gone and this assertion is what would catch a regression.
  let threw = false;
  try {
    await deriveKeyPairFromPhrase(
      'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon',
    );
  } catch {
    threw = true;
  }
  check('an invalid phrase is refused, not quietly derived', threw);

  // 6. secp256k1 is refused rather than approximated - Varnir takes the BIP-32
  //    child where upstream stops at the master.
  let secpThrew = false;
  try {
    await deriveKeyPairFromPhrase(M1, 'secp256k1');
  } catch (error) {
    secpThrew = /derivePrivateKeyFromPhrase/.test(String(error));
  }
  check('secp256k1 is refused by the post-quantum function, pointing at the classical one', secpThrew);

  if (failed > 0) {
    console.error(`\n${failed} activeledger-phrase-scheme check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll activeledger-phrase-scheme checks passed');
}

void main();
