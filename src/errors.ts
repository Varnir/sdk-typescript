/**
 * The stable error taxonomy every Varnir SDK port converges on.
 *
 * This implements section 6 ("Error taxonomy") of the SDK core contract
 * (https://docs.varnir.site/sdk/core-contract). Before this, an error was either a
 * `LedgerRejection` carrying only free-text `message`, or a plain `Error`
 * thrown client-side - so the only way to branch on WHY something failed was
 * to match on English strings, which drifts the moment a contract reword lands.
 *
 * `VarnirError` adds a stable, machine-checkable `code` WITHOUT changing the
 * message: it extends `Error`, and `.message` is preserved verbatim, so an
 * existing `catch (e) { e.message }` keeps working unchanged. Callers that want
 * to branch on the failure kind read `.code` instead of the string.
 *
 * Zero dependencies on purpose (like @varnir/network-codes): this module is
 * imported by send-to-any-node.ts, which stays platform-agnostic. (The one
 * import below is type-only and erased at compile time.)
 */

import type {PlanLimitRefusal} from '@varnir/plan-limits';

/**
 * The stable failure kinds. See core-contract.md section 6 for the exhaustive
 * message-to-code survey each of these was derived from.
 *
 * - `INSUFFICIENT_BALANCE` the signer's L2 balance can't cover the debit.
 * - `NOT_OWNER`            the signing key lacks the stake/authority.
 * - `ALREADY_SETTLED`      the target already reached a terminal state.
 * - `EXPIRED`              past the object's own validity window - an order,
 *                          a treasury proposal, or (Activeledger 4.8.0+) an
 *                          AUTHORITY KEY that has passed its own `expire`.
 *                          The last is the engine's own rejection 1235, kept
 *                          apart from 1220 "Signature Incorrect" so "your key
 *                          lapsed" cannot read as "that is not your key".
 * - `TREASURY_GATED`       blocked by the propose/confirm separation of duties
 *                          (NOT the "silent success" proposal - see note below).
 * - `CONTRACT_REJECTED`    any other contract-level "no" (the fallback bucket).
 * - `NOT_FOUND`            a referenced id doesn't exist / isn't the type expected.
 * - `VALIDATION`           malformed request, caught client-side or by the
 *                          contract's own format checks.
 * - `NODE_UNREACHABLE`     no node/gateway answered, or all timed out. For a
 *                          read, nothing happened (`retryable: true`). For a
 *                          submitted write, a node may have committed it and
 *                          lost the reply: `retryable` is false, check the
 *                          result before calling again.
 * - `POLICY_PER_TX_EXCEEDED`     a spend-policy rule refused the movement:
 *                                the amount exceeds the key's per-tx ceiling.
 * - `POLICY_ASSET_DENIED`        a spend-policy rule refused the movement:
 *                                the asset isn't on the key's allowlist.
 * - `POLICY_RECIPIENT_DENIED`    a spend-policy rule refused the movement:
 *                                the recipient isn't on the key's allowlist.
 * - `POLICY_PERIOD_CAP_EXCEEDED` a spend-policy rule refused the movement:
 *                                the rolling-window cap is exhausted.
 * - `POLICY_COSIGN_REQUIRED`     a SWAP leg was refused because it exceeds the
 *                                key's co-sign threshold. NOT raised for a
 *                                `send()` - see the second note below before
 *                                branching on this.
 * - `SCOPE_DENIED`               the key lacks the off-ledger scope for this
 *                                REST route.
 * - `IDENTITY_RECOVERED`         an OUTGOING transaction named a tombstoned
 *                                identity: social recovery migrated it to a
 *                                successor (Varnir.Recovery finalize). The
 *                                rejection names the new identity id, which
 *                                `VarnirError.newIdentity` exposes so a
 *                                caller can redirect rather than just retry.
 *                                An INCOMING credit to the same identity is
 *                                NOT refused (it lands and is later swept),
 *                                so this code is only ever seen on a send.
 * - `REPEAT_PAYMENT`             an identical payment (same sender, asset, raw
 *                                amount, recipient and ref) committed within
 *                                the last 10 minutes; `.priorUmid` and
 *                                `.priorAt` name it. Not blindly retryable:
 *                                resend with `repeat: true` (owner key only)
 *                                or a different `ref`.
 * - `WITHDRAWAL_HELD`            the payment is held by the new-recipient
 *                                protection (first payment to this recipient)
 *                                and nothing has gone out yet. `.holdUntil`
 *                                names when it releases by itself. Raised by
 *                                the ledger for a sign attempted while held,
 *                                and by `waitForTransfer` instead of polling
 *                                for 24 hours.
 * - `HOLD_CODE_INVALID`          the speed-up code is not a code at all (wrong
 *                                length or characters). A well-formed wrong
 *                                code is NOT an error: the ledger counts it and
 *                                `speedUpTransfer` reports `released: false`.
 * - `HOLD_SPEEDUP_LOCKED`        five wrong codes: speed-up is locked and the
 *                                hold runs its full term (cancel still works).
 * - `HOLD_OWNER_KEY_REQUIRED`    speeding up a hold, or turning the protection
 *                                off, needs the identity's owner key (stake
 *                                100). Agent and treasury keys are refused.
 * - `HOLD_NOT_ACTIVE`            the hold is no longer `held`: it was already
 *                                released, sped up or cancelled.
 * - `TRADING_OFF`                one side of a swap, fill or market match has
 *                                "This account can trade" turned off. The
 *                                message names the party: it may be the other one.
 * - `TRADING_OWNER_KEY_REQUIRED` turning trading on or off needs the
 *                                identity's owner key, both ways.
 * - `TRADING_NOT_PENDING`        there is no pending turn-on (left) to cancel.
 * - `PROTECTED_FEE_TOO_HIGH`     new-recipient protection is on and the
 *                                tenancy's fee is more than 3% of this payment.
 * - `PROTECTED_FEE_LIMIT`        new-recipient protection is on and the day's
 *                                tenancy fees on this asset reached 3% of its
 *                                balance. The message names when the day began.
 * - `PLAN_LIMIT`                 an off-ledger plan cap refused a create
 *                                (invoice, resting order): the server's
 *                                `plan_limit` body, whose facts
 *                                `VarnirError.planLimit` carries (limit,
 *                                planId, count, cap). Not retryable as-is:
 *                                free up room first. When `planLimit.stale`
 *                                is set the plan couldn't be read and Free's
 *                                caps stood in - that one is worth a retry
 *                                shortly. TypeScript SDK only for now; the
 *                                other ports see the same 403 body.
 * - `OUTCOME_UNKNOWN`            the transaction COMMITTED (`.committedUmid`),
 *                                but what it created could not be read back
 *                                in time (read-after-write lag), so whether
 *                                it moved money or is held for co-sign is not
 *                                known yet. NOT "nothing happened": never
 *                                resend. Confirm first (getTransferProposal
 *                                on the created stream, or the transaction
 *                                history). Not retryable.
 * - `CHECK_NOT_ENABLED` .. `CHECK_UNAVAILABLE` the wallet-check codes, thrown
 *                                only as WalletCheckError subclasses
 *                                (wallet-check.ts), whose own `retry` field
 *                                says what to do; see
 *                                https://docs.varnir.site/sdk/wallet-check.
 * - `TENANT_NOT_MEMBER`          a tenant-tagged `transferOnLedger` (option
 *                                `tenant`) was refused client-side: the
 *                                sender's stream holds no membership record
 *                                (`tm`) for that tenant, or it was revoked.
 *                                Join the tenant first.
 * - `TENANT_MEMBERSHIP_EXPIRED`  no longer raised: there is no membership
 *                                lease (2026-11-30; `tm.expires` is not
 *                                read). Kept so existing code that
 *                                matches on it still compiles.
 * - `TENANT_NEEDS_GATEWAY`       the tenant signs every transfer (`live`
 *                                signing), so its tenant key must sign the
 *                                shard: send through the tenant gateway.
 * - `TENANT_READ_FAILED`         the tenant master, its parent or this
 *                                identity's own stream could not be read from
 *                                the ledger nodes: not found, no node gave a
 *                                usable answer (down, timed out, refused,
 *                                locked), or, with `nodeReadQuorum` >= 2,
 *                                fewer than that many nodes returned the same
 *                                state, so membership could not be checked.
 *                                Retryable once the id is right. Never
 *                                reported as TENANT_NOT_MEMBER.
 *                                The four TENANT_* codes are client-side
 *                                refusals, TypeScript SDK only for now.
 *
 * IMPORTANT: a treasury/AFX-gated `send()` is a SUCCESS (it returns a
 * `proposal`, not a throw) - it is NOT `TREASURY_GATED`. `TREASURY_GATED` is
 * only for an actual rejection of the propose/confirm rule (e.g. confirming
 * your own proposal). See core-contract.md section 6.1.
 *
 * IMPORTANT, and the same shape, for `POLICY_COSIGN_REQUIRED`: which contract
 * you are in decides whether it is thrown at all, so it is only half-catchable.
 *  - TRANSFERS (`send()`, Varnir.CryptoTransfer) DO NOT throw it. The
 *    "Co-sign over threshold" branch sets `requiresTreasury = true` and
 *    RESOLVES, so the transaction SUCCEEDS, moves no money, and comes back
 *    carrying a pending proposal for a co-signing key to confirm - exactly
 *    like the treasury case above. Detect that on the SUCCESS path
 *    (`VarnirTransfer.proposal`, i.e. the `requiresTreasury` outcome); a
 *    `catch` on `err.code === 'POLICY_COSIGN_REQUIRED'` will never fire for a
 *    co-sign-required send, so treating it as the only check silently reports
 *    a held transfer as sent.
 *  - SWAPS (Varnir.Swap: create/fill/match) DO throw it, and that is where
 *    this code actually comes from. A swap is atomic - there is no half-swap
 *    to escrow into the propose/confirm flow - so a give-leg above the
 *    threshold is safe-rejected outright instead of being held.
 * Both branches live in the ledger contracts, in
 * Varnir.CryptoTransfer and Varnir.Swap respectively.
 */
export type VarnirErrorCode =
  | 'INSUFFICIENT_BALANCE'
  | 'NOT_OWNER'
  | 'ALREADY_SETTLED'
  | 'EXPIRED'
  | 'TREASURY_GATED'
  | 'CONTRACT_REJECTED'
  | 'NOT_FOUND'
  | 'VALIDATION'
  | 'NODE_UNREACHABLE'
  | 'POLICY_PER_TX_EXCEEDED'
  | 'POLICY_ASSET_DENIED'
  | 'POLICY_RECIPIENT_DENIED'
  | 'POLICY_PERIOD_CAP_EXCEEDED'
  | 'POLICY_COSIGN_REQUIRED'
  | 'SCOPE_DENIED'
  | 'IDENTITY_RECOVERED'
  | 'REPEAT_PAYMENT'
  | 'WITHDRAWAL_HELD'
  | 'HOLD_CODE_INVALID'
  | 'HOLD_SPEEDUP_LOCKED'
  | 'HOLD_OWNER_KEY_REQUIRED'
  | 'HOLD_NOT_ACTIVE'
  // "This account can trade" and the protected account's fee limits. TypeScript SDK only for now.
  | 'TRADING_OFF'
  | 'TRADING_OWNER_KEY_REQUIRED'
  | 'TRADING_NOT_PENDING'
  | 'PROTECTED_FEE_TOO_HIGH'
  | 'PROTECTED_FEE_LIMIT'
  | 'PLAN_LIMIT'
  | 'OUTCOME_UNKNOWN'
  // Wallet check (`checkWallet` and its companions; wallet-check.ts). Thrown
  // as WalletCheckError subclasses, which carry the server's own error code,
  // the ref and retry guidance. TypeScript SDK only for now.
  | 'CHECK_NOT_ENABLED'
  | 'INSUFFICIENT_CREDITS'
  | 'QUOTE_EXPIRED'
  | 'HOLD_REJECTED'
  | 'PRICE_TOO_HIGH'
  | 'UPLOAD_REJECTED'
  | 'RATE_LIMITED'
  | 'CHARGE_PENDING'
  | 'CHECK_UNAVAILABLE'
  // Tenant-tagged transfers (`transferOnLedger({tenant})`; tenant-tag.ts).
  // Client-side refusals before anything is signed. TypeScript SDK only for now.
  | 'TENANT_NOT_MEMBER'
  | 'TENANT_MEMBERSHIP_EXPIRED'
  | 'TENANT_NEEDS_GATEWAY'
  | 'TENANT_READ_FAILED'
  // User pays token gas (the user-pays-token-gas design §3): a user-pays token withdrawal whose sender
  // cannot hold the network fee in the chain's native coin. Not transient: deposit the native coin, or withdraw
  // without the tenant tag. TypeScript SDK only for now (the other 8 are in the backlog).
  | 'INSUFFICIENT_NATIVE_FOR_FEE';

/** Matches Varnir.Recovery's `refuseRecoveredIdentity` outgoing rejection and captures the successor identity id. */
const IDENTITY_RECOVERED_PATTERN = /identity recovered\s*-\s*new identity is ([0-9a-f]{64})/i;

/** Varnir.CryptoTransfer's repeat-guard refusal; captures the prior umid and its ISO time. */
const REPEAT_PAYMENT_PATTERN =
  /repeat payment: identical to (\S+) at (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)/i;

/**
 * The new-recipient hold's refusals (the new-recipient hold design).
 *
 * Varnir.CryptoTransfer prefixes every one of these refusals with its code
 * (the convention the spend-policy rejections use - `throw
 * "POLICY_PER_TX_EXCEEDED"`), so the code name is what matches; the wording
 * patterns stay for older or hand-written messages. The contract's exact
 * strings are pinned in test/withdrawal-hold.test.ts:
 *  - `WITHDRAWAL_HELD: withdrawal held until <ISO>` (votePreSigned) and
 *    `WITHDRAWAL_HELD: transfer held until <ISO>` (an early elapsed release)
 *  - `HOLD_NOT_ACTIVE: hold was cancelled - ...`, `HOLD_NOT_ACTIVE: hold
 *    already cancelled`, `HOLD_NOT_ACTIVE: hold already released[ - ...]`
 *  - `HOLD_CODE_INVALID: invalid speed-up code`, `HOLD_CODE_INVALID: no
 *    speed-up code has been issued for this hold`
 *  - `HOLD_SPEEDUP_LOCKED: speed-up locked after 5 wrong codes`
 *  - `HOLD_OWNER_KEY_REQUIRED: speed-up needs the owner key`,
 *    `HOLD_OWNER_KEY_REQUIRED: turning the protection off needs the owner key`
 */
const WITHDRAWAL_HELD_UNTIL_PATTERN =
  /(?:withdrawal|transfer|payment)\s+held\s+until\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)/i;

/** Which hold code a rejection message names, or null. Checked before every broader bucket. */
function classifyHoldMessage(m: string): VarnirErrorCode | null {
  if (m.includes('hold_owner_key_required') || /(speed-?up|holdrelease|release|turn\w* (?:it )?off|disabl\w*|holdconfig)[^.]{0,60}needs? the owner key/.test(m)) {
    return 'HOLD_OWNER_KEY_REQUIRED';
  }
  if (m.includes('hold_speedup_locked') || /speed-?up (?:is )?locked/.test(m)) return 'HOLD_SPEEDUP_LOCKED';
  if (m.includes('hold_code_invalid') || /invalid (?:hold|speed-?up) code/.test(m) || /(?:hold|speed-?up) code (?:is )?invalid/.test(m)) {
    return 'HOLD_CODE_INVALID';
  }
  if (
    m.includes('hold_not_active') ||
    /hold (?:is )?not active/.test(m) ||
    /hold (?:already|was already) (?:released|cancel)/.test(m)
  ) {
    return 'HOLD_NOT_ACTIVE';
  }
  if (m.includes('withdrawal_held') || WITHDRAWAL_HELD_UNTIL_PATTERN.test(m) || /withdrawal (?:is )?held/.test(m)) {
    return 'WITHDRAWAL_HELD';
  }
  return null;
}

/** The ISO release time a WITHDRAWAL_HELD refusal names, or null. */
export function parseHeldUntil(message: string): string | null {
  const match = WITHDRAWAL_HELD_UNTIL_PATTERN.exec(message);
  return match ? match[1]! : null;
}

/** The prior payment a REPEAT_PAYMENT refusal names, or null for any other message. */
export function parseRepeatRefusal(message: string): {priorUmid: string; priorAt: string} | null {
  const match = REPEAT_PAYMENT_PATTERN.exec(message);
  return match ? {priorUmid: match[1]!, priorAt: match[2]!} : null;
}

/**
 * Which codes are BLINDLY retryable - i.e. the caller may make the same call
 * again without changing or checking anything. Per core-contract.md section
 * 6/7, that is ONLY `NODE_UNREACHABLE` (a node didn't answer; another might),
 * and not even that when the call submitted a write: calling again signs a NEW
 * transaction, and the first one may have committed. The places that submit
 * pass `retryable: false` for that. Everything else is either terminal, or
 * retryable only after the caller fixes the request.
 */
function isBlindlyRetryable(code: VarnirErrorCode): boolean {
  return code === 'NODE_UNREACHABLE';
}

/**
 * For the calls whose repeat the SDK itself makes safe (it finds what the first
 * call did instead of doing it twice): a submit nobody answered stays retryable.
 */
export function markRepeatSafe(error: unknown): void {
  if (error instanceof VarnirError && error.code === 'NODE_UNREACHABLE') (error as {retryable: boolean}).retryable = true;
}

/**
 * A Varnir SDK error with a stable `code`. Extends `Error`, so it is
 * catch-compatible with all existing code and `.message` is unchanged - the
 * `code`/`retryable` fields are purely additive.
 */
export class VarnirError extends Error {
  /** The stable failure kind. Branch on this instead of on `.message`. */
  readonly code: VarnirErrorCode;
  /**
   * True only when the same call may be made again without checking anything:
   * NODE_UNREACHABLE from a read, or before anything was sent. False when a
   * submitted write got no answer: it may have committed, and calling again
   * signs a new transaction, which can pay twice.
   */
  readonly retryable: boolean;
  /**
   * Set only when `code === 'IDENTITY_RECOVERED'`: the successor identity id
   * parsed out of the rejection message, so a caller can redirect to it
   * without its own regex on `.message`.
   */
  readonly newIdentity?: string;
  /**
   * Set only when `code === 'REPEAT_PAYMENT'`: the prior payment's umid, as
   * named in the refusal message.
   */
  readonly priorUmid?: string;
  /**
   * Set only when `code === 'REPEAT_PAYMENT'`: the prior payment's ISO time,
   * kept verbatim (no Date parsing) so it compares across languages.
   */
  readonly priorAt?: string;
  /**
   * Set only when `code === 'WITHDRAWAL_HELD'`: when the hold ends by itself
   * (ISO), from the refusal message or from the hold `waitForTransfer` knew.
   */
  readonly holdUntil?: string;
  /** Set only when `code === 'WITHDRAWAL_HELD'` and the hold's id is known: what `speedUpTransfer`/`cancelHeldTransfer` take. */
  readonly holdId?: string;
  /**
   * payInvoice: set (true) only on a refusal raised BEFORE the payment was signed, by where it was raised, never from
   * any message text. A wallet may say "nothing was paid" only on it. Absent on every error after signing (a ledger
   * rejection, OUTCOME_UNKNOWN, ALREADY_SETTLED from a lost reply, a transport failure). TypeScript SDK only for now.
   */
  beforeSigning?: true;
  /** Set only when `code === 'PLAN_LIMIT'`: which cap refused, the plan, and the count against the cap. */
  readonly planLimit?: PlanLimitRefusal;
  /** Set only when `code === 'OUTCOME_UNKNOWN'`: the umid of the transaction that committed. */
  readonly committedUmid?: string;
  /**
   * createInvoice: the next free amount on the wallet, set only where the SDK computed it itself from an agreed read
   * of the wallet (the refuse-mode clash). Never parsed from a node's message: an error built from node text has none.
   */
  nextFreeAmount?: string;
  /** The wallet this call claimed, when a later step failed: it is yours, so use it (createInvoice: as `walletId`), do not claim another. */
  walletId?: string;
  /**
   * createInvoice ALREADY_SETTLED after "Transaction Exists": the invoice this retry token already made, now paid,
   * cancelled or expired. TypeScript SDK only for now (the backlog).
   */
  invoiceId?: string;

  constructor(
    code: VarnirErrorCode,
    message: string,
    details?: {holdId?: string; holdUntil?: string; planLimit?: PlanLimitRefusal; committedUmid?: string; retryable?: boolean; cause?: unknown},
  ) {
    // `cause` is the standard Error cause: the underlying failure (e.g. the
    // gateway read that failed), kept for a caller that wants to inspect it.
    super(message, details?.cause === undefined ? undefined : {cause: details.cause});
    // Restore the prototype chain: when this file is transpiled down to ES5 by
    // a consumer, `extends Error` otherwise leaves `instanceof VarnirError`
    // false. new.target is the actual subclass (e.g. LedgerRejection).
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = 'VarnirError';
    this.code = code;
    this.retryable = details?.retryable ?? isBlindlyRetryable(code);
    if (code === 'IDENTITY_RECOVERED') {
      const match = IDENTITY_RECOVERED_PATTERN.exec(message);
      if (match) this.newIdentity = match[1];
    }
    if (code === 'REPEAT_PAYMENT') {
      const prior = parseRepeatRefusal(message);
      if (prior) {
        this.priorUmid = prior.priorUmid;
        this.priorAt = prior.priorAt;
      }
    }
    if (code === 'WITHDRAWAL_HELD') {
      const until = details?.holdUntil ?? parseHeldUntil(message);
      if (until) this.holdUntil = until;
      if (details?.holdId) this.holdId = details.holdId;
    }
    if (code === 'PLAN_LIMIT' && details?.planLimit) this.planLimit = details.planLimit;
    if (code === 'OUTCOME_UNKNOWN' && details?.committedUmid) this.committedUmid = details.committedUmid;
  }
}

/**
 * Classifies a contract/ledger rejection message into a stable `code`, per the
 * message-to-code table in core-contract.md section 6. Matching is
 * case-insensitive and substring-based, because the surveyed messages embed
 * dynamic values (balances, ids) around fixed phrases.
 *
 * Order matters where the spec flags an ambiguity (section 10.4): the
 * disambiguating checks that the spec resolved to one bucket run first.
 *
 * Deviations from section 6, called out because the spec asks for it:
 *  - "Stream Name Exists" / "Deterministic Stream Name Exists" (onboard's
 *    idempotent already-onboarded case, ~varnir-client onboard) is NOT
 *    enumerated in section 6. It is mapped to ALREADY_SETTLED here: an
 *    identity's onboarding is single-use and, once done, terminal - which is
 *    exactly what ALREADY_SETTLED means. onboard() branches on this code.
 */
export function classifyRejectionMessage(message: string): VarnirErrorCode {
  const m = message.toLowerCase();

  // IDENTITY_RECOVERED: an outgoing transaction named a tombstoned identity.
  // Checked first - the phrasing is specific enough (and unlike any other
  // bucket below) that there is no ambiguity to resolve against.
  if (IDENTITY_RECOVERED_PATTERN.test(message)) {
    return 'IDENTITY_RECOVERED';
  }

  // REPEAT_PAYMENT: the repeat-payment guard. Its sentence contains no other
  // bucket's phrase, so it is checked early and pinned.
  if (REPEAT_PAYMENT_PATTERN.test(message)) return 'REPEAT_PAYMENT';

  // INSUFFICIENT_NATIVE_FOR_FEE: Varnir.CryptoTransfer userGasPlan and the tenant gateway's 409 both lead with the
  // code. Before INSUFFICIENT_BALANCE, whose "not enough" wording it shares.
  if (m.includes('insufficient_native_for_fee')) return 'INSUFFICIENT_NATIVE_FOR_FEE';

  // The trading switch and the protected account's fee limits lead with their code. Before the hold's, whose owner-key
  // wording they share.
  for (const code of ['TRADING_OFF', 'TRADING_OWNER_KEY_REQUIRED', 'TRADING_NOT_PENDING', 'PROTECTED_FEE_TOO_HIGH', 'PROTECTED_FEE_LIMIT'] as const) {
    if (m.includes(`${code.toLowerCase()}:`)) return code;
  }

  // The new-recipient hold. Before ALREADY_SETTLED ("hold already cancelled"
  // would otherwise land in its `already cancel` match) and before NOT_OWNER
  // (the owner-key refusal is more specific than "stake permission").
  const hold = classifyHoldMessage(m);
  if (hold) return hold;

  // TREASURY_GATED: the propose/confirm separation-of-duties rejections.
  // Checked before ALREADY_SETTLED so nothing here is swallowed by a broader
  // "already" match (none overlap today, but the spec flags this family as
  // ambiguity-prone, so pin it explicitly).
  if (
    m.includes('approval mismatched') ||
    m.includes('cannot verify your own proposal') ||
    m.includes('verifier key cannot raise')
  ) {
    return 'TREASURY_GATED';
  }

  // ALREADY_SETTLED: terminal-state rejections. Per section 10.4, "Approved
  // Already" is bucketed here (not TREASURY_GATED) by the spec's own choice.
  if (
    m.includes('already filled') ||
    m.includes('already fully filled') ||
    m.includes('order already') ||
    m.includes('approved already') ||
    // Varnir.CryptoTransfer's void lifecycle: 'Voided Already' refuses a
    // second void, 'Proposal Voided' refuses a confirm of a voided proposal.
    // Both are terminal in the same way 'Approved Already' is.
    m.includes('voided already') ||
    m.includes('proposal voided') ||
    m.includes('already signed') ||
    m.includes('already settled') ||
    /already\s+(filled|settled|cancel)/.test(m) ||
    // onboard idempotent case - deviation from section 6, see doc comment above.
    m.includes('stream name exists')
  ) {
    return 'ALREADY_SETTLED';
  }

  // INSUFFICIENT_BALANCE: "Part-Balance to low", "Maker/Taker balance too
  // low", "Party A/B balance too low" (note the contract's "to low" typo).
  if (m.includes('part-balance') || m.includes('balance to low') || m.includes('balance too low')) {
    return 'INSUFFICIENT_BALANCE';
  }

  // Spend-policy rejections carry the code verbatim as the reject string
  // (Varnir.CryptoTransfer / Varnir.Swap). Checked before the NOT_OWNER /
  // CONTRACT_REJECTED fallbacks so they don't fall through to a generic bucket.
  if (m.includes('policy_per_tx_exceeded')) return 'POLICY_PER_TX_EXCEEDED';
  if (m.includes('policy_asset_denied')) return 'POLICY_ASSET_DENIED';
  if (m.includes('policy_recipient_denied')) return 'POLICY_RECIPIENT_DENIED';
  if (m.includes('policy_period_cap_exceeded')) return 'POLICY_PERIOD_CAP_EXCEEDED';
  // Thrown by Varnir.Swap only (a swap is atomic, so an over-threshold leg is
  // safe-rejected). Varnir.CryptoTransfer never rejects with this - it resolves
  // with a pending proposal instead. See the note on VarnirErrorCode above.
  if (m.includes('policy_cosign_required')) return 'POLICY_COSIGN_REQUIRED';

  // Off-ledger key attempting a fund movement lacks fund authority - bucketed
  // with NOT_OWNER (the taxonomy's "key lacks the authority" code), not a new one.
  if (m.includes('off-ledger key')) return 'NOT_OWNER';

  // Off-ledger REST scope refusal (server-side header auth): scanner-web's
  // ledger-scopes.ts answers "This key does not have the '<perm>' permission."
  // The substring, not the whole sentence, is what is matched - the wording
  // has had more than one prefix over its life.
  if (m.includes('scope_denied') || /does not have the '.*' permission/.test(m)) return 'SCOPE_DENIED';

  // EXPIRED, not NOT_OWNER: an authority key that has passed its own `expire`.
  //
  // Activeledger 4.8.0's permissionsChecker rejects with code 1235, reason
  // "Input Signature Expired" / "Output Signature Expired" (one template,
  // "Input"/"Output" chosen by which side is being checked), DISTINCT from the
  // 1220 "Input Signature Incorrect" it raises for a key that simply isn't
  // yours. Matching the shared "signature expired" half covers both sides.
  //
  // EXPIRED is the right bucket, and the choice matters: this code already
  // means "past the object's own validity window", which is exactly what a
  // lapsed key is. Leaving it in NOT_OWNER - where 1220 lands - would tell a
  // caller "that is not your key" about a key that IS theirs and was valid
  // yesterday, sending them to re-provision rather than to re-date. The
  // engine went to the trouble of separating the two codes for that reason;
  // throwing the distinction away here would waste it.
  //
  // ORDERING: deliberately BEFORE the NOT_OWNER block. No NOT_OWNER phrase
  // contains "signature expired" today, so this steals nothing - but
  // "Incorrect Signing Key" sits one line below and these two rejections are
  // the pair most likely to be reworded into each other's shape. Pinned here
  // and in expiry-error-mapping.test.ts so a future reword cannot silently
  // re-bucket a lapsed key as a wrong one.
  if (m.includes('signature expired')) {
    return 'EXPIRED';
  }

  // NOT_OWNER: the key lacks the stake/authority for this action.
  if (
    m.includes('stake permission') ||
    m.includes('incorrect signing key') ||
    m.includes('afx missing') ||
    m.includes('read-only and cannot') ||
    m.includes('no owner found') ||
    m.includes('no contract authority') ||
    // Voiding takes either treasury authority or the proposing key; this is
    // the refusal when the signer is neither.
    m.includes('no authority to void') ||
    // The repeat-payment guard's override: only the stake-100 owner key may
    // set repeat:true.
    m.includes('repeat override needs the owner key') ||
    // Owner-only gates (the owner-only gates notes): exactly one stake-100 key must sign, never two co-sign
    // keys adding up to 100. CryptoTransfer's owner send and Varnir.Swap's owner trade.
    m.includes('needs exactly one stake-100 owner key') ||
    m.includes('an owner trade needs exactly one')
  ) {
    return 'NOT_OWNER';
  }

  // EXPIRED: application-level expiry ("Order has expired", "Order A/B has
  // expired"). The ledger's own $expire rejection wording is unconfirmed
  // (section 10.3); add it here when captured from a live node.
  // 'Proposal Expired' is Varnir.CryptoTransfer refusing to confirm a proposal
  // past its `expiresAt` (a proposal recording none reads as expired).
  // 'expiry could not be read' is scanner-web's REST refusal for an authority
  // whose `expire` is present but unparseable. It is ABOUT expiry, so the
  // generic CONTRACT_REJECTED would tell a caller nothing about why a key it
  // believes is live was turned away. Note the scanner deliberately refuses
  // that case where the engine and this SDK's own isAuthorityExpired let it
  // pass: an auth decision that cannot establish validity should not grant.
  if (
    m.includes('has expired') ||
    m.includes('order expired') ||
    m.includes('proposal expired') ||
    m.includes('expiry could not be read')
  ) {
    return 'EXPIRED';
  }

  // NOT_FOUND: a referenced id doesn't exist / isn't the type expected.
  // 'Not a proposal' = the named stream is not a held proposal at all;
  // 'Proposal Mismatched' = it is one, but belongs to another identity.
  // From the caller's side both mean "no such proposal here".
  if (
    m.includes('is not a treasury proposal') ||
    m.includes('not a proposal') ||
    m.includes('proposal mismatched') ||
    /unknown token .* network/.test(m)
  ) {
    return 'NOT_FOUND';
  }

  // VALIDATION: malformed request (client-side fail-fast, or the contract's
  // own format checks). "is not in the token registry" is the client-side
  // unknown-token refusal, which section 6 buckets as VALIDATION (distinct
  // from the contract-side "Unknown token ... network", which is NOT_FOUND).
  if (
    m.includes('is not in the token registry') ||
    m.includes('is missing $stream') ||
    m.includes('must be a decimal integer') ||
    m.includes('decimal integer string') ||
    // A void transaction carrying no `$o.proposal` at all.
    m.includes('missing proposal to void') ||
    // The repeat-payment guard's own malformed-input checks.
    m.includes('invalid repeat flag') ||
    m.includes('invalid payment ref') ||
    // Request shapes the contracts refuse (the owner-only gates notes): Varnir.Onboard no longer takes
    // further authorities, and Varnir.Recovery carries only stake-0 or stake-80 keys.
    m.includes('onboard - extraidentities is not accepted') ||
    m.includes('recovery start - carrykeys may only name stake-0 or stake-80 keys')
  ) {
    return 'VALIDATION';
  }

  // Anything else a contract's reject()/throw produced: the fallback bucket.
  return 'CONTRACT_REJECTED';
}
