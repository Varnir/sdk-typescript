/**
 * The key types and the key-string helpers that need no cryptography: which type a key string encodes, its on-wire
 * (untagged) public key, and comparing two public keys. Split out of pq-keys.ts so code that only reads or compares
 * keys (a wallet page parsing a request) does not load Falcon, ML-DSA and secp256k1 with it; pq-keys.ts re-exports
 * all of it, so nothing that imports from there changes.
 */
/** The ledger key types a Varnir identity can hold. Values are the exact `type` strings Activeledger 4.7 stores and verifies against. */
export type VarnirKeyType = 'secp256k1' | 'falcon-512' | 'ml-dsa-65';

/** The post-quantum subset - anything here is signed via the SDK crypto provider, everything else via manual-sign's classical path. */
export const POST_QUANTUM_KEY_TYPES = ['falcon-512', 'ml-dsa-65'] as const;

/** The default type for a brand-new identity: post-quantum Falcon-512 (Activeledger 4.7). */
export const DEFAULT_KEY_TYPE: VarnirKeyType = 'falcon-512';

/** True for the post-quantum key types (signed through the SDK's crypto provider). */
export function isPostQuantum(type: VarnirKeyType): type is 'falcon-512' | 'ml-dsa-65' {
  return (POST_QUANTUM_KEY_TYPES as readonly string[]).includes(type);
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
