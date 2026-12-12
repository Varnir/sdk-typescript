/**
 * The new-recipient withdrawal hold (the new-recipient hold design): the
 * types `VarnirClient` reports a hold with, and the pure parsing and key
 * rules behind them. No I/O here - `varnir-client.ts` does the reads and
 * writes and calls into this.
 *
 * Every shape here is the one `Varnir.CryptoTransfer` writes (both contract
 * trees, `// ---- new-address-hold` block): the `hold` block on an
 * `l1.presign` or `l2.hold` stream, what `returnToRemote` carries, and the
 * identity's `withdrawHold` setting. The contract is inert until its kill
 * switch (`newAddressHold.enabled` in contract data) is turned on; until then
 * nothing on the ledger carries a `hold`, so every parser here answers null
 * and no caller's behaviour changes.
 */

/**
 * Where a hold stands.
 *  - `held`            nothing has gone out yet; cancel or speed-up still possible.
 *  - `released-early`  the owner redeemed the emailed code with the owner key.
 *  - `released`        `until` has passed. Implicit on the ledger (its state
 *                      still says `held`); worked out here from the clock.
 *  - `cancelled`       the full amount (and a native withdrawal's gas hold)
 *                      went back to the sender's balance.
 */
export type TransferHoldState = 'held' | 'released-early' | 'cancelled' | 'released';

/**
 * A payment the ledger accepted and debited, but is holding for 24 hours
 * because it is this identity's first payment to that recipient. See
 * `VarnirTransfer.hold`.
 */
export interface TransferHold {
  /** The hold's own stream id: the `l1.presign` for a withdrawal, the `l2.hold` for a ledger transfer. What `speedUpTransfer`/`cancelHeldTransfer` take. */
  id: string;
  /** ISO instant the hold ends by itself, judged on the ledger's consensus clock. */
  until: string;
  state: TransferHoldState;
  reason: 'new-address';
  /**
   * Whether the owner was emailed the cancel link and speed-up code: `true`
   * once the gateway recorded the send, `false` when there is no email on
   * file (then speed-up is impossible and the hold runs its full 24 hours),
   * `null` when not known yet - the email goes out a few seconds after the
   * send, so a fresh send result is usually `null`.
   */
  emailed: boolean | null;
  /** `'l1'` for an on-chain withdrawal, `'l2'` for a transfer on the Varnir ledger. */
  kind: 'l1' | 'l2';
  /** Wrong speed-up codes left before speed-up locks for good (5 in all). 0 means only the full 24 hours or a cancel remain. */
  attemptsLeft: number;
}

/** Hold length: the contract's HOLDMS. */
export const HOLD_MS = 24 * 60 * 60 * 1000;

/** How long turning the protection off takes: the contract's HOLDDISABLEDELAYMS. */
export const HOLD_DISABLE_DELAY_MS = 24 * 60 * 60 * 1000;

/** Wrong speed-up codes before speed-up locks: the contract's HOLDMAXATTEMPTS. */
export const HOLD_MAX_ATTEMPTS = 5;

/** Items per `holdlearn` transaction: the contract's HOLDLEARNMAX, counting `$r.sign<N>` streams and `umids` together. */
export const HOLD_LEARN_BATCH = 20;

/**
 * The speed-up code's shape: 16 characters from Varnir.Recovery's alphabet
 * (no 0/1/I/L/O) - the contract's HOLDCODE_PATTERN, which is Recovery's
 * CODE_PATTERN.
 */
export const HOLD_CODE_PATTERN = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{16}$/;

/** Upper-cased, spaces and dashes removed - the same normalisation Varnir.Recovery applies to a guardian code. */
export function normaliseHoldCode(code: string): string {
  return typeof code === 'string' ? code.toUpperCase().replace(/[\s-]/g, '') : '';
}

/** Whether a code could possibly be right, after normalising. A code that fails this is never sent, so it never costs an attempt. */
export function isPlausibleHoldCode(code: string): boolean {
  return HOLD_CODE_PATTERN.test(normaliseHoldCode(code));
}

/**
 * The network half of a known-recipient key: Varnir.CryptoTransfer's own
 * `canonicalNetwork()`, copied (TRX-NILE and niles are one network). Not
 * `toCanonical` from networks.ts - that maps onto the SDK's chain names,
 * and the key must match what the contract writes.
 */
export function holdKeyNetwork(network: string): string {
  const lower = String(network).toLowerCase();
  switch (lower) {
    case 'trx-nile':
    case 'niles':
      return 'niles';
    case 'trx-shasta':
    case 'shasta':
      return 'shasta';
    default:
      return lower;
  }
}

/**
 * The `withdrawHold.known` key for an L1 address: `${network}:${address}`,
 * with an EVM address lower-cased and anything else (Tron, Solana base58)
 * kept exactly - the contract's holdL1Key (the address is trimmed first).
 */
export function withdrawalHoldKey(network: string, address: string): string {
  const trimmed = String(address).trim();
  const addr = /^0x[0-9a-fA-F]{40}$/.test(trimmed) ? trimmed.toLowerCase() : trimmed;
  return `${holdKeyNetwork(network)}:${addr}`;
}

/** The `withdrawHold.known` key for a Varnir identity paid on the ledger - the contract's holdLedgerKey. */
export function ledgerHoldKey(identity: string): string {
  return `ledger:${String(identity).toLowerCase()}`;
}

function isoOrNull(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null;
  return Number.isNaN(Date.parse(value)) ? null : value;
}

/**
 * Reads a raw `hold` block into a `TransferHold`, or null when it is not one.
 *
 * The contract's block is `{id, kind, reason, key, at, until, state,
 * failedAttempts, codeHash?, cancelHash?, notify?: {claimedBy, claimedAt,
 * sentAt?, resendId?}, releasedAt?, releasedReason?, cancelledAt?,
 * cancelledBy?}`. `state` is `held`, `released-early` (speed-up),
 * `released` (an elapsed ledger hold a gateway released) or `cancelled`.
 * The ledger never records "no email on file" - only that one was sent - so
 * `emailed` is `true` or `null` here; `false` comes from the scanner.
 *
 * Fails safe: an unknown `state` reads as `held`, never as released, so a
 * shape change can only make a payment look less settled than it is.
 */
export function parseTransferHold(
  raw: unknown,
  fallback: {id?: string; kind?: 'l1' | 'l2'},
  now: number = Date.now(),
): TransferHold | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const hold = raw as Record<string, unknown>;
  const until = isoOrNull(hold.until);
  if (!until) return null;
  const id =
    typeof hold.id === 'string' && hold.id
      ? hold.id
      : typeof hold.stream === 'string' && hold.stream
        ? hold.stream
        : fallback.id;
  if (!id) return null;

  let state: TransferHoldState;
  switch (hold.state) {
    case 'cancelled':
      state = 'cancelled';
      break;
    case 'released-early':
      state = 'released-early';
      break;
    case 'released':
      state = 'released';
      break;
    default:
      // "released" is implicit on the ledger: the state stays "held" and the
      // consensus clock passing `until` is what lets the release through.
      state = Date.parse(until) <= now ? 'released' : 'held';
  }

  const notify = hold.notify && typeof hold.notify === 'object' ? (hold.notify as Record<string, unknown>) : null;
  const emailed = notify && typeof notify.sentAt === 'string' && notify.sentAt ? true : null;

  const failed = typeof hold.failedAttempts === 'number' && Number.isFinite(hold.failedAttempts) ? hold.failedAttempts : 0;
  const kind = hold.kind === 'l1' || hold.kind === 'l2' ? hold.kind : (fallback.kind ?? 'l1');
  return {
    id,
    until,
    state,
    reason: 'new-address',
    emailed,
    kind,
    attemptsLeft: Math.max(0, HOLD_MAX_ATTEMPTS - Math.max(0, Math.floor(failed))),
  };
}

/**
 * Which kind of hold a stream document is: an `l1.presign` carries the
 * withdrawal's `toAddress`/`wallet`; an `l2.hold` carries neither (its
 * recipient is `to`, a named wallet `recipientWallet`). The contract also
 * writes `hold.kind`, which parseTransferHold prefers over this.
 */
export function holdKindOfDoc(doc: Record<string, unknown>): 'l1' | 'l2' {
  return typeof doc.toAddress === 'string' || typeof doc.wallet === 'string' || typeof doc.preSignedStream === 'string'
    ? 'l1'
    : 'l2';
}

/**
 * The invoice wallet a held ledger payment of an invoice reserves, or null for
 * any other hold. A held `payinvoice` (Varnir.CryptoTransfer, plan
 * 2026-11-27-invoices-paid-by-ledger-transfer.md §6) records `invoice: {id,
 * wallet, key, tenantId}` on its `l2.hold` stream, and the contract refuses a
 * cancel or release of that hold unless it names this wallet as `$o.wallet`,
 * so the reservation on the wallet's index entry is cleared in the same
 * transaction.
 */
export function heldInvoiceWallet(doc: unknown): string | null {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
  const invoice = (doc as Record<string, unknown>).invoice;
  if (!invoice || typeof invoice !== 'object' || Array.isArray(invoice)) return null;
  const wallet = (invoice as Record<string, unknown>).wallet;
  return typeof wallet === 'string' && wallet ? wallet : null;
}

/**
 * The hold a transaction's `$responses` report, if any.
 *
 * What the contract returns: a held withdrawal's `{hex, layer2, hold}`, a
 * held transfer's `[{id, partitions}, {id: holdId, hold}]`, and
 * `{hold}` from holdrelease (a wrong code too, with its failedAttempts) and
 * holdcancel. So this looks one level into each response, and into arrays,
 * for an object with a `hold` block; the block always carries its own `id`.
 * Without one, the caller falls back to reading the streams the transaction
 * created.
 */
export function holdFromResponses(
  responses: unknown,
  kind: 'l1' | 'l2',
  now: number = Date.now(),
): TransferHold | null {
  if (!Array.isArray(responses)) return null;
  const visit = (value: unknown, depth: number): TransferHold | null => {
    if (!value || typeof value !== 'object' || depth > 2) return null;
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = visit(item, depth + 1);
        if (found) return found;
      }
      return null;
    }
    const record = value as Record<string, unknown>;
    if (record.hold && typeof record.hold === 'object') {
      const parsed = parseTransferHold(record.hold, {id: typeof record.id === 'string' ? record.id : undefined, kind}, now);
      if (parsed) return parsed;
    }
    return null;
  };
  for (const response of responses) {
    const found = visit(response, 0);
    if (found) return found;
  }
  return null;
}

/**
 * The protection setting as read off the identity stream (`withdrawHold`).
 * See `VarnirClient.getWithdrawalHoldSetting`.
 */
export interface WithdrawalHoldSetting {
  /** Whether new recipients are held right now. */
  enabled: boolean;
  /** When a turn-off takes effect, while it is still pending (in the future); else null. Turning it back on before then cancels it. */
  disableAt: string | null;
  /** Whether the identity has ever written a setting. `false` means the default applies: off until the owner turns it on. */
  configured: boolean;
  /** The known-recipient keys (`withdrawalHoldKey` / `ledgerHoldKey`) that are settled - not a pending entry still inside its own hold. */
  known: string[];
}

/**
 * Reads `withdrawHold` off an identity stream document.
 *
 * The contract stores `withdrawHold: {enabled, disableAt?, known}`. A
 * turn-off is written as `{enabled: false, disableAt}` and applies only from
 * `disableAt` (the contract's holdProtectionOn): `disableAt` still in the
 * future -> on now, off from then; `disableAt` passed, or `enabled: false`
 * with no `disableAt` -> off. Turning it on writes `{enabled: true}` and
 * drops `disableAt`. Off until turned on (design Section 2c): an absent
 * block, or one without `enabled: true` (holdlearn alone writes one), reads
 * as off.
 */
export function readWithdrawalHoldSetting(stream: unknown, now: number = Date.now()): WithdrawalHoldSetting {
  const block =
    stream && typeof stream === 'object' && (stream as Record<string, unknown>).withdrawHold &&
    typeof (stream as Record<string, unknown>).withdrawHold === 'object'
      ? ((stream as Record<string, unknown>).withdrawHold as Record<string, unknown>)
      : null;
  const known: string[] = [];
  const knownMap = block?.known && typeof block.known === 'object' ? (block.known as Record<string, unknown>) : {};
  for (const [key, entry] of Object.entries(knownMap)) {
    const until = entry && typeof entry === 'object' ? isoOrNull((entry as Record<string, unknown>).until) : null;
    // A pending entry becomes known only once its own hold has run out.
    if (!until || Date.parse(until) <= now) known.push(key);
  }
  if (!block) return {enabled: false, disableAt: null, configured: false, known};
  const disableAt = isoOrNull(block.disableAt);
  if (disableAt) {
    const pending = Date.parse(disableAt) > now;
    return {enabled: pending, disableAt: pending ? disableAt : null, configured: true, known};
  }
  return {enabled: block.enabled === true, disableAt: null, configured: true, known};
}
