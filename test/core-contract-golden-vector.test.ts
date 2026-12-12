/**
 * Golden vector for the canonical-JSON signing contract
 * (https://docs.varnir.site/sdk/core-contract section 1.2 "Worked example").
 *
 * That section is the literal port target: a Python/Go/Rust implementation is
 * expected to hardcode this exact order object, private key, hash and
 * signature and reproduce every one of them byte-for-byte. Nothing pinned
 * those values on THIS side, so a refactor of the order literal's field order,
 * of `computeOrderHash`, or of the signing primitive could silently change the
 * serialized bytes and leave every port's vector wrong with nothing failing
 * here. This file is that pin.
 *
 * Every assertion below runs through the REAL shipped code path
 * (`VarnirClient#computeOrderHash`, `signPayload`, `verifyPayload`,
 * `publicKeyForPrivateKey`) - the same functions `createOrder` itself calls -
 * not a test-local re-implementation. Proving a parallel implementation
 * matches the doc would prove nothing about what ships.
 *
 * Plain assertions run by tsx, same shape as the rest of this package's tests.
 * Exits non-zero on the first failure so `npm test` fails the task.
 */
import {
  VarnirClient,
  signPayload,
  verifyPayload,
  publicKeyForPrivateKey,
  signPayloadBase64,
  verifyPayloadBase64,
} from '../src/index';

let failed = 0;
function check(behaviour: string, ok: boolean, detail?: string) {
  if (ok) console.log(`✔️  PASS  ${behaviour}`);
  else {
    failed++;
    console.error(`❌ FAIL  ${behaviour}${detail ? ` - ${detail}` : ''}`);
  }
}

// ---------------------------------------------------------------------------
// The documented vector, transcribed verbatim from core-contract.md section 1.2.
// ---------------------------------------------------------------------------

/**
 * The order object exactly as section 1.2 gives it, and exactly as
 * `createOrder` builds it (`varnir-client.ts`, the `const order = {...}`
 * literal). FIELD ORDER IS THE SIGNED MESSAGE - `JSON.stringify` walks a plain
 * object in key-insertion order, so reordering these six keys (or the three
 * inside `give`/`want`, or the two inside `domain`) changes the signed bytes
 * and invalidates every signature of this type. Do not let a formatter, a
 * linter's sort-keys rule, or a "tidy up" pass reorder this literal.
 */
const ORDER = {
  maker: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678901234567890123456789ab',
  give: {network: 'SEP', token: '#native', amount: '10000000000000000'},
  want: {network: 'TRX-NILE', token: '#native', amount: '25000000'},
  expire: 1893456000000,
  salt: '0xdeadbeefcafef00dfeedfacecafebabe0123456789abcdef0123456789abcd',
  domain: {namespace: 'varnir', contract: 'a771fbeeaa4d3f6f5e2a1c9b8d7e6f5a4b3c2d1e0f9a8b7c6d5e4f3a2b1c0d9e'},
};

/** The EXACT signed message - 422 bytes, one line, no whitespace (section 1.2). */
const DOC_JSON =
  '{"maker":"a1b2c3d4e5f60718293a4b5c6d7e8f9012345678901234567890123456789ab","give":{"network":"SEP","token":"#native","amount":"10000000000000000"},"want":{"network":"TRX-NILE","token":"#native","amount":"25000000"},"expire":1893456000000,"salt":"0xdeadbeefcafef00dfeedfacecafebabe0123456789abcdef0123456789abcd","domain":{"namespace":"varnir","contract":"a771fbeeaa4d3f6f5e2a1c9b8d7e6f5a4b3c2d1e0f9a8b7c6d5e4f3a2b1c0d9e"}}';

/** Hex SHA-256 of DOC_JSON's UTF-8 bytes. This is also `SignedOrder.orderHash`. */
const DOC_HASH = 'ff0e9e5eace0e044d7facc156167d58274e3885a07e05b74fbd14d9a0804ca1c';

/**
 * The throwaway, non-secret test private key from section 1.2 - NOT derived
 * from any real recovery phrase, and never funded.
 *
 * NOTE: the doc prints this key as 62 hex characters (31 bytes), ending
 * `...a3f3624` - a truncation, two characters short of a secp256k1 key, which
 * `secp256k1.sign` rejects outright ("expected ui8a of size 32"). The full
 * 32-byte key is the value below: it is the ONLY completion that derives the
 * public key the doc also prints, recovered by exhaustive search over every
 * two-character insertion into the printed string, and it reproduces the
 * doc's signature exactly. The doc's own public key, hash and signature are
 * all correct; only its private-key literal lost its trailing zero byte.
 * Flagged for a doc fix - see the branch report.
 */
const DOC_PRIVATE_KEY = '4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362400';

/** Its compressed public key, exactly as section 1.2 prints it. */
const DOC_PUBLIC_KEY = '0x032e42428f3aaa3f39238ce79605e61b2926e0ed83af5434086507b7f854c08082';

/** DER-encoded ECDSA signature over DOC_HASH, hex (section 1.2). */
const DOC_SIG_DER_HEX =
  '304402205bc3fe910123763d2b535b1ff6b3c6cf7d14fa73144eb8b0117dacb0bf055d860220387af109a032fc792fd4c6cbc2f5ad6b64bb608201a435f52b8352a420614038';

/** The same signature base64'd - this is the `SignedOrder.sig` value (section 1.2). */
const DOC_SIG_BASE64 = 'MEQCIFvD/pEBI3Y9K1NbH/azxs99FPpzFE64sBF9rLC/BV2GAiA4evEJoDL8eS/UxsvC9a1rZLtgggGkNfUrg1KkIGFAOA==';

/**
 * `computeOrderHash` is a private method on VarnirClient (its only public
 * surface is the `orderHash` `createOrder` returns, which can't reproduce this
 * vector - the doc's `maker` and `domain` are synthetic, not this client's
 * identity and deployment). Reaching it through the instance is deliberate:
 * it keeps this test on the SHIPPED hashing code rather than a copy of it. If
 * this cast ever stops compiling, the method was renamed or removed - which is
 * itself a spec change (section 1.1 cites it by name).
 */
type OrderHasher = {computeOrderHash(order: unknown): string};

function main() {
  // The client only needs to exist to reach computeOrderHash; it makes no
  // network call in its constructor. Signing with the vector's own key keeps
  // this file free of any other key material.
  const client = new VarnirClient({
    network: 'testnet',
    identity: ORDER.maker,
    privateKeyHex: DOC_PRIVATE_KEY,
  });

  // =====================================================================
  // 1. Byte-exact serialization (section 1.1 rules 1-5)
  // =====================================================================
  const json = JSON.stringify(ORDER);
  check('JSON.stringify(order) matches the doc byte-for-byte', json === DOC_JSON, json);
  check('the signed message is 422 bytes', new TextEncoder().encode(json).length === 422, String(new TextEncoder().encode(json).length));

  // =====================================================================
  // 2. orderHash, through the SDK's own hasher
  // =====================================================================
  const hash = (client as unknown as OrderHasher).computeOrderHash(ORDER);
  check('computeOrderHash reproduces the documented orderHash', hash === DOC_HASH, hash);

  // =====================================================================
  // 3. Signing, through the exact primitive createOrder uses
  // =====================================================================
  check('publicKeyForPrivateKey derives the documented public key', publicKeyForPrivateKey(DOC_PRIVATE_KEY) === DOC_PUBLIC_KEY, publicKeyForPrivateKey(DOC_PRIVATE_KEY));

  // `createOrder` signs the bare order object with `signPayload` (which
  // dispatches a secp256k1 key straight to signPayloadBase64), NOT the hex
  // hash - the JSON.stringify + SHA-256 happens inside. Same call here.
  const sig = signPayload(ORDER, DOC_PRIVATE_KEY);
  check('signPayload(order) reproduces the documented signature', sig === DOC_SIG_BASE64, sig);
  check('the signature DER-decodes to the documented DER hex', Buffer.from(sig, 'base64').toString('hex') === DOC_SIG_DER_HEX, Buffer.from(sig, 'base64').toString('hex'));

  // The classical primitive directly, since the doc cites manual-sign.ts by
  // name: it must agree with the dispatcher for a secp256k1 key.
  check('signPayloadBase64 agrees with signPayload for a secp256k1 key', signPayloadBase64(ORDER, DOC_PRIVATE_KEY) === DOC_SIG_BASE64);

  // =====================================================================
  // 4. Verification, through the SDK's own verifier
  // =====================================================================
  check('verifyPayload accepts the documented signature under the documented public key', verifyPayload(ORDER, DOC_SIG_BASE64, DOC_PUBLIC_KEY) === true);
  check('verifyPayloadBase64 (the classical mirror) accepts it too', verifyPayloadBase64(ORDER, DOC_SIG_BASE64, DOC_PUBLIC_KEY) === true);

  // Negative control: the vector would still "pass" above if verification
  // were stubbed to always return true, so prove it rejects a tampered order.
  const tampered = {...ORDER, want: {...ORDER.want, amount: '25000001'}};
  check('verifyPayload rejects a tampered order under the same signature', verifyPayload(tampered, DOC_SIG_BASE64, DOC_PUBLIC_KEY) === false);
  check('and a reordered order hashes differently (insertion order is load-bearing)',
    (client as unknown as OrderHasher).computeOrderHash({
      give: ORDER.give,
      maker: ORDER.maker,
      want: ORDER.want,
      expire: ORDER.expire,
      salt: ORDER.salt,
      domain: ORDER.domain,
    }) !== DOC_HASH);

  if (failed) {
    console.error(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll core-contract golden-vector checks passed');
}

main();
