/**
 * A signature the ledger accepts must not be rejected by our own auth path.
 *
 * For any valid ECDSA `(r, s)`, the pair `(r, n - s)` signs the same message.
 * Both verify. Only the lower one is canonical (BIP-62).
 *
 * `@noble/curves` DEFAULTS `lowS` to true, so `secp256k1.verify(...)` without
 * options rejects the high-S form. The ledger verifies with OpenSSL
 * (`crypto.createVerify`), which accepts both. So the default made
 * `verifyPayloadBase64` - and therefore scanner-web's API-key auth and token
 * submissions, which route through it - STRICTER THAN THE CHAIN THEY FRONT.
 *
 * Nothing we sign was affected, because noble and every Varnir SDK normalise
 * to low-S. That is exactly what made it dangerous: it is invisible until a
 * caller signs with Bouncy Castle, python-ecdsa or Go's crypto/ecdsa, none of
 * which normalise - and then roughly HALF their requests fail authentication,
 * which presents as flaky auth rather than as a signature-format mismatch.
 *
 * These tests construct the high-S form directly rather than waiting for such
 * a caller to exist.
 */
import {secp256k1} from '@noble/curves/secp256k1';
import {sha256} from '@noble/hashes/sha256';
import {signPayloadBase64, verifyPayloadBase64} from '../src/manual-sign';

let failed = 0;
function check(behaviour: string, ok: boolean, detail?: string) {
  if (ok) console.log(`✔️  PASS  ${behaviour}`);
  else {
    failed++;
    console.error(`❌ FAIL  ${behaviour}${detail ? ` - ${detail}` : ''}`);
  }
}

const PRIVATE = '59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const PUBLIC = `0x${Buffer.from(secp256k1.getPublicKey(PRIVATE, true)).toString('hex')}`;

/** DER-encode an (r, s) pair the way the wire format expects. */
function toDer(r: bigint, s: bigint): Buffer {
  const encode = (value: bigint) => {
    let hex = value.toString(16);
    if (hex.length % 2) hex = `0${hex}`;
    // A leading byte >= 0x80 would read as negative in DER's signed integer.
    if (Number.parseInt(hex.slice(0, 2), 16) > 0x7f) hex = `00${hex}`;
    return hex;
  };
  const rHex = encode(r);
  const sHex = encode(s);
  const body =
    `02${(rHex.length / 2).toString(16).padStart(2, '0')}${rHex}` +
    `02${(sHex.length / 2).toString(16).padStart(2, '0')}${sHex}`;
  return Buffer.from(`30${(body.length / 2).toString(16).padStart(2, '0')}${body}`, 'hex');
}

(() => {
  const payload = {action: 'read', nonce: 'abc123'};
  const message = JSON.stringify(payload);
  const hash = sha256(new TextEncoder().encode(message));

  const signature = secp256k1.sign(hash, PRIVATE);
  const n = secp256k1.CURVE.n;

  check(
    'noble itself always produces the canonical low-S form',
    signature.s <= n / 2n,
    'if this fails the premise of the whole file has changed',
  );

  const lowS = toDer(signature.r, signature.s).toString('base64');
  const highS = toDer(signature.r, n - signature.s).toString('base64');

  check(
    'the two forms really are different bytes',
    lowS !== highS,
    'the test would prove nothing if they were equal',
  );

  check('a low-S signature verifies', verifyPayloadBase64(payload, lowS, PUBLIC));

  check(
    'a high-S signature ALSO verifies - the ledger accepts it, so we must',
    verifyPayloadBase64(payload, highS, PUBLIC),
    'noble rejects this by default; verifyPayloadBase64 must pass {lowS: false}',
  );

  // The point is permissiveness about `s` ONLY. Everything else stays strict.
  check(
    'a tampered payload still fails',
    !verifyPayloadBase64({...payload, nonce: 'tampered'}, highS, PUBLIC),
  );

  check(
    'a signature from a different key still fails',
    !verifyPayloadBase64(
      payload,
      highS,
      `0x${Buffer.from(
        secp256k1.getPublicKey(
          '0000000000000000000000000000000000000000000000000000000000000002',
          true,
        ),
      ).toString('hex')}`,
    ),
  );

  check(
    'garbage is still rejected rather than thrown',
    !verifyPayloadBase64(payload, 'not-base64!!', PUBLIC),
  );

  check(
    'our own signer round-trips, as it always did',
    verifyPayloadBase64(payload, signPayloadBase64(payload, PRIVATE), PUBLIC),
  );

  // sdk-web 2.7+ refuses any non-hex character. A key read from a file or secret often ends in a newline.
  check(
    'a key with a trailing newline signs and verifies the same as without it',
    signPayloadBase64(payload, `${PRIVATE}\n`) === signPayloadBase64(payload, PRIVATE) &&
      verifyPayloadBase64(payload, highS, `${PUBLIC}\n`),
  );

  if (failed) {
    console.error(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll high-S verification checks passed');
})();
