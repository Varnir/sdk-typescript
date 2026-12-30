// The permission names, split out of varnir-client.ts so a wallet page that only checks or lists them does not load the
// client and its signers with it. varnir-client.ts re-exports both.

/**
 * The permission vocabulary a key can be scoped to.
 *
 * NOT an artefact of the retired D1 api_keys store, despite the name. These
 * are the scopes a LEDGER key carries: `KeyScope` is built from this,
 * `addKey({scopes})` writes exactly these literals into the key's on-ledger
 * restrictions, and scanner-web's ledger-key header auth checks them. The name
 * is historical; renaming it would be a break with nothing behind it.
 *
 * scanner-web re-declares the same list on its own side (this package can't
 * import server-side code), so the two have to stay in sync by hand.
 */
export const API_KEY_PERMISSIONS = [
  'invoices:create',
  'webhooks:manage',
  'payments:send',
  'treasury:approve',
] as const;
export type ApiKeyPermission = (typeof API_KEY_PERMISSIONS)[number];
