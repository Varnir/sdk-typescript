/**
 * The tenant membership record Varnir.Tenants `join` writes on a user's own
 * identity stream (`tm`). Since 2026-11-07 (testnet contract tree) it is
 * `{h, issued, expires, m}`: `h` is the opaque hash the ledger checks, `m` is
 * the tenant master's stream id (for a sub-tenant, its own master). Older
 * records have no `m`.
 */

const HEX64 = /^[0-9a-f]{64}$/;

/**
 * The tenant master id a membership record names (`tm.m`), or null for an
 * older record without one, a malformed value, or no record. Pass the `tm`
 * field of an identity stream (`getIdentityStream()`), not the whole stream.
 */
export function membershipMasterOf(tm: unknown): string | null {
  if (typeof tm !== 'object' || tm === null || Array.isArray(tm)) return null;
  const m = (tm as {m?: unknown}).m;
  return typeof m === 'string' && HEX64.test(m) ? m : null;
}
