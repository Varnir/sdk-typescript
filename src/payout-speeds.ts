// The payout speeds, split out of varnir-client.ts so a wallet page that only shows or picks a speed does not load the
// client and its signers with it. varnir-client.ts re-exports both.

/**
 * The payout speeds an L1 withdrawal can ask for, in the order a picker
 * should show them (slowest and cheapest first). See `SendOptions.speed`.
 */
export const PAYOUT_SPEEDS = ['economy', 'standard', 'instant'] as const;

/** One of `PAYOUT_SPEEDS`. See `SendOptions.speed`. */
export type PayoutSpeed = (typeof PAYOUT_SPEEDS)[number];

/**
 * The speed a Bitcoin payout is held and signed at when the signed `$i`
 * carries none: Varnir.CryptoTransfer's btcPreSignHold default. On Bitcoin
 * the speed is not only recorded - it sets the fee-rate cap the ledger holds
 * and minigate signs at - so `send()` puts `SendOptions.speed` into `$i`
 * there, and an omitted speed means this one.
 */
export const BITCOIN_DEFAULT_PAYOUT_SPEED: PayoutSpeed = 'instant';
