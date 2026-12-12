import {signPayload} from './pq-keys.js';
import {signPayloadBase64, verifyPayloadBase64} from './secp-sign.js';

// The classical primitives live in secp-sign.ts, a leaf module, so pq-keys.ts
// can use them without importing this file: this file needs pq-keys'
// signPayload, and the two importing each other was a require cycle
// (Metro warned on every bundle). Re-exported so every existing import of
// them from here keeps working.
export {signPayloadBase64, verifyPayloadBase64};

/**
 * Builds the X-Varnir-* headers scanner-web's API-key-authenticated routes
 * expect (see the scanner's api-key-auth.ts) - the signed
 * message is `${routeTag}\n${timestamp}\n${bodyText}`, routeTag being a
 * fixed literal like "POST /api/invoices" (matching the server's own
 * constant, not derived from a URL) so a signature can't be replayed
 * against a different route. bodyText must be the exact string sent as
 * the request body - re-serializing a parsed object isn't guaranteed to
 * round-trip identically (key order), so callers should build bodyText
 * once and send that same string, not JSON.stringify it twice.
 *
 * PQ-aware: the message is signed through `signPayload`, which dispatches on
 * the private key's type - secp256k1 keys sign through the classical path
 * (byte-for-byte as before), Falcon-512 / ML-DSA-65 keys through the SDK
 * crypto provider. That is what lets a post-quantum ONBOARDING identity sign
 * the identity-owner routes (set a webhook, and anything else authenticated as
 * the identity itself) rather than as a separate scoped key.
 * `publicKeyHex` is sent on the wire UNCHANGED - tagged '<type>:<base64>' for
 * a post-quantum key, '0x'-hex for secp256k1 - so the server's `keyTypeOf`
 * resolves the type from the header and `verifyPayload` / `computeIdentity`
 * verify it the same way. A secp256k1 key, whether it is the onboarding key or
 * a separate off-ledger one, still signs through the classical path here.
 */
export function buildApiKeyAuthHeaders(
  routeTag: string,
  bodyText: string,
  publicKeyHex: string,
  privateKeyHex: string,
): { 'X-Varnir-Api-Key': string; 'X-Varnir-Timestamp': string; 'X-Varnir-Signature': string } {
  const timestamp = Date.now().toString();
  const message = `${routeTag}\n${timestamp}\n${bodyText}`;
  const signature = signPayload(message, privateKeyHex);
  return {
    'X-Varnir-Api-Key': publicKeyHex,
    'X-Varnir-Timestamp': timestamp,
    'X-Varnir-Signature': signature,
  };
}
