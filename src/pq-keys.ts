/**
 * Key-type-aware generation, public-key derivation and Workers-safe signing
 * for Varnir identities.
 *
 * Varnir identities used to be secp256k1 only, signed through
 * `manual-sign.ts`'s pure-JS ECDSA path (built to dodge a `crypto.createSign`
 * PEM failure under Cloudflare Workers - see that file). Activeledger 4.7 /
 * SDK 2.1.0 add two post-quantum key types, and this module is where a
 * brand-new identity becomes one of them:
 *
 *   - `falcon-512`  (default) and `ml-dsa-65` - signed with the SDK's OWN
 *     crypto provider (`@activeledger/sdk-web`'s `WebCryptoProvider`), the
 *     exact code path whose signatures the 4.7 nodes verify. That provider
 *     signs post-quantum keys with `@noble/post-quantum` (pure JS) plus
 *     `crypto.getRandomValues` - no `crypto.createSign`, no PEM, no `fs` - so
 *     it is Workers-safe, and reusing it (rather than re-deriving an encoding
 *     by hand) is what guarantees byte-for-byte agreement with the nodes.
 *   - `secp256k1` - unchanged: still signed/verified through `manual-sign.ts`,
 *     so every existing classical identity behaves exactly as before.
 *
 * String encoding (Varnir's own, not the ledger's). A secp256k1 key is a
 * plain '0x'-prefixed hex string, exactly as before. A post-quantum key is
 * tagged with its type so the type travels with the key:
 *
 *   private  `<type>:<base64 secretKey>:<base64 publicKey>`
 *   public   `<type>:<base64 publicKey>`
 *
 * The base64 halves are precisely what `WebCryptoProvider` emits as
 * `pkcs8pem` (a plain base64 of the raw key bytes for post-quantum keys - the
 * field name is a classical-key holdover). Base64 never contains ':', so the
 * ':' tag separator is unambiguous. Both halves are carried in the private
 * string so a client can be rebuilt from `privateKeyHex` alone - a
 * post-quantum public key is not cheaply re-derivable from its secret key the
 * way a secp256k1 one is.
 *
 * ON THE WIRE the type tag is stripped: the ledger `$i` input carries the
 * plain base64 public key in `publicKey` and the type in a separate `type`
 * field (see `onWirePublicKey`), matching exactly what SDK 2.1.0's
 * `TransactionHandler.buildOnboardKeyTx` puts there.
 */
import {secp256k1} from '@noble/curves/secp256k1';
import {KeyHandler} from '@activeledger/sdk-web';
import type {KeyType} from '@activeledger/sdk-web';
import {falcon512} from '@noble/post-quantum/falcon.js';
import {ml_dsa65} from '@noble/post-quantum/ml-dsa.js';
import {recoverySeedFromPhrase} from '@varnir/signing';

import {signPayloadBase64, verifyPayloadBase64} from './secp-sign.js';
import {provider} from './crypto-provider.js';
import type {KeyPairHex} from './varnir-client.js';

/** The ledger key types a Varnir identity can hold. Values are the exact `type` strings Activeledger 4.7 stores and verifies against. */
export type VarnirKeyType = 'secp256k1' | 'falcon-512' | 'ml-dsa-65';

/** The post-quantum subset - anything here is signed via the SDK crypto provider, everything else via manual-sign's classical path. */
export const POST_QUANTUM_KEY_TYPES = ['falcon-512', 'ml-dsa-65'] as const;

/** The default type for a brand-new identity: post-quantum Falcon-512 (Activeledger 4.7). */
export const DEFAULT_KEY_TYPE: VarnirKeyType = 'falcon-512';


/**
 * Upstream's own phrase/seed handling, for `activeledger-seed-v1`. Stateless
 * like `provider` - it holds no key material - so one shared instance is safe.
 *
 * `restoreBIP39Key` and `generateKeyFromSeed` live on sdk-core's `KeyHandler`
 * and are INHERITED here, which is why they do not appear in sdk-web's own
 * `key.d.ts`. Reading that file alone suggests the API is missing; it is not.
 */
const keyHandler = new KeyHandler();

function isPostQuantum(type: VarnirKeyType): type is 'falcon-512' | 'ml-dsa-65' {
  return (POST_QUANTUM_KEY_TYPES as readonly string[]).includes(type);
}

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return `0x${out}`;
}

function stripHexPrefix(value: string): string {
  return value.startsWith('0x') ? value.slice(2) : value;
}

/**
 * The key type a Varnir key string encodes. Post-quantum keys are tagged
 * `<type>:...`; anything without a known tag is classical secp256k1 (so every
 * pre-existing '0x'-hex key keeps resolving to secp256k1). Works on either a
 * private or a public key string.
 */
export function keyTypeOf(key: string): VarnirKeyType {
  for (const type of POST_QUANTUM_KEY_TYPES) {
    if (key.startsWith(`${type}:`)) return type;
  }
  return 'secp256k1';
}

/** The base64 secret-key half of a tagged post-quantum private key string. */
function postQuantumSecret(privateKeyHex: string, type: VarnirKeyType): string {
  const parts = privateKeyHex.slice(type.length + 1).split(':');
  const secret = parts[0];
  if (parts.length < 2 || !secret) {
    throw new Error(
      `A ${type} private key must be encoded '${type}:<base64 secretKey>:<base64 publicKey>'. Got a value that does not carry both halves - it may be a public key, or a key from an older encoding.`,
    );
  }
  return secret;
}

/**
 * A fresh key pair of the given type, in Varnir's string encoding. For
 * post-quantum types this reuses the SDK crypto provider's own key generation
 * so the material is exactly what its signer expects.
 */
export function generateKeyPair(type: VarnirKeyType = DEFAULT_KEY_TYPE): KeyPairHex {
  if (!isPostQuantum(type)) {
    const privateKey = secp256k1.utils.randomPrivateKey();
    return {privateKeyHex: toHex(privateKey), publicKeyHex: toHex(secp256k1.getPublicKey(privateKey, true))};
  }
  const handle = provider.generate(true, type);
  const secret = handle.prv.pkcs8pem;
  const publicKey = handle.pub.pkcs8pem;
  return {
    privateKeyHex: `${type}:${secret}:${publicKey}`,
    publicKeyHex: `${type}:${publicKey}`,
  };
}

/**
 * The public key for a private key, in Varnir's string encoding - '0x'-hex
 * for secp256k1 (byte-for-byte as before), tagged `<type>:<base64>` for
 * post-quantum. This is the string form a client exposes as `publicKeyHex`
 * and passes around; call `onWirePublicKey` for the untagged ledger form.
 */
export function publicKeyForPrivateKey(privateKeyHex: string): string {
  const type = keyTypeOf(privateKeyHex);
  if (!isPostQuantum(type)) {
    return toHex(secp256k1.getPublicKey(stripHexPrefix(privateKeyHex.trim().toLowerCase()), true));
  }
  // The public half is carried in the private string; re-tag it as a public key.
  const {publicKey} = onWirePublicKey(privateKeyHex);
  return `${type}:${publicKey}`;
}

/**
 * The ledger `$i`-input form of a public key: the untagged value the node
 * stores in `meta.authorities[].public` (and hashes to name the identity
 * stream), plus its type for the sibling `type` field. Accepts a tagged
 * private key, a tagged public key, or a plain secp256k1 key. For secp256k1
 * the value is returned unchanged, so identity computation is identical to
 * before.
 */
export function onWirePublicKey(key: string): {type: VarnirKeyType; publicKey: string} {
  const type = keyTypeOf(key);
  if (!isPostQuantum(type)) return {type, publicKey: key};
  const parts = key.slice(type.length + 1).split(':');
  // Private key: '<type>:<sk>:<pk>' -> pk is parts[1]. Public key: '<type>:<pk>' -> pk is parts[0].
  const publicKey = parts.length >= 2 ? parts[1] : parts[0];
  if (!publicKey) {
    throw new Error(`A ${type} key string is missing its public-key half: expected '${type}:<base64 publicKey>' or '${type}:<base64 secretKey>:<base64 publicKey>'.`);
  }
  return {type, publicKey};
}

/**
 * Compare two public keys as the ledger stores them - the on-wire, untagged
 * form (`onWirePublicKey(...).publicKey`), never `publicKeyForPrivateKey`'s
 * tagged one.
 *
 * This is fiddly for one reason: Varnir carries two key types with two
 * encodings. A secp256k1 public key is hex - case-insensitive, sometimes
 * 0x-prefixed. A post-quantum (Falcon/ML-DSA) public key is base64, which is
 * CASE-SENSITIVE and whose alphabet includes '+', '/' and '=' - case-folding
 * one to "normalise" it corrupts it, and Falcon-512 is this SDK's default key
 * type, so a naive comparison fails on exactly the keys most identities hold.
 *
 * So: compare exactly first, which is always correct; only fall back to a
 * case-insensitive compare when BOTH sides are unambiguously hex. Mirrors
 * the agent server's `src/key-match.ts`'s `samePublicKey` - kept as a second
 * copy rather than a shared import because agent-server depends on this
 * package, not the other way around; if the logic changes, change both.
 */
const HEX_ONLY = /^[0-9a-fA-F]+$/;

function stripHex0x(value: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith('0x') || trimmed.startsWith('0X') ? trimmed.slice(2) : trimmed;
}

export function samePublicKey(a: string, b: string): boolean {
  const x = a.trim();
  const y = b.trim();
  if (!x || !y) return false;
  if (x === y) return true;
  const hx = stripHex0x(x);
  const hy = stripHex0x(y);
  if (!HEX_ONLY.test(hx) || !HEX_ONLY.test(hy)) return false;
  return hx.toLowerCase() === hy.toLowerCase();
}

/**
 * Signs a transaction payload with a Workers-safe signer chosen by the key's
 * type. secp256k1 goes through `manual-sign.ts` unchanged (identical bytes to
 * every prior classical signature); post-quantum keys are signed by the SDK's
 * `WebCryptoProvider` over the exact same message the SDK's own
 * `TransactionHandler` signs - `JSON.stringify($tx)` - so the 4.7 nodes
 * verify it the same way they verify an SDK-built transaction.
 */
export function signPayload(payload: unknown, privateKeyHex: string): string {
  const type = keyTypeOf(privateKeyHex);
  if (!isPostQuantum(type)) return signPayloadBase64(payload, privateKeyHex);
  const message = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const secret = postQuantumSecret(privateKeyHex, type);
  return provider.sign(message, {pkcs8pem: secret}, type);
}

/**
 * Verifies a signature produced by `signPayload`, given a Varnir public key
 * string. secp256k1 delegates to the caller's classical verifier; post-quantum
 * keys are verified by the SDK crypto provider. Used by tests (and available
 * to callers) to confirm a self-signed onboard payload before it is sent.
 */
export function verifyPayload(payload: unknown, signatureBase64: string, publicKeyHex: string): boolean {
  // Fail CLOSED on any malformed input, matching manual-sign's classical path:
  // a crafted header key (e.g. 'falcon-512:' with no public half) makes
  // onWirePublicKey throw, and an uncaught throw on the auth path would surface
  // as a 500 rather than a clean rejection. An exception is never a valid auth
  // result, so catching it and returning false is strictly safer.
  try {
    const type = keyTypeOf(publicKeyHex);
    if (!isPostQuantum(type)) return verifyPayloadBase64(payload, signatureBase64, publicKeyHex);
    const message = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const {publicKey} = onWirePublicKey(publicKeyHex);
    return provider.verify(message, signatureBase64, {pkcs8pem: publicKey}, type);
  } catch {
    return false;
  }
}

/**
 * Standard base64 (RFC 4648, with '=' padding) - byte-for-byte the SAME encoder
 * `WebCryptoProvider` uses to emit `pkcs8pem` for a post-quantum key, replicated
 * here so a phrase-derived key string is indistinguishable from one the SDK
 * generated (and so `signPayload` / `onWirePublicKey` / `computeIdentity` accept
 * it unchanged - they decode with `WebCryptoProvider`'s own base64). Pure JS, no
 * `Buffer` / `btoa`, so it runs identically in Node, a Worker and the browser.
 */
const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function toBase64(bytes: Uint8Array): string {
  let result = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = i + 1 < bytes.length ? bytes[i + 1]! : undefined;
    const b2 = i + 2 < bytes.length ? bytes[i + 2]! : undefined;
    result += BASE64_CHARS[b0 >> 2];
    result += BASE64_CHARS[((b0 & 0x03) << 4) | (b1 === undefined ? 0 : b1 >> 4)];
    result += b1 === undefined ? '=' : BASE64_CHARS[((b1 & 0x0f) << 2) | (b2 === undefined ? 0 : b2 >> 6)];
    result += b2 === undefined ? '=' : BASE64_CHARS[b2 & 0x3f];
  }
  return result;
}

/** The `@noble/post-quantum` scheme object for each post-quantum key type. */
const PQ_SCHEMES = {
  'falcon-512': falcon512,
  'ml-dsa-65': ml_dsa65,
} as const;

/**
 * The post-quantum key pair a recovery phrase derives, under
 * **`activeledger-seed-v1`** — the one scheme every Activeledger SDK shares,
 * and now the only one Varnir has.
 *
 * VARNIR USED TO DERIVE THIS ITSELF, with HKDF-**SHA256** and the info string
 * `varnir/pq-keygen/v1:<type>`, against upstream's HKDF-**SHA512**. Same
 * twelve words, different key, different identity, nothing thrown — so a
 * phrase made in the browser wallet could not be recovered from any other
 * SDK, and upstream's own `fromPhrase` was a trap rather than the obvious
 * call. The classical side diverged the same way: a BIP-32 child at
 * `m/44'/1'/0'/0/0` where upstream stops at the master key.
 *
 * Both were dropped deliberately while nothing was using the system. The
 * cost, paid once: a phrase issued before the change opens a DIFFERENT
 * identity now. Anyone holding a private key is unaffected — only a
 * words-only backup is. There is no legacy reader left, because keeping one
 * is how a scheme survives long enough to be depended on again.
 *
 * **No KDF is implemented here, deliberately.** Upstream's `restoreBIP39Key`
 * does the whole job — validated BIP-39, the seed derivation and the key
 * generation. Reimplementing any of it would be a second copy that can drift
 * from the thing it must match, and the drift would be silent: a working key
 * for somebody else's identity.
 *
 * secp256k1 is not derived here — `@varnir/signing`'s
 * `derivePrivateKeyFromPhrase` does that, and now takes the same master key
 * upstream does.
 *
 * Async because upstream's is. The work is a PBKDF2 and a key generation, so
 * a caller should be treating it as work regardless.
 */
export async function deriveKeyPairFromPhrase(
  phrase: string,
  type: VarnirKeyType = DEFAULT_KEY_TYPE,
): Promise<KeyPairHex> {
  if (!isPostQuantum(type)) {
    throw new Error(
      `deriveKeyPairFromPhrase only derives post-quantum keys (falcon-512 / ml-dsa-65). For a secp256k1 recovery key use @varnir/signing's derivePrivateKeyFromPhrase, which derives the same master key every Activeledger SDK does.`,
    );
  }
  // The phrase is validated by upstream - wordlist AND checksum - as of
  // sdk-node/sdk-web 2.4.0. That matters more than it looks: an unchecked
  // phrase does not fail loudly, a typo simply lands on a different valid key
  // for an identity nobody owns.
  //
  // It was not always so. 2.2.0 derived a key from twelve "abandon"s - an
  // invalid phrase - where the Activeledger Python SDK refused the same
  // string, so delegating to it would have REMOVED a check Varnir already
  // had, inside a change meant to reduce risk. We carried a checksum guard
  // here for exactly one day. nano fixed it in 2.4.0, with `{validate: false}`
  // as the opt-out for anyone deriving from a non-mnemonic string, and the
  // guard is gone rather than left behind as a local patch nobody dares
  // remove. `activeledger-phrase-scheme.test.ts` asserts the refusal, so a
  // regression upstream fails here rather than silently.

  // Varnir's wire strings and the SDK's enum are the same two schemes under
  // different spellings. The enum comes in as a TYPE (see the import above)
  // and the literals here ARE its member values, pinned to sdk-core's
  // lib/enums.js: Falcon512 = 'falcon-512', MLDSA65 = 'ml-dsa-65'. Passing
  // the literals rather than KeyType.X keeps this browser-safe: sdk-core
  // ships CommonJS and sdk-web re-exports it with `export *`, a chain where
  // the Vite dev pre-bundler's CJS interop does not surface the enum name
  // ("does not provide an export named 'KeyType'"). The SDK's crypto
  // provider keys off exactly these strings (POST_QUANTUM[type]), so a
  // literal can only ever send what the enum would - the cast is compile-
  // only, since the enum type is a string enum and accepts nothing besides
  // its own members.
  const sdkType = (type === 'falcon-512' ? 'falcon-512' : 'ml-dsa-65') as KeyType;
  const restored = await keyHandler.restoreBIP39Key('varnir', phrase, {type: sdkType});
  const secret = restored.key.prv.pkcs8pem;
  const publicKey = restored.key.pub.pkcs8pem;
  return {
    privateKeyHex: `${type}:${secret}:${publicKey}`,
    publicKeyHex: `${type}:${publicKey}`,
  };
}
