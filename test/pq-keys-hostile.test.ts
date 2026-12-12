/**
 * The key-string layer under every signature (src/pq-keys.ts, src/secp-sign.ts) against malformed and hostile keys
 * and signatures. verifyPayload sits on the auth path (agent-server, the tenant gateway), so it must fail CLOSED:
 * false for anything malformed, never a throw (a 500) and never a true. signPayload must refuse a key string that
 * does not carry both halves before it signs anything.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {generateKeyPair, keyTypeOf, onWirePublicKey, publicKeyForPrivateKey, samePublicKey, signPayload, verifyPayload} from '../src/pq-keys';
import {verifyPayloadBase64} from '../src/secp-sign';

const falcon = generateKeyPair('falcon-512');
const mldsa = generateKeyPair('ml-dsa-65');
const secp = generateKeyPair('secp256k1');
const PAYLOAD = {$namespace: 'varnir', $contract: 'c', $entry: 'e', $i: {a: {n: 1}}, $o: {}, $r: {}};

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('keyTypeOf: only the exact lower-case tag at the very start names a post-quantum key', () => {
  assert.equal(keyTypeOf(falcon.privateKeyHex), 'falcon-512');
  assert.equal(keyTypeOf(mldsa.publicKeyHex), 'ml-dsa-65');
  for (const k of ['FALCON-512:abc', ' falcon-512:abc', 'falcon-512', 'falcon512:abc', 'x:falcon-512:abc', 'ml-dsa-65', 'ML-DSA-65:a', '', secp.publicKeyHex]) {
    assert.equal(keyTypeOf(k), 'secp256k1', JSON.stringify(k));
  }
});

test('signPayload: a post-quantum key string without both halves is refused before anything is signed', () => {
  for (const type of ['falcon-512', 'ml-dsa-65'] as const) {
    for (const bad of [`${type}:`, `${type}::`, `${type}:onlyone`, `${type}::pub`]) {
      assert.throws(() => signPayload(PAYLOAD, bad), new RegExp(`A ${type} private key must be encoded '${type}:<base64 secretKey>:<base64 publicKey>'`), bad);
    }
  }
  // A PUBLIC key string handed in as the private key is the classic mix-up: refused the same way.
  assert.throws(() => signPayload(PAYLOAD, falcon.publicKeyHex), /does not carry both halves/);
});

test('onWirePublicKey: the public half of a private or a public string; a missing half is a clear error', () => {
  assert.equal(onWirePublicKey(falcon.privateKeyHex).publicKey, onWirePublicKey(falcon.publicKeyHex).publicKey);
  assert.equal(publicKeyForPrivateKey(falcon.privateKeyHex), falcon.publicKeyHex);
  assert.equal(publicKeyForPrivateKey(mldsa.privateKeyHex), mldsa.publicKeyHex);
  assert.equal(publicKeyForPrivateKey(secp.privateKeyHex), secp.publicKeyHex);
  assert.equal(publicKeyForPrivateKey(`0X${secp.privateKeyHex.replace(/^0x/, '').toUpperCase()}  `), secp.publicKeyHex, '0X, upper case and spaces');
  for (const bad of ['falcon-512:', 'ml-dsa-65:', 'falcon-512::']) assert.throws(() => onWirePublicKey(bad), /missing its public-key half/, bad);
});

test('verifyPayload: round trips for all three key types, and a payload with one character changed fails', () => {
  for (const kp of [falcon, mldsa, secp]) {
    const sig = signPayload(PAYLOAD, kp.privateKeyHex);
    assert.equal(verifyPayload(PAYLOAD, sig, kp.publicKeyHex), true, keyTypeOf(kp.publicKeyHex));
    assert.equal(verifyPayload({...PAYLOAD, $entry: 'f'}, sig, kp.publicKeyHex), false);
    // A string payload is signed as itself, an object as its JSON: the two must not be confused.
    assert.equal(verifyPayload(JSON.stringify(PAYLOAD), sig, kp.publicKeyHex), true, 'the JSON text of the payload is the same message');
    assert.equal(verifyPayload(JSON.stringify(PAYLOAD) + ' ', sig, kp.publicKeyHex), false);
  }
});

test('verifyPayload: fails closed (false, no throw) on every malformed key or signature', () => {
  const sig = signPayload(PAYLOAD, falcon.privateKeyHex);
  const keys = ['', 'falcon-512:', 'falcon-512::', 'ml-dsa-65:%%%', 'falcon-512:' + 'A'.repeat(10_000), '0x', '0xzz', 'zz', '02' + '0'.repeat(64), '04' + 'f'.repeat(128), mldsa.publicKeyHex, secp.publicKeyHex];
  const sigs = ['', '=', '%%%', 'A'.repeat(100_000), sig.slice(0, 20), sig + 'AA==', sig.split('').reverse().join('')];
  for (const k of keys) {
    for (const s of [...sigs, sig]) {
      let out: boolean | undefined;
      assert.doesNotThrow(() => (out = verifyPayload(PAYLOAD, s, k)), `${k.slice(0, 20)} / ${s.slice(0, 20)}`);
      assert.equal(out, false, `${k.slice(0, 20)} / ${s.slice(0, 20)}`);
    }
  }
  // An unserialisable payload (a BigInt, a cycle) is a false, not a TypeError on the auth path.
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.equal(verifyPayload({n: BigInt(1)}, sig, falcon.publicKeyHex), false);
  assert.equal(verifyPayload(cyclic, sig, falcon.publicKeyHex), false);
  assert.equal(verifyPayloadBase64({n: BigInt(1)}, sig, secp.publicKeyHex), false);
  assert.equal(verifyPayloadBase64(cyclic, 'AAAA', secp.publicKeyHex), false);
});

test('verifyPayload: a signature by one key never verifies under another key of the same or another type', () => {
  const other = generateKeyPair('falcon-512');
  const otherSecp = generateKeyPair('secp256k1');
  assert.equal(verifyPayload(PAYLOAD, signPayload(PAYLOAD, falcon.privateKeyHex), other.publicKeyHex), false);
  assert.equal(verifyPayload(PAYLOAD, signPayload(PAYLOAD, secp.privateKeyHex), otherSecp.publicKeyHex), false);
  assert.equal(verifyPayload(PAYLOAD, signPayload(PAYLOAD, falcon.privateKeyHex), mldsa.publicKeyHex), false);
  // A Falcon public key re-tagged as ML-DSA (or the reverse) is not the same key.
  assert.equal(verifyPayload(PAYLOAD, signPayload(PAYLOAD, falcon.privateKeyHex), falcon.publicKeyHex.replace('falcon-512:', 'ml-dsa-65:')), false);
});

test('verifyPayload: any single-byte change to a secp256k1 or Falcon signature is refused (seeded)', () => {
  const seed = Number(process.env.FUZZ_SEED ?? 20261114);
  const rand = mulberry32(seed);
  for (const kp of [secp, falcon]) {
    const sig = Buffer.from(signPayload(PAYLOAD, kp.privateKeyHex), 'base64');
    for (let i = 0; i < 60; i++) {
      const bent = Buffer.from(sig);
      const at = Math.floor(rand() * bent.length);
      bent[at] = bent[at]! ^ (1 + Math.floor(rand() * 255));
      assert.equal(verifyPayload(PAYLOAD, bent.toString('base64'), kp.publicKeyHex), false, `seed ${seed} ${keyTypeOf(kp.publicKeyHex)} byte ${at}`);
    }
  }
});

test('samePublicKey: hex compares case- and 0x-insensitively; base64 only exactly; blanks never match', () => {
  const hex = secp.publicKeyHex.replace(/^0x/, '');
  assert.equal(samePublicKey(hex, `0X${hex.toUpperCase()}`), true);
  assert.equal(samePublicKey(` ${hex} `, hex), true);
  const pq = onWirePublicKey(falcon.publicKeyHex).publicKey;
  assert.equal(samePublicKey(pq, pq), true);
  assert.equal(samePublicKey(pq, pq.toLowerCase()), false, 'base64 is case-sensitive');
  assert.equal(samePublicKey(pq, pq.toUpperCase()), false);
  for (const [a, b] of [['', ''], [' ', ' '], ['', hex], ['0x', '0X'], ['0xzz', '0XZZ'], [hex, hex.slice(0, -1)]] as const) assert.equal(samePublicKey(a, b), false, `${a} / ${b}`);
});
