/**
 * WHICH key signs a call to Varnir's own API.
 *
 * This had no test, and the gap was not theoretical: a client handed a
 * narrowly-scoped key goes on signing EVERYTHING with it until something puts
 * the onboarding key back. When webhook settings gained their own
 * `webhooks:manage` scope, the playground's step 8 started failing with "does
 * not have the 'webhooks:manage' permission" - on a client whose owner was
 * still holding the onboarding key that would have been allowed. Nothing in
 * this package could have caught that, because nothing asserted which key
 * goes on the wire.
 *
 * So these tests read the actual `x-varnir-api-key` header rather than
 * inspecting private state - that header is what the server authorises
 * against, and it is the thing that was wrong.
 */
import {VarnirClient} from '../src/varnir-client';
import {verifyPayloadBase64} from '../src/manual-sign';

let failed = 0;
function check(behaviour: string, ok: boolean, detail?: string) {
  if (ok) console.log(`✔️  PASS  ${behaviour}`);
  else {
    failed++;
    console.error(`❌ FAIL  ${behaviour}${detail ? ` - ${detail}` : ''}`);
  }
}

// Explicit secp256k1: this file is about WHICH key signs a call, so it pins the
// classical scheme to keep the assertions about key SELECTION, not key type.
// The header-auth path itself is now PQ-aware (buildApiKeyAuthHeaders signs via
// signPayload, the server verifies via verifyPayload) - a Falcon-512 identity
// authenticating these routes end to end is covered in pq-header-auth.test.ts.
// Both the onboarding key and the attached key exercised here are secp256k1,
// so re-verifying with verifyPayloadBase64 below is exactly right for them.
const own = VarnirClient.generateKey('secp256k1');
const ownPrivate = own.privateKeyHex;
const ownPublic = own.publicKeyHex;
const identity = VarnirClient.computeIdentity(ownPublic);

const api = VarnirClient.generateKey('secp256k1');
const apiPrivate = api.privateKeyHex;
const apiPublic = api.publicKeyHex;

// The literal route tag the SDK signs over - a PATTERN, not the resolved
// path. Reconstructing it with the identity substituted in produced a
// signature that never verified, which is precisely the mismatch this
// verification exists to catch.
const PUT_TAG = 'PUT /api/users/:id/webhook';

/** Captures the key a request was signed with, and answers plausibly enough to get past the client. */
interface Captured {
  keys: string[];
  /** Every request re-verified: does the signature actually come from the advertised key? */
  verified: boolean[];
  restore: () => void;
}

function captureSigningKey(routeTag: string): Captured {
  const keys: string[] = [];
  const verified: boolean[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init?: {headers?: Record<string, string>}) => {
    // Case-insensitive, the way a real server reads a header. The SDK sends
    // `X-Varnir-Api-Key`; matching only the lowercase spelling silently
    // recorded "(none)" for every request and made this whole file assert
    // nothing.
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const get = (name: string) =>
      Object.entries(headers).find(([k]) => k.toLowerCase() === name)?.[1];
    const publicKey = get('x-varnir-api-key') ?? '(none)';
    keys.push(publicKey);
    // buildApiKeyAuthHeaders takes the two halves as SEPARATE positional
    // arguments, so a mismatched pair advertises one key and signs with
    // another - every real request 401s while a header-only assertion still
    // passes. Re-verifying here is what makes this file about signing.
    const timestamp = get('x-varnir-timestamp') ?? '';
    const signature = get('x-varnir-signature') ?? '';
    const message = `${routeTag}\n${timestamp}\n${(init as {body?: string})?.body ?? ''}`;
    verified.push(publicKey !== '(none)' && verifyPayloadBase64(message, signature, publicKey));
    return {
      ok: true,
      status: 200,
      json: async () => ({owner: identity, callback_url: 'https://example.test/hook', secret: 'abc'}),
    };
  }) as unknown as typeof globalThis.fetch;
  return {keys, verified, restore: () => { globalThis.fetch = original; }};
}

/** Restores fetch even when the call under test throws, so a stub cannot leak into later blocks. */
async function withCapture<T>(routeTag: string, fn: (cap: Captured) => Promise<T>): Promise<Captured> {
  const cap = captureSigningKey(routeTag);
  try {
    await fn(cap);
  } finally {
    cap.restore();
  }
  return cap;
}

(async () => {
  {
    const client = new VarnirClient({network: 'testnet', identity, privateKeyHex: ownPrivate});
    const cap = await withCapture(PUT_TAG, () => client.setWebhookUrl('https://example.test/hook'));
    check(
      'a client with only its onboarding key signs with that key',
      cap.keys[0] === ownPublic && cap.verified[0] === true,
      `signed with ${cap.keys[0]?.slice(0, 16)}...`,
    );
  }

  {
    // The documented adoption, asserted rather than assumed - it is the
    // behaviour the whole trap rests on.
    const client = new VarnirClient({network: 'testnet', identity, privateKeyHex: ownPrivate});
    client.useApiKey({privateKeyHex: apiPrivate, publicKeyHex: apiPublic});
    const cap = await withCapture(PUT_TAG, () => client.setWebhookUrl('https://example.test/hook'));
    check(
      'an adopted API key takes over signing, even for unrelated calls',
      cap.keys[0] === apiPublic && cap.verified[0] === true,
      `signed with ${cap.keys[0]?.slice(0, 16)}...`,
    );
  }

  {
    // THE REGRESSION. Without useOwnKey there was no way back, so a scoped
    // key kept signing calls its scope was never meant to cover.
    const client = new VarnirClient({network: 'testnet', identity, privateKeyHex: ownPrivate});
    client.useApiKey({privateKeyHex: apiPrivate, publicKeyHex: apiPublic});
    client.useOwnKey();
    const cap = await withCapture(PUT_TAG, () => client.setWebhookUrl('https://example.test/hook'));
    check(
      'useOwnKey puts the onboarding key back in charge',
      cap.keys[0] === ownPublic && cap.verified[0] === true,
      `signed with ${cap.keys[0]?.slice(0, 16)}...`,
    );
  }

  {
    const client = new VarnirClient({
      network: 'testnet',
      identity,
      apiKey: {privateKeyHex: apiPrivate, publicKeyHex: apiPublic},
    });
    let threw = false;
    try {
      client.useOwnKey();
    } catch {
      threw = true;
    }
    check(
      'useOwnKey throws on an API-key-only client rather than silently doing nothing',
      threw,
      'such a client never had an onboarding key, so quietly continuing would surface as a confusing permission error one call later',
    );
  }

  {
    // Repeated calls must not resurrect a cleared key.
    const client = new VarnirClient({network: 'testnet', identity, privateKeyHex: ownPrivate});
    client.useApiKey({privateKeyHex: apiPrivate, publicKeyHex: apiPublic});
    client.useOwnKey();
    const cap = await withCapture(PUT_TAG, async () => {
      await client.setWebhookUrl('https://example.test/hook');
      await client.setWebhookUrl('https://example.test/hook2');
    });
    check(
      'the onboarding key stays in charge across later calls',
      cap.keys.every((k) => k === ownPublic) && cap.verified.every(Boolean),
      `signed with ${cap.keys.map((k) => k.slice(0, 8)).join(', ')}`,
    );
  }

  {
    const client = new VarnirClient({
      network: 'testnet',
      identity,
      apiKey: {privateKeyHex: apiPrivate, publicKeyHex: apiPublic},
    });
    const cap = await withCapture(PUT_TAG, () => client.setWebhookUrl('https://example.test/hook'));
    check(
      'an API-key-only client signs with its API key',
      cap.keys[0] === apiPublic && cap.verified[0] === true,
    );
  }

  {
    let threw = false;
    const client = new VarnirClient({
      network: 'testnet',
      identity,
      apiKey: {privateKeyHex: apiPrivate, publicKeyHex: apiPublic},
    });
    try {
      (client as unknown as {useApiKey: (k?: unknown) => void}).useApiKey(undefined);
    } catch {
      threw = true;
    }
    check(
      'useApiKey refuses a malformed key pair instead of bricking the client',
      threw,
      'without the guard this left the client with no signing key at all and no way back',
    );
  }

  if (failed) {
    console.error(`\n${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('\nAll API-key signing checks passed');
})();
