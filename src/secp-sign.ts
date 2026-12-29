import {provider} from './crypto-provider.js';

/**
 * Classical secp256k1 signing and verification, and the Varnir API-key auth
 * headers built on top of them.
 *
 * THIS MODULE NO LONGER IMPLEMENTS ECDSA. It used to: Activeledger's
 * `activecrypto` signs through Node's `crypto.createSign` with a PEM-parsed
 * key, which throws "Cannot sign with secp256k1 supplied PEM" under
 * Cloudflare Workers' `nodejs_compat` shim, so this package reimplemented the
 * primitive in pure JS to get a deployable Worker. That was a real constraint
 * and it is gone: `@activeledger/sdk-web`'s `WebCryptoProvider` signs with
 * noble, no PEM and no `createSign`, and is the same path the .NET, Kotlin
 * and Python ports moved to when they deleted their own signers. TypeScript
 * was the last one still carrying one.
 *
 * Checked before deleting rather than after: the provider produces
 * byte-identical signatures for the same key and message, and each
 * implementation verified the other's output. That does NOT prove either is
 * correct - both run noble underneath - but the question was only whether the
 * provider is a drop-in, and for that identical bytes is the right evidence.
 *
 * The high-S behaviour was what the swap most endangered, and it survived -
 * see `verifyPayloadBase64`.
 */

export function signPayloadBase64(payload: unknown, privateKeyHex: string): string {
  const message = typeof payload === 'string' ? payload : JSON.stringify(payload);
  // Trimmed: a key read from a file or secret with a trailing newline signs as before. sdk-web 2.7+ refuses any
  // non-hex character (2.6 dropped a single trailing one).
  return provider.sign(message, {pkcs8pem: privateKeyHex.trim()}, 'secp256k1');
}

/**
 * Verifies a signature produced by `signPayloadBase64`. Used server-side
 * (scanner-web's API-key-authenticated routes) to confirm a request was really
 * signed by the holder of a given key's private half.
 *
 * ACCEPTS HIGH-S, which is load-bearing rather than lax. The ledger verifies
 * with OpenSSL, which accepts either form, and it PRODUCES high-S signatures
 * freely - so a strict check here would be stricter than the chain it fronts
 * and would reject signatures the ledger itself honours. Bouncy Castle,
 * python-ecdsa and Go's crypto/ecdsa all emit whichever `s` the maths
 * produced, so roughly HALF of such a caller's requests would fail:
 * intermittent auth failure, the worst presentation of a format mismatch.
 * This package had exactly that bug until it was fixed.
 *
 * While this module implemented ECDSA itself that meant passing
 * `{lowS: false}` to noble, whose default is to reject. The provider is
 * permissive already - measured against a deliberately constructed high-S
 * signature BEFORE delegating, because inheriting a stricter verifier would
 * have reintroduced the bug silently. `high-s-verification.test.ts` is the
 * standing guard; it builds the high-S form rather than hoping to meet one.
 */
export function verifyPayloadBase64(payload: unknown, signatureBase64: string, publicKeyHex: string): boolean {
  try {
    const message = typeof payload === 'string' ? payload : JSON.stringify(payload);
    return provider.verify(message, signatureBase64, {pkcs8pem: publicKeyHex.trim()}, 'secp256k1');
  } catch {
    // An exception is never a valid auth result, and an uncaught throw on the
    // auth path would surface as a 500 rather than a clean rejection.
    return false;
  }
}
