/**
 * THE ONE place a transaction's status is turned into words - the scanner's
 * lists and tx page, the web wallet and the phone's Activity all call this, so
 * a payout can never read "Confirmed" in one place and "Failed" in another.
 *
 * TWO SEPARATE IDEAS, deliberately not merged:
 * - the row's `status` says whether the LEDGER transaction committed;
 * - a withdrawal's `outcome` (Varnir.ConfirmWithdraw's billing record) says
 *   what happened to the L1 payout: 'sent', 'failed-on-chain' (included and
 *   failed, e.g. Tron OUT_OF_ENERGY or an EVM revert) or
 *   'failed-before-inclusion' (never mined: cancelled at the nonce, expired).
 * A failed outcome is ALWAYS refunded in full on the ledger (credit-only
 * model), so it reads "Failed — refunded", never "Confirmed": the confirmation
 * that recorded the failure is not a payout that landed.
 *
 * Pure and dependency-free; each surface maps `tone` to its own styling.
 */

/** Varnir.ConfirmWithdraw's recorded outcome for an L1 withdrawal. */
export type PayoutOutcome = 'sent' | 'failed-on-chain' | 'failed-before-inclusion';

export function isPayoutOutcome(v: unknown): v is PayoutOutcome {
  return v === 'sent' || v === 'failed-on-chain' || v === 'failed-before-inclusion';
}

/** The new-recipient hold's state, when the payment was held (effectiveHoldState). */
export type PayoutHoldState = 'held' | 'released' | 'released-early' | 'cancelled';

export interface PayoutStatusInput {
  /** The row's own status: did the ledger transaction commit (and, for a withdrawal, has its confirmation been recorded)? */
  status: 'pending' | 'confirmed' | 'failed';
  /** Only withdrawals have an outcome; absent/null for everything else and for rows recorded before it was stored. */
  outcome?: PayoutOutcome | string | null;
  /** 'withdrawal' makes a bare `failed` read "Failed — refunded" (every failed payout is refunded). */
  kind?: string | null;
  /** The new-recipient hold on this payment, if there is one. */
  hold?: PayoutHoldState | null;
  /**
   * Set when the network refused this payout at the gas estimate (e.g. the
   * recipient is a contract that does not accept coin sends): when the
   * gateways give up re-checking and refund it, as the reader should see it
   * (shown verbatim, e.g. "10:20 UTC"). Absent/null: not refused.
   */
  refundAt?: string | null;
}

/** 'pending' amber, 'confirmed' green, 'failed' red, 'held' amber, 'cancelled' neutral. */
export type PayoutStatusTone = 'pending' | 'confirmed' | 'failed' | 'held' | 'cancelled';

export interface PayoutStatusView {
  tone: PayoutStatusTone;
  /** The headline badge text. */
  label: string;
  /** One plain sentence for a detail page, or null when the label says it all. */
  detail: string | null;
  /** Nothing about it will change any more (stop polling). */
  final: boolean;
}

export const FAILED_REFUNDED_LABEL = 'Failed — refunded';
export const AWAITING_REFUND_LABEL = 'Awaiting refund';

const REFUSED = 'The network refused this send to the recipient address (for example, a contract that does not accept coin sends)';

export function payoutStatus(input: PayoutStatusInput): PayoutStatusView {
  const {status, outcome, kind, hold, refundAt} = input;
  if (hold === 'held') {
    return {
      tone: 'held',
      label: 'Held',
      detail: 'The first payment to a new recipient waits 24 hours. Nothing has been sent yet.',
      final: false,
    };
  }
  if (hold === 'cancelled') {
    return {tone: 'cancelled', label: 'Cancelled', detail: 'Cancelled while held. Nothing was sent.', final: true};
  }
  if (refundAt) {
    if (outcome === 'failed-on-chain' || outcome === 'failed-before-inclusion' || status === 'failed') {
      return {
        tone: 'failed',
        label: FAILED_REFUNDED_LABEL,
        detail: `${REFUSED}, so the full amount was refunded to your balance and Varnir covered any network fee. Recorded on the ledger.`,
        final: true,
      };
    }
    // Accepted after all (or the ledger says it confirmed): the refusal no longer describes it.
    if (status === 'confirmed' || outcome === 'sent') return {tone: 'confirmed', label: 'Confirmed', detail: null, final: true};
    // No "until <time>": once the time has passed the refund-sign is in flight, and the sentence must stay true.
    return {
      tone: 'held',
      label: AWAITING_REFUND_LABEL,
      detail: `${REFUSED}. Varnir keeps re-checking it; if it is still refused at ${refundAt}, the full amount is refunded to your balance automatically.`,
      final: false,
    };
  }
  if (outcome === 'failed-on-chain') {
    return {
      tone: 'failed',
      label: FAILED_REFUNDED_LABEL,
      detail:
        'The payout was included on chain but failed. The full amount was refunded to your balance and Varnir covered the network fee. Recorded on the ledger.',
      final: true,
    };
  }
  if (outcome === 'failed-before-inclusion') {
    return {
      tone: 'failed',
      label: FAILED_REFUNDED_LABEL,
      detail:
        'The payout never made it into a block (cancelled or expired). The full amount was refunded to your balance. Recorded on the ledger.',
      final: true,
    };
  }
  if (status === 'failed') {
    return kind === 'withdrawal'
      ? {tone: 'failed', label: FAILED_REFUNDED_LABEL, detail: 'The payout failed and the full amount was refunded.', final: true}
      : {tone: 'failed', label: 'Failed', detail: null, final: true};
  }
  if (status === 'confirmed' || outcome === 'sent') {
    return {tone: 'confirmed', label: 'Confirmed', detail: null, final: true};
  }
  return {tone: 'pending', label: 'Pending', detail: null, final: false};
}
