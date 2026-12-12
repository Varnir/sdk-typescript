import {WebCryptoProvider} from '@activeledger/sdk-web';

/**
 * The one Activeledger crypto provider this package signs and verifies
 * through, for every key type.
 *
 * Stateless — it holds no key material, it is a dispatcher over
 * `@noble/curves` and `@noble/post-quantum` — so a single shared instance is
 * safe and avoids re-allocating per signature.
 *
 * It lives in its own module rather than in `pq-keys.ts` because
 * `manual-sign.ts` needs it too and `pq-keys.ts` already imports from there.
 * Two instances would work; one import cycle would not.
 *
 * Workers-safe, which is the whole reason this package can delegate at all:
 * the provider signs through pure-JS noble plus `crypto.getRandomValues`, with
 * no `crypto.createSign`, no PEM parsing and no `fs`. `@activeledger/
 * activecrypto`'s own path does go through `crypto.createSign` with a
 * PEM-parsed key, which throws "Cannot sign with secp256k1 supplied PEM"
 * under Cloudflare Workers' `nodejs_compat` shim — that failure is why this
 * package carried its own ECDSA implementation until the provider existed.
 */
export const provider = new WebCryptoProvider();
