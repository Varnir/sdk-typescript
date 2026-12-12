/**
 * END TO END for the X-Varnir-* header-auth WIRE CONTRACT across key types.
 *
 * scanner-web's server (the scanner's api-key-auth.ts) authenticates
 * createInvoice / setWebhookUrl / deleteWebhookUrl / getWebhookSettings by:
 *   1. reconstructing `${routeTag}\n${timestamp}\n${bodyText}`,
 *   2. `verifyPayload(message, signature, xVarnirApiKey)`, and
 *   3. for the identity-owner routes, `computeIdentity(xVarnirApiKey) === owner`.
 *
 * The CLIENT builds those headers through `buildApiKeyAuthHeaders`, which signs
 * with `signPayload` and puts the caller's `publicKeyHex` on the wire verbatim.
 * This test drives the REAL client path (VarnirClient.setWebhookUrl ->
 * buildApiKeyAuthHeaders) and runs the REAL server verification primitives
 * (verifyPayload + computeIdentity) against the captured header, for both a
 * post-quantum Falcon-512 onboarding identity and a classical secp256k1 one.
 *
 * Before Falcon support, step 2 used secp256k1-only verification and step 1's
 * signer was secp256k1-only, so a Falcon identity could neither sign nor be
 * verified on these routes - which blocked flipping scanner to Falcon-default.
 */
import {VarnirClient} from '../src/varnir-client';
import {verifyPayload, keyTypeOf} from '../src/pq-keys';

let failed = 0;
function check(behaviour: string, ok: boolean, detail?: string) {
  if (ok) console.log(`✔️  PASS  ${behaviour}`);
  else {
    failed++;
    console.error(`❌ FAIL  ${behaviour}${detail ? ` - ${detail}` : ''}`);
  }
}

const PUT_TAG = 'PUT /api/users/:id/webhook';

interface Captured {
  key: string;
  timestamp: string;
  signature: string;
  body: string;
}

/** Captures the X-Varnir-* headers the client actually sent, then answers plausibly. */
async function captureHeaders(identity: string, fn: () => Promise<unknown>): Promise<Captured> {
  const original = globalThis.fetch;
  let captured: Captured | null = null;
  globalThis.fetch = (async (_url: string, init?: {headers?: Record<string, string>; body?: string}) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const get = (name: string) => Object.entries(headers).find(([k]) => k.toLowerCase() === name)?.[1] ?? '';
    captured = {
      key: get('x-varnir-api-key'),
      timestamp: get('x-varnir-timestamp'),
      signature: get('x-varnir-signature'),
      body: init?.body ?? '',
    };
    return {
      ok: true,
      status: 200,
      json: async () => ({owner: identity, callback_url: 'https://example.test/hook', secret: 'abc'}),
    };
  }) as unknown as typeof globalThis.fetch;
  try {
    await fn();
  } finally {
    globalThis.fetch = original;
  }
  if (!captured) throw new Error('no request was made');
  return captured;
}

/** Exactly what api-key-auth.ts's requireIdentityOwner does with the captured header. */
function serverVerifyOwner(cap: Captured, routeTag: string, owner: string): boolean {
  const message = `${routeTag}\n${cap.timestamp}\n${cap.body}`;
  return verifyPayload(message, cap.signature, cap.key) && VarnirClient.computeIdentity(cap.key) === owner;
}

(async () => {
  // --- Post-quantum Falcon-512 identity ---
  {
    const own = VarnirClient.generateKey('falcon-512');
    const identity = VarnirClient.computeIdentity(own.publicKeyHex);
    const client = new VarnirClient({network: 'testnet', identity, privateKeyHex: own.privateKeyHex});
    const cap = await captureHeaders(identity, () => client.setWebhookUrl('https://example.test/hook'));

    check(
      'a Falcon-512 identity sends its TAGGED public key as x-varnir-api-key',
      cap.key === own.publicKeyHex && keyTypeOf(cap.key) === 'falcon-512',
      `sent ${cap.key.slice(0, 20)}...`,
    );
    check(
      'the server verifies a Falcon-512 header signature AND resolves its identity (requireIdentityOwner)',
      serverVerifyOwner(cap, PUT_TAG, identity),
    );
    check(
      'a Falcon-512 signature does not verify against a different Falcon key',
      verifyPayload(`${PUT_TAG}\n${cap.timestamp}\n${cap.body}`, cap.signature, VarnirClient.generateKey('falcon-512').publicKeyHex) === false,
    );
    check(
      'the server rejects a Falcon-512 signature claiming a different owner',
      serverVerifyOwner(cap, PUT_TAG, 'f'.repeat(64)) === false,
    );
  }

  // --- Classical secp256k1 identity (must still work unchanged) ---
  {
    const own = VarnirClient.generateKey('secp256k1');
    const identity = VarnirClient.computeIdentity(own.publicKeyHex);
    const client = new VarnirClient({network: 'testnet', identity, privateKeyHex: own.privateKeyHex});
    const cap = await captureHeaders(identity, () => client.setWebhookUrl('https://example.test/hook'));

    check(
      'a secp256k1 identity sends its 0x-hex public key as x-varnir-api-key',
      cap.key === own.publicKeyHex && keyTypeOf(cap.key) === 'secp256k1' && cap.key.startsWith('0x'),
      `sent ${cap.key.slice(0, 20)}...`,
    );
    check(
      'the server still verifies a secp256k1 header signature AND resolves its identity',
      serverVerifyOwner(cap, PUT_TAG, identity),
    );
  }

  if (failed) {
    console.error(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll PQ header-auth checks passed');
})();
